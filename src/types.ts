export type RunStatus =
  | "running"
  | "verifying_final"
  | "paused"
  | "completed"
  | "failed"
  | "aborted";

export type PauseReason =
  | "user"
  | "budget_exceeded"
  | "spawn_ceiling"
  | "task_failed"
  | "proposal_review"
  | "contract_amendment"
  | "verifier_error"
  | "verifier_escalation"
  | "final_verify_failed"
  | "recovered"
  | "integrity_error"
  | "setup_required";

export type TaskStatus =
  | "pending"
  | "ready"
  | "running"
  | "queued_for_merge"
  | "verifying"
  | "integrated"
  | "failed"
  | "blocked"
  | "skipped";

export type TroopRole =
  | "troop-scout"
  | "troop-worker"
  | "troop-verifier"
  | "troop-advisor";

export type RunnerRole = TroopRole;

export type AdvisorConsultationMode =
  | "plan_critique"
  | "stuck_diagnosis"
  | "triage_counsel";

export type AdvisorConfidence = "high" | "medium" | "low";

export interface AdvisorAdvice {
  mode: AdvisorConsultationMode;
  summary: string;
  rootCause?: string;
  recommendations: string[];
  contractGaps?: string[];
  riskFlags?: string[];
  confidence: AdvisorConfidence;
}

export type AdvisorRecordStatus = "running" | "completed" | "failed";

export interface AdvisorRecord {
  requestId: string;
  mode: AdvisorConsultationMode;
  taskId?: string;
  attempt?: number;
  status: AdvisorRecordStatus;
  model?: string;
  thinking?: string;
  startedAt: string;
  endedAt?: string;
  durationMs?: number;
  advice?: AdvisorAdvice;
  summary?: string;
  error?: string;
  usage?: RunUsage;
}

export interface ModelThinkingSpec {
  model: string;
  thinking?: string;
}

export interface ToolBudget {
  soft?: number;
  hard: number;
}

export type WorktreeNodeModulesMode =
  | "auto"
  | "setup_command"
  | "cow_clone"
  | "symlink";

export type ProposalPolicy = "human_gate" | "auto_admit";

export type TaskFailurePolicy = "continue_independent" | "pause_immediately";

export type WorkerExecutionMode = "delegation" | "rpc_detached";

export type VerifierPolicy = "off" | "adaptive" | "always";

export type TaskComplexity = "low" | "medium" | "high";

export type WorkerDifficulty = "easy" | "medium" | "hard";

export type TaskDifficultyInput = WorkerDifficulty | TaskComplexity;

export type TaskRisk = "low" | "medium" | "high";

export type ReviewLens =
  | "security"
  | "contracts"
  | "test_gaps"
  | "concurrency"
  | "correctness";

export interface RoleModelOverride {
  model?: string;
  thinking?: string;
}

export interface RunConfig {
  maxConcurrency: number;
  maxQueuedForMerge?: number;
  maxRetriesPerTask: number;
  maxInterruptionsPerTask: number;
  maxVerifierRetries: number;
  maxAutoRemediations?: number;
  maxAutoAmendments?: number;
  scoutToolBudget?: ToolBudget;
  verifierToolBudget?: ToolBudget;
  maxTotalSpawns?: number;
  subagentTimeoutMs?: number;
  stallTimeoutMs: number;
  maxBudgetUsd?: number;
  perMergeVerifyCommands: string[];
  finalVerifyCommands: string[];
  worktreeSetupCommand?: string;
  preserveVerifyCachePaths?: string[];
  worktreeNodeModulesMode: WorktreeNodeModulesMode;
  requireFreshVerifier: boolean;
  verifierPolicy: VerifierPolicy;
  finalAdversarialReview: boolean;
  autoApply: boolean;
  scopePolicy: "strict";
  protectedPaths: string[];
  proposalPolicy: ProposalPolicy;
  maxProposedTasksPerRun: number;
  maxProposalDepth: number;
  onTaskFailure: TaskFailurePolicy;
  workerExecutionMode: WorkerExecutionMode;
  roleModels?: Partial<Record<TroopRole, RoleModelOverride>>;
  workerTierModels?: Partial<Record<WorkerDifficulty, RoleModelOverride>>;
  complexityModels?: Partial<Record<TaskComplexity, RoleModelOverride>>;
  advisorModel?: ModelThinkingSpec;
  maxAdvisorCallsPerRun?: number;
}

