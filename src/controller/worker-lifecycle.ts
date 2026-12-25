import { randomUUID } from "node:crypto";
import {
  DEFAULT_MAX_ADVISOR_CALLS_PER_RUN,
  resolveAdvisorModel,
} from "../config.ts";
import {
  countFailedAttempts,
  countInterruptedAttempts,
  selectNextDispatchTasks,
} from "../dag.ts";
import {
  buildWorkerPrompt,
  selectRetryFailureContext,
  type ResolvedRetryState,
  type WorkerRetryContext,
} from "../prompts.ts";
import { placeAttemptProposalHolds } from "../proposals.ts";
import { readRepoMemory } from "../repo-memory.ts";
import {
  resolveWorkerModelForTier,
  resolveWorkerRoutingForAttempt,
  type WorkerRoutingDecision,
} from "../routing-policy.ts";
import type { TroopStore } from "../store.ts";
import { formatWorkerSpawnLabel } from "../task-lookup.ts";
import type {
  AttemptOutcome,
  BlackboardEntry,
  IntegratedTaskDigest,
  ModelThinkingSpec,
  PauseReason,
  RoleModelOverride,
  RunConfig,
  RunnerEvent,
  SpawnRequest,
  SwarmRun,
  TaskAttempt,
  TaskNode,
  VerifierVerdict,
  WorkerDifficulty,
} from "../types.ts";
import { attemptRef, taskBranch, taskRef } from "../worktree.ts";
import {
  nextAttemptNumber,
  nowIso,
  type ActiveWorkerMeta,
  type ControllerHost,
} from "./types.ts";

export function modelSpecsEqual(
  a: RoleModelOverride | undefined,
  b: RoleModelOverride | undefined,
  inheritedThinking?: string,
): boolean {
  const normModel = (m: string | undefined): string | undefined => {
    const trimmed = m?.trim();
    return trimmed && trimmed.length > 0 ? trimmed : undefined;
  };
  const normThinking = (t: string | undefined): string | undefined => {
    const trimmed = t?.trim().toLowerCase();
    return trimmed && trimmed.length > 0 ? trimmed : undefined;
  };
  const modelA = normModel(a?.model);
  const modelB = normModel(b?.model);
  if (modelA !== modelB) return false;
  const fallbackThinking = normThinking(inheritedThinking);
  const thinkingA =
    normThinking(a?.thinking) ??
    (modelA !== undefined ? fallbackThinking : undefined);
  const thinkingB =
    normThinking(b?.thinking) ??
    (modelB !== undefined ? fallbackThinking : undefined);
  return thinkingA === thinkingB;
}

export function resolveAttemptModelSpec(
  attempt: Pick<TaskAttempt, "modelUsed" | "thinkingUsed" | "difficulty"> | undefined,
  config: Pick<RunConfig, "roleModels" | "workerTierModels" | "complexityModels">,
  sessionModel?: ModelThinkingSpec,
): RoleModelOverride | undefined {
  if (!attempt) return undefined;
  if (attempt.modelUsed !== undefined || attempt.thinkingUsed !== undefined) {
    return {
      ...(attempt.modelUsed !== undefined ? { model: attempt.modelUsed } : {}),
      ...(attempt.thinkingUsed !== undefined
        ? { thinking: attempt.thinkingUsed }
        : {}),
    };
  }
  const resolved = attempt.difficulty
    ? resolveWorkerModelForTier(config, attempt.difficulty)
    : config.roleModels?.["troop-worker"];
  return resolved ?? sessionModel;
}

export interface StuckTaskAdvisorEligibilityInput {
  run: SwarmRun;
  task: TaskNode;
  attemptNum: number;
  retryState: ResolvedRetryState;
  retryContext?: WorkerRetryContext;
  routing: Pick<WorkerRoutingDecision, "difficulty" | "escalatedFrom" | "model" | "thinking">;
  hasAttemptedForAttempt?: boolean;
  sessionModel?: ModelThinkingSpec;
}

export interface StuckTaskAdvisorDecision {
  shouldConsult: boolean;
  reason: string;
  advisorSpec?: ModelThinkingSpec;
  lastAttemptSpec?: RoleModelOverride;
  nextAttemptSpec?: RoleModelOverride;
}

/**
 * Pure, deterministic eligibility check for controller-mediated automatic
 * `stuck_diagnosis` advisor consultation before dispatching a retry worker.
 *
 * Enforces all strict guardrails:
 *  a) Explicit `models.advisor` configured (default off -> 0 calls)
 *  b) Retrying after failure (`attempt >= 2`, verifier rejection, or escalation retry)
 *     -> 0 calls on clean passing tasks
 *  c) `advisorCallsUsed < maxAdvisorCallsPerRun` and budget/spawn ceilings respected
 *  d) Strict `modelSpecsEqual` dedup against BOTH `lastAttemptSpec` and `nextAttemptSpec`
 */
