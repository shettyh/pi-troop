import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { getRunBridge, readWorkerBinding } from "../src/bridge.ts";
import { TroopController } from "../src/controller.ts";
import { countFailedAttempts } from "../src/dag.ts";
import { UnixSocketBridgeClient } from "../src/ipc-bridge.ts";
import { FakeRunnerAdapter } from "../src/runner/fake.ts";
import type {
  ContractAmendmentDraft,
  RunnerStatusSnapshot,
  ScoutDraft,
  VerifierVerdict,
} from "../src/types.ts";
import { WorktreeManager, integrationRef } from "../src/worktree.ts";

const tempDirs: string[] = [];
const controllersToClose: TroopController[] = [];
let savedSockDir: string | undefined;

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function cleanGitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.com",
    GIT_TERMINAL_PROMPT: "0",
  };
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  delete env.GIT_INDEX_FILE;
  delete env.GIT_COMMON_DIR;
  return env;
}

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: cleanGitEnv(),
  }).trim();
}

function initTempGitRepo(): {
  repoRoot: string;
  cacheRoot: string;
  baseCommit: string;
} {
  const repoRoot = makeTempDir("pi-troop-p2-repo-");
  const cacheRoot = makeTempDir("pi-troop-p2-cache-");
  git(repoRoot, ["init", "-b", "main"]);
  mkdirSync(path.join(repoRoot, "src"), { recursive: true });
  writeFileSync(path.join(repoRoot, "README.md"), "# Phase 2 Repo\n", "utf8");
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

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 5000,
): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
    }
    await new Promise((r) => setTimeout(r, 15));
  }
}

