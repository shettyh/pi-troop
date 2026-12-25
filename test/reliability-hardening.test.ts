import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  TroopController,
  type CreateFromPlanInput,
  type CreateFromPlanOptions,
} from "../src/controller.ts";
import { detectVerifyMissingBinaryError } from "../src/controller/merge-pipeline.ts";
import {
  RunnerSessionTracker,
  type ChildStallInfo,
} from "../src/controller/runner-sessions.ts";
import { FakeRunnerAdapter } from "../src/runner/fake.ts";
import type {
  AgentTelemetryEvent,
  VerifierVerdict,
} from "../src/types.ts";
import { WorktreeManager } from "../src/worktree.ts";

const tempDirs: string[] = [];
const controllersToClose: TroopController[] = [];
const trackersToShutdown: RunnerSessionTracker[] = [];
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
  const repoRoot = makeTempDir("pi-troop-rel-repo-");
  const cacheRoot = makeTempDir("pi-troop-rel-cache-");
  git(repoRoot, ["init", "-b", "main"]);
  mkdirSync(path.join(repoRoot, "src"), { recursive: true });
  writeFileSync(path.join(repoRoot, "README.md"), "# Reliability Repo\n", "utf8");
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

async function startPlan(
  plan: CreateFromPlanInput,
  opts: CreateFromPlanOptions,
): Promise<TroopController> {
  const controller = await TroopController.createFromPlan(plan, opts);
  controllersToClose.push(controller);
  return controller;
}