export function evaluateStuckTaskAdvisorEligibility(
  input: StuckTaskAdvisorEligibilityInput,
): StuckTaskAdvisorDecision {
  const {
    run,
    task,
    attemptNum,
    retryState,
    retryContext,
    routing,
    hasAttemptedForAttempt,
    sessionModel,
  } = input;

  const advisorSpec = resolveAdvisorModel(run.config);
  if (!advisorSpec) {
    return { shouldConsult: false, reason: "advisor_off" };
  }

  if (hasAttemptedForAttempt || retryContext?.advisorGuidance?.trim()) {
    return { shouldConsult: false, reason: "already_advised" };
  }

  const isFailureRetry =
    retryState.kind === "failed_attempt" &&
    (attemptNum >= 2 ||
      retryState.attempt.outcome === "verifier_rejected" ||
      routing.escalatedFrom !== undefined);
  const isEscalationRetry =
    retryState.kind === "interrupted_only" &&
    routing.escalatedFrom !== undefined;

  if (!isFailureRetry && !isEscalationRetry) {
    return { shouldConsult: false, reason: "not_retry" };
  }

  const maxAdvisorCalls =
    run.config.maxAdvisorCallsPerRun ?? DEFAULT_MAX_ADVISOR_CALLS_PER_RUN;
  const advisorCallsUsed = run.advisorCallsUsed ?? 0;
  if (advisorCallsUsed >= maxAdvisorCalls) {
    return { shouldConsult: false, reason: "advisor_call_cap" };
  }

  const ceiling = checkCeilingsLocked(run);
  if (ceiling) {
    return { shouldConsult: false, reason: ceiling };
  }

  const lastAttempt =
    retryState.kind === "failed_attempt"
      ? retryState.attempt
      : task.attempts[task.attempts.length - 1];
  const lastAttemptSpec = resolveAttemptModelSpec(
    lastAttempt,
    run.config,
    sessionModel,
  );
  const rawNextSpec: RoleModelOverride | undefined =
    routing.model !== undefined || routing.thinking !== undefined
      ? {
          ...(routing.model !== undefined ? { model: routing.model } : {}),
          ...(routing.thinking !== undefined
            ? { thinking: routing.thinking }
            : {}),
        }
      : undefined;
  const nextAttemptSpec = rawNextSpec ?? sessionModel;

  if (modelSpecsEqual(advisorSpec, lastAttemptSpec, sessionModel?.thinking)) {
    return {
      shouldConsult: false,
      reason: "dedup_matches_last_attempt",
      advisorSpec,
      lastAttemptSpec,
      nextAttemptSpec,
    };
  }
  if (modelSpecsEqual(advisorSpec, nextAttemptSpec, sessionModel?.thinking)) {
    return {
      shouldConsult: false,
      reason: "dedup_matches_next_attempt",
      advisorSpec,
      lastAttemptSpec,
      nextAttemptSpec,
    };
  }

  return {
    shouldConsult: true,
    reason: "eligible",
    advisorSpec,
    lastAttemptSpec,
    nextAttemptSpec,
  };
}

export interface StuckTaskAdvisorRequest {
  task: TaskNode;
  attemptNum: number;
  advisorSpec: ModelThinkingSpec;
  contractsMarkdown: string;
  allTasks: readonly TaskNode[];
  retryContext?: WorkerRetryContext;
}

export interface StuckTaskAdvisorHooks {
  getSessionModel?: () => ModelThinkingSpec | undefined;
  startStuckTaskAdvisor: (req: StuckTaskAdvisorRequest) => void;
}

export function checkCeilingsLocked(run: SwarmRun): PauseReason | null {
  if (
    run.config.maxTotalSpawns !== undefined &&
    run.budget.spawnsUsed >= run.config.maxTotalSpawns
  ) {
    return "spawn_ceiling";
  }
  if (
    run.config.maxBudgetUsd !== undefined &&
    run.budget.estimatedCostUsd >= run.config.maxBudgetUsd
  ) {
    return "budget_exceeded";
  }
  return null;
}

export function verifyPinnedContractsLocked(host: ControllerHost): string {
  const run = host.requireRun();
  const expectedHash = host.getPinned()?.contractSha256 ?? run.contractSha256;
  return host.store.readContracts(expectedHash).markdown;
}