export interface BudgetState {
  spawnsUsed: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  turns?: number;
  estimatedCostUsd: number;
}

export interface SwarmRun {
  schemaVersion: 1;
  id: string;
  goal: string;
  baseCommit: string;
  integrationBranch: string;
  expectedIntegrationSha: string;
  contractVersion: number;
  contractSha256: string;
  status: RunStatus;
  pauseReason?: PauseReason;
  targetBranch?: string;
  preApplyHeadSha?: string;
  appliedHeadSha?: string;
  autoRemediationsUsed?: number;
  autoAmendmentsUsed?: number;
  advisorCallsUsed?: number;
  lastFailureSignature?: string;
  createdAt: string;
  updatedAt: string;
  config: RunConfig;
  budget: BudgetState;
}

export type AttemptOutcome =
  | "scope_violation"
  | "rebase_conflict"
  | "verify_cmd_failed"
  | "verifier_rejected"
  | "worker_error"
  | "interrupted"
  | "contract_blocked"
  | "integrated";

export type VerifierBlockerCategory =
  | "contract_violation"
  | "acceptance_criteria_unmet"
  | "correctness_bug"
  | "security_or_regression";

export interface VerifierBlocker {
  category: VerifierBlockerCategory;
  path: string;
  line?: number;
  description: string;
  requiredFix: string;
}

export interface VerifierEscalation {
  kind: "contract_gap" | "upstream_bug";
  summary: string;
  affectedPaths?: string[];
  upstreamTaskId?: string;
}

export interface VerifierVerdict {
  pass: boolean;
  blockers: VerifierBlocker[];
  escalation?: VerifierEscalation;
  nonBlockingNotes: string[];
}

export interface WorkerRetryContext {
  lastFailedAttempt?: TaskAttempt;
  interruptedCountSinceLastFailure?: number;
  attemptRef?: string;
  inScopeRestored?: boolean;
  violatingPaths?: readonly string[];
  conflictingPaths?: readonly string[];
  conflictDiff?: string;
  failedCommand?: string;
  exitCode?: number;
  commandOutput?: string;
  dirtyPaths?: readonly string[];
  diffSummary?: string;
  contractAmendedNote?: string;
  advisorGuidance?: string;
}

export interface TaskAttempt {
  attempt: number;
  runId?: string;
  contractVersion: number;
  baseIntegrationSha: string;
  attemptBaseSha: string;
  verifiedIntegrationSha?: string;
  workerHeadSha?: string;
  outcome: AttemptOutcome;
  summary: string;
  verdict?: VerifierVerdict;
  difficulty?: WorkerDifficulty;
  modelUsed?: string;
  thinkingUsed?: string;
  usage?: RunUsage;
  startedAt: string;
  endedAt: string;
}

export interface IntegratedFileStat {
  path: string;
  previousPath?: string;
  addedLines: number;
  deletedLines: number;
  isBinary?: boolean;
}

export interface IntegratedSymbolSummary {
  file: string;
  signature: string;
}

export interface IntegratedTaskDigest {
  changedFiles: IntegratedFileStat[];
  exportedSymbols: IntegratedSymbolSummary[];
  truncatedFilesCount?: number;
  truncatedSymbolsCount?: number;
}