afterEach(async () => {
  while (controllersToClose.length > 0) {
    const ctrl = controllersToClose.pop()!;
    await ctrl.shutdown();
  }
  if (savedSockDir !== undefined) {
    process.env.PI_TROOP_SOCK_DIR = savedSockDir;
    savedSockDir = undefined;
  } else {
    delete process.env.PI_TROOP_SOCK_DIR;
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("TroopController Phase 2 E2E (Proposals, Amendments, rpc_detached)", () => {
  it("1. human_gate proposals: atomic blocks holds, verifier visibility, non-blocking independent branches, quiescence park, and approve/reject", async () => {
    const { repoRoot, cacheRoot } = initTempGitRepo();
    const wm = await WorktreeManager.create(repoRoot, { cacheRoot });

    const draft: ScoutDraft = {
      swarmRecommendation: { recommended: true, rationale: "Multi-task DAG" },
      contractsMarkdown: "# Contracts v1\n- Implement modules cleanly.\n",
      tasks: [
        {
          id: "t1",
          title: "Core module",
          description: "Implement core",
          dependsOn: [],
          ownedPaths: ["src/core.ts"],
          acceptanceCriteria: ["src/core.ts exists"],
        },
        {
          id: "t2",
          title: "Consumer wiring",
          description: "Wire core into app",
          dependsOn: ["t1"],
          ownedPaths: ["src/app.ts"],
          acceptanceCriteria: ["src/app.ts exists"],
        },
        {
          id: "t3",
          title: "Docs update",
          description: "Update docs",
          dependsOn: ["t1"],
          ownedPaths: ["docs/guide.md"],
          acceptanceCriteria: ["docs/guide.md exists"],
        },
        {
          id: "t4",
          title: "Independent util",
          description: "Independent helper",
          dependsOn: [],
          ownedPaths: ["src/util.ts"],
          acceptanceCriteria: ["src/util.ts exists"],
        },
      ],
      suggestedPerMergeVerifyCommands: [],
      suggestedFinalVerifyCommands: [],
      assumptions: [],
      risks: [],
    };

    const alerts: string[] = [];
    const verifierPrompts: string[] = [];
    const workerOrder: string[] = [];
    let t4DeferredHandle: ReturnType<FakeRunnerAdapter["getHandle"]> | undefined;

    const runner = new FakeRunnerAdapter({
      onSpawn: async (req, handle) => {
        if (req.agent === "troop-scout") {
          handle.complete({ structuredOutput: draft });
          return;
        }
        if (req.agent === "troop-verifier") {
          verifierPrompts.push(req.task);
          handle.complete({ structuredOutput: passVerdict() });
          return;
        }

        const taskId = req.nodeId.split(":")[0];
        workerOrder.push(taskId);
        const binding = readWorkerBinding(req.cwd);
        const bridge = getRunBridge(binding.runId)!;

        if (taskId === "t1") {
          writeRelFile(req.cwd, "src/core.ts", "export const core = 1;\n");
          // Propose p1 blocking t2 and p2 blocking t3
          await bridge.proposeTask!(binding.token, {
            title: "Adapter bridge",
            description: "Add adapter needed before app wiring",
            dependsOn: ["t1"],
            blocks: ["t2"],
            ownedPaths: ["src/adapter.ts"],
            acceptanceCriteria: ["src/adapter.ts exports adapter"],
            rationale: "App expects adapter interface",
          });
          await bridge.proposeTask!(binding.token, {
            title: "Extra doc note",
            description: "Extra guide note",
            dependsOn: ["t1"],
            blocks: ["t3"],
            ownedPaths: ["docs/extra.md"],
            acceptanceCriteria: ["docs/extra.md exists"],
            rationale: "Optional note",
          });
          handle.complete({ output: "t1 done" });
          return;
        }

        if (taskId === "t4") {
          // Hold t4 briefly so we can verify t4 runs while t1's proposals are pending
          t4DeferredHandle = handle;
          writeRelFile(req.cwd, "src/util.ts", "export const util = 4;\n");
          return;
        }

        if (taskId === "t_prop_1") {
          writeRelFile(req.cwd, "src/adapter.ts", "export const adapter = 1;\n");
          handle.complete({ output: "t_prop_1 done" });
          return;
        }

        if (taskId === "t2") {
          writeRelFile(req.cwd, "src/app.ts", "export const app = 2;\n");
          handle.complete({ output: "t2 done" });
          return;
        }

        if (taskId === "t3") {
          writeRelFile(req.cwd, "docs/guide.md", "# Guide\n");
          handle.complete({ output: "t3 done" });
          return;
        }
      },
    });

    const { controller } = await TroopController.startScout("Build core", {
      repoRoot,
      worktreeManager: wm,
      runner,
      config: { maxConcurrency: 4, proposalPolicy: "human_gate" },
      onAlert: (msg) => alerts.push(msg),
    });
    controllersToClose.push(controller);

    await controller.approveAndFreeze(draft);

    // Wait for t1 to integrate while t4 is still running
    await waitForCondition(
      () => controller.store.getTask("t1")?.status === "integrated",
    );

    // Verifier for t1 saw both pending proposals in its prompt!
    assert.ok(
      verifierPrompts.some(
        (p) => p.includes("Adapter bridge") && p.includes("Extra doc note"),
      ),
    );
    // Run stayed running (unrelated t4 still running) while t2 & t3 are HELD by proposals!
    assert.equal(controller.getSnapshot().run.status, "running");
    assert.equal(controller.getSnapshot().pendingProposalsCount, 2);
    assert.deepEqual([...controller.store.listHeldTaskIds()].sort(), ["t2", "t3"]);
    assert.equal(workerOrder.includes("t2"), false);
    assert.equal(workerOrder.includes("t3"), false);
    assert.ok(alerts.some((a) => a.includes("proposal(s) awaiting review")));

    // Complete unrelated t4 -> quiescence parks in paused(proposal_review), NOT verifying_final
    t4DeferredHandle!.complete({ output: "t4 done" });
    const pausedRun = await controller.waitUntilSettled();
    assert.equal(pausedRun.status, "paused");
    assert.equal(pausedRun.pauseReason, "proposal_review");
    assert.equal(controller.store.getTask("t4")?.status, "integrated");

    // Inspect proposals & diagnostics
    const pendingDiags = controller.listProposals("pending");
    assert.equal(pendingDiags.length, 2);
    const p1 = pendingDiags.find((d) => d.proposal.title === "Adapter bridge")!;
    const p2 = pendingDiags.find((d) => d.proposal.title === "Extra doc note")!;
    assert.deepEqual(p1.spliceableBlocks, ["t2"]);
    assert.deepEqual(p2.spliceableBlocks, ["t3"]);

    // Reject p2 -> t3 hold released; approve p1 -> t_prop_1 spliced before t2
    const rejectedP2 = await controller.rejectProposal(
      p2.proposal.id,
      "Not needed",
    );
    assert.equal(rejectedP2.status, "rejected");
    assert.equal(rejectedP2.rejectionReason, "Not needed");

    const approvedP1 = await controller.approveProposal(p1.proposal.id);
    assert.equal(approvedP1.proposal.status, "approved");
    assert.equal(approvedP1.task.id, "t_prop_1");
    assert.equal(approvedP1.task.proposalDepth, 1);
    assert.equal(approvedP1.task.verifyCommands, undefined);
    assert.equal(approvedP1.task.skipPerMergeVerify, undefined);
    assert.equal(approvedP1.task.skipVerifier, undefined);

    // t2 now depends on t_prop_1 and was demoted ready -> pending
    const t2AfterSplice = controller.store.getTask("t2")!;
    assert.ok(t2AfterSplice.dependsOn.includes("t_prop_1"));
    assert.equal(t2AfterSplice.status, "pending");
    assert.deepEqual([...controller.store.listHeldTaskIds()], []);

    // Resume -> t_prop_1 runs BEFORE t2, t3 runs, everything integrates -> completed
    await controller.resume();
    const finalRun = await controller.waitUntilSettled();
    assert.equal(finalRun.status, "completed");
    assert.ok(workerOrder.indexOf("t_prop_1") < workerOrder.indexOf("t2"));
    assert.equal(controller.store.getTask("t_prop_1")?.status, "integrated");
    assert.equal(controller.store.getTask("t2")?.status, "integrated");
    assert.equal(controller.store.getTask("t3")?.status, "integrated");
  });

  it("2. auto_admit splicing, structural rejection, non-spliceable fallback, quiescence precedence over task_failed, and live override approval", async () => {
    const { repoRoot, cacheRoot } = initTempGitRepo();
    const wm = await WorktreeManager.create(repoRoot, { cacheRoot });

    const draft: ScoutDraft = {
      swarmRecommendation: { recommended: true, rationale: "Parallel branches" },
      contractsMarkdown: "# Contracts v1\n",
      tasks: [
        {
          id: "t1",
          title: "Proposer",
          description: "Proposes 3 tasks",
          dependsOn: [],
          ownedPaths: ["src/t1.ts"],
          acceptanceCriteria: ["src/t1.ts exists"],
        },
        {
          id: "t2",
          title: "Spliceable target",
          description: "Waits for t1",
          dependsOn: ["t1"],
          ownedPaths: ["src/t2.ts"],
          acceptanceCriteria: ["src/t2.ts exists"],
        },
        {
          id: "t_busy",
          title: "Already running target",
          description: "Runs concurrently with t1",
          dependsOn: [],
          ownedPaths: ["src/busy.ts"],
          acceptanceCriteria: ["src/busy.ts exists"],
        },
        {
          id: "t_fail",
          title: "Failing branch",
          description: "Exhausts retries",
          dependsOn: [],
          ownedPaths: ["src/fail.ts"],
          acceptanceCriteria: ["never passes"],
        },
      ],
      suggestedPerMergeVerifyCommands: [],
      suggestedFinalVerifyCommands: [],
      assumptions: [],
      risks: [],
    };

    let busyHandle: ReturnType<FakeRunnerAdapter["getHandle"]> | undefined;
    let t1Handle: ReturnType<FakeRunnerAdapter["getHandle"]> | undefined;

    const runner = new FakeRunnerAdapter({
      onSpawn: async (req, handle) => {
        if (req.agent === "troop-scout") {
          handle.complete({ structuredOutput: draft });
          return;
        }
        if (req.agent === "troop-verifier") {
          handle.complete({ structuredOutput: passVerdict() });
          return;
        }

        const taskId = req.nodeId.split(":")[0];
        if (taskId === "t_busy") {
          writeRelFile(req.cwd, "src/busy.ts", "export const busy = 1;\n");
          busyHandle = handle;
          return;
        }
        if (taskId === "t_fail") {
          handle.fail("permanent worker crash");
          return;
        }
        if (taskId === "t1") {
          const binding = readWorkerBinding(req.cwd);
          const bridge = getRunBridge(binding.runId)!;
          writeRelFile(req.cwd, "src/t1.ts", "export const t1 = 1;\n");
          // 1) Valid auto-admit proposal splicing before pending t2
          await bridge.proposeTask!(binding.token, {
            title: "Auto-spliced helper",
            description: "Should auto-admit",
            dependsOn: ["t1"],
            blocks: ["t2"],
            ownedPaths: ["src/auto.ts"],
            acceptanceCriteria: ["src/auto.ts exists"],
            rationale: "Needed before t2",
          });
          // 2) Structurally invalid proposal (protected path .git/config) -> auto-rejected
          await bridge.proposeTask!(binding.token, {
            title: "Bad protected edit",
            description: "Touches protected path",
            dependsOn: ["t1"],
            ownedPaths: [".git/config"],
            acceptanceCriteria: ["bad"],
            rationale: "should fail Stage 1",
          });
          // 3) Valid proposal blocking leased/running t_busy -> defers while t_busy runs,
          //    then auto-converts blocks: ["t_busy"] -> dependsOn: ["t1", "t_busy"] once t_busy integrates!
          await bridge.proposeTask!(binding.token, {
            title: "Follow-up for busy",
            description: "Deferred while t_busy is running, converts once integrated",
            dependsOn: ["t1"],
            blocks: ["t_busy"],
            ownedPaths: ["src/busy_followup.ts"],
            acceptanceCriteria: ["src/busy_followup.ts exists"],
            rationale: "Discovered extra call site",
          });
          // 4) Valid proposal blocking failed t_fail -> cannot auto-convert; falls back to proposal_review!
          await bridge.proposeTask!(binding.token, {
            title: "Follow-up for failed",
            description: "Needs human review because t_fail is failed",
            dependsOn: ["t1"],
            blocks: ["t_fail"],
            ownedPaths: ["src/fail_followup.ts"],
            acceptanceCriteria: ["src/fail_followup.ts exists"],
            rationale: "Needs manual override once t_fail settles",
          });
          t1Handle = handle;
          return;
        }
        if (taskId === "t_prop_1") {
          writeRelFile(req.cwd, "src/auto.ts", "export const auto = 1;\n");
          handle.complete({ output: "auto done" });
          return;
        }
        if (taskId === "t2") {
          writeRelFile(req.cwd, "src/t2.ts", "export const t2 = 2;\n");
          handle.complete({ output: "t2 done" });
          return;
        }
        if (taskId === "t_prop_2") {
          writeRelFile(
            req.cwd,
            "src/busy_followup.ts",
            "export const followup = 1;\n",
          );
          handle.complete({ output: "followup done" });
          return;
        }
        if (taskId === "t_prop_3") {
          writeRelFile(
            req.cwd,
            "src/fail_followup.ts",
            "export const failFollowup = 1;\n",
          );
          handle.complete({ output: "fail followup done" });
          return;
        }
      },
    });

    const { controller } = await TroopController.startScout("Auto admit test", {
      repoRoot,
      worktreeManager: wm,
      runner,
      config: {
        maxConcurrency: 4,
        maxRetriesPerTask: 0,
        maxAutoRemediations: 0,
        proposalPolicy: "auto_admit",
        onTaskFailure: "continue_independent",
      },
    });
    controllersToClose.push(controller);

    await controller.approveAndFreeze(draft);

    // Wait until t_busy and t1 are both running so t_busy is leased when t1 integrates
    await waitForCondition(() => Boolean(busyHandle && t1Handle));
    t1Handle!.complete({ output: "t1 done" });

    // Wait for t1, auto-admitted t_prop_1, and t2 to all integrate while t_busy is still running
    await waitForCondition(
      () => controller.store.getTask("t2")?.status === "integrated",
    );
    assert.equal(controller.store.getTask("t_prop_1")?.status, "integrated");

    // Bad protected proposal was auto-rejected in Stage 1
    const rejected = controller.listProposals("rejected");
    assert.equal(rejected.length, 1);
    assert.match(rejected[0].proposal.rejectionReason ?? "", /protected/i);

    // While t_busy is running: "Follow-up for busy" MUST stay deferred/pending (never inverted while running!)
    // and "Follow-up for failed" stays pending for review.
    const pendingWhileBusy = controller.listProposals("pending");
    assert.equal(pendingWhileBusy.length, 2);
    const busyProp = pendingWhileBusy.find(
      (p) => p.proposal.title === "Follow-up for busy",
    )!;
    assert.equal(busyProp.nonSpliceableBlocks[0]?.taskId, "t_busy");
    assert.equal(controller.store.getTask("t_prop_2"), undefined);

    // Now finish t_busy -> once t_busy integrates, deferred "Follow-up for busy" auto-converts
    // blocks: ["t_busy"] -> dependsOn: ["t1", "t_busy"] and auto-admits & integrates as t_prop_2!
    // Meanwhile "Follow-up for failed" (blocks: ["t_fail"]) cannot auto-convert, so quiescence
    // parks with pauseReason: "proposal_review" (precedence over task_failed)!
    busyHandle!.complete({ output: "busy done" });
    const parked = await controller.waitUntilSettled();
    assert.equal(parked.status, "paused");
    assert.equal(parked.pauseReason, "proposal_review");
    assert.equal(controller.store.getTask("t_fail")?.status, "failed");

    const tProp2 = controller.store.getTask("t_prop_2")!;
    assert.equal(tProp2.status, "integrated");
    assert.deepEqual(tProp2.dependsOn, ["t1", "t_busy"]);

    const pendingAfterBusy = controller.listProposals("pending");
    assert.equal(pendingAfterBusy.length, 1);
    assert.equal(pendingAfterBusy[0]!.proposal.title, "Follow-up for failed");
    assert.equal(controller.getSnapshot().pendingProposalsCount, 1);

    // Approving without clearing non-spliceable failed block fails cleanly
    await assert.rejects(
      () => controller.approveProposal(pendingAfterBusy[0]!.proposal.id),
      /non-spliceable/i,
    );

    // Approving with adjusted blocks: [] & dependsOn: ["t1"] succeeds!
    const admitted = await controller.approveProposal(
      pendingAfterBusy[0]!.proposal.id,
      {
        dependsOn: ["t1"],
        blocks: [],
      },
    );
    assert.equal(admitted.task.id, "t_prop_3");
    assert.deepEqual(admitted.task.dependsOn, ["t1"]);
  });

  it("3. discards proposals & releases holds on bounce, and arbitrates proposals on split-brain post-CAS recovery", async () => {
    const { repoRoot, cacheRoot } = initTempGitRepo();
    const wm = await WorktreeManager.create(repoRoot, { cacheRoot });

    const draft: ScoutDraft = {
      swarmRecommendation: { recommended: true, rationale: "Two tasks" },
      contractsMarkdown: "# Contracts v1\n",
      tasks: [
        {
          id: "t1",
          title: "First",
          description: "Writes src/a.ts",
          dependsOn: [],
          ownedPaths: ["src/a.ts"],
          acceptanceCriteria: ["src/a.ts exists"],
        },
        {
          id: "t2",
          title: "Second",
          description: "Writes src/b.ts",
          dependsOn: [],
          ownedPaths: ["src/b.ts"],
          acceptanceCriteria: ["src/b.ts exists"],
        },
      ],
      suggestedPerMergeVerifyCommands: [],
      suggestedFinalVerifyCommands: [],
      assumptions: [],
      risks: [],
    };

    let t1Attempt = 0;
    const runner = new FakeRunnerAdapter({
      onSpawn: async (req, handle) => {
        if (req.agent === "troop-scout") {
          handle.complete({ structuredOutput: draft });
          return;
        }
        if (req.agent === "troop-verifier") {
          handle.complete({ structuredOutput: passVerdict() });
          return;
        }
        const taskId = req.nodeId.split(":")[0];
        if (taskId === "t1") {
          t1Attempt++;
          const binding = readWorkerBinding(req.cwd);
          const bridge = getRunBridge(binding.runId)!;
          if (t1Attempt === 1) {
            // Propose blocking t2, then commit an out-of-scope file -> Step 1 bounce must discard proposal & release hold!
            await bridge.proposeTask!(binding.token, {
              title: "Bounced proposal",
              description: "Should be discarded",
              dependsOn: ["t1"],
              blocks: ["t2"],
              ownedPaths: ["src/c.ts"],
              acceptanceCriteria: ["ok"],
              rationale: "discard me",
            });
            writeRelFile(req.cwd, "src/a.ts", "export const a = 1;\n");
            writeRelFile(req.cwd, "src/out_of_scope.ts", "export const bad = 1;\n");
            handle.complete({ output: "attempt 1" });
          } else {
            writeRelFile(req.cwd, "src/a.ts", "export const a = 2;\n");
            handle.complete({ output: "attempt 2" });
          }
          return;
        }
        if (taskId === "t2") {
          writeRelFile(req.cwd, "src/b.ts", "export const b = 1;\n");
          handle.complete({ output: "t2 done" });
        }
      },
    });

    const { controller } = await TroopController.startScout("Bounce discard", {
      repoRoot,
      worktreeManager: wm,
      runner,
      config: { maxConcurrency: 1, maxRetriesPerTask: 2, proposalPolicy: "human_gate" },
    });
    controllersToClose.push(controller);

    await controller.approveAndFreeze(draft);
    const done = await controller.waitUntilSettled();
    assert.equal(done.status, "completed");

    // Attempt 1's proposal was discarded and never left a lingering hold on t2
    const discarded = controller.listProposals("discarded");
    assert.equal(discarded.length, 1);
    assert.equal(discarded[0].proposal.title, "Bounced proposal");
    assert.deepEqual([...controller.store.listHeldTaskIds()], []);
    await controller.shutdown();

    // --- Part B: Split-brain post-CAS crash recovery runs proposal arbitration atomically ---
    const { repoRoot: repo2, cacheRoot: cache2 } = initTempGitRepo();
    const wm2 = await WorktreeManager.create(repo2, { cacheRoot: cache2 });
    const runner2 = new FakeRunnerAdapter({
      onSpawn: (req, handle) => {
        if (req.agent === "troop-scout") {
          handle.complete({ structuredOutput: draft });
        }
      },
    });
    const { controller: c2 } = await TroopController.startScout("Split brain", {
      repoRoot: repo2,
      worktreeManager: wm2,
      runner: runner2,
      config: { proposalPolicy: "auto_admit" },
    });
    controllersToClose.push(c2);
    await c2.approveAndFreeze(draft);
    await c2.pause({ stopActive: true });
    await c2.waitUntilSettled();

    // Simulate a candidate commit that already advanced integrationRef before SQLite commit
    const runId = c2.runId;
    const baseSha = c2.store.getRun()!.expectedIntegrationSha;
    const wt = await wm2.ensureWorkerWorktree(runId, "t1", baseSha);
    writeRelFile(wt, "src/a.ts", "export const a = 99;\n");
    git(wt, ["add", "."]);
    git(wt, ["commit", "-m", "candidate"]);
    const candSha = git(wt, ["rev-parse", "HEAD"]);
    const cas = await wm2.advanceIntegrationRefCas(runId, candSha, baseSha);
    assert.equal(cas.ok, true);

    const winningAttempt = (c2.store.getTask("t1")?.attempts.length ?? 0) + 1;
    c2.store.updateTask("t1", {
      status: "verifying",
      leaseHeld: true,
      candidateCommitSha: candSha,
      attemptBaseSha: baseSha,
      activeContractVersion: 1,
    });
    c2.store.updateTask("t2", {
      status: "pending",
      leaseHeld: false,
      dependsOn: ["t1"],
    });
    const pSplit = c2.store.createProposal({
      proposedByTaskId: "t1",
      proposedByAttempt: winningAttempt,
      title: "Split-brain auto-admit",
      description: "Must auto-admit on split-brain recovery",
      dependsOn: ["t1"],
      blocks: ["t2"],
      ownedPaths: ["src/split.ts"],
      acceptanceCriteria: ["src/split.ts exists"],
      rationale: "Atomic recovery",
    });
    c2.store.placeProposalHolds(pSplit.id, ["t2"]);
    c2.store.updateRun({ status: "running", pauseReason: null });
    await c2.shutdown();

    const reopened = await TroopController.openRun(runId, {
      repoRoot: repo2,
      worktreeManager: wm2,
      runner: new FakeRunnerAdapter(),
    });
    controllersToClose.push(reopened);

    assert.equal(reopened.store.getTask("t1")?.status, "integrated");
    assert.equal(reopened.store.getRun()?.expectedIntegrationSha, candSha);
    assert.equal(reopened.store.getProposal(pSplit.id)?.status, "approved");
    assert.equal(reopened.store.getTask("t_prop_1")?.status, "ready");
    assert.ok(reopened.store.getTask("t2")!.dependsOn.includes("t_prop_1"));
    assert.equal(reopened.store.getTask("t2")?.status, "pending");
    assert.deepEqual([...reopened.store.listHeldTaskIds()], []);
  });

  it("4. mid-run contract amendment: contract_blocker cleanup, scout draftAmendment, applyAmendment whitelist vs reset (queued_for_merge & leased ready), and stale failed retry", async () => {
    const { repoRoot, cacheRoot } = initTempGitRepo();
    const wm = await WorktreeManager.create(repoRoot, { cacheRoot });

    const initialDraft: ScoutDraft = {
      swarmRecommendation: { recommended: true, rationale: "Amendment test" },
      contractsMarkdown:
        "# Contracts v1\n\n## Types\n`export interface User { id: string }`\n",
      tasks: [
        {
          id: "t1",
          title: "Integrated foundation",
          description: "Lands v1 types",
          dependsOn: [],
          ownedPaths: ["src/types.ts"],
          acceptanceCriteria: ["src/types.ts exports User"],
        },
        {
          id: "t2",
          title: "Blocker discoverer",
          description: "Finds missing email field on User",
          dependsOn: ["t1"],
          ownedPaths: ["src/auth.ts"],
          acceptanceCriteria: ["src/auth.ts uses User.email"],
        },
        {
          id: "t3",
          title: "Unaffected queued task",
          description: "Logger unrelated to User",
          dependsOn: ["t1"],
          ownedPaths: ["src/logger.ts"],
          acceptanceCriteria: ["src/logger.ts exports log"],
        },
        {
          id: "t4",
          title: "Affected queued task",
          description: "Profile uses User",
          dependsOn: ["t1"],
          ownedPaths: ["src/profile.ts"],
          acceptanceCriteria: ["src/profile.ts uses User.email"],
        },
        {
          id: "t5",
          title: "Leased retrying ready task",
          description: "Settings uses User",
          dependsOn: ["t1"],
          ownedPaths: ["src/settings.ts"],
          acceptanceCriteria: ["src/settings.ts uses User.email"],
        },
        {
          id: "t6",
          title: "Stale failed task",
          description: "Admin uses User",
          dependsOn: ["t1"],
          ownedPaths: ["src/admin.ts"],
          acceptanceCriteria: ["src/admin.ts uses User.email"],
        },
      ],
      suggestedPerMergeVerifyCommands: [],
      suggestedFinalVerifyCommands: [],
      assumptions: [],
      risks: [],
    };

    const amendDraftPayload: ContractAmendmentDraft = {
      summary: "Add email: string to User interface",
      amendedContractsMarkdown:
        "# Contracts v2\n\n## Types\n`export interface User { id: string; email: string }`\n",
      reconciliationTasks: [
        {
          id: "t_rec_1",
          title: "Update User interface in src/types.ts",
          description: "Add email: string to User",
          dependsOn: ["t1"],
          ownedPaths: ["src/types.ts"],
          acceptanceCriteria: ["User has email: string"],
        },
      ],
      staleTaskDispositions: [
        {
          taskId: "t3",
          action: "whitelist",
          rationale: "Logger does not reference User",
        },
        {
          taskId: "t4",
          action: "reset",
          rationale: "Profile must adopt User.email",
        },
        {
          taskId: "t5",
          action: "reset",
          rationale: "Settings must adopt User.email",
        },
      ],
    };

    const seenPromptsByTask = new Map<string, string[]>();
    let scoutCalls = 0;

    const runner = new FakeRunnerAdapter({
      onSpawn: async (req, handle) => {
        if (req.agent === "troop-scout") {
          scoutCalls++;
          if (scoutCalls === 1) {
            handle.complete({ structuredOutput: initialDraft });
          } else {
            // Amendment scout prompt must include contract_blocker & stale tasks
            assert.ok(req.task.includes("User interface missing email"));
            assert.ok(req.task.includes("t3"));
            assert.ok(req.task.includes("t4"));
            assert.ok(req.task.includes("t5"));
            handle.complete({ structuredOutput: amendDraftPayload });
          }
          return;
        }
        if (req.agent === "troop-verifier") {
          handle.complete({ structuredOutput: passVerdict() });
          return;
        }

        const taskId = req.nodeId.split(":")[0];
        const list = seenPromptsByTask.get(taskId) ?? [];
        list.push(req.task);
        seenPromptsByTask.set(taskId, list);

        if (taskId === "t1") {
          writeRelFile(
            req.cwd,
            "src/types.ts",
            "export interface User { id: string }\n",
          );
          handle.complete({ output: "t1 v1 done" });
          return;
        }

        if (taskId === "t2" && list.length === 1) {
          const binding = readWorkerBinding(req.cwd);
          const bridge = getRunBridge(binding.runId)!;
          await bridge.postBlackboard(binding.token, {
            kind: "discovery",
            summary: "Ephemeral note that should be discarded",
          });
          await bridge.proposeTask!(binding.token, {
            title: "Discarded proposal",
            description: "Should be discarded on contract_blocked",
            dependsOn: ["t2"],
            ownedPaths: ["src/discarded.ts"],
            acceptanceCriteria: ["x"],
            rationale: "discard",
          });
          await bridge.postBlackboard(binding.token, {
            kind: "contract_blocker",
            summary: "User interface missing email field required by auth",
            paths: ["src/types.ts", "src/auth.ts"],
          });
          handle.complete({ output: "blocked on contract" });
          return;
        }

        // Write valid v2 implementations for all remaining tasks after amendment
        const fileByTask: Record<string, [string, string]> = {
          t_rec_1: [
            "src/types.ts",
            "export interface User { id: string; email: string }\n",
          ],
          t2: ["src/auth.ts", "export const auth = 'v2';\n"],
          t3: ["src/logger.ts", "export const log = () => {};\n"],
          t4: ["src/profile.ts", "export const profile = 'v2';\n"],
          t5: ["src/settings.ts", "export const settings = 'v2';\n"],
          t6: ["src/admin.ts", "export const admin = 'v2';\n"],
        };
        const target = fileByTask[taskId];
        if (target) {
          writeRelFile(req.cwd, target[0], target[1]);
          handle.complete({ output: `${taskId} done` });
        }
      },
    });

    const { controller } = await TroopController.startScout("Amend flow", {
      repoRoot,
      worktreeManager: wm,
      runner,
      config: { maxConcurrency: 1 },
    });
    controllersToClose.push(controller);

    await controller.approveAndFreeze(initialDraft);
    const paused = await controller.waitUntilSettled();
    assert.equal(paused.status, "paused");
    assert.equal(paused.pauseReason, "contract_amendment");
    assert.equal(controller.store.getTask("t1")?.integratedContractVersion, 1);

    // Verify t2 contract_blocked exit cleaned non-blocker provisional note & proposal,
    // preserved contract_blocker, released leaseHeld, and did NOT consume retries!
    const t2 = controller.store.getTask("t2")!;
    assert.equal(t2.status, "ready");
    assert.equal(t2.leaseHeld, false);
    assert.equal(countFailedAttempts(t2), 0);
    assert.equal(t2.attempts[0]?.outcome, "contract_blocked");
    assert.equal(controller.store.listPendingContractBlockers().length, 1);
    assert.equal(controller.listProposals("discarded").length, 1);
    assert.equal(
      controller
        .store.readBlackboard({ includeProvisional: true })
        .filter((e) => e.kind === "discovery").length,
      0,
    );

    // Seed realistic stale v1 in-progress tasks before calling draftAmendment/applyAmendment:
    // - t3: queued_for_merge (v1, will be whitelisted)
    // - t4: queued_for_merge (v1, will be reset) with a pending proposal & provisional note
    // - t5: leased retrying ready (v1, had verify_cmd_failed retryContext, will be reset)
    // - t6: failed (v1, will be manually retried after amendment)
    const intSha = controller.store.getRun()!.expectedIntegrationSha;
    for (const id of ["t3", "t4", "t5", "t6"] as const) {
      const wt = await wm.ensureWorkerWorktree(controller.runId, id, intSha);
      writeRelFile(wt, `src/${id}_stale.ts`, `export const ${id} = "v1";\n`);
      if (id === "t3") {
        // Make t3 clean valid work on src/logger.ts so it integrates cleanly when whitelisted
        rmSync(path.join(wt, `src/${id}_stale.ts`));
        writeRelFile(wt, "src/logger.ts", "export const log = () => 'v1-ok';\n");
        git(wt, ["add", "."]);
        git(wt, ["commit", "-m", "t3 logger"]);
      }
    }

    controller.store.updateTask("t3", {
      status: "queued_for_merge",
      leaseHeld: true,
      activeContractVersion: 1,
      attemptBaseSha: intSha,
    });
    controller.store.updateTask("t4", {
      status: "queued_for_merge",
      leaseHeld: true,
      activeContractVersion: 1,
      attemptBaseSha: intSha,
    });
    controller.store.postBlackboardEntry({
      taskId: "t4",
      attempt: 1,
      kind: "interface_note",
      summary: "t4 stale v1 note",
    });
    controller.store.createProposal({
      proposedByTaskId: "t4",
      proposedByAttempt: 1,
      title: "t4 stale proposal",
      description: "Must be discarded on reset",
      dependsOn: ["t4"],
      ownedPaths: ["src/t4_extra.ts"],
      acceptanceCriteria: ["x"],
      rationale: "stale",
    });

    controller.store.recordAttempt("t5", {
      attempt: 1,
      contractVersion: 1,
      baseIntegrationSha: intSha,
      attemptBaseSha: intSha,
      outcome: "verify_cmd_failed",
      summary: "STALE_V1_FAILURE_MARKER_T5",
      startedAt: new Date().toISOString(),
      endedAt: new Date().toISOString(),
    });
    controller.store.setTaskRetryContext("t5", {
      failedCommand: "npm test",
      exitCode: 1,
      commandOutput: "STALE_V1_FAILURE_MARKER_T5",
    });
    controller.store.updateTask("t5", {
      status: "ready",
      leaseHeld: true,
      activeContractVersion: 1,
      attemptBaseSha: intSha,
    });

    controller.store.recordAttempt("t6", {
      attempt: 1,
      contractVersion: 1,
      baseIntegrationSha: intSha,
      attemptBaseSha: intSha,
      outcome: "verifier_rejected",
      summary: "STALE_V1_FAILURE_MARKER_T6",
      startedAt: new Date().toISOString(),
      endedAt: new Date().toISOString(),
    });
    controller.store.updateTask("t6", {
      status: "failed",
      leaseHeld: false,
      activeContractVersion: 1,
      attemptBaseSha: intSha,
    });

    // Stale task list includes queued_for_merge (t3, t4) and leased ready (t5), NOT failed t6 or unleased t2
    assert.deepEqual(
      controller.listStaleTasksForAmendment().map((t) => t.id),
      ["t3", "t4", "t5"],
    );

    // 1. Draft amendment via read-only scout
    const drafted = await controller.draftAmendment("Include email on User");
    assert.ok(drafted.contractsUnifiedDiff?.includes("-`export interface User { id: string }`"));
    assert.ok(drafted.contractsUnifiedDiff?.includes("+`export interface User { id: string; email: string }`"));

    // 2. Apply amendment atomically
    const applied = await controller.applyAmendment(drafted);
    assert.equal(applied.run.contractVersion, 2);
    assert.deepEqual(applied.whitelistedTaskIds, ["t3"]);
    assert.deepEqual(applied.resetTaskIds, ["t4", "t5"]);
    assert.equal(applied.addedTasks.map((t) => t.id).join(","), "t_rec_1");
    assert.equal(applied.resolvedBlockersCount, 1);

    // Contract blockers resolved to discarded; committed controller decision entry appended
    assert.equal(controller.store.listPendingContractBlockers().length, 0);
    const committedNotes = controller.store.readBlackboard({
      includeProvisional: false,
    });
    assert.ok(
      committedNotes.some(
        (e) =>
          e.taskId === "controller" &&
          e.status === "committed" &&
          e.summary.includes("v1 -> v2"),
      ),
    );

    // Whitelisted t3 kept queued_for_merge with bumped activeContractVersion = 2
    const t3After = controller.store.getTask("t3")!;
    assert.equal(t3After.status, "queued_for_merge");
    assert.equal(t3After.activeContractVersion, 2);
    assert.equal(t3After.leaseHeld, true);

    // Non-whitelisted t4 & t5 settled via contract_blocked: ready, leaseHeld=false,
    // provisional entries & proposals discarded, worktrees clean at integrationSha
    for (const id of ["t4", "t5"] as const) {
      const task = controller.store.getTask(id)!;
      assert.equal(task.status, "ready");
      assert.equal(task.leaseHeld, false);
      assert.equal(task.activeContractVersion, undefined);
      assert.equal(task.attemptBaseSha, intSha);
      assert.equal(
        task.attempts[task.attempts.length - 1]?.outcome,
        "contract_blocked",
      );
      const wtPath = wm.workerWorktreePath(controller.runId, id);
      assert.equal(git(wtPath, ["status", "--porcelain"]), "");
    }
    assert.equal(countFailedAttempts(controller.store.getTask("t5")!), 1); // unchanged!
    assert.equal(
      controller.store.listProposals({ taskId: "t4", status: "discarded" }).length,
      1,
    );

    // 3. Manual /troop retry on stale failed task t6 resets worktree & clears v1 failure packet
    await controller.retryTask("t6");
    const t6After = controller.store.getTask("t6")!;
    assert.equal(t6After.status, "ready");
    assert.equal(t6After.attemptBaseSha, intSha);
    assert.equal(
      git(wm.workerWorktreePath(controller.runId, "t6"), ["status", "--porcelain"]),
      "",
    );

    // 4. Resume and finish entire run under v2!
    await controller.resume();
    const completed = await controller.waitUntilSettled();
    assert.equal(completed.status, "completed");
    assert.equal(completed.contractVersion, 2);

    // Verify reset tasks (t4, t5, t6) received contract amendment update & ZERO stale v1 failure markers!
    for (const id of ["t4", "t5", "t6"] as const) {
      const prompt = seenPromptsByTask.get(id)?.[0] ?? "";
      assert.ok(prompt.includes("# Frozen Contract (v2)"), `${id} prompt missing v2`);
      assert.ok(
        prompt.includes("Contract Amendment Update"),
        `${id} prompt missing amendment update`,
      );
      assert.equal(
        prompt.includes("STALE_V1_FAILURE_MARKER"),
        false,
        `${id} prompt leaked stale v1 failure packet`,
      );
    }
  });

  it("5. rpc_detached lifecycle: UDS IPC bridge, steerTask, stall lastActivityAt probe, and /reload bridge-before-status reconciliation", async () => {
    savedSockDir = process.env.PI_TROOP_SOCK_DIR;
    const sockDir = makeTempDir("p2-sock-");
    process.env.PI_TROOP_SOCK_DIR = sockDir;

    const { repoRoot, cacheRoot } = initTempGitRepo();
    const wm = await WorktreeManager.create(repoRoot, { cacheRoot });

    const draft: ScoutDraft = {
      swarmRecommendation: { recommended: true, rationale: "RPC detached test" },
      contractsMarkdown: "# Contracts v1\n",
      tasks: [
        {
          id: "t1",
          title: "Detached worker 1",
          description: "Survives reload & gets steered",
          dependsOn: [],
          ownedPaths: ["src/w1.ts"],
          acceptanceCriteria: ["src/w1.ts exists"],
        },
        {
          id: "t2",
          title: "Detached worker 2",
          description: "Completes while parent reloads",
          dependsOn: [],
          ownedPaths: ["src/w2.ts"],
          acceptanceCriteria: ["src/w2.ts exists"],
        },
        {
          id: "t3",
          title: "Downstream blocked by t2 proposal",
          description: "Waits if held",
          dependsOn: [],
          ownedPaths: ["src/w3.ts"],
          acceptanceCriteria: ["src/w3.ts exists"],
        },
      ],
      suggestedPerMergeVerifyCommands: [],
      suggestedFinalVerifyCommands: [],
      assumptions: [],
      risks: [],
    };

    const alerts: string[] = [];
    let t1SpawnedRunId: string | undefined;
    let t1ActivityAdvancing = true;
    let t1StatusProbes = 0;
    let t1ActivitySeq = 1;
    const runner1 = new FakeRunnerAdapter({
      supportsSteer: true,
      onSpawn: async (req, handle) => {
        if (req.agent === "troop-scout") {
          handle.complete({ structuredOutput: draft });
          return;
        }
        if (req.agent === "troop-verifier") {
          handle.complete({ structuredOutput: passVerdict() });
          return;
        }
        // Keep t1 & t2 running (detached)
        const taskId = req.nodeId.split(":")[0];
        if (taskId === "t1") {
          t1SpawnedRunId = handle.runId;
          writeRelFile(req.cwd, "src/w1.ts", "export const w1 = 1;\n");
        } else if (taskId === "t2") {
          writeRelFile(req.cwd, "src/w2.ts", "export const w2 = 2;\n");
        }
      },
    });
    const origRunner1Status = runner1.status.bind(runner1);
    runner1.status = async (
      runIdOrAlias: string,
    ): Promise<RunnerStatusSnapshot> => {
      const snap = await origRunner1Status(runIdOrAlias);
      if (
        t1SpawnedRunId &&
        (runIdOrAlias === t1SpawnedRunId || snap.runId === t1SpawnedRunId) &&
        snap.state === "running"
      ) {
        if (t1ActivityAdvancing) {
          t1StatusProbes++;
          return {
            ...snap,
            lastActivityAt: new Date(
              Date.now() + 60_000 + t1ActivitySeq++ * 1000,
            ).toISOString(),
          };
        }
        return {
          ...snap,
          lastActivityAt: new Date(Date.now() - 60_000).toISOString(),
        };
      }
      if (snap.state === "running") {
        // Keep sibling t2 healthy while testing t1's stall watchdog transitions
        return {
          ...snap,
          lastActivityAt: new Date(
            Date.now() + 60_000 + t1ActivitySeq++ * 1000,
          ).toISOString(),
        };
      }
      return snap;
    };

    const { controller: ctrl1 } = await TroopController.startScout(
      "RPC detached test",
      {
        repoRoot,
        worktreeManager: wm,
        runner: runner1,
        config: {
          maxConcurrency: 2,
          workerExecutionMode: "rpc_detached",
          stallTimeoutMs: 150,
        },
        onAlert: (msg) => alerts.push(msg),
      },
    );
    controllersToClose.push(ctrl1);

    await ctrl1.approveAndFreeze(draft);
    await waitForCondition(
      () =>
        ctrl1.store.getTask("t1")?.status === "running" &&
        ctrl1.store.getTask("t2")?.status === "running" &&
        Boolean(ctrl1.store.getTask("t1")?.activeRunId) &&
        Boolean(ctrl1.store.getTask("t2")?.activeRunId),
    );

    const runId = ctrl1.runId;
    const sockPath = ctrl1.getBridgeSocketPath();
    assert.ok(sockPath && existsSync(sockPath));
    assert.equal(statSync(sockPath).mode & 0o777, 0o600);

    // Worker binding uses unix_socket + socketPath; SpawnRequest carries workerExecutionMode
    const t1Wt = wm.workerWorktreePath(runId, "t1");
    const t1Binding = readWorkerBinding(t1Wt);
    assert.equal(t1Binding.transport, "unix_socket");
    assert.equal(t1Binding.socketPath, sockPath);
    const workerReqs = runner1.getRequestsForAgent("troop-worker");
    assert.ok(workerReqs.every((r) => r.workerExecutionMode === "rpc_detached"));

    // Exercise real UDS client calls from detached worker t1 & t2
    const udsClient = new UnixSocketBridgeClient({ retryDelaysMs: [10, 20] });
    const postRes = await udsClient.postBlackboard(sockPath, t1Binding.token, {
      kind: "discovery",
      summary: "Posted over Unix domain socket",
    });
    assert.equal(postRes.entry.taskId, "t1");

    const t2Binding = readWorkerBinding(wm.workerWorktreePath(runId, "t2"));
    const propRes = await udsClient.proposeTask(sockPath, t2Binding.token, {
      title: "UDS proposed task",
      description: "Blocks t3",
      dependsOn: ["t2"],
      blocks: ["t3"],
      ownedPaths: ["src/uds_prop.ts"],
      acceptanceCriteria: ["src/uds_prop.ts exists"],
      rationale: "Proposed over UDS",
    });
    assert.equal(propRes.proposal.proposedByTaskId, "t2");

    // Live steerTask works on running worker, records audit event, and queues a note on pending task.
    const t1RunId = ctrl1.store.getTask("t1")!.activeRunId!;
    const t2RunId = ctrl1.store.getTask("t2")!.activeRunId!;
    const liveSteerRes = await ctrl1.steerTask("t1", "Use strict exports");
    assert.deepEqual(liveSteerRes, {
      mode: "live",
      taskId: "t1",
      message: "Use strict exports",
    });
    assert.deepEqual(runner1.steers, [
      { runId: t1RunId, message: "Use strict exports" },
    ]);
    assert.ok(
      ctrl1.store
        .readEvents()
        .some((e) => e.type === "worker_steered" && e.taskId === "t1"),
    );
    const queuedSteerRes = await ctrl1.steerTask("t3", "not running");
    assert.deepEqual(queuedSteerRes, {
      mode: "queued_note",
      taskId: "t3",
      message: "not running",
    });
    assert.deepEqual(ctrl1.store.getTask("t3")?.steeringNotes, ["not running"]);

    // Wait for >=2 watchdog status probes after steerTask (past stallTimeoutMs):
    // strictly advancing lastActivityAt refreshes the watchdog and suppresses false stalls!
    const probesBefore = t1StatusProbes;
    await waitForCondition(() => t1StatusProbes >= probesBefore + 2);
    assert.equal(
      ctrl1.store
        .readEvents()
        .some((e) => e.type === "stall_detected" && e.taskId === "t1"),
      false,
    );

    // Now freeze t1's lastActivityAt in the past -> next watchdog tick fires stall_detected with /troop steer hint!
    t1ActivityAdvancing = false;
    await waitForCondition(() =>
      ctrl1.store
        .readEvents()
        .some((e) => e.type === "stall_detected" && e.taskId === "t1"),
    );
    assert.ok(alerts.some((a) => a.includes("ask Pi in chat to steer it")));

    // Simulate /reload: shutdown() closes & unlinks UDS socket WITHOUT stopping detached runners!
    const stopsBeforeShutdown = runner1.stops.length;
    await ctrl1.shutdown();
    assert.equal(runner1.stops.length, stopsBeforeShutdown);
    assert.equal(existsSync(sockPath), false);

    // Simulate lost activeRunId on t1 (only pendingSpawnRequestId persisted) to test rpc-spawn- recovery
    // Re-open with a fresh FakeRunnerAdapter pre-seeded with:
    // - t1: still running (discoverable via rpc-spawn-<pendingSpawnRequestId>)
    // - t2: completed while parent was reloading (with usage!)
    const t1ReqId = workerReqs.find((r) => r.nodeId.startsWith("t1:"))!.requestId;
    const statusProbeSawSocketBound: boolean[] = [];

    const runner2 = new FakeRunnerAdapter({
      supportsSteer: true,
      onSpawn: (req, handle) => {
        if (req.agent === "troop-verifier") {
          handle.complete({ structuredOutput: passVerdict() });
          return;
        }
        const taskId = req.nodeId.split(":")[0];
        if (taskId === "t3") {
          writeRelFile(req.cwd, "src/w3.ts", "export const w3 = 3;\n");
          handle.complete({ output: "t3 done" });
        }
      },
    });
    const t1Seeded = runner2.seedDetachedRun({
      runId: t1RunId,
      requestId: t1ReqId,
      agent: "troop-worker",
      nodeId: "t1:work:1",
      state: "running",
      cwd: t1Wt,
    });
    runner2.seedDetachedRun({
      runId: t2RunId,
      agent: "troop-worker",
      nodeId: "t2:work:1",
      state: "completed",
      usage: { inputTokens: 120, outputTokens: 40, costUsd: 0.01 },
    });

    // Clear t1.activeRunId on disk so openRun must probe rpc-spawn-<t1ReqId>
    const origStatus = runner2.status.bind(runner2);
    runner2.status = async (
      runIdOrAlias: string,
    ): Promise<RunnerStatusSnapshot> => {
      statusProbeSawSocketBound.push(existsSync(sockPath));
      return origStatus(runIdOrAlias);
    };

    // Temporarily open store to clear t1.activeRunId cleanly
    const { TroopStore } = await import("../src/store.ts");
    const patchStore = new TroopStore(repoRoot, runId);
    patchStore.updateTask("t1", {
      activeRunId: null,
      pendingSpawnRequestId: t1ReqId,
    });
    patchStore.close();

    const ctrl2 = await TroopController.openRun(runId, {
      repoRoot,
      worktreeManager: wm,
      runner: runner2,
      autoResumeOnRecover: false,
    });
    controllersToClose.push(ctrl2);

    // CRITICAL INVARIANT: UDS bridge socket was ALREADY bound BEFORE runner.status() probed!
    assert.ok(statusProbeSawSocketBound.length >= 2);
    assert.ok(statusProbeSawSocketBound.every((bound) => bound === true));

    // t1 recovered activeRunId via rpc-spawn- and stayed running; surviving worker can STILL call UDS!
    assert.equal(ctrl2.store.getTask("t1")?.status, "running");
    assert.equal(ctrl2.store.getTask("t1")?.activeRunId, t1RunId);
    const readAfterReload = await udsClient.readBlackboard(
      sockPath,
      t1Binding.token,
      {},
    );
    assert.ok(
      readAfterReload.entries.some(
        (e) => e.summary === "Posted over Unix domain socket",
      ),
    );

    // t2 recovered as queued_for_merge, accounted usage, AND placed proposal_holds on t3!
    assert.equal(ctrl2.store.getTask("t2")?.status, "queued_for_merge");
    assert.equal(ctrl2.store.getRun()?.budget.inputTokens, 120);
    assert.deepEqual([...ctrl2.store.listHeldTaskIds()], ["t3"]);

    // Run is paused(recovered); surviving t1 completes cleanly into queued_for_merge
    assert.equal(ctrl2.store.getRun()?.status, "paused");
    assert.equal(ctrl2.store.getRun()?.pauseReason, "recovered");
    t1Seeded.complete({ output: "t1 finished after reload" });
    await waitForCondition(
      () => ctrl2.store.getTask("t1")?.status === "queued_for_merge",
    );

    // Reject t2's pending proposal once t2 integrates and complete run
    await ctrl2.resume();
    const parkedAfterT2 = await ctrl2.waitUntilSettled();
    assert.equal(parkedAfterT2.status, "paused");
    assert.equal(parkedAfterT2.pauseReason, "proposal_review");
    await ctrl2.rejectProposal(propRes.proposal.id, "Not needed");
    await ctrl2.resume();
    const finished = await ctrl2.waitUntilSettled();
    assert.equal(finished.status, "completed");
    // Fix 4a: UDS socket is already closed & unlinked before waitUntilSettled() resolves!
    assert.equal(existsSync(sockPath), false);
    assert.equal(ctrl2.store.getTask("t1")?.status, "integrated");
    assert.equal(ctrl2.store.getTask("t2")?.status, "integrated");
    assert.equal(ctrl2.store.getTask("t3")?.status, "integrated");
  });

  it("6. regressions (#26): pause(--stop-active) on paused(recovered), steer mode/verifier stall gating, actionable pendingProposalsCount, and stale merge-lane audit hygiene", async () => {
    savedSockDir = process.env.PI_TROOP_SOCK_DIR;
    const sockDir = makeTempDir("p2-reg-sock-");
    process.env.PI_TROOP_SOCK_DIR = sockDir;

    // --- Part A: pause({ stopActive: true }) stops re-attached worker on paused(recovered) preserving pauseReason ---
    const { repoRoot, cacheRoot } = initTempGitRepo();
    const wm = await WorktreeManager.create(repoRoot, { cacheRoot });
    const draft1: ScoutDraft = {
      swarmRecommendation: { recommended: true, rationale: "Single task" },
      contractsMarkdown: "# Contracts v1\n",
      tasks: [
        {
          id: "t1",
          title: "Detached worker",
          description: "Runs detached",
          dependsOn: [],
          ownedPaths: ["src/a.ts"],
          acceptanceCriteria: ["src/a.ts exists"],
        },
      ],
      suggestedPerMergeVerifyCommands: [],
      suggestedFinalVerifyCommands: [],
      assumptions: [],
      risks: [],
    };

    const runnerA1 = new FakeRunnerAdapter({
      supportsSteer: true,
      onSpawn: (req, handle) => {
        if (req.agent === "troop-scout") {
          handle.complete({ structuredOutput: draft1 });
        }
      },
    });
    const { controller: cA1 } = await TroopController.startScout("Pause stopActive", {
      repoRoot,
      worktreeManager: wm,
      runner: runnerA1,
      config: { workerExecutionMode: "rpc_detached" },
    });
    controllersToClose.push(cA1);
    await cA1.approveAndFreeze(draft1);
    await waitForCondition(
      () => cA1.store.getTask("t1")?.status === "running" && Boolean(cA1.store.getTask("t1")?.activeRunId),
    );
    const t1RunId = cA1.store.getTask("t1")!.activeRunId!;
    const runIdA = cA1.runId;
    await cA1.shutdown();

    const runnerA2 = new FakeRunnerAdapter({ supportsSteer: true });
    runnerA2.seedDetachedRun({
      runId: t1RunId,
      agent: "troop-worker",
      nodeId: "t1:work:1",
      state: "running",
    });
    const cA2 = await TroopController.openRun(runIdA, {
      repoRoot,
      worktreeManager: wm,
      runner: runnerA2,
      autoResumeOnRecover: false,
    });
    controllersToClose.push(cA2);
    assert.equal(cA2.store.getRun()?.status, "paused");
    assert.equal(cA2.store.getRun()?.pauseReason, "recovered");
    assert.equal(cA2.store.getTask("t1")?.status, "running");

    // Plain pause() is still a no-op; pause({ stopActive: true }) stops t1 and preserves pauseReason: "recovered"!
    await cA2.pause();
    assert.deepEqual(runnerA2.stops, []);
    await cA2.pause({ stopActive: true });
    assert.deepEqual(runnerA2.stops, [t1RunId]);
    await waitForCondition(() => cA2.store.getTask("t1")?.status !== "running");
    assert.equal(cA2.store.getRun()?.status, "paused");
    assert.equal(cA2.store.getRun()?.pauseReason, "recovered");
    await cA2.shutdown();

    // --- Part B: delegation steerTask rejection, no /troop steer hint on delegation worker or verifier stalls,
    //             and pendingProposalsCount stays 0 while proposer is running/verifying ---
    const { repoRoot: repo2, cacheRoot: cache2 } = initTempGitRepo();
    const wm2 = await WorktreeManager.create(repo2, { cacheRoot: cache2 });
    const alerts2: string[] = [];
    let workerHandle: ReturnType<FakeRunnerAdapter["getHandle"]> | undefined;
    let workerSpawnCount = 0;
    let verifierHandle: ReturnType<FakeRunnerAdapter["getHandle"]> | undefined;

    const runnerB = new FakeRunnerAdapter({
      // Simulate PiSubagentsAdapter where RPC bridge is ready (supportsSteer === true)
      // even though this run uses workerExecutionMode: "delegation".
      supportsSteer: true,
      onSpawn: async (req, handle) => {
        if (req.agent === "troop-scout") {
          handle.complete({ structuredOutput: draft1 });
          return;
        }
        if (req.agent === "troop-verifier") {
          verifierHandle = handle;
          return;
        }
        const binding = readWorkerBinding(req.cwd);
        const bridge = getRunBridge(binding.runId)!;
        writeRelFile(req.cwd, "src/a.ts", "export const a = 1;\n");
        await bridge.proposeTask!(binding.token, {
          title: "In-flight proposal",
          description: "Not actionable until t1 integrates",
          dependsOn: ["t1"],
          ownedPaths: ["src/b.ts"],
          acceptanceCriteria: ["src/b.ts exists"],
          rationale: "Check pendingProposalsCount gating",
        });
        workerSpawnCount++;
        workerHandle = handle;
      },
    });

    const { controller: cB } = await TroopController.startScout("Delegation checks", {
      repoRoot: repo2,
      worktreeManager: wm2,
      runner: runnerB,
      config: {
        workerExecutionMode: "delegation",
        proposalPolicy: "human_gate",
        stallTimeoutMs: 60,
      },
      onAlert: (msg) => alerts2.push(msg),
    });
    controllersToClose.push(cB);
    await cB.approveAndFreeze(draft1);
    await waitForCondition(() => workerSpawnCount === 1);

    // Fix 4b: Proposal posted by still-running t1 is NOT yet counted as actionable!
    assert.equal(cB.getSnapshot().pendingProposalsCount, 0);

    // Delegation mode does NOT call live runner.steer() even when runner.supportsSteer === true;
    // instead it falls back cleanly to retry_with_note and restarts the worker with the steering note.
    const delegationSteer = await cB.steerTask("t1", "try steer");
    assert.deepEqual(delegationSteer, {
      mode: "retry_with_note",
      taskId: "t1",
      message: "try steer",
    });
    assert.deepEqual(runnerB.steers, []);
    await waitForCondition(() => workerSpawnCount === 2);

    // Wait for delegation worker stall -> alert MUST NOT suggest /troop steer
    await waitForCondition(() =>
      cB.store.readEvents().some((e) => e.type === "stall_detected" && e.role === "troop-worker"),
    );
    assert.ok(alerts2.some((a) => a.includes("Stall detected") && !a.includes("/troop steer")));

    // Complete worker -> verifier runs and stalls -> pendingProposalsCount STILL 0 while verifying,
    // and verifier stall alert MUST NOT suggest /troop steer!
    workerHandle!.complete({ output: "t1 done" });
    await waitForCondition(() => Boolean(verifierHandle));
    assert.equal(cB.getSnapshot().pendingProposalsCount, 0);

    await waitForCondition(() =>
      cB.store.readEvents().some((e) => e.type === "stall_detected" && e.role === "troop-verifier"),
    );
    assert.equal(
      alerts2.some((a) => a.includes("/troop steer")),
      false,
      `Expected no /troop steer hint on delegation worker or verifier stalls: ${alerts2.join(" | ")}`,
    );

    // Complete verifier -> t1 integrates -> NOW pendingProposalsCount === 1!
    verifierHandle!.complete({ structuredOutput: passVerdict() });
    const parkedB = await cB.waitUntilSettled();
    assert.equal(parkedB.status, "paused");
    assert.equal(parkedB.pauseReason, "proposal_review");
    assert.equal(cB.getSnapshot().pendingProposalsCount, 1);
    await cB.shutdown();

    // --- Part C: Stale-contract defense-in-depth bounce in runMergeLane clears transient fields & emits audit events ---
    const { repoRoot: repo3, cacheRoot: cache3 } = initTempGitRepo();
    const wm3 = await WorktreeManager.create(repo3, { cacheRoot: cache3 });
    const runnerC = new FakeRunnerAdapter({
      onSpawn: (req, handle) => {
        if (req.agent === "troop-scout") {
          handle.complete({ structuredOutput: draft1 });
          return;
        }
        if (req.agent === "troop-verifier") {
          handle.complete({ structuredOutput: passVerdict() });
          return;
        }
        writeRelFile(req.cwd, "src/a.ts", "export const a = 2;\n");
        handle.complete({ output: "done" });
      },
    });
    const { controller: cC } = await TroopController.startScout("Stale merge bounce", {
      repoRoot: repo3,
      worktreeManager: wm3,
      runner: runnerC,
    });
    controllersToClose.push(cC);
    await cC.approveAndFreeze(draft1);
    await cC.pause({ stopActive: true });
    await cC.waitUntilSettled();

    // Manually seed a stale v1 task in queued_for_merge under contractVersion v2
    const intSha3 = cC.store.getRun()!.expectedIntegrationSha;
    await wm3.ensureWorkerWorktree(cC.runId, "t1", intSha3);
    const { sha256: v2Sha } = cC.store.writeContracts("# Contracts v2\n");
    cC.store.updateRun({ contractVersion: 2, contractSha256: v2Sha });
    cC.store.updateTask("t1", {
      status: "queued_for_merge",
      leaseHeld: true,
      activeContractVersion: 1,
      pendingSpawnRequestId: "stale-req-1",
      candidateCommitSha: intSha3,
      attemptBaseSha: intSha3,
    });

    await cC.resume();
    const doneC = await cC.waitUntilSettled();
    assert.equal(doneC.status, "completed");

    const eventsC = cC.store.readEvents();
    assert.ok(
      eventsC.some(
        (e) =>
          e.type === "attempt_recorded" &&
          e.taskId === "t1" &&
          e.outcome === "contract_blocked",
      ),
    );
    assert.ok(
      eventsC.some(
        (e) =>
          e.type === "lease_released" &&
          e.taskId === "t1" &&
          e.reason === "stale_contract_version",
      ),
    );
    assert.equal(cC.store.getTask("t1")?.pendingSpawnRequestId, undefined);
    assert.equal(cC.store.getTask("t1")?.candidateCommitSha, undefined);
  });

  it("7. regressions (Defect A): reattached rpc_detached worker status polling (no runner event) & handleChildStall lost terminal event rescue", async () => {
    savedSockDir = process.env.PI_TROOP_SOCK_DIR;
    const sockDir = makeTempDir("p2-reattach-sock-");
    process.env.PI_TROOP_SOCK_DIR = sockDir;

    // --- Part A: Adopted rpc_detached worker completes silently (no runner event) and is rescued by reattach poller ---
    const { repoRoot: repoA, cacheRoot: cacheA } = initTempGitRepo();
    const wmA = await WorktreeManager.create(repoA, { cacheRoot: cacheA });
    const draftA: ScoutDraft = {
      swarmRecommendation: { recommended: true, rationale: "Reattach poll test" },
      contractsMarkdown: "# Contracts v1\n",
      tasks: [
        {
          id: "t1",
          title: "Adopted detached worker",
          description: "Completes after reload without emitting async-complete",
          dependsOn: [],
          ownedPaths: ["src/reattached.ts"],
          acceptanceCriteria: ["src/reattached.ts exists"],
        },
      ],
      suggestedPerMergeVerifyCommands: [],
      suggestedFinalVerifyCommands: [],
      assumptions: [],
      risks: [],
    };

    let a1ActivitySeq = 1;
    const runnerA1 = new FakeRunnerAdapter({
      supportsSteer: true,
      onSpawn: (req, handle) => {
        if (req.agent === "troop-scout") {
          handle.complete({ structuredOutput: draftA });
          return;
        }
        // Leave t1 running across shutdown()
        writeRelFile(req.cwd, "src/reattached.ts", "export const reattached = 1;\n");
      },
    });
    const origRunnerA1Status = runnerA1.status.bind(runnerA1);
    runnerA1.status = async (
      runIdOrAlias: string,
    ): Promise<RunnerStatusSnapshot> => {
      const snap = await origRunnerA1Status(runIdOrAlias);
      if (snap.state === "running") {
        return {
          ...snap,
          lastActivityAt: new Date(
            Date.now() + 60_000 + a1ActivitySeq++ * 1000,
          ).toISOString(),
        };
      }
      return snap;
    };

    const { controller: ctrlA1 } = await TroopController.startScout(
      "Reattach poller test",
      {
        repoRoot: repoA,
        worktreeManager: wmA,
        runner: runnerA1,
        config: {
          workerExecutionMode: "rpc_detached",
          stallTimeoutMs: 120,
        },
      },
    );
    controllersToClose.push(ctrlA1);
    await ctrlA1.approveAndFreeze(draftA);
    await waitForCondition(
      () =>
        ctrlA1.store.getTask("t1")?.status === "running" &&
        Boolean(ctrlA1.store.getTask("t1")?.activeRunId),
    );
    const t1RunId = ctrlA1.store.getTask("t1")!.activeRunId!;
    const runIdA = ctrlA1.runId;
    await ctrlA1.shutdown();

    const alertsA2: string[] = [];
    const runnerA2 = new FakeRunnerAdapter({
      supportsSteer: true,
      onSpawn: (req, handle) => {
        if (req.agent === "troop-verifier") {
          handle.complete({ structuredOutput: passVerdict() });
        }
      },
    });
    // Seed surviving detached worker with live advancing lastActivityAt on each running poll.
    runnerA2.seedDetachedRun({
      runId: t1RunId,
      agent: "troop-worker",
      nodeId: "t1:work:1",
      state: "running",
      lastActivityAt: new Date(Date.now() + 1_000).toISOString(),
    });
    let a2RunningPolls = 0;
    const origRunnerA2Status = runnerA2.status.bind(runnerA2);
    runnerA2.status = async (
      runIdOrAlias: string,
    ): Promise<RunnerStatusSnapshot> => {
      const snap = await origRunnerA2Status(runIdOrAlias);
      if (
        (runIdOrAlias === t1RunId || snap.runId === t1RunId) &&
        snap.state === "running"
      ) {
        a2RunningPolls++;
        return {
          ...snap,
          lastActivityAt: new Date(
            Date.now() + 60_000 + a2RunningPolls * 1000,
          ).toISOString(),
        };
      }
      return snap;
    };

    const ctrlA2 = await TroopController.openRun(runIdA, {
      repoRoot: repoA,
      worktreeManager: wmA,
      runner: runnerA2,
      reattachedWorkerPollIntervalMs: 25,
      autoResumeOnRecover: false,
      onAlert: (msg) => alertsA2.push(msg),
    });
    controllersToClose.push(ctrlA2);

    assert.equal(ctrlA2.store.getTask("t1")?.status, "running");
    await ctrlA2.resume();

    // Advance lastActivityAt while running across >1 full stallTimeoutMs (120ms)
    // and verify the reattach poller refreshes the stall watchdog without false stall alerts.
    const pollsBeforeResume = a2RunningPolls;
    const pollWindowStart = Date.now();
    await waitForCondition(
      () =>
        a2RunningPolls >= pollsBeforeResume + 6 &&
        Date.now() - pollWindowStart >= 150,
    );
    assert.equal(
      ctrlA2.store
        .readEvents()
        .some((e) => e.type === "stall_detected" && e.taskId === "t1"),
      false,
    );

    // Transition t1 to completed ONLY in status snapshot (NO runner event emitted — cross-process Pi restart).
    runnerA2.setRunState(t1RunId, {
      state: "completed",
      usage: { inputTokens: 80, outputTokens: 20, costUsd: 0.005 },
    });

    const finishedA = await ctrlA2.waitUntilSettled();
    assert.equal(finishedA.status, "completed");
    assert.equal(ctrlA2.store.getTask("t1")?.status, "integrated");
    assert.equal(ctrlA2.store.getRun()?.budget.inputTokens, 80);
    assert.equal(ctrlA2.store.getTask("t1")?.attempts.length, 1);
    assert.equal(alertsA2.length, 0);
    await ctrlA2.shutdown();

    // --- Part B: Adopted rpc_detached worker vanishes (status -> unknown) -> synthesized failed & retried ---
    const { repoRoot: repoB, cacheRoot: cacheB } = initTempGitRepo();
    const wmB = await WorktreeManager.create(repoB, { cacheRoot: cacheB });
    const runnerB1 = new FakeRunnerAdapter({
      supportsSteer: true,
      onSpawn: (req, handle) => {
        if (req.agent === "troop-scout") {
          handle.complete({ structuredOutput: draftA });
        }
      },
    });
    const { controller: ctrlB1 } = await TroopController.startScout(
      "Reattach unknown test",
      {
        repoRoot: repoB,
        worktreeManager: wmB,
        runner: runnerB1,
        config: { workerExecutionMode: "rpc_detached" },
      },
    );
    controllersToClose.push(ctrlB1);
    await ctrlB1.approveAndFreeze(draftA);
    await waitForCondition(
      () =>
        ctrlB1.store.getTask("t1")?.status === "running" &&
        Boolean(ctrlB1.store.getTask("t1")?.activeRunId),
    );
    const vanishedRunId = ctrlB1.store.getTask("t1")!.activeRunId!;
    const runIdB = ctrlB1.runId;
    await ctrlB1.shutdown();

    const runnerB2 = new FakeRunnerAdapter({
      supportsSteer: true,
      onSpawn: (req, handle) => {
        if (req.agent === "troop-verifier") {
          handle.complete({ structuredOutput: passVerdict() });
          return;
        }
        writeRelFile(req.cwd, "src/reattached.ts", "export const recovered = 2;\n");
        handle.complete({ output: "retry succeeded" });
      },
    });
    runnerB2.seedDetachedRun({
      runId: vanishedRunId,
      agent: "troop-worker",
      nodeId: "t1:work:1",
      state: "running",
    });

    const ctrlB2 = await TroopController.openRun(runIdB, {
      repoRoot: repoB,
      worktreeManager: wmB,
      runner: runnerB2,
      reattachedWorkerPollIntervalMs: 25,
      autoResumeOnRecover: false,
    });
    controllersToClose.push(ctrlB2);
    await ctrlB2.resume();

    // Simulate vanished worker (status returns unknown without emitting any event).
    runnerB2.setRunState(vanishedRunId, { state: "unknown" });

    const finishedB = await ctrlB2.waitUntilSettled();
    assert.equal(finishedB.status, "completed");
    const taskB = ctrlB2.store.getTask("t1")!;
    assert.equal(taskB.status, "integrated");
    assert.equal(taskB.attempts.length, 2);
    assert.equal(taskB.attempts[0]?.outcome, "worker_error");
    assert.equal(taskB.attempts[1]?.outcome, "integrated");
    await ctrlB2.shutdown();

    // --- Part C: handleChildStall rescues non-reattached rpc_detached worker whose completion event was lost ---
    const { repoRoot: repoC, cacheRoot: cacheC } = initTempGitRepo();
    const wmC = await WorktreeManager.create(repoC, { cacheRoot: cacheC });
    const alertsC: string[] = [];
    const runnerC = new FakeRunnerAdapter({
      supportsSteer: true,
      onSpawn: (req, handle) => {
        if (req.agent === "troop-scout") {
          handle.complete({ structuredOutput: draftA });
          return;
        }
        if (req.agent === "troop-verifier") {
          handle.complete({ structuredOutput: passVerdict() });
          return;
        }
        writeRelFile(req.cwd, "src/reattached.ts", "export const stallRescued = 3;\n");
        // Intentionally do NOT emit handle.complete() — silently mark completed in status
        // snapshot immediately so handleChildStall deterministically rescues the lost event.
        runnerC.setRunState(handle.runId, {
          state: "completed",
          usage: { inputTokens: 50, outputTokens: 15, costUsd: 0.003 },
        });
      },
    });

    const { controller: ctrlC } = await TroopController.startScout(
      "Stall rescue test",
      {
        repoRoot: repoC,
        worktreeManager: wmC,
        runner: runnerC,
        config: {
          workerExecutionMode: "rpc_detached",
          stallTimeoutMs: 60,
        },
        onAlert: (msg) => alertsC.push(msg),
      },
    );
    controllersToClose.push(ctrlC);
    await ctrlC.approveAndFreeze(draftA);

    const finishedC = await ctrlC.waitUntilSettled();
    assert.equal(finishedC.status, "completed");
    assert.equal(ctrlC.store.getTask("t1")?.status, "integrated");
    assert.equal(ctrlC.store.getRun()?.budget.inputTokens, 50);
    assert.equal(
      ctrlC.store.readEvents().some((e) => e.type === "stall_detected"),
      false,
    );
    assert.equal(alertsC.length, 0);
    await ctrlC.shutdown();
  });

  it("8. observability: live worker activity throttling, verifying task snapshot, bash 2x stall grace + informative alert, inspectTask, getRecentAuditEvents, and resume --worktree-setup", async () => {
    const { repoRoot, cacheRoot } = initTempGitRepo();
    const wm = await WorktreeManager.create(repoRoot, { cacheRoot });

    const draft: ScoutDraft = {
      swarmRecommendation: { recommended: true, rationale: "Observability E2E" },
      contractsMarkdown: "# Contracts v1\n- Write src/obs.ts\n",
      tasks: [
        {
          id: "t1",
          title: "Build core module",
          description: "Implement src/obs.ts",
          dependsOn: [],
          ownedPaths: ["src/obs.ts", "src/obs2.ts", "src/obs3.ts"],
          acceptanceCriteria: ["src/obs.ts exists", "exports obs"],
          verifyCommands: ["node -e 'process.exit(0)'"],
        },
      ],
      suggestedPerMergeVerifyCommands: [],
      suggestedFinalVerifyCommands: [],
      assumptions: [],
      risks: [],
    };

    let workerHandle: ReturnType<FakeRunnerAdapter["getHandle"]> | undefined;
    let workerCwd = "";
    let verifierHandle: ReturnType<FakeRunnerAdapter["getHandle"]> | undefined;
    const alerts: Array<{ message: string; level: string }> = [];
    const snapshots: Array<ReturnType<TroopController["getSnapshot"]>> = [];

    const runner = new FakeRunnerAdapter({
      onSpawn: (req, handle) => {
        if (req.agent === "troop-scout") {
          handle.complete({ structuredOutput: draft });
          return;
        }
        if (req.agent === "troop-verifier") {
          verifierHandle = handle;
          return;
        }
        workerHandle = handle;
        workerCwd = req.cwd;
      },
    });

    const { controller } = await TroopController.startScout(
      "Observability test",
      {
        repoRoot,
        worktreeManager: wm,
        runner,
        config: { stallTimeoutMs: 120 },
        onAlert: (message, level) => alerts.push({ message, level }),
        onStateChange: (snap) => snapshots.push(snap),
      },
    );
    controllersToClose.push(controller);
    await controller.approveAndFreeze(draft);

    await waitForCondition(() => Boolean(workerHandle));

    // 1. Live worker activity tracking + throttling on rapid burst
    const snapCountBeforeBurst = snapshots.length;
    workerHandle!.emitProgress({
      toolName: "bash",
      currentAction: "bash: cargo build --release",
      output: "Compiling crate...",
    });
    for (let i = 0; i < 10; i++) {
      workerHandle!.emitProgress({ output: `Compiling step ${i}` });
    }
    // Generic RPC childStatus heartbeat (output only, no toolName/currentAction) MUST preserve bash toolName & currentAction!
    workerHandle!.emitProgress({ output: "child:running" });
    const burstEmits = snapshots.length - snapCountBeforeBurst;
    assert.ok(
      burstEmits <= 2,
      `expected throttled state changes during rapid burst, got ${burstEmits}`,
    );

    const liveSnap = controller.getSnapshot();
    const act = liveSnap.activeWorkerActivities?.t1;
    assert.ok(act);
    assert.equal(act.taskId, "t1");
    assert.equal(act.attempt, 1);
    assert.equal(act.toolName, "bash");
    assert.equal(act.currentAction, "bash: cargo build --release");
    assert.equal(act.recentOutput, "child:running");
    assert.equal(act.stalled, false);

    // 2. bash tool gets 2x stall grace (120ms * 2 = 240ms): quiet for 160ms must NOT fire yet!
    await new Promise((r) => setTimeout(r, 160));
    assert.equal(
      alerts.filter((a) => a.message.includes("Stall detected")).length,
      0,
      "bash tool should get 2x stallTimeoutMs grace before firing stall alert",
    );

    // Wait past 2x stallTimeoutMs -> must fire informative stall alert with elapsed time, last action, and /troop inspect
    await waitForCondition(
      () => alerts.some((a) => a.message.includes("Stall detected")),
      1500,
    );
    const stallAlert = alerts.find((a) => a.message.includes("Stall detected"))!;
    assert.equal(stallAlert.level, "warning");
    assert.match(stallAlert.message, /running \d+s/);
    assert.match(stallAlert.message, /last action: bash: cargo build --release/);
    assert.match(stallAlert.message, /\/troop status t1/);
    assert.equal(controller.getSnapshot().activeWorkerActivities?.t1?.stalled, true);

    // Subsequent non-bash progress clears stalled flag & updates action
    workerHandle!.emitProgress({
      toolName: "edit",
      currentAction: "edit src/obs.ts",
    });
    assert.equal(controller.getSnapshot().activeWorkerActivities?.t1?.stalled, false);
    assert.equal(controller.getSnapshot().activeWorkerActivities?.t1?.toolName, "edit");
    assert.equal(
      controller.getSnapshot().activeWorkerActivities?.t1?.currentAction,
      "edit src/obs.ts",
    );

    // Post a blackboard entry & proposal while running so inspectTask sees all of them + live activity
    const binding = readWorkerBinding(workerCwd);
    const bridge = getRunBridge(binding.runId)!;
    const fullNote = `Untruncated discovery note ${"x".repeat(300)} END_NOTE`;
    await bridge.postBlackboard(binding.token, {
      kind: "discovery",
      summary: fullNote,
      paths: ["src/obs.ts"],
    });

    const liveInspect = controller.inspectTask("t1");
    assert.equal(liveInspect.task.id, "t1");
    assert.deepEqual(liveInspect.task.ownedPaths, [
      "src/obs.ts",
      "src/obs2.ts",
      "src/obs3.ts",
    ]);
    assert.equal(liveInspect.blackboard.length, 1);
    assert.equal(liveInspect.blackboard[0].summary, fullNote);
    assert.equal(liveInspect.activeActivity?.currentAction, "edit src/obs.ts");
    assert.throws(() => controller.inspectTask("does-not-exist"), /Unknown task/);

    // 3. Complete worker -> enters verifying; snapshot exposes activeVerifyingTaskId & clears worker activity
    writeRelFile(workerCwd, "src/obs.ts", "export const obs = 1;\n");
    workerHandle!.complete({ output: "done" });

    await waitForCondition(() => Boolean(verifierHandle));
    const verifyingSnap = controller.getSnapshot();
    assert.equal(verifyingSnap.activeVerifyingTaskId, "t1");
    assert.equal(verifyingSnap.activeWorkerActivities?.t1, undefined);

    verifierHandle!.complete({ structuredOutput: passVerdict("verified") });
    const done = await controller.waitUntilSettled();
    assert.equal(done.status, "completed");
    assert.equal(controller.getSnapshot().activeVerifyingTaskId, undefined);

    // 4. getRecentAuditEvents returns clamped tail and ignores malformed/non-object JSONL lines
    const allLogs = controller.getRecentAuditEvents(200);
    assert.ok(allLogs.length >= 5);
    const last3 = controller.getRecentAuditEvents(3);
    assert.equal(last3.length, 3);
    assert.deepEqual(last3, allLogs.slice(-3));

    writeFileSync(
      controller.store.eventsPath,
      [
        JSON.stringify(allLogs[0]),
        "{broken-json-line",
        "null",
        "{}",
        "[]",
        JSON.stringify({ type: "only_type_no_ts" }),
        JSON.stringify({
          schemaVersion: 1,
          timestamp: "2026-12-12T00:00:00Z",
          runId: controller.runId,
          type: "future_event_type",
          summary: "ok",
        }),
        "",
      ].join("\n"),
      { flag: "a" },
    );
    const resilientLogs = controller.getRecentAuditEvents(10);
    assert.equal(resilientLogs[resilientLogs.length - 1]?.type, "future_event_type");
    assert.equal(resilientLogs[resilientLogs.length - 2]?.type, allLogs[0].type);
    await controller.shutdown();

    // 5. resume({ worktreeSetupCommand }) persists updated config, clears stale lastDiagnostic, and clears setup_required pause
    const { repoRoot: repo2, cacheRoot: cache2 } = initTempGitRepo();
    const wm2 = await WorktreeManager.create(repo2, { cacheRoot: cache2 });
    const draft2: ScoutDraft = {
      ...draft,
      tasks: [
        {
          id: "t1",
          title: "Write file",
          description: "Write src/obs.ts",
          dependsOn: [],
          ownedPaths: ["src/obs.ts"],
          acceptanceCriteria: ["src/obs.ts exists"],
          skipVerifier: true,
        },
      ],
    };
    let c2WorkerHandle: ReturnType<FakeRunnerAdapter["getHandle"]> | undefined;
    let c2WorkerCwd = "";
    const runner2 = new FakeRunnerAdapter({
      onSpawn: (req, handle) => {
        if (req.agent === "troop-scout") {
          handle.complete({ structuredOutput: draft2 });
          return;
        }
        c2WorkerHandle = handle;
        c2WorkerCwd = req.cwd;
      },
    });
    const { controller: c2 } = await TroopController.startScout(
      "Setup resume test",
      {
        repoRoot: repo2,
        worktreeManager: wm2,
        runner: runner2,
      },
    );
    controllersToClose.push(c2);
    await c2.approveAndFreeze(draft2);
    await waitForCondition(() => Boolean(c2WorkerHandle));
    await c2.pause({ stopActive: true, reason: "setup_required" });
    await c2.waitUntilSettled();
    assert.equal(c2.getSnapshot().run.pauseReason, "setup_required");

    // Seed a persisted diagnostic file and reload so lastDiagnostic is populated before resume
    const diagFilePath = path.join(c2.store.runDir, "last-diagnostic.txt");
    writeFileSync(diagFilePath, "Stale setup_required diagnostic", "utf8");
    const c2RunId = c2.runId;
    await c2.shutdown();

    c2WorkerHandle = undefined;
    const c2Reopened = await TroopController.openRun(c2RunId, {
      repoRoot: repo2,
      worktreeManager: wm2,
      runner: runner2,
    });
    controllersToClose.push(c2Reopened);
    assert.equal(
      c2Reopened.getSnapshot().lastDiagnostic,
      "Stale setup_required diagnostic",
    );

    // Whitespace-only --worktree-setup is rejected and preserves diagnostic
    await assert.rejects(
      () => c2Reopened.resume({ worktreeSetupCommand: "   " }),
      /--worktree-setup must be a non-empty command/,
    );
    assert.equal(
      c2Reopened.getSnapshot().lastDiagnostic,
      "Stale setup_required diagnostic",
    );

    // Valid --worktree-setup updates persisted config, clears stale diagnostic & file, and resumes cleanly
    const resumed = await c2Reopened.resume({
      worktreeSetupCommand: "node -e 'process.exit(0)'",
    });
    assert.equal(resumed.config.worktreeSetupCommand, "node -e 'process.exit(0)'");
    assert.equal(
      c2Reopened.store.getRun()?.config.worktreeSetupCommand,
      "node -e 'process.exit(0)'",
    );
    assert.equal(c2Reopened.getSnapshot().lastDiagnostic, undefined);
    assert.equal(existsSync(diagFilePath), false);

    // Subsequent manual pause must NOT show stale diagnostic
    await waitForCondition(() => Boolean(c2WorkerHandle));
    await c2Reopened.pause({ stopActive: true, reason: "user" });
    await c2Reopened.waitUntilSettled();
    assert.equal(c2Reopened.getSnapshot().lastDiagnostic, undefined);

    // Resume again and complete cleanly
    c2WorkerHandle = undefined;
    await c2Reopened.resume();
    await waitForCondition(() => Boolean(c2WorkerHandle));
    writeRelFile(c2WorkerCwd, "src/obs.ts", "export const ok = true;\n");
    c2WorkerHandle!.complete({ output: "ok" });
    const done2 = await c2Reopened.waitUntilSettled();
    assert.equal(done2.status, "completed");
  });
});

describe("RFC-0003 Phase B: Bounded Autonomy & Guardrails", () => {
  it("1. auto-remediates final_verify_failed, trips failure-signature stagnation breaker, enforces fail-closed security, and checks budget before spawning", async () => {
    // Part A: Autonomous heal on final_verify_failed -> completes with 0 pauses
    {
      const { repoRoot, cacheRoot } = initTempGitRepo();
      const wm = await WorktreeManager.create(repoRoot, { cacheRoot });

      const initialDraft: ScoutDraft = {
        swarmRecommendation: { recommended: true, rationale: "auto final_verify" },
        contractsMarkdown: "# Contracts\n- Create src/app.ts\n",
        tasks: [
          {
            id: "t1",
            title: "App",
            description: "Create src/app.ts",
            dependsOn: [],
            ownedPaths: ["src/app.ts"],
            acceptanceCriteria: ["src/app.ts exists"],
            skipVerifier: true,
          },
        ],
        suggestedPerMergeVerifyCommands: [],
        suggestedFinalVerifyCommands: [
          `node -e "const fs=require('node:fs'); if(!fs.existsSync('src/fix.ts')) { console.error('MISSING_FINAL_FIX'); process.exit(1); }"`,
        ],
        assumptions: [],
        risks: [],
      };
      const remediationDraft: ScoutDraft = {
        swarmRecommendation: { recommended: true, rationale: "add fix" },
        contractsMarkdown: "# Contracts\n- Remediation\n",
        tasks: [
          {
            id: "t_rem_1",
            title: "Add src/fix.ts",
            description: "Create src/fix.ts",
            dependsOn: [],
            ownedPaths: ["src/fix.ts"],
            acceptanceCriteria: ["src/fix.ts exists"],
          },
        ],
        suggestedPerMergeVerifyCommands: [],
        suggestedFinalVerifyCommands: [],
        assumptions: [],
        risks: [],
      };

      let scoutCalls = 0;
      const runner = new FakeRunnerAdapter({
        onSpawn: (req, handle) => {
          if (req.agent === "troop-scout") {
            scoutCalls++;
            handle.complete({
              structuredOutput: scoutCalls === 1 ? initialDraft : remediationDraft,
            });
            return;
          }
          if (req.agent === "troop-verifier") {
            handle.complete({ structuredOutput: passVerdict() });
            return;
          }
          const taskId = req.nodeId.split(":")[0];
          writeRelFile(
            req.cwd,
            taskId === "t1" ? "src/app.ts" : "src/fix.ts",
            `export const ok = '${taskId}';\n`,
          );
          handle.complete();
        },
      });

      const { controller, draft } = await TroopController.startScout(
        "Auto final verify heal",
        { repoRoot, worktreeManager: wm, runner },
      );
      controllersToClose.push(controller);
      await controller.approveAndFreeze(draft);

      const paused = await controller.waitUntilSettled();
      assert.equal(paused.status, "paused");
      assert.equal(paused.pauseReason, "final_verify_failed");
      assert.equal(scoutCalls, 1, "Must not spawn hidden diagnose scout");
      const triage = controller.getSnapshot().triageContext;
      assert.ok(triage);
      assert.equal(triage.remediationsRemaining, 2);
      assert.equal(triage.stagnated, false);
      assert.equal(triage.humanDecisionRequired, false);

      const rem = await controller.mutateDag({
        addTasks: [
          {
            id: "t_rem_1",
            title: "Add src/fix.ts",
            description: "Create src/fix.ts",
            ownedPaths: ["src/fix.ts"],
            acceptanceCriteria: ["src/fix.ts exists"],
          },
        ],
        resume: true,
        isAutonomousTurn: true,
      });
      assert.equal(rem.ok, true);

      const done = await controller.waitUntilSettled();
      assert.equal(done.status, "completed");
      assert.equal(done.autoRemediationsUsed, 1);
      assert.equal(controller.store.getTask("t_rem_1")?.status, "integrated");
      const events = controller.store.readEvents();
      assert.ok(events.some((e) => e.type === "dag_mutated"));
    }

    // Part B: Stagnation breaker halts immediately on repeated identical failure signature
    {
      const { repoRoot, cacheRoot } = initTempGitRepo();
      const wm = await WorktreeManager.create(repoRoot, { cacheRoot });

      const initialDraft: ScoutDraft = {
        swarmRecommendation: { recommended: true, rationale: "stagnation" },
        contractsMarkdown: "# Contracts\n",
        tasks: [
          {
            id: "t1",
            title: "App",
            description: "Write src/app.ts",
            dependsOn: [],
            ownedPaths: ["src/app.ts"],
            acceptanceCriteria: ["ok"],
            skipVerifier: true,
          },
        ],
        suggestedPerMergeVerifyCommands: [],
        suggestedFinalVerifyCommands: [
          `node -e "console.error('REPEAT_ERR at ' + new Date().toISOString() + ' 42ms'); process.exit(1);"`,
        ],
        assumptions: [],
        risks: [],
      };

      let scoutCalls = 0;
      const runner = new FakeRunnerAdapter({
        onSpawn: (req, handle) => {
          if (req.agent === "troop-scout") {
            scoutCalls++;
            handle.complete({ structuredOutput: initialDraft });
            return;
          }
          if (req.agent === "troop-verifier") {
            handle.complete({ structuredOutput: passVerdict() });
            return;
          }
          const taskId = req.nodeId.split(":")[0];
          writeRelFile(
            req.cwd,
            taskId === "t1" ? "src/app.ts" : "src/unrelated.ts",
            "export const v = 1;\n",
          );
          handle.complete();
        },
      });

      const { controller, draft } = await TroopController.startScout(
        "Stagnation breaker test",
        {
          repoRoot,
          worktreeManager: wm,
          runner,
          config: { maxAutoRemediations: 2 },
        },
      );
      controllersToClose.push(controller);
      await controller.approveAndFreeze(draft);

      const paused1 = await controller.waitUntilSettled();
      assert.equal(paused1.status, "paused");
      assert.equal(paused1.pauseReason, "final_verify_failed");
      assert.equal(controller.getSnapshot().triageContext?.stagnated, false);

      // 1st autonomous remediation proceeds and persists signature
      const rem1 = await controller.mutateDag({
        addTasks: [
          {
            id: "t_noop_rem",
            title: "Ineffective fix",
            description: "Touches unrelated file",
            ownedPaths: ["src/unrelated.ts"],
            acceptanceCriteria: ["ok"],
          },
        ],
        resume: true,
        isAutonomousTurn: true,
      });
      assert.equal(rem1.ok, true);

      const paused = await controller.waitUntilSettled();
      assert.equal(paused.status, "paused");
      assert.equal(paused.pauseReason, "final_verify_failed");
      assert.equal(paused.autoRemediationsUsed, 1);
      assert.equal(scoutCalls, 1);
      assert.equal(controller.getSnapshot().triageContext?.stagnated, true);
      assert.equal(
        controller.getSnapshot().triageContext?.humanDecisionRequired,
        true,
      );

      // 2nd autonomous remediation is halted by stagnation breaker without mutating!
      const rem2 = await controller.mutateDag({
        addTasks: [
          {
            id: "t_noop_rem_2",
            title: "Blocked second fix",
            description: "Should not be inserted",
            ownedPaths: ["src/unrelated2.ts"],
            acceptanceCriteria: ["ok"],
          },
        ],
        resume: true,
        isAutonomousTurn: true,
      });
      assert.equal(rem2.ok, false);
      assert.equal(rem2.humanDecisionRequired, true);
      assert.equal(controller.store.getTask("t_noop_rem_2"), undefined);
      assert.equal(controller.store.getRun()?.autoRemediationsUsed, 1);
      assert.ok(
        controller.store
          .readEvents()
          .some(
            (e) =>
              e.type === "recovery_action" &&
              e.action === "auto_remediation_stagnation_halted",
          ),
      );
    }

    // Part C: Fail-closed security rejects remediation attempting skipVerifier or skipPerMergeVerify
    {
      const { repoRoot, cacheRoot } = initTempGitRepo();
      const wm = await WorktreeManager.create(repoRoot, { cacheRoot });
      const initialDraft: ScoutDraft = {
        swarmRecommendation: { recommended: true, rationale: "sec" },
        contractsMarkdown: "# Contracts\n",
        tasks: [
          {
            id: "t1",
            title: "App",
            description: "Write src/app.ts",
            dependsOn: [],
            ownedPaths: ["src/app.ts"],
            acceptanceCriteria: ["ok"],
            skipVerifier: true,
          },
        ],
        suggestedPerMergeVerifyCommands: [],
        suggestedFinalVerifyCommands: [`node -e "process.exit(1)"`],
        assumptions: [],
        risks: [],
      };

      const runner = new FakeRunnerAdapter({
        onSpawn: (req, handle) => {
          if (req.agent === "troop-scout") {
            handle.complete({ structuredOutput: initialDraft });
            return;
          }
          writeRelFile(req.cwd, "src/app.ts", "export const a = 1;\n");
          handle.complete();
        },
      });

      const { controller, draft } = await TroopController.startScout(
        "Fail-closed remediation test",
        { repoRoot, worktreeManager: wm, runner },
      );
      controllersToClose.push(controller);
      await controller.approveAndFreeze(draft);

      const paused = await controller.waitUntilSettled();
      assert.equal(paused.status, "paused");
      assert.equal(paused.pauseReason, "final_verify_failed");
      await assert.rejects(
        () =>
          controller.mutateDag({
            addTasks: [
              {
                id: "t_unsafe",
                title: "Bypass verifier",
                description: "Tries to set skipVerifier",
                ownedPaths: ["src/fix.ts"],
                acceptanceCriteria: ["ok"],
                skipVerifier: true,
              } as unknown as Parameters<TroopController["mutateDag"]>[0]["addTasks"] extends Array<infer T> ? T : never,
            ],
            resume: true,
            isAutonomousTurn: true,
          }),
        /skipVerifier/,
      );
      assert.equal(controller.store.getTask("t_unsafe"), undefined);
    }

    // Part D: Budget check blocks autonomous remediation when maxBudgetUsd is reached
    {
      const { repoRoot, cacheRoot } = initTempGitRepo();
      const wm = await WorktreeManager.create(repoRoot, { cacheRoot });
      const initialDraft: ScoutDraft = {
        swarmRecommendation: { recommended: true, rationale: "budget" },
        contractsMarkdown: "# Contracts\n",
        tasks: [
          {
            id: "t1",
            title: "App",
            description: "Write src/app.ts",
            dependsOn: [],
            ownedPaths: ["src/app.ts"],
            acceptanceCriteria: ["ok"],
            skipVerifier: true,
          },
        ],
        suggestedPerMergeVerifyCommands: [],
        suggestedFinalVerifyCommands: [`node -e "process.exit(1)"`],
        assumptions: [],
        risks: [],
      };
      let scoutCalls = 0;
      const runner = new FakeRunnerAdapter({
        onSpawn: (req, handle) => {
          if (req.agent === "troop-scout") {
            scoutCalls++;
            handle.complete({
              structuredOutput: initialDraft,
              usage: { inputTokens: 10, outputTokens: 10, costUsd: 0.05 },
            });
            return;
          }
          writeRelFile(req.cwd, "src/app.ts", "export const a = 1;\n");
          handle.complete({
            usage: { inputTokens: 10, outputTokens: 10, costUsd: 0.05 },
          });
        },
      });

      const { controller, draft } = await TroopController.startScout(
        "Budget-gated auto-remediation",
        {
          repoRoot,
          worktreeManager: wm,
          runner,
          config: { maxBudgetUsd: 0.10 },
        },
      );
      controllersToClose.push(controller);
      await controller.approveAndFreeze(draft);

      const paused = await controller.waitUntilSettled();
      assert.equal(paused.status, "paused");
      assert.equal(paused.pauseReason, "final_verify_failed");
      assert.equal(scoutCalls, 1, "Must NOT spawn diagnose scout past maxBudgetUsd");
      assert.equal(
        controller.getSnapshot().triageContext?.humanDecisionRequired,
        true,
      );
      const blocked = await controller.mutateDag({
        addTasks: [
          {
            id: "t_over_budget",
            title: "Over budget fix",
            description: "Fix",
            ownedPaths: ["src/fix.ts"],
            acceptanceCriteria: ["ok"],
          },
        ],
        resume: true,
        isAutonomousTurn: true,
      });
      assert.equal(blocked.ok, false);
      assert.equal(blocked.humanDecisionRequired, true);
    }
  });

  it("2. auto-remediates verifier_escalation (upstream_bug) and enforces 1-per-(taskId, upstreamTaskId) pair cap", async () => {
    const { repoRoot, cacheRoot } = initTempGitRepo();
    const wm = await WorktreeManager.create(repoRoot, { cacheRoot });

    const initialDraft: ScoutDraft = {
      swarmRecommendation: { recommended: true, rationale: "esc" },
      contractsMarkdown: "# Contracts\n",
      tasks: [
        {
          id: "t1",
          title: "Feature",
          description: "Write src/feature.ts",
          dependsOn: [],
          ownedPaths: ["src/feature.ts"],
          acceptanceCriteria: ["ok"],
        },
      ],
      suggestedPerMergeVerifyCommands: [],
      suggestedFinalVerifyCommands: [],
      assumptions: [],
      risks: [],
    };
    const fixDraft: ScoutDraft = {
      swarmRecommendation: { recommended: true, rationale: "fix upstream" },
      contractsMarkdown: "# Contracts\n",
      tasks: [
        {
          id: "t_up_fix",
          title: "Fix upstream helper",
          description: "Write src/upstream.ts",
          dependsOn: [],
          ownedPaths: ["src/upstream.ts"],
          acceptanceCriteria: ["ok"],
        },
      ],
      suggestedPerMergeVerifyCommands: [],
      suggestedFinalVerifyCommands: [],
      assumptions: [],
      risks: [],
    };

    let scoutCalls = 0;
    let t1VerifyCalls = 0;
    const runner = new FakeRunnerAdapter({
      onSpawn: (req, handle) => {
        if (req.agent === "troop-scout") {
          scoutCalls++;
          handle.complete({
            structuredOutput: scoutCalls === 1 ? initialDraft : fixDraft,
          });
          return;
        }
        if (req.agent === "troop-verifier") {
          const taskId = req.nodeId.split(":")[0];
          if (taskId === "t1") {
            t1VerifyCalls++;
            if (t1VerifyCalls === 1) {
              handle.complete({
                structuredOutput: {
                  pass: false,
                  blockers: [],
                  escalation: {
                    kind: "upstream_bug",
                    summary: "First upstream bug in t0",
                    upstreamTaskId: "t0",
                    affectedPaths: ["src/upstream.ts"],
                  },
                  nonBlockingNotes: [],
                } satisfies VerifierVerdict,
              });
              return;
            }
            if (t1VerifyCalls === 2) {
              // Second escalation for the SAME (t1, t0) pair with a DIFFERENT message ->
              // must trip the 1-per-pair cap immediately!
              handle.complete({
                structuredOutput: {
                  pass: false,
                  blockers: [],
                  escalation: {
                    kind: "upstream_bug",
                    summary: "Different second upstream bug in t0",
                    upstreamTaskId: "t0",
                    affectedPaths: ["src/upstream.ts"],
                  },
                  nonBlockingNotes: [],
                } satisfies VerifierVerdict,
              });
              return;
            }
          }
          handle.complete({ structuredOutput: passVerdict() });
          return;
        }
        const taskId = req.nodeId.split(":")[0];
        writeRelFile(
          req.cwd,
          taskId === "t1" ? "src/feature.ts" : "src/upstream.ts",
          `export const x = '${taskId}';\n`,
        );
        handle.complete();
      },
    });

    const { controller, draft } = await TroopController.startScout(
      "Auto verifier_escalation pair cap",
      {
        repoRoot,
        worktreeManager: wm,
        runner,
        config: { maxAutoRemediations: 2 },
      },
    );
    controllersToClose.push(controller);
    await controller.approveAndFreeze(draft);

    const paused1 = await controller.waitUntilSettled();
    assert.equal(paused1.status, "paused");
    assert.equal(paused1.pauseReason, "verifier_escalation");
    assert.equal(scoutCalls, 1);
    assert.equal(controller.getSnapshot().triageContext?.humanDecisionRequired, false);

    // Main-window autonomous triage splices t_up_fix before queued t1 via mutateDag
    const spliceRes = await controller.mutateDag({
      addTasks: [
        {
          id: "t_up_fix",
          title: "Fix upstream helper",
          description: "Write src/upstream.ts",
          ownedPaths: ["src/upstream.ts"],
          beforeTaskIds: ["t1"],
          acceptanceCriteria: ["ok"],
        },
      ],
      resume: true,
      isAutonomousTurn: true,
    });
    assert.equal(spliceRes.ok, true);

    const paused = await controller.waitUntilSettled();
    assert.equal(paused.status, "paused");
    assert.equal(paused.pauseReason, "verifier_escalation");
    // Spliced t_up_fix before t1 and integrated it on escalation #1, then paused on #2
    assert.equal(controller.store.getTask("t_up_fix")?.status, "integrated");
    assert.ok(controller.store.getTask("t1")!.dependsOn.includes("t_up_fix"));
    assert.equal(paused.autoRemediationsUsed, 1);
    assert.equal(scoutCalls, 1);
  });

  it("3. auto-remediates task_failed once per failing task and allows manual diagnose() on task_failed", async () => {
    const { repoRoot, cacheRoot } = initTempGitRepo();
    const wm = await WorktreeManager.create(repoRoot, { cacheRoot });

    const initialDraft: ScoutDraft = {
      swarmRecommendation: { recommended: true, rationale: "task_failed" },
      contractsMarkdown: "# Contracts\n",
      tasks: [
        {
          id: "t1",
          title: "Dependent task",
          description: "Needs src/prereq.ts",
          dependsOn: [],
          ownedPaths: ["src/t1.ts"],
          acceptanceCriteria: ["ok"],
          skipVerifier: true,
        },
        {
          id: "t2",
          title: "Downstream task",
          description: "Depends on t1",
          dependsOn: ["t1"],
          ownedPaths: ["src/t2.ts"],
          acceptanceCriteria: ["ok"],
          skipVerifier: true,
        },
      ],
      suggestedPerMergeVerifyCommands: [],
      suggestedFinalVerifyCommands: [],
      assumptions: [],
      risks: [],
    };
    const prereqDraft: ScoutDraft = {
      swarmRecommendation: { recommended: true, rationale: "prereq" },
      contractsMarkdown: "# Contracts\n",
      tasks: [
        {
          id: "t_prereq",
          title: "Add prerequisite",
          description: "Write src/prereq.ts",
          dependsOn: [],
          ownedPaths: ["src/prereq.ts"],
          acceptanceCriteria: ["ok"],
        },
      ],
      suggestedPerMergeVerifyCommands: [],
      suggestedFinalVerifyCommands: [],
      assumptions: [],
      risks: [],
    };

    let scoutCalls = 0;
    let t1Calls = 0;
    const runner = new FakeRunnerAdapter({
      onSpawn: (req, handle) => {
        if (req.agent === "troop-scout") {
          scoutCalls++;
          handle.complete({
            structuredOutput: scoutCalls === 1 ? initialDraft : prereqDraft,
          });
          return;
        }
        if (req.agent === "troop-verifier") {
          handle.complete({ structuredOutput: passVerdict() });
          return;
        }
        const taskId = req.nodeId.split(":")[0];
        if (taskId === "t1") {
          t1Calls++;
          if (t1Calls === 1) {
            handle.fail("Missing src/prereq.ts");
            return;
          }
          // After auto-remediation integrated t_prereq, src/prereq.ts exists in t1's worktree!
          assert.equal(existsSync(path.join(req.cwd, "src", "prereq.ts")), true);
          writeRelFile(req.cwd, "src/t1.ts", "export const t1 = 1;\n");
          handle.complete();
          return;
        }
        writeRelFile(
          req.cwd,
          taskId === "t_prereq" ? "src/prereq.ts" : "src/t2.ts",
          `export const x = '${taskId}';\n`,
        );
        handle.complete();
      },
    });

    const { controller, draft } = await TroopController.startScout(
      "Auto task_failed heal",
      {
        repoRoot,
        worktreeManager: wm,
        runner,
        config: { maxRetriesPerTask: 0, maxAutoRemediations: 2 },
      },
    );
    controllersToClose.push(controller);
    await controller.approveAndFreeze(draft);

    const paused1 = await controller.waitUntilSettled();
    assert.equal(paused1.status, "paused");
    assert.equal(paused1.pauseReason, "task_failed");
    assert.equal(scoutCalls, 1);
    const triage1 = controller.getSnapshot().triageContext;
    assert.ok(triage1);
    assert.equal(triage1.failedTasks.length, 1);
    assert.equal(triage1.failedTasks[0].id, "t1");
    assert.equal(triage1.humanDecisionRequired, false);

    // Main-window autonomous triage adds prerequisite before t1 and retries t1 atomically
    const healRes = await controller.mutateDag({
      addTasks: [
        {
          id: "t_prereq",
          title: "Add prerequisite",
          description: "Write src/prereq.ts",
          ownedPaths: ["src/prereq.ts"],
          beforeTaskIds: ["t1"],
          acceptanceCriteria: ["ok"],
        },
      ],
      retryTasks: [{ taskId: "t1", hint: "Now src/prereq.ts exists" }],
      resume: true,
      isAutonomousTurn: true,
    });
    assert.equal(healRes.ok, true);

    const done = await controller.waitUntilSettled();
    assert.equal(done.status, "completed");
    assert.equal(done.autoRemediationsUsed, 1);
    assert.equal(controller.store.getTask("t_prereq")?.status, "integrated");
    assert.equal(controller.store.getTask("t1")?.status, "integrated");
    assert.equal(controller.store.getTask("t2")?.status, "integrated");

    // Also verify manual diagnose() is now allowed when paused on task_failed
    const { repoRoot: repo2, cacheRoot: cache2 } = initTempGitRepo();
    const wm2 = await WorktreeManager.create(repo2, { cacheRoot: cache2 });
    let scout2Calls = 0;
    const runner2 = new FakeRunnerAdapter({
      onSpawn: (req, handle) => {
        if (req.agent === "troop-scout") {
          scout2Calls++;
          handle.complete({
            structuredOutput: scout2Calls === 1 ? initialDraft : prereqDraft,
          });
          return;
        }
        handle.fail("always fails");
      },
    });
    const { controller: c2, draft: d2 } = await TroopController.startScout(
      "Manual diagnose on task_failed",
      {
        repoRoot: repo2,
        worktreeManager: wm2,
        runner: runner2,
        config: { maxRetriesPerTask: 0, maxAutoRemediations: 0 },
      },
    );
    controllersToClose.push(c2);
    await c2.approveAndFreeze(d2);
    const paused2 = await c2.waitUntilSettled();
    assert.equal(paused2.status, "paused");
    assert.equal(paused2.pauseReason, "task_failed");
    const diag2 = await c2.diagnose();
    assert.equal(diag2.tasks[0]?.id, "t_prereq");
  });

  it("4. deterministically auto-amends additive contract_amendment when 0 integrated tasks are stale and pauses at cap or when >=1 integrated task exists", async () => {
    const { repoRoot, cacheRoot } = initTempGitRepo();
    const wm = await WorktreeManager.create(repoRoot, { cacheRoot });

    const initialDraft: ScoutDraft = {
      swarmRecommendation: { recommended: true, rationale: "auto amend" },
      contractsMarkdown: "# Contracts v1\n- `export interface Foo { id: string }`\n",
      tasks: [
        {
          id: "t1",
          title: "Task 1",
          description: "Posts contract_blocker at 0/2 integrated",
          dependsOn: [],
          ownedPaths: ["src/a.ts"],
          acceptanceCriteria: ["ok"],
          skipVerifier: true,
        },
        {
          id: "t2",
          title: "Task 2",
          description: "Waits on t1",
          dependsOn: ["t1"],
          ownedPaths: ["src/b.ts"],
          acceptanceCriteria: ["ok"],
          skipVerifier: true,
        },
      ],
      suggestedPerMergeVerifyCommands: [],
      suggestedFinalVerifyCommands: [],
      assumptions: [],
      risks: [],
    };

    const amendDraft: ContractAmendmentDraft = {
      summary: "Add optional tag field to Foo",
      amendedContractsMarkdown:
        "# Contracts v2\n- `export interface Foo { id: string; tag?: string }`\n",
      reconciliationTasks: [],
      staleTaskDispositions: [],
    };

    let scoutCalls = 0;
    let t1Calls = 0;
    const runner = new FakeRunnerAdapter({
      onSpawn: async (req, handle) => {
        if (req.agent === "troop-scout") {
          scoutCalls++;
          handle.complete({
            structuredOutput: scoutCalls === 1 ? initialDraft : amendDraft,
          });
          return;
        }
        const taskId = req.nodeId.split(":")[0];
        if (taskId === "t1") {
          t1Calls++;
          if (t1Calls === 1) {
            const binding = readWorkerBinding(req.cwd);
            const bridge = getRunBridge(binding.runId)!;
            await bridge.postBlackboard(binding.token, {
              kind: "contract_blocker",
              summary: "Foo needs optional tag field before implementing src/a.ts",
              paths: ["src/a.ts"],
            });
            handle.complete({ output: "blocked" });
            return;
          }
          // After auto-amendment, prompt must include Contracts v2!
          assert.ok(req.task.includes("Contracts v2"));
          writeRelFile(req.cwd, "src/a.ts", "export const a = 1;\n");
          handle.complete();
          return;
        }
        // t2 posts another contract_blocker AFTER t1 is already integrated -> MUST pause!
        const binding = readWorkerBinding(req.cwd);
        const bridge = getRunBridge(binding.runId)!;
        await bridge.postBlackboard(binding.token, {
          kind: "contract_blocker",
          summary: "Breaking change after t1 already integrated",
          paths: ["src/b.ts"],
        });
        handle.complete({ output: "blocked" });
      },
    });

    const { controller, draft } = await TroopController.startScout(
      "Additive auto-amendment test",
      {
        repoRoot,
        worktreeManager: wm,
        runner,
        config: { maxAutoAmendments: 2 },
      },
    );
    controllersToClose.push(controller);
    await controller.approveAndFreeze(draft);

    // t1's blocker at 0/2 integrated pauses with triageContext; main window applies amendment
    const paused1 = await controller.waitUntilSettled();
    assert.equal(paused1.status, "paused");
    assert.equal(paused1.pauseReason, "contract_amendment");
    assert.equal(paused1.contractVersion, 1);
    assert.equal(scoutCalls, 1);
    const triage1 = controller.getSnapshot().triageContext;
    assert.ok(triage1);
    assert.equal(triage1.pendingContractBlockers.length, 1);
    assert.equal(triage1.humanDecisionRequired, false);

    const amend1 = await controller.mutateDag({
      amendContracts: {
        contracts: amendDraft.amendedContractsMarkdown,
        summary: amendDraft.summary,
      },
      resume: true,
      isAutonomousTurn: true,
    });
    assert.equal(amend1.ok, true);
    assert.equal(amend1.contractVersion, 2);

    // t1 integrates cleanly, then t2 posts a contract_blocker AFTER t1 is integrated
    const paused = await controller.waitUntilSettled();
    assert.equal(paused.status, "paused");
    assert.equal(paused.pauseReason, "contract_amendment");
    assert.equal(paused.contractVersion, 2);
    assert.equal(paused.autoAmendmentsUsed, 1);
    assert.equal(controller.store.getTask("t1")?.status, "integrated");
    assert.equal(scoutCalls, 1, "Must NOT spawn hidden amend scout");

    // Breaking amendment while t1 is integrated requires explicit allowBreaking confirmation
    const breakingAttempt = await controller.mutateDag({
      amendContracts: {
        contracts: "# Contracts v3\n- `export interface Foo { id: number }`\n",
        summary: "Breaking change to Foo.id",
      },
      resume: true,
      isAutonomousTurn: true,
    });
    assert.equal(breakingAttempt.ok, false);
    assert.equal(breakingAttempt.requiresConfirmation, true);
    assert.deepEqual(breakingAttempt.affectedIntegratedTasks, ["t1"]);
    assert.ok((breakingAttempt.contractsUnifiedDiff ?? "").includes("-"));
  });

  it("5. routes deps.ts blocked strategy in Step 3 and verifying_final to setup_required (never verifier_error or final_verify_failed)", async () => {
    const setupRepo = () => {
      const { repoRoot, cacheRoot } = initTempGitRepo();
      writeRelFile(repoRoot, ".gitignore", "sync-server/node_modules/\n");
      writeRelFile(
        repoRoot,
        "sync-server/package.json",
        JSON.stringify({ name: "sync-server", version: "1.0.0" }),
      );
      writeRelFile(
        repoRoot,
        "sync-server/package-lock.json",
        JSON.stringify({ name: "sync-server", lockfileVersion: 3 }),
      );
      writeRelFile(repoRoot, "sync-server/src/a.ts", "export const a = 1;\n");
      git(repoRoot, ["add", "."]);
      git(repoRoot, ["commit", "-m", "add sync-server"]);
      writeRelFile(
        repoRoot,
        "sync-server/node_modules/pkg/index.js",
        "module.exports = 1;\n",
      );
      return { repoRoot, cacheRoot };
    };

    // Part A: Step 3 per-merge verify blocked -> setup_required (never verifier_error)
    {
      const { repoRoot, cacheRoot } = setupRepo();
      const wm = await WorktreeManager.create(repoRoot, { cacheRoot });
      const origProvision = wm.provisionWorktreeDeps.bind(wm);
      wm.provisionWorktreeDeps = async (wtPath, cfg, opts) => {
        if (wtPath === wm.verifyWorktreePath(wtPath.split("/").slice(-2, -1)[0] ?? "") || wtPath.endsWith("/verify")) {
          return {
            strategy: "blocked",
            syntheticPaths: [],
            traps: { hasWorkspaceTrap: true, hasManifestTrap: false, reasons: ["simulated verify block"] },
            error: "Simulated Step 3 dependency block",
          };
        }
        return origProvision(wtPath, cfg, opts);
      };

      const draft: ScoutDraft = {
        swarmRecommendation: { recommended: true, rationale: "step3 block" },
        contractsMarkdown: "# Contracts\n",
        tasks: [
          {
            id: "t1",
            title: "Safe edit",
            description: "Edit src",
            dependsOn: [],
            ownedPaths: ["sync-server/src/a.ts"],
            acceptanceCriteria: ["ok"],
            skipVerifier: true,
          },
        ],
        suggestedPerMergeVerifyCommands: ["node -e 'process.exit(0)'"],
        suggestedFinalVerifyCommands: [],
        assumptions: [],
        risks: [],
      };
      const runner = new FakeRunnerAdapter({
        onSpawn: (req, handle) => {
          if (req.agent === "troop-scout") {
            handle.complete({ structuredOutput: draft });
            return;
          }
          writeRelFile(req.cwd, "sync-server/src/a.ts", "export const a = 2;\n");
          handle.complete();
        },
      });

      const { controller, draft: scouted } = await TroopController.startScout(
        "Step 3 setup_required routing",
        {
          repoRoot,
          worktreeManager: wm,
          runner,
          config: { worktreeNodeModulesMode: "symlink" },
        },
      );
      controllersToClose.push(controller);
      await controller.approveAndFreeze(scouted);

      const paused = await controller.waitUntilSettled();
      assert.equal(paused.status, "paused");
      assert.equal(paused.pauseReason, "setup_required");
      assert.equal(controller.store.getTask("t1")?.status, "queued_for_merge");
    }

    // Part B: verifying_final blocked -> setup_required (never final_verify_failed)
    {
      const { repoRoot, cacheRoot } = setupRepo();
      const wm = await WorktreeManager.create(repoRoot, { cacheRoot });
      const origProvision = wm.provisionWorktreeDeps.bind(wm);
      wm.provisionWorktreeDeps = async (wtPath, cfg, opts) => {
        if (wtPath.endsWith("/verify")) {
          return {
            strategy: "blocked",
            syntheticPaths: [],
            traps: { hasWorkspaceTrap: true, hasManifestTrap: false, reasons: ["simulated final verify block"] },
            error: "Simulated final verify dependency block",
          };
        }
        return origProvision(wtPath, cfg, opts);
      };

      const draft: ScoutDraft = {
        swarmRecommendation: { recommended: true, rationale: "final block" },
        contractsMarkdown: "# Contracts\n",
        tasks: [
          {
            id: "t1",
            title: "Safe edit",
            description: "Edit src",
            dependsOn: [],
            ownedPaths: ["sync-server/src/a.ts"],
            acceptanceCriteria: ["ok"],
            skipVerifier: true,
          },
        ],
        suggestedPerMergeVerifyCommands: [],
        suggestedFinalVerifyCommands: ["node -e 'process.exit(0)'"],
        assumptions: [],
        risks: [],
      };
      const runner = new FakeRunnerAdapter({
        onSpawn: (req, handle) => {
          if (req.agent === "troop-scout") {
            handle.complete({ structuredOutput: draft });
            return;
          }
          writeRelFile(req.cwd, "sync-server/src/a.ts", "export const a = 2;\n");
          handle.complete();
        },
      });

      const { controller, draft: scouted } = await TroopController.startScout(
        "Final verify setup_required routing",
        {
          repoRoot,
          worktreeManager: wm,
          runner,
          config: { worktreeNodeModulesMode: "symlink" },
        },
      );
      controllersToClose.push(controller);
      await controller.approveAndFreeze(scouted);

      const paused = await controller.waitUntilSettled();
      assert.equal(paused.status, "paused");
      assert.equal(paused.pauseReason, "setup_required");
    }
  });

  it("6. enforces fail-closed verifier_error retries (up to 2 retries / 3 attempts) and consecutive 2-distinct-task circuit breaker", async () => {
    // Part A: 2 transient verifier errors followed by pass on 3rd attempt -> completes
    {
      const { repoRoot, cacheRoot } = initTempGitRepo();
      const wm = await WorktreeManager.create(repoRoot, { cacheRoot });
      const draft: ScoutDraft = {
        swarmRecommendation: { recommended: true, rationale: "verifier retry" },
        contractsMarkdown: "# Contracts\n",
        tasks: [
          {
            id: "t1",
            title: "Task 1",
            description: "Write src/a.ts",
            dependsOn: [],
            ownedPaths: ["src/a.ts"],
            acceptanceCriteria: ["ok"],
          },
        ],
        suggestedPerMergeVerifyCommands: [],
        suggestedFinalVerifyCommands: [],
        assumptions: [],
        risks: [],
      };
      let verifierCalls = 0;
      const runner = new FakeRunnerAdapter({
        onSpawn: (req, handle) => {
          if (req.agent === "troop-scout") {
            handle.complete({ structuredOutput: draft });
            return;
          }
          if (req.agent === "troop-verifier") {
            verifierCalls++;
            if (verifierCalls <= 2) {
              handle.fail("transient network timeout");
              return;
            }
            handle.complete({ structuredOutput: passVerdict() });
            return;
          }
          writeRelFile(req.cwd, "src/a.ts", "export const a = 1;\n");
          handle.complete();
        },
      });

      const { controller, draft: scouted } = await TroopController.startScout(
        "Verifier 2-retry recovery",
        {
          repoRoot,
          worktreeManager: wm,
          runner,
          verifierRetryBackoffMs: 5,
        },
      );
      controllersToClose.push(controller);
      await controller.approveAndFreeze(scouted);

      const done = await controller.waitUntilSettled();
      assert.equal(done.status, "completed");
      assert.equal(verifierCalls, 3);
    }

    // Part B: Consecutive verifier errors across 2 distinct tasks pause immediately without retrying task 2
    {
      const { repoRoot, cacheRoot } = initTempGitRepo();
      const wm = await WorktreeManager.create(repoRoot, { cacheRoot });
      const draft: ScoutDraft = {
        swarmRecommendation: { recommended: true, rationale: "2-task breaker" },
        contractsMarkdown: "# Contracts\n",
        tasks: [
          {
            id: "t1",
            title: "Task 1",
            description: "Write src/a.ts",
            dependsOn: [],
            ownedPaths: ["src/a.ts"],
            acceptanceCriteria: ["ok"],
          },
          {
            id: "t2",
            title: "Task 2",
            description: "Write src/b.ts",
            dependsOn: ["t1"],
            ownedPaths: ["src/b.ts"],
            acceptanceCriteria: ["ok"],
          },
        ],
        suggestedPerMergeVerifyCommands: [],
        suggestedFinalVerifyCommands: [],
        assumptions: [],
        risks: [],
      };
      let t1VerifyCalls = 0;
      let t2VerifyCalls = 0;
      const runner = new FakeRunnerAdapter({
        onSpawn: (req, handle) => {
          if (req.agent === "troop-scout") {
            handle.complete({ structuredOutput: draft });
            return;
          }
          if (req.agent === "troop-verifier") {
            const taskId = req.nodeId.split(":")[0];
            if (taskId === "t1") {
              t1VerifyCalls++;
              if (t1VerifyCalls === 1) {
                handle.fail("transient error on t1");
                return;
              }
              handle.complete({ structuredOutput: passVerdict() });
              return;
            }
            t2VerifyCalls++;
            handle.fail("transient error on t2");
            return;
          }
          const taskId = req.nodeId.split(":")[0];
          writeRelFile(
            req.cwd,
            taskId === "t1" ? "src/a.ts" : "src/b.ts",
            `export const x = '${taskId}';\n`,
          );
          handle.complete();
        },
      });

      const { controller, draft: scouted } = await TroopController.startScout(
        "Consecutive 2-task verifier breaker",
        {
          repoRoot,
          worktreeManager: wm,
          runner,
          verifierRetryBackoffMs: 5,
        },
      );
      controllersToClose.push(controller);
      await controller.approveAndFreeze(scouted);

      const paused = await controller.waitUntilSettled();
      assert.equal(paused.status, "paused");
      assert.equal(paused.pauseReason, "verifier_error");
      assert.equal(t1VerifyCalls, 2);
      assert.equal(t2VerifyCalls, 1, "Must pause immediately on 2nd distinct task without retrying");
      assert.match(controller.getLastDiagnostic() ?? "", /2 distinct tasks/);
    }
  });

  it("7. splits Step 5 CAS divergence into integrity_error and auto-resumes clean cold-start /reload recovery", async () => {
    // Part A: Step 5 CAS divergence -> integrity_error (hard pause)
    {
      const { repoRoot, cacheRoot } = initTempGitRepo();
      const wm = await WorktreeManager.create(repoRoot, { cacheRoot });
      const draft: ScoutDraft = {
        swarmRecommendation: { recommended: true, rationale: "cas" },
        contractsMarkdown: "# Contracts\n",
        tasks: [
          {
            id: "t1",
            title: "Task 1",
            description: "Write src/a.ts",
            dependsOn: [],
            ownedPaths: ["src/a.ts"],
            acceptanceCriteria: ["ok"],
            skipVerifier: true,
          },
        ],
        suggestedPerMergeVerifyCommands: [],
        suggestedFinalVerifyCommands: [],
        assumptions: [],
        risks: [],
      };
      wm.advanceIntegrationRefCas = async () => ({
        ok: false,
        error: "CAS ref mismatch: external modification detected",
      });
      const runner = new FakeRunnerAdapter({
        onSpawn: (req, handle) => {
          if (req.agent === "troop-scout") {
            handle.complete({ structuredOutput: draft });
            return;
          }
          writeRelFile(req.cwd, "src/a.ts", "export const a = 1;\n");
          handle.complete();
        },
      });

      const { controller, draft: scouted } = await TroopController.startScout(
        "Step 5 integrity_error test",
        { repoRoot, worktreeManager: wm, runner },
      );
      controllersToClose.push(controller);
      await controller.approveAndFreeze(scouted);

      const paused = await controller.waitUntilSettled();
      assert.equal(paused.status, "paused");
      assert.equal(paused.pauseReason, "integrity_error");
      assert.match(controller.getLastDiagnostic() ?? "", /CAS ref mismatch/);
    }

    // Part B: Clean cold-start /reload auto-resumes without manual resume() and emits auto_reload_resumed
    {
      const { repoRoot, cacheRoot } = initTempGitRepo();
      const wm = await WorktreeManager.create(repoRoot, { cacheRoot });
      const draft: ScoutDraft = {
        swarmRecommendation: { recommended: true, rationale: "reload" },
        contractsMarkdown: "# Contracts\n",
        tasks: [
          {
            id: "t1",
            title: "Task 1",
            description: "Write src/a.ts",
            dependsOn: [],
            ownedPaths: ["src/a.ts"],
            acceptanceCriteria: ["ok"],
            skipVerifier: true,
          },
        ],
        suggestedPerMergeVerifyCommands: [],
        suggestedFinalVerifyCommands: [],
        assumptions: [],
        risks: [],
      };
      const runner1 = new FakeRunnerAdapter({
        onSpawn: (req, handle) => {
          if (req.agent === "troop-scout") {
            handle.complete({ structuredOutput: draft });
          }
          // Leave t1 running until sudden shutdown
        },
      });
      const { controller: c1, draft: scouted } = await TroopController.startScout(
        "Clean reload auto-resume",
        { repoRoot, worktreeManager: wm, runner: runner1 },
      );
      controllersToClose.push(c1);
      await c1.approveAndFreeze(scouted);
      await waitForCondition(() => c1.store.getTask("t1")?.status === "running");
      const runId = c1.runId;
      await c1.shutdown();

      const runner2 = new FakeRunnerAdapter({
        onSpawn: (req, handle) => {
          writeRelFile(req.cwd, "src/a.ts", "export const a = 2;\n");
          handle.complete();
        },
      });
      // Default openRun auto-resumes cleanly!
      const c2 = await TroopController.openRun(runId, {
        repoRoot,
        worktreeManager: wm,
        runner: runner2,
      });
      controllersToClose.push(c2);

      const done = await c2.waitUntilSettled();
      assert.equal(done.status, "completed");
      assert.equal(c2.store.getTask("t1")?.status, "integrated");
      assert.ok(
        c2.store
          .readEvents()
          .some(
            (e) =>
              e.type === "recovery_action" &&
              e.action === "auto_reload_resumed",
          ),
      );
    }
  });

  it("8. runs 2-stage stall watchdog: soft nudge at Stage 1, recycles ONLY wedged worker at Stage 2 without pausing healthy sibling", async () => {
    const { repoRoot, cacheRoot } = initTempGitRepo();
    const wm = await WorktreeManager.create(repoRoot, { cacheRoot });

    const draft: ScoutDraft = {
      swarmRecommendation: { recommended: true, rationale: "2-stage stall" },
      contractsMarkdown: "# Contracts\n",
      tasks: [
        {
          id: "t_wedged",
          title: "Wedged worker",
          description: "Wedges on attempt 1, succeeds on attempt 2",
          dependsOn: [],
          ownedPaths: ["src/wedged.ts"],
          acceptanceCriteria: ["ok"],
          skipVerifier: true,
        },
        {
          id: "t_healthy",
          title: "Healthy sibling",
          description: "Keeps making progress while sibling is recycled",
          dependsOn: [],
          ownedPaths: ["src/healthy.ts"],
          acceptanceCriteria: ["ok"],
          skipVerifier: true,
        },
      ],
      suggestedPerMergeVerifyCommands: [],
      suggestedFinalVerifyCommands: [],
      assumptions: [],
      risks: [],
    };

    let wedgedCalls = 0;
    let healthyHandle: ReturnType<FakeRunnerAdapter["getHandle"]> | undefined;
    let healthyCwd = "";

    const runner = new FakeRunnerAdapter({
      supportsSteer: true,
      onSpawn: (req, handle) => {
        if (req.agent === "troop-scout") {
          handle.complete({ structuredOutput: draft });
          return;
        }
        const taskId = req.nodeId.split(":")[0];
        if (taskId === "t_wedged") {
          wedgedCalls++;
          if (wedgedCalls === 1) {
            // Dirty the worktree then wedge completely (no progress, no completion)
            writeRelFile(req.cwd, "src/wedged.ts", "export const partial = 'dirty';\n");
            return;
          }
          // Attempt 2 after Stage 2 recycle must start from clean worktree!
          assert.equal(existsSync(path.join(req.cwd, "src", "wedged.ts")), false);
          writeRelFile(req.cwd, "src/wedged.ts", "export const wedged = 'recovered';\n");
          handle.complete();
          return;
        }
        if (taskId === "t_healthy") {
          healthyHandle = handle;
          healthyCwd = req.cwd;
        }
      },
    });

    const { controller, draft: scouted } = await TroopController.startScout(
      "2-stage stall watchdog test",
      {
        repoRoot,
        worktreeManager: wm,
        runner,
        config: {
          maxConcurrency: 2,
          stallTimeoutMs: 120,
          workerExecutionMode: "rpc_detached",
        },
      },
    );
    controllersToClose.push(controller);
    await controller.approveAndFreeze(scouted);

    await waitForCondition(() => Boolean(healthyHandle));

    // Keep healthy sibling alive with progress ticks while wedged worker hits Stage 1 (120ms) and Stage 2 (240ms)
    const pulse = setInterval(() => {
      healthyHandle?.emitProgress({ output: "still working" });
    }, 40);
    try {
      await waitForCondition(
        () =>
          controller.store
            .readEvents()
            .some(
              (e) =>
                e.type === "recovery_action" &&
                e.action === "stall_worker_recycled" &&
                e.taskId === "t_wedged",
            ),
        5000,
      );
    } finally {
      clearInterval(pulse);
    }

    // Stage 1 soft nudge was sent to t_wedged; healthy sibling was NEVER stopped!
    assert.ok(runner.steers.length >= 1, "Expected Stage 1 soft steer nudge");
    assert.equal(
      controller.store.getTask("t_healthy")?.status,
      "running",
      "Healthy sibling must remain running undisturbed during Stage 2 recycle",
    );
    assert.equal(controller.getSnapshot().run.status, "running");

    // Finish healthy sibling -> both tasks integrate and run completes cleanly!
    writeRelFile(healthyCwd, "src/healthy.ts", "export const healthy = true;\n");
    healthyHandle!.complete();

    const done = await controller.waitUntilSettled();
    assert.equal(done.status, "completed");
    assert.equal(controller.store.getTask("t_wedged")?.status, "integrated");
    assert.equal(controller.store.getTask("t_healthy")?.status, "integrated");
    assert.equal(
      controller.store
        .getTask("t_wedged")!
        .attempts.some((a) => a.outcome === "interrupted"),
      true,
    );
  });
});