export function findAttemptProvisionalContractBlockers(
  store: TroopStore,
  taskId: string,
  attemptNum: number,
): BlackboardEntry[] {
  return store
    .readBlackboard({ kind: "contract_blocker", includeProvisional: true })
    .filter(
      (e) =>
        e.taskId === taskId &&
        e.attempt === attemptNum &&
        e.status === "provisional",
    );
}

/**
 * Resets a stale-contract task inside the caller's active SQLite transaction.
 * Shared by merge-lane pre-Step-0 checks and mid-run `mutateDag({ amendContracts })`.
 */
export function resetStaleContractTaskInTx(
  store: TroopStore,
  task: TaskNode,
  attemptNum: number,
  fromVersion: number,
  expectedIntegrationSha: string,
  summary: string,
  amendedNote: string,
  now: string,
): void {
  store.recordAttempt(task.id, {
    attempt: attemptNum,
    runId: task.activeRunId,
    contractVersion: task.activeContractVersion ?? fromVersion,
    baseIntegrationSha: expectedIntegrationSha,
    attemptBaseSha: task.attemptBaseSha ?? expectedIntegrationSha,
    verifiedIntegrationSha: expectedIntegrationSha,
    outcome: "contract_blocked",
    summary,
    startedAt: now,
    endedAt: now,
  });
  store.discardAttemptBlackboard(task.id, attemptNum, false);
  store.discardAttemptProposals(task.id, attemptNum, summary);
  store.setTaskRetryContext(task.id, { contractAmendedNote: amendedNote });
  store.updateTask(task.id, {
    status: "ready",
    leaseHeld: false,
    activeContractVersion: null,
    activeRunId: null,
    pendingSpawnRequestId: null,
    candidateCommitSha: null,
    integratedDigest: null,
    attemptBaseSha: expectedIntegrationSha,
  });
}

export async function recordContractBlockedLocked(
  host: ControllerHost,
  task: TaskNode,
  meta: {
    attempt: number;
    startedAt: string;
    baseIntegrationSha: string;
    attemptBaseSha: string;
    contractVersion: number;
    difficulty?: WorkerDifficulty;
    modelUsed?: string;
    thinkingUsed?: string;
  },
  blockerSummary: string,
  runnerRunId: string | undefined,
  mode: "live" | "recovery",
): Promise<void> {
  host.setLastDiagnostic(
    `Task "${task.id}" posted contract_blocker:\n${blockerSummary}`,
  );
  const run = host.requireRun();
  const integrationSha =
    host.getPinned()?.expectedIntegrationSha ?? run.expectedIntegrationSha;

  await host.worktree.rollbackWorkerWorktree(
    host.runId,
    task.id,
    meta.attemptBaseSha,
  );
  const zeroUnmerged = await host.worktree.isAncestor(
    meta.attemptBaseSha,
    integrationSha,
  );

  const now = nowIso();
  host.store.transaction(() => {
    host.store.recordAttempt(task.id, {
      attempt: meta.attempt,
      runId: runnerRunId,
      contractVersion: meta.contractVersion,
      baseIntegrationSha: meta.baseIntegrationSha,
      attemptBaseSha: meta.attemptBaseSha,
      outcome: "contract_blocked",
      summary: blockerSummary,
      ...(meta.difficulty !== undefined ? { difficulty: meta.difficulty } : {}),
      ...(meta.modelUsed !== undefined ? { modelUsed: meta.modelUsed } : {}),
      ...(meta.thinkingUsed !== undefined
        ? { thinkingUsed: meta.thinkingUsed }
        : {}),
      startedAt: meta.startedAt,
      endedAt: now,
    });
    host.store.discardAttemptBlackboard(task.id, meta.attempt, true);
    host.store.discardAttemptProposals(
      task.id,
      meta.attempt,
      "Discarded on contract_blocked",
    );
    host.store.setTaskRetryContext(task.id, null);
    host.store.updateTask(task.id, {
      status: "ready",
      leaseHeld: !zeroUnmerged,
      activeRunId: null,
      pendingSpawnRequestId: null,
    });
  });

  if (mode === "recovery") {
    host.appendAudit({
      type: "recovery_action",
      action: "recovered_contract_blocked_worker",
      taskId: task.id,
    });
    return;
  }

  host.appendAudit({
    type: "attempt_recorded",
    taskId: task.id,
    attempt: meta.attempt,
    outcome: "contract_blocked",
    summary: blockerSummary,
  });
  if (zeroUnmerged) {
    host.appendAudit({
      type: "lease_released",
      taskId: task.id,
      ownedPaths: [...task.ownedPaths],
      reason: "contract_blocked_zero_unmerged",
    });
  }
  host.initiateDrainPauseLocked("contract_amendment");
}

