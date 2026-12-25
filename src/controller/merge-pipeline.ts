import { randomUUID } from "node:crypto";
import { countFailedAttempts } from "../dag.ts";
import {
  VERIFIER_VERDICT_JSON_SCHEMA,
  buildFinalVerifierPrompt,
  buildVerifierPrompt,
  selectRetryFailureContext,
  validateFinalVerifierVerdict,
  validateVerifierVerdict,
} from "../prompts.ts";
import type { PassedVerifyCommandSummary } from "../prompts/builders.ts";
import { arbitrateAttemptProposalsOnIntegrate } from "../proposals.ts";
import { readRepoMemory } from "../repo-memory.ts";
import {
  evaluateFinalReviewSkip,
  evaluatePerTaskReviewGate,
  selectReviewLenses,
} from "../review-policy.ts";
import {
  computeUsedDowngradedTier,
  resolveWorkerRoutingForAttempt,
} from "../routing-policy.ts";
import { isRunTerminal } from "../store.ts";
import {
  formatFinalReviewSpawnLabel,
  formatVerifierSpawnLabel,
} from "../task-lookup.ts";
import type {
  AttemptOutcome,
  PauseReason,
  ReviewLens,
  RunConfig,
  SwarmRun,
  TaskNode,
  VerifierEscalation,
  VerifierPolicy,
  VerifierVerdict,
  WorkerDifficulty,
} from "../types.ts";
import type { RunVerifyCommandsResult } from "../worktree.ts";
import {
  getVerifyResetConfig,
  nextAttemptNumber,
  nowIso,
  toDelegationToolBudget,
  type ActiveWorkerMeta,
  type ControllerHost,
} from "./types.ts";
import {
  checkCeilingsLocked,
  recordWorkerBounceLocked,
  resetStaleContractTaskInTx,
  verifyPinnedContractsLocked,
  type WorkerBounceOptions,
} from "./worker-lifecycle.ts";