export interface TaskNode {
  id: string;
  title: string;
  phase?: string;
  description: string;
  dependsOn: string[];
  ownedPaths: string[];
  acceptanceCriteria: string[];
  verifyCommands?: string[];
  skipPerMergeVerify?: boolean;
  skipVerifier?: boolean;
  complexity?: TaskComplexity;
  difficulty?: WorkerDifficulty;
  risk?: TaskRisk;
  proposalDepth?: number;
  leaseHeld: boolean;
  unblockDependentsOnSkip?: boolean;
  status: TaskStatus;
  activeContractVersion?: number;
  integratedContractVersion?: number;
  retryResetAttempt?: number;
  attempts: TaskAttempt[];
  pendingSpawnRequestId?: string;
  activeRunId?: string;
  attemptBaseSha?: string;
  worktreePath?: string;
  worktreeBranch?: string;
  candidateCommitSha?: string;
  steeringNotes?: string[];
  integratedDigest?: IntegratedTaskDigest;
}

export type BlackboardEntryStatus = "provisional" | "committed" | "discarded";

export type BlackboardEntryKind =
  | "discovery"
  | "decision"
  | "warning"
  | "interface_note"
  | "contract_blocker";

export interface BlackboardEntry {
  id: string;
  taskId: string;
  attempt?: number;
  status: BlackboardEntryStatus;
  kind: BlackboardEntryKind;
  summary: string;
  paths?: string[];
  createdAt: string;
}

export type ProposalStatus = "pending" | "approved" | "rejected" | "discarded";

export interface ProposedTask {
  id: string;
  proposedByTaskId: string;
  proposedByAttempt: number;
  title: string;
  description: string;
  dependsOn: string[];
  blocks?: string[];
  ownedPaths: string[];
  acceptanceCriteria: string[];
  rationale: string;
  status: ProposalStatus;
  rejectionReason?: string;
  admittedTaskId?: string;
  createdAt?: string;
  updatedAt?: string;
}

export interface NonSpliceableBlockTarget {
  taskId: string;
  status: TaskStatus;
  leaseHeld: boolean;
}

export interface ProposalSpliceDiagnostics {
  proposal: ProposedTask;
  spliceableBlocks: string[];
  nonSpliceableBlocks: NonSpliceableBlockTarget[];
  missingBlocks?: string[];
}

export type WorkerTier = WorkerDifficulty;

export interface ActiveWorkerActivity {
  taskId: string;
  attempt: number;
  startedAt: string;
  lastActivityAt: string;
  currentAction?: string;
  toolName?: string;
  recentOutput?: string;
  stalled?: boolean;
  difficulty?: WorkerDifficulty;
  tier?: WorkerDifficulty;
  escalated?: boolean;
  escalatedFrom?: WorkerDifficulty;
  model?: string;
  thinking?: string;
}

export interface ActiveVerifierActivity {
  agentNodeId: string;
  taskId?: string;
  isFinal?: boolean;
  startedAt: string;
  lastActivityAt: string;
  currentAction?: string;
  toolName?: string;
  recentOutput?: string;
  model?: string;
  stalled?: boolean;
}

export interface ActiveAdvisorActivity {
  agentNodeId: string;
  requestId: string;
  mode?: AdvisorConsultationMode;
  taskId?: string;
  label?: string;
  startedAt: string;
  lastActivityAt: string;
  currentAction?: string;
  toolName?: string;
  recentOutput?: string;
  model?: string;
  thinking?: string;
  stalled?: boolean;
}