export function enqueueCompletedWorkerForMergeLocked(
  host: ControllerHost,
  taskId: string,
  attemptNum: number,
  activeRunId: string | undefined,
  mode: "live" | "recovery",
): void {
  host.store.transaction(() => {
    host.store.updateTask(taskId, {
      status: "queued_for_merge",
      activeRunId: activeRunId ?? null,
      pendingSpawnRequestId: null,
    });
    placeAttemptProposalHolds(host.store, taskId, attemptNum);
  });

  if (mode === "recovery") {
    host.appendAudit({
      type: "recovery_action",
      action: "recovered_completed_worker_to_queued",
      taskId,
    });
  } else {
    host.appendAudit({
      type: "task_status_changed",
      taskId,
      from: "running",
      to: "queued_for_merge",
    });
  }
}

export async function recordWorkerInterruptedLocked(
  host: ControllerHost,
  task: TaskNode,
  meta: {
    attempt: number;
    startedAt: string;
    baseIntegrationSha: string;
    attemptBaseSha: string;
    contractVersion: number;
    difficulty?: WorkerDifficulty;
    modelUsed?: string;
    thinkingUsed?: string;
  },
  runnerRunId: string | undefined,
  summary: string,
  mode: "live" | "recovery",
): Promise<void> {
  const run = host.requireRun();
  const now = nowIso();

  host.store.transaction(() => {
    host.store.recordAttempt(task.id, {
      attempt: meta.attempt,
      runId: runnerRunId,
      contractVersion: meta.contractVersion,
      baseIntegrationSha: meta.baseIntegrationSha,
      attemptBaseSha: meta.attemptBaseSha,
      outcome: "interrupted",
      summary,
      ...(meta.difficulty !== undefined ? { difficulty: meta.difficulty } : {}),
      ...(meta.modelUsed !== undefined ? { modelUsed: meta.modelUsed } : {}),
      ...(meta.thinkingUsed !== undefined
        ? { thinkingUsed: meta.thinkingUsed }
        : {}),
      startedAt: meta.startedAt,
      endedAt: now,
    });
    host.store.discardAttemptBlackboard(task.id, meta.attempt, false);
    host.store.discardAttemptProposals(task.id, meta.attempt, summary);
  });

  if (mode === "live") {
    host.appendAudit({
      type: "attempt_recorded",
      taskId: task.id,
      attempt: meta.attempt,
      outcome: "interrupted",
      summary,
    });
  }

  const refreshed = host.store.getTask(task.id)!;
  const interruptedCount = countInterruptedAttempts(refreshed);
  if (interruptedCount > run.config.maxInterruptionsPerTask) {
    host.store.transaction(() => {
      host.store.updateTask(task.id, {
        status: "failed",
        leaseHeld: false,
        activeRunId: null,
        pendingSpawnRequestId: null,
      });
      if (mode === "live") {
        host.applyRecomputedStates();
      }
    });
    if (mode === "live") {
      host.appendAudit({
        type: "lease_released",
        taskId: task.id,
        ownedPaths: [...task.ownedPaths],
        reason: "max_interruptions_exceeded",
      });
    }
    host.appendAudit({
      type: "task_status_changed",
      taskId: task.id,
      from: "running",
      to: "failed",
      reason: `Exceeded maxInterruptionsPerTask (${run.config.maxInterruptionsPerTask})`,
    });
    if (mode === "live" && run.config.onTaskFailure === "pause_immediately") {
      host.initiateDrainPauseLocked(
        "task_failed",
        `Task "${task.id}" exceeded maxInterruptionsPerTask`,
      );
    }
    return;
  }

  await host.worktree.rollbackWorkerWorktree(
    host.runId,
    task.id,
    meta.attemptBaseSha,
  );
  host.store.updateTask(task.id, {
    status: "ready",
    leaseHeld: true,
    activeRunId: null,
    pendingSpawnRequestId: null,
  });

  if (mode === "recovery") {
    host.appendAudit({
      type: "recovery_action",
      action: "interrupted_worker_rolled_back",
      taskId: task.id,
    });
  } else {
    host.appendAudit({
      type: "task_status_changed",
      taskId: task.id,
      from: "running",
      to: "ready",
      reason: "Interrupted; rolled back cleanly",
    });
  }
}

export interface WorkerBounceOptions {
  verifiedIntegrationSha?: string;
  workerHeadSha?: string;
  verdict?: VerifierVerdict;
  retryContext?: WorkerRetryContext;
  rollbackTargetSha?: string;
  updateAttemptBaseSha?: string;
  keepWorktreeOnFailure?: boolean;
}

