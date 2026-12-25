import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { getRunBridge, readWorkerBinding } from "../src/bridge.ts";
import {
  TroopController,
  type CreateFromPlanOptions,
  type CreateFromPlanTaskInput,
} from "../src/controller.ts";
import { checkCeilingsLocked } from "../src/controller/worker-lifecycle.ts";
import { countFailedAttempts, countInterruptedAttempts } from "../src/dag.ts";
import { FakeRunnerAdapter } from "../src/runner/fake.ts";
import { TroopStore, findActiveRun } from "../src/store.ts";
import type { SpawnRequest, VerifierVerdict } from "../src/types.ts";
import {
  WorktreeManager,
  attemptRef,
  integrationRef,
} from "../src/worktree.ts";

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

function initTempGitRepo(): { repoRoot: string; cacheRoot: string; baseCommit: string } {
  const repoRoot = makeTempDir("pi-troop-ctrl-repo-");
  const cacheRoot = makeTempDir("pi-troop-ctrl-cache-");
  git(repoRoot, ["init", "-b", "main"]);
  mkdirSync(path.join(repoRoot, "src"), { recursive: true });
  writeFileSync(path.join(repoRoot, "README.md"), "# Test Repo\n", "utf8");
  writeFileSync(path.join(repoRoot, "src", "other.ts"), "export const other = 1;\n", "utf8");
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

async function startPlan(
  plan: {
    goal: string;
    contractsMarkdown?: string;
    tasks: CreateFromPlanTaskInput[];
  },
  opts: CreateFromPlanOptions,
): Promise<TroopController> {
  const controller = await TroopController.createFromPlan(
    {
      goal: plan.goal,
      contractsMarkdown:
        plan.contractsMarkdown ?? "# Contracts\n- Complete all planned tasks\n",
      tasks: plan.tasks,
    },
    opts,
  );
  controllersToClose.push(controller);
  return controller;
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

describe("TroopController end-to-end & fault-injection suite", () => {
  it("1. runs happy-path multi-wave DAG with blackboard visibility, verify commands, fresh verifier, diff & apply", async () => {
    const { repoRoot, cacheRoot } = initTempGitRepo();
    const wm = await WorktreeManager.create(repoRoot, { cacheRoot });

    const observedParallel = new Set<string>();
    let t2SawT1Provisional = false;
    let t3SawT1Committed = false;

    const runner = new FakeRunnerAdapter({
      onSpawn: async (req, handle) => {
        if (req.agent === "troop-verifier") {
          handle.complete({
            structuredOutput: passVerdict(),
            usage: { inputTokens: 80, outputTokens: 20, costUsd: 0.005 },
          });
          return;
        }

        // troop-worker: verify binding file & bridge
        const binding = readWorkerBinding(req.cwd);
        const bridge = getRunBridge(binding.runId)!;
        assert.ok(bridge, "in-process controller bridge should be registered");

        if (binding.taskId === "t0") {
          writeRelFile(req.cwd, "src/types.ts", "export interface User { id: string }\n");
          handle.complete({ usage: { inputTokens: 50, outputTokens: 20, costUsd: 0.01 } });
          return;
        }
        if (binding.taskId === "t1") {
          observedParallel.add("t1");
          await bridge.postBlackboard(binding.token, {
            kind: "interface_note",
            summary: "Module A returns 'A'",
            paths: ["src/a.ts"],
          });
          writeRelFile(req.cwd, "src/a.ts", "export const a = () => 'A';\n");
          // Slight async delay so t2 runs concurrently before t1 integrates
          setTimeout(() => {
            handle.complete({ usage: { inputTokens: 60, outputTokens: 25, costUsd: 0.01 } });
          }, 15);
          return;
        }
        if (binding.taskId === "t2") {
          observedParallel.add("t2");
          // t2's default read must NOT see t1's provisional entry while t1 is running
          const readRes = await bridge.readBlackboard(binding.token, {});
          if (readRes.entries.some((e) => e.taskId === "t1" && e.status === "provisional")) {
            t2SawT1Provisional = true;
          }
          writeRelFile(req.cwd, "src/b.ts", "export const b = () => 'B';\n");
          handle.complete({ usage: { inputTokens: 60, outputTokens: 25, costUsd: 0.01 } });
          return;
        }
        if (binding.taskId === "t3") {
          // By the time t3 starts, t1's entry MUST be committed and visible!
          const readRes = await bridge.readBlackboard(binding.token, {});
          t3SawT1Committed = readRes.entries.some(
            (e) => e.taskId === "t1" && e.status === "committed",
          );
          writeRelFile(
            req.cwd,
            "src/index.ts",
            "export { a } from './a.ts';\nexport { b } from './b.ts';\n",
          );
          handle.complete({ usage: { inputTokens: 70, outputTokens: 30, costUsd: 0.01 } });
        }
      },
    });

    const controller = await startPlan(
      {
        goal: "Build modular feature",
        contractsMarkdown:
          "# Contracts\n- Export `User` from `src/types.ts`\n- Export `a()` and `b()` wired in `src/index.ts`\n",
        tasks: [
          {
            id: "t0",
            title: "Foundation types",
            description: "Create shared User type",
            dependsOn: [],
            ownedPaths: ["src/types.ts"],
            acceptanceCriteria: ["src/types.ts exports User"],
          },
          {
            id: "t1",
            title: "Module A",
            description: "Implement module A",
            dependsOn: ["t0"],
            ownedPaths: ["src/a.ts"],
            acceptanceCriteria: ["src/a.ts exports a()"],
          },
          {
            id: "t2",
            title: "Module B",
            description: "Implement module B",
            dependsOn: ["t0"],
            ownedPaths: ["src/b.ts"],
            acceptanceCriteria: ["src/b.ts exports b()"],
          },
          {
            id: "t3",
            title: "Wire index",
            description: "Export a and b from index",
            dependsOn: ["t1", "t2"],
            ownedPaths: ["src/index.ts"],
            acceptanceCriteria: ["src/index.ts exports a and b"],
          },
        ],
      },
      {
        repoRoot,
        runner,
        worktreeManager: wm,
        config: {
          verifierPolicy: "always",
          finalAdversarialReview: false,
          perMergeVerifyCommands: ['node -e "process.exit(0)"'],
          finalVerifyCommands: [
            'node -e "const fs=require(\'node:fs\'); if(!fs.existsSync(\'src/index.ts\')) process.exit(1)"',
          ],
        },
      },
    );

    const settled = await controller.waitUntilSettled();

    assert.equal(settled.status, "completed");
    assert.equal(t2SawT1Provisional, false);
    assert.equal(t3SawT1Committed, true);
    assert.deepEqual([...observedParallel].sort(), ["t1", "t2"]);
    assert.ok(settled.budget.spawnsUsed >= 8); // 4 workers + 4 verifiers
    assert.ok(settled.budget.estimatedCostUsd > 0);

    // Bridge unregistered after completion
    assert.equal(getRunBridge(controller.runId), undefined);

    // Diff shows integrated files while user checkout is untouched
    assert.equal(existsSync(path.join(repoRoot, "src", "index.ts")), false);
    const diffRes = await controller.diff();
    assert.match(diffRes.stat, /src\/index\.ts/);

    // Apply fast-forward onto user's main branch
    const applyRes = await controller.apply("ff");
    assert.equal(applyRes.ok, true);
    assert.equal(existsSync(path.join(repoRoot, "src", "index.ts")), true);

    await controller.clean({ deleteBranches: true });
    assert.equal(await wm.resolveRef(integrationRef(controller.runId)), null);

    // Regression (#21.1): openRun succeeds on cleaned terminal runs even after branches are deleted
    const reopened = await TroopController.openRun(controller.runId, {
      repoRoot,
      runner,
      worktreeManager: wm,
    });
    controllersToClose.push(reopened);
    assert.equal(reopened.getSnapshot().run.status, "completed");
  });

  it("2. handles scope_violation bounce with attempt-ref pinning and pre-restored in-scope edits on retry", async () => {
    const { repoRoot, cacheRoot } = initTempGitRepo();
    const wm = await WorktreeManager.create(repoRoot, { cacheRoot });

    let workerAttemptSeen = 0;
    let attempt2HadPreRestoredInScope = false;
    let attempt2HadOutOfScopeStripped = false;
    let attempt2PromptMentionedRef = false;

    const runner = new FakeRunnerAdapter({
      onSpawn: (req, handle) => {
        workerAttemptSeen++;
        if (workerAttemptSeen === 1) {
          // Write BOTH valid in-scope file and forbidden out-of-scope file
          writeRelFile(req.cwd, "src/a.ts", "export const a = 42;\n");
          writeRelFile(req.cwd, "src/other.ts", "export const other = 999;\n");
          handle.complete();
        } else {
          // On attempt 2, src/a.ts must already be pre-restored in working tree
          // and src/other.ts must be back to its original content!
          attempt2HadPreRestoredInScope =
            readFileSync(path.join(req.cwd, "src", "a.ts"), "utf8") ===
            "export const a = 42;\n";
          attempt2HadOutOfScopeStripped =
            readFileSync(path.join(req.cwd, "src", "other.ts"), "utf8") ===
            "export const other = 1;\n";
          attempt2PromptMentionedRef =
            req.task.includes("pre-restored") &&
            req.task.includes("attempts/t1/1");
          // Worker simply leaves the valid pre-restored edit in place and exits!
          handle.complete();
        }
      },
    });

    const controller = await startPlan(
      {
        goal: "Scope test",
        contractsMarkdown: "# Contracts\n- Update src/a.ts only\n",
        tasks: [
          {
            id: "t1",
            title: "Edit A",
            description: "Create src/a.ts",
            dependsOn: [],
            ownedPaths: ["src/a.ts"],
            acceptanceCriteria: ["src/a.ts exists"],
          },
        ],
      },
      {
        repoRoot,
        runner,
        worktreeManager: wm,
        config: { requireFreshVerifier: false },
      },
    );

    const settled = await controller.waitUntilSettled();

    assert.equal(settled.status, "completed");
    assert.equal(workerAttemptSeen, 2);
    assert.equal(attempt2HadPreRestoredInScope, true);
    assert.equal(attempt2HadOutOfScopeStripped, true);
    assert.equal(attempt2PromptMentionedRef, true);

    const t1 = controller.store.getTask("t1")!;
    assert.equal(t1.attempts.length, 2);
    assert.equal(t1.attempts[0].outcome, "scope_violation");
    assert.equal(t1.attempts[1].outcome, "integrated");
    // Temp attempt ref pruned after integration
    assert.equal(await wm.resolveRef(attemptRef(controller.runId, "t1", 1)), null);
  });

  it("3. handles verify_cmd_failed & verifier_rejected bounces atop candidateCommitSha, plus intermediate skipPerMergeVerify", async () => {
    const { repoRoot, cacheRoot } = initTempGitRepo();
    const wm = await WorktreeManager.create(repoRoot, { cacheRoot });

    let t1Runs = 0;
    let verifierRuns = 0;
    let attempt3SawPriorVerdict = false;
    let attempt2SawCandidateContent = false;

    const runner = new FakeRunnerAdapter({
      onSpawn: (req, handle) => {
        if (req.agent === "troop-verifier") {
          verifierRuns++;
          if (req.nodeId.startsWith("t1:verify:") && verifierRuns === 1) {
            handle.complete({
              structuredOutput: {
                pass: false,
                blockers: [
                  {
                    category: "acceptance_criteria_unmet",
                    path: "src/a.ts",
                    description: "Missing FIXED marker",
                    requiredFix: "Add FIXED to src/a.ts",
                  },
                ],
                nonBlockingNotes: [],
              } satisfies VerifierVerdict,
            });
          } else {
            handle.complete({ structuredOutput: passVerdict() });
          }
          return;
        }

        const binding = readWorkerBinding(req.cwd);
        if (binding.taskId === "t1") {
          t1Runs++;
          if (t1Runs === 1) {
            writeRelFile(req.cwd, "src/a.ts", "export const a = 'DRAFT';\n");
          } else if (t1Runs === 2) {
            attempt2SawCandidateContent = readFileSync(
              path.join(req.cwd, "src", "a.ts"),
              "utf8",
            ).includes("DRAFT");
            writeRelFile(req.cwd, "src/a.ts", "export const a = 'READY';\n");
          } else {
            attempt3SawPriorVerdict = req.task.includes("Missing FIXED marker");
            writeRelFile(req.cwd, "src/a.ts", "export const a = 'READY_FIXED';\n");
          }
          handle.complete();
        } else if (binding.taskId === "t2") {
          // Intermediate task with skipPerMergeVerify: true — perMergeVerifyCommands would fail
          // when src/b.ts exists without src/c.ts, proving per-merge verify was skipped for t2.
          writeRelFile(req.cwd, "src/b.ts", "export const b = 1;\n");
          handle.complete();
        } else {
          writeRelFile(req.cwd, "src/c.ts", "export const c = 2;\n");
          handle.complete();
        }
      },
    });

    const controller = await startPlan(
      {
        goal: "Verify bounces test",
        contractsMarkdown: "# Contracts\n- src/a.ts must contain READY\n",
        tasks: [
          {
            id: "t1",
            title: "Checked task",
            description: "Must pass per-merge verify and verifier",
            dependsOn: [],
            ownedPaths: ["src/a.ts"],
            acceptanceCriteria: ["Contains READY and FIXED"],
          },
          {
            id: "t2",
            title: "Intermediate mechanical task",
            description: "Skips per-merge verify before downstream t3",
            dependsOn: ["t1"],
            ownedPaths: ["src/b.ts"],
            acceptanceCriteria: ["src/b.ts exists"],
            skipPerMergeVerify: true,
          },
          {
            id: "t3",
            title: "Final dependent task",
            description: "Creates src/c.ts after t2",
            dependsOn: ["t2"],
            ownedPaths: ["src/c.ts"],
            acceptanceCriteria: ["src/c.ts exists"],
          },
        ],
      },
      {
        repoRoot,
        runner,
        worktreeManager: wm,
        config: {
          // Requires src/a.ts to contain READY, and fails if src/b.ts exists without src/c.ts (proving t2 skipped Step 3)
          perMergeVerifyCommands: [
            `node -e "const fs=require('node:fs'); const s=fs.readFileSync('src/a.ts','utf8'); if(!s.includes('READY')) process.exit(1); if(fs.existsSync('src/b.ts') && !fs.existsSync('src/c.ts')) process.exit(2);"`,
          ],
          finalVerifyCommands: [
            `node -e "const fs=require('node:fs'); if(!fs.existsSync('src/c.ts')) process.exit(1)"`,
          ],
        },
      },
    );

    const settled = await controller.waitUntilSettled();

    assert.equal(settled.status, "completed");
    assert.equal(t1Runs, 3);
    assert.equal(verifierRuns, 4); // 2 for t1 (reject + pass), 1 for t2, 1 for t3
    assert.equal(attempt2SawCandidateContent, true);
    assert.equal(attempt3SawPriorVerdict, true);

    const t1 = controller.store.getTask("t1")!;
    assert.deepEqual(
      t1.attempts.map((a) => a.outcome),
      ["verify_cmd_failed", "verifier_rejected", "integrated"],
    );
    assert.equal(controller.store.getTask("t2")!.status, "integrated");
    assert.equal(controller.store.getTask("t3")!.status, "integrated");
  });

  it("4. handles malformed verifier -> verifier_error pause, AND upstream_bug -> verifier_escalation -> mutateDag(addTasks beforeTaskIds) remediation without backpressure deadlock", async () => {
    const { repoRoot, cacheRoot } = initTempGitRepo();
    const wm = await WorktreeManager.create(repoRoot, { cacheRoot });

    let verifierStep = 0;

    const runner = new FakeRunnerAdapter({
      onSpawn: (req, handle) => {
        if (req.agent === "troop-verifier") {
          verifierStep++;
          // Calls 1 & 2 (initial + 1 retry): out-of-scope blocker -> triggers verifier_error!
          if (verifierStep <= 2) {
            handle.complete({
              structuredOutput: {
                pass: false,
                blockers: [
                  {
                    category: "correctness_bug",
                    path: "src/upstream.ts", // OUTSIDE t1.ownedPaths!
                    description: "Out of scope citation",
                    requiredFix: "Fix upstream",
                  },
                ],
                nonBlockingNotes: [],
              },
            });
            return;
          }
          // Call 3 (after resume): valid upstream_bug escalation -> triggers verifier_escalation!
          if (verifierStep === 3) {
            handle.complete({
              structuredOutput: {
                pass: false,
                blockers: [],
                escalation: {
                  kind: "upstream_bug",
                  summary: "src/other.ts has a bug blocking t1",
                  affectedPaths: ["src/other.ts"],
                },
                nonBlockingNotes: [],
              } satisfies VerifierVerdict,
            });
            return;
          }
          // Calls 4+ (t_fix and t1 re-verify): pass!
          handle.complete({ structuredOutput: passVerdict() });
          return;
        }

        const binding = readWorkerBinding(req.cwd);
        if (binding.taskId === "t1") {
          writeRelFile(req.cwd, "src/feature.ts", "export const feature = true;\n");
        } else if (binding.taskId === "t_fix") {
          writeRelFile(req.cwd, "src/other.ts", "export const other = 2;\n");
        }
        handle.complete();
      },
    });

    const controller = await startPlan(
      {
        goal: "Verifier escalation test",
        contractsMarkdown: "# Contracts\n- t1 implements feature\n",
        tasks: [
          {
            id: "t1",
            title: "Feature",
            description: "Implement src/feature.ts",
            dependsOn: [],
            ownedPaths: ["src/feature.ts"],
            acceptanceCriteria: ["Works with upstream"],
          },
        ],
      },
      {
        repoRoot,
        runner,
        worktreeManager: wm,
        config: {
          verifierPolicy: "always",
          finalAdversarialReview: false,
          maxConcurrency: 1,
          maxQueuedForMerge: 1,
          maxVerifierRetries: 1,
          maxAutoRemediations: 0,
        },
      },
    );

    // Phase A: Malformed verifier exhausts maxVerifierRetries -> verifier_error pause, 0 task retries burned
    const pause1 = await controller.waitUntilSettled();
    assert.equal(pause1.status, "paused");
    assert.equal(pause1.pauseReason, "verifier_error");
    const t1AfterError = controller.store.getTask("t1")!;
    assert.equal(t1AfterError.status, "queued_for_merge");
    assert.equal(countFailedAttempts(t1AfterError), 0);

    // Phase B: Resume -> verifier escalates upstream_bug -> verifier_escalation pause, still 0 task retries burned
    await controller.resume();
    const pause2 = await controller.waitUntilSettled();
    assert.equal(pause2.status, "paused");
    assert.equal(pause2.pauseReason, "verifier_escalation");
    assert.match(controller.getLastDiagnostic() ?? "", /src\/other\.ts/);
    assert.equal(controller.store.getTask("t1")!.status, "queued_for_merge");
    assert.equal(countFailedAttempts(controller.store.getTask("t1")!), 0);

    // Phase C: Splice remediation task t_fix BEFORE held t1 (even with maxQueuedForMerge = 1!)
    const mutRes = await controller.mutateDag({
      addTasks: [
        {
          id: "t_fix",
          title: "Fix upstream bug",
          description: "Fix src/other.ts",
          ownedPaths: ["src/other.ts"],
          beforeTaskIds: ["t1"],
          acceptanceCriteria: ["src/other.ts updated"],
        },
      ],
    });
    assert.equal(mutRes.ok, true);
    assert.equal(mutRes.addedTasks?.[0]?.status, "ready");
    assert.ok(controller.store.getTask("t1")!.dependsOn.includes("t_fix"));

    await controller.resume();
    const done = await controller.waitUntilSettled();
    assert.equal(done.status, "completed");
    assert.equal(controller.store.getTask("t_fix")!.status, "integrated");
    assert.equal(controller.store.getTask("t1")!.status, "integrated");
  });

  it("5. handles partial-DAG failure (continue_independent + blocked + mutateDag retryTasks) and budget/spawn ceilings + resume raise", async () => {
    const { repoRoot, cacheRoot } = initTempGitRepo();
    const wm = await WorktreeManager.create(repoRoot, { cacheRoot });

    let t1FailFirst = true;

    const runner = new FakeRunnerAdapter({
      onSpawn: (req, handle) => {
        const binding = readWorkerBinding(req.cwd);
        if (binding.taskId === "t1" && t1FailFirst) {
          t1FailFirst = false;
          handle.fail("simulated failure", {
            inputTokens: 10,
            outputTokens: 10,
            costUsd: 0.05,
          });
          return;
        }
        writeRelFile(req.cwd, `src/${binding.taskId}.ts`, `export const x = '${binding.taskId}';\n`);
        handle.complete({
          usage: { inputTokens: 10, outputTokens: 10, costUsd: 0.05 },
        });
      },
    });

    const controller = await startPlan(
      {
        goal: "Partial failure & ceiling test",
        contractsMarkdown: "# Contracts\n- Independent branches\n",
        tasks: [
          {
            id: "t1",
            title: "Failing branch root",
            description: "Fails initially",
            dependsOn: [],
            ownedPaths: ["src/t1.ts"],
            acceptanceCriteria: ["t1 created"],
          },
          {
            id: "t2",
            title: "Dependent of t1",
            description: "Blocked while t1 is failed",
            dependsOn: ["t1"],
            ownedPaths: ["src/t2.ts"],
            acceptanceCriteria: ["t2 created"],
          },
          {
            id: "t3",
            title: "Independent branch",
            description: "Integrates despite t1 failing",
            dependsOn: [],
            ownedPaths: ["src/t3.ts"],
            acceptanceCriteria: ["t3 created"],
          },
        ],
      },
      {
        repoRoot,
        runner,
        worktreeManager: wm,
        config: {
          requireFreshVerifier: false,
          maxRetriesPerTask: 0,
          maxAutoRemediations: 0,
          onTaskFailure: "continue_independent",
          maxBudgetUsd: 0.10, // t1 (0.05) + t3 (0.05) = 0.10 -> hits ceiling on retry!
          maxTotalSpawns: 2,  // t1 (1) + t3 (2) -> also at spawn ceiling!
        },
      },
    );

    const paused1 = await controller.waitUntilSettled();
    assert.equal(paused1.status, "paused");
    assert.equal(paused1.pauseReason, "task_failed");
    assert.equal(controller.store.getTask("t1")!.status, "failed");
    assert.equal(controller.store.getTask("t2")!.status, "blocked");
    assert.equal(controller.store.getTask("t3")!.status, "integrated");

    // Manual retry via mutateDag resets retry budget & unblocks t2 (blocked -> pending)
    const retryRes = await controller.mutateDag({ retryTasks: [{ taskId: "t1" }] });
    assert.equal(retryRes.ok, true);
    assert.equal(controller.store.getTask("t1")!.status, "ready");
    assert.equal(controller.store.getTask("t2")!.status, "pending");

    // Resume hits spawn_ceiling immediately (spawnsUsed === 2 === maxTotalSpawns)
    await controller.resume();
    const pausedCeiling = await controller.waitUntilSettled();
    assert.equal(pausedCeiling.status, "paused");
    assert.equal(pausedCeiling.pauseReason, "spawn_ceiling");

    // Plain resume without raising ceiling must throw actionable error
    await assert.rejects(() => controller.resume(), /Spawn ceiling still reached/);

    // Raising only maxTotalSpawns still hits budget_exceeded ($0.10 >= $0.10)
    await controller.resume({ maxTotalSpawns: 10 });
    const pausedBudget = await controller.waitUntilSettled();
    assert.equal(pausedBudget.status, "paused");
    assert.equal(pausedBudget.pauseReason, "budget_exceeded");
    await assert.rejects(() => controller.resume(), /Budget ceiling still reached/);

    // Raising maxBudgetUsd allows t1 & t2 to finish cleanly
    await controller.resume({ maxBudgetUsd: 1.0 });
    const done = await controller.waitUntilSettled();
    assert.equal(done.status, "completed");
    assert.equal(controller.store.getTask("t1")!.status, "integrated");
    assert.equal(controller.store.getTask("t2")!.status, "integrated");
  });

  it("6. reconciles crashes & /reload: interrupted worker, pre-CAS verifying rollback, and post-CAS split-brain completion", async () => {
    const { repoRoot, cacheRoot } = initTempGitRepo();
    const wm = await WorktreeManager.create(repoRoot, { cacheRoot });

    // First runner: never completes workers so we can simulate mid-flight crash cleanly
    const runner1 = new FakeRunnerAdapter({
      onSpawn: () => {
        // Leave workers hanging as "running"
      },
    });

    const c1 = await startPlan(
      {
        goal: "Recovery test",
        contractsMarkdown: "# Contracts\n- Crash recovery tests\n",
        tasks: [
          {
            id: "t1",
            title: "Interrupted worker",
            description: "Will be interrupted on reload",
            dependsOn: [],
            ownedPaths: ["src/t1.ts"],
            acceptanceCriteria: ["ok"],
          },
          {
            id: "t2",
            title: "Pre-CAS verifying crash",
            description: "Crashes before CAS",
            dependsOn: [],
            ownedPaths: ["src/t2.ts"],
            acceptanceCriteria: ["ok"],
          },
          {
            id: "t3",
            title: "Post-CAS split-brain crash",
            description: "CAS succeeded before SQLite commit",
            dependsOn: [],
            ownedPaths: ["src/t3.ts"],
            acceptanceCriteria: ["ok"],
          },
          {
            id: "t4",
            title: "Dependent of t3",
            description: "Should unlock after split-brain recovery",
            dependsOn: ["t3"],
            ownedPaths: ["src/t4.ts"],
            acceptanceCriteria: ["ok"],
          },
        ],
      },
      {
        repoRoot,
        runner: runner1,
        worktreeManager: wm,
        config: { maxConcurrency: 1, requireFreshVerifier: false },
      },
    );
    const runId = c1.runId;
    const baseSha = c1.getSnapshot().run.baseCommit;

    // 1. t1 is currently running with dirty uncommitted edit + provisional blackboard entry
    const t1Wt = wm.workerWorktreePath(runId, "t1");
    writeRelFile(t1Wt, "src/t1.ts", "export const partial = true;\n");
    c1.store.postBlackboardEntry({
      taskId: "t1",
      attempt: 1,
      kind: "discovery",
      summary: "Provisional note from interrupted t1",
    });

    // 2. Simulate t2 stuck in `verifying` pre-CAS (candidateCommitSha NOT in integration)
    c1.store.updateTask("t2", {
      status: "verifying",
      leaseHeld: true,
      attemptBaseSha: baseSha,
      candidateCommitSha: null,
    });
    const verifyWt = wm.verifyWorktreePath(runId);
    writeRelFile(verifyWt, "stale-build.tmp", "junk");

    // 3. Simulate t3 stuck in `verifying` post-CAS (CAS already advanced integrationRef!)
    const t3Wt = await wm.ensureWorkerWorktree(runId, "t3", baseSha);
    writeRelFile(t3Wt, "src/t3.ts", "export const t3 = true;\n");
    git(t3Wt, ["add", "src/t3.ts"]);
    git(t3Wt, ["commit", "-m", "t3 work"]);
    const t3Head = git(t3Wt, ["rev-parse", "HEAD"]);
    const cand = await wm.createCandidateCommit({
      runId,
      taskId: "t3",
      workerHeadSha: t3Head,
      expectedIntegrationSha: baseSha,
      ownedPaths: ["src/t3.ts"],
      protectedPaths: c1.getSnapshot().run.config.protectedPaths,
      config: c1.getSnapshot().run.config,
      baseCommit: baseSha,
    });
    assert.equal(cand.status, "ok");
    const cas = await wm.advanceIntegrationRefCas(runId, cand.candidateCommitSha, baseSha);
    assert.equal(cas.ok, true);

    c1.store.postBlackboardEntry({
      taskId: "t3",
      attempt: 1,
      kind: "decision",
      summary: "t3 provisional note that must commit on split-brain recovery",
    });
    c1.store.updateTask("t3", {
      status: "verifying",
      leaseHeld: true,
      attemptBaseSha: baseSha,
      activeContractVersion: 1,
      candidateCommitSha: cand.candidateCommitSha,
    });

    // Simulate sudden controller shutdown (reload)
    await c1.shutdown();

    // Open with fresh runner (unknown previous runs -> t1 is dead/interrupted)
    const runner2 = new FakeRunnerAdapter();
    const c2 = await TroopController.openRun(runId, {
      repoRoot,
      runner: runner2,
      worktreeManager: wm,
      autoResumeOnRecover: false,
    });
    controllersToClose.push(c2);

    const snap = c2.getSnapshot();
    assert.equal(snap.run.status, "paused");
    assert.equal(snap.run.pauseReason, "recovered");
    assert.equal(snap.run.expectedIntegrationSha, cand.candidateCommitSha);

    // t1 recovered as interrupted (0 failed attempts, 1 interrupted, rolled back cleanly, provisional discarded)
    const t1 = c2.store.getTask("t1")!;
    assert.equal(t1.status, "ready");
    assert.equal(t1.leaseHeld, true);
    assert.equal(countFailedAttempts(t1), 0);
    assert.equal(countInterruptedAttempts(t1), 1);
    assert.equal(existsSync(path.join(t1Wt, "src", "t1.ts")), false);

    // t2 rolled back from verifying to queued_for_merge with 0 failed attempts & clean verifyWt
    const t2 = c2.store.getTask("t2")!;
    assert.equal(t2.status, "queued_for_merge");
    assert.equal(t2.candidateCommitSha, undefined);
    assert.equal(countFailedAttempts(t2), 0);
    assert.equal(existsSync(path.join(verifyWt, "stale-build.tmp")), false);

    // t3 completed split-brain Step 5 integration, committed its blackboard note, unlocked t4, pruned worktree!
    const t3 = c2.store.getTask("t3")!;
    assert.equal(t3.status, "integrated");
    assert.equal(t3.leaseHeld, false);
    assert.equal(existsSync(t3Wt), false);
    assert.equal(c2.store.getTask("t4")!.status, "ready");

    const bb = c2.store.readBlackboard({ includeProvisional: true });
    assert.equal(bb.some((e) => e.taskId === "t1"), false); // discarded
    assert.equal(
      bb.some((e) => e.taskId === "t3" && e.status === "committed"),
      true,
    );
  });

  it("8. regressions (#21): diff on Step-3 failed task, pause(--stop-active) stops verifier without retry, and merge-lane error recovery", async () => {
    // Part A: diff(taskId) shows non-empty diff on Step-3 verify_cmd_failed task
    {
      const { repoRoot, cacheRoot } = initTempGitRepo();
      const wm = await WorktreeManager.create(repoRoot, { cacheRoot });
      const runner = new FakeRunnerAdapter({
        onSpawn: (req, handle) => {
          writeRelFile(req.cwd, "src/a.ts", "export const broken = true;\n");
          handle.complete();
        },
      });

      const controller = await startPlan(
        {
          goal: "Diff regression",
          contractsMarkdown: "# Contracts\n- t1\n",
          tasks: [
            {
              id: "t1",
              title: "Fails Step 3",
              description: "Write broken file",
              dependsOn: [],
              ownedPaths: ["src/a.ts"],
              acceptanceCriteria: ["ok"],
            },
          ],
        },
        {
          repoRoot,
          runner,
          worktreeManager: wm,
          config: {
            maxRetriesPerTask: 0,
            requireFreshVerifier: false,
            perMergeVerifyCommands: ['node -e "process.exit(1)"'],
          },
        },
      );
      const paused = await controller.waitUntilSettled();
      assert.equal(paused.status, "paused");
      assert.equal(paused.pauseReason, "task_failed");

      const taskDiff = await controller.diff("t1");
      assert.match(taskDiff.patch, /export const broken = true;/);
    }

    // Part B: pause({ stopActive: true }) stops active verifier immediately without retrying
    {
      const { repoRoot, cacheRoot } = initTempGitRepo();
      const wm = await WorktreeManager.create(repoRoot, { cacheRoot });

      let verifierSpawns = 0;
      let resolveVerifierStarted!: () => void;
      const verifierStarted = new Promise<void>((r) => {
        resolveVerifierStarted = r;
      });

      const runner = new FakeRunnerAdapter({
        onSpawn: (req, handle) => {
          if (req.agent === "troop-verifier") {
            verifierSpawns++;
            resolveVerifierStarted();
            // Leave verifier running until pause({ stopActive: true }) stops it!
            return;
          }
          writeRelFile(req.cwd, "src/a.ts", "export const a = 1;\n");
          handle.complete();
        },
      });

      const controller = await startPlan(
        {
          goal: "Pause verifier test",
          contractsMarkdown: "# Contracts\n- t1\n",
          tasks: [
            {
              id: "t1",
              title: "Paused during verifier",
              description: "Write file",
              dependsOn: [],
              ownedPaths: ["src/a.ts"],
              acceptanceCriteria: ["ok"],
            },
          ],
        },
        {
          repoRoot,
          runner,
          worktreeManager: wm,
          config: {
            verifierPolicy: "always",
            finalAdversarialReview: false,
            maxVerifierRetries: 2,
          },
        },
      );
      await verifierStarted;

      await controller.pause({ stopActive: true });
      const settled = await controller.waitUntilSettled();
      assert.equal(settled.status, "paused");
      assert.equal(settled.pauseReason, "user");
      assert.equal(verifierSpawns, 1, "verifier must not retry after stopActive pause");
      assert.equal(controller.store.getTask("t1")!.status, "queued_for_merge");
    }

    // Part C: unexpected merge-lane error is caught cleanly without hanging waitUntilSettled()
    {
      const { repoRoot, cacheRoot } = initTempGitRepo();
      const wm = await WorktreeManager.create(repoRoot, { cacheRoot });
      // Fail worktreeSetupCommand ONLY inside verify worktree to simulate unexpected Step 3 exception
      const runner = new FakeRunnerAdapter({
        onSpawn: (req, handle) => {
          writeRelFile(req.cwd, "src/a.ts", "export const a = 1;\n");
          handle.complete();
        },
      });

      const controller = await startPlan(
        {
          goal: "Merge lane error test",
          contractsMarkdown: "# Contracts\n- t1\n",
          tasks: [
            {
              id: "t1",
              title: "Triggers verify-wt setup failure",
              description: "Write file",
              dependsOn: [],
              ownedPaths: ["src/a.ts"],
              acceptanceCriteria: ["ok"],
            },
          ],
        },
        {
          repoRoot,
          runner,
          worktreeManager: wm,
          config: {
            requireFreshVerifier: false,
            perMergeVerifyCommands: ['node -e "process.exit(0)"'],
            worktreeSetupCommand:
              "node -e \"if (process.cwd().endsWith('/verify')) process.exit(1)\"",
          },
        },
      );

      const paused = await controller.waitUntilSettled();
      assert.equal(paused.status, "paused");
      assert.equal(paused.pauseReason, "verifier_error");
      assert.equal(controller.store.getTask("t1")!.status, "queued_for_merge");
      assert.match(controller.getLastDiagnostic() ?? "", /worktreeSetupCommand failed/);
    }
  });

  it("9. persists retryContext and lastEscalatedTaskId across /reload restarts", async () => {
    // Part A: verify_cmd_failed retry context survives controller shutdown + openRun + resume
    {
      const { repoRoot, cacheRoot } = initTempGitRepo();
      const wm = await WorktreeManager.create(repoRoot, { cacheRoot });

      let attemptCount = 0;
      const runner1 = new FakeRunnerAdapter({
        onSpawn: (req, handle) => {
          attemptCount++;
          writeRelFile(req.cwd, "src/a.ts", "export const val = 1;\n");
          handle.complete();
        },
      });

      const controller = await startPlan(
        {
          goal: "Persist retry context",
          contractsMarkdown: "# Contracts\n- Export val = 42 in src/a.ts\n",
          tasks: [
            {
              id: "t1",
              title: "Task 1",
              description: "Write src/a.ts",
              dependsOn: [],
              ownedPaths: ["src/a.ts"],
              acceptanceCriteria: ["val is 42"],
            },
          ],
        },
        {
          repoRoot,
          runner: runner1,
          worktreeManager: wm,
          config: {
            maxRetriesPerTask: 0, // Exhaust retries after 1st fail so run parks paused
            requireFreshVerifier: false,
            perMergeVerifyCommands: [
              `node -e "const fs = require('node:fs'); if (!fs.readFileSync('src/a.ts','utf8').includes('42')) { console.error('UNIQUE_RELOAD_VERIFY_ERR'); process.exit(7); }"`,
            ],
          },
        },
      );

      const paused = await controller.waitUntilSettled();
      assert.equal(paused.status, "paused");
      assert.equal(paused.pauseReason, "task_failed");
      assert.equal(attemptCount, 1);

      const runId = controller.runId;
      await controller.shutdown();

      // Reopen in a fresh controller instance (simulating /reload)
      let retryPrompt = "";
      const runner2 = new FakeRunnerAdapter({
        onSpawn: (req, handle) => {
          retryPrompt = req.task;
          writeRelFile(req.cwd, "src/a.ts", "export const val = 42;\n");
          handle.complete();
        },
      });

      const reloaded = await TroopController.openRun(runId, {
        repoRoot,
        runner: runner2,
        worktreeManager: wm,
      });
      controllersToClose.push(reloaded);

      const retryRes = await reloaded.mutateDag({ retryTasks: [{ taskId: "t1" }] });
      assert.equal(retryRes.ok, true);
      await reloaded.resume();
      const done = await reloaded.waitUntilSettled();
      assert.equal(
        done.status,
        "completed",
        `Part A expected completed, got status=${done.status} pauseReason=${done.pauseReason ?? "none"} diagnostic=${JSON.stringify(reloaded.getLastDiagnostic())} tasks=${JSON.stringify(reloaded.store.listTasks().map((t) => ({ id: t.id, status: t.status, attempts: t.attempts.map((a) => ({ attempt: a.attempt, outcome: a.outcome, summary: a.summary })) })))}`,
      );
      assert.match(retryPrompt, /exit code 7/);
      assert.match(retryPrompt, /UNIQUE_RELOAD_VERIFY_ERR/);
    }

    // Part B: lastEscalatedTaskId survives /reload and clears once remediation splices and t2 integrates
    {
      const { repoRoot, cacheRoot } = initTempGitRepo();
      const wm = await WorktreeManager.create(repoRoot, { cacheRoot });

      const runner1 = new FakeRunnerAdapter({
        onSpawn: (req, handle) => {
          if (req.agent === "troop-worker") {
            if (req.nodeId.startsWith("t1:")) {
              writeRelFile(req.cwd, "src/a.ts", "export const a = 1;\n");
            } else {
              writeRelFile(req.cwd, "src/b.ts", "export const b = 2;\n");
            }
            handle.complete();
            return;
          }
          if (req.nodeId.startsWith("t1:")) {
            handle.complete({ structuredOutput: passVerdict("t1 ok") });
            return;
          }
          handle.complete({
            structuredOutput: {
              pass: false,
              blockers: [],
              escalation: {
                kind: "upstream_bug",
                summary: "Upstream bug blocks t2",
                affectedPaths: ["src/other.ts"],
              },
              nonBlockingNotes: [],
            } satisfies VerifierVerdict,
          });
        },
      });

      const controller = await startPlan(
        {
          goal: "Persist escalation target",
          contractsMarkdown: "# Contracts\n- t1 & t2\n",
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
              dependsOn: [],
              ownedPaths: ["src/b.ts"],
              acceptanceCriteria: ["ok"],
            },
          ],
        },
        {
          repoRoot,
          runner: runner1,
          worktreeManager: wm,
          config: {
            verifierPolicy: "always",
            finalAdversarialReview: false,
            maxAutoRemediations: 0,
          },
        },
      );

      const paused = await controller.waitUntilSettled();
      assert.equal(paused.status, "paused");
      assert.equal(paused.pauseReason, "verifier_escalation");
      assert.equal(controller.store.getLastEscalatedTaskId(), "t2");

      const runId = controller.runId;
      await controller.shutdown();

      const runner2 = new FakeRunnerAdapter({
        onSpawn: (req, handle) => {
          if (req.agent === "troop-worker") {
            writeRelFile(req.cwd, "src/other.ts", "export const other = 2;\n");
            handle.complete();
            return;
          }
          handle.complete({ structuredOutput: passVerdict("passes after fix") });
        },
      });

      const reloaded = await TroopController.openRun(runId, {
        repoRoot,
        runner: runner2,
        worktreeManager: wm,
      });
      controllersToClose.push(reloaded);
      assert.equal(reloaded.store.getLastEscalatedTaskId(), "t2");

      const spliceRes = await reloaded.mutateDag({
        addTasks: [
          {
            id: "t_fix_reloaded",
            title: "Fix upstream",
            description: "Fix src/other.ts",
            dependsOn: [],
            ownedPaths: ["src/other.ts"],
            beforeTaskIds: ["t2"],
            acceptanceCriteria: ["fixed"],
          },
        ],
      });
      assert.equal(spliceRes.ok, true);
      assert.ok(reloaded.store.getTask("t2")!.dependsOn.includes("t_fix_reloaded"));

      await reloaded.resume();
      const done = await reloaded.waitUntilSettled();
      assert.equal(
        done.status,
        "completed",
        `Part B expected completed, got status=${done.status} pauseReason=${done.pauseReason ?? "none"} diagnostic=${JSON.stringify(reloaded.getLastDiagnostic())} tasks=${JSON.stringify(reloaded.store.listTasks().map((t) => ({ id: t.id, status: t.status, dependsOn: t.dependsOn, attempts: t.attempts.map((a) => ({ attempt: a.attempt, outcome: a.outcome, summary: a.summary })) })))} recentEvents=${JSON.stringify(reloaded.store.readEvents().slice(-15))}`,
      );
      assert.equal(reloaded.store.getLastEscalatedTaskId(), undefined);
      assert.equal(reloaded.store.getTask("t1")!.status, "integrated");
      assert.equal(reloaded.store.getTask("t_fix_reloaded")!.status, "integrated");
      assert.equal(reloaded.store.getTask("t2")!.status, "integrated");
      assert.equal(
        reloaded.store.getTask("t2")!.attempts.length,
        1,
        "t2 should integrate cleanly on attempt 1 after remediation without spurious rebase_conflict retries",
      );
      assert.equal(
        runner2.getRequestsForAgent("troop-worker").length,
        1,
        "only t_fix_reloaded should spawn a worker after reload",
      );
    }
  });

  it("10. enforces stallTimeoutMs watchdog: resets on progress and alerts + audits on inactivity", async () => {
    const { repoRoot, cacheRoot } = initTempGitRepo();
    const wm = await WorktreeManager.create(repoRoot, { cacheRoot });

    const alerts: Array<{ message: string; level: string }> = [];
    let workerHandle: import("../src/runner/fake.ts").FakeRunHandle | undefined;
    let workerCwd = "";

    const runner = new FakeRunnerAdapter({
      onSpawn: (req, handle) => {
        workerHandle = handle;
        workerCwd = req.cwd;
      },
    });

    const controller = await startPlan(
      {
        goal: "Stall watchdog test",
        contractsMarkdown: "# Contracts\n- t1\n",
        tasks: [
          {
            id: "t1",
            title: "Slow worker",
            description: "Write src/a.ts",
            dependsOn: [],
            ownedPaths: ["src/a.ts"],
            acceptanceCriteria: ["ok"],
          },
        ],
      },
      {
        repoRoot,
        runner,
        worktreeManager: wm,
        config: { stallTimeoutMs: 250, requireFreshVerifier: false },
        onAlert: (message, level) => {
          alerts.push({ message, level });
        },
      },
    );

    // Keep worker alive with progress ticks every 60ms across >1 stallTimeoutMs (300ms > 250ms) -> must NOT alert yet.
    for (let i = 0; i < 5; i++) {
      await new Promise((r) => setTimeout(r, 60));
      workerHandle!.emitProgress({ output: `step ${i}` });
    }
    assert.equal(
      alerts.filter((a) => a.message.includes("Stall detected")).length,
      0,
    );

    // Now stop sending progress and wait past stallTimeoutMs (250ms) -> must alert once & record audit event.
    const stallWaitStart = Date.now();
    while (alerts.filter((a) => a.message.includes("Stall detected")).length === 0) {
      if (Date.now() - stallWaitStart > 3000) {
        throw new Error("Timed out waiting for stall alert");
      }
      await new Promise((r) => setTimeout(r, 20));
    }
    const stallAlerts = alerts.filter((a) => a.message.includes("Stall detected"));
    assert.equal(stallAlerts.length, 1);
    assert.equal(stallAlerts[0].level, "warning");
    assert.match(stallAlerts[0].message, /task "t1"/);
    assert.match(stallAlerts[0].message, /Inspect "t1" in the tree widget/);
    assert.match(stallAlerts[0].message, /\/troop stop/);
    assert.doesNotMatch(
      stallAlerts[0].message,
      /\/troop (status|pause|resume|abort)/,
    );

    const events = controller.store.readEvents();
    const stallEvents = events.filter((e) => e.type === "stall_detected");
    assert.equal(stallEvents.length, 1);
    assert.equal(stallEvents[0].taskId, "t1");
    assert.equal(stallEvents[0].role, "troop-worker");

    // Completing the worker clears the watchdog and finishes cleanly.
    writeRelFile(workerCwd, "src/a.ts", "export const a = 1;\n");
    workerHandle!.complete();

    const done = await controller.waitUntilSettled();
    assert.equal(done.status, "completed");
  });

  it("12. validates explicitly configured preserveVerifyCachePaths (throws on unignored, accepts Git-ignored)", async () => {
    const makeSimplePlan = (goal: string) => ({
      goal,
      contractsMarkdown: "# Contracts\n- Create src/a.ts\n",
      tasks: [
        {
          id: "t1",
          title: "Write A",
          description: "Write src/a.ts",
          dependsOn: [],
          ownedPaths: ["src/a.ts"],
          acceptanceCriteria: ["src/a.ts exists"],
        },
      ],
    });

    // Subcase A: explicitly configured unignored path rejects before creating a run
    {
      const { repoRoot, cacheRoot } = initTempGitRepo();
      const wm = await WorktreeManager.create(repoRoot, { cacheRoot });
      const runner = new FakeRunnerAdapter();

      await assert.rejects(
        () =>
          TroopController.createFromPlan(
            makeSimplePlan("Explicit unignored cache path"),
            {
              repoRoot,
              runner,
              worktreeManager: wm,
              config: {
                requireFreshVerifier: false,
                preserveVerifyCachePaths: ["android/.gradle"],
              },
            },
          ),
        /android\/\.gradle.*not ignored by Git.*\.gitignore/i,
      );
      assert.equal(
        await TroopController.openActive({ repoRoot, runner, worktreeManager: wm }),
        null,
      );
    }

    // Subcase B: explicitly configured Git-ignored path is accepted and persisted
    {
      const { repoRoot, cacheRoot } = initTempGitRepo();
      writeRelFile(repoRoot, ".gitignore", ".turbo/\n");
      git(repoRoot, ["add", ".gitignore"]);
      git(repoRoot, ["commit", "-m", "ignore .turbo"]);
      const wm = await WorktreeManager.create(repoRoot, { cacheRoot });
      const runner = new FakeRunnerAdapter({
        onSpawn: (req, handle) => {
          writeRelFile(req.cwd, "src/a.ts", "export const a = 1;\n");
          handle.complete();
        },
      });

      const controller = await startPlan(
        makeSimplePlan("Explicit ignored cache path"),
        {
          repoRoot,
          runner,
          worktreeManager: wm,
          config: {
            requireFreshVerifier: false,
            preserveVerifyCachePaths: [".turbo"],
          },
        },
      );
      assert.deepEqual(
        controller.store.getRun()?.config.preserveVerifyCachePaths,
        [".turbo"],
      );
      const done = await controller.waitUntilSettled();
      assert.equal(done.status, "completed");
    }
  });

  it("14. pause(--stop-active) aborts an in-flight Step 3 verify command without misclassifying verify_cmd_failed", async () => {
    const { repoRoot, cacheRoot } = initTempGitRepo();
    const wm = await WorktreeManager.create(repoRoot, { cacheRoot });

    const markerPath = path.join(repoRoot, ".verify-started-marker");
    const runner = new FakeRunnerAdapter({
      onSpawn: (req, handle) => {
        writeRelFile(req.cwd, "src/a.ts", "export const a = 1;\n");
        handle.complete();
      },
    });

    const controller = await startPlan(
      {
        goal: "Abort in-flight Step 3 verify command",
        contractsMarkdown: "# Contracts\n- Create src/a.ts\n",
        tasks: [
          {
            id: "t1",
            title: "Write A",
            description: "Write src/a.ts",
            dependsOn: [],
            ownedPaths: ["src/a.ts"],
            acceptanceCriteria: ["src/a.ts exists"],
          },
        ],
      },
      {
        repoRoot,
        runner,
        worktreeManager: wm,
        config: {
          requireFreshVerifier: false,
          perMergeVerifyCommands: [`touch '${markerPath}' && exec sleep 30`],
        },
      },
    );

    // Wait until Step 3 verify command is actually running
    const deadline = Date.now() + 10_000;
    while (!existsSync(markerPath) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(
      existsSync(markerPath),
      true,
      "Expected Step 3 verify command to start",
    );

    await controller.pause({ stopActive: true, reason: "user" });

    // Wait for merge lane to finish rolling back the aborted Step 3 command
    const settled = await controller.waitUntilSettled();
    assert.equal(settled.status, "paused");
    assert.equal(settled.pauseReason, "user");
    const task = controller.store.getTask("t1")!;
    assert.equal(task.status, "queued_for_merge");
    assert.equal(
      task.attempts.some((a) => a.outcome === "verify_cmd_failed"),
      false,
      "Aborted Step 3 verify command must not be misclassified as verify_cmd_failed",
    );
    assert.equal(countFailedAttempts(task), 0);
  });

  it("15. pause(--stop-active) during verifying_final transitions cleanly to paused and can resume to completion", async () => {
    const { repoRoot, cacheRoot } = initTempGitRepo();
    const wm = await WorktreeManager.create(repoRoot, { cacheRoot });

    const markerPath = path.join(repoRoot, ".final-verify-started");
    const allowPath = path.join(repoRoot, ".final-verify-allow");

    const runner = new FakeRunnerAdapter({
      onSpawn: (req, handle) => {
        writeRelFile(req.cwd, "src/a.ts", "export const a = 1;\n");
        handle.complete();
      },
    });

    const controller = await startPlan(
      {
        goal: "Abort in-flight verifying_final",
        contractsMarkdown: "# Contracts\n- Create src/a.ts\n",
        tasks: [
          {
            id: "t1",
            title: "Write A",
            description: "Write src/a.ts",
            dependsOn: [],
            ownedPaths: ["src/a.ts"],
            acceptanceCriteria: ["src/a.ts exists"],
          },
        ],
      },
      {
        repoRoot,
        runner,
        worktreeManager: wm,
        config: {
          requireFreshVerifier: false,
          finalVerifyCommands: [
            `if [ -f '${allowPath}' ]; then exit 0; fi; touch '${markerPath}' && exec sleep 30`,
          ],
        },
      },
    );

    const deadline = Date.now() + 10_000;
    while (!existsSync(markerPath) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(existsSync(markerPath), true, "Expected verifying_final command to start");
    assert.equal(controller.getSnapshot().run.status, "verifying_final");

    await controller.pause({ stopActive: true, reason: "user" });
    const paused = await controller.waitUntilSettled();
    assert.equal(paused.status, "paused");
    assert.equal(paused.pauseReason, "user");
    assert.equal(controller.getLastDiagnostic(), undefined);

    // Resuming should re-run verifying_final and complete cleanly.
    writeFileSync(allowPath, "ok\n", "utf8");
    await controller.resume();
    const completed = await controller.waitUntilSettled();
    assert.equal(completed.status, "completed");
  });

  it("16. pause(--stop-active) aborting worktreeSetupCommand during verifying_final does not misclassify final_verify_failed", async () => {
    const { repoRoot, cacheRoot } = initTempGitRepo();
    const wm = await WorktreeManager.create(repoRoot, { cacheRoot });

    const setupMarkerPath = path.join(repoRoot, ".setup-cmd-started");

    const runner = new FakeRunnerAdapter({
      onSpawn: (req, handle) => {
        writeRelFile(req.cwd, "src/a.ts", "export const a = 1;\n");
        handle.complete();
      },
    });

    const controller = await startPlan(
      {
        goal: "Abort worktreeSetupCommand during verifying_final",
        contractsMarkdown: "# Contracts\n- Create src/a.ts\n",
        tasks: [
          {
            id: "t1",
            title: "Write A",
            description: "Write src/a.ts",
            dependsOn: [],
            ownedPaths: ["src/a.ts"],
            acceptanceCriteria: ["src/a.ts exists"],
          },
        ],
      },
      {
        repoRoot,
        runner,
        worktreeManager: wm,
        config: {
          requireFreshVerifier: false,
          finalVerifyCommands: ["echo ok"],
          worktreeSetupCommand: `touch '${setupMarkerPath}' && exec sleep 30`,
        },
      },
    );

    const deadline = Date.now() + 10_000;
    while (!existsSync(setupMarkerPath) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(existsSync(setupMarkerPath), true, "Expected worktreeSetupCommand to start");

    await controller.pause({ stopActive: true, reason: "user" });
    const paused = await controller.waitUntilSettled();
    assert.equal(paused.status, "paused");
    assert.equal(paused.pauseReason, "user");
    assert.equal(controller.getLastDiagnostic(), undefined);
  });

  it("17. Step 5 CAS integration aborts cleanly instead of advancing integration ref when paused mid-verifier", async () => {
    const { repoRoot, cacheRoot, baseCommit } = initTempGitRepo();
    const wm = await WorktreeManager.create(repoRoot, { cacheRoot });

    let verifierRunId: string | undefined;
    let verifierHandle: { complete: (res?: { structuredOutput?: unknown }) => void } | undefined;
    let resolveVerifierSpawned!: () => void;
    const verifierSpawned = new Promise<void>((r) => {
      resolveVerifierSpawned = r;
    });

    const runner = new FakeRunnerAdapter({
      onSpawn: (req, handle) => {
        if (req.agent === "troop-worker") {
          writeRelFile(req.cwd, "src/a.ts", "export const a = 1;\n");
          handle.complete();
          return;
        }
        if (req.agent === "troop-verifier") {
          verifierRunId = handle.runId;
          verifierHandle = handle;
          resolveVerifierSpawned();
        }
      },
    });

    // Simulate the race where verifier completes with { pass: true } right as
    // pause({ stopActive: true }) aborts verifySignal and calls runner.stop().
    const origStop = runner.stop.bind(runner);
    runner.stop = async (runId: string) => {
      if (runId === verifierRunId && verifierHandle) {
        verifierHandle.complete({ structuredOutput: passVerdict("LGTM") });
        return;
      }
      await origStop(runId);
    };

    const controller = await startPlan(
      {
        goal: "Step 5 abort race guard",
        contractsMarkdown: "# Contracts\n- Create src/a.ts\n",
        tasks: [
          {
            id: "t1",
            title: "Write A",
            description: "Write src/a.ts",
            dependsOn: [],
            ownedPaths: ["src/a.ts"],
            acceptanceCriteria: ["src/a.ts exists"],
          },
        ],
      },
      { repoRoot, runner, worktreeManager: wm },
    );

    await verifierSpawned;

    await controller.pause({ stopActive: true, reason: "user" });
    const paused = await controller.waitUntilSettled();
    assert.equal(paused.status, "paused");
    assert.equal(paused.pauseReason, "user");
    assert.equal(paused.expectedIntegrationSha, baseCommit);
    assert.equal(
      await wm.resolveRef(integrationRef(paused.id)),
      baseCommit,
      "Integration ref must not advance after pause(--stop-active)",
    );
    assert.equal(controller.store.getTask("t1")!.status, "queued_for_merge");
  });

  it("18. reconcileRunOnOpen records probe-discovered activeRunId on interrupted attempt", async () => {
    const { repoRoot, cacheRoot } = initTempGitRepo();
    const wm = await WorktreeManager.create(repoRoot, { cacheRoot });

    let workerStarted!: () => void;
    const workerStartedPromise = new Promise<void>((r) => {
      workerStarted = r;
    });

    const runner1 = new FakeRunnerAdapter({
      onSpawn: () => {
        workerStarted();
      },
    });

    const controller = await startPlan(
      {
        goal: "Recovery probe activeRunId",
        contractsMarkdown: "# Contracts\n- Create src/a.ts\n",
        tasks: [
          {
            id: "t1",
            title: "Write A",
            description: "Write src/a.ts",
            dependsOn: [],
            ownedPaths: ["src/a.ts"],
            acceptanceCriteria: ["src/a.ts exists"],
          },
        ],
      },
      {
        repoRoot,
        runner: runner1,
        worktreeManager: wm,
        config: { requireFreshVerifier: false },
      },
    );
    const runId = controller.runId;
    await workerStartedPromise;

    // Simulate crash after persisting pendingSpawnRequestId but before activeRunId.
    const pendingReqId = "req-probe-failed-99";
    controller.store.updateTask("t1", {
      activeRunId: null,
      pendingSpawnRequestId: pendingReqId,
    });
    await controller.shutdown();

    const runner2 = new FakeRunnerAdapter();
    runner2.setRunState("discovered-run-99", {
      requestId: pendingReqId,
      state: "failed",
    });

    const reopened = await TroopController.openRun(runId, {
      repoRoot,
      runner: runner2,
      worktreeManager: wm,
    });
    controllersToClose.push(reopened);

    const task = reopened.store.getTask("t1")!;
    assert.equal(task.attempts.length, 1);
    assert.equal(task.attempts[0]!.outcome, "interrupted");
    assert.equal(task.attempts[0]!.runId, "discovered-run-99");
  });

  it("19. pre-flight blocks wave dispatch on polyglot dependency trap and succeeds once worktreeSetupCommand is supplied", async () => {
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
    writeRelFile(repoRoot, "sync-server/src/index.ts", "export const v = 1;\n");
    git(repoRoot, ["add", "."]);
    git(repoRoot, ["commit", "-m", "add sync-server"]);
    // Untracked existing sync-server/node_modules in repoRoot
    writeRelFile(
      repoRoot,
      "sync-server/node_modules/pkg/index.js",
      "module.exports = 1;\n",
    );

    const wm = await WorktreeManager.create(repoRoot, { cacheRoot });

    const runner = new FakeRunnerAdapter({
      onSpawn: (req, handle) => {
        writeRelFile(req.cwd, "sync-server/src/index.ts", "export const v = 2;\n");
        handle.complete();
      },
    });

    const trapPlan = {
      goal: "Polyglot pre-flight check",
      contractsMarkdown: "# Contracts\n- Update sync-server\n",
      tasks: [
        {
          id: "t1",
          title: "Update sync-server",
          description: "Edit sync-server package and source",
          dependsOn: [],
          ownedPaths: ["sync-server/**"],
          acceptanceCriteria: ["sync-server updated"],
        },
      ],
    };

    // 1. Without worktreeSetupCommand, createFromPlan rejects BEFORE creating an active run
    await assert.rejects(
      () =>
        TroopController.createFromPlan(trapPlan, {
          repoRoot,
          runner,
          worktreeManager: wm,
          config: { requireFreshVerifier: false },
        }),
      /Cannot dispatch wave:.*sync-server\/package.*isolated worktrees/i,
    );
    assert.equal(
      await TroopController.openActive({ repoRoot, runner, worktreeManager: wm }),
      null,
    );

    // 2. Also rejects when worktreeNodeModulesMode is 'setup_command' without worktreeSetupCommand
    const safePlan = {
      ...trapPlan,
      tasks: [
        {
          ...trapPlan.tasks[0]!,
          ownedPaths: ["sync-server/src/**"],
        },
      ],
    };
    await assert.rejects(
      () =>
        TroopController.createFromPlan(safePlan, {
          repoRoot,
          runner,
          worktreeManager: wm,
          config: {
            requireFreshVerifier: false,
            worktreeNodeModulesMode: "setup_command",
          },
        }),
      /Cannot dispatch wave:.*setup_command.*worktreeSetupCommand/i,
    );
    assert.equal(
      await TroopController.openActive({ repoRoot, runner, worktreeManager: wm }),
      null,
    );

    // 3. Providing worktreeSetupCommand succeeds & completes cleanly
    const controller = await startPlan(trapPlan, {
      repoRoot,
      runner,
      worktreeManager: wm,
      config: {
        requireFreshVerifier: false,
        worktreeSetupCommand:
          "mkdir -p sync-server/node_modules/pkg && echo ok > sync-server/node_modules/pkg/index.js",
      },
    });
    const done = await controller.waitUntilSettled();
    assert.equal(done.status, "completed");
  });

  it("20. pauses cleanly with setup_required instead of throwing repeated tick errors when provisioning blocks at runtime", async () => {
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
    writeRelFile(repoRoot, "sync-server/src/b.ts", "export const b = 1;\n");
    git(repoRoot, ["add", "."]);
    git(repoRoot, ["commit", "-m", "add sync-server"]);
    writeRelFile(
      repoRoot,
      "sync-server/node_modules/pkg/index.js",
      "module.exports = 1;\n",
    );

    const wm = await WorktreeManager.create(repoRoot, { cacheRoot });

    const alerts2: Array<{ message: string; level: "info" | "warning" | "error" }> =
      [];
    const spawned2: string[] = [];
    let holdT1!: () => void;
    let t1Started!: () => void;
    let t1HasStarted = false;
    const t1StartedP = new Promise<void>((r) => {
      t1Started = r;
    });
    const t1ReleaseP = new Promise<void>((r) => {
      holdT1 = r;
    });

    const runner2 = new FakeRunnerAdapter({
      onSpawn: (req, handle) => {
        const binding = readWorkerBinding(req.cwd);
        spawned2.push(binding.taskId);
        if (binding.taskId === "t1") {
          t1HasStarted = true;
          t1Started();
          void t1ReleaseP.then(() => {
            writeRelFile(req.cwd, "sync-server/src/a.ts", "export const a = 3;\n");
            handle.complete();
          });
          return;
        }
        if (binding.taskId === "t2") {
          writeRelFile(
            req.cwd,
            "sync-server/package-lock.json",
            JSON.stringify({ name: "sync-server", lockfileVersion: 3, updated: true }),
          );
          handle.complete();
          return;
        }
        if (binding.taskId === "t3") {
          writeRelFile(req.cwd, "sync-server/src/b.ts", "export const b = 2;\n");
          handle.complete();
          return;
        }
        handle.complete();
      },
    });

    const c2 = await startPlan(
      {
        goal: "Runtime blocked provisioning",
        contractsMarkdown: "# Contracts\n- Update sync-server/src/a.ts\n",
        tasks: [
          {
            id: "t1",
            title: "Safe source edit",
            description: "Edit sync-server/src/a.ts",
            dependsOn: [],
            ownedPaths: ["sync-server/src/a.ts"],
            acceptanceCriteria: ["sync-server/src/a.ts updated"],
          },
        ],
      },
      {
        repoRoot,
        runner: runner2,
        worktreeManager: wm,
        // Use symlink mode so t1 (no manifest trap) provisions on both macOS APFS and Linux ext4 (no CoW),
        // while t2 (owns sync-server/package-lock.json) still hits hasManifestTrap -> setup_required.
        config: {
          maxConcurrency: 2,
          worktreeNodeModulesMode: "symlink",
          requireFreshVerifier: false,
        },
        onAlert: (message, level) => {
          alerts2.push({ message, level });
        },
      },
    );

    await Promise.race([
      t1StartedP,
      c2.waitUntilSettled().then((run) => {
        if (!t1HasStarted) {
          throw new Error(
            `Expected t1 to start before run settled (status=${run.status}, pauseReason=${run.pauseReason ?? "none"})`,
          );
        }
      }),
    ]);
    await c2.pause({ reason: "user" });
    holdT1();
    const pausedUser = await c2.waitUntilSettled();
    assert.equal(pausedUser.status, "paused");
    assert.equal(c2.store.getTask("t1")?.status, "queued_for_merge");

    // Add t2 (owns sync-server/package-lock.json -> blocked at runtime) and t3 (disjoint safe task)
    const addRes = await c2.mutateDag({
      addTasks: [
        {
          id: "t2",
          title: "Lockfile task",
          description: "Updates sync-server/package-lock.json",
          ownedPaths: ["sync-server/package-lock.json"],
          acceptanceCriteria: ["lockfile updated"],
        },
        {
          id: "t3",
          title: "Sibling task",
          description: "Should not dispatch after t2 triggers setup_required",
          ownedPaths: ["sync-server/src/b.ts"],
          acceptanceCriteria: ["b updated"],
        },
      ],
    });
    assert.equal(addRes.ok, true);

    const spawnsBeforeResume = c2.getSnapshot().run.budget.spawnsUsed;
    await c2.resume();
    const pausedSetup = await c2.waitUntilSettled();

    assert.equal(pausedSetup.status, "paused");
    assert.equal(pausedSetup.pauseReason, "setup_required");
    assert.equal(c2.store.getTask("t2")?.status, "ready");
    assert.equal(c2.store.getTask("t3")?.status, "ready");
    assert.equal(c2.getSnapshot().run.budget.spawnsUsed, spawnsBeforeResume);
    assert.deepEqual(spawned2, ["t1"]);

    // Must NOT emit Controller tick error
    assert.equal(
      alerts2.some((a) => /Controller tick error/i.test(a.message)),
      false,
    );
    const setupAlerts = alerts2.filter(
      (a) =>
        a.level === "warning" &&
        a.message.includes('Task "t2"') &&
        a.message.includes("Ensure repository dependencies are installed"),
    );
    assert.equal(setupAlerts.length, 1);

    // Diagnostic and audit event are recorded cleanly
    assert.match(
      c2.getLastDiagnostic() ?? "",
      /Task "t2".*Ensure repository dependencies are installed/,
    );
    const events = c2.store.readEvents();
    const setupAudit = events.find(
      (e) =>
        e.type === "error" &&
        e.scope === "worktree_setup" &&
        e.taskId === "t2",
    );
    assert.ok(setupAudit, "Expected worktree_setup error audit event");

    // Regression: t1 integrated during drain, advancing expectedIntegrationSha
    // beyond the SHA0 where t2's unleased worktree was created before blocking.
    // Resuming with worktreeSetupCommand must align t2's worktree to the new
    // integration tip instead of failing with worker_error (history_rewritten).
    assert.equal(c2.store.getTask("t1")?.status, "integrated");
    assert.notEqual(pausedSetup.expectedIntegrationSha, pausedSetup.baseCommit);

    c2.store.updateRun({
      config: {
        ...pausedSetup.config,
        worktreeSetupCommand:
          "mkdir -p sync-server/node_modules/pkg && echo ok > sync-server/node_modules/pkg/index.js",
      },
    });
    await c2.resume();
    const completed = await c2.waitUntilSettled();
    assert.equal(completed.status, "completed");
    const t2Done = c2.store.getTask("t2")!;
    assert.equal(t2Done.status, "integrated");
    assert.equal(t2Done.attempts.length, 1);
    assert.equal(t2Done.attempts[0]!.outcome, "integrated");
    assert.equal(c2.store.getTask("t3")?.status, "integrated");
  });

  it("21. deduplicates contract_blocker alerts, truncates at word boundary, and preserves full diagnostic", async () => {
    const { repoRoot, cacheRoot } = initTempGitRepo();
    const wm = await WorktreeManager.create(repoRoot, { cacheRoot });

    const longBlockerSummary = [
      "Frozen contracts.md specifies `AuthPayload.token` as string, but the existing shared schema in src/other.ts requires a structured TokenEnvelope with kid, alg, and expiresAt fields.",
      "Line two adds detailed context about downstream verification compatibility and why implementing inside ownedPaths without an amendment would break every existing caller in the repository.",
    ].join("\n\n");
    assert.ok(longBlockerSummary.length > 260);

    const alerts: Array<{ message: string; level: "info" | "warning" | "error" }> =
      [];

    const runner = new FakeRunnerAdapter({
      onSpawn: async (req, handle) => {
        const binding = readWorkerBinding(req.cwd);
        const bridge = getRunBridge(binding.runId)!;
        await bridge.postBlackboard(binding.token, {
          kind: "contract_blocker",
          summary: longBlockerSummary,
          paths: ["src/a.ts"],
        });
        handle.complete({ output: "stopped on contract_blocker" });
      },
    });

    const controller = await startPlan(
      {
        goal: "Contract blocker alert dedup test",
        contractsMarkdown: "# Contracts\n- Implement src/a.ts\n",
        tasks: [
          {
            id: "t1",
            title: "Implement A",
            description: "Create src/a.ts",
            dependsOn: [],
            ownedPaths: ["src/a.ts"],
            acceptanceCriteria: ["src/a.ts exists"],
          },
        ],
      },
      {
        repoRoot,
        runner,
        worktreeManager: wm,
        config: { maxAutoAmendments: 0, requireFreshVerifier: false },
        onAlert: (message, level) => {
          alerts.push({ message, level });
        },
      },
    );

    const paused = await controller.waitUntilSettled();

    assert.equal(paused.status, "paused");
    assert.equal(paused.pauseReason, "contract_amendment");

    // Exactly ONE warning alert for contract_blocker (no duplicate "reported contract_blocker" alert)
    const blockerAlerts = alerts.filter((a) =>
      a.message.includes("contract_blocker"),
    );
    assert.equal(blockerAlerts.length, 1);
    const alertMsg = blockerAlerts[0]!.message;
    assert.equal(alertMsg.includes("\n"), false, "Alert should collapse newlines");
    assert.match(
      alertMsg,
      /… \(inspect "t1" in the tree widget or ask Pi in chat for full details\)$/,
    );
    assert.doesNotMatch(alertMsg, /reported contract_blocker/);
    assert.doesNotMatch(alertMsg, /\/troop (status|pause|resume|abort)/);
    // Verify the word before the ellipsis is a complete word from the original summary
    const previewMatch = alertMsg.match(
      /posted contract_blocker: (.+)… \(inspect "t1" in the tree widget or ask Pi in chat for full details\)$/,
    );
    assert.ok(previewMatch, "Expected truncated preview with ellipsis");
    const previewText = previewMatch[1]!;
    const collapsedFull = longBlockerSummary.replace(/\s+/g, " ").trim();
    assert.ok(collapsedFull.startsWith(previewText));
    assert.equal(
      collapsedFull[previewText.length],
      " ",
      "Truncation must land cleanly on a word boundary",
    );

    // Full untruncated summary is still preserved in lastDiagnostic and blackboard
    assert.ok(
      (controller.getLastDiagnostic() ?? "").includes(longBlockerSummary),
    );
    const pendingBlockers = controller.store.listPendingContractBlockers();
    assert.equal(pendingBlockers.length, 1);
    assert.equal(pendingBlockers[0]!.summary, longBlockerSummary);
  });

  it("22. passes sensible default toolBudget on verifier delegations, supports explicit null unlimited opt-out, and passes configured budgets when set", async () => {
    const simpleTasks: CreateFromPlanTaskInput[] = [
      {
        id: "t1",
        title: "Create a.ts",
        description: "Write src/a.ts",
        dependsOn: [],
        ownedPaths: ["src/a.ts"],
        acceptanceCriteria: ["src/a.ts exists"],
      },
    ];

    const runWithBudget = async (
      goal: string,
      verifierToolBudget?: { soft?: number; hard: number } | null,
    ): Promise<SpawnRequest> => {
      const { repoRoot, cacheRoot } = initTempGitRepo();
      const wm = await WorktreeManager.create(repoRoot, { cacheRoot });
      const captured: SpawnRequest[] = [];
      const runner = new FakeRunnerAdapter({
        onSpawn: (req, handle) => {
          captured.push(req);
          if (req.agent === "troop-verifier") {
            handle.complete({
              structuredOutput: { pass: true, blockers: [], nonBlockingNotes: [] },
            });
            return;
          }
          writeRelFile(req.cwd, "src/a.ts", "export const a = 1;\n");
          handle.complete({});
        },
      });

      const controller = await startPlan(
        {
          goal,
          contractsMarkdown: "# Contracts\n- Create src/a.ts\n",
          tasks: simpleTasks,
        },
        {
          repoRoot,
          runner,
          worktreeManager: wm,
          ...(verifierToolBudget !== undefined
            ? {
                config: {
                  verifierToolBudget: verifierToolBudget as unknown as {
                    soft?: number;
                    hard: number;
                  },
                },
              }
            : {}),
        },
      );
      const settled = await controller.waitUntilSettled();
      assert.equal(settled.status, "completed");

      const verifierReq = captured.find((r) => r.agent === "troop-verifier");
      assert.ok(verifierReq);
      return verifierReq;
    };

    // Case A: Default -> sensible bounded default cap ({ soft: 20, hard: 25 })
    const defaultReq = await runWithBudget("Default bounded verifier budget test");
    assert.deepEqual(defaultReq.toolBudget, {
      soft: 20,
      hard: 25,
      block: ["read", "grep", "find", "ls"],
    });

    // Case A2: Explicit null opt-out -> unlimited (toolBudget key completely omitted)
    const unlimitedReq = await runWithBudget("Explicit unlimited verifier budget", null);
    assert.equal("toolBudget" in unlimitedReq, false);

    // Case B: Configured hard-only budget
    const hardOnlyReq = await runWithBudget("Hard-only verifier budget", { hard: 15 });
    assert.deepEqual(hardOnlyReq.toolBudget, {
      hard: 15,
      block: ["read", "grep", "find", "ls"],
    });
    assert.equal("soft" in hardOnlyReq.toolBudget!, false);

    // Case C: Configured soft+hard budget
    const softHardReq = await runWithBudget("Soft+hard verifier budget", {
      soft: 10,
      hard: 20,
    });
    assert.deepEqual(softHardReq.toolBudget, {
      soft: 10,
      hard: 20,
      block: ["read", "grep", "find", "ls"],
    });
  });

  it("supports unlimited maxTotalSpawns by default and clearing spawn/budget ceilings to unlimited on resume", async () => {
    const { repoRoot, cacheRoot } = initTempGitRepo();
    const wm = await WorktreeManager.create(repoRoot, { cacheRoot });

    const runner = new FakeRunnerAdapter({
      onSpawn: (req, handle) => {
        if (req.nodeId.startsWith("t1:")) {
          writeRelFile(req.cwd, "src/a.ts", "export const a = 1;\n");
          handle.complete({
            usage: { inputTokens: 100, outputTokens: 50, costUsd: 0.05 },
          });
          return;
        }
        writeRelFile(req.cwd, "src/b.ts", "export const b = 2;\n");
        handle.complete({
          usage: { inputTokens: 100, outputTokens: 50, costUsd: 0.05 },
        });
      },
    });

    const controller = await startPlan(
      {
        goal: "Resume clear caps to unlimited",
        contractsMarkdown: "# Contracts\n- Ceiling clear resume test\n",
        tasks: [
          {
            id: "t1",
            title: "Task 1",
            description: "Write src/a.ts",
            dependsOn: [],
            ownedPaths: ["src/a.ts"],
            acceptanceCriteria: ["src/a.ts written"],
          },
          {
            id: "t2",
            title: "Task 2",
            description: "Write src/b.ts",
            dependsOn: ["t1"],
            ownedPaths: ["src/b.ts"],
            acceptanceCriteria: ["src/b.ts written"],
          },
        ],
      },
      {
        repoRoot,
        runner,
        worktreeManager: wm,
        config: {
          requireFreshVerifier: false,
          maxTotalSpawns: 1, // t1 (1) -> hits spawn_ceiling before t2
          maxBudgetUsd: 0.05, // t1 (0.05) -> hits budget_exceeded before t2
        },
      },
    );

    // 1. Pauses on spawn_ceiling before t2
    const pausedSpawn = await controller.waitUntilSettled();
    assert.equal(pausedSpawn.status, "paused");
    assert.equal(pausedSpawn.pauseReason, "spawn_ceiling");
    assert.equal(controller.store.getTask("t1")!.status, "integrated");

    // Validation rejects bad resume caps
    await assert.rejects(
      () => controller.resume({ maxTotalSpawns: 0 }),
      /positive integer or null \(unlimited\)/,
    );
    await assert.rejects(
      () => controller.resume({ maxTotalSpawns: 1.5 }),
      /positive integer or null \(unlimited\)/,
    );
    await assert.rejects(
      () => controller.resume({ maxBudgetUsd: 0 }),
      /positive number or null \(unlimited\)/,
    );
    await assert.rejects(
      () => controller.resume(),
      /Spawn ceiling still reached.*Raise or clear maxTotalSpawns/,
    );

    // 2. Clearing maxTotalSpawns to unlimited (null) unblocks spawn_ceiling -> hits budget_exceeded
    const afterClearSpawns = await controller.resume({ maxTotalSpawns: null });
    assert.equal("maxTotalSpawns" in afterClearSpawns.config, false);
    assert.equal(afterClearSpawns.config.maxTotalSpawns, undefined);
    const pausedBudget = await controller.waitUntilSettled();
    assert.equal(pausedBudget.status, "paused");
    assert.equal(pausedBudget.pauseReason, "budget_exceeded");
    await assert.rejects(
      () => controller.resume(),
      /Budget ceiling still reached.*Raise or clear maxBudgetUsd/,
    );

    // 3. Clearing maxBudgetUsd to unlimited (null) unblocks budget_exceeded and finishes run
    const afterClearBudget = await controller.resume({ maxBudgetUsd: null });
    assert.equal("maxBudgetUsd" in afterClearBudget.config, false);
    assert.equal(afterClearBudget.config.maxBudgetUsd, undefined);
    const completed = await controller.waitUntilSettled();
    assert.equal(completed.status, "completed");
    assert.equal(completed.budget.spawnsUsed, 2);
    assert.equal(controller.store.getTask("t2")!.status, "integrated");

    // 4. checkCeilingsLocked leaves maxTotalSpawns and maxBudgetUsd genuinely unlimited
    //    when unset, and enforces both strictly when explicitly configured
    assert.equal(
      checkCeilingsLocked({
        ...completed,
        budget: { ...completed.budget, spawnsUsed: 32, estimatedCostUsd: 999 },
      }),
      null,
    );
    assert.equal(
      checkCeilingsLocked({
        ...completed,
        budget: { ...completed.budget, spawnsUsed: 500, estimatedCostUsd: 999 },
      }),
      null,
    );
    assert.equal(
      checkCeilingsLocked({
        ...completed,
        config: { ...completed.config, maxTotalSpawns: 100 },
        budget: { ...completed.budget, spawnsUsed: 99 },
      }),
      null,
    );
    assert.equal(
      checkCeilingsLocked({
        ...completed,
        config: { ...completed.config, maxTotalSpawns: 100 },
        budget: { ...completed.budget, spawnsUsed: 100 },
      }),
      "spawn_ceiling",
    );
    assert.equal(
      checkCeilingsLocked({
        ...completed,
        config: { ...completed.config, maxBudgetUsd: 5 },
        budget: { ...completed.budget, estimatedCostUsd: 5 },
      }),
      "budget_exceeded",
    );
  });

  it("omits timeoutMs on worker/verifier SpawnRequests by default and forwards subagentTimeoutMs in both delegation and rpc_detached modes", async () => {
    const runScenario = async (opts: {
      workerExecutionMode: "delegation" | "rpc_detached";
      subagentTimeoutMs?: number;
    }): Promise<SpawnRequest[]> => {
      const { repoRoot, cacheRoot } = initTempGitRepo();
      const wm = await WorktreeManager.create(repoRoot, { cacheRoot });
      const captured: SpawnRequest[] = [];
      const runner = new FakeRunnerAdapter({
        onSpawn: (req, handle) => {
          captured.push(req);
          if (req.agent === "troop-verifier") {
            handle.complete({
              structuredOutput: { pass: true, blockers: [], nonBlockingNotes: [] },
            });
            return;
          }
          writeRelFile(req.cwd, "src/a.ts", "export const a = 1;\n");
          handle.complete({});
        },
      });

      const controller = await startPlan(
        {
          goal: `Timeout forwarding (${opts.workerExecutionMode})`,
          contractsMarkdown: "# Contracts\n- Create src/a.ts\n",
          tasks: [
            {
              id: "t1",
              title: "Create a.ts",
              description: "Write src/a.ts",
              dependsOn: [],
              ownedPaths: ["src/a.ts"],
              acceptanceCriteria: ["src/a.ts exists"],
            },
          ],
        },
        {
          repoRoot,
          runner,
          worktreeManager: wm,
          config: {
            verifierPolicy: "always",
            finalAdversarialReview: false,
            workerExecutionMode: opts.workerExecutionMode,
            ...(opts.subagentTimeoutMs !== undefined
              ? { subagentTimeoutMs: opts.subagentTimeoutMs }
              : {}),
          },
        },
      );
      const settled = await controller.waitUntilSettled();
      assert.equal(settled.status, "completed");
      return captured;
    };

    // 1. Default (unlimited) in delegation mode: timeoutMs omitted on SpawnRequest (runner applies MAX_SUBAGENT_TIMEOUT_MS)
    const defaultDeleg = await runScenario({ workerExecutionMode: "delegation" });
    assert.equal(defaultDeleg.length, 2);
    for (const req of defaultDeleg) {
      assert.equal("timeoutMs" in req, false);
      assert.equal(req.timeoutMs, undefined);
    }

    // 2. Configured subagentTimeoutMs in delegation mode: forwarded to worker and verifier
    const customDeleg = await runScenario({
      workerExecutionMode: "delegation",
      subagentTimeoutMs: 600_000,
    });
    assert.equal(customDeleg.length, 2);
    for (const req of customDeleg) {
      assert.equal(req.timeoutMs, 600_000);
    }

    // 3. Default (unlimited) and configured subagentTimeoutMs in rpc_detached mode
    const defaultRpc = await runScenario({ workerExecutionMode: "rpc_detached" });
    assert.equal(defaultRpc.length, 2);
    for (const req of defaultRpc) {
      assert.equal("timeoutMs" in req, false);
    }
    const customRpc = await runScenario({
      workerExecutionMode: "rpc_detached",
      subagentTimeoutMs: 420_000,
    });
    assert.equal(customRpc.length, 2);
    for (const req of customRpc) {
      assert.equal(req.timeoutMs, 420_000);
    }
  });

  it("validates baseRef and permits .github/workflows/** & .gitignore edits under default config", async () => {
    const { repoRoot, cacheRoot } = initTempGitRepo();
    const wm = await WorktreeManager.create(repoRoot, { cacheRoot });

    const plan = {
      goal: "Add CI workflow and update gitignore",
      contractsMarkdown:
        "# Contract\n- Add CI workflow and update .gitignore.\n",
      tasks: [
        {
          id: "t1",
          title: "Add CI workflow and gitignore entry",
          description: "Create .github/workflows/ci.yml and .gitignore",
          dependsOn: [],
          ownedPaths: [".github/workflows/ci.yml", ".gitignore"],
          acceptanceCriteria: ["CI workflow and .gitignore created"],
        },
      ],
    };

    // 1. Invalid baseRef (non-existent, flag-like, or control chars) rejects cleanly without creating an active run
    const invalidRunner = new FakeRunnerAdapter();
    for (const badRef of [
      "refs/heads/does-not-exist",
      "--all",
      "-HEAD",
      "HEAD\n--all",
    ]) {
      await assert.rejects(
        () =>
          TroopController.createFromPlan(plan, {
            repoRoot,
            runner: invalidRunner,
            worktreeManager: wm,
            baseRef: badRef,
          }),
        /Invalid baseRef/,
      );
    }
    assert.equal(
      await TroopController.openActive({
        repoRoot,
        runner: invalidRunner,
        worktreeManager: wm,
      }),
      null,
    );

    // 2. Default config permits owning and editing .github/workflows/ci.yml + .gitignore
    const runner = new FakeRunnerAdapter({
      onSpawn: async (req, handle) => {
        if (req.agent === "troop-worker") {
          writeRelFile(req.cwd, ".github/workflows/ci.yml", "name: CI\non: [push]\n");
          writeRelFile(req.cwd, ".gitignore", "dist/\n");
          handle.complete({ output: "Added CI workflow and .gitignore" });
          return;
        }
        if (req.agent === "troop-verifier") {
          handle.complete({ structuredOutput: passVerdict() });
        }
      },
    });

    const controller = await startPlan(plan, {
      repoRoot,
      runner,
      worktreeManager: wm,
    });
    const settled = await controller.waitUntilSettled();
    assert.equal(settled.status, "completed");

    const applyRes = await controller.apply("auto");
    assert.equal(applyRes.ok, true);
    assert.equal(
      readFileSync(path.join(repoRoot, ".github/workflows/ci.yml"), "utf8"),
      "name: CI\non: [push]\n",
    );
    assert.equal(
      readFileSync(path.join(repoRoot, ".gitignore"), "utf8"),
      "dist/\n",
    );
  });

  it("25. auto-aborts persisted legacy scouting and contract_review runs on open so new waves are unblocked", async () => {
    for (const legacyStatus of ["scouting", "contract_review"] as const) {
      const { repoRoot, cacheRoot, baseCommit } = initTempGitRepo();
      const wm = await WorktreeManager.create(repoRoot, { cacheRoot });

      const legacyRunId = `legacy-${legacyStatus}-1`;
      const store = new TroopStore(repoRoot, legacyRunId);
      store.createRun({
        goal: `Legacy ${legacyStatus} run`,
        baseCommit,
        status: "running",
        contractVersion: 0,
        contractSha256: "",
      });
      const dbPath = store.dbPath;
      store.close();

      // Simulate a pre-PR #27 SQLite row persisted in the retired status.
      const rawDb = new DatabaseSync(dbPath);
      rawDb
        .prepare("UPDATE runs SET status = ? WHERE id = ?")
        .run(legacyStatus, legacyRunId);
      rawDb.close();

      // Pre-recovery, findActiveRun discovers the legacy row.
      assert.equal(findActiveRun(repoRoot)?.id, legacyRunId);

      // Opening via openActive invokes reconcileRunOnOpen -> auto-aborts cleanly.
      const opened = await TroopController.openActive({
        repoRoot,
        runner: new FakeRunnerAdapter(),
        worktreeManager: wm,
      });
      assert.ok(opened, `expected openActive to recover legacy ${legacyStatus} run`);
      controllersToClose.push(opened);

      const snap = opened.getSnapshot();
      assert.equal(snap.run.status, "aborted");
      assert.equal(snap.run.pauseReason, undefined);
      assert.equal(findActiveRun(repoRoot), undefined);

      const events = opened.store.readEvents();
      assert.ok(
        events.some(
          (e) =>
            e.type === "run_status_changed" &&
            (e.from as string) === legacyStatus &&
            e.to === "aborted",
        ),
        `expected run_status_changed audit event from ${legacyStatus} to aborted`,
      );
      await opened.shutdown();

      // Creating a brand-new wave in the same repo now succeeds cleanly.
      const freshRunner = new FakeRunnerAdapter({
        onSpawn: (req, handle) => {
          if (req.agent === "troop-worker") {
            writeRelFile(req.cwd, "src/fresh.ts", "export const ok = true;\n");
            handle.complete({ output: "done" });
          } else if (req.agent === "troop-verifier") {
            handle.complete({ structuredOutput: passVerdict() });
          }
        },
      });
      const fresh = await startPlan(
        {
          goal: `Fresh wave after ${legacyStatus}`,
          contractsMarkdown: "# Contracts v1\n",
          tasks: [
            {
              id: "t1",
              title: "Fresh task",
              description: "Create src/fresh.ts",
              dependsOn: [],
              ownedPaths: ["src/fresh.ts"],
              acceptanceCriteria: ["src/fresh.ts exists"],
            },
          ],
        },
        {
          repoRoot,
          runner: freshRunner,
          worktreeManager: wm,
          config: { requireFreshVerifier: false },
        },
      );
      const settled = await fresh.waitUntilSettled();
      assert.equal(settled.status, "completed");
    }
  });

  it("26. runVerifierRetryLoop checks ceilings before verifyPinnedContractsLocked for both per-task and final verifiers", async () => {
    // Part A: per-task verifier (runFreshVerifierStep) hits spawn ceiling on retry 1
    // after contracts.md is tampered during retry 0 -> pauses with spawn_ceiling (not verifier_error).
    {
      const { repoRoot, cacheRoot } = initTempGitRepo();
      const wm = await WorktreeManager.create(repoRoot, { cacheRoot });

      const runner = new FakeRunnerAdapter({
        onSpawn: (req, handle) => {
          if (req.agent === "troop-worker") {
            writeRelFile(req.cwd, "src/a.ts", "export const a = 1;\n");
            handle.complete({ output: "worker done" });
            return;
          }
          if (req.agent === "troop-verifier") {
            // Alter contracts.md before retry 1 enters preCheck; spawn cap (2) is already reached
            // (1 worker + 1 verifier retry 0), so retry 1 must pause on spawn_ceiling instead of
            // throwing contracts.md SHA-256 mismatch into verifier_error.
            const contractsPath = path.join(
              repoRoot,
              ".pi",
              "troop",
              req.ownerRunId,
              "contracts.md",
            );
            writeFileSync(contractsPath, "# Tampered on disk\n", "utf8");
            handle.fail("transient verifier failure");
          }
        },
      });

      const controller = await startPlan(
        {
          goal: "Per-task ceiling before contract check",
          contractsMarkdown: "# Contracts v1\n",
          tasks: [
            {
              id: "t1",
              title: "Task 1",
              description: "Create src/a.ts",
              dependsOn: [],
              ownedPaths: ["src/a.ts"],
              acceptanceCriteria: ["src/a.ts exists"],
            },
          ],
        },
        {
          repoRoot,
          runner,
          worktreeManager: wm,
          verifierRetryBackoffMs: 0,
          config: {
            verifierPolicy: "always",
            maxVerifierRetries: 2,
            maxTotalSpawns: 2,
          },
        },
      );

      const settled = await controller.waitUntilSettled();
      assert.equal(settled.status, "paused");
      assert.equal(settled.pauseReason, "spawn_ceiling");
      assert.ok(
        (controller.getLastDiagnostic() ?? "").includes("Spawn ceiling reached"),
      );
    }

    // Part B: final verifier (runFinalVerifierStep) hits budget ceiling on retry 1
    // after contracts.md is deleted during retry 0 -> pauses with budget_exceeded (not final_verify_failed).
    {
      const { repoRoot, cacheRoot } = initTempGitRepo();
      const wm = await WorktreeManager.create(repoRoot, { cacheRoot });

      const runner = new FakeRunnerAdapter({
        onSpawn: (req, handle) => {
          if (req.agent === "troop-worker") {
            writeRelFile(req.cwd, "src/b.ts", "export const b = 1;\n");
            handle.complete({ output: "worker done" });
            return;
          }
          if (req.agent === "troop-verifier") {
            // Delete contracts.md during final verifier retry 0 and report usage exceeding maxBudgetUsd.
            const contractsPath = path.join(
              repoRoot,
              ".pi",
              "troop",
              req.ownerRunId,
              "contracts.md",
            );
            rmSync(contractsPath, { force: true });
            handle.complete({
              structuredOutput: { invalid: true },
              usage: { inputTokens: 100, outputTokens: 50, costUsd: 1.0 },
            });
          }
        },
      });

      const controller = await startPlan(
        {
          goal: "Final verifier ceiling before contract check",
          contractsMarkdown: "# Contracts v1\n",
          tasks: [
            {
              id: "t1",
              title: "Task 1",
              description: "Create src/b.ts",
              dependsOn: [],
              ownedPaths: ["src/b.ts"],
              acceptanceCriteria: ["src/b.ts exists"],
            },
          ],
        },
        {
          repoRoot,
          runner,
          worktreeManager: wm,
          verifierRetryBackoffMs: 0,
          config: {
            verifierPolicy: "off",
            finalAdversarialReview: true,
            maxVerifierRetries: 2,
            maxBudgetUsd: 0.5,
          },
        },
      );

      const settled = await controller.waitUntilSettled();
      assert.equal(settled.status, "paused");
      assert.equal(settled.pauseReason, "budget_exceeded");
      assert.ok(
        (controller.getLastDiagnostic() ?? "").includes("Budget ceiling reached"),
      );
    }
  });
});