export type AgentTelemetryEvent =
  | {
      kind: "runner_event";
      agentNodeId: string;
      role: "scout" | "worker" | "verifier" | "final_verifier" | "advisor";
      label?: string;
      taskId?: string;
      scoutId?: string;
      advisorMode?: AdvisorConsultationMode;
      attempt?: number;
      model?: string;
      thinking?: string;
      tier?: WorkerTier;
      escalatedFrom?: WorkerTier;
      event: RunnerEvent;
      timestamp: string;
    }
  | {
      kind: "stalled";
      agentNodeId: string;
      stalled: boolean;
      timestamp: string;
    }
  | {
      kind: "verify_command";
      agentNodeId: string;
      command: string;
      exitCode: number;
      durationMs: number;
      outputSnippet?: string;
      dirtyPaths?: string[];
      timestamp: string;
    }
  | {
      kind: "verdict";
      agentNodeId: string;
      verdict: VerifierVerdict;
      lenses?: ReviewLens[];
      timestamp: string;
    }
  | {
      kind: "steer";
      agentNodeId: string;
      message: string;
      mode?: "live" | "retry_with_note" | "queued_note";
      timestamp: string;
    };

export interface TaskInspection {
  runId: string;
  task: TaskNode;
  blackboard: BlackboardEntry[];
  proposals: ProposedTask[];
  activeActivity?: ActiveWorkerActivity;
}

export interface TroopTriageContext {
  pauseReason: PauseReason;
  remediationsUsed: number;
  maxAutoRemediations: number;
  remediationsRemaining: number;
  amendmentsUsed: number;
  maxAutoAmendments: number;
  amendmentsRemaining: number;
  failureSignature?: string;
  stagnated: boolean;
  humanDecisionRequired: boolean;
  failedTasks: Array<{
    id: string;
    title: string;
    reason: string;
    lastAttemptOutcome?: AttemptOutcome;
  }>;
  pendingContractBlockers: BlackboardEntry[];
  diagnostic?: string;
}

export interface TroopStatusSnapshot {
  run: SwarmRun;
  tasks: TaskNode[];
  blackboardCount: number;
  recentBlackboard?: BlackboardEntry[];
  contractsMarkdown: string;
  activeWorkers: number;
  mergeQueueDepth: number;
  pendingProposalsCount?: number;
  pendingContractBlockersCount?: number;
  activeWorkerActivities?: Record<string, ActiveWorkerActivity>;
  activeVerifierActivities?: Record<string, ActiveVerifierActivity>;
  activeAdvisorActivities?: Record<string, ActiveAdvisorActivity>;
  advisorCalls?: number;
  recentAdvisorRecords?: AdvisorRecord[];
  lastDiagnostic?: string;
  activeVerifyingTaskId?: string;
  triageContext?: TroopTriageContext;
}

export interface UndoApplyResult {
  ok: boolean;
  revertedFromSha?: string;
  restoredHeadSha?: string;
  branchName?: string;
  error?: string;
  manualCommand?: string;
}

export interface SteerTaskResult {
  mode: "live" | "retry_with_note" | "queued_note";
  taskId: string;
  message: string;
}

export interface TroopCompletionSummary {
  runId: string;
  goal: string;
  status: RunStatus;
  pauseReason?: PauseReason;
  durationMs: number;
  budget: BudgetState;
  counts: {
    total: number;
    integrated: number;
    failed: number;
    skipped: number;
    blocked: number;
    active: number;
    queued: number;
  };
  tasks: Array<{
    id: string;
    title: string;
    phase?: string;
    status: TaskStatus;
    summary?: string;
    error?: string;
    commitSha?: string;
    ownedPaths: string[];
  }>;
  blackboardHighlights: Array<{
    id: string;
    category: string;
    title: string;
    body: string;
    authorTaskId?: string;
  }>;
  diffStat: string;
  contractsExcerpt: string;
  targetBranch?: string;
  preApplyHeadSha?: string;
  appliedHeadSha?: string;
}

export interface TroopExtensionBinding {
  runId: string;
  taskId: string;
  attempt: number;
  token: string;
  transport: "in_process" | "unix_socket";
  socketPath?: string;
}

export interface SpawnRequest {
  ownerRunId: string;
  nodeId: string;
  requestId: string;
  agent: TroopRole;
  task: string;
  cwd: string;
  context: "fresh";
  label?: string;
  model?: string;
  thinking?: string;
  timeoutMs?: number;
  outputSchema?: Record<string, unknown>;
  toolBudget?: { soft?: number; hard: number; block?: string[] | "*" };
  troopBinding?: TroopExtensionBinding;
  workerExecutionMode?: WorkerExecutionMode;
}