export async function recordWorkerBounceLocked(
  host: ControllerHost,
  task: TaskNode,
  meta: ActiveWorkerMeta,
  outcome: Exclude<
    AttemptOutcome,
    "integrated" | "interrupted" | "contract_blocked"
  >,
  summary: string,
  runnerRunId: string | undefined,
  opts?: WorkerBounceOptions,
  defaultRollbackSha?: string,
): Promise<void> {
  const run = host.requireRun();
  const now = nowIso();

  host.store.transaction(() => {
    host.store.recordAttempt(task.id, {
      attempt: meta.attempt,
      runId: runnerRunId,
      contractVersion: meta.contractVersion,
      baseIntegrationSha: meta.baseIntegrationSha,
      attemptBaseSha: meta.attemptBaseSha,
      verifiedIntegrationSha: opts?.verifiedIntegrationSha,
      workerHeadSha: opts?.workerHeadSha,
      outcome,
      summary,
      verdict: opts?.verdict,
      ...(meta.difficulty !== undefined ? { difficulty: meta.difficulty } : {}),
      ...(meta.modelUsed !== undefined ? { modelUsed: meta.modelUsed } : {}),
      ...(meta.thinkingUsed !== undefined
        ? { thinkingUsed: meta.thinkingUsed }
        : {}),
      startedAt: meta.startedAt,
      endedAt: now,
    });
    host.store.discardAttemptBlackboard(task.id, meta.attempt, false);
    host.store.discardAttemptProposals(task.id, meta.attempt, summary);
    host.store.setTaskRetryContext(task.id, opts?.retryContext ?? null);
  });

  host.appendAudit({
    type: "attempt_recorded",
    taskId: task.id,
    attempt: meta.attempt,
    outcome,
    summary,
    workerHeadSha: opts?.workerHeadSha,
    verifiedIntegrationSha: opts?.verifiedIntegrationSha,
  });

  const refreshed = host.store.getTask(task.id)!;
  const failedAttempts = countFailedAttempts(refreshed);
  const willRetry = failedAttempts <= run.config.maxRetriesPerTask;
  const rollbackTarget = opts?.rollbackTargetSha ?? defaultRollbackSha;

  if (willRetry) {
    if (rollbackTarget) {
      await host.worktree.rollbackWorkerWorktree(
        host.runId,
        task.id,
        rollbackTarget,
      );
    }
    host.store.updateTask(task.id, {
      status: "ready",
      leaseHeld: true,
      activeRunId: null,
      pendingSpawnRequestId: null,
      candidateCommitSha: null,
      attemptBaseSha: opts?.updateAttemptBaseSha ?? meta.attemptBaseSha,
    });
    host.appendAudit({
      type: "task_status_changed",
      taskId: task.id,
      from: task.status,
      to: "ready",
      reason: `Retry after ${outcome} (${failedAttempts}/${run.config.maxRetriesPerTask})`,
    });
    return;
  }

  if (
    !opts?.keepWorktreeOnFailure &&
    rollbackTarget &&
    opts?.updateAttemptBaseSha
  ) {
    await host.worktree.rollbackWorkerWorktree(
      host.runId,
      task.id,
      rollbackTarget,
    );
  }
  host.store.transaction(() => {
    host.store.updateTask(task.id, {
      status: "failed",
      leaseHeld: false,
      activeRunId: null,
      pendingSpawnRequestId: null,
      candidateCommitSha: null,
      attemptBaseSha: opts?.updateAttemptBaseSha ?? meta.attemptBaseSha,
    });
    host.applyRecomputedStates();
  });
  host.appendAudit({
    type: "lease_released",
    taskId: task.id,
    ownedPaths: [...task.ownedPaths],
    reason: `exhausted_retries_${outcome}`,
  });
  host.appendAudit({
    type: "task_status_changed",
    taskId: task.id,
    from: task.status,
    to: "failed",
    reason: `Exhausted retries after ${outcome}`,
  });
  if (run.config.onTaskFailure === "pause_immediately") {
    host.initiateDrainPauseLocked(
      "task_failed",
      `Task "${task.id}" failed (${outcome})`,
    );
  }
}

