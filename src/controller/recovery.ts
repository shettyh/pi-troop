import { readRepoMemory } from "../repo-memory.ts";
import {
  computeUsedDowngradedTier,
  resolveWorkerRoutingForAttempt,
} from "../routing-policy.ts";
import { RPC_SPAWN_TOOL_CALL_PREFIX } from "../runner/common.ts";
import { isRunTerminal } from "../store.ts";
import { formatWorkerSpawnLabel } from "../task-lookup.ts";
import type {
  PauseReason,
  SwarmRun,
  TaskNode,
  TroopEvent,
  WorkerDifficulty,
} from "../types.ts";
import { integrationRef } from "../worktree.ts";
import { commitIntegratedTask } from "./merge-pipeline.ts";
import {
  nextAttemptNumber,
  nowIso,
  type ActiveWorkerMeta,
  type ControllerHost,
} from "./types.ts";
import {
  enqueueCompletedWorkerForMergeLocked,
  findAttemptProvisionalContractBlockers,
  recordContractBlockedLocked,
  recordWorkerInterruptedLocked,
} from "./worker-lifecycle.ts";

const LIVE_ACTIVE_RUN_STATUSES: ReadonlySet<string> = new Set([
  "running",
  "verifying_final",
  "paused",
]);

type WorkerSpawnedEvent = Extract<TroopEvent, { type: "worker_spawned" }>;

interface RecoveredAttemptMetadata {
  startedAt: string;
  difficulty?: WorkerDifficulty;
  escalatedFrom?: WorkerDifficulty;
  modelUsed?: string;
  thinkingUsed?: string;
  usedDowngradedTier?: boolean;
}

function findPersistedWorkerSpawnEvent(
  events: readonly TroopEvent[],
  task: Pick<TaskNode, "id" | "activeRunId" | "pendingSpawnRequestId">,
  attemptNum: number,
  activeRunId: string | undefined,
): WorkerSpawnedEvent | undefined {
  let fallbackMatch: WorkerSpawnedEvent | undefined;
  for (let i = events.length - 1; i >= 0; i--) {
    const ev = events[i];
    if (
      ev?.type !== "worker_spawned" ||
      ev.taskId !== task.id ||
      ev.attempt !== attemptNum
    ) {
      continue;
    }
    const matchesRunId =
      activeRunId !== undefined && ev.runnerRunId === activeRunId;
    const matchesRequestId =
      task.pendingSpawnRequestId !== undefined &&
      ev.requestId === task.pendingSpawnRequestId;
    if (matchesRunId || matchesRequestId) {
      return ev;
    }
    if (!fallbackMatch) {
      fallbackMatch = ev;
    }
  }
  return fallbackMatch;
}

function findTaskRunningStartedAt(
  events: readonly TroopEvent[],
  taskId: string,
): string | undefined {
  for (let i = events.length - 1; i >= 0; i--) {
    const ev = events[i];
    if (
      ev?.type === "task_status_changed" &&
      ev.taskId === taskId &&
      ev.to === "running" &&
      typeof ev.timestamp === "string" &&
      ev.timestamp.length > 0
    ) {
      return ev.timestamp;
    }
  }
  return undefined;
}