const MAX_VERIFIER_BACKOFF_MS = 2_000;
const ANSI_ESCAPE_RE = /\x1b\[[0-9;]*m/g;
const MAX_VERIFY_SUMMARY_LINE_CHARS = 140;
const VERIFY_MISSING_BINARY_OUTPUT_RE =
  /\bcommand not found\b|\bnot recognized as an internal or external command\b|\b(?:sh|bash|zsh|dash|ash|ksh):\s*(?:\d+:\s*)?[^:\n]+:\s*not found\b|\b(?:spawn|execFile)(?:Sync)?\b[^\n]*\bENOENT\b|\bENOENT\b[^\n]*\b(?:spawn|execFile)(?:Sync)?\b/i;

/**
 * Detects runtime missing-binary / environment setup errors in a failed
 * verification command (POSIX exit 127, shell `command not found` / `not found`,
 * Windows `not recognized as an internal or external command`, or `ENOENT`
 * while spawning the command). Intentionally ignores ordinary test/runtime
 * file-not-found (`ENOENT: no such file or directory, open ...`) failures so
 * real worker bugs continue through normal `verify_cmd_failed` retries.
 */
export function detectVerifyMissingBinaryError(
  failedCommand: NonNullable<RunVerifyCommandsResult["failedCommand"]> | undefined,
): { reason: string } | null {
  if (!failedCommand || failedCommand.aborted) return null;
  if (failedCommand.exitCode === 127) {
    return { reason: "exit 127 (command not found)" };
  }
  const combinedOutput = [
    failedCommand.stderr.trim(),
    failedCommand.stdout.trim(),
  ]
    .filter(Boolean)
    .join("\n");
  const match = VERIFY_MISSING_BINARY_OUTPUT_RE.exec(combinedOutput);
  if (match) {
    return { reason: match[0] };
  }
  return null;
}

function extractVerifyOutputSummary(
  stdout: string,
  stderr: string,
): string | undefined {
  const cleanLines = (text: string): string[] =>
    text
      .replace(ANSI_ESCAPE_RE, "")
      .split(/\r?\n/)
      .map((line) => line.replace(/\s+/g, " ").trim())
      .filter((line) => line.length > 0);

  const lines = cleanLines(stdout);
  const candidateLines = lines.length > 0 ? lines : cleanLines(stderr);
  if (candidateLines.length === 0) return undefined;

  const tail = candidateLines.slice(-12);
  let tapTests: string | undefined;
  let tapPass: string | undefined;
  let tapFail: string | undefined;
  for (const line of tail) {
    const m = /^#\s*(tests|pass|fail)\s+(\d+)\b/i.exec(line);
    if (!m) continue;
    const key = m[1]!.toLowerCase();
    if (key === "tests") tapTests = m[2];
    else if (key === "pass") tapPass = m[2];
    else if (key === "fail") tapFail = m[2];
  }

  const chosen =
    tapTests !== undefined && tapPass !== undefined
      ? `tests ${tapTests}, pass ${tapPass}${tapFail !== undefined ? `, fail ${tapFail}` : ""}`
      : candidateLines[candidateLines.length - 1]!;

  return chosen.length > MAX_VERIFY_SUMMARY_LINE_CHARS
    ? `${chosen.slice(0, MAX_VERIFY_SUMMARY_LINE_CHARS - 3)}...`
    : chosen;
}

export function summarizePassedVerifyCommands(
  result: RunVerifyCommandsResult | undefined,
): PassedVerifyCommandSummary[] {
  if (!result || !result.ok) return [];
  const summaries: PassedVerifyCommandSummary[] = [];
  for (const cmdRes of result.results) {
    if (cmdRes.exitCode !== 0) continue;
    const summary = extractVerifyOutputSummary(cmdRes.stdout, cmdRes.stderr);
    summaries.push({
      command: cmdRes.command,
      durationMs: cmdRes.durationMs,
      ...(summary !== undefined ? { summary } : {}),
    });
  }
  return summaries;
}

function resolveEffectiveVerifierPolicy(
  config: Pick<RunConfig, "verifierPolicy" | "requireFreshVerifier">,
): VerifierPolicy {
  return config.verifierPolicy ?? (config.requireFreshVerifier ? "always" : "off");
}

function highestTier<T extends "low" | "medium" | "high">(
  tasks: readonly TaskNode[],
  pick: (task: TaskNode) => T | undefined,
): T | undefined {
  let rank = 0;
  for (const t of tasks) {
    const val = pick(t);
    if (val === "high") return "high" as T;
    if (val === "medium") rank = Math.max(rank, 2);
    else if (val === "low") rank = Math.max(rank, 1);
  }
  if (rank === 2) return "medium" as T;
  if (rank === 1) return "low" as T;
  return undefined;
}

function highestDifficulty(
  tasks: readonly TaskNode[],
): WorkerDifficulty | undefined {
  let rank = 0;
  for (const t of tasks) {
    const lastAttemptDiff =
      t.attempts.length > 0
        ? t.attempts[t.attempts.length - 1]?.difficulty
        : undefined;
    const val = lastAttemptDiff ?? t.difficulty;
    if (val === "hard") return "hard";
    if (val === "medium") rank = Math.max(rank, 2);
    else if (val === "easy") rank = Math.max(rank, 1);
  }
  if (rank === 2) return "medium";
  if (rank === 1) return "easy";
  return undefined;
}

async function resetStaleVerifyingTaskLocked(
  host: ControllerHost,
  args: {
    task: TaskNode;
    attemptNum: number;
    staleFromVersion: number;
    expectedIntegrationSha: string;
    summary: string;
    note: string;
  },
): Promise<void> {
  await host.worktree.rollbackWorkerWorktree(
    host.runId,
    args.task.id,
    args.expectedIntegrationSha,
  );
  host.store.transaction(() => {
    resetStaleContractTaskInTx(
      host.store,
      args.task,
      args.attemptNum,
      args.staleFromVersion,
      args.expectedIntegrationSha,
      args.summary,
      args.note,
      nowIso(),
    );
    host.applyRecomputedStates();
  });
  host.appendAudit({
    type: "attempt_recorded",
    taskId: args.task.id,
    attempt: args.attemptNum,
    outcome: "contract_blocked",
    summary: args.summary,
    verifiedIntegrationSha: args.expectedIntegrationSha,
  });
  if (args.task.leaseHeld) {
    host.appendAudit({
      type: "lease_released",
      taskId: args.task.id,
      ownedPaths: [...args.task.ownedPaths],
      reason: "stale_contract_version",
    });
  }
  host.emitStateChange();
}

function formatFinalReviewFailureDiagnostic(
  verdict: VerifierVerdict,
  lenses: readonly ReviewLens[],
): string {
  const lines: string[] = [];
  if (verdict.blockers.length > 0) {
    for (const b of verdict.blockers) {
      const loc = b.line !== undefined ? `${b.path}:${b.line}` : b.path;
      lines.push(
        `- [${b.category}] ${loc}: ${b.description}\n  Required fix: ${b.requiredFix}`,
      );
    }
  }
  if (verdict.escalation) {
    const esc = verdict.escalation;
    const extra = [
      esc.upstreamTaskId ? `upstreamTaskId=${esc.upstreamTaskId}` : "",
      esc.affectedPaths?.length
        ? `affectedPaths=${esc.affectedPaths.join(", ")}`
        : "",
    ]
      .filter(Boolean)
      .join(", ");
    lines.push(
      `- [escalation:${esc.kind}] ${esc.summary}${extra ? ` (${extra})` : ""}`,
    );
  }
  const errorText =
    lines.join("\n") || "Final adversarial review rejected the integrated diff.";
  const lensTag = lenses.length > 0 ? ` (lenses: ${lenses.join(", ")})` : "";
  return `Final adversarial review failed${lensTag}:\n${errorText}`;
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<boolean> {
  if (ms <= 0 || signal.aborted) {
    return Promise.resolve(!signal.aborted);
  }
  return new Promise<boolean>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);
    timer.unref?.();
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Shared post-CAS SQLite commit & pruning routine for both Step 5 integration
 * and split-brain cold-start recovery.
 */
export async function commitIntegratedTask(
  host: ControllerHost,
  args: {
    task: TaskNode;
    attemptNum: number;
    runId: string | undefined;
    contractVersion: number;
    baseIntegrationSha: string;
    attemptBaseSha: string;
    expectedIntegrationSha: string;
    newIntegrationSha: string;
    workerHeadSha: string | undefined;
    summary: string;
    verdict?: VerifierVerdict;
    difficulty?: WorkerDifficulty;
    modelUsed?: string;
    thinkingUsed?: string;
    startedAt: string;
    mode: "live" | "recovery";
  },
): Promise<void> {
  const { task, attemptNum } = args;

  const commit = () => {
    const currentRun = host.requireRun();
    const pinned = host.getPinned();
    const protectedPaths =
      pinned?.protectedPaths ?? currentRun.config.protectedPaths;
    const now = nowIso();

    const result = host.store.transaction(() => {
      host.store.recordAttempt(task.id, {
        attempt: attemptNum,
        runId: args.runId,
        contractVersion: args.contractVersion,
        baseIntegrationSha: args.baseIntegrationSha,
        attemptBaseSha: args.attemptBaseSha,
        verifiedIntegrationSha: args.newIntegrationSha,
        workerHeadSha: args.workerHeadSha,
        outcome: "integrated",
        summary: args.summary,
        verdict: args.verdict,
        ...(args.difficulty !== undefined
          ? { difficulty: args.difficulty }
          : {}),
        ...(args.modelUsed !== undefined ? { modelUsed: args.modelUsed } : {}),
        ...(args.thinkingUsed !== undefined
          ? { thinkingUsed: args.thinkingUsed }
          : {}),
        startedAt: args.startedAt,
        endedAt: now,
      });
      host.store.updateRun({ expectedIntegrationSha: args.newIntegrationSha });
      host.store.updateTask(task.id, {
        status: "integrated",
        leaseHeld: false,
        candidateCommitSha: null,
        activeRunId: null,
        pendingSpawnRequestId: null,
        integratedContractVersion: args.contractVersion,
      });
      const committedCount = host.store.commitAttemptBlackboard(
        task.id,
        attemptNum,
      );
      host.store.setTaskRetryContext(task.id, null);
      if (host.store.getLastEscalatedTaskId() === task.id) {
        host.store.setLastEscalatedTaskId(null);
      }
      const arbitration = arbitrateAttemptProposalsOnIntegrate(
        host.store,
        host.runId,
        task.id,
        attemptNum,
        {
          proposalPolicy: currentRun.config.proposalPolicy,
          maxProposalDepth: currentRun.config.maxProposalDepth,
          maxProposedTasksPerRun: currentRun.config.maxProposedTasksPerRun,
          protectedPaths: [...protectedPaths],
        },
        { caseInsensitive: host.worktree.caseInsensitive },
      );
      host.applyRecomputedStates();
      return { committedCount, arbitration };
    });

    if (pinned) {
      pinned.expectedIntegrationSha = args.newIntegrationSha;
    }
    host.finalizeProposalArbitrationSideEffects(result.arbitration);

    if (args.mode === "live") {
      host.appendAudit({
        type: "integration_advanced",
        taskId: task.id,
        previousSha: args.expectedIntegrationSha,
        newSha: args.newIntegrationSha,
      });
      host.appendAudit({
        type: "attempt_recorded",
        taskId: task.id,
        attempt: attemptNum,
        outcome: "integrated",
        summary: "Integrated cleanly",
        workerHeadSha: args.workerHeadSha,
        verifiedIntegrationSha: args.newIntegrationSha,
      });
      if (result.committedCount > 0) {
        host.appendAudit({
          type: "blackboard_status_changed",
          taskId: task.id,
          attempt: attemptNum,
          from: "provisional",
          to: "committed",
          count: result.committedCount,
        });
      }
      host.appendAudit({
        type: "lease_released",
        taskId: task.id,
        ownedPaths: [...task.ownedPaths],
        reason: "integrated",
      });
      host.appendAudit({
        type: "task_status_changed",
        taskId: task.id,
        from: "verifying",
        to: "integrated",
      });
      host.emitStateChange();
    }
  };

  if (args.mode === "live") {
    await host.withLock(async () => {
      commit();
    });
  } else {
    commit();
  }

  await host.worktree.pruneWorkerWorktree(host.runId, task.id, true);
  await host.worktree.pruneTaskAttemptRefs(host.runId, task.id);

  if (args.mode === "recovery") {
    host.appendAudit({
      type: "recovery_action",
      action: "split_brain_cas_completed",
      taskId: task.id,
      details: args.newIntegrationSha,
    });
  }
}

async function executeVerifyCommands(
  host: ControllerHost,
  args: {
    phase: "per_merge" | "final";
    taskId?: string;
    verifyWt: string;
    run: SwarmRun;
    targetSha: string;
    taskOwnedPaths?: readonly string[];
    commands: readonly string[];
    signal: AbortSignal;
  },
): Promise<
  | { kind: "blocked"; error: string }
  | { kind: "aborted" }
  | { kind: "ran"; result: RunVerifyCommandsResult }
> {
  if (host.isClosed() || args.signal.aborted) {
    return { kind: "aborted" };
  }

  let prov;
  try {
    prov = await host.worktree.provisionWorktreeDeps(
      args.verifyWt,
      args.run.config,
      {
        baseCommit: args.run.baseCommit,
        targetSha: args.targetSha,
        taskOwnedPaths: args.taskOwnedPaths,
        signal: args.signal,
      },
    );
  } catch (err) {
    if (host.isClosed() || args.signal.aborted) {
      return { kind: "aborted" };
    }
    throw err;
  }
  if (host.isClosed() || args.signal.aborted) {
    return { kind: "aborted" };
  }
  if (prov.strategy === "blocked") {
    return {
      kind: "blocked",
      error:
        prov.error ??
        (args.phase === "final"
          ? "Dependency provisioning blocked in verifying_final"
          : "Dependency provisioning blocked in <verifyWt>"),
    };
  }

  const verifyRes = await host.worktree.runVerifyCommands(
    args.verifyWt,
    args.commands,
    { signal: args.signal },
  );

  for (const cmdRes of verifyRes.results) {
    host.appendAudit({
      type: "verify_command_finished",
      phase: args.phase,
      ...(args.taskId !== undefined ? { taskId: args.taskId } : {}),
      command: cmdRes.command,
      exitCode: cmdRes.exitCode,
      durationMs: cmdRes.durationMs,
      outputSnippet: (cmdRes.stderr || cmdRes.stdout).slice(0, 2000),
      dirtyPaths:
        verifyRes.dirtyPaths.length > 0 ? verifyRes.dirtyPaths : undefined,
    });
  }

  if (host.isClosed() || args.signal.aborted) {
    return { kind: "aborted" };
  }

  return { kind: "ran", result: verifyRes };
}

export async function runMergeLane(
  host: ControllerHost,
  taskId: string,
): Promise<void> {
  const startSnap = await host.withLock(async () => {
    const run = host.requireRun();
    const task = host.store.getTask(taskId);
    if (!task || task.status !== "verifying") return null;
    const allTasks = host.store.listTasks();
    const contractsMarkdown = verifyPinnedContractsLocked(host);
    const attemptNum = nextAttemptNumber(task);
    const events = host.store.readEvents({ resilient: true });
    let spawnedEvent:
      | Extract<import("../types.ts").TroopEvent, { type: "worker_spawned" }>
      | undefined;
    for (let i = events.length - 1; i >= 0; i--) {
      const ev = events[i];
      if (
        ev?.type === "worker_spawned" &&
        ev.taskId === task.id &&
        ev.attempt === attemptNum &&
        (!task.activeRunId || ev.runnerRunId === task.activeRunId)
      ) {
        spawnedEvent = ev;
        break;
      }
    }
    return {
      run,
      task,
      allTasks,
      contractsMarkdown,
      spawnedEvent,
      verifySignal: host.getVerifyAbortSignal(),
    };
  });
  if (!startSnap) return;

  const {
    run,
    task,
    allTasks,
    contractsMarkdown: initialContractsMarkdown,
    spawnedEvent,
    verifySignal,
  } = startSnap;
  const pinned = host.getPinned();
  const expectedIntegrationSha =
    pinned?.expectedIntegrationSha ?? run.expectedIntegrationSha;
  const protectedPaths = pinned?.protectedPaths ?? run.config.protectedPaths;
  const attemptNum = nextAttemptNumber(task);
  const attemptBaseSha = task.attemptBaseSha ?? expectedIntegrationSha;

  // Prefer the actual routing persisted on `worker_spawned` so mid-flight
  // steering/DAG mutations never skew recorded attempt telemetry or review gates.
  const attemptRouting =
    spawnedEvent?.difficulty !== undefined
      ? {
          difficulty: spawnedEvent.difficulty,
          escalatedFrom: spawnedEvent.escalatedFrom,
          model: spawnedEvent.model,
          thinking: spawnedEvent.thinking,
          usedDowngradedTier: computeUsedDowngradedTier(
            run.config,
            spawnedEvent.difficulty,
            spawnedEvent.model !== undefined || spawnedEvent.thinking !== undefined
              ? {
                  ...(spawnedEvent.model !== undefined
                    ? { model: spawnedEvent.model }
                    : {}),
                  ...(spawnedEvent.thinking !== undefined
                    ? { thinking: spawnedEvent.thinking }
                    : {}),
                }
              : undefined,
          ),
        }
      : resolveWorkerRoutingForAttempt({
          config: run.config,
          task,
          allTasks,
          contractsMarkdown: initialContractsMarkdown,
          contractVersion: task.activeContractVersion ?? run.contractVersion,
          repoMemory: readRepoMemory(host.repoRoot),
          attempts: task.attempts,
          retryResetAttempt: task.retryResetAttempt,
          caseInsensitive: host.worktree.caseInsensitive,
        });
  const meta: ActiveWorkerMeta = {
    taskId: task.id,
    attempt: attemptNum,
    requestId: task.pendingSpawnRequestId ?? `merge-${task.id}-${attemptNum}`,
    runnerRunId: task.activeRunId,
    startedAt: spawnedEvent?.timestamp ?? nowIso(),
    baseIntegrationSha: expectedIntegrationSha,
    attemptBaseSha,
    contractVersion: task.activeContractVersion ?? run.contractVersion,
    difficulty: attemptRouting.difficulty,
    ...(attemptRouting.escalatedFrom !== undefined
      ? { escalatedFrom: attemptRouting.escalatedFrom }
      : {}),
    ...(attemptRouting.model !== undefined
      ? { modelUsed: attemptRouting.model }
      : {}),
    ...(attemptRouting.thinking !== undefined
      ? { thinkingUsed: attemptRouting.thinking }
      : {}),
    usedDowngradedTier: attemptRouting.usedDowngradedTier,
  };

  const verifyResetConfig = getVerifyResetConfig(run, pinned);
  const resetVerifyClean = async () => {
    await host.worktree.resetVerifyWorktree(
      host.runId,
      expectedIntegrationSha,
      verifyResetConfig,
      { baseCommit: run.baseCommit },
    );
  };

  const bounceVerifyingTask = async (
    outcome: Exclude<
      AttemptOutcome,
      "integrated" | "interrupted" | "contract_blocked"
    >,
    summary: string,
    opts: WorkerBounceOptions,
  ): Promise<void> => {
    await host.withLock(async () => {
      const live = host.store.getTask(task.id);
      if (!live || live.status !== "verifying") return;
      await recordWorkerBounceLocked(
        host,
        live,
        meta,
        outcome,
        summary,
        task.activeRunId,
        {
          verifiedIntegrationSha: expectedIntegrationSha,
          keepWorktreeOnFailure: true,
          ...opts,
        },
      );
      host.emitStateChange();
    });
  };

  // Record steering note count at verification entry so mid-verify steering
  // re-queues cleanly at Step 5 instead of integrating stale code.
  const initialSteeringNotesCount = task.steeringNotes?.length ?? 0;

  // Stale-contract defense-in-depth check before Step 0.
  if (
    task.activeContractVersion !== undefined &&
    task.activeContractVersion < run.contractVersion
  ) {
    await host.withLock(async () => {
      await resetStaleVerifyingTaskLocked(host, {
        task,
        attemptNum,
        staleFromVersion: meta.contractVersion,
        expectedIntegrationSha,
        summary: `Stale contractVersion v${task.activeContractVersion} < v${run.contractVersion}`,
        note: `Contract amended to v${run.contractVersion}; prior work under v${task.activeContractVersion} was reset cleanly.`,
      });
    });
    return;
  }

  // ---- Step 0: Worker Snapshot & No-op Guard ----
  const priorRetry = selectRetryFailureContext(task, run.contractVersion);
  const lastFailedAttempt =
    priorRetry.kind === "failed_attempt" ? priorRetry.attempt : undefined;

  const snap = await host.worktree.snapshotWorkerWorktree({
    runId: host.runId,
    taskId: task.id,
    attemptBaseSha,
    expectedIntegrationSha,
    contractVersion: run.contractVersion,
    lastFailedAttempt: lastFailedAttempt
      ? {
          attemptBaseSha: lastFailedAttempt.attemptBaseSha,
          verifiedIntegrationSha: lastFailedAttempt.verifiedIntegrationSha,
          contractVersion: lastFailedAttempt.contractVersion,
        }
      : undefined,
  });

  if (!snap.ok) {
    await bounceVerifyingTask("worker_error", snap.summary, {
      workerHeadSha: snap.workerHeadSha,
      rollbackTargetSha: attemptBaseSha,
    });
    return;
  }

  if (!snap.hasDiff) {
    await bounceVerifyingTask(
      "worker_error",
      "Worker produced an empty diff relative to integration merge-base",
      {
        workerHeadSha: snap.workerHeadSha,
        rollbackTargetSha: attemptBaseSha,
      },
    );
    return;
  }

  // ---- Step 1: Strict Scope Check ----
  const scope = await host.worktree.checkScope(
    snap.mergeBaseSha,
    snap.workerHeadSha,
    task.ownedPaths,
    protectedPaths,
  );

  if (!scope.ok) {
    const ref = await host.worktree.pinAttemptRef(
      host.runId,
      task.id,
      attemptNum,
      snap.workerHeadSha,
    );
    const summary = scope.violations
      .map((v) => `${v.path} (${v.reason}): ${v.detail}`)
      .join("\n");
    await bounceVerifyingTask("scope_violation", summary, {
      workerHeadSha: snap.workerHeadSha,
      rollbackTargetSha: attemptBaseSha,
      retryContext: {
        attemptRef: ref,
        violatingPaths: scope.violations.map((v) => v.path),
      },
    });
    return;
  }

  // ---- Step 2: Candidate Squash Merge in <verifyWt> ----
  const cand = await host.worktree.createCandidateCommit({
    runId: host.runId,
    taskId: task.id,
    workerHeadSha: snap.workerHeadSha,
    expectedIntegrationSha,
    ownedPaths: task.ownedPaths,
    protectedPaths,
    config: verifyResetConfig,
    baseCommit: run.baseCommit,
  });

  if (cand.status === "conflict") {
    const ref = await host.worktree.pinAttemptRef(
      host.runId,
      task.id,
      attemptNum,
      snap.workerHeadSha,
    );
    await bounceVerifyingTask("rebase_conflict", cand.summary, {
      workerHeadSha: snap.workerHeadSha,
      rollbackTargetSha: expectedIntegrationSha,
      updateAttemptBaseSha: expectedIntegrationSha,
      retryContext: {
        attemptRef: ref,
        conflictingPaths: cand.conflictingPaths,
        conflictDiff: cand.summary,
      },
    });
    return;
  }

  if (cand.status === "empty") {
    await bounceVerifyingTask("worker_error", cand.summary, {
      workerHeadSha: snap.workerHeadSha,
      rollbackTargetSha: attemptBaseSha,
    });
    return;
  }

  if (cand.status === "scope_violation") {
    const ref = await host.worktree.pinAttemptRef(
      host.runId,
      task.id,
      attemptNum,
      snap.workerHeadSha,
    );
    await bounceVerifyingTask("scope_violation", cand.summary, {
      workerHeadSha: snap.workerHeadSha,
      rollbackTargetSha: attemptBaseSha,
      retryContext: {
        attemptRef: ref,
        violatingPaths: cand.violations.map((v) => v.path),
      },
    });
    return;
  }

  const { candidateCommitSha, diffText } = cand;
  const verifyWt = host.worktree.verifyWorktreePath(host.runId);

  // ---- Step 3: Deterministic Per-Merge Checks ----
  const pinnedFlags = pinned?.taskFlags.get(task.id);
  const taskVerifyCmds = pinnedFlags?.verifyCommands ?? task.verifyCommands ?? [];
  const skipPerMerge =
    pinnedFlags?.skipPerMergeVerify ?? Boolean(task.skipPerMergeVerify);
  const perMergeCmds = skipPerMerge
    ? []
    : (pinned?.perMergeVerifyCommands ?? run.config.perMergeVerifyCommands);
  const allStep3Cmds = [...taskVerifyCmds, ...perMergeCmds];
  let passedStep3VerifyCommands: PassedVerifyCommandSummary[] = [];

  if (allStep3Cmds.length > 0) {
    const execRes = await executeVerifyCommands(host, {
      phase: "per_merge",
      taskId: task.id,
      verifyWt,
      run,
      targetSha: candidateCommitSha,
      taskOwnedPaths: task.ownedPaths,
      commands: allStep3Cmds,
      signal: verifySignal,
    });

    if (execRes.kind === "blocked") {
      await resetVerifyClean();
      await host.withLock(async () => {
        if (host.isClosed()) return;
        const live = host.store.getTask(task.id);
        if (live && live.status === "verifying") {
          host.store.updateTask(task.id, {
            status: "queued_for_merge",
            candidateCommitSha: null,
          });
          host.appendAudit({
            type: "task_status_changed",
            taskId: task.id,
            from: "verifying",
            to: "queued_for_merge",
            reason: "Step 3 dependency provisioning blocked",
          });
        }
        const msg = execRes.error.includes("Ensure repository dependencies")
          ? `Task "${task.id}" (Step 3 verify): ${execRes.error}`
          : `Task "${task.id}" (Step 3 verify): ${execRes.error}. Fix repository dependency setup and resume to continue.`;
        host.setLastDiagnostic(msg);
        host.appendAudit({
          type: "error",
          scope: "worktree_setup",
          taskId: task.id,
          message: msg,
        });
        host.initiateDrainPauseLocked("setup_required", msg);
        host.emitStateChange();
      });
      return;
    }
    if (execRes.kind === "aborted") {
      await resetVerifyClean();
      await host.withLock(async () => {
        if (host.isClosed()) return;
        const live = host.store.getTask(task.id);
        if (!live || live.status !== "verifying") return;
        host.store.updateTask(task.id, {
          status: "queued_for_merge",
          candidateCommitSha: null,
        });
        host.appendAudit({
          type: "task_status_changed",
          taskId: task.id,
          from: "verifying",
          to: "queued_for_merge",
          reason: "Step 3 verification aborted",
        });
        host.emitStateChange();
      });
      return;
    }

    const verifyRes = execRes.result;
    if (!verifyRes.ok) {
      const failedCmd = verifyRes.failedCommand;
      const output = failedCmd
        ? [failedCmd.stdout.trim(), failedCmd.stderr.trim()]
            .filter(Boolean)
            .join("\n")
        : `Verification left unexpected dirty paths: ${verifyRes.dirtyPaths.join(", ")}`;

      const missingBinary = detectVerifyMissingBinaryError(failedCmd);
      if (missingBinary && failedCmd) {
        await resetVerifyClean();
        await host.withLock(async () => {
          if (host.isClosed()) return;
          const live = host.store.getTask(task.id);
          if (live && live.status === "verifying") {
            host.store.updateTask(task.id, {
              status: "queued_for_merge",
              candidateCommitSha: null,
            });
            host.appendAudit({
              type: "task_status_changed",
              taskId: task.id,
              from: "verifying",
              to: "queued_for_merge",
              reason: `Step 3 verification missing binary/runtime environment (${missingBinary.reason})`,
            });
          }
          const detailSuffix = output ? `:\n${output}\n` : ". ";
          const msg = `Task "${task.id}" (Step 3 verify): verification command "${failedCmd.command}" failed due to missing binary or runtime environment (${missingBinary.reason}, exit ${failedCmd.exitCode})${detailSuffix}Install missing dependencies/tools, ensure PATH or worktreeSetupCommand is configured, and resume to continue.`;
          host.setLastDiagnostic(msg);
          host.appendAudit({
            type: "error",
            scope: "worktree_setup",
            taskId: task.id,
            message: msg,
          });
          host.initiateDrainPauseLocked("setup_required", msg);
          host.emitStateChange();
        });
        return;
      }

      const summary = failedCmd
        ? `Command "${failedCmd.command}" failed (exit ${failedCmd.exitCode}):\n${output}`
        : output;

      await host.worktree.rollbackWorkerWorktree(
        host.runId,
        task.id,
        candidateCommitSha,
      );
      await resetVerifyClean();
      await bounceVerifyingTask("verify_cmd_failed", summary, {
        workerHeadSha: snap.workerHeadSha,
        updateAttemptBaseSha: candidateCommitSha,
        retryContext: {
          failedCommand: failedCmd?.command,
          exitCode: failedCmd?.exitCode,
          commandOutput: output,
          dirtyPaths: verifyRes.dirtyPaths,
          diffSummary: diffText.slice(0, 4000),
        },
      });
      return;
    }

    passedStep3VerifyCommands = summarizePassedVerifyCommands(verifyRes);
  }

  // ---- Step 4: Adaptive Per-Task Adversarial Review ----
  const effectivePolicy = resolveEffectiveVerifierPolicy(run.config);
  const taskSkipVerifier =
    pinnedFlags?.skipVerifier ?? Boolean(task.skipVerifier);

  const gateSnap = await host.withLock(async () => {
    const liveRun = host.requireRun();
    const liveTask = host.store.getTask(task.id) ?? task;
    const pendingProposalsCount = host.store.listProposals({
      status: "pending",
      taskId: task.id,
      attempt: attemptNum,
    }).length;
    const contractsMarkdown =
      effectivePolicy === "off" || taskSkipVerifier
        ? undefined
        : verifyPinnedContractsLocked(host);
    return { liveRun, liveTask, pendingProposalsCount, contractsMarkdown };
  });

  const gateDecision = evaluatePerTaskReviewGate({
    policy: effectivePolicy,
    taskSkipVerifier,
    taskSkipPerMergeVerify: skipPerMerge,
    finalAdversarialReviewEnabled: Boolean(
      gateSnap.liveRun.config.finalAdversarialReview,
    ),
    taskRisk: gateSnap.liveTask.risk,
    taskComplexity: gateSnap.liveTask.complexity,
    taskDifficulty: attemptRouting.difficulty,
    usedDowngradedTier: attemptRouting.usedDowngradedTier,
    taskOwnedPaths: gateSnap.liveTask.ownedPaths,
    taskAcceptanceCriteria: gateSnap.liveTask.acceptanceCriteria,
    perMergeVerifyCommandsRan: allStep3Cmds.length,
    priorFailedAttemptCount: countFailedAttempts(gateSnap.liveTask),
    steeringNotesCount: gateSnap.liveTask.steeringNotes?.length ?? 0,
    contractVersion: gateSnap.liveRun.contractVersion,
    pendingProposalsCount: gateSnap.pendingProposalsCount,
    diffText,
    contractsMarkdown: gateSnap.contractsMarkdown,
  });

  let finalVerdict: VerifierVerdict | undefined;

  if (!gateDecision.shouldReview) {
    host.appendAudit({
      type: "verifier_skipped",
      taskId: task.id,
      attempt: attemptNum,
      policy: effectivePolicy,
      reasons: gateDecision.reasons,
    });
  } else {
    const reviewOutcome = await runFreshVerifierStep(host, {
      task: gateSnap.liveTask,
      attemptNum,
      verifyWt,
      diffText,
      reviewLenses: gateDecision.lenses,
      passedVerifyCommands: passedStep3VerifyCommands,
      stepAbortSignal: verifySignal,
    });

    if (reviewOutcome.kind === "return_to_queue_and_pause") {
      await resetVerifyClean();
      await host.withLock(async () => {
        if (host.isClosed()) return;
        const live = host.store.getTask(task.id);
        if (!live || live.status !== "verifying") return;
        host.store.updateTask(task.id, {
          status: "queued_for_merge",
          candidateCommitSha: null,
        });
        host.appendAudit({
          type: "task_status_changed",
          taskId: task.id,
          from: "verifying",
          to: "queued_for_merge",
          reason: reviewOutcome.diagnostic,
        });
        if (reviewOutcome.pauseReason === "verifier_escalation") {
          host.store.setLastEscalatedTaskId(task.id);
          if (reviewOutcome.escalation) {
            host.recordLastEscalation({
              taskId: task.id,
              summary: reviewOutcome.escalation.summary,
            });
          }
        }
        if (reviewOutcome.diagnostic) {
          host.setLastDiagnostic(reviewOutcome.diagnostic);
        }
        if (!isRunTerminal(host.requireRun().status)) {
          host.initiateDrainPauseLocked(
            reviewOutcome.pauseReason,
            reviewOutcome.diagnostic,
          );
        }
        host.emitStateChange();
      });
      return;
    }

    if (reviewOutcome.kind === "rejected") {
      await host.worktree.rollbackWorkerWorktree(
        host.runId,
        task.id,
        candidateCommitSha,
      );
      await resetVerifyClean();
      const summary = reviewOutcome.verdict.blockers
        .map((b) => `[${b.category}] ${b.path}: ${b.description}`)
        .join("\n");
      await bounceVerifyingTask("verifier_rejected", summary, {
        workerHeadSha: snap.workerHeadSha,
        verdict: reviewOutcome.verdict,
        updateAttemptBaseSha: candidateCommitSha,
        retryContext: { diffSummary: diffText.slice(0, 4000) },
      });
      return;
    }

    finalVerdict = reviewOutcome.verdict;
  }

  // ---- Step 5: Atomic CAS Integration ----
  const step5Check = await host.withLock<{
    disposition: "proceed" | "aborted" | "stale_contract" | "steered" | "skip";
    effectiveContractVersion?: number;
    liveContractVersion?: number;
  }>(async () => {
    if (host.isClosed()) {
      return { disposition: "skip" };
    }
    const liveRun = host.requireRun();
    const live = host.store.getTask(task.id);
    if (!live || live.status !== "verifying") {
      return { disposition: "skip" };
    }
    if (verifySignal.aborted || isRunTerminal(liveRun.status)) {
      return { disposition: "aborted" };
    }
    if ((live.steeringNotes?.length ?? 0) > initialSteeringNotesCount) {
      return { disposition: "steered" };
    }
    const effectiveContractVersion =
      live.activeContractVersion ?? meta.contractVersion;
    if (effectiveContractVersion < liveRun.contractVersion) {
      return {
        disposition: "stale_contract",
        effectiveContractVersion,
        liveContractVersion: liveRun.contractVersion,
      };
    }
    host.store.updateTask(task.id, { candidateCommitSha });
    return { disposition: "proceed", effectiveContractVersion };
  });

  if (step5Check.disposition !== "proceed") {
    if (!host.isClosed()) {
      await resetVerifyClean();
    }
    if (step5Check.disposition === "steered") {
      await host.worktree.rollbackWorkerWorktree(
        host.runId,
        task.id,
        attemptBaseSha,
      );
      await host.withLock(async () => {
        if (host.isClosed()) return;
        const liveRun = host.requireRun();
        const live = host.store.getTask(task.id);
        if (!live || live.status !== "verifying") return;
        if (isRunTerminal(liveRun.status)) return;
        host.store.transaction(() => {
          host.store.discardAttemptBlackboard(task.id, attemptNum, false);
          host.store.discardAttemptProposals(
            task.id,
            attemptNum,
            "Steered during verification",
          );
          host.store.updateTask(task.id, {
            status: "ready",
            candidateCommitSha: null,
            activeRunId: null,
            pendingSpawnRequestId: null,
            leaseHeld: false,
          });
          host.applyRecomputedStates();
        });
        host.appendAudit({
          type: "task_status_changed",
          taskId: task.id,
          from: "verifying",
          to: "ready",
          reason: "Operator steering arrived during verification; re-queued cleanly",
        });
        host.emitStateChange();
      });
      return;
    }
    if (step5Check.disposition === "stale_contract") {
      await host.withLock(async () => {
        if (host.isClosed()) return;
        const liveRun = host.requireRun();
        const live = host.store.getTask(task.id);
        if (!live || live.status !== "verifying") return;
        if (isRunTerminal(liveRun.status)) return;
        const staleFromVersion =
          step5Check.effectiveContractVersion ?? meta.contractVersion;
        const liveVersion =
          step5Check.liveContractVersion ?? liveRun.contractVersion;
        await resetStaleVerifyingTaskLocked(host, {
          task: live,
          attemptNum,
          staleFromVersion,
          expectedIntegrationSha,
          summary: `Stale contractVersion v${staleFromVersion} < v${liveVersion} at Step 5 commit`,
          note: `Contract amended to v${liveVersion}; prior work under v${staleFromVersion} was reset cleanly before integration.`,
        });
      });
      return;
    }
    if (step5Check.disposition === "aborted") {
      await host.withLock(async () => {
        if (host.isClosed()) return;
        const liveRun = host.requireRun();
        const live = host.store.getTask(task.id);
        if (!live || live.status !== "verifying") return;
        if (isRunTerminal(liveRun.status)) return;
        host.store.updateTask(task.id, {
          status: "queued_for_merge",
          candidateCommitSha: null,
        });
        host.appendAudit({
          type: "task_status_changed",
          taskId: task.id,
          from: "verifying",
          to: "queued_for_merge",
          reason: "Step 5 integration aborted before CAS",
        });
        host.emitStateChange();
      });
    }
    return;
  }

  const cas = await host.worktree.advanceIntegrationRefCas(
    host.runId,
    candidateCommitSha,
    expectedIntegrationSha,
  );
  if (!cas.ok) {
    await resetVerifyClean();
    await host.withLock(async () => {
      const live = host.store.getTask(task.id);
      if (live && live.status === "verifying") {
        host.store.updateTask(task.id, {
          status: "queued_for_merge",
          candidateCommitSha: null,
        });
      }
      const errMsg =
        cas.error ?? "Integration ref diverged unexpectedly during CAS";
      host.setLastDiagnostic(errMsg);
      host.appendAudit({
        type: "error",
        scope: "cas_integration",
        taskId: task.id,
        message: errMsg,
      });
      host.initiateDrainPauseLocked("integrity_error", errMsg);
      host.emitStateChange();
    });
    return;
  }

  await commitIntegratedTask(host, {
    task,
    attemptNum,
    runId: task.activeRunId,
    contractVersion: step5Check.effectiveContractVersion ?? meta.contractVersion,
    baseIntegrationSha: meta.baseIntegrationSha,
    attemptBaseSha,
    expectedIntegrationSha,
    newIntegrationSha: candidateCommitSha,
    workerHeadSha: snap.workerHeadSha,
    summary: "Integrated cleanly onto integration branch",
    verdict: finalVerdict,
    difficulty: meta.difficulty,
    modelUsed: meta.modelUsed,
    thinkingUsed: meta.thinkingUsed,
    startedAt: meta.startedAt,
    mode: "live",
  });
}

type VerifierLoopOutcome =
  | { kind: "verdict"; verdict: VerifierVerdict; retry: number }
  | { kind: "aborted"; diagnostic: string }
  | { kind: "ceiling_blocked"; pauseReason: PauseReason; diagnostic: string }
  | { kind: "verifier_error"; diagnostic: string };

async function runVerifierRetryLoop<TContext>(
  host: ControllerHost,
  spec: {
    verifyWt: string;
    stepAbortSignal: AbortSignal;
    labelPrefix: string;
    isInterrupted: () => boolean;
    isRunEligibleLocked?: (run: SwarmRun) => boolean;
    loadContextLocked: (run: SwarmRun) => TContext;
    buildPrompt: (ctx: TContext, schemaFeedback: string | undefined) => string;
    nodeId: (retry: number) => string;
    spawnLabel: (retry: number) => string;
    validateOutput: (
      raw: unknown,
    ) =>
      | { ok: true; value: VerifierVerdict }
      | { ok: false; errors: string[] };
    recordErrorAndCheckCircuit?: (
      kind: "spawn" | "schema",
      detail: string,
    ) => string | null;
    onCleanFirstAttempt?: () => void;
    checkInterruptedAfterSpawn?: boolean;
  },
): Promise<VerifierLoopOutcome> {
  const maxRetries = Math.min(
    2,
    Math.max(0, host.requireRun().config.maxVerifierRetries),
  );
  const baseBackoffMs = host.getVerifierRetryBackoffMs();
  let schemaFeedback: string | undefined;
  let forceStructuredOutputOnlyTurn = false;

  const waitRetryBackoff = async (retry: number): Promise<boolean> => {
    const backoffMs = Math.min(
      MAX_VERIFIER_BACKOFF_MS,
      baseBackoffMs * 2 ** retry,
    );
    const okToContinue = await sleepAbortable(backoffMs, spec.stepAbortSignal);
    return okToContinue && !spec.isInterrupted();
  };

  for (let retry = 0; retry <= maxRetries; retry++) {
    if (spec.isInterrupted()) {
      return {
        kind: "aborted",
        diagnostic: `${spec.labelPrefix} interrupted`,
      };
    }

    const preCheck = await host.withLock(async () => {
      const currentRun = host.requireRun();
      if (spec.isRunEligibleLocked && !spec.isRunEligibleLocked(currentRun)) {
        return { aborted: true as const };
      }
      const ceiling = checkCeilingsLocked(currentRun);
      if (ceiling) {
        return {
          aborted: false as const,
          blocked: ceiling as PauseReason,
          effectiveMaxSpawns: currentRun.config.maxTotalSpawns,
        };
      }
      const ctx = spec.loadContextLocked(currentRun);
      host.store.addBudgetUsage(undefined, true);
      return {
        aborted: false as const,
        blocked: null,
        run: currentRun,
        ctx,
      };
    });

    if (preCheck.aborted) {
      return { kind: "aborted", diagnostic: `${spec.labelPrefix} interrupted` };
    }
    if (preCheck.blocked) {
      return {
        kind: "ceiling_blocked",
        pauseReason: preCheck.blocked,
        diagnostic:
          preCheck.blocked === "budget_exceeded"
            ? `Budget ceiling reached before spawning ${spec.labelPrefix}`
            : `Spawn ceiling reached before spawning ${spec.labelPrefix}${preCheck.effectiveMaxSpawns !== undefined ? ` (cap: ${preCheck.effectiveMaxSpawns})` : ""}`,
      };
    }

    const prompt = spec.buildPrompt(preCheck.ctx!, schemaFeedback);
    const roleModel = preCheck.run!.config.roleModels?.["troop-verifier"];
    const verifierToolBudget = forceStructuredOutputOnlyTurn
      ? { hard: 1, block: "*" as const }
      : toDelegationToolBudget(preCheck.run!.config.verifierToolBudget);
    const event = await host.sessions.runDelegation(
      {
        ownerRunId: host.runId,
        nodeId: spec.nodeId(retry),
        requestId: randomUUID(),
        agent: "troop-verifier",
        task: prompt,
        cwd: spec.verifyWt,
        context: "fresh",
        label: spec.spawnLabel(retry),
        model: roleModel?.model,
        thinking: roleModel?.thinking,
        ...(preCheck.run!.config.subagentTimeoutMs !== undefined
          ? { timeoutMs: preCheck.run!.config.subagentTimeoutMs }
          : {}),
        outputSchema: VERIFIER_VERDICT_JSON_SCHEMA,
        ...(verifierToolBudget !== undefined
          ? { toolBudget: verifierToolBudget }
          : {}),
      },
      { signal: spec.stepAbortSignal },
    );

    if (event.usage && !host.isClosed()) {
      await host.withLock(async () => {
        if (host.isClosed()) return;
        const totalBudget = host.store.addBudgetUsage(event.usage, false);
        host.appendAudit({
          type: "budget_updated",
          role: "troop-verifier",
          runnerRunId: event.runId,
          usage: event.usage!,
          totalBudget,
        });
      });
    }

    if (spec.checkInterruptedAfterSpawn && spec.isInterrupted()) {
      return { kind: "aborted", diagnostic: `${spec.labelPrefix} interrupted` };
    }

    if (event.type !== "completed") {
      if (spec.isInterrupted()) {
        return {
          kind: "aborted",
          diagnostic: `${spec.labelPrefix} stopped: ${event.error ?? event.type}`,
        };
      }
      const errText = event.error ?? "unknown error";
      const circuitDiag = spec.recordErrorAndCheckCircuit?.("spawn", errText);
      if (circuitDiag) {
        return { kind: "verifier_error", diagnostic: circuitDiag };
      }
      const hitToolBudget = /tool\s*budget|max\s*tool/i.test(errText);
      forceStructuredOutputOnlyTurn = hitToolBudget;
      schemaFeedback = hitToolBudget
        ? `Previous verifier attempt exhausted tool budget (${errText}). Do NOT call tools; emit ONLY the final VerifierVerdict JSON structured_output immediately.`
        : `Verifier run ended with "${event.type}": ${errText}`;
      if (retry < maxRetries) {
        if (!(await waitRetryBackoff(retry))) {
          return {
            kind: "aborted",
            diagnostic: `${spec.labelPrefix} interrupted during retry backoff`,
          };
        }
        continue;
      }
      return {
        kind: "verifier_error",
        diagnostic: `${spec.labelPrefix} failed after ${retry + 1} attempt(s): ${schemaFeedback}`,
      };
    }

    const validated = spec.validateOutput(event.structuredOutput);
    if (!validated.ok) {
      schemaFeedback = validated.errors.join("\n");
      const circuitDiag = spec.recordErrorAndCheckCircuit?.(
        "schema",
        schemaFeedback,
      );
      if (circuitDiag) {
        return { kind: "verifier_error", diagnostic: circuitDiag };
      }
      if (retry < maxRetries) {
        if (!(await waitRetryBackoff(retry))) {
          return {
            kind: "aborted",
            diagnostic: `${spec.labelPrefix} interrupted during retry backoff`,
          };
        }
        continue;
      }
      return {
        kind: "verifier_error",
        diagnostic: `${spec.labelPrefix} returned invalid VerifierVerdict after ${retry + 1} attempt(s):\n${schemaFeedback}`,
      };
    }

    if (spec.checkInterruptedAfterSpawn && spec.isInterrupted()) {
      return { kind: "aborted", diagnostic: `${spec.labelPrefix} interrupted` };
    }

    if (retry === 0) {
      spec.onCleanFirstAttempt?.();
    }
    return { kind: "verdict", verdict: validated.value, retry };
  }

  return {
    kind: "verifier_error",
    diagnostic: `${spec.labelPrefix} exhausted retries`,
  };
}

function formatEscalationDetail(
  header: string,
  esc: VerifierEscalation,
): string {
  return [
    `${header} (${esc.kind}): ${esc.summary}`,
    esc.upstreamTaskId ? `Upstream task: ${esc.upstreamTaskId}` : "",
    esc.affectedPaths?.length
      ? `Affected paths: ${esc.affectedPaths.join(", ")}`
      : "",
  ]
    .filter(Boolean)
    .join("\n");
}

async function runFreshVerifierStep(
  host: ControllerHost,
  args: {
    task: TaskNode;
    attemptNum: number;
    verifyWt: string;
    diffText: string;
    reviewLenses: readonly ReviewLens[];
    passedVerifyCommands?: readonly PassedVerifyCommandSummary[];
    stepAbortSignal: AbortSignal;
  },
): Promise<
  | { kind: "passed"; verdict: VerifierVerdict }
  | { kind: "rejected"; verdict: VerifierVerdict }
  | {
      kind: "return_to_queue_and_pause";
      pauseReason: PauseReason;
      diagnostic: string;
      escalation?: VerifierEscalation;
    }
> {
  const {
    task,
    attemptNum,
    verifyWt,
    diffText,
    reviewLenses,
    passedVerifyCommands,
    stepAbortSignal,
  } = args;
  const priorRejected = [...task.attempts]
    .reverse()
    .find((a) => a.outcome === "verifier_rejected" && a.verdict)?.verdict;

  const isInterrupted = () =>
    host.isClosed() ||
    stepAbortSignal.aborted ||
    host.getPendingDrainPauseReason() !== null ||
    isRunTerminal(host.requireRun().status);

  const outcome = await runVerifierRetryLoop(host, {
    verifyWt,
    stepAbortSignal,
    labelPrefix: `troop-verifier for task "${task.id}"`,
    isInterrupted,
    loadContextLocked: (currentRun) => ({
      run: currentRun,
      contractsMarkdown: verifyPinnedContractsLocked(host),
      allTasks: host.store.listTasks(),
      blackboardEntries: host.store.readBlackboard({
        callerTaskId: task.id,
        callerAttempt: attemptNum,
      }),
      pendingProposals: host.store.listProposals({
        status: "pending",
        taskId: task.id,
        attempt: attemptNum,
      }),
    }),
    buildPrompt: (ctx, schemaFeedback) =>
      buildVerifierPrompt({
        run: ctx.run,
        task,
        contractsMarkdown: ctx.contractsMarkdown,
        allTasks: ctx.allTasks,
        blackboardEntries: ctx.blackboardEntries,
        diffText,
        subdirPrefix: host.worktree.subdirPrefix,
        priorVerdict: priorRejected,
        schemaFeedback,
        pendingProposals: ctx.pendingProposals,
        reviewLenses,
        passedVerifyCommands,
      }),
    nodeId: (retry) => `${task.id}:verify:${attemptNum}:${retry}`,
    spawnLabel: (retry) => formatVerifierSpawnLabel(task.id, attemptNum, retry),
    validateOutput: (raw) =>
      validateVerifierVerdict(raw, task.ownedPaths, {
        caseInsensitive: host.worktree.caseInsensitive,
      }),
    recordErrorAndCheckCircuit: (kind, detail) => {
      const distinctErrTasks = host.recordVerifierErrorTask(task.id);
      if (distinctErrTasks < 2) return null;
      return kind === "spawn"
        ? `troop-verifier failed consecutively across ${distinctErrTasks} distinct tasks (latest "${task.id}"): ${detail}`
        : `troop-verifier returned invalid VerifierVerdict consecutively across ${distinctErrTasks} distinct tasks (latest "${task.id}"):\n${detail}`;
    },
    onCleanFirstAttempt: () => host.clearVerifierErrorTasks(),
  });

  if (outcome.kind === "aborted") {
    return {
      kind: "return_to_queue_and_pause",
      pauseReason: host.getPendingDrainPauseReason() ?? "user",
      diagnostic: outcome.diagnostic,
    };
  }
  if (outcome.kind === "ceiling_blocked") {
    return {
      kind: "return_to_queue_and_pause",
      pauseReason: outcome.pauseReason,
      diagnostic: outcome.diagnostic,
    };
  }
  if (outcome.kind === "verifier_error") {
    return {
      kind: "return_to_queue_and_pause",
      pauseReason: "verifier_error",
      diagnostic: outcome.diagnostic,
    };
  }

  const { verdict, retry } = outcome;
  host.appendAudit({
    type: "verifier_verdict",
    taskId: task.id,
    attempt: attemptNum,
    verdict,
    lenses: [...reviewLenses],
    verifierRetry: retry,
  });

  if (verdict.pass) {
    return { kind: "passed", verdict };
  }

  if (verdict.escalation) {
    const esc = verdict.escalation;
    const pauseReason: PauseReason =
      esc.kind === "contract_gap"
        ? "contract_amendment"
        : "verifier_escalation";
    const detail = formatEscalationDetail(
      `Verifier escalated task "${task.id}"`,
      esc,
    );

    await host.withLock(async () => {
      host.store.postBlackboardEntry({
        taskId: "controller",
        kind: "warning",
        summary: detail.slice(0, 2000),
        paths: esc.affectedPaths,
      });
    });

    return {
      kind: "return_to_queue_and_pause",
      pauseReason,
      diagnostic: detail,
      escalation: esc,
    };
  }

  return { kind: "rejected", verdict };
}

async function runFinalVerifierStep(
  host: ControllerHost,
  args: {
    verifyWt: string;
    diffText: string;
    diffStat?: string;
    changedFiles?: readonly string[];
    diffTruncated?: boolean;
    lenses: readonly ReviewLens[];
    passedVerifyCommands?: readonly PassedVerifyCommandSummary[];
    stepAbortSignal: AbortSignal;
  },
): Promise<
  | { kind: "passed"; verdict: VerifierVerdict }
  | { kind: "rejected"; verdict: VerifierVerdict }
  | {
      kind: "contract_gap_escalation";
      escalation: VerifierEscalation;
      diagnostic: string;
    }
  | { kind: "aborted" }
  | { kind: "ceiling_blocked"; pauseReason: PauseReason; diagnostic: string }
  | { kind: "verifier_error"; diagnostic: string }
> {
  const {
    verifyWt,
    diffText,
    diffStat,
    changedFiles,
    diffTruncated,
    lenses,
    passedVerifyCommands,
    stepAbortSignal,
  } = args;
  const isInterrupted = () =>
    host.isClosed() ||
    stepAbortSignal.aborted ||
    host.getPendingDrainPauseReason() !== null ||
    host.requireRun().status !== "verifying_final";

  const outcome = await runVerifierRetryLoop(host, {
    verifyWt,
    stepAbortSignal,
    labelPrefix: "Final troop-verifier",
    isInterrupted,
    checkInterruptedAfterSpawn: true,
    isRunEligibleLocked: (currentRun) => currentRun.status === "verifying_final",
    loadContextLocked: (currentRun) => ({
      run: currentRun,
      contractsMarkdown: verifyPinnedContractsLocked(host),
      allTasks: host.store.listTasks(),
      blackboardEntries: host.store.readBlackboard({
        includeProvisional: false,
      }),
    }),
    buildPrompt: (ctx, schemaFeedback) =>
      buildFinalVerifierPrompt({
        run: ctx.run,
        tasks: ctx.allTasks,
        contractsMarkdown: ctx.contractsMarkdown,
        blackboardEntries: ctx.blackboardEntries,
        diffText,
        ...(diffStat !== undefined ? { diffStat } : {}),
        ...(changedFiles !== undefined ? { changedFiles } : {}),
        ...(diffTruncated !== undefined ? { diffTruncated } : {}),
        subdirPrefix: host.worktree.subdirPrefix,
        reviewLenses: lenses,
        schemaFeedback,
        passedVerifyCommands,
      }),
    nodeId: (retry) => `final:verify:${retry}`,
    spawnLabel: (retry) => formatFinalReviewSpawnLabel(retry),
    validateOutput: (raw) => validateFinalVerifierVerdict(raw),
  });

  if (outcome.kind === "aborted") return { kind: "aborted" };
  if (outcome.kind === "ceiling_blocked") return outcome;
  if (outcome.kind === "verifier_error") return outcome;

  const { verdict, retry } = outcome;
  host.appendAudit({
    type: "final_verifier_verdict",
    verdict,
    lenses: [...lenses],
    verifierRetry: retry,
  });

  if (verdict.pass) {
    return { kind: "passed", verdict };
  }
  if (verdict.escalation?.kind === "contract_gap") {
    const esc = verdict.escalation;
    const detail = formatEscalationDetail("Final verifier escalated", esc);

    let abortedDuringLock = false;
    await host.withLock(async () => {
      if (isInterrupted()) {
        abortedDuringLock = true;
        return;
      }
      host.store.postBlackboardEntry({
        taskId: "controller",
        kind: "warning",
        summary: detail.slice(0, 2000),
        paths: esc.affectedPaths,
      });
    });
    if (abortedDuringLock) {
      return { kind: "aborted" };
    }

    return {
      kind: "contract_gap_escalation",
      escalation: esc,
      diagnostic: detail,
    };
  }
  return { kind: "rejected", verdict };
}

export async function runFinalVerification(
  host: ControllerHost,
): Promise<void> {
  const run = host.requireRun();
  const pinned = host.getPinned();
  const verifySignal = host.getVerifyAbortSignal();
  const expectedSha =
    pinned?.expectedIntegrationSha ?? run.expectedIntegrationSha;
  const finalCmds =
    pinned?.finalVerifyCommands ?? run.config.finalVerifyCommands;
  const verifyConfig = getVerifyResetConfig(run, pinned);

  const resetVerifyClean = async () => {
    if (host.isClosed()) return;
    try {
      await host.worktree.resetVerifyWorktree(
        host.runId,
        expectedSha,
        verifyConfig,
        { baseCommit: run.baseCommit },
      );
    } catch {
      // Best-effort cleanup of <verifyWt> when aborted or closing.
    }
  };

  const pauseFinalVerificationOnAbort = async () => {
    await resetVerifyClean();
    await host.withLock(async () => {
      if (host.isClosed()) return;
      const live = host.requireRun();
      if (live.status !== "verifying_final") return;
      const reason = host.getPendingDrainPauseReason() ?? "user";
      host.setPendingDrainPauseReason(null);
      host.transitionToPausedLocked(reason);
    });
  };

  const verifyWt = await host.worktree.resetVerifyWorktree(
    host.runId,
    expectedSha,
    verifyConfig,
    { baseCommit: run.baseCommit },
  );

  if (host.isClosed() || verifySignal.aborted) {
    await pauseFinalVerificationOnAbort();
    return;
  }

  let passedFinalVerifyCommands: PassedVerifyCommandSummary[] = [];

  if (finalCmds.length > 0) {
    const execRes = await executeVerifyCommands(host, {
      phase: "final",
      verifyWt,
      run,
      targetSha: expectedSha,
      commands: finalCmds,
      signal: verifySignal,
    });

    if (execRes.kind === "blocked") {
      await resetVerifyClean();
      await host.withLock(async () => {
        if (
          host.isClosed() ||
          verifySignal.aborted ||
          host.requireRun().status !== "verifying_final"
        ) {
          return;
        }
        const msg = execRes.error.includes("Ensure repository dependencies")
          ? `Final verification: ${execRes.error}`
          : `Final verification: ${execRes.error}. Fix repository dependency setup and resume to continue.`;
        host.setLastDiagnostic(msg);
        host.appendAudit({
          type: "error",
          scope: "worktree_setup",
          message: msg,
        });
        host.emitAlert(msg, "warning");
        host.transitionToPausedLocked("setup_required");
      });
      return;
    }
    if (execRes.kind === "aborted") {
      await pauseFinalVerificationOnAbort();
      return;
    }

    const verifyRes = execRes.result;
    if (!verifyRes.ok) {
      const failed = verifyRes.failedCommand;
      const errorText = failed
        ? [failed.stdout.trim(), failed.stderr.trim()].filter(Boolean).join("\n")
        : `dirty paths: ${verifyRes.dirtyPaths.join(", ")}`;
      const missingBinary = detectVerifyMissingBinaryError(failed);
      if (missingBinary && failed) {
        await resetVerifyClean();
        await host.withLock(async () => {
          if (
            host.isClosed() ||
            verifySignal.aborted ||
            host.requireRun().status !== "verifying_final"
          ) {
            return;
          }
          const detailSuffix = errorText ? `:\n${errorText}\n` : ". ";
          const msg = `Final verification: command "${failed.command}" failed due to missing binary or runtime environment (${missingBinary.reason}, exit ${failed.exitCode})${detailSuffix}Install missing dependencies/tools, ensure PATH or worktreeSetupCommand is configured, and resume to continue.`;
          host.setLastDiagnostic(msg);
          host.appendAudit({
            type: "error",
            scope: "worktree_setup",
            message: msg,
          });
          host.emitAlert(msg, "warning");
          host.transitionToPausedLocked("setup_required");
        });
        return;
      }

      const diag = failed
        ? `Final verification command "${failed.command}" failed (exit ${failed.exitCode}):\n${errorText}`
        : `Final verification left unexpected dirty paths: ${verifyRes.dirtyPaths.join(", ")}`;
      await resetVerifyClean();
      await host.withLock(async () => {
        if (
          host.isClosed() ||
          verifySignal.aborted ||
          host.requireRun().status !== "verifying_final"
        ) {
          return;
        }
        host.handleFinalVerifyFailedLocked(diag);
      });
      return;
    }

    passedFinalVerifyCommands = summarizePassedVerifyCommands(verifyRes);
  }

  // ---- Holistic Final Adversarial Review ----
  if (run.config.finalAdversarialReview === true) {
    if (host.isClosed() || verifySignal.aborted) {
      await pauseFinalVerificationOnAbort();
      return;
    }

    const combinedDiff =
      run.baseCommit === expectedSha
        ? {
            stat: "",
            patch: "",
            truncated: false,
            changedFiles: [] as string[],
            numstat: [],
          }
        : await host.worktree.diffStatAndPatch(run.baseCommit, expectedSha);

    const combinedChangedFiles = combinedDiff.changedFiles ?? [];
    const combinedNumstat = combinedDiff.numstat ?? [];

    if (
      combinedDiff.patch.trim().length > 0 ||
      combinedChangedFiles.length > 0
    ) {
      const lensContext = await host.withLock(async () => {
        const liveRun = host.requireRun();
        const contractsMarkdown = verifyPinnedContractsLocked(host);
        const allTasks = host.store.listTasks();
        return { liveRun, contractsMarkdown, allTasks };
      });

      const skipFinal = evaluateFinalReviewSkip({
        tasks: lensContext.allTasks,
        contractVersion: lensContext.liveRun.contractVersion,
        diffText: combinedDiff.patch,
        changedFiles: combinedChangedFiles,
        numstat: combinedNumstat,
        diffTruncated: combinedDiff.truncated,
      });

      if (skipFinal.shouldSkip) {
        host.appendAudit({
          type: "recovery_action",
          action: "final_verifier_skipped",
          details: skipFinal.reason ?? "redundant_final_review",
        });
      } else {
        const lenses = selectReviewLenses({
          changedFiles: combinedChangedFiles,
          numstat: combinedNumstat,
          diffText: combinedDiff.patch,
          diffTruncated: combinedDiff.truncated,
          ownedPaths: lensContext.allTasks.flatMap((t) => t.ownedPaths),
          taskRisk: highestTier(lensContext.allTasks, (t) => t.risk),
          taskComplexity: highestTier(lensContext.allTasks, (t) => t.complexity),
          taskDifficulty: highestDifficulty(lensContext.allTasks),
          contractsMarkdown: lensContext.contractsMarkdown,
          acceptanceCriteria: lensContext.allTasks.flatMap(
            (t) => t.acceptanceCriteria,
          ),
          hasProdChanges: skipFinal.metrics.hasProdChanges,
          hasTestChanges: skipFinal.metrics.hasTestChanges,
          isFinalReview: true,
        });

        const finalOutcome = await runFinalVerifierStep(host, {
          verifyWt,
          diffText: combinedDiff.patch,
          diffStat: combinedDiff.stat,
          changedFiles: combinedChangedFiles,
          diffTruncated: combinedDiff.truncated,
          lenses,
          passedVerifyCommands: passedFinalVerifyCommands,
          stepAbortSignal: verifySignal,
        });

        if (finalOutcome.kind === "aborted") {
          await pauseFinalVerificationOnAbort();
          return;
        }

        if (
          finalOutcome.kind === "ceiling_blocked" ||
          finalOutcome.kind === "verifier_error" ||
          finalOutcome.kind === "contract_gap_escalation"
        ) {
          const pauseReason: PauseReason =
            finalOutcome.kind === "ceiling_blocked"
              ? finalOutcome.pauseReason
              : finalOutcome.kind === "verifier_error"
                ? "verifier_error"
                : "contract_amendment";
          await resetVerifyClean();
          await host.withLock(async () => {
            if (
              host.isClosed() ||
              verifySignal.aborted ||
              host.requireRun().status !== "verifying_final"
            ) {
              return;
            }
            host.setLastDiagnostic(finalOutcome.diagnostic);
            host.emitAlert(finalOutcome.diagnostic, "warning");
            host.transitionToPausedLocked(pauseReason);
          });
          return;
        }

        if (finalOutcome.kind === "rejected") {
          const diagnostic = formatFinalReviewFailureDiagnostic(
            finalOutcome.verdict,
            lenses,
          );
          await resetVerifyClean();
          await host.withLock(async () => {
            if (
              host.isClosed() ||
              verifySignal.aborted ||
              host.requireRun().status !== "verifying_final"
            ) {
              return;
            }
            host.handleFinalVerifyFailedLocked(diagnostic);
          });
          return;
        }
      }
    }
  }

  if (host.isClosed() || verifySignal.aborted) {
    await pauseFinalVerificationOnAbort();
    return;
  }

  let abortedLate = false;
  await host.withLock(async () => {
    if (host.isClosed()) return;
    const live = host.requireRun();
    if (live.status !== "verifying_final") return;
    if (verifySignal.aborted) {
      abortedLate = true;
      return;
    }
    await host.completeRunLocked();
  });
  if (abortedLate) {
    await pauseFinalVerificationOnAbort();
  }
}
