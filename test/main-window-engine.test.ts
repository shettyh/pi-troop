import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { getRunBridge, readWorkerBinding } from "../src/bridge.ts";
import {
  TroopController,
  type CreateFromPlanTaskInput,
} from "../src/controller.ts";
import { FakeRunnerAdapter, type FakeRunHandle } from "../src/runner/fake.ts";
import type { SpawnRequest, VerifierVerdict } from "../src/types.ts";
import { WorktreeManager } from "../src/worktree.ts";

const tempDirs: string[] = [];
const controllersToClose: TroopController[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
      GIT_TERMINAL_PROMPT: "0",
    },
  }).trim();
}

function initTempGitRepo(): {
  repoRoot: string;
  cacheRoot: string;
  baseCommit: string;
} {
  const repoRoot = makeTempDir("pi-troop-mw-repo-");
  const cacheRoot = makeTempDir("pi-troop-mw-cache-");
  git(repoRoot, ["init", "-b", "main"]);
  mkdirSync(path.join(repoRoot, "src"), { recursive: true });
  writeFileSync(path.join(repoRoot, "README.md"), "# Test Repo\n", "utf8");
  writeFileSync(
    path.join(repoRoot, "src", "base.ts"),
    "export const base = 1;\n",
    "utf8",
  );
  git(repoRoot, ["add", "."]);
  git(repoRoot, ["commit", "-m", "initial"]);
  const baseCommit = git(repoRoot, ["rev-parse", "HEAD"]);
  return { repoRoot, cacheRoot, baseCommit };
}

function writeRelFile(root: string, relPath: string, content: string): void {
  const full = path.join(root, relPath);
  mkdirSync(path.dirname(full), { recursive: true });
  writeFileSync(full, content, "utf8");
}

function passVerdict(note = "Looks good"): VerifierVerdict {
  return {
    pass: true,
    blockers: [],
    nonBlockingNotes: [note],
  };
}

function listTroopBranches(repoRoot: string): string[] {
  const out = git(repoRoot, ["branch", "--list", "troop/*"]);
  return out
    .split("\n")
    .map((l) => l.trim().replace(/^\*\s*/, ""))
    .filter(Boolean);
}

function listTroopRunDirs(repoRoot: string): string[] {
  const dir = path.join(repoRoot, ".pi", "troop");
  if (!existsSync(dir)) return [];
  return readdirSync(dir);
}

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 5000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`Condition not met within ${timeoutMs}ms`);
}

