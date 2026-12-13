import type { ProposalArbitrationResult } from "../proposals.ts";
import type { recomputeTaskStates } from "../dag.ts";
import type { TroopStore } from "../store.ts";
import type {
  ActiveWorkerActivity,
  BudgetState,
  PauseReason,
  RunConfig,
  RunStatus,
  RunnerAdapter,
  ScoutDraft,
  SpawnRequest,
  SteerTaskResult,
  SwarmRun,
  TaskComplexity,
  TaskInspection,
  TaskNode,
  TaskRisk,
  ToolBudget,
  TroopCompletionSummary,
  TroopEvent,
  TroopFollowupContext,
  TroopStatusSnapshot,
  TroopTriageContext,
  UndoApplyResult,
} from "../types.ts";
export type {
  ActiveWorkerActivity,
  SteerTaskResult,
  TaskInspection,
  TroopCompletionSummary,
  TroopFollowupContext,
  TroopTriageContext,
  UndoApplyResult,
};
import type { WorktreeManager } from "../worktree.ts";
import type { WorkerBridgeHost } from "./bridge-host.ts";
import type { RunnerSessionTracker } from "./runner-sessions.ts";

export interface TroopControllerOptions {
  repoRoot: string;
  cwd?: string;
  runner: RunnerAdapter;
  worktreeManager?: WorktreeManager;
  reattachedWorkerPollIntervalMs?: number;
  verifierRetryBackoffMs?: number;
  autoResumeOnRecover?: boolean;
  sessionContext?: string;
  onStateChange?: (snapshot: TroopStatusSnapshot) => void;
  onAlert?: (message: string, level: "info" | "warning" | "error") => void;
}

export interface StartScoutOptions extends TroopControllerOptions {
  config?: Partial<RunConfig>;
  baseRef?: string;
  sessionContext?: string;
  followupContext?: TroopFollowupContext;
}

export interface ApproveProposalOptions {
  dependsOn?: string[];
  blocks?: string[];
  ownedPaths?: string[];
}

export interface ApplyAmendmentOptions {
  whitelistedTaskIds?: string[];
}

export interface CreateFromPlanTaskInput {
  id: string;
  title: string;
  phase?: string;
  description: string;
  ownedPaths: string[];
  dependsOn?: string[];
  acceptanceCriteria: string[];
  complexity?: TaskComplexity;
  risk?: TaskRisk;
  skipPerMergeVerify?: boolean;
}

export interface CreateFromPlanInput {
  goal: string;
  contractsMarkdown: string;
  tasks: CreateFromPlanTaskInput[];
}

export interface CreateFromPlanOptions extends TroopControllerOptions {
  config?: Partial<RunConfig>;
  baseRef?: string;
  initialBudget?: Partial<BudgetState>;
  verifyCommandsSource?: string;
}

export interface MutateDagAddTaskInput extends CreateFromPlanTaskInput {
  beforeTaskIds?: string[];
}

export interface MutateDagUpdateTaskInput {
  taskId: string;
  title?: string;
  phase?: string | null;
  description?: string;
  appendDescription?: string;
  ownedPaths?: string[];
  dependsOn?: string[];
  addDependsOn?: string[];
  acceptanceCriteria?: string[];
  appendAcceptanceCriteria?: string[];
  complexity?: TaskComplexity;
  risk?: TaskRisk;
}

export interface MutateDagSteerTaskInput {
  taskId: string;
  message: string;
}

export interface MutateDagRetryTaskInput {
  taskId: string;
  hint?: string;
  ownedPaths?: string[];
}

export interface MutateDagSkipTaskInput {
  taskId: string;
  unblockDependents?: boolean;
}

export interface MutateDagApproveProposalInput {
  proposalId: string;
  dependsOn?: string[];
  blocks?: string[];
  ownedPaths?: string[];
}

export interface MutateDagRejectProposalInput {
  proposalId: string;
  reason?: string;
}

export interface MutateDagAmendContractsInput {
  contracts: string;
  summary: string;
  allowBreaking?: boolean;
  whitelistedTaskIds?: string[];
}