export async function dispatchReadyTasksLocked(
  host: ControllerHost,
  advisorHooks?: StuckTaskAdvisorHooks,
): Promise<void> {
  const run = host.requireRun();
  if (run.status !== "running") return;

  const tasks = host.store.listTasks();
  const heldTaskIds = host.store.listHeldTaskIds();
  for (const id of host.getExtraHeldTaskIds()) {
    heldTaskIds.add(id);
  }
  const candidates = selectNextDispatchTasks(tasks, run.config, {
    caseInsensitive: host.worktree.caseInsensitive,
    heldTaskIds,
  });
  if (candidates.length === 0) return;

  for (const candidate of candidates) {
    const currentRun = host.requireRun();
    if (
      currentRun.status !== "running" ||
      host.getPendingDrainPauseReason() !== null
    ) {
      break;
    }

    const ceiling = checkCeilingsLocked(currentRun);
    if (ceiling) {
      host.initiateDrainPauseLocked(
        ceiling,
        ceiling === "budget_exceeded"
          ? `Budget ceiling reached ($${currentRun.budget.estimatedCostUsd.toFixed(4)} >= $${currentRun.config.maxBudgetUsd})`
          : `Spawn ceiling reached (${currentRun.budget.spawnsUsed} >= ${currentRun.config.maxTotalSpawns})`,
      );
      break;
    }

    const contractsMarkdown = verifyPinnedContractsLocked(host);

    if (advisorHooks) {
      const attemptNum = nextAttemptNumber(candidate);
      const retryState = selectRetryFailureContext(
        candidate,
        currentRun.contractVersion,
      );
      const retryContext = host.store.getTaskRetryContext(candidate.id);
      const allTasks = host.store.listTasks();
      const repoMemory = readRepoMemory(host.repoRoot);
      const routing = resolveWorkerRoutingForAttempt({
        config: currentRun.config,
        task: candidate,
        allTasks,
        contractsMarkdown,
        contractVersion: currentRun.contractVersion,
        repoMemory,
        attempts: candidate.attempts,
        retryResetAttempt: candidate.retryResetAttempt,
        caseInsensitive: host.worktree.caseInsensitive,
      });
      const hasAttemptedForAttempt =
        host.store.listAdvisorRecords({
          taskId: candidate.id,
          attempt: attemptNum,
          mode: "stuck_diagnosis",
        }).length > 0;
      const eligibility = evaluateStuckTaskAdvisorEligibility({
        run: currentRun,
        task: candidate,
        attemptNum,
        retryState,
        retryContext,
        routing,
        hasAttemptedForAttempt,
        sessionModel: advisorHooks.getSessionModel?.(),
      });
      if (eligibility.shouldConsult && eligibility.advisorSpec) {
        advisorHooks.startStuckTaskAdvisor({
          task: candidate,
          attemptNum,
          advisorSpec: eligibility.advisorSpec,
          contractsMarkdown,
          allTasks,
          retryContext,
        });
        continue;
      }
    }

    await dispatchSingleWorkerLocked(
      host,
      candidate,
      currentRun,
      contractsMarkdown,
    );
  }
}

