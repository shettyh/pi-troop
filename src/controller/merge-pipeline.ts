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
import { arbitrateAttemptProposalsOnIntegrate } from "../proposals.ts";
import {
  evaluatePerTaskReviewGate,
  selectReviewLenses,
} from "../review-policy.ts";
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
  TaskComplexity,
  TaskNode,
  TaskRisk,
  VerifierEscalation,
  VerifierPolicy,
  VerifierVerdict,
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
  getEffectiveMaxTotalSpawns,
  recordWorkerBounceLocked,
  resetStaleContractTaskInTx,
  verifyPinnedContractsLocked,
  type WorkerBounceOptions,
} from "./worker-lifecycle.ts";

const MAX_VERIFIER_BACKOFF_MS = 2_000;

function resolveEffectiveVerifierPolicy(
  config: Pick<RunConfig, "verifierPolicy" | "requireFreshVerifier">,
): VerifierPolicy {
  return config.verifierPolicy ?? (config.requireFreshVerifier ? "always" : "off");
}

function highestTaskRisk(tasks: readonly TaskNode[]): TaskRisk | undefined {
  let rank = 0;
  for (const t of tasks) {
    if (t.risk === "high") return "high";
    if (t.risk === "medium") rank = Math.max(rank, 2);
    else if (t.risk === "low") rank = Math.max(rank, 1);
  }
  if (rank === 2) return "medium";
  if (rank === 1) return "low";
  return undefined;
}

function highestTaskComplexity(
  tasks: readonly TaskNode[],
): TaskComplexity | undefined {
  let rank = 0;
  for (const t of tasks) {
    if (t.complexity === "high") return "high";
    if (t.complexity === "medium") rank = Math.max(rank, 2);
    else if (t.complexity === "low") rank = Math.max(rank, 1);
  }
  if (rank === 2) return "medium";
  if (rank === 1) return "low";
  return undefined;
}