export interface MutateDagInput {
  amendContracts?: MutateDagAmendContractsInput;
  addTasks?: MutateDagAddTaskInput[];
  updateTasks?: MutateDagUpdateTaskInput[];
  steerTasks?: MutateDagSteerTaskInput[];
  retryTasks?: MutateDagRetryTaskInput[];
  skipTaskIds?: MutateDagSkipTaskInput[];
  approveProposals?: MutateDagApproveProposalInput[];
  rejectProposals?: MutateDagRejectProposalInput[];
  resume?: boolean;
  isAutonomousTurn?: boolean;
}

export interface MutateDagResult {
  ok: boolean;
  requiresConfirmation?: boolean;
  humanDecisionRequired?: boolean;
  reason?: string;
  affectedIntegratedTasks?: string[];
  contractsUnifiedDiff?: string;
  run?: SwarmRun;
  contractVersion?: number;
  addedTasks?: TaskNode[];
  updatedTaskIds?: string[];
  retriedTaskIds?: string[];
  skippedTaskIds?: string[];
  steeredResults?: SteerTaskResult[];
  steerFailures?: Array<{ taskId: string; error: string }>;
  warnings?: string[];
  approvedProposals?: Array<{ proposalId: string; taskId: string }>;
  rejectedProposalIds?: string[];
  resetTaskIds?: string[];
  whitelistedTaskIds?: string[];
  resolvedBlockersCount?: number;
  resumed?: boolean;
}

export interface AddTaskInput {
  id?: string;
  title: string;
  phase?: string;
  description: string;
  ownedPaths: string[];
  dependsOn?: string[];
  beforeTaskId?: string;
  acceptanceCriteria: string[];
  verifyCommands?: string[];
  skipPerMergeVerify?: boolean;
  skipVerifier?: boolean;
  complexity?: TaskComplexity;
  risk?: TaskRisk;
}

export interface PauseOptions {
  stopActive?: boolean;
  reason?: PauseReason;
}

export interface ResumeOptions {
  maxBudgetUsd?: number | null;
  maxTotalSpawns?: number | null;
  worktreeSetupCommand?: string;
  isAutonomousTurn?: boolean;
}

export interface SkipTaskOptions {
  unblockDependents?: boolean;
}

export interface RetryTaskOptions {
  hint?: string;
}

export interface ApplyDiagnosisOptions {
  beforeTaskId?: string;
  isAutoRemediation?: boolean;
  resetFailedTaskId?: string;
}

export interface CleanOptions {
  deleteBranches?: boolean;
}

export type AuditEventPayload = TroopEvent extends infer E
  ? E extends { schemaVersion: 1; timestamp: string; runId: string }
    ? Omit<E, "schemaVersion" | "timestamp" | "runId">
    : never
  : never;

export interface PinnedTaskFlags {
  verifyCommands?: readonly string[];
  skipPerMergeVerify: boolean;
  skipVerifier: boolean;
}

export interface PinnedRunIntegrity {
  contractSha256: string;
  expectedIntegrationSha: string;
  perMergeVerifyCommands: readonly string[];
  finalVerifyCommands: readonly string[];
  preserveVerifyCachePaths: readonly string[];
  protectedPaths: readonly string[];
  taskFlags: Map<string, PinnedTaskFlags>;
}

export interface ActiveWorkerMeta {
  taskId: string;
  attempt: number;
  requestId: string;
  runnerRunId?: string;
  startedAt: string;
  baseIntegrationSha: string;
  attemptBaseSha: string;
  contractVersion: number;
}

export interface EscalationContext {
  taskId: string;
  upstreamTaskId?: string;
  summary: string;
}

export interface ControllerHost {
  readonly runId: string;
  readonly repoRoot: string;
  readonly store: TroopStore;
  readonly worktree: WorktreeManager;
  readonly runner: RunnerAdapter;
  readonly sessions: RunnerSessionTracker;
  readonly bridgeHost: WorkerBridgeHost;

  isClosed(): boolean;
  withLock<T>(fn: () => Promise<T>): Promise<T>;
  requireRun(): SwarmRun;
  getInitialTaskCount(): number;
  getVerifierRetryBackoffMs(): number;
  shouldAutoResumeOnRecover(): boolean;
  getSessionContext(): string | undefined;