afterEach(async () => {
  while (trackersToShutdown.length > 0) {
    const tracker = trackersToShutdown.pop()!;
    tracker.shutdown();
  }
  while (controllersToClose.length > 0) {
    const ctrl = controllersToClose.pop()!;
    await ctrl.shutdown().catch(() => {});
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

describe("Slice B: Verification & Resilience Hardening", () => {
  it("1. detects missing-binary / runtime environment verify errors without false positives on ordinary ENOENT or test failures", () => {
    assert.ok(
      detectVerifyMissingBinaryError({
        command: "tsc --noEmit",
        exitCode: 127,
        durationMs: 5,
        stdout: "",
        stderr: "sh: tsc: command not found",
        truncated: false,
        aborted: false,
      }),
    );

    assert.ok(
      detectVerifyMissingBinaryError({
        command: "npm run typecheck",
        exitCode: 1,
        durationMs: 10,
        stdout: "",
        stderr: "sh: tsc: command not found",
        truncated: false,
        aborted: false,
      }),
    );

    assert.ok(
      detectVerifyMissingBinaryError({
        command: "npm run typecheck",
        exitCode: 1,
        durationMs: 10,
        stdout: "",
        stderr: "sh: 1: tsc: not found",
        truncated: false,
        aborted: false,
      }),
    );

    assert.ok(
      detectVerifyMissingBinaryError({
        command: "tsc --noEmit",
        exitCode: 1,
        durationMs: 10,
        stdout: "",
        stderr: "'tsc' is not recognized as an internal or external command",
        truncated: false,
        aborted: false,
      }),
    );

    assert.ok(
      detectVerifyMissingBinaryError({
        command: "tsc --noEmit",
        exitCode: 1,
        durationMs: 3,
        stdout: "",
        stderr: "Error: spawn sh ENOENT",
        truncated: false,
        aborted: false,
      }),
    );

    // Ordinary runtime/test file ENOENT MUST NOT be misclassified as missing binary
    assert.equal(
      detectVerifyMissingBinaryError({
        command: "npm test",
        exitCode: 1,
        durationMs: 100,
        stdout: "",
        stderr:
          "Error: ENOENT: no such file or directory, open '/tmp/app/config.json'",
        truncated: false,
        aborted: false,
      }),
      null,
    );

    // Ordinary assertion failure MUST NOT trigger setup_required
    assert.equal(
      detectVerifyMissingBinaryError({
        command: "npm test",
        exitCode: 1,
        durationMs: 100,
        stdout: "AssertionError: expected 1 to equal 2",
        stderr: "",
        truncated: false,
        aborted: false,
      }),
      null,
    );

    // Aborted commands MUST NOT trigger setup_required
    assert.equal(
      detectVerifyMissingBinaryError({
        command: "tsc --noEmit",
        exitCode: 127,
        durationMs: 5,
        stdout: "",
        stderr: "sh: tsc: command not found",
        truncated: false,
        aborted: true,
      }),
      null,
    );
  });

  it("2. fast-fails Step 3 and final verify missing-binary (exit 127 / spawn ENOENT) to setup_required without bouncing workers", async () => {
    // Part A: Step 3 real exit-127 missing binary -> pauses immediately on setup_required, 0 failed attempts, 1 spawn
    {
      const { repoRoot, cacheRoot } = initTempGitRepo();
      const wm = await WorktreeManager.create(repoRoot, { cacheRoot });
      let workerSpawns = 0;

      const runner = new FakeRunnerAdapter({
        onSpawn: (req, handle) => {
          workerSpawns++;
          writeRelFile(req.cwd, "src/feature.ts", "export const ok = true;\n");
          handle.complete();
        },
      });

      const controller = await startPlan(
        {
          goal: "Step 3 exit 127 fast-fail",
          contractsMarkdown: "# Contracts\n",
          tasks: [
            {
              id: "t1",
              title: "Implement feature",
              description: "Write src/feature.ts",
              dependsOn: [],
              ownedPaths: ["src/feature.ts"],
              acceptanceCriteria: ["src/feature.ts exports ok"],
            },
          ],
        },
        {
          repoRoot,
          worktreeManager: wm,
          runner,
          config: {
            maxRetriesPerTask: 3,
            verifierPolicy: "off",
            finalAdversarialReview: false,
            perMergeVerifyCommands: [
              "__pi_troop_definitely_missing_binary_xyz__ --version",
            ],
          },
        },
      );

      const paused = await controller.waitUntilSettled();
      assert.equal(paused.status, "paused");
      assert.equal(paused.pauseReason, "setup_required");
      assert.equal(workerSpawns, 1, "Worker must NOT be bounced into retries");

      const task = controller.store.getTask("t1")!;
      assert.equal(task.status, "queued_for_merge");
      assert.equal(
        task.attempts.length,
        0,
        "No verify_cmd_failed attempt should be recorded on exit 127",
      );

      const snap = controller.getSnapshot();
      assert.equal(snap.triageContext?.humanDecisionRequired, true);
      assert.match(snap.lastDiagnostic ?? "", /missing binary|exit 127/i);
    }

    // Part B: Step 3 spawn ENOENT (exit 1 + "spawn tsc ENOENT") -> setup_required
    {
      const { repoRoot, cacheRoot } = initTempGitRepo();
      const wm = await WorktreeManager.create(repoRoot, { cacheRoot });
      wm.runVerifyCommands = async () => ({
        ok: false,
        dirtyPaths: [],
        results: [
          {
            command: "tsc --noEmit",
            exitCode: 1,
            durationMs: 2,
            stdout: "",
            stderr: "Error: spawn tsc ENOENT",
            truncated: false,
            aborted: false,
          },
        ],
        failedCommand: {
          command: "tsc --noEmit",
          exitCode: 1,
          durationMs: 2,
          stdout: "",
          stderr: "Error: spawn tsc ENOENT",
          truncated: false,
          aborted: false,
        },
      });

      const runner = new FakeRunnerAdapter({
        onSpawn: (req, handle) => {
          writeRelFile(req.cwd, "src/feature.ts", "export const ok = 2;\n");
          handle.complete();
        },
      });

      const controller = await startPlan(
        {
          goal: "Step 3 ENOENT fast-fail",
          contractsMarkdown: "# Contracts\n",
          tasks: [
            {
              id: "t1",
              title: "Implement feature",
              description: "Write src/feature.ts",
              dependsOn: [],
              ownedPaths: ["src/feature.ts"],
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
            finalAdversarialReview: false,
            perMergeVerifyCommands: ["tsc --noEmit"],
          },
        },
      );

      const paused = await controller.waitUntilSettled();
      assert.equal(paused.status, "paused");
      assert.equal(paused.pauseReason, "setup_required");
      assert.equal(controller.store.getTask("t1")?.status, "queued_for_merge");
      assert.equal(controller.store.getTask("t1")?.attempts.length, 0);
    }

    // Part C: Step 3 ordinary app file-open ENOENT -> STILL bounces as verify_cmd_failed
    {
      const { repoRoot, cacheRoot } = initTempGitRepo();
      const wm = await WorktreeManager.create(repoRoot, { cacheRoot });
      let attempts = 0;

      const runner = new FakeRunnerAdapter({
        onSpawn: (req, handle) => {
          attempts++;
          writeRelFile(
            req.cwd,
            "src/feature.ts",
            `export const attempt = ${attempts};\n`,
          );
          handle.complete();
        },
      });

      const controller = await startPlan(
        {
          goal: "Ordinary file ENOENT stays verify_cmd_failed",
          contractsMarkdown: "# Contracts\n",
          tasks: [
            {
              id: "t1",
              title: "Implement feature",
              description: "Write src/feature.ts",
              dependsOn: [],
              ownedPaths: ["src/feature.ts"],
              acceptanceCriteria: ["ok"],
            },
          ],
        },
        {
          repoRoot,
          worktreeManager: wm,
          runner,
          config: {
            maxRetriesPerTask: 0,
            verifierPolicy: "off",
            finalAdversarialReview: false,
            perMergeVerifyCommands: [
              `node -e "console.error('Error: ENOENT: no such file or directory, open missing.json'); process.exit(1)"`,
            ],
          },
        },
      );

      const paused = await controller.waitUntilSettled();
      assert.equal(paused.status, "paused");
      assert.equal(paused.pauseReason, "task_failed");
      assert.equal(
        controller.store.getTask("t1")?.attempts[0]?.outcome,
        "verify_cmd_failed",
      );
    }

    // Part D: Final verify exit-127 missing binary -> setup_required (never final_verify_failed)
    {
      const { repoRoot, cacheRoot } = initTempGitRepo();
      const wm = await WorktreeManager.create(repoRoot, { cacheRoot });
      const runner = new FakeRunnerAdapter({
        onSpawn: (req, handle) => {
          writeRelFile(req.cwd, "src/feature.ts", "export const ok = true;\n");
          handle.complete();
        },
      });

      const controller = await startPlan(
        {
          goal: "Final verify exit 127 fast-fail",
          contractsMarkdown: "# Contracts\n",
          tasks: [
            {
              id: "t1",
              title: "Implement feature",
              description: "Write src/feature.ts",
              dependsOn: [],
              ownedPaths: ["src/feature.ts"],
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
            finalAdversarialReview: false,
            finalVerifyCommands: [
              "__pi_troop_definitely_missing_final_bin__ --check",
            ],
          },
        },
      );

      const paused = await controller.waitUntilSettled();
      assert.equal(paused.status, "paused");
      assert.equal(paused.pauseReason, "setup_required");
      assert.equal(
        controller.getSnapshot().triageContext?.humanDecisionRequired,
        true,
      );
      assert.match(
        controller.getLastDiagnostic() ?? "",
        /Final verification.*missing binary|exit 127/i,
      );
    }
  });

  it("3. does NOT false-skip final adversarial review when >64 KiB docs sort before src/, and passes diffStat + truncation notice + security lens", async () => {
    const { repoRoot, cacheRoot } = initTempGitRepo();
    const wm = await WorktreeManager.create(repoRoot, { cacheRoot });

    const finalVerifierPrompts: string[] = [];
    const runner = new FakeRunnerAdapter({
      onSpawn: (req, handle) => {
        if (req.agent === "troop-verifier") {
          finalVerifierPrompts.push(req.task);
          handle.complete({ structuredOutput: passVerdict() });
          return;
        }
        if (req.nodeId.startsWith("t_docs:")) {
          // >72 KiB of markdown that sorts alphabetically before `src/`
          const bigDoc = Array.from(
            { length: 900 },
            (_, i) =>
              `Line ${String(i).padStart(4, "0")}: documentation payload ${"a".repeat(60)}`,
          ).join("\n");
          writeRelFile(req.cwd, "docs/aaa-manual.md", `${bigDoc}\n`);
          handle.complete();
          return;
        }
        if (req.nodeId.startsWith("t_prod:")) {
          writeRelFile(
            req.cwd,
            "src/auth/session.ts",
            [
              "export function verifySessionToken(token: string): boolean {",
              "  return token.startsWith('tok_') && token.length > 16;",
              "}",
            ].join("\n") + "\n",
          );
          handle.complete();
        }
      },
    });

    const controller = await startPlan(
      {
        goal: "Large >64 KiB docs-before-src wave",
        contractsMarkdown: "# Contracts\n- `src/auth/session.ts` verifies tokens.\n",
        tasks: [
          {
            id: "t_docs",
            title: "Write large docs",
            description: "Write docs/aaa-manual.md",
            dependsOn: [],
            ownedPaths: ["docs/aaa-manual.md"],
            acceptanceCriteria: ["docs written"],
          },
          {
            id: "t_prod",
            title: "Write auth session validator",
            description: "Write src/auth/session.ts",
            dependsOn: [],
            ownedPaths: ["src/auth/session.ts"],
            acceptanceCriteria: ["token verification implemented"],
          },
        ],
      },
      {
        repoRoot,
        worktreeManager: wm,
        runner,
        config: {
          maxConcurrency: 2,
          verifierPolicy: "off",
          finalAdversarialReview: true,
        },
      },
    );

    const done = await controller.waitUntilSettled();
    assert.equal(done.status, "completed");

    // Verify the combined diff genuinely exceeded 64 KiB and truncated src/auth/session.ts from patch
    const combinedDiff = await wm.diffStatAndPatch(
      done.baseCommit,
      done.expectedIntegrationSha,
    );
    assert.equal(combinedDiff.truncated, true);
    assert.equal(
      combinedDiff.patch.includes("src/auth/session.ts"),
      false,
      "Test setup sanity: src/auth/session.ts must lie past the 64 KiB inline patch cutoff",
    );
    assert.ok(combinedDiff.changedFiles.includes("docs/aaa-manual.md"));
    assert.ok(combinedDiff.changedFiles.includes("src/auth/session.ts"));
    assert.ok(
      combinedDiff.numstat.some((e) => e.path === "src/auth/session.ts"),
    );

    // Final adversarial verifier MUST have run (NOT falsely skipped as docs_or_tests_only!)
    assert.equal(finalVerifierPrompts.length, 1);
    const events = controller.store.readEvents();
    assert.equal(
      events.some(
        (e) =>
          e.type === "recovery_action" && e.action === "final_verifier_skipped",
      ),
      false,
    );
    const finalVerdictEvent = events.find(
      (e) => e.type === "final_verifier_verdict",
    );
    assert.ok(finalVerdictEvent);
    assert.ok(
      finalVerdictEvent.lenses.includes("security"),
      "Security lens must activate from untruncated src/auth/session.ts",
    );

    // Prompt must include full diff stat, explicit truncation notice with read/grep, and omitted prod file
    const prompt = finalVerifierPrompts[0]!;
    assert.match(prompt, /## Complete Integrated Diff Stat/);
    assert.ok(prompt.includes("src/auth/session.ts"));
    assert.match(prompt, /INLINE DIFF TRUNCATED/);
    assert.match(prompt, /`read`.*`grep`/);
    assert.match(prompt, /Omitted files not shown in the inline patch/);
  });

  it("4. recycles wedged troop-scout and troop-verifier delegations at Stage 2 stall without hanging", async () => {
    // Part A: Direct RunnerSessionTracker test for wedged troop-scout + active scout guard + late-spawn cleanup
    {
      const runner = new FakeRunnerAdapter();
      const detected: ChildStallInfo[] = [];
      const recycled: ChildStallInfo[] = [];
      const telemetry: AgentTelemetryEvent[] = [];

      const tracker = new RunnerSessionTracker({
        runner,
        isClosed: () => false,
        getStallConfig: () => ({ stallTimeoutMs: 70, isRpcDetached: false }),
        onWorkerTerminal: () => {},
        onAgentTelemetry: (ev) => telemetry.push(ev),
        onStallDetected: (info) => detected.push(info),
        onStallRecycle: (info) => recycled.push(info),
      });
      trackersToShutdown.push(tracker);

      // Wedged scout delegation settles cleanly on Stage 2 instead of hanging forever
      const scoutPromise = tracker.runDelegation({
        ownerRunId: "run-scout",
        nodeId: "scout:arch",
        requestId: "req-scout-wedged",
        agent: "troop-scout",
        task: "Inspect architecture",
        cwd: process.cwd(),
        context: "fresh",
        label: "scout:arch",
      });

      const scoutEvent = await scoutPromise;
      assert.equal(scoutEvent.type, "stopped");
      assert.match(scoutEvent.error ?? "", /Stalled troop-scout.*recycled/i);
      assert.equal(detected.some((d) => d.role === "troop-scout"), true);
      assert.equal(recycled.some((r) => r.role === "troop-scout"), true);
      assert.ok(
        runner.stops.length >= 1,
        "Wedged scout runner process must be stopped on Stage 2 recycle",
      );

      // Wedged verifier delegation settles cleanly, clears activeVerifierActivities, and emits stopped telemetry
      const verifierPromise = tracker.runDelegation({
        ownerRunId: "run-ver",
        nodeId: "t1:verify:1:0",
        requestId: "req-ver-wedged",
        agent: "troop-verifier",
        task: "Verify t1",
        cwd: process.cwd(),
        context: "fresh",
        label: "verify:t1#1",
      });

      const verEvent = await verifierPromise;
      assert.equal(verEvent.type, "stopped");
      assert.match(verEvent.error ?? "", /Stalled troop-verifier.*recycled/i);
      assert.equal(
        Object.keys(tracker.getActiveVerifierActivities()).length,
        0,
        "Active verifier activity must be cleared after Stage 2 recycle",
      );
      assert.equal(
        telemetry.some(
          (ev) =>
            ev.kind === "stalled" &&
            ev.agentNodeId === "verifier:t1" &&
            ev.stalled === true,
        ),
        true,
      );
      assert.equal(
        telemetry.some(
          (ev) =>
            ev.kind === "runner_event" &&
            ev.agentNodeId === "verifier:t1" &&
            ev.event.type === "stopped",
        ),
        true,
      );

      // Active (progress-emitting) scout is NOT recycled while making progress
      let activeScoutHandle:
        | ReturnType<FakeRunnerAdapter["getHandle"]>
        | undefined;
      const runnerActive = new FakeRunnerAdapter({
        onSpawn: (_req, handle) => {
          activeScoutHandle = handle;
        },
      });
      const activeRecycled: ChildStallInfo[] = [];
      const activeTracker = new RunnerSessionTracker({
        runner: runnerActive,
        isClosed: () => false,
        getStallConfig: () => ({ stallTimeoutMs: 70, isRpcDetached: false }),
        onWorkerTerminal: () => {},
        onStallDetected: () => {},
        onStallRecycle: (info) => activeRecycled.push(info),
      });
      trackersToShutdown.push(activeTracker);

      const activeScoutPromise = activeTracker.runDelegation({
        ownerRunId: "run-scout-2",
        nodeId: "scout:active",
        requestId: "req-scout-active",
        agent: "troop-scout",
        task: "Active research",
        cwd: process.cwd(),
        context: "fresh",
        label: "scout:active",
      });
      await waitForCondition(() => Boolean(activeScoutHandle));
      const pulse = setInterval(() => {
        activeScoutHandle?.emitProgress({ currentAction: "reading files" });
      }, 25);
      try {
        await new Promise((r) => setTimeout(r, 200));
        activeScoutHandle!.complete({ output: "research complete" });
      } finally {
        clearInterval(pulse);
      }
      const activeRes = await activeScoutPromise;
      assert.equal(activeRes.type, "completed");
      assert.equal(activeRecycled.length, 0);

      // Verifier/scout delegations STILL recycle at Stage 2 even when onStallRecycle callback is omitted,
      // and late-resolving spawn() stops the orphaned runId cleanly.
      let resolveLateSpawn!: (val: { runId: string }) => void;
      const stoppedLateIds: string[] = [];
      const lateSpawnRunner = new FakeRunnerAdapter();
      lateSpawnRunner.spawn = () =>
        new Promise<{ runId: string }>((resolve) => {
          resolveLateSpawn = resolve;
        });
      lateSpawnRunner.stop = async (runId: string) => {
        stoppedLateIds.push(runId);
      };
      const noCallbackTracker = new RunnerSessionTracker({
        runner: lateSpawnRunner,
        isClosed: () => false,
        getStallConfig: () => ({ stallTimeoutMs: 50, isRpcDetached: false }),
        onWorkerTerminal: () => {},
        onStallDetected: () => {},
      });
      trackersToShutdown.push(noCallbackTracker);

      const lateEvent = await noCallbackTracker.runDelegation({
        ownerRunId: "run-late",
        nodeId: "scout:late",
        requestId: "req-scout-late",
        agent: "troop-scout",
        task: "Late spawn test",
        cwd: process.cwd(),
        context: "fresh",
        label: "scout:late",
      });
      assert.equal(lateEvent.type, "stopped");
      assert.match(lateEvent.error ?? "", /Stalled troop-scout.*recycled/i);
      resolveLateSpawn({ runId: "late-orphan-run-1" });
      await waitForCondition(() => stoppedLateIds.includes("late-orphan-run-1"));

      // Synchronous normal completion/failure inside onSpawn must NOT trigger spurious runner.stop(runId)
      const syncRunner = new FakeRunnerAdapter({
        onSpawn: (req, handle) => {
          if (req.nodeId === "sync:fail") {
            handle.fail("expected sync failure");
            return;
          }
          handle.complete({ output: "sync ok" });
        },
      });
      const syncTracker = new RunnerSessionTracker({
        runner: syncRunner,
        isClosed: () => false,
        getStallConfig: () => ({ stallTimeoutMs: 500, isRpcDetached: false }),
        onWorkerTerminal: () => {},
        onStallDetected: () => {},
      });
      trackersToShutdown.push(syncTracker);

      const syncOk = await syncTracker.runDelegation({
        ownerRunId: "run-sync",
        nodeId: "sync:ok",
        requestId: "req-sync-ok",
        agent: "troop-verifier",
        task: "Sync complete delegation",
        cwd: process.cwd(),
        context: "fresh",
        label: "verify:sync",
      });
      assert.equal(syncOk.type, "completed");

      const syncFail = await syncTracker.runDelegation({
        ownerRunId: "run-sync",
        nodeId: "sync:fail",
        requestId: "req-sync-fail",
        agent: "troop-scout",
        task: "Sync failed delegation",
        cwd: process.cwd(),
        context: "fresh",
        label: "scout:sync-fail",
      });
      assert.equal(syncFail.type, "failed");

      // Flush microtasks so spawnPromise.then callbacks have executed
      await new Promise((r) => setTimeout(r, 20));
      assert.deepEqual(
        syncRunner.stops,
        [],
        "Synchronous normal delegation completion/failure must not call runner.stop(runId)",
      );
    }

    // Part B: End-to-end TroopController wedged per-task verifier -> Stage 2 recycles -> retry passes -> completes!
    {
      const { repoRoot, cacheRoot } = initTempGitRepo();
      const wm = await WorktreeManager.create(repoRoot, { cacheRoot });

      let verifierCalls = 0;
      const wedgedVerifierRunIds: string[] = [];
      const runner = new FakeRunnerAdapter({
        onSpawn: (req, handle) => {
          if (req.agent === "troop-verifier") {
            verifierCalls++;
            if (verifierCalls === 1) {
              // Wedge completely on first per-task verifier attempt
              wedgedVerifierRunIds.push(handle.runId);
              return;
            }
            handle.complete({ structuredOutput: passVerdict() });
            return;
          }
          writeRelFile(req.cwd, "src/a.ts", "export const a = 42;\n");
          handle.complete();
        },
      });

      const controller = await startPlan(
        {
          goal: "Wedged per-task verifier recycle",
          contractsMarkdown: "# Contracts\n",
          tasks: [
            {
              id: "t1",
              title: "Write src/a.ts",
              description: "Write src/a.ts",
              dependsOn: [],
              ownedPaths: ["src/a.ts"],
              acceptanceCriteria: ["ok"],
            },
          ],
        },
        {
          repoRoot,
          worktreeManager: wm,
          runner,
          verifierRetryBackoffMs: 10,
          config: {
            stallTimeoutMs: 80,
            verifierPolicy: "always",
            finalAdversarialReview: false,
            maxVerifierRetries: 2,
          },
        },
      );

      const done = await controller.waitUntilSettled();
      assert.equal(done.status, "completed");
      assert.equal(verifierCalls, 2);
      assert.deepEqual(
        runner.stops,
        wedgedVerifierRunIds,
        "Only the wedged per-task verifier must be stopped by Stage 2 recycle (not the passing retry)",
      );
      const events = controller.store.readEvents();
      assert.equal(
        events.some(
          (e) =>
            e.type === "stall_detected" &&
            e.role === "troop-verifier" &&
            e.taskId === "t1",
        ),
        true,
      );
      const verdictEv = events.find((e) => e.type === "verifier_verdict");
      assert.ok(verdictEv);
      assert.equal(verdictEv.verifierRetry, 1);
    }

    // Part C: End-to-end TroopController wedged final verifier -> Stage 2 recycles -> retry passes -> completes!
    {
      const { repoRoot, cacheRoot } = initTempGitRepo();
      const wm = await WorktreeManager.create(repoRoot, { cacheRoot });

      let finalVerifierCalls = 0;
      const wedgedFinalIds: string[] = [];
      const runner = new FakeRunnerAdapter({
        onSpawn: (req, handle) => {
          if (req.agent === "troop-verifier") {
            finalVerifierCalls++;
            if (finalVerifierCalls === 1) {
              wedgedFinalIds.push(handle.runId);
              return;
            }
            handle.complete({ structuredOutput: passVerdict() });
            return;
          }
          writeRelFile(req.cwd, "src/final.ts", "export const ok = true;\n");
          handle.complete();
        },
      });

      const controller = await startPlan(
        {
          goal: "Wedged final verifier recycle",
          contractsMarkdown: "# Contracts\n",
          tasks: [
            {
              id: "t1",
              title: "Write src/final.ts",
              description: "Write src/final.ts",
              dependsOn: [],
              ownedPaths: ["src/final.ts"],
              acceptanceCriteria: ["ok"],
            },
          ],
        },
        {
          repoRoot,
          worktreeManager: wm,
          runner,
          verifierRetryBackoffMs: 10,
          config: {
            stallTimeoutMs: 80,
            verifierPolicy: "off",
            finalAdversarialReview: true,
            maxVerifierRetries: 2,
          },
        },
      );

      const done = await controller.waitUntilSettled();
      assert.equal(done.status, "completed");
      assert.equal(finalVerifierCalls, 2);
      assert.ok(runner.stops.includes(wedgedFinalIds[0]!));
      const finalVerdictEv = controller.store
        .readEvents()
        .find((e) => e.type === "final_verifier_verdict");
      assert.ok(finalVerdictEv);
      assert.equal(finalVerdictEv.verifierRetry, 1);
    }
  });

  it("5. preserves difficulty, escalatedFrom, modelUsed, thinkingUsed, and original startedAt across /reload worker reattachment", async () => {
    savedSockDir = process.env.PI_TROOP_SOCK_DIR;
    process.env.PI_TROOP_SOCK_DIR = makeTempDir("pi-troop-rel-sock-");

    // Part A: Escalated attempt 2 survives /reload -> active activity + completed integrated attempt preserve all metadata & startedAt
    {
      const { repoRoot, cacheRoot } = initTempGitRepo();
      const wm = await WorktreeManager.create(repoRoot, { cacheRoot });

      let spawnCount = 0;
      let attempt2Cwd = "";
      const runner1 = new FakeRunnerAdapter({
        supportsSteer: true,
        onSpawn: (req, handle) => {
          spawnCount++;
          if (spawnCount === 1) {
            // Fail attempt 1 so attempt 2 escalates from easy -> medium!
            handle.fail("transient worker error on easy tier");
            return;
          }
          // Leave attempt 2 running across /reload
          attempt2Cwd = req.cwd;
          writeRelFile(
            req.cwd,
            "src/recovered.ts",
            "export const recovered = true;\n",
          );
        },
      });

      const ctrl1 = await startPlan(
        {
          goal: "Reload metadata preservation",
          contractsMarkdown: "# Contracts\n",
          tasks: [
            {
              id: "t1",
              title: "Escalated detached task",
              description: "Edit src/recovered.ts",
              dependsOn: [],
              ownedPaths: ["src/recovered.ts"],
              acceptanceCriteria: ["ok"],
              difficulty: "easy",
            },
          ],
        },
        {
          repoRoot,
          worktreeManager: wm,
          runner: runner1,
          config: {
            workerExecutionMode: "rpc_detached",
            verifierPolicy: "off",
            finalAdversarialReview: false,
            workerTierModels: {
              easy: { model: "model-easy", thinking: "low" },
              medium: { model: "model-medium", thinking: "medium" },
              hard: { model: "model-hard", thinking: "high" },
            },
          },
        },
      );

      await waitForCondition(
        () =>
          spawnCount === 2 &&
          ctrl1.store.getTask("t1")?.status === "running" &&
          Boolean(ctrl1.store.getTask("t1")?.activeRunId),
      );

      const activeRunId = ctrl1.store.getTask("t1")!.activeRunId!;
      const runId = ctrl1.runId;
      const spawnedEv = [...ctrl1.store.readEvents()]
        .reverse()
        .find(
          (e) =>
            e.type === "worker_spawned" &&
            e.taskId === "t1" &&
            e.attempt === 2,
        );
      assert.ok(spawnedEv && spawnedEv.type === "worker_spawned");
      assert.equal(spawnedEv.difficulty, "medium");
      assert.equal(spawnedEv.escalatedFrom, "easy");
      assert.equal(spawnedEv.model, "model-medium");
      assert.equal(spawnedEv.thinking, "medium");
      const originalStartedAt = spawnedEv.timestamp;

      // Wait briefly so any freshly-generated nowIso() would strictly differ from originalStartedAt
      await new Promise((r) => setTimeout(r, 40));
      await ctrl1.shutdown();

      // Reopen run (simulating /reload) with attempt 2 still running in detached runner
      const reattachTelemetry: AgentTelemetryEvent[] = [];
      const runner2 = new FakeRunnerAdapter({ supportsSteer: true });
      runner2.seedDetachedRun({
        runId: activeRunId,
        agent: "troop-worker",
        nodeId: "t1:work:2",
        state: "running",
      });

      const ctrl2 = await TroopController.openRun(runId, {
        repoRoot,
        worktreeManager: wm,
        runner: runner2,
        reattachedWorkerPollIntervalMs: 25,
        autoResumeOnRecover: false,
        onAgentTelemetry: (ev) => reattachTelemetry.push(ev),
      });
      controllersToClose.push(ctrl2);

      // Verify active worker activity immediately after /reload preserves EVERY field!
      const snap = ctrl2.getSnapshot();
      const act = snap.activeWorkerActivities?.t1;
      assert.ok(act, "Expected reattached active worker activity for t1");
      assert.equal(act.difficulty, "medium");
      assert.equal(act.escalatedFrom, "easy");
      assert.equal(act.model, "model-medium");
      assert.equal(act.thinking, "medium");
      assert.equal(
        act.startedAt,
        originalStartedAt,
        "startedAt must be preserved from original spawn, not reset to Date.now()",
      );

      const inspected = ctrl2.inspectTask("t1");
      assert.equal(inspected.activeActivity?.difficulty, "medium");
      assert.equal(inspected.activeActivity?.escalatedFrom, "easy");
      assert.equal(inspected.activeActivity?.model, "model-medium");
      assert.equal(inspected.activeActivity?.thinking, "medium");
      assert.equal(inspected.activeActivity?.startedAt, originalStartedAt);

      // Reattached telemetry event also carries preserved routing metadata
      const startedTelemetry = reattachTelemetry.find(
        (ev): ev is Extract<AgentTelemetryEvent, { kind: "runner_event" }> =>
          ev.kind === "runner_event" &&
          ev.taskId === "t1" &&
          ev.event.type === "started",
      );
      assert.ok(startedTelemetry);
      assert.equal(startedTelemetry.tier, "medium");
      assert.equal(startedTelemetry.escalatedFrom, "easy");
      assert.equal(startedTelemetry.model, "model-medium");
      assert.equal(startedTelemetry.thinking, "medium");

      // Resume & complete reattached worker -> integrated attempt record preserves metadata & startedAt!
      assert.ok(attempt2Cwd.length > 0);
      await ctrl2.resume();
      runner2.setRunState(activeRunId, { state: "completed" });

      const done = await ctrl2.waitUntilSettled();
      assert.equal(done.status, "completed");
      const finalAttempts = ctrl2.store.getTask("t1")!.attempts;
      assert.equal(finalAttempts.length, 2);
      const attempt2 = finalAttempts[1]!;
      assert.equal(attempt2.outcome, "integrated");
      assert.equal(attempt2.difficulty, "medium");
      assert.equal(attempt2.modelUsed, "model-medium");
      assert.equal(attempt2.thinkingUsed, "medium");
      assert.equal(attempt2.startedAt, originalStartedAt);
    }

    // Part B: Detached worker dies during /reload (status unknown) -> recorded interrupted attempt preserves metadata & startedAt
    {
      const { repoRoot, cacheRoot } = initTempGitRepo();
      const wm = await WorktreeManager.create(repoRoot, { cacheRoot });

      const runner1 = new FakeRunnerAdapter({
        supportsSteer: true,
        onSpawn: () => {
          // Stay running across shutdown
        },
      });

      const ctrl1 = await startPlan(
        {
          goal: "Reload interrupted metadata preservation",
          contractsMarkdown: "# Contracts\n",
          tasks: [
            {
              id: "t1",
              title: "Hard task interrupted on reload",
              description: "Edit src/hard.ts",
              dependsOn: [],
              ownedPaths: ["src/hard.ts"],
              acceptanceCriteria: ["ok"],
              difficulty: "hard",
            },
          ],
        },
        {
          repoRoot,
          worktreeManager: wm,
          runner: runner1,
          config: {
            workerExecutionMode: "rpc_detached",
            verifierPolicy: "off",
            finalAdversarialReview: false,
            workerTierModels: {
              hard: { model: "model-frontier", thinking: "high" },
            },
          },
        },
      );

      await waitForCondition(
        () =>
          ctrl1.store.getTask("t1")?.status === "running" &&
          Boolean(ctrl1.store.getTask("t1")?.activeRunId),
      );

      const runId = ctrl1.runId;
      const spawnedEv = ctrl1.store
        .readEvents()
        .find((e) => e.type === "worker_spawned" && e.taskId === "t1");
      assert.ok(spawnedEv && spawnedEv.type === "worker_spawned");
      const originalStartedAt = spawnedEv.timestamp;

      await new Promise((r) => setTimeout(r, 40));
      await ctrl1.shutdown();

      // Reopen with empty FakeRunnerAdapter (detached worker died -> status "unknown")
      const runner2 = new FakeRunnerAdapter({ supportsSteer: true });
      const ctrl2 = await TroopController.openRun(runId, {
        repoRoot,
        worktreeManager: wm,
        runner: runner2,
        autoResumeOnRecover: false,
      });
      controllersToClose.push(ctrl2);

      const interruptedAttempt = ctrl2.store.getTask("t1")?.attempts[0];
      assert.ok(interruptedAttempt);
      assert.equal(interruptedAttempt.outcome, "interrupted");
      assert.equal(interruptedAttempt.difficulty, "hard");
      assert.equal(interruptedAttempt.modelUsed, "model-frontier");
      assert.equal(interruptedAttempt.thinkingUsed, "high");
      assert.equal(interruptedAttempt.startedAt, originalStartedAt);
    }
  });
});