function formatFinalReviewFailureDiagnostic(
  verdict: VerifierVerdict,
  lenses: readonly ReviewLens[],
): { diagnostic: string; errorText: string } {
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
  const diagnostic = `Final adversarial review failed${lensTag}:\n${errorText}`;
  return { diagnostic, errorText };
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
    return { run, task, verifySignal: host.getVerifyAbortSignal() };
  });
  if (!startSnap) return;

  const { run, task, verifySignal } = startSnap;
  const pinned = host.getPinned();
  const expectedIntegrationSha =
    pinned?.expectedIntegrationSha ?? run.expectedIntegrationSha;
  const protectedPaths = pinned?.protectedPaths ?? run.config.protectedPaths;
  const attemptNum = nextAttemptNumber(task);
  const attemptBaseSha = task.attemptBaseSha ?? expectedIntegrationSha;
  const meta: ActiveWorkerMeta = {
    taskId: task.id,
    attempt: attemptNum,
    requestId: task.pendingSpawnRequestId ?? `merge-${task.id}-${attemptNum}`,
    runnerRunId: task.activeRunId,
    startedAt: nowIso(),
    baseIntegrationSha: expectedIntegrationSha,
    attemptBaseSha,
    contractVersion: task.activeContractVersion ?? run.contractVersion,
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

  // Stale-contract defense-in-depth check before Step 0.
  if (
    task.activeContractVersion !== undefined &&
    task.activeContractVersion < run.contractVersion
  ) {
    await host.withLock(async () => {
      const staleSummary = `Stale contractVersion v${task.activeContractVersion} < v${run.contractVersion}`;
      await host.worktree.rollbackWorkerWorktree(
        host.runId,
        task.id,
        expectedIntegrationSha,
      );
      host.store.transaction(() => {
        resetStaleContractTaskInTx(
          host.store,
          task,
          attemptNum,
          meta.contractVersion,
          expectedIntegrationSha,
          staleSummary,
          `Contract amended to v${run.contractVersion}; prior work under v${task.activeContractVersion} was reset cleanly.`,
          nowIso(),
        );
        host.applyRecomputedStates();
      });
      host.appendAudit({
        type: "attempt_recorded",
        taskId: task.id,
        attempt: attemptNum,
        outcome: "contract_blocked",
        summary: staleSummary,
        verifiedIntegrationSha: expectedIntegrationSha,
      });
      if (task.leaseHeld) {
        host.appendAudit({
          type: "lease_released",
          taskId: task.id,
          ownedPaths: [...task.ownedPaths],
          reason: "stale_contract_version",
        });
      }
      host.emitStateChange();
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
        const msg = execRes.error.includes("/troop resume --worktree-setup")
          ? `Task "${task.id}" (Step 3 verify): ${execRes.error}`
          : `Task "${task.id}" (Step 3 verify): ${execRes.error}. Run /troop resume --worktree-setup "<cmd>" or configure worktreeSetupCommand to continue.`;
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
        },
      });
      return;
    }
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
    taskRisk: gateSnap.liveTask.risk,
    taskComplexity: gateSnap.liveTask.complexity,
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
              upstreamTaskId: reviewOutcome.escalation.upstreamTaskId,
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
    disposition: "proceed" | "aborted" | "stale_contract" | "skip";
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
        const staleSummary = `Stale contractVersion v${staleFromVersion} < v${liveVersion} at Step 5 commit`;
        await host.worktree.rollbackWorkerWorktree(
          host.runId,
          task.id,
          expectedIntegrationSha,
        );
        host.store.transaction(() => {
          resetStaleContractTaskInTx(
            host.store,
            live,
            attemptNum,
            staleFromVersion,
            expectedIntegrationSha,
            staleSummary,
            `Contract amended to v${liveVersion}; prior work under v${staleFromVersion} was reset cleanly before integration.`,
            nowIso(),
          );
          host.applyRecomputedStates();
        });
        host.appendAudit({
          type: "attempt_recorded",
          taskId: task.id,
          attempt: attemptNum,
          outcome: "contract_blocked",
          summary: staleSummary,
          verifiedIntegrationSha: expectedIntegrationSha,
        });
        if (live.leaseHeld) {
          host.appendAudit({
            type: "lease_released",
            taskId: task.id,
            ownedPaths: [...live.ownedPaths],
            reason: "stale_contract_version",
          });
        }
        host.emitStateChange();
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
    startedAt: meta.startedAt,
    mode: "live",
  });
}