function resolveRecoveredAttemptMetadata(
  host: ControllerHost,
  args: {
    run: SwarmRun;
    task: TaskNode;
    allTasks: readonly TaskNode[];
    attemptNum: number;
    activeRunId: string | undefined;
    contractVersion: number;
    contractsMarkdown: string;
    events: readonly TroopEvent[];
  },
): RecoveredAttemptMetadata {
  const {
    run,
    task,
    allTasks,
    attemptNum,
    activeRunId,
    contractVersion,
    contractsMarkdown,
    events,
  } = args;

  const spawnedEvent = findPersistedWorkerSpawnEvent(
    events,
    task,
    attemptNum,
    activeRunId,
  );
  const existingAttempt = task.attempts.find(
    (a) =>
      a.attempt === attemptNum ||
      (activeRunId !== undefined && a.runId === activeRunId),
  );
  const startedAt =
    spawnedEvent?.timestamp ??
    existingAttempt?.startedAt ??
    findTaskRunningStartedAt(events, task.id) ??
    nowIso();

  if (spawnedEvent) {
    const difficulty = spawnedEvent.difficulty ?? existingAttempt?.difficulty;
    const escalatedFrom = spawnedEvent.escalatedFrom;
    const modelUsed = spawnedEvent.model ?? existingAttempt?.modelUsed;
    const thinkingUsed = spawnedEvent.thinking ?? existingAttempt?.thinkingUsed;
    const usedDowngradedTier =
      difficulty !== undefined
        ? computeUsedDowngradedTier(
            run.config,
            difficulty,
            modelUsed !== undefined || thinkingUsed !== undefined
              ? {
                  ...(modelUsed !== undefined ? { model: modelUsed } : {}),
                  ...(thinkingUsed !== undefined
                    ? { thinking: thinkingUsed }
                    : {}),
                }
              : undefined,
          )
        : undefined;
    return {
      startedAt,
      ...(difficulty !== undefined ? { difficulty } : {}),
      ...(escalatedFrom !== undefined ? { escalatedFrom } : {}),
      ...(modelUsed !== undefined ? { modelUsed } : {}),
      ...(thinkingUsed !== undefined ? { thinkingUsed } : {}),
      ...(usedDowngradedTier !== undefined ? { usedDowngradedTier } : {}),
    };
  }

  if (
    existingAttempt &&
    (existingAttempt.difficulty !== undefined ||
      existingAttempt.modelUsed !== undefined ||
      existingAttempt.thinkingUsed !== undefined)
  ) {
    const difficulty = existingAttempt.difficulty;
    const modelUsed = existingAttempt.modelUsed;
    const thinkingUsed = existingAttempt.thinkingUsed;
    const usedDowngradedTier =
      difficulty !== undefined
        ? computeUsedDowngradedTier(
            run.config,
            difficulty,
            modelUsed !== undefined || thinkingUsed !== undefined
              ? {
                  ...(modelUsed !== undefined ? { model: modelUsed } : {}),
                  ...(thinkingUsed !== undefined
                    ? { thinking: thinkingUsed }
                    : {}),
                }
              : undefined,
          )
        : undefined;
    return {
      startedAt,
      ...(difficulty !== undefined ? { difficulty } : {}),
      ...(modelUsed !== undefined ? { modelUsed } : {}),
      ...(thinkingUsed !== undefined ? { thinkingUsed } : {}),
      ...(usedDowngradedTier !== undefined ? { usedDowngradedTier } : {}),
    };
  }

  if (contractsMarkdown.length > 0) {
    const routing = resolveWorkerRoutingForAttempt({
      config: run.config,
      task,
      allTasks,
      contractsMarkdown,
      contractVersion,
      repoMemory: readRepoMemory(host.repoRoot),
      attempts: task.attempts,
      retryResetAttempt: task.retryResetAttempt,
      caseInsensitive: host.worktree.caseInsensitive,
    });
    return {
      startedAt,
      difficulty: routing.difficulty,
      ...(routing.escalatedFrom !== undefined
        ? { escalatedFrom: routing.escalatedFrom }
        : {}),
      ...(routing.model !== undefined ? { modelUsed: routing.model } : {}),
      ...(routing.thinking !== undefined
        ? { thinkingUsed: routing.thinking }
        : {}),
      usedDowngradedTier: routing.usedDowngradedTier,
    };
  }

  return { startedAt };
}

/**
 * Cold-start recovery & integrity reconciliation executed when opening an
 * existing run (e.g., after `/reload` or process restart).
 */
