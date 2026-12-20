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

    // 1. updateTasks on a running task gracefully updates description & auto-steers the worker,
    //    while structural ownedPaths/dependsOn changes on an in-flight task are still rejected.
    const smoothUpdate = await controller.mutateDag({
      updateTasks: [{ taskId: "t1", appendDescription: "Use clean helper exports" }],
    });
    assert.equal(smoothUpdate.ok, true);
    assert.deepEqual(smoothUpdate.updatedTaskIds, ["t1"]);
    assert.equal(smoothUpdate.steeredResults?.[0]?.taskId, "t1");
    assert.equal(smoothUpdate.steeredResults?.[0]?.mode, "live");
    await assert.rejects(
      () =>
        controller.mutateDag({
          updateTasks: [{ taskId: "t1", ownedPaths: ["src/other.ts"] }],
        }),
      /Cannot change ownedPaths or dependsOn on task "t1".*running/,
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

    // updateTasks rejects structural ownedPaths/dependsOn edits on leased ready tasks,
    // while allowing non-structural guidance edits cleanly.
    await assert.rejects(
      () =>
        controller.mutateDag({
          updateTasks: [{ taskId: "flow_b", ownedPaths: ["src/other.ts"] }],
        }),
      /Cannot change ownedPaths or dependsOn on task "flow_b".*lease held/,
    );
    const leasedGuidance = await controller.mutateDag({
      updateTasks: [{ taskId: "flow_b", appendDescription: "Extra leased note" }],
    });
    assert.equal(leasedGuidance.ok, true);
    assert.equal(leasedGuidance.steeredResults?.[0]?.mode, "queued_note");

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

describe("RFC-0004 Engine P0/P1/P2 Hardening Regressions", () => {
  it("6. [P0] hardens autonomous resume() guardrails, blocks autonomous allowBreaking self-approval, and gates contract_amendment retries when amendmentsRemaining === 0", async () => {
    const { repoRoot, cacheRoot } = initTempGitRepo();
    const wm = await WorktreeManager.create(repoRoot, { cacheRoot });

    let t1Attempts = 0;
    const runner = new FakeRunnerAdapter({
      onSpawn: async (req, handle) => {
        const taskId = req.nodeId.split(":")[0];
        if (taskId === "t1") {
          t1Attempts++;
          if (t1Attempts === 1) {
            writeRelFile(req.cwd, "src/t1.ts", "export const t1 = 1;\n");
            handle.complete();
            return;
          }
          writeRelFile(req.cwd, "src/t1.ts", "export const t1 = 2;\n");
          handle.complete();
          return;
        }
        if (taskId === "t2") {
          const binding = readWorkerBinding(req.cwd);
          const bridge = getRunBridge(binding.runId)!;
          await bridge.postBlackboard(binding.token, {
            kind: "contract_blocker",
            summary: "Missing shared interface field in contracts.md",
          });
          handle.complete();
        }
      },
    });

    const controller = await TroopController.createFromPlan(
      {
        goal: "Autonomous guardrail hardening",
        contractsMarkdown: "# Contracts\n- Rule A\n- Rule B\n",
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
        ],
      },
      {
        repoRoot,
        worktreeManager: wm,
        runner,
        config: {
          verifierPolicy: "off",
          maxBudgetUsd: 5,
          maxTotalSpawns: 10,
          maxAutoRemediations: 2,
          maxAutoAmendments: 1,
        },
      },
    );
    controllersToClose.push(controller);

    // Wait for t1 to integrate and t2 to trigger contract_amendment pause
    const paused = await controller.waitUntilSettled();
    assert.equal(paused.status, "paused");
    assert.equal(paused.pauseReason, "contract_amendment");
    assert.equal(controller.store.getTask("t1")?.status, "integrated");

    // 1a. Breaking contract amendment WITHOUT allowBreaking still returns preview + diff
    const breakPreview = await controller.mutateDag({
      amendContracts: {
        contracts: "# Contracts\n- Rule A MODIFIED\n- Rule B\n",
        summary: "Breaking preview",
      },
      resume: true,
      isAutonomousTurn: true,
    });
    assert.equal(breakPreview.ok, false);
    assert.equal(breakPreview.requiresConfirmation, true);
    assert.equal(controller.store.getRun()?.contractVersion, 1);

    // 1b. Autonomous breaking contract amendment WITH allowBreaking: true is permitted
    //     when within maxAutoAmendments and non-stagnated (so internal contract reconciliations
    //     self-heal without pausing for human approval).
    const breakAuto = await controller.mutateDag({
      amendContracts: {
        contracts: "# Contracts\n- Rule A MODIFIED\n- Rule B\n",
        summary: "Autonomous internal contract reconciliation",
        allowBreaking: true,
      },
      resume: false,
      isAutonomousTurn: true,
    });
    assert.equal(breakAuto.ok, true);
    assert.equal(controller.store.getRun()?.contractVersion, 2);

    // 2. Autonomous resume() rejects raising/clearing maxBudgetUsd or maxTotalSpawns
    await assert.rejects(
      () => controller.resume({ isAutonomousTurn: true, maxBudgetUsd: 10 }),
      /humanDecisionRequired/i,
    );
    await assert.rejects(
      () => controller.resume({ isAutonomousTurn: true, maxBudgetUsd: null }),
      /humanDecisionRequired/i,
    );
    await assert.rejects(
      () => controller.resume({ isAutonomousTurn: true, maxTotalSpawns: 20 }),
      /humanDecisionRequired/i,
    );
    await assert.rejects(
      () => controller.resume({ isAutonomousTurn: true, maxTotalSpawns: null }),
      /humanDecisionRequired/i,
    );

    // 3. Exhaust autoAmendmentsUsed (already 1 from step 1b) -> triage.humanDecisionRequired becomes true for contract_amendment
    controller.store.updateRun({
      autoAmendmentsUsed: 1,
      lastFailureSignature: "sig-preserve-me",
    });
    const triageExhausted = controller.getSnapshot().triageContext!;
    assert.equal(triageExhausted.amendmentsRemaining, 0);
    assert.equal(triageExhausted.humanDecisionRequired, true);

    // 3a. mutateDag Step 1 MUST reject autonomous retryTasks + resume even WITHOUT amendContracts!
    controller.store.updateTask("t2", { status: "failed" });
    const bypassAttempt = await controller.mutateDag({
      retryTasks: [{ taskId: "t2", hint: "Try anyway" }],
      resume: true,
      isAutonomousTurn: true,
    });
    assert.equal(bypassAttempt.ok, false);
    assert.equal(bypassAttempt.humanDecisionRequired, true);

    // 3b. resume({ isAutonomousTurn: true }) MUST reject when humanDecisionRequired === true
    await assert.rejects(
      () => controller.resume({ isAutonomousTurn: true }),
      /humanDecisionRequired/i,
    );

    // 4. resume({ isAutonomousTurn: true }) MUST reject true hard human checkpoints,
    //    while proposal_review and verifier_error are now autonomously triageable!
    for (const cp of [
      "budget_exceeded",
      "spawn_ceiling",
      "setup_required",
      "integrity_error",
    ] as const) {
      controller.store.updateRun({ pauseReason: cp });
      await assert.rejects(
        () => controller.resume({ isAutonomousTurn: true }),
        /humanDecisionRequired|integrity_error/i,
      );
    }

    for (const autoCp of ["proposal_review", "verifier_error"] as const) {
      controller.store.updateRun({
        pauseReason: autoCp,
        autoAmendmentsUsed: 0,
        autoRemediationsUsed: 0,
        lastFailureSignature: null,
      });
      const cpTriage = controller.getSnapshot().triageContext!;
      assert.equal(
        cpTriage.humanDecisionRequired,
        false,
        `${autoCp} should be autonomously triageable when within limits`,
      );
    }

    // 5. Autonomous resume on a non-humanDecisionRequired pause MUST NOT clear lastFailureSignature
    controller.store.updateRun({
      pauseReason: "task_failed",
      autoAmendmentsUsed: 0,
      autoRemediationsUsed: 0,
      lastFailureSignature: "sig-preserve-me",
    });
    const autoTriage = controller.getSnapshot().triageContext!;
    assert.equal(autoTriage.humanDecisionRequired, false);

    await controller.resume({ isAutonomousTurn: true });
    assert.equal(
      controller.store.getRun()?.lastFailureSignature,
      "sig-preserve-me",
    );

    // Pause again, then operator resume (without isAutonomousTurn) MUST clear lastFailureSignature
    await controller.pause({ stopActive: true });
    await controller.resume();
    assert.equal(controller.store.getRun()?.lastFailureSignature, undefined);
  });

  it("7. [P0] pauses cleanly instead of hanging forever when remaining tasks are blocked or unmergeable queued_for_merge", async () => {
    // Subcase A: skipped task with unblockDependents=false leaves dependent permanently blocked
    {
      const { repoRoot, cacheRoot } = initTempGitRepo();
      const wm = await WorktreeManager.create(repoRoot, { cacheRoot });

      let t1Handle: FakeRunHandle | undefined;
      const runner = new FakeRunnerAdapter({
        onSpawn: (_req, handle) => {
          t1Handle = handle;
        },
      });

      const controller = await TroopController.createFromPlan(
        {
          goal: "Blocked dependent test",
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
              dependsOn: ["t1"],
              ownedPaths: ["src/t2.ts"],
              acceptanceCriteria: ["ok"],
            },
          ],
        },
        {
          repoRoot,
          worktreeManager: wm,
          runner,
          config: { verifierPolicy: "off" },
        },
      );
      controllersToClose.push(controller);

      await waitForCondition(() => t1Handle !== undefined);
      await controller.pause({ stopActive: true });
      await waitForCondition(
        () => controller.store.getTask("t1")?.status === "ready",
      );

      // Skip t1 with unblockDependents=false and resume -> t2 becomes blocked, 0 failed, 0 ready
      await controller.mutateDag({
        skipTaskIds: [{ taskId: "t1", unblockDependents: false }],
        resume: true,
      });

      const settled = await controller.waitUntilSettled();
      assert.equal(settled.status, "paused");
      assert.equal(settled.pauseReason, "task_failed");
      const snap = controller.getSnapshot();
      assert.match(snap.lastDiagnostic ?? "", /t2/);
      assert.equal(snap.triageContext?.humanDecisionRequired, true);
    }

    // Subcase B: queued_for_merge task stuck behind a skipped (non-unblocking) dependency
    {
      const { repoRoot, cacheRoot } = initTempGitRepo();
      const wm = await WorktreeManager.create(repoRoot, { cacheRoot });

      const handles = new Map<string, { req: SpawnRequest; handle: FakeRunHandle }>();
      const runner = new FakeRunnerAdapter({
        onSpawn: (req, handle) => {
          const taskId = req.nodeId.split(":")[0];
          handles.set(taskId, { req, handle });
        },
      });

      const controller = await TroopController.createFromPlan(
        {
          goal: "Unmergeable queued_for_merge test",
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
          config: { verifierPolicy: "off", maxConcurrency: 2 },
        },
      );
      controllersToClose.push(controller);

      await waitForCondition(() => handles.has("t1") && handles.has("t2"));
      await controller.pause({ stopActive: true });
      await waitForCondition(
        () =>
          controller.store.getTask("t1")?.status === "ready" &&
          controller.store.getTask("t2")?.status === "ready",
      );

      // Put t1 skipped (unblockDependents: false) and t2 queued_for_merge depending on t1
      controller.store.updateTask("t1", {
        status: "skipped",
        unblockDependentsOnSkip: false,
        leaseHeld: false,
      });
      controller.store.updateTask("t2", {
        dependsOn: ["t1"],
        status: "queued_for_merge",
      });

      await controller.resume();
      const settled = await controller.waitUntilSettled();
      assert.equal(settled.status, "paused");
      assert.equal(settled.pauseReason, "task_failed");
      const snap = controller.getSnapshot();
      assert.match(snap.lastDiagnostic ?? "", /t2 \(queued_for_merge\)/);
      assert.equal(snap.triageContext?.humanDecisionRequired, true);
    }
  });

  it("8. [P0] guarantees atomic pre-tx ordering on DB failure and post-commit rollback/steer crash safety without leaking stoppingTaskIds", async () => {
    // Subcase A: store.transaction failure must NOT mutate worktrees, detach workers, revoke tokens, or leak contracts.md
    {
      const { repoRoot, cacheRoot } = initTempGitRepo();
      const wm = await WorktreeManager.create(repoRoot, { cacheRoot });

      let t1Req: SpawnRequest | undefined;
      let t1Handle: FakeRunHandle | undefined;
      const runner = new FakeRunnerAdapter({
        onSpawn: (req, handle) => {
          t1Req = req;
          t1Handle = handle;
        },
      });

      const controller = await TroopController.createFromPlan(
        {
          goal: "Pre-tx atomicity test",
          contractsMarkdown: "# Contracts\n- Original\n",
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
          config: { verifierPolicy: "off" },
        },
      );
      controllersToClose.push(controller);

      await waitForCondition(() => t1Handle !== undefined);
      const binding = readWorkerBinding(t1Req!.cwd);
      assert.ok(controller.store.validateAttemptToken(binding.token));

      let rollbackCalls = 0;
      const origRollback = wm.rollbackWorkerWorktree.bind(wm);
      wm.rollbackWorkerWorktree = async (...args) => {
        rollbackCalls++;
        return origRollback(...args);
      };

      const origContracts = readFileSync(controller.store.contractsPath, "utf8");
      const origTx = controller.store.transaction.bind(controller.store);
      controller.store.transaction = (<T>(fn: () => T): T => {
        return origTx(() => {
          fn();
          throw new Error("Simulated SQLite commit failure");
        });
      }) as typeof controller.store.transaction;

      await assert.rejects(
        () =>
          controller.mutateDag({
            amendContracts: {
              contracts: "# Contracts\n- Mutated\n",
              summary: "Breaking edit that fails tx",
              allowBreaking: true,
            },
          }),
        /Simulated SQLite commit failure/,
      );

      // Restore transaction & rollback
      controller.store.transaction = origTx;
      wm.rollbackWorkerWorktree = origRollback;

      // Zero side effects leaked!
      assert.equal(rollbackCalls, 0);
      assert.equal(runner.stops.length, 0);
      assert.equal(
        readFileSync(controller.store.contractsPath, "utf8"),
        origContracts,
      );
      assert.ok(
        controller.store.validateAttemptToken(binding.token),
        "Attempt token must remain valid after rolled-back DB tx",
      );
      assert.ok(
        controller.getSnapshot().activeWorkerActivities?.t1,
        "Active worker must remain attached after rolled-back DB tx",
      );

      // Worker can still complete cleanly
      writeRelFile(t1Req!.cwd, "src/t1.ts", "export const t1 = 1;\n");
      t1Handle!.complete();
      const done = await controller.waitUntilSettled();
      assert.equal(done.status, "completed");
    }

    // Subcase B: Post-commit rollback error on one task must NOT leak stoppingTaskIds or skip stopping second task, and steer failure must NOT throw or skip scheduleTick()
    {
      const { repoRoot, cacheRoot } = initTempGitRepo();
      const wm = await WorktreeManager.create(repoRoot, { cacheRoot });

      const handles = new Map<string, { req: SpawnRequest; handle: FakeRunHandle }>();
      const runner = new FakeRunnerAdapter({
        supportsSteer: true,
        onSpawn: (req, handle) => {
          const taskId = req.nodeId.split(":")[0];
          handles.set(`${taskId}:${req.nodeId}`, { req, handle });
        },
      });

      const controller = await TroopController.createFromPlan(
        {
          goal: "Post-commit crash resilience",
          contractsMarkdown: "# Contracts\n- Line 1\n",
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
            {
              id: "t3",
              title: "Task 3",
              description: "Write src/t3.ts",
              ownedPaths: ["src/t3.ts"],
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
            maxConcurrency: 3,
            workerExecutionMode: "rpc_detached",
          },
        },
      );
      controllersToClose.push(controller);

      await waitForCondition(
        () =>
          handles.has("t1:t1:work:1") &&
          handles.has("t2:t2:work:1") &&
          handles.has("t3:t3:work:1"),
      );

      // Fail rollbackWorkerWorktree for t1 only; fail runner.steer for t3
      const origRollback = wm.rollbackWorkerWorktree.bind(wm);
      let failedT1Once = false;
      wm.rollbackWorkerWorktree = async (runId, taskId, sha) => {
        if (taskId === "t1" && !failedT1Once) {
          failedT1Once = true;
          throw new Error("Simulated git worktree rollback failure on t1");
        }
        return origRollback(runId, taskId, sha);
      };
      const origSteer = runner.steer.bind(runner);
      runner.steer = async (runId, msg) => {
        if (runId === handles.get("t3:t3:work:1")!.handle.runId) {
          throw new Error("Simulated steer RPC failure on t3");
        }
        return origSteer(runId, msg);
      };

      const res = await controller.mutateDag({
        amendContracts: {
          contracts: "# Contracts\n- Line 1 UPDATED\n",
          summary: "Breaking edit resetting t1 and t2 while whitelisting t3",
          allowBreaking: true,
          whitelistedTaskIds: ["t3"],
        },
        steerTasks: [{ taskId: "t3", message: "Adjust to updated contract" }],
      });

      assert.equal(res.ok, true);
      assert.equal(res.steerFailures?.length, 1);
      assert.equal(res.steerFailures?.[0]?.taskId, "t3");
      assert.match(res.steerFailures?.[0]?.error ?? "", /Simulated steer RPC failure/);
      assert.ok(
        (res.warnings ?? []).some((w) => w.includes("Simulated git worktree rollback failure on t1")),
      );

      // BOTH t1 and t2 must have been stopped, neither leaked in stoppingTaskIds,
      // and scheduleTick() must have respawned BOTH t1#2 and t2#2!
      assert.ok(runner.stops.includes(handles.get("t1:t1:work:1")!.handle.runId));
      assert.ok(runner.stops.includes(handles.get("t2:t2:work:1")!.handle.runId));

      await waitForCondition(
        () => handles.has("t1:t1:work:2") && handles.has("t2:t2:work:2"),
      );

      // Complete all three tasks cleanly
      for (const key of ["t1:t1:work:2", "t2:t2:work:2", "t3:t3:work:1"]) {
        const entry = handles.get(key)!;
        const tid = key.split(":")[0];
        writeRelFile(entry.req.cwd, `src/${tid}.ts`, `export const ${tid} = 2;\n`);
        entry.handle.complete();
      }

      const done = await controller.waitUntilSettled();
      assert.equal(done.status, "completed");
    }
  });

  it("9. [P1] eliminates verifying_final cancellation races during in-flight spawn and late completed verdicts", async () => {
    const { repoRoot, cacheRoot } = initTempGitRepo();
    const wm = await WorktreeManager.create(repoRoot, { cacheRoot });

    let finalSpawnCount = 0;
    let resolveDeferredFinalSpawn!: (val: { runId: string }) => void;
    let deferredFinalSpawnStarted = false;

    const baseRunner = new FakeRunnerAdapter({
      onSpawn: (req, handle) => {
        if (req.agent === "troop-verifier" && req.nodeId.startsWith("final:verify:")) {
          handle.complete({ structuredOutput: passVerdict("Second final pass") });
          return;
        }
        const taskId = req.nodeId.split(":")[0];
        writeRelFile(req.cwd, `src/${taskId}.ts`, `export const ${taskId} = 1;\n`);
        handle.complete();
      },
    });

    const origSpawn = baseRunner.spawn.bind(baseRunner);
    baseRunner.spawn = async (req: SpawnRequest) => {
      if (req.agent === "troop-verifier" && req.nodeId.startsWith("final:verify:")) {
        finalSpawnCount++;
        if (finalSpawnCount === 1) {
          deferredFinalSpawnStarted = true;
          return new Promise<{ runId: string }>((resolve) => {
            resolveDeferredFinalSpawn = resolve;
          });
        }
      }
      return origSpawn(req);
    };

    const alerts: Array<{ message: string; level: string }> = [];
    const controller = await TroopController.createFromPlan(
      {
        goal: "verifying_final spawn abort race",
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
        runner: baseRunner,
        config: {
          verifierPolicy: "off",
          finalAdversarialReview: true,
        },
        onAlert: (message, level) => alerts.push({ message, level }),
      },
    );
    controllersToClose.push(controller);

    await waitForCondition(() => deferredFinalSpawnStarted);
    assert.equal(controller.store.getRun()?.status, "verifying_final");

    // Cancel verifying_final via mutateDag WHILE runner.spawn(final:verify:0) is still pending!
    const mutRes = await controller.mutateDag({
      addTasks: [
        {
          id: "t2",
          title: "Task 2",
          description: "Write src/t2.ts",
          ownedPaths: ["src/t2.ts"],
          acceptanceCriteria: ["ok"],
        },
      ],
    });
    assert.equal(mutRes.ok, true);

    // Now resolve the stale spawn() with a late runId -> runDelegation MUST immediately stop it!
    resolveDeferredFinalSpawn({ runId: "late-final-verify-run" });

    await waitForCondition(() =>
      baseRunner.stops.includes("late-final-verify-run"),
    );

    const done = await controller.waitUntilSettled();
    assert.equal(done.status, "completed");
    assert.equal(controller.store.getTask("t2")?.status, "integrated");

    // Only the second (non-aborted) final_verifier_verdict should have been audited, and zero warning/error alerts!
    const verdicts = controller
      .getRecentAuditEvents(100)
      .filter((e) => e.type === "final_verifier_verdict");
    assert.equal(verdicts.length, 1);
    assert.equal(
      alerts.filter((a) => a.level === "error" || a.level === "warning").length,
      0,
    );

    // Subcase B: Late completed contract_gap escalation racing with cancellation must NOT log verdict or post blackboard warning
    {
      const repo2 = initTempGitRepo();
      const wm2 = await WorktreeManager.create(repo2.repoRoot, {
        cacheRoot: repo2.cacheRoot,
      });

      let finalCount2 = 0;
      let firstFinalHandle2: FakeRunHandle | undefined;
      const runner2 = new FakeRunnerAdapter({
        onSpawn: (req, handle) => {
          if (req.agent === "troop-verifier" && req.nodeId.startsWith("final:verify:")) {
            finalCount2++;
            if (finalCount2 === 1) {
              firstFinalHandle2 = handle;
              return;
            }
            handle.complete({ structuredOutput: passVerdict("Clean pass") });
            return;
          }
          const taskId = req.nodeId.split(":")[0];
          writeRelFile(req.cwd, `src/${taskId}.ts`, `export const ${taskId} = 1;\n`);
          handle.complete();
        },
      });
      // Prevent stop() from immediately emitting stopped so we can simulate a late completed verdict racing with abort
      const origStop = runner2.stop.bind(runner2);
      runner2.stop = async (runId: string) => {
        if (firstFinalHandle2 && runId === firstFinalHandle2.runId) {
          runner2.stops.push(runId);
          return;
        }
        return origStop(runId);
      };

      const ctrl2 = await TroopController.createFromPlan(
        {
          goal: "verifying_final late completed verdict race",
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
          repoRoot: repo2.repoRoot,
          worktreeManager: wm2,
          runner: runner2,
          config: { verifierPolicy: "off", finalAdversarialReview: true },
        },
      );
      controllersToClose.push(ctrl2);

      await waitForCondition(
        () =>
          ctrl2.store.getRun()?.status === "verifying_final" &&
          firstFinalHandle2 !== undefined,
      );

      // Cancel verifying_final by adding t2
      const mut2 = await ctrl2.mutateDag({
        addTasks: [
          {
            id: "t2",
            title: "Task 2",
            description: "Write src/t2.ts",
            ownedPaths: ["src/t2.ts"],
            acceptanceCriteria: ["ok"],
          },
        ],
      });
      assert.equal(mut2.ok, true);

      // Simulate stale verifier emitting a completed contract_gap escalation after cancellation
      firstFinalHandle2!.complete({
        structuredOutput: {
          pass: false,
          blockers: [],
          escalation: {
            kind: "contract_gap",
            summary: "Stale contract gap from cancelled final verify",
            affectedPaths: ["src/t1.ts"],
          },
          nonBlockingNotes: [],
        } satisfies VerifierVerdict,
      });

      const done2 = await ctrl2.waitUntilSettled();
      assert.equal(done2.status, "completed");

      const warnings = ctrl2
        .getBlackboard()
        .filter((e) => e.kind === "warning");
      assert.equal(warnings.length, 0);
      const verdicts2 = ctrl2
        .getRecentAuditEvents(100)
        .filter((e) => e.type === "final_verifier_verdict");
      assert.equal(verdicts2.length, 1);
      assert.equal(verdicts2[0].verdict.pass, true);
    }
  });

  it("10. [P1] avoids autonomous self-stagnation when resume: false while still counting autoAmendmentsUsed", async () => {
    const { repoRoot, cacheRoot } = initTempGitRepo();
    const wm = await WorktreeManager.create(repoRoot, { cacheRoot });

    let t1Attempts = 0;
    const runner = new FakeRunnerAdapter({
      onSpawn: (req, handle) => {
        const taskId = req.nodeId.split(":")[0];
        if (taskId === "t1") {
          t1Attempts++;
          if (t1Attempts === 1) {
            handle.fail("First attempt failed");
            return;
          }
          writeRelFile(req.cwd, "src/t1.ts", "export const t1 = 1;\n");
          handle.complete();
          return;
        }
        writeRelFile(req.cwd, `src/${taskId}.ts`, `export const ${taskId} = 1;\n`);
        handle.complete();
      },
    });

    const controller = await TroopController.createFromPlan(
      {
        goal: "Autonomous resume:false non-stagnation",
        contractsMarkdown: "# Contracts\n- Rule 1\n",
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
          verifierPolicy: "off",
          maxRetriesPerTask: 0,
          maxAutoRemediations: 1,
          maxAutoAmendments: 1,
        },
      },
    );
    controllersToClose.push(controller);

    const paused = await controller.waitUntilSettled();
    assert.equal(paused.status, "paused");
    assert.equal(paused.pauseReason, "task_failed");

    // Step 1: autonomous mutation with resume: false (including additive amendContracts)
    const step1 = await controller.mutateDag({
      amendContracts: {
        contracts: "# Contracts\n- Rule 1\n- Rule 2\n",
        summary: "Clarify rule 2",
      },
      addTasks: [
        {
          id: "t_helper",
          title: "Helper",
          description: "Write src/t_helper.ts",
          ownedPaths: ["src/t_helper.ts"],
          acceptanceCriteria: ["ok"],
        },
      ],
      resume: false,
      isAutonomousTurn: true,
    });
    assert.equal(step1.ok, true);
    assert.equal(controller.store.getRun()?.autoRemediationsUsed ?? 0, 0);
    assert.equal(controller.store.getRun()?.lastFailureSignature, undefined);
    assert.equal(controller.store.getRun()?.autoAmendmentsUsed, 1);

    // Step 2: second autonomous amendContracts MUST be blocked by autoAmendmentsUsed cap
    const extraAmend = await controller.mutateDag({
      amendContracts: {
        contracts: "# Contracts\n- Rule 1\n- Rule 2\n- Rule 3\n",
        summary: "Should exceed cap",
      },
      resume: false,
      isAutonomousTurn: true,
    });
    assert.equal(extraAmend.ok, false);
    assert.equal(extraAmend.humanDecisionRequired, true);

    // Step 3: autonomous retryTasks + resume: true MUST succeed (NOT self-stagnated!)
    const step2 = await controller.mutateDag({
      retryTasks: [{ taskId: "t1", hint: "Now retry with helper" }],
      resume: true,
      isAutonomousTurn: true,
    });
    assert.equal(step2.ok, true);
    assert.equal(controller.store.getRun()?.autoRemediationsUsed, 1);
    assert.ok(controller.store.getRun()?.lastFailureSignature);

    const done = await controller.waitUntilSettled();
    assert.equal(done.status, "completed");
  });

  it("11. [P1] prevents skipPerMergeVerify: true leaf-task bypass via skipTaskIds or updateTasks", async () => {
    const { repoRoot, cacheRoot } = initTempGitRepo();
    const wm = await WorktreeManager.create(repoRoot, { cacheRoot });

    const handles = new Map<string, { req: SpawnRequest; handle: FakeRunHandle }>();
    const runner = new FakeRunnerAdapter({
      onSpawn: (req, handle) => {
        const taskId = req.nodeId.split(":")[0];
        handles.set(taskId, { req, handle });
      },
    });

    const controller = await TroopController.createFromPlan(
      {
        goal: "skipPerMergeVerify bypass guard",
        contractsMarkdown: "# Contracts\n",
        tasks: [
          {
            id: "t1",
            title: "Intermediate",
            description: "Write src/t1.ts",
            ownedPaths: ["src/t1.ts"],
            acceptanceCriteria: ["ok"],
            skipPerMergeVerify: true,
          },
          {
            id: "t2",
            title: "Leaf",
            description: "Write src/t2.ts",
            dependsOn: ["t1"],
            ownedPaths: ["src/t2.ts"],
            acceptanceCriteria: ["ok"],
          },
        ],
      },
      {
        repoRoot,
        worktreeManager: wm,
        runner,
        config: { verifierPolicy: "off" },
      },
    );
    controllersToClose.push(controller);

    await waitForCondition(() => handles.has("t1"));

    // Skipping t2 while t1 (skipPerMergeVerify: true) is still non-integrated MUST be rejected
    await assert.rejects(
      () =>
        controller.mutateDag({
          skipTaskIds: [{ taskId: "t2" }],
        }),
      /skipPerMergeVerify.*intermediate/i,
    );

    // Removing t1 from t2.dependsOn via updateTasks MUST also be rejected
    await assert.rejects(
      () =>
        controller.mutateDag({
          updateTasks: [{ taskId: "t2", dependsOn: [] }],
        }),
      /skipPerMergeVerify.*intermediate/i,
    );

    // Once t1 integrates, skipping t2 is allowed
    const t1 = handles.get("t1")!;
    writeRelFile(t1.req.cwd, "src/t1.ts", "export const t1 = 1;\n");
    t1.handle.complete();

    await waitForCondition(
      () => controller.store.getTask("t1")?.status === "integrated",
    );
    await controller.pause({ stopActive: true });
    await waitForCondition(
      () =>
        controller.store.getRun()?.status === "paused" &&
        controller.store.getTask("t2")?.status === "ready",
    );

    const skipRes = await controller.mutateDag({
      skipTaskIds: [{ taskId: "t2" }],
      resume: true,
    });
    assert.equal(skipRes.ok, true);

    const done = await controller.waitUntilSettled();
    assert.equal(done.status, "completed");
  });

  it("12. [P1] resolves pending waitUntilSettled() waiters when shutdown() is called mid-run", async () => {
    const { repoRoot, cacheRoot } = initTempGitRepo();
    const wm = await WorktreeManager.create(repoRoot, { cacheRoot });

    let spawned = false;
    const runner = new FakeRunnerAdapter({
      onSpawn: () => {
        spawned = true;
      },
    });

    const controller = await TroopController.createFromPlan(
      {
        goal: "shutdown resolves settledWaiters",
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
        config: { verifierPolicy: "off" },
      },
    );
    controllersToClose.push(controller);

    await waitForCondition(() => spawned);

    const settledPromise = controller.waitUntilSettled();
    await controller.shutdown();

    const snap = await Promise.race([
      settledPromise,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("waitUntilSettled hung after shutdown()")), 2000),
      ),
    ]);
    assert.equal(snap.id, controller.runId);
    assert.equal(snap.status, "running");
  });

  it("13. [P1] recordExternalBudget meters mid-wave scout spend, appends audit event, and enforces ceilings", async () => {
    const { repoRoot, cacheRoot } = initTempGitRepo();
    const wm = await WorktreeManager.create(repoRoot, { cacheRoot });

    let t1Handle: FakeRunHandle | undefined;
    let t1Req: SpawnRequest | undefined;
    const runner = new FakeRunnerAdapter({
      onSpawn: (req, handle) => {
        t1Req = req;
        t1Handle = handle;
      },
    });

    let stateChanges = 0;
    const controller = await TroopController.createFromPlan(
      {
        goal: "External budget metering",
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
            dependsOn: ["t1"],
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
          maxBudgetUsd: 0.1,
        },
        onStateChange: () => {
          stateChanges++;
        },
      },
    );
    controllersToClose.push(controller);

    await waitForCondition(() => t1Handle !== undefined);
    const beforeStateChanges = stateChanges;

    // Record mid-wave scout spend that crosses maxBudgetUsd ($0.12 >= $0.10)
    const updated = await controller.recordExternalBudget("mid-wave-scout", {
      spawnsUsed: 1,
      inputTokens: 1200,
      outputTokens: 400,
      estimatedCostUsd: 0.12,
    });
    assert.ok(updated);
    assert.equal(updated!.budget.spawnsUsed, 2); // 1 worker + 1 external scout
    assert.equal(updated!.budget.inputTokens, 1200);
    assert.equal(updated!.budget.outputTokens, 400);
    assert.ok(Math.abs(updated!.budget.estimatedCostUsd - 0.12) < 1e-9);
    assert.ok(stateChanges > beforeStateChanges);

    const budgetEvents = controller
      .getRecentAuditEvents(50)
      .filter((e) => e.type === "budget_updated" && e.runnerRunId === "mid-wave-scout");
    assert.equal(budgetEvents.length, 1);

    // Complete t1 -> wave MUST drain-pause with budget_exceeded without merging or spawning t2!
    writeRelFile(t1Req!.cwd, "src/t1.ts", "export const t1 = 1;\n");
    t1Handle!.complete();

    const paused = await controller.waitUntilSettled();
    assert.equal(paused.status, "paused");
    assert.equal(paused.pauseReason, "budget_exceeded");
    assert.equal(controller.store.getTask("t1")?.status, "queued_for_merge");
    assert.equal(controller.store.getTask("t2")?.status, "pending");
  });

  it("14. [P2] createFromPlan rollback aborts started runs, cleans worktrees before rmSync(runDir), and leaves zero leaked dirs or branches", async () => {
    const { repoRoot, cacheRoot } = initTempGitRepo();
    const wm = await WorktreeManager.create(repoRoot, { cacheRoot });

    const order: string[] = [];
    const origCleanup = wm.cleanupRunWorktrees.bind(wm);
    wm.cleanupRunWorktrees = async (runId, deleteBranches) => {
      // Verify runDir STILL exists when cleanupRunWorktrees runs (cleanupRunWorktrees BEFORE rmSync(runDir))
      const runDir = path.join(repoRoot, ".pi", "troop", runId);
      order.push(`cleanup:runDirExists=${existsSync(runDir)}`);
      return origCleanup(runId, deleteBranches);
    };

    const runner = new FakeRunnerAdapter();
    // Force startLoop to fail via throwing on first worker dispatch inside startLoop -> tick
    const origEnsureWorker = wm.ensureWorkerWorktree.bind(wm);
    wm.ensureWorkerWorktree = async () => {
      throw new Error("Simulated post-start worktree failure");
    };

    await assert.rejects(
      () =>
        TroopController.createFromPlan(
          {
            goal: "Rollback ordering test",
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
            config: { verifierPolicy: "off" },
          },
        ),
      /Simulated post-start worktree failure/,
    );

    wm.ensureWorkerWorktree = origEnsureWorker;
    wm.cleanupRunWorktrees = origCleanup;

    assert.deepEqual(order, ["cleanup:runDirExists=true"]);
    assert.deepEqual(listTroopRunDirs(repoRoot), []);
    assert.deepEqual(listTroopBranches(repoRoot), []);
  });

  it("15. steers verifying and queued_for_merge tasks seamlessly without rejecting or merging stale code", async () => {
    const { repoRoot, cacheRoot } = initTempGitRepo();
    const wm = await WorktreeManager.create(repoRoot, { cacheRoot });

    let workerCalls = 0;
    let verifierHandle: FakeRunHandle | undefined;
    let sawSteeredPromptOnSecondAttempt = false;
    const runner = new FakeRunnerAdapter({
      onSpawn: async (req, handle) => {
        if (req.agent === "troop-worker") {
          workerCalls++;
          if (workerCalls === 2) {
            sawSteeredPromptOnSecondAttempt = req.task.includes("Switch to v2 helper");
          }
          writeRelFile(
            req.cwd,
            "src/t1.ts",
            `export const version = ${workerCalls};\n`,
          );
          handle.complete({ output: `worker attempt ${workerCalls}` });
          return;
        }
        if (req.agent === "troop-verifier") {
          if (!verifierHandle) {
            // Hold the first verification open so we can steer while status === "verifying"!
            verifierHandle = handle;
            return;
          }
          handle.complete({
            structuredOutput: {
              pass: true,
              blockers: [],
              nonBlockingNotes: [],
            },
          });
        }
      },
    });

    const controller = await TroopController.createFromPlan(
      {
        goal: "Mid-verify steering test",
        contractsMarkdown: "# Contracts\n",
        tasks: [
          {
            id: "t1",
            title: "Task 1",
            description: "Write src/t1.ts",
            ownedPaths: ["src/t1.ts"],
            acceptanceCriteria: ["src/t1.ts exists"],
          },
        ],
      },
      {
        repoRoot,
        worktreeManager: wm,
        runner,
        config: {
          verifierPolicy: "always",
          finalAdversarialReview: false,
        },
      },
    );
    controllersToClose.push(controller);

    // Wait until t1 enters verifying with the verifier held open
    await waitForCondition(
      () =>
        controller.store.getTask("t1")?.status === "verifying" &&
        verifierHandle !== undefined,
    );

    // Steer t1 WHILE it is verifying — must succeed (queued_note), NOT reject!
    const steerRes = await controller.mutateDag({
      steerTasks: [{ taskId: "t1", message: "Switch to v2 helper" }],
    });
    assert.equal(steerRes.ok, true);
    assert.equal(steerRes.steeredResults?.[0]?.mode, "queued_note");

    // Now let the first verifier pass: Step 5 MUST see the new steering note and
    // re-queue t1 cleanly instead of integrating stale attempt #1!
    verifierHandle!.complete({
      structuredOutput: {
        pass: true,
        blockers: [],
        nonBlockingNotes: [],
      },
    });

    const completed = await controller.waitUntilSettled();
    assert.equal(completed.status, "completed");
    assert.equal(workerCalls, 2);
    assert.equal(sawSteeredPromptOnSecondAttempt, true);
    const diffOut = await controller.diff("t1");
    assert.match(diffOut.patch, /export const version = 2;/);
  });

  it("16. steers a queued_for_merge task cleanly while paused and re-runs with the steering note", async () => {
    const { repoRoot, cacheRoot } = initTempGitRepo();
    const wm = await WorktreeManager.create(repoRoot, { cacheRoot });

    let t1Calls = 0;
    let sawNoteOnRerun = false;
    let t1FirstHandle: FakeRunHandle | undefined;
    const runner = new FakeRunnerAdapter({
      onSpawn: async (req, handle) => {
        if (req.agent === "troop-worker") {
          t1Calls++;
          if (t1Calls === 1) {
            t1FirstHandle = handle;
            writeRelFile(req.cwd, "src/t1.ts", "export const v = 1;\n");
            return;
          }
          sawNoteOnRerun = req.task.includes("Use strict mode");
          writeRelFile(req.cwd, "src/t1.ts", "export const v = 2;\n");
          handle.complete({ output: "attempt 2" });
        }
      },
    });

    const controller = await TroopController.createFromPlan(
      {
        goal: "Steer queued_for_merge",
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
        config: { verifierPolicy: "off", finalAdversarialReview: false },
      },
    );
    controllersToClose.push(controller);

    await waitForCondition(() => t1FirstHandle !== undefined);
    // Pause gracefully (drain) so t1 lands in queued_for_merge when it completes
    const pausePromise = controller.pause({ stopActive: false });
    t1FirstHandle!.complete({ output: "attempt 1" });
    await pausePromise;
    await waitForCondition(
      () =>
        controller.store.getRun()?.status === "paused" &&
        controller.store.getTask("t1")?.status === "queued_for_merge",
    );

    const steerQueued = await controller.mutateDag({
      steerTasks: [{ taskId: "t1", message: "Use strict mode" }],
      resume: true,
    });
    assert.equal(steerQueued.ok, true);
    assert.equal(steerQueued.steeredResults?.[0]?.mode, "retry_with_note");

    const done = await controller.waitUntilSettled();
    assert.equal(done.status, "completed");
    assert.equal(t1Calls, 2);
    assert.equal(sawNoteOnRerun, true);
  });
});