export interface RunUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  costUsd: number;
  turns?: number;
}

export interface RunnerStatusSnapshot {
  runId: string;
  state: "queued" | "running" | "completed" | "failed" | "stopped" | "unknown";
  usage?: RunUsage;
  lastActivityAt?: string;
}

export interface RunnerEvent {
  type: "started" | "progress" | "completed" | "failed" | "stopped";
  runId: string;
  requestId?: string;
  nodeId?: string;
  output?: string;
  structuredOutput?: unknown;
  error?: string;
  usage?: RunUsage;
  currentAction?: string;
  toolName?: string;
}

export interface RunnerAdapter {
  readonly name: string;
  readonly supportsSteer: boolean;
  isAvailable(): Promise<boolean>;
  spawn(req: SpawnRequest): Promise<{ runId: string }>;
  status(runIdOrAlias: string): Promise<RunnerStatusSnapshot>;
  steer(runId: string, message: string): Promise<void>;
  stop(runId: string): Promise<void>;
  onEvent(handler: (event: RunnerEvent) => void): () => void;
}

export interface TroopEventBase {
  schemaVersion: 1;
  timestamp: string;
  runId: string;
}

export type TroopEvent =
  | (TroopEventBase & {
      type: "run_created";
      goal: string;
      baseCommit: string;
    })
  | (TroopEventBase & {
      type: "run_status_changed";
      from: RunStatus;
      to: RunStatus;
      pauseReason?: PauseReason;
      reason?: string;
    })
  | (TroopEventBase & {
      type: "contract_frozen";
      contractVersion: number;
      contractSha256: string;
      taskCount: number;
    })
  | (TroopEventBase & {
      type: "task_status_changed";
      taskId: string;
      from: TaskStatus;
      to: TaskStatus;
      reason?: string;
    })
  | (TroopEventBase & {
      type: "task_added";
      taskId: string;
      title: string;
      beforeTaskId?: string;
    })
  | (TroopEventBase & {
      type: "lease_acquired";
      taskId: string;
      ownedPaths: string[];
    })
  | (TroopEventBase & {
      type: "lease_released";
      taskId: string;
      ownedPaths: string[];
      reason: string;
    })
  | (TroopEventBase & {
      type: "worker_spawned";
      taskId: string;
      attempt: number;
      requestId: string;
      runnerRunId: string;
      agent: TroopRole;
      difficulty?: WorkerDifficulty;
      escalatedFrom?: WorkerDifficulty;
      model?: string;
      thinking?: string;
      routingReasons?: string[];
    })
  | (TroopEventBase & {
      type: "attempt_recorded";
      taskId: string;
      attempt: number;
      outcome: AttemptOutcome;
      summary: string;
      workerHeadSha?: string;
      verifiedIntegrationSha?: string;
    })
  | (TroopEventBase & {
      type: "verify_command_finished";
      phase: "per_merge" | "final";
      taskId?: string;
      command: string;
      exitCode: number;
      durationMs: number;
      outputSnippet?: string;
      dirtyPaths?: string[];
    })
  | (TroopEventBase & {
      type: "verifier_verdict";
      taskId: string;
      attempt: number;
      verdict: VerifierVerdict;
      lenses?: ReviewLens[];
      verifierRetry: number;
    })
  | (TroopEventBase & {
      type: "verifier_skipped";
      taskId: string;
      attempt: number;
      policy: VerifierPolicy;
      reasons: string[];
    })
  | (TroopEventBase & {
      type: "final_verifier_verdict";
      verdict: VerifierVerdict;
      lenses: ReviewLens[];
      verifierRetry: number;
    })
  | (TroopEventBase & {
      type: "integration_advanced";
      taskId: string;
      previousSha: string;
      newSha: string;
    })
  | (TroopEventBase & {
      type: "blackboard_posted";
      entryId: string;
      taskId: string;
      attempt?: number;
      kind: BlackboardEntryKind;
      status: BlackboardEntryStatus;
    })
  | (TroopEventBase & {
      type: "blackboard_status_changed";
      taskId: string;
      attempt: number;
      from: BlackboardEntryStatus;
      to: BlackboardEntryStatus;
      count: number;
    })
  | (TroopEventBase & {
      type: "budget_updated";
      role: TroopRole;
      runnerRunId: string;
      usage: RunUsage;
      totalBudget: BudgetState;
    })
  | (TroopEventBase & {
      type: "recovery_action";
      action: string;
      taskId?: string;
      details?: string;
    })
  | (TroopEventBase & {
      type: "stall_detected";
      role: TroopRole;
      taskId?: string;
      requestId: string;
      runnerRunId?: string;
      idleMs: number;
    })
  | (TroopEventBase & {
      type: "proposal_created";
      proposalId: string;
      proposedByTaskId: string;
      proposedByAttempt: number;
      title: string;
      blocks?: string[];
    })
  | (TroopEventBase & {
      type: "proposal_resolved";
      proposalId: string;
      status: Exclude<ProposalStatus, "pending">;
      admittedTaskId?: string;
      rejectionReason?: string;
    })
  | (TroopEventBase & {
      type: "contract_amended";
      fromVersion: number;
      toVersion: number;
      contractSha256: string;
      summary: string;
      addedTaskIds: string[];
      whitelistedTaskIds: string[];
      resetTaskIds: string[];
      resolvedBlockersCount: number;
    })
  | (TroopEventBase & {
      type: "worker_steered";
      taskId: string;
      runnerRunId?: string;
      message: string;
      mode?: "live" | "retry_with_note" | "queued_note";
    })
  | (TroopEventBase & {
      type: "run_applied";
      mode: "auto" | "ff" | "merge" | "cherry-pick" | "branch";
      strategyUsed?: "ff" | "merge" | "cherry-pick" | "branch";
      targetBranch?: string;
      branchName?: string;
      preApplyHeadSha?: string;
      appliedHeadSha?: string;
      fallbackReason?: string;
    })
  | (TroopEventBase & {
      type: "run_undone";
      revertedFromSha: string;
      restoredHeadSha: string;
      branchName?: string;
    })
  | (TroopEventBase & {
      type: "dag_mutated";
      addedTaskIds: string[];
      updatedTaskIds: string[];
      retriedTaskIds: string[];
      skippedTaskIds: string[];
      steeredTaskIds: string[];
      approvedProposalIds: string[];
      rejectedProposalIds: string[];
      contractVersion?: number;
      contractSummary?: string;
      resumed: boolean;
      isAutonomousTurn?: boolean;
    })
  | (TroopEventBase & {
      type: "advisor_started";
      requestId: string;
      mode: AdvisorConsultationMode;
      taskId?: string;
      attempt?: number;
      model?: string;
      thinking?: string;
    })
  | (TroopEventBase & {
      type: "advisor_completed";
      requestId: string;
      mode: AdvisorConsultationMode;
      taskId?: string;
      attempt?: number;
      model?: string;
      thinking?: string;
      summary?: string;
      confidence?: AdvisorConfidence;
      recommendationsCount?: number;
      durationMs?: number;
      usage?: RunUsage;
    })
  | (TroopEventBase & {
      type: "advisor_failed";
      requestId: string;
      mode: AdvisorConsultationMode;
      taskId?: string;
      attempt?: number;
      model?: string;
      thinking?: string;
      error: string;
      durationMs?: number;
      usage?: RunUsage;
    })
  | (TroopEventBase & {
      type: "error";
      scope: string;
      taskId?: string;
      message: string;
    });