export async function reconcileRunOnOpen(host: ControllerHost): Promise<void> {
  await host.worktree.ensureGitExclude();
  host.loadPersistedDiagnostic();

  const run = host.requireRun();
  if (isRunTerminal(run.status)) {
    host.emitStateChange();
    return;
  }

  // Upgrade recovery: auto-abort persisted runs left in retired pre-freeze
  // statuses (e.g. legacy "scouting" or "contract_review") so they cannot
  // remain stuck as zombie active runs blocking new waves.
  if (!LIVE_ACTIVE_RUN_STATUSES.has(run.status)) {
    host.store.updateRun({ status: "aborted", pauseReason: null });
    host.appendAudit({
      type: "run_status_changed",
      from: run.status,
      to: "aborted",
      reason: `Auto-aborted retired legacy run status "${run.status}" during recovery`,
    });
    host.emitStateChange();
    return;
  }

  const tasks = host.store.listTasks();
  const persistedEvents = host.store.readEvents({ resilient: true });

  // Prune worktrees & temp attempt refs of already-integrated tasks.
  for (const task of tasks) {
    if (task.status === "integrated") {
      await host.worktree.pruneWorkerWorktree(host.runId, task.id, true);
      await host.worktree.pruneTaskAttemptRefs(host.runId, task.id);
    }
  }

  // Re-pin & verify post-freeze integrity before recovery.
  let contractsMarkdown = "";
  if (run.contractVersion >= 1) {
    contractsMarkdown = host.store.readContracts(run.contractSha256).markdown;
    host.pinFromStore(run, tasks);

    const intRef = integrationRef(host.runId);
    const actualIntSha = await host.worktree.resolveRef(intRef);
    if (!actualIntSha) {
      throw new Error(
        `Integrity check failed: integration ref "${intRef}" is missing for frozen run "${host.runId}"`,
      );
    }

    const verifyingTasks = tasks.filter((t) => t.status === "verifying");
    let splitBrainCompleted = false;
    for (const task of verifyingTasks) {
      if (
        task.candidateCommitSha &&
        (await host.worktree.isAncestor(task.candidateCommitSha, intRef))
      ) {
        const attemptNum = nextAttemptNumber(task);
        const contractVersion =
          task.activeContractVersion ?? run.contractVersion;
        const recoveredMeta = resolveRecoveredAttemptMetadata(host, {
          run,
          task,
          allTasks: tasks,
          attemptNum,
          activeRunId: task.activeRunId,
          contractVersion,
          contractsMarkdown,
          events: persistedEvents,
        });
        await commitIntegratedTask(host, {
          task,
          attemptNum,
          runId: task.activeRunId,
          contractVersion,
          baseIntegrationSha: run.expectedIntegrationSha,
          attemptBaseSha: task.attemptBaseSha ?? run.expectedIntegrationSha,
          expectedIntegrationSha: run.expectedIntegrationSha,
          newIntegrationSha: actualIntSha,
          workerHeadSha: task.candidateCommitSha,
          summary: "Recovered post-CAS integration after controller restart",
          ...(recoveredMeta.difficulty !== undefined
            ? { difficulty: recoveredMeta.difficulty }
            : {}),
          ...(recoveredMeta.modelUsed !== undefined
            ? { modelUsed: recoveredMeta.modelUsed }
            : {}),
          ...(recoveredMeta.thinkingUsed !== undefined
            ? { thinkingUsed: recoveredMeta.thinkingUsed }
            : {}),
          startedAt: recoveredMeta.startedAt,
          mode: "recovery",
        });
        splitBrainCompleted = true;
      } else {
        await host.worktree.resetVerifyWorktree(
          host.runId,
          actualIntSha,
          run.config,
          { baseCommit: run.baseCommit },
        );
        host.store.updateTask(task.id, {
          status: "queued_for_merge",
          candidateCommitSha: null,
        });
        host.appendAudit({
          type: "recovery_action",
          action: "verifying_rollback_to_queued",
          taskId: task.id,
        });
      }
    }

    const refreshedRun = host.requireRun();
    if (
      !splitBrainCompleted &&
      actualIntSha !== refreshedRun.expectedIntegrationSha
    ) {
      throw new Error(
        `Integrity check failed: "${intRef}" is at ${actualIntSha}, expected ${refreshedRun.expectedIntegrationSha}`,
      );
    }
    const pinned = host.getPinned();
    if (pinned) {
      pinned.expectedIntegrationSha = refreshedRun.expectedIntegrationSha;
    }
  }

  // Install controller bridge (including UDS IPC server in rpc_detached mode)
  // BEFORE probing RunnerAdapter.status() so surviving detached workers can
  // reconnect immediately during startup / reload.
  const preProbeRun = host.requireRun();
  if (!isRunTerminal(preProbeRun.status) && preProbeRun.contractVersion >= 1) {
    await host.bridgeHost.install();
  }

  // Reconcile running tasks via RunnerAdapter.status (listener & bridge ALREADY active!).
  const latestTasks = host.store.listTasks();
  const currentRun = host.requireRun();
  let recoveredContractBlocker = false;

  for (const task of latestTasks) {
    if (task.status !== "running") continue;

    let activeRunId = task.activeRunId;
    if (!activeRunId && task.pendingSpawnRequestId) {
      const probe = await host.runner.status(
        `${RPC_SPAWN_TOOL_CALL_PREFIX}${task.pendingSpawnRequestId}`,
      );
      if (probe.state !== "unknown") {
        activeRunId = probe.runId;
        host.store.updateTask(task.id, { activeRunId });
      }
    }

    const statusSnap = activeRunId
      ? await host.runner.status(activeRunId)
      : { runId: "", state: "unknown" as const };

    const attemptNum = nextAttemptNumber(task);
    const attemptBase = task.attemptBaseSha ?? currentRun.expectedIntegrationSha;
    const contractVersion =
      task.activeContractVersion ?? currentRun.contractVersion;
    const recoveredMeta = resolveRecoveredAttemptMetadata(host, {
      run: currentRun,
      task,
      allTasks: latestTasks,
      attemptNum,
      activeRunId,
      contractVersion,
      contractsMarkdown,
      events: persistedEvents,
    });

    if (statusSnap.state === "queued" || statusSnap.state === "running") {
      const meta: ActiveWorkerMeta = {
        taskId: task.id,
        attempt: attemptNum,
        requestId: task.pendingSpawnRequestId ?? `reattached-${task.id}`,
        runnerRunId: activeRunId,
        startedAt: recoveredMeta.startedAt,
        baseIntegrationSha: currentRun.expectedIntegrationSha,
        attemptBaseSha: attemptBase,
        contractVersion,
        ...(recoveredMeta.difficulty !== undefined
          ? { difficulty: recoveredMeta.difficulty }
          : {}),
        ...(recoveredMeta.escalatedFrom !== undefined
          ? { escalatedFrom: recoveredMeta.escalatedFrom }
          : {}),
        ...(recoveredMeta.modelUsed !== undefined
          ? { modelUsed: recoveredMeta.modelUsed }
          : {}),
        ...(recoveredMeta.thinkingUsed !== undefined
          ? { thinkingUsed: recoveredMeta.thinkingUsed }
          : {}),
        ...(recoveredMeta.usedDowngradedTier !== undefined
          ? { usedDowngradedTier: recoveredMeta.usedDowngradedTier }
          : {}),
      };
      host.sessions.reattachWorker(
        meta,
        activeRunId,
        formatWorkerSpawnLabel(task.id, attemptNum),
      );
      host.appendAudit({
        type: "recovery_action",
        action: "reattached_running_worker",
        taskId: task.id,
        details: activeRunId,
      });
    } else if (statusSnap.state === "completed") {
      host.store.revokeAttemptTokens(task.id);
      if (statusSnap.usage) {
        const totalBudget = host.store.addBudgetUsage(statusSnap.usage, false);
        host.appendAudit({
          type: "budget_updated",
          role: "troop-worker",
          runnerRunId: activeRunId ?? statusSnap.runId,
          usage: statusSnap.usage,
          totalBudget,
        });
      }

      const contractBlockers = findAttemptProvisionalContractBlockers(
        host.store,
        task.id,
        attemptNum,
      );
      if (contractBlockers.length > 0) {
        recoveredContractBlocker = true;
        await recordContractBlockedLocked(
          host,
          task,
          {
            attempt: attemptNum,
            startedAt: recoveredMeta.startedAt,
            baseIntegrationSha:
              host.getPinned()?.expectedIntegrationSha ??
              currentRun.expectedIntegrationSha,
            attemptBaseSha: attemptBase,
            contractVersion,
            ...(recoveredMeta.difficulty !== undefined
              ? { difficulty: recoveredMeta.difficulty }
              : {}),
            ...(recoveredMeta.modelUsed !== undefined
              ? { modelUsed: recoveredMeta.modelUsed }
              : {}),
            ...(recoveredMeta.thinkingUsed !== undefined
              ? { thinkingUsed: recoveredMeta.thinkingUsed }
              : {}),
          },
          contractBlockers.map((b) => b.summary).join("\n"),
          activeRunId,
          "recovery",
        );
      } else {
        enqueueCompletedWorkerForMergeLocked(
          host,
          task.id,
          attemptNum,
          activeRunId,
          "recovery",
        );
      }
    } else {
      host.store.revokeAttemptTokens(task.id);
      await recordWorkerInterruptedLocked(
        host,
        task,
        {
          attempt: attemptNum,
          startedAt: recoveredMeta.startedAt,
          baseIntegrationSha: currentRun.expectedIntegrationSha,
          attemptBaseSha: attemptBase,
          contractVersion,
          ...(recoveredMeta.difficulty !== undefined
            ? { difficulty: recoveredMeta.difficulty }
            : {}),
          ...(recoveredMeta.modelUsed !== undefined
            ? { modelUsed: recoveredMeta.modelUsed }
            : {}),
          ...(recoveredMeta.thinkingUsed !== undefined
            ? { thinkingUsed: recoveredMeta.thinkingUsed }
            : {}),
        },
        activeRunId,
        "Worker interrupted by controller restart or /reload",
        "recovery",
      );
    }
  }

  host.applyRecomputedStates();

  // State-specific cold-start status transitions.
  const postRun = host.requireRun();
  const hasContractBlocker =
    recoveredContractBlocker ||
    host.store.listPendingContractBlockers().length > 0;
  let shouldKickAutoResume = false;

  if (postRun.status === "running" || postRun.status === "verifying_final") {
    if (hasContractBlocker || !host.shouldAutoResumeOnRecover()) {
      const pauseReason: PauseReason = hasContractBlocker
        ? "contract_amendment"
        : "recovered";
      host.store.updateRun({ status: "paused", pauseReason });
      host.appendAudit({
        type: "run_status_changed",
        from: postRun.status,
        to: "paused",
        pauseReason,
        reason: hasContractBlocker
          ? "Cold-start recovery with pending contract_blocker"
          : "Cold-start recovery",
      });
    } else {
      // Clean cold-start /reload recovery: SQLite + Git integrity passed and
      // no contract_blocker exists -> auto-resume cleanly (bounded by
      // maxInterruptionsPerTask already enforced during reconciliation).
      if (postRun.status === "verifying_final") {
        host.store.updateRun({ status: "running", pauseReason: null });
        host.appendAudit({
          type: "run_status_changed",
          from: "verifying_final",
          to: "running",
          reason: "Clean cold-start recovery auto-resume",
        });
      }
      host.appendAudit({
        type: "recovery_action",
        action: "auto_reload_resumed",
        details: `Auto-resumed ${postRun.status} run after clean cold-start recovery`,
      });
      shouldKickAutoResume = true;
    }
  }

  host.emitStateChange();
  if (shouldKickAutoResume) {
    host.scheduleTick();
  }
}