async function runFreshVerifierStep(
  host: ControllerHost,
  args: {
    task: TaskNode;
    attemptNum: number;
    verifyWt: string;
    diffText: string;
    reviewLenses: readonly ReviewLens[];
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
  const { task, attemptNum, verifyWt, diffText, reviewLenses, stepAbortSignal } =
    args;
  const priorRejected = [...task.attempts]
    .reverse()
    .find((a) => a.outcome === "verifier_rejected" && a.verdict)?.verdict;

  // Hard cap: at most 2 retries (3 total attempts on one task), strictly fail-closed.
  const maxRetries = Math.min(
    2,
    Math.max(0, host.requireRun().config.maxVerifierRetries),
  );
  const baseBackoffMs = host.getVerifierRetryBackoffMs();
  let schemaFeedback: string | undefined;
  let forceStructuredOutputOnlyTurn = false;

  const isInterrupted = () =>
    host.isClosed() ||
    stepAbortSignal.aborted ||
    host.getPendingDrainPauseReason() !== null ||
    isRunTerminal(host.requireRun().status);

  for (let retry = 0; retry <= maxRetries; retry++) {
    if (isInterrupted()) {
      return {
        kind: "return_to_queue_and_pause",
        pauseReason: host.getPendingDrainPauseReason() ?? "user",
        diagnostic: `troop-verifier interrupted for task "${task.id}"`,
      };
    }

    const preCheck = await host.withLock(async () => {
      const currentRun = host.requireRun();
      const initialTaskCount = host.getInitialTaskCount();
      const ceiling = checkCeilingsLocked(currentRun, initialTaskCount);
      if (ceiling) {
        return {
          blocked: ceiling as PauseReason,
          effectiveMaxSpawns: getEffectiveMaxTotalSpawns(
            currentRun,
            initialTaskCount,
          ),
        };
      }

      const contractsMarkdown = verifyPinnedContractsLocked(host);
      const allTasks = host.store.listTasks();
      const blackboardEntries = host.store.readBlackboard({
        callerTaskId: task.id,
        callerAttempt: attemptNum,
      });
      const pendingProposals = host.store.listProposals({
        status: "pending",
        taskId: task.id,
        attempt: attemptNum,
      });
      host.store.addBudgetUsage(undefined, true);
      return {
        blocked: null,
        run: currentRun,
        contractsMarkdown,
        allTasks,
        blackboardEntries,
        pendingProposals,
      };
    });

    if (preCheck.blocked) {
      return {
        kind: "return_to_queue_and_pause",
        pauseReason: preCheck.blocked,
        diagnostic:
          preCheck.blocked === "budget_exceeded"
            ? "Budget ceiling reached before spawning troop-verifier"
            : `Spawn ceiling reached before spawning troop-verifier${preCheck.effectiveMaxSpawns !== undefined ? ` (cap: ${preCheck.effectiveMaxSpawns})` : ""}`,
      };
    }

    const prompt = buildVerifierPrompt({
      run: preCheck.run!,
      task,
      contractsMarkdown: preCheck.contractsMarkdown!,
      allTasks: preCheck.allTasks!,
      blackboardEntries: preCheck.blackboardEntries!,
      diffText,
      subdirPrefix: host.worktree.subdirPrefix,
      priorVerdict: priorRejected,
      schemaFeedback,
      pendingProposals: preCheck.pendingProposals,
      reviewLenses,
    });

    const roleModel = preCheck.run!.config.roleModels?.["troop-verifier"];
    const verifierToolBudget = forceStructuredOutputOnlyTurn
      ? { hard: 1, block: "*" as const }
      : toDelegationToolBudget(preCheck.run!.config.verifierToolBudget);
    const event = await host.sessions.runDelegation(
      {
        ownerRunId: host.runId,
        nodeId: `${task.id}:verify:${attemptNum}:${retry}`,
        requestId: randomUUID(),
        agent: "troop-verifier",
        task: prompt,
        cwd: verifyWt,
        context: "fresh",
        label: formatVerifierSpawnLabel(task.id, attemptNum, retry),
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
      { signal: stepAbortSignal },
    );

    if (event.usage) {
      await host.withLock(async () => {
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

    if (event.type !== "completed") {
      if (isInterrupted()) {
        return {
          kind: "return_to_queue_and_pause",
          pauseReason: host.getPendingDrainPauseReason() ?? "user",
          diagnostic: `troop-verifier stopped for task "${task.id}": ${event.error ?? event.type}`,
        };
      }
      const errText = event.error ?? "unknown error";
      const distinctErrTasks = host.recordVerifierErrorTask(task.id);
      if (distinctErrTasks >= 2) {
        return {
          kind: "return_to_queue_and_pause",
          pauseReason: "verifier_error",
          diagnostic: `troop-verifier failed consecutively across ${distinctErrTasks} distinct tasks (latest "${task.id}"): ${errText}`,
        };
      }
      const hitToolBudget = /tool\s*budget|max\s*tool/i.test(errText);
      forceStructuredOutputOnlyTurn = hitToolBudget;
      schemaFeedback = hitToolBudget
        ? `Previous verifier attempt exhausted tool budget (${errText}). Do NOT call tools; emit ONLY the final VerifierVerdict JSON structured_output immediately.`
        : `Verifier run ended with "${event.type}": ${errText}`;
      if (retry < maxRetries) {
        const backoffMs = Math.min(
          MAX_VERIFIER_BACKOFF_MS,
          baseBackoffMs * 2 ** retry,
        );
        const okToContinue = await sleepAbortable(backoffMs, stepAbortSignal);
        if (!okToContinue || isInterrupted()) {
          return {
            kind: "return_to_queue_and_pause",
            pauseReason: host.getPendingDrainPauseReason() ?? "user",
            diagnostic: `troop-verifier interrupted during retry backoff for task "${task.id}"`,
          };
        }
        continue;
      }
      return {
        kind: "return_to_queue_and_pause",
        pauseReason: "verifier_error",
        diagnostic: `troop-verifier failed for task "${task.id}" after ${retry + 1} attempt(s): ${schemaFeedback}`,
      };
    }

    const validated = validateVerifierVerdict(
      event.structuredOutput,
      task.ownedPaths,
      { caseInsensitive: host.worktree.caseInsensitive },
    );
    if (!validated.ok) {
      const distinctErrTasks = host.recordVerifierErrorTask(task.id);
      schemaFeedback = validated.errors.join("\n");
      if (distinctErrTasks >= 2) {
        return {
          kind: "return_to_queue_and_pause",
          pauseReason: "verifier_error",
          diagnostic: `troop-verifier returned invalid VerifierVerdict consecutively across ${distinctErrTasks} distinct tasks (latest "${task.id}"):\n${schemaFeedback}`,
        };
      }
      if (retry < maxRetries) {
        const backoffMs = Math.min(
          MAX_VERIFIER_BACKOFF_MS,
          baseBackoffMs * 2 ** retry,
        );
        const okToContinue = await sleepAbortable(backoffMs, stepAbortSignal);
        if (!okToContinue || isInterrupted()) {
          return {
            kind: "return_to_queue_and_pause",
            pauseReason: host.getPendingDrainPauseReason() ?? "user",
            diagnostic: `troop-verifier interrupted during retry backoff for task "${task.id}"`,
          };
        }
        continue;
      }
      return {
        kind: "return_to_queue_and_pause",
        pauseReason: "verifier_error",
        diagnostic: `troop-verifier returned invalid VerifierVerdict for task "${task.id}" after ${retry + 1} attempt(s):\n${schemaFeedback}`,
      };
    }

    if (retry === 0) {
      host.clearVerifierErrorTasks();
    }

    const verdict = validated.value;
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
      const detail = [
        `Verifier escalated task "${task.id}" (${esc.kind}): ${esc.summary}`,
        esc.upstreamTaskId ? `Upstream task: ${esc.upstreamTaskId}` : "",
        esc.affectedPaths?.length
          ? `Affected paths: ${esc.affectedPaths.join(", ")}`
          : "",
      ]
        .filter(Boolean)
        .join("\n");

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

  return {
    kind: "return_to_queue_and_pause",
    pauseReason: "verifier_error",
    diagnostic: `troop-verifier exhausted retries for task "${task.id}"`,
  };
}

async function runFinalVerifierStep(
  host: ControllerHost,
  args: {
    verifyWt: string;
    diffText: string;
    lenses: readonly ReviewLens[];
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
  const { verifyWt, diffText, lenses, stepAbortSignal } = args;
  const maxRetries = Math.min(
    2,
    Math.max(0, host.requireRun().config.maxVerifierRetries),
  );
  const baseBackoffMs = host.getVerifierRetryBackoffMs();
  let schemaFeedback: string | undefined;
  let forceStructuredOutputOnlyTurn = false;

  const isInterrupted = () =>
    host.isClosed() ||
    stepAbortSignal.aborted ||
    host.getPendingDrainPauseReason() !== null ||
    host.requireRun().status !== "verifying_final";

  for (let retry = 0; retry <= maxRetries; retry++) {
    if (isInterrupted()) {
      return { kind: "aborted" };
    }

    const preCheck = await host.withLock(async () => {
      const currentRun = host.requireRun();
      if (currentRun.status !== "verifying_final") {
        return { aborted: true as const };
      }
      const initialTaskCount = host.getInitialTaskCount();
      const ceiling = checkCeilingsLocked(currentRun, initialTaskCount);
      if (ceiling) {
        return {
          aborted: false as const,
          blocked: ceiling as PauseReason,
          effectiveMaxSpawns: getEffectiveMaxTotalSpawns(
            currentRun,
            initialTaskCount,
          ),
        };
      }

      const contractsMarkdown = verifyPinnedContractsLocked(host);
      const allTasks = host.store.listTasks();
      const blackboardEntries = host.store.readBlackboard({
        includeProvisional: false,
      });
      host.store.addBudgetUsage(undefined, true);
      return {
        aborted: false as const,
        blocked: null,
        run: currentRun,
        contractsMarkdown,
        allTasks,
        blackboardEntries,
      };
    });

    if (preCheck.aborted) {
      return { kind: "aborted" };
    }

    if (preCheck.blocked) {
      return {
        kind: "ceiling_blocked",
        pauseReason: preCheck.blocked,
        diagnostic:
          preCheck.blocked === "budget_exceeded"
            ? "Budget ceiling reached before spawning final troop-verifier"
            : `Spawn ceiling reached before spawning final troop-verifier${preCheck.effectiveMaxSpawns !== undefined ? ` (cap: ${preCheck.effectiveMaxSpawns})` : ""}`,
      };
    }

    const prompt = buildFinalVerifierPrompt({
      run: preCheck.run!,
      tasks: preCheck.allTasks!,
      contractsMarkdown: preCheck.contractsMarkdown!,
      blackboardEntries: preCheck.blackboardEntries!,
      diffText,
      subdirPrefix: host.worktree.subdirPrefix,
      reviewLenses: lenses,
      schemaFeedback,
    });

    const roleModel = preCheck.run!.config.roleModels?.["troop-verifier"];
    const verifierToolBudget = forceStructuredOutputOnlyTurn
      ? { hard: 1, block: "*" as const }
      : toDelegationToolBudget(preCheck.run!.config.verifierToolBudget);
    const event = await host.sessions.runDelegation(
      {
        ownerRunId: host.runId,
        nodeId: `final:verify:${retry}`,
        requestId: randomUUID(),
        agent: "troop-verifier",
        task: prompt,
        cwd: verifyWt,
        context: "fresh",
        label: formatFinalReviewSpawnLabel(retry),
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
      { signal: stepAbortSignal },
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

    if (isInterrupted()) {
      return { kind: "aborted" };
    }

    if (event.type !== "completed") {
      const errText = event.error ?? "unknown error";
      const hitToolBudget = /tool\s*budget|max\s*tool/i.test(errText);
      forceStructuredOutputOnlyTurn = hitToolBudget;
      schemaFeedback = hitToolBudget
        ? `Previous final verifier attempt exhausted tool budget (${errText}). Do NOT call tools; emit ONLY the final VerifierVerdict JSON structured_output immediately.`
        : `Final verifier run ended with "${event.type}": ${errText}`;
      if (retry < maxRetries) {
        const backoffMs = Math.min(
          MAX_VERIFIER_BACKOFF_MS,
          baseBackoffMs * 2 ** retry,
        );
        const okToContinue = await sleepAbortable(backoffMs, stepAbortSignal);
        if (!okToContinue || isInterrupted()) {
          return { kind: "aborted" };
        }
        continue;
      }
      return {
        kind: "verifier_error",
        diagnostic: `Final troop-verifier failed after ${retry + 1} attempt(s): ${schemaFeedback}`,
      };
    }

    const validated = validateFinalVerifierVerdict(event.structuredOutput);
    if (!validated.ok) {
      schemaFeedback = validated.errors.join("\n");
      if (retry < maxRetries) {
        const backoffMs = Math.min(
          MAX_VERIFIER_BACKOFF_MS,
          baseBackoffMs * 2 ** retry,
        );
        const okToContinue = await sleepAbortable(backoffMs, stepAbortSignal);
        if (!okToContinue || isInterrupted()) {
          return { kind: "aborted" };
        }
        continue;
      }
      return {
        kind: "verifier_error",
        diagnostic: `Final troop-verifier returned invalid VerifierVerdict after ${retry + 1} attempt(s):\n${schemaFeedback}`,
      };
    }

    if (isInterrupted()) {
      return { kind: "aborted" };
    }

    const verdict = validated.value;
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
      const detail = [
        `Final verifier escalated (${esc.kind}): ${esc.summary}`,
        esc.upstreamTaskId ? `Upstream task: ${esc.upstreamTaskId}` : "",
        esc.affectedPaths?.length
          ? `Affected paths: ${esc.affectedPaths.join(", ")}`
          : "",
      ]
        .filter(Boolean)
        .join("\n");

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

  return {
    kind: "verifier_error",
    diagnostic: "Final troop-verifier exhausted retries",
  };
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
        const msg = execRes.error.includes("/troop resume --worktree-setup")
          ? `Final verification: ${execRes.error}`
          : `Final verification: ${execRes.error}. Run /troop resume --worktree-setup "<cmd>" or configure worktreeSetupCommand to continue.`;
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
        host.handleFinalVerifyFailedLocked(
          diag,
          failed?.command ?? "dirty_worktree",
          errorText,
        );
      });
      return;
    }
  }

  // ---- Holistic Final Adversarial Review ----
  if (run.config.finalAdversarialReview === true) {
    if (host.isClosed() || verifySignal.aborted) {
      await pauseFinalVerificationOnAbort();
      return;
    }

    const combinedDiff =
      run.baseCommit === expectedSha
        ? { stat: "", patch: "", truncated: false }
        : await host.worktree.diffStatAndPatch(run.baseCommit, expectedSha);

    if (combinedDiff.patch.trim().length > 0) {
      const lensContext = await host.withLock(async () => {
        const contractsMarkdown = verifyPinnedContractsLocked(host);
        const allTasks = host.store.listTasks();
        return { contractsMarkdown, allTasks };
      });

      const lenses = selectReviewLenses({
        changedFiles: [],
        diffText: combinedDiff.patch,
        ownedPaths: lensContext.allTasks.flatMap((t) => t.ownedPaths),
        taskRisk: highestTaskRisk(lensContext.allTasks),
        taskComplexity: highestTaskComplexity(lensContext.allTasks),
        contractsMarkdown: lensContext.contractsMarkdown,
        acceptanceCriteria: lensContext.allTasks.flatMap(
          (t) => t.acceptanceCriteria,
        ),
        isFinalReview: true,
      });

      const finalOutcome = await runFinalVerifierStep(host, {
        verifyWt,
        diffText: combinedDiff.patch,
        lenses,
        stepAbortSignal: verifySignal,
      });

      if (finalOutcome.kind === "aborted") {
        await pauseFinalVerificationOnAbort();
        return;
      }

      if (finalOutcome.kind === "ceiling_blocked") {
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
          host.transitionToPausedLocked(finalOutcome.pauseReason);
        });
        return;
      }

      if (finalOutcome.kind === "verifier_error") {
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
          host.transitionToPausedLocked("verifier_error");
        });
        return;
      }

      if (finalOutcome.kind === "contract_gap_escalation") {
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
          host.transitionToPausedLocked("contract_amendment");
        });
        return;
      }

      if (finalOutcome.kind === "rejected") {
        const { diagnostic, errorText } = formatFinalReviewFailureDiagnostic(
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
          host.handleFinalVerifyFailedLocked(
            diagnostic,
            "final_adversarial_review",
            errorText,
          );
        });
        return;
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