  getPinned(): PinnedRunIntegrity | undefined;
  pinFromStore(run: SwarmRun, tasks: readonly TaskNode[]): void;
  pinTaskFlags(task: Pick<TaskNode, "id" | "verifyCommands" | "skipPerMergeVerify" | "skipVerifier">): void;

  getCurrentDraft(): ScoutDraft | undefined;
  setCurrentDraft(draft: ScoutDraft | undefined): void;
  getFollowupContext(): TroopFollowupContext | undefined;
  getLastDiagnostic(): string | undefined;
  setLastDiagnostic(diagnostic: string): void;
  clearLastDiagnostic(): void;
  loadPersistedDiagnostic(): string | undefined;
  recordLastEscalation(ctx: EscalationContext): void;
  recordVerifierErrorTask(taskId: string): number;
  clearVerifierErrorTasks(): void;

  getPendingDrainPauseReason(): PauseReason | null;
  setPendingDrainPauseReason(reason: PauseReason | null): void;
  getVerifyAbortSignal(): AbortSignal;
  resetVerifyAbortController(): void;
  abortVerifyForMutation(): string[];
  isMergeLaneActive(): boolean;
  getExtraHeldTaskIds(): ReadonlySet<string>;
  markTaskStopping(taskId: string): void;
  unmarkTaskStopping(taskId: string): void;
  computeTriageContext(run: SwarmRun, tasks: readonly TaskNode[]): TroopTriageContext;
  steerTask(taskId: string, message: string): Promise<SteerTaskResult>;

  applyRecomputedStates(): ReturnType<typeof recomputeTaskStates>;
  appendAudit(payload: AuditEventPayload): void;
  emitStateChange(): void;
  emitAlert(message: string, level: "info" | "warning" | "error"): void;
  scheduleTick(): void;
  startLoop(): Promise<void>;

  completeRunLocked(): Promise<void>;
  handleFinalVerifyFailedLocked(
    diagnostic: string,
    failedCommand: string,
    errorText: string,
  ): void;
  initiateDrainPauseLocked(reason: PauseReason, alertMsg?: string): void;
  transitionToPausedLocked(reason: PauseReason): void;
  finalizeProposalArbitrationSideEffects(
    arbitration: ProposalArbitrationResult,
  ): void;
}

export const READ_SEARCH_BLOCK_TOOLS = ["read", "grep", "find", "ls"];

export function toDelegationToolBudget(
  budget: ToolBudget | undefined,
): SpawnRequest["toolBudget"] | undefined {
  if (!budget) return undefined;
  const out: NonNullable<SpawnRequest["toolBudget"]> = {
    hard: budget.hard,
    block: [...READ_SEARCH_BLOCK_TOOLS],
  };
  if (budget.soft !== undefined) {
    out.soft = budget.soft;
  }
  return out;
}

export function nowIso(): string {
  return new Date().toISOString();
}

export function isSettledRunStatus(status: RunStatus): boolean {
  return (
    status === "paused" ||
    status === "completed" ||
    status === "failed" ||
    status === "aborted"
  );
}

export function nextAttemptNumber(task: TaskNode): number {
  if (task.attempts.length === 0) return 1;
  return task.attempts[task.attempts.length - 1].attempt + 1;
}

export function makePinnedTaskFlags(
  task: Pick<TaskNode, "verifyCommands" | "skipPerMergeVerify" | "skipVerifier">,
): PinnedTaskFlags {
  return {
    verifyCommands: task.verifyCommands ? [...task.verifyCommands] : undefined,
    skipPerMergeVerify: Boolean(task.skipPerMergeVerify),
    skipVerifier: Boolean(task.skipVerifier),
  };
}

export function getVerifyResetConfig(
  run: SwarmRun,
  pinned?: PinnedRunIntegrity,
): Pick<RunConfig, "preserveVerifyCachePaths" | "protectedPaths"> {
  return {
    preserveVerifyCachePaths: pinned
      ? [...pinned.preserveVerifyCachePaths]
      : run.config.preserveVerifyCachePaths,
    protectedPaths: [
      ...(pinned?.protectedPaths ?? run.config.protectedPaths),
    ],
  };
}
