import type {
  CreateFromPlanInput,
  CreateFromPlanOptions,
  MutateDagInput,
  MutateDagResult,
  TroopControllerOptions,
  TroopStatusSnapshot,
} from "../controller.ts";
import type {
  FleetRunsPublisher,
  PiLike,
  RuntimeRolesRegistrationResult,
} from "../runner/pi-subagents.ts";
import type {
  BlackboardEntry,
  BudgetState,
  PauseReason,
  RunnerAdapter,
  SwarmRun,
  TaskInspection,
  TroopEvent,
  TroopRole,
} from "../types.ts";
import type { UserConfigOptions } from "../user-config.ts";
import type {
  ApplyIntegrationMode,
  ApplyIntegrationResult,
  ApplyIntegrationStrategy,
  DiffStatAndPatchResult,
} from "../worktree.ts";

export type ApplyIntegrationModeWithAuto = ApplyIntegrationMode;

export type ApplyIntegrationResultLike = ApplyIntegrationResult;

export interface UndoIntegrationResultLike {
  ok: boolean;
  revertedFromSha?: string;
  restoredHeadSha?: string;
  branchName?: string;
  error?: string;
  manualCommand?: string;
}

export interface SteerTaskResultLike {
  mode: "live" | "retry_with_note" | "queued_note";
  taskId: string;
  message: string;
}

export interface TroopCompletionSummaryTaskLike {
  id: string;
  title: string;
  phase?: string;
  status: string;
  ownedPaths?: string[];
  summary?: string;
  error?: string;
  commitSha?: string;
  attempts?: number;
  lastOutcome?: string;
  lastSummary?: string;
}

export interface TroopCompletionSummaryHighlightLike {
  id?: string;
  category?: string;
  title?: string;
  body?: string;
  authorTaskId?: string;
  kind?: string;
  taskId?: string;
  summary?: string;
}

export interface TroopCompletionSummaryLike {
  runId: string;
  goal: string;
  status: string;
  pauseReason?: PauseReason;
  durationMs?: number;
  budget?: SwarmRun["budget"];
  counts?: {
    total: number;
    integrated: number;
    active?: number;
    queued?: number;
    failed: number;
    blocked: number;
    skipped: number;
  };
  tasks?: TroopCompletionSummaryTaskLike[];
  blackboardHighlights?: TroopCompletionSummaryHighlightLike[];
  diffStat?: string;
  contractsExcerpt?: string;
  targetBranch?: string;
  preApplyHeadSha?: string;
  appliedHeadSha?: string;
}

export interface TroopLandingState {
  runId: string;
  status: "applied" | "fallback_branch" | "failed" | "skipped" | "undone";
  strategyUsed?: ApplyIntegrationStrategy;
  targetBranch?: string;
  branchName?: string;
  preApplyHeadSha?: string;
  appliedHeadSha?: string;
  fallbackReason?: string;
  error?: string;
}

export interface TroopControllerLike {
  waitUntilSettled(): Promise<SwarmRun>;
  pause(opts?: { stopActive?: boolean; reason?: PauseReason }): Promise<unknown>;
  resume(opts?: {
    maxBudgetUsd?: number | null;
    maxTotalSpawns?: number | null;
    worktreeSetupCommand?: string;
    isAutonomousTurn?: boolean;
  }): Promise<unknown>;
  recordExternalBudget?(
    role: TroopRole,
    delta: BudgetState,
  ): Promise<void> | void;
  mutateDag?(mutation: MutateDagInput): Promise<MutateDagResult>;
  getBlackboard?(opts?: {
    taskId?: string;
    limit?: number;
  }): BlackboardEntry[];
  diff(taskId?: string): Promise<DiffStatAndPatchResult>;
  apply(
    mode: ApplyIntegrationModeWithAuto,
    branchName?: string,
  ): Promise<ApplyIntegrationResultLike>;
  undo?(): Promise<UndoIntegrationResultLike>;
  getCompletionSummary?(): Promise<TroopCompletionSummaryLike>;
  abort(): Promise<unknown>;
  clean(opts?: { deleteBranches?: boolean }): Promise<void>;
  getSnapshot(): TroopStatusSnapshot;
  inspectTask(taskId: string): TaskInspection;
  getRecentAuditEvents(limit?: number): TroopEvent[];
  getLastDiagnostic(): string | undefined;
  shutdown(): Promise<void>;
}

export interface PiTroopExtensionDeps {
  resolveRepoRoot(cwd: string): string | null;
  registerRoles(pi: PiLike): RuntimeRolesRegistrationResult;
  createFleetPublisher(sessionId: string): FleetRunsPublisher;
  createRunner(
    pi: PiLike,
    opts: {
      isAvailable: () => boolean;
      fleetPublisher: FleetRunsPublisher;
    },
  ): RunnerAdapter & { dispose?: () => void };
  createFromPlan(
    plan: CreateFromPlanInput,
    opts: CreateFromPlanOptions,
  ): Promise<TroopControllerLike>;
  openActive(
    opts: TroopControllerOptions,
  ): Promise<TroopControllerLike | null>;
  openLatestRun(
    opts: TroopControllerOptions,
  ): Promise<TroopControllerLike | null>;
  userConfigOpts?: UserConfigOptions;
  sessionStartRetryDelaysMs?: readonly number[];
}

export function formatError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