async function dispatchSingleWorkerLocked(
  host: ControllerHost,
  task: TaskNode,
  run: SwarmRun,
  contractsMarkdown: string,
): Promise<void> {
  const wasLeased = task.leaseHeld;
  const attemptNum = nextAttemptNumber(task);
  const integrationSha =
    host.getPinned()?.expectedIntegrationSha ?? run.expectedIntegrationSha;

  // 1. Ensure worker worktree exists; advance cleanly if unleased with zero unmerged commits.
  const initialBase = task.attemptBaseSha ?? integrationSha;
  const wtPath = await host.worktree.ensureWorkerWorktree(
    host.runId,
    task.id,
    initialBase,
  );

  let attemptBaseSha = initialBase;
  if (!wasLeased && task.attemptBaseSha) {
    const adv = await host.worktree.advanceCleanWorkerWorktree(
      host.runId,
      task.id,
      task.attemptBaseSha,
      integrationSha,
    );
    if (adv.advanced) attemptBaseSha = adv.headSha;
  } else if (!wasLeased && !task.attemptBaseSha) {
    const resolvedIntegration =
      (await host.worktree.resolveRef(`${integrationSha}^{commit}`)) ??
      integrationSha;
    const currentBranchSha = await host.worktree.resolveRef(
      taskRef(host.runId, task.id),
    );
    if (currentBranchSha !== resolvedIntegration) {
      await host.worktree.rollbackWorkerWorktree(
        host.runId,
        task.id,
        resolvedIntegration,
      );
    }
    attemptBaseSha = resolvedIntegration;
  } else if (!task.attemptBaseSha) {
    attemptBaseSha = integrationSha;
  }

  // 2. Provision dependencies (setup command / CoW / symlink).
  const prov = await host.worktree.provisionWorktreeDeps(wtPath, run.config, {
    baseCommit: run.baseCommit,
    targetSha: attemptBaseSha,
    taskOwnedPaths: task.ownedPaths,
    signal: host.getVerifyAbortSignal(),
  });
  if (prov.strategy === "blocked") {
    const baseReason =
      prov.error ?? `Dependency provisioning blocked for task "${task.id}"`;
    const msg = baseReason.includes("Ensure repository dependencies")
      ? `Task "${task.id}": ${baseReason}`
      : `Task "${task.id}": ${baseReason}. Fix repository dependency setup and resume to continue.`;
    host.setLastDiagnostic(msg);
    host.appendAudit({
      type: "error",
      scope: "worktree_setup",
      taskId: task.id,
      message: msg,
    });
    host.initiateDrainPauseLocked("setup_required", msg);
    return;
  }
  if (prov.warning) {
    host.emitAlert(prov.warning, "warning");
  }

  // 3. Same-contract scope_violation pre-restoration of validated in-scope A/M/D edits.
  const retryState = selectRetryFailureContext(task, run.contractVersion);
  let retryContext: WorkerRetryContext | undefined =
    host.store.getTaskRetryContext(task.id);
  if (retryState.kind === "failed_attempt") {
    const lastFailed = retryState.attempt;
    if (
      lastFailed.outcome === "scope_violation" &&
      lastFailed.contractVersion === run.contractVersion &&
      attemptBaseSha === lastFailed.attemptBaseSha
    ) {
      const ref = attemptRef(host.runId, task.id, lastFailed.attempt);
      const refSha = await host.worktree.resolveRef(ref);
      if (refSha) {
        const scope = await host.worktree.checkScope(
          attemptBaseSha,
          refSha,
          task.ownedPaths,
          host.getPinned()?.protectedPaths ?? run.config.protectedPaths,
        );
        const restored = await host.worktree.restoreInScopeEdits(
          wtPath,
          attemptBaseSha,
          ref,
          scope.inScopeEntries,
        );
        retryContext = {
          ...retryContext,
          lastFailedAttempt: lastFailed,
          interruptedCountSinceLastFailure: retryState.interruptedCount,
          attemptRef: ref,
          inScopeRestored: restored.restored,
          violatingPaths: scope.violations.map((v) => v.path),
        };
      }
    }
  }

  // 4. Issue bearer token & write <worktreeGitDir>/pi-troop-binding.json pre-spawn.
  const isRpcDetached = run.config.workerExecutionMode === "rpc_detached";
  const workerBinding = await host.bridgeHost.issueWorkerBinding(
    task.id,
    attemptNum,
    wtPath,
    isRpcDetached,
  );

  const requestId = randomUUID();
  const startedAt = nowIso();
  const branch = taskBranch(host.runId, task.id);

  // 5. Persist running state + increment spawnsUsed BEFORE calling runner.spawn.
  host.store.transaction(() => {
    host.store.updateTask(task.id, {
      status: "running",
      leaseHeld: true,
      activeContractVersion: run.contractVersion,
      pendingSpawnRequestId: requestId,
      activeRunId: null,
      attemptBaseSha,
      worktreePath: wtPath,
      worktreeBranch: branch,
    });
    host.store.addBudgetUsage(undefined, true);
  });

  if (!wasLeased) {
    host.appendAudit({
      type: "lease_acquired",
      taskId: task.id,
      ownedPaths: [...task.ownedPaths],
    });
  }
  host.appendAudit({
    type: "task_status_changed",
    taskId: task.id,
    from: "ready",
    to: "running",
  });

  const updatedTask = host.store.getTask(task.id)!;
  const allTasks = host.store.listTasks();
  const upstreamDigests: Record<string, IntegratedTaskDigest> = {};
  if (updatedTask.dependsOn.length > 0) {
    const depSet = new Set(updatedTask.dependsOn);
    for (const parentTask of allTasks) {
      if (
        depSet.has(parentTask.id) &&
        parentTask.status === "integrated" &&
        parentTask.integratedDigest
      ) {
        upstreamDigests[parentTask.id] = parentTask.integratedDigest;
      }
    }
  }
  const prompt = buildWorkerPrompt({
    run: host.requireRun(),
    task: updatedTask,
    contractsMarkdown,
    allTasks,
    blackboardEntries: host.store.readBlackboard({
      callerTaskId: task.id,
      callerAttempt: attemptNum,
    }),
    ...(Object.keys(upstreamDigests).length > 0 ? { upstreamDigests } : {}),
    subdirPrefix: host.worktree.subdirPrefix,
    retryContext,
  });

  const repoMemory = readRepoMemory(host.repoRoot);
  const routing = resolveWorkerRoutingForAttempt({
    config: run.config,
    task: updatedTask,
    allTasks,
    contractsMarkdown,
    contractVersion: run.contractVersion,
    repoMemory,
    attempts: updatedTask.attempts,
    retryResetAttempt: updatedTask.retryResetAttempt,
    caseInsensitive: host.worktree.caseInsensitive,
  });
  const label = formatWorkerSpawnLabel(task.id, attemptNum);
  const spawnReq: SpawnRequest = {
    ownerRunId: host.runId,
    nodeId: `${task.id}:work:${attemptNum}`,
    requestId,
    agent: "troop-worker",
    task: prompt,
    cwd: wtPath,
    context: "fresh",
    label,
    model: routing.model,
    thinking: routing.thinking,
    ...(run.config.subagentTimeoutMs !== undefined
      ? { timeoutMs: run.config.subagentTimeoutMs }
      : {}),
    troopBinding: workerBinding,
    workerExecutionMode: run.config.workerExecutionMode,
  };

  const meta: ActiveWorkerMeta = {
    taskId: task.id,
    attempt: attemptNum,
    requestId,
    startedAt,
    baseIntegrationSha: integrationSha,
    attemptBaseSha,
    contractVersion: run.contractVersion,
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
  host.sessions.registerWorker(meta, label);
  host.emitStateChange();

  try {
    const { runId: runnerRunId } = await host.runner.spawn(spawnReq);
    host.sessions.attachWorkerRunId(meta, runnerRunId);
    const liveTask = host.store.getTask(task.id);
    if (liveTask && liveTask.status === "running") {
      host.store.updateTask(task.id, { activeRunId: runnerRunId });
    }
    host.appendAudit({
      type: "worker_spawned",
      taskId: task.id,
      attempt: attemptNum,
      requestId,
      runnerRunId,
      agent: "troop-worker",
      difficulty: routing.difficulty,
      ...(routing.escalatedFrom !== undefined
        ? { escalatedFrom: routing.escalatedFrom }
        : {}),
      ...(routing.model !== undefined ? { model: routing.model } : {}),
      ...(routing.thinking !== undefined ? { thinking: routing.thinking } : {}),
      routingReasons: routing.reasons,
    });
  } catch (err) {
    host.sessions.unregisterWorker(requestId);
    host.store.revokeAttemptTokens(task.id, attemptNum);
    const msg = err instanceof Error ? err.message : String(err);
    await recordWorkerBounceLocked(
      host,
      host.store.getTask(task.id)!,
      meta,
      "worker_error",
      `Worker spawn failed: ${msg}`,
      undefined,
      undefined,
      attemptBaseSha,
    );
  }
}

export async function handleWorkerTerminalEvent(
  host: ControllerHost,
  event: RunnerEvent,
): Promise<void> {
  await host.withLock(async () => {
    if (host.isClosed()) return;

    const meta = host.sessions.takeActiveWorkerForEvent(event);
    if (!meta) return;

    const task = host.store.getTask(meta.taskId);
    if (!task || task.status !== "running") return;

    host.store.revokeAttemptTokens(task.id, meta.attempt);
    if (event.usage) {
      const totalBudget = host.store.addBudgetUsage(event.usage, false);
      host.appendAudit({
        type: "budget_updated",
        role: "troop-worker",
        runnerRunId: event.runId,
        usage: event.usage,
        totalBudget,
      });
    }

    const contractBlockers = findAttemptProvisionalContractBlockers(
      host.store,
      task.id,
      meta.attempt,
    );
    if (contractBlockers.length > 0) {
      await recordContractBlockedLocked(
        host,
        task,
        meta,
        contractBlockers.map((b) => b.summary).join("\n"),
        event.runId,
        "live",
      );
      host.emitStateChange();
      host.scheduleTick();
      return;
    }

    if (event.type === "stopped") {
      await recordWorkerInterruptedLocked(
        host,
        task,
        meta,
        event.runId,
        event.error ?? "Worker cancelled or interrupted",
        "live",
      );
      host.emitStateChange();
      host.scheduleTick();
      return;
    }

    if (event.type === "failed") {
      await recordWorkerBounceLocked(
        host,
        task,
        meta,
        "worker_error",
        event.error ?? "Worker execution failed",
        event.runId,
        undefined,
        meta.attemptBaseSha,
      );
      host.emitStateChange();
      host.scheduleTick();
      return;
    }

    enqueueCompletedWorkerForMergeLocked(
      host,
      task.id,
      meta.attempt,
      event.runId,
      "live",
    );
    host.emitStateChange();
    host.scheduleTick();
  });
}