afterEach(async () => {
  while (controllersToClose.length > 0) {
    const ctrl = controllersToClose.pop()!;
    await ctrl.shutdown();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("RFC-0004 Phase 1: Main-Window Engine & Store Foundation", () => {
  it("1. createFromPlan runs phased DAG directly without scout, seeds initialBudget, and rejects invalid plans fail-fast with zero leaked dirs or branches", async () => {
    const { repoRoot, cacheRoot } = initTempGitRepo();
    const wm = await WorktreeManager.create(repoRoot, { cacheRoot });

    const noopRunner = new FakeRunnerAdapter();

    // Fail-fast pre-flight checks BEFORE creating .pi/troop/<runId> or Git branches:
    // a. Concurrent ownedPaths overlap
    await assert.rejects(
      () =>
        TroopController.createFromPlan(
          {
            goal: "Overlap plan",
            contractsMarkdown: "# Contracts\n",
            tasks: [
              {
                id: "t1",
                title: "A",
                description: "Edit src/a.ts",
                ownedPaths: ["src/a.ts"],
                acceptanceCriteria: ["ok"],
              },
              {
                id: "t2",
                title: "B",
                description: "Edit src/**",
                ownedPaths: ["src/**"],
                acceptanceCriteria: ["ok"],
              },
            ],
          },
          { repoRoot, worktreeManager: wm, runner: noopRunner },
        ),
      /Concurrent ownedPaths overlap.*"t1" vs "t2"/,
    );
    assert.deepEqual(listTroopRunDirs(repoRoot), []);
    assert.deepEqual(listTroopBranches(repoRoot), []);

    // b. protectedPaths overlap
    await assert.rejects(
      () =>
        TroopController.createFromPlan(
          {
            goal: "Protected plan",
            contractsMarkdown: "# Contracts\n",
            tasks: [
              {
                id: "t1",
                title: "Bad",
                description: "Touch .pi",
                ownedPaths: [".pi/troop.json"],
                acceptanceCriteria: ["ok"],
              },
            ],
          },
          { repoRoot, worktreeManager: wm, runner: noopRunner },
        ),
      /protected path/i,
    );
    assert.deepEqual(listTroopRunDirs(repoRoot), []);
    assert.deepEqual(listTroopBranches(repoRoot), []);

    // c. Cycle rejection
    await assert.rejects(
      () =>
        TroopController.createFromPlan(
          {
            goal: "Cyclic plan",
            contractsMarkdown: "# Contracts\n",
            tasks: [
              {
                id: "t1",
                title: "A",
                description: "A",
                dependsOn: ["t2"],
                ownedPaths: ["src/a.ts"],
                acceptanceCriteria: ["ok"],
              },
              {
                id: "t2",
                title: "B",
                description: "B",
                dependsOn: ["t1"],
                ownedPaths: ["src/b.ts"],
                acceptanceCriteria: ["ok"],
              },
            ],
          },
          { repoRoot, worktreeManager: wm, runner: noopRunner },
        ),
      /cycle/i,
    );
    assert.deepEqual(listTroopRunDirs(repoRoot), []);
    assert.deepEqual(listTroopBranches(repoRoot), []);

    // d. Terminal skipPerMergeVerify: true rejected
    await assert.rejects(
      () =>
        TroopController.createFromPlan(
          {
            goal: "Terminal skip verify",
            contractsMarkdown: "# Contracts\n",
            tasks: [
              {
                id: "t1",
                title: "Leaf",
                description: "Leaf",
                ownedPaths: ["src/a.ts"],
                acceptanceCriteria: ["ok"],
                skipPerMergeVerify: true,
              },
            ],
          },
          { repoRoot, worktreeManager: wm, runner: noopRunner },
        ),
      /skipPerMergeVerify.*intermediate/i,
    );

    // e. Forbidden verifyCommands / skipVerifier rejected
    await assert.rejects(
      () =>
        TroopController.createFromPlan(
          {
            goal: "Forbidden field",
            contractsMarkdown: "# Contracts\n",
            tasks: [
              {
                id: "t1",
                title: "Bad",
                description: "Bad",
                ownedPaths: ["src/a.ts"],
                acceptanceCriteria: ["ok"],
                verifyCommands: ["echo pwn"],
              } as unknown as CreateFromPlanTaskInput,
            ],
          },
          { repoRoot, worktreeManager: wm, runner: noopRunner },
        ),
      /forbidden field "verifyCommands"/i,
    );
    await assert.rejects(
      () =>
        TroopController.createFromPlan(
          {
            goal: "Forbidden field 2",
            contractsMarkdown: "# Contracts\n",
            tasks: [
              {
                id: "t1",
                title: "Bad",
                description: "Bad",
                ownedPaths: ["src/a.ts"],
                acceptanceCriteria: ["ok"],
                skipVerifier: true,
              } as unknown as CreateFromPlanTaskInput,
            ],
          },
          { repoRoot, worktreeManager: wm, runner: noopRunner },
        ),
      /forbidden field "skipVerifier"/i,
    );

    // f. Invalid preserveVerifyCachePaths rejected before creating run dirs/branches
    await assert.rejects(
      () =>
        TroopController.createFromPlan(
          {
            goal: "Bad cache path",
            contractsMarkdown: "# Contracts\n",
            tasks: [
              {
                id: "t1",
                title: "A",
                description: "A",
                ownedPaths: ["src/a.ts"],
                acceptanceCriteria: ["ok"],
              },
            ],
          },
          {
            repoRoot,
            worktreeManager: wm,
            runner: noopRunner,
            config: { preserveVerifyCachePaths: ["src/base.ts"] },
          },
        ),
      /tracked by Git/i,
    );
    assert.deepEqual(listTroopRunDirs(repoRoot), []);
    assert.deepEqual(listTroopBranches(repoRoot), []);

    // g. Valid phased DAG with intermediate skipPerMergeVerify: true & initialBudget
    let scoutSpawns = 0;
    const heldHandles = new Map<string, FakeRunHandle>();
    const runner = new FakeRunnerAdapter({
      onSpawn: (req, handle) => {
        if (req.agent === "troop-scout") {
          scoutSpawns++;
          handle.fail("Should never spawn scout in createFromPlan");
          return;
        }
        if (req.agent === "troop-verifier") {
          handle.complete({ structuredOutput: passVerdict() });
          return;
        }
        const taskId = req.nodeId.split(":")[0];
        if (taskId === "types") {
          heldHandles.set(taskId, handle);
          writeRelFile(req.cwd, "src/types.ts", "export type ID = string;\n");
          return;
        }
        writeRelFile(
          req.cwd,
          "src/service.ts",
          "import type { ID } from './types.ts';\nexport const id: ID = '1';\n",
        );
        handle.complete({
          usage: { inputTokens: 100, outputTokens: 50, costUsd: 0.02 },
        });
      },
    });

    const controller = await TroopController.createFromPlan(
      {
        goal: "Phased build",
        contractsMarkdown: "# Contracts v1\n- Export ID type\n",
        tasks: [
          {
            id: "types",
            title: "Core Types",
            phase: "Phase 1: Interfaces",
            description: "Create src/types.ts",
            ownedPaths: ["src/types.ts"],
            acceptanceCriteria: ["src/types.ts exports ID"],
            skipPerMergeVerify: true,
          },
          {
            id: "service",
            title: "Service Layer",
            phase: "Phase 2: Services",
            description: "Create src/service.ts",
            dependsOn: ["types"],
            ownedPaths: ["src/service.ts"],
            acceptanceCriteria: ["src/service.ts uses ID"],
          },
        ],
      },
      {
        repoRoot,
        worktreeManager: wm,
        runner,
        config: { verifierPolicy: "off" },
        initialBudget: {
          spawnsUsed: 2,
          inputTokens: 500,
          outputTokens: 200,
          estimatedCostUsd: 0.05,
        },
      },
    );
    controllersToClose.push(controller);

    await waitForCondition(() => heldHandles.has("types"));

    // Single active wave per repo enforced while active
    await assert.rejects(
      () =>
        TroopController.createFromPlan(
          {
            goal: "Second wave",
            contractsMarkdown: "# Contracts\n",
            tasks: [
              {
                id: "other",
                title: "Other",
                description: "Other",
                ownedPaths: ["src/other.ts"],
                acceptanceCriteria: ["ok"],
              },
            ],
          },
          { repoRoot, worktreeManager: wm, runner },
        ),
      /Active pi-troop run/,
    );

    heldHandles.get("types")!.complete({
      usage: { inputTokens: 100, outputTokens: 50, costUsd: 0.01 },
    });

    const done = await controller.waitUntilSettled();
    assert.equal(done.status, "completed");
    assert.equal(scoutSpawns, 0);
    assert.equal(done.budget.spawnsUsed, 4); // 2 seeded + 2 workers
    assert.equal(done.budget.inputTokens, 700);
    assert.ok(Math.abs(done.budget.estimatedCostUsd - 0.08) < 1e-9);

    const summary = await controller.getCompletionSummary();
    assert.equal(
      summary.tasks.find((t) => t.id === "types")?.phase,
      "Phase 1: Interfaces",
    );
    assert.equal(
      summary.tasks.find((t) => t.id === "service")?.phase,
      "Phase 2: Services",
    );
  });

  it("2. mutateDag supports atomic multi-task flow additions, updateTasks guards, beforeTaskIds lease deadlock rejection, rollback on validation failure, and steerTasks", async () => {
    const { repoRoot, cacheRoot } = initTempGitRepo();
    const wm = await WorktreeManager.create(repoRoot, { cacheRoot });

    const workerHandles = new Map<string, { req: SpawnRequest; handle: FakeRunHandle }>();
    const runner = new FakeRunnerAdapter({
      supportsSteer: true,
      onSpawn: (req, handle) => {
        if (req.agent === "troop-verifier") {
          handle.complete({ structuredOutput: passVerdict() });
          return;
        }
        const taskId = req.nodeId.split(":")[0];
        workerHandles.set(taskId, { req, handle });
      },
    });

    const controller = await TroopController.createFromPlan(
      {
        goal: "Live DAG mutation test",
        contractsMarkdown: "# Contracts v1\n- Core API\n",
        tasks: [
          {
            id: "t1",
            title: "Task 1",
            phase: "Phase 1",
            description: "Write src/t1.ts",
            ownedPaths: ["src/t1.ts"],
            acceptanceCriteria: ["t1 done"],
          },
          {
            id: "t2",
            title: "Task 2",
            phase: "Phase 2",
            description: "Write src/t2.ts",
            dependsOn: ["t1"],
            ownedPaths: ["src/t2.ts"],
            acceptanceCriteria: ["t2 done"],
          },
        ],
      },
      {
        repoRoot,
        worktreeManager: wm,
        runner,
        config: {
          verifierPolicy: "off",
          workerExecutionMode: "rpc_detached",
        },
      },
    );
    controllersToClose.push(controller);

    await waitForCondition(() => workerHandles.has("t1"));

    // 1. updateTasks rejects running task with steerTasks guidance
    await assert.rejects(
      () =>
        controller.mutateDag({
          updateTasks: [{ taskId: "t1", appendDescription: "nope" }],
        }),
      /Cannot edit task "t1" via updateTasks.*running.*steerTasks/,
    );

    // 2. Partial validation failure rolls back cleanly (contracts.md & DB untouched)
    const beforeContracts = readFileSync(controller.store.contractsPath, "utf8");
    await assert.rejects(
      () =>
        controller.mutateDag({
          amendContracts: {
            contracts: "# Contracts v1\n- Core API\n- Added rule\n",
            summary: "Additive rule",
          },
          addTasks: [
            {
              id: "bad_prot",
              title: "Protected",
              description: "Should fail",
              ownedPaths: [".git/HEAD"],
              acceptanceCriteria: ["no"],
            },
          ],
        }),
      /protected path/i,
    );
    assert.equal(
      readFileSync(controller.store.contractsPath, "utf8"),
      beforeContracts,
    );
    assert.equal(controller.store.getRun()?.contractVersion, 1);
    assert.equal(controller.store.getTask("bad_prot"), undefined);

    // 3. Atomic combined mutation: additive amendContracts + 2-task flow with intra-batch dependsOn
    //    + beforeTaskIds splicing before pending t2 + updateTasks on pending t2 + live steerTasks on t1
    const mut = await controller.mutateDag({
      amendContracts: {
        contracts: "# Contracts v1\n- Core API\n- Added flow contract\n",
        summary: "Add flow contract",
      },
      addTasks: [
        {
          id: "flow_a",
          title: "Flow A",
          phase: "Phase 1.5",
          description: "Write src/flow-a.ts",
          dependsOn: ["t1"],
          ownedPaths: ["src/flow-a.ts"],
          acceptanceCriteria: ["flow-a done"],
        },
        {
          id: "flow_b",
          title: "Flow B",
          phase: "Phase 1.5",
          description: "Write src/flow-b.ts",
          dependsOn: ["flow_a"],
          beforeTaskIds: ["t2"],
          ownedPaths: ["src/flow-b.ts"],
          acceptanceCriteria: ["flow-b done"],
        },
      ],
      updateTasks: [
        {
          taskId: "t2",
          phase: "Phase 3",
          appendDescription: "Integrate flow_b output",
          appendAcceptanceCriteria: ["uses flow_b"],
        },
      ],
      steerTasks: [{ taskId: "t1", message: "Export helper for flow_a" }],
    });

    assert.equal(mut.ok, true);
    assert.equal(mut.contractVersion, 2);
    assert.deepEqual(mut.addedTasks?.map((t) => t.id), ["flow_a", "flow_b"]);
    assert.deepEqual(mut.updatedTaskIds, ["t2"]);
    assert.equal(mut.steeredResults?.[0]?.mode, "live");
    assert.equal(controller.store.getTask("t1")?.activeContractVersion, 2);
    assert.equal(controller.store.getTask("t2")?.phase, "Phase 3");
    assert.ok(controller.store.getTask("t2")?.dependsOn.includes("flow_b"));
    assert.ok(
      controller.store.getTask("t2")?.description.includes("Integrate flow_b output"),
    );

    // Complete t1 -> t1 integrates cleanly under bumped contract v2
    const t1 = workerHandles.get("t1")!;
    writeRelFile(t1.req.cwd, "src/t1.ts", "export const t1 = 1;\n");
    t1.handle.complete();

    // Wait for flow_a to start, verify updateTasks rejects already-integrated t1
    await waitForCondition(() => workerHandles.has("flow_a"));
    await assert.rejects(
      () =>
        controller.mutateDag({
          updateTasks: [{ taskId: "t1", title: "Cannot edit integrated" }],
        }),
      /Cannot edit task "t1".*integrated.*addTasks/,
    );

    // Pause with stopActive=false? Better: complete flow_a, then test beforeTaskIds lease deadlock
    // by pausing while a task is queued_for_merge with leaseHeld=true.
    const fa = workerHandles.get("flow_a")!;
    writeRelFile(fa.req.cwd, "src/flow-a.ts", "export const fa = 1;\n");
    fa.handle.complete();

    await waitForCondition(() => workerHandles.has("flow_b"));
    // Pause controller (drain) while flow_b is running -> actually let's test lease deadlock on a leased ready task
    // Pause with stopActive so flow_b rolls back to ready with leaseHeld=true
    const paused = await controller.pause({ stopActive: true });
    await waitForCondition(
      () => controller.store.getTask("flow_b")?.status === "ready",
    );
    assert.equal(controller.store.getTask("flow_b")?.leaseHeld, true);
    assert.equal(paused.status === "paused" || controller.store.getRun()?.status === "paused", true);

    // updateTasks must reject ready && leaseHeld!
    await assert.rejects(
      () =>
        controller.mutateDag({
          updateTasks: [{ taskId: "flow_b", title: "Cannot edit leased ready" }],
        }),
      /Cannot edit task "flow_b".*lease held.*steerTasks/,
    );

    // beforeTaskIds lease deadlock guard: reject splicing overlapping ownedPaths before leased flow_b!
    await assert.rejects(
      () =>
        controller.mutateDag({
          addTasks: [
            {
              id: "deadlock_task",
              title: "Deadlock",
              description: "Overlaps flow_b",
              ownedPaths: ["src/flow-b.ts"],
              beforeTaskIds: ["flow_b"],
              acceptanceCriteria: ["ok"],
            },
          ],
        }),
      /cannot splice before leased task "flow_b" with overlapping ownedPaths/i,
    );

    // Resume and complete remaining tasks
    await controller.mutateDag({ resume: true });
    await waitForCondition(
      () => workerHandles.get("flow_b") !== undefined && workerHandles.get("flow_b")!.req.nodeId.endsWith(":2"),
    );
    const fb2 = workerHandles.get("flow_b")!;
    writeRelFile(fb2.req.cwd, "src/flow-b.ts", "export const fb = 1;\n");
    fb2.handle.complete();

    await waitForCondition(() => workerHandles.has("t2"));
    const t2 = workerHandles.get("t2")!;
    writeRelFile(t2.req.cwd, "src/t2.ts", "export const t2 = 1;\n");
    t2.handle.complete();

    const completed = await controller.waitUntilSettled();
    assert.equal(completed.status, "completed");

    // Mutating a terminal run is rejected
    await assert.rejects(
      () =>
        controller.mutateDag({
          addTasks: [
            {
              id: "too_late",
              title: "Too late",
              description: "Nope",
              ownedPaths: ["src/late.ts"],
              acceptanceCriteria: ["ok"],
            },
          ],
        }),
      /Cannot mutate terminal run/,
    );
  });

  it("3. amendContracts classifies additive vs breaking deterministically, blocks breaking during active merge lane, gates on allowBreaking, and resets non-whitelisted in-flight tasks", async () => {
    const { repoRoot, cacheRoot } = initTempGitRepo();
    const wm = await WorktreeManager.create(repoRoot, { cacheRoot });

    const workerHandles = new Map<string, { req: SpawnRequest; handle: FakeRunHandle }>();
    let verifierHandle: FakeRunHandle | undefined;
    const runner = new FakeRunnerAdapter({
      onSpawn: (req, handle) => {
        if (req.agent === "troop-verifier") {
          verifierHandle = handle;
          return;
        }
        const taskId = req.nodeId.split(":")[0];
        workerHandles.set(`${taskId}:${req.nodeId}`, { req, handle });
      },
    });

    // Note: intentionally omit trailing newline on contracts v1 to verify additive classification handles it cleanly
    const controller = await TroopController.createFromPlan(
      {
        goal: "Contract amendment classification",
        contractsMarkdown: "# Contracts\n- Rule 1",
        tasks: [
          {
            id: "t1",
            title: "Task 1",
            description: "Write src/t1.ts",
            ownedPaths: ["src/t1.ts"],
            acceptanceCriteria: ["ok"],
          },
          {
            id: "t2",
            title: "Task 2",
            description: "Write src/t2.ts",
            dependsOn: ["t1"],
            ownedPaths: ["src/t2.ts"],
            acceptanceCriteria: ["ok"],
          },
          {
            id: "t3",
            title: "Task 3",
            description: "Write src/t3.ts",
            dependsOn: ["t1"],
            ownedPaths: ["src/t3.ts"],
            acceptanceCriteria: ["ok"],
          },
        ],
      },
      {
        repoRoot,
        worktreeManager: wm,
        runner,
        config: { verifierPolicy: "always", maxConcurrency: 3 },
      },
    );
    controllersToClose.push(controller);

    // Complete t1 worker and hold it in verifying (active merge lane!)
    await waitForCondition(() => workerHandles.has("t1:t1:work:1"));
    const t1 = workerHandles.get("t1:t1:work:1")!;
    writeRelFile(t1.req.cwd, "src/t1.ts", "export const t1 = 1;\n");
    t1.handle.complete();

    await waitForCondition(() => verifierHandle !== undefined);

    // Breaking amendment while merge lane is active MUST be rejected!
    await assert.rejects(
      () =>
        controller.mutateDag({
          amendContracts: {
            contracts: "# Contracts\n- Rule 1 MODIFIED\n",
            summary: "Modify rule 1",
            allowBreaking: true,
          },
        }),
      /breaking contract amendment while a task is actively verifying/i,
    );

    // Strictly additive amendment while merge lane is active succeeds & bumps t1 activeContractVersion!
    const additiveRes = await controller.mutateDag({
      amendContracts: {
        contracts: "# Contracts\n- Rule 1\n- Rule 2 (additive)",
        summary: "Add rule 2",
      },
    });
    assert.equal(additiveRes.ok, true);
    assert.equal(additiveRes.contractVersion, 2);
    assert.ok(additiveRes.whitelistedTaskIds?.includes("t1"));

    // Release verifier -> t1 integrates cleanly under v2!
    verifierHandle!.complete({ structuredOutput: passVerdict() });
    verifierHandle = undefined;

    await waitForCondition(
      () =>
        workerHandles.has("t2:t2:work:1") && workerHandles.has("t3:t3:work:1"),
    );

    // Breaking amendment while t1 is integrated, without allowBreaking -> returns requiresConfirmation cleanly!
    const gateRes = await controller.mutateDag({
      amendContracts: {
        contracts: "# Contracts\n- Rule 1 CHANGED\n- Rule 2 (additive)\n",
        summary: "Change rule 1",
      },
    });
    assert.equal(gateRes.ok, false);
    assert.equal(gateRes.requiresConfirmation, true);
    assert.deepEqual(gateRes.affectedIntegratedTasks, ["t1"]);
    assert.ok((gateRes.contractsUnifiedDiff ?? "").includes("-"));
    assert.equal(controller.store.getRun()?.contractVersion, 2);

    // Breaking amendment WITH allowBreaking: true, whitelisting t2, resetting running t3, and adding reconciliation task!
    const breakRes = await controller.mutateDag({
      amendContracts: {
        contracts: "# Contracts\n- Rule 1 CHANGED\n- Rule 2 (additive)\n",
        summary: "Change rule 1 with reconciliation",
        allowBreaking: true,
        whitelistedTaskIds: ["t2"],
      },
      addTasks: [
        {
          id: "t1_reconcile",
          title: "Reconcile t1",
          description: "Update src/t1.ts for Rule 1 CHANGED",
          ownedPaths: ["src/t1.ts"],
          acceptanceCriteria: ["t1 reconciled"],
        },
      ],
    });
    assert.equal(breakRes.ok, true);
    assert.equal(breakRes.contractVersion, 3);
    assert.deepEqual(breakRes.whitelistedTaskIds, ["t2"]);
    assert.deepEqual(breakRes.resetTaskIds, ["t3"]);
    assert.equal(controller.store.getTask("t1")?.status, "integrated");
    assert.equal(controller.store.getTask("t2")?.activeContractVersion, 3);

    // t3 should respawn as attempt #2 under contract v3!
    await waitForCondition(
      () =>
        workerHandles.has("t3:t3:work:2") &&
        workerHandles.has("t1_reconcile:t1_reconcile:work:1"),
    );
    assert.ok(
      workerHandles
        .get("t3:t3:work:2")!
        .req.task.includes("Rule 1 CHANGED"),
    );

    // Complete t2, t3#2, t1_reconcile and pass verifiers
    const autoPass = setInterval(() => {
      if (verifierHandle) {
        const vh = verifierHandle;
        verifierHandle = undefined;
        vh.complete({ structuredOutput: passVerdict() });
      }
    }, 10);
    try {
      const t2 = workerHandles.get("t2:t2:work:1")!;
      writeRelFile(t2.req.cwd, "src/t2.ts", "export const t2 = 1;\n");
      t2.handle.complete();

      const t3 = workerHandles.get("t3:t3:work:2")!;
      writeRelFile(t3.req.cwd, "src/t3.ts", "export const t3 = 2;\n");
      t3.handle.complete();

      const rec = workerHandles.get("t1_reconcile:t1_reconcile:work:1")!;
      writeRelFile(rec.req.cwd, "src/t1.ts", "export const t1 = 2;\n");
      rec.handle.complete();

      const done = await controller.waitUntilSettled();
      assert.equal(done.status, "completed");
      assert.equal(done.contractVersion, 3);
    } finally {
      clearInterval(autoPass);
    }
  });

  it("4. cancels verifying_final cleanly without deadlocking withLock when mutateDag adds new work mid-final-verify", async () => {
    const { repoRoot, cacheRoot } = initTempGitRepo();
    const wm = await WorktreeManager.create(repoRoot, { cacheRoot });

    let finalVerifyCount = 0;
    let firstFinalHandle: FakeRunHandle | undefined;

    const runner = new FakeRunnerAdapter({
      onSpawn: (req, handle) => {
        if (req.agent === "troop-verifier" && req.nodeId.startsWith("final:verify:")) {
          finalVerifyCount++;
          if (finalVerifyCount === 1) {
            firstFinalHandle = handle;
            return;
          }
          handle.complete({ structuredOutput: passVerdict("Second final pass") });
          return;
        }
        const taskId = req.nodeId.split(":")[0];
        writeRelFile(req.cwd, `src/${taskId}.ts`, `export const ${taskId} = 1;\n`);
        handle.complete();
      },
    });

    const controller = await TroopController.createFromPlan(
      {
        goal: "verifying_final cancel race test",
        contractsMarkdown: "# Contracts\n",
        tasks: [
          {
            id: "t1",
            title: "Task 1",
            description: "Write src/t1.ts",
            ownedPaths: ["src/t1.ts"],
            acceptanceCriteria: ["ok"],
          },
        ],
      },
      {
        repoRoot,
        worktreeManager: wm,
        runner,
        config: {
          verifierPolicy: "adaptive",
          finalAdversarialReview: true,
        },
      },
    );
    controllersToClose.push(controller);

    await waitForCondition(
      () =>
        controller.store.getRun()?.status === "verifying_final" &&
        firstFinalHandle !== undefined,
    );

    // Mutate DAG while verifying_final is actively waiting on final:verify:0!
    // Must NOT deadlock withLock, must stop final:verify:0, transition verifying_final -> running,
    // execute t2, and then run final verification again to completion.
    const mutRes = await controller.mutateDag({
      addTasks: [
        {
          id: "t2",
          title: "Late Task 2",
          description: "Write src/t2.ts",
          ownedPaths: ["src/t2.ts"],
          acceptanceCriteria: ["ok"],
        },
      ],
    });
    assert.equal(mutRes.ok, true);
    assert.ok(runner.stops.includes(firstFinalHandle!.runId));

    const done = await controller.waitUntilSettled();
    assert.equal(done.status, "completed");
    assert.equal(controller.store.getTask("t2")?.status, "integrated");
    assert.equal(finalVerifyCount, 2);
  });

  it("5. derives persisted triageContext across /reload, enforces autonomous stagnation/caps without locking out operator recovery, and exposes getBlackboard + bounded recentBlackboard", async () => {
    const { repoRoot, cacheRoot } = initTempGitRepo();
    const wm = await WorktreeManager.create(repoRoot, { cacheRoot });

    let t1Attempts = 0;
    let t2Attempts = 0;
    const runner = new FakeRunnerAdapter({
      onSpawn: async (req, handle) => {
        const taskId = req.nodeId.split(":")[0];
        if (taskId === "t1") {
          t1Attempts++;
          // Post 15 blackboard entries on t1 attempt 1 to verify recentBlackboard <= 12 bound & getBlackboard
          if (t1Attempts === 1) {
            const binding = readWorkerBinding(req.cwd);
            const bridge = getRunBridge(binding.runId)!;
            for (let i = 1; i <= 15; i++) {
              await bridge.postBlackboard(binding.token, {
                kind: "discovery",
                summary: `note-${i}`,
              });
            }
          }
          if (t1Attempts <= 2) {
            // Attempt 1 & 2: scope violation touching src/extra.ts (same signature on attempt 2 -> stagnation!)
            writeRelFile(req.cwd, "src/t1.ts", "export const t1 = 1;\n");
            writeRelFile(req.cwd, "src/extra.ts", "export const extra = 1;\n");
            handle.complete();
            return;
          }
          // Attempt 3 (after operator expands ownedPaths): succeeds!
          writeRelFile(req.cwd, "src/t1.ts", "export const t1 = 1;\n");
          writeRelFile(req.cwd, "src/extra.ts", "export const extra = 1;\n");
          handle.complete();
          return;
        }
        if (taskId === "t2") {
          t2Attempts++;
          if (t2Attempts <= 2) {
            handle.fail("Persistent error in t2");
            return;
          }
          writeRelFile(req.cwd, "src/t2.ts", "export const t2 = 2;\n");
          handle.complete();
        }
      },
    });

    const controller = await TroopController.createFromPlan(
      {
        goal: "Triage, reload, and operator recovery test",
        contractsMarkdown: "# Contracts\n",
        tasks: [
          {
            id: "t1",
            title: "Task 1",
            description: "Write src/t1.ts",
            ownedPaths: ["src/t1.ts"],
            acceptanceCriteria: ["ok"],
          },
          {
            id: "t2",
            title: "Task 2",
            description: "Write src/t2.ts",
            ownedPaths: ["src/t2.ts"],
            acceptanceCriteria: ["ok"],
          },
        ],
      },
      {
        repoRoot,
        worktreeManager: wm,
        runner,
        config: {
          verifierPolicy: "off",
          maxRetriesPerTask: 0,
          maxAutoRemediations: 2,
          onTaskFailure: "continue_independent",
        },
      },
    );

    const paused1 = await controller.waitUntilSettled();
    assert.equal(paused1.status, "paused");
    assert.equal(paused1.pauseReason, "task_failed");
    assert.equal(paused1.lastFailureSignature, undefined);

    // Post controller-committed blackboard entries to test bounded recentBlackboard & getBlackboard
    for (let i = 1; i <= 15; i++) {
      controller.store.postBlackboardEntry({
        taskId: "controller",
        kind: "discovery",
        summary: `ctrl-note-${i}`,
      });
    }
    const snap1 = controller.getSnapshot();
    assert.equal(snap1.recentBlackboard?.length, 12);
    assert.equal(snap1.recentBlackboard?.[0]?.summary, "ctrl-note-4");
    assert.equal(snap1.recentBlackboard?.[11]?.summary, "ctrl-note-15");
    assert.equal(controller.getBlackboard({ taskId: "controller", limit: 3 }).length, 3);

    const triage1 = snap1.triageContext!;
    assert.ok(triage1);
    assert.equal(triage1.pauseReason, "task_failed");
    assert.equal(triage1.failedTasks.length, 2);
    assert.deepEqual(
      triage1.failedTasks.map((t) => t.id).sort(),
      ["t1", "t2"],
    );
    assert.equal(triage1.stagnated, false);
    assert.equal(triage1.humanDecisionRequired, false);
    assert.equal(triage1.remediationsRemaining, 2);
    assert.ok(triage1.failureSignature);

    // Simulate /reload: shutdown & reopen with TroopController.openRun!
    const runId = controller.runId;
    await controller.shutdown();

    const reopened = await TroopController.openRun(runId, {
      repoRoot,
      worktreeManager: wm,
      runner,
    });
    controllersToClose.push(reopened);

    const triageAfterReload = reopened.getSnapshot().triageContext!;
    assert.deepEqual(triageAfterReload, triage1);

    // Reject expanding ownedPaths into protectedPaths
    await assert.rejects(
      () =>
        reopened.mutateDag({
          retryTasks: [{ taskId: "t1", ownedPaths: [".pi/evil.json"] }],
          resume: true,
          isAutonomousTurn: true,
        }),
      /protected path/i,
    );

    // Autonomous triage #1 retries both without fixing scope -> same failure repeats!
    const auto1 = await reopened.mutateDag({
      retryTasks: [
        { taskId: "t1", hint: "Try again" },
        { taskId: "t2", hint: "Try again" },
      ],
      resume: true,
      isAutonomousTurn: true,
    });
    assert.equal(auto1.ok, true);

    const paused2 = await reopened.waitUntilSettled();
    assert.equal(paused2.status, "paused");
    assert.equal(paused2.pauseReason, "task_failed");
    assert.equal(paused2.autoRemediationsUsed, 1);

    const triage2 = reopened.getSnapshot().triageContext!;
    assert.equal(triage2.stagnated, true);
    assert.equal(triage2.humanDecisionRequired, true);

    // Autonomous triage #2 is blocked by stagnation breaker
    const auto2 = await reopened.mutateDag({
      retryTasks: [{ taskId: "t1", ownedPaths: ["src/t1.ts", "src/extra.ts"] }],
      resume: true,
      isAutonomousTurn: true,
    });
    assert.equal(auto2.ok, false);
    assert.equal(auto2.humanDecisionRequired, true);
    assert.equal(reopened.store.getRun()?.autoRemediationsUsed, 1);

    // Operator-directed recovery (isAutonomousTurn omitted/false) MUST NOT be locked out!
    const opRecovery = await reopened.mutateDag({
      retryTasks: [
        {
          taskId: "t1",
          ownedPaths: ["src/t1.ts", "src/extra.ts"],
          hint: "Operator expanded scope to include src/extra.ts",
        },
        { taskId: "t2", hint: "Operator retried t2" },
      ],
      resume: true,
    });
    assert.equal(opRecovery.ok, true);
    assert.equal(reopened.store.getRun()?.lastFailureSignature, undefined);

    const completed = await reopened.waitUntilSettled();
    assert.equal(completed.status, "completed");
    assert.equal(reopened.store.getTask("t1")?.status, "integrated");
    assert.equal(reopened.store.getTask("t2")?.status, "integrated");
  });
});
