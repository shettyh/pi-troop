import type {
  BridgeBlackboardPostParams,
  BridgeProposeTaskParams,
} from "../src/bridge.ts";
import type {
  AttemptOutcome,
  BudgetState,
  RunConfig,
  RunStatus,
  TaskComplexity,
  TaskRisk,
  VerifierPolicy,
  WorkerExecutionMode,
} from "../src/types.ts";
import type { PersistedTroopConfig } from "../src/user-config.ts";

export interface ScoutTaskDraft {
  id: string;
  title: string;
  phase?: string;
  description: string;
  ownedPaths: string[];
  dependsOn: string[];
  acceptanceCriteria: string[];
  skipPerMergeVerify?: boolean;
  complexity?: TaskComplexity;
  risk?: TaskRisk;
}

export interface ScoutDraft {
  contractsMarkdown: string;
  suggestedPerMergeVerifyCommands: string[];
  suggestedFinalVerifyCommands: string[];
  suggestedPreserveVerifyCachePaths?: string[];
  tasks: ScoutTaskDraft[];
  assumptions: string[];
  risks: string[];
  swarmRecommendation: {
    recommended: boolean;
    rationale: string;
  };
}

export interface ReferenceAmendmentDraft {
  summary: string;
  amendedContractsMarkdown: string;
  reconciliationTasks: ScoutTaskDraft[];
  staleTaskDispositions: Array<{
    taskId: string;
    action: "reset" | "whitelist";
    rationale: string;
  }>;
}

export interface ReferenceWorkerStep {
  taskId: string;
  attempt?: number;
  contractVersion?: number;
  files: Record<string, string>;
  deleteFiles?: string[];
  blackboardPosts?: BridgeBlackboardPostParams[];
  readBlackboard?: boolean;
  proposals?: BridgeProposeTaskParams[];
  awaitTaskRunning?: string;
  awaitContractBlockerFromTask?: string;
}

export interface ReferenceAmendmentPlan {
  draft: ReferenceAmendmentDraft;
  whitelistedTaskIds?: string[];
}

export interface ReferenceDetachedReloadPlan {
  survivingTaskId: string;
  steerMessage: string;
  waitForIntegratedTaskId?: string;
  expectedBlackboardSummary?: string;
  postReloadBlackboardPost?: BridgeBlackboardPostParams;
}

export interface ReferenceScenario {
  draft: ScoutDraft;
  steps: ReferenceWorkerStep[];
  configOverrides?: Partial<RunConfig>;
  amendments?: ReferenceAmendmentPlan[];
  detachedReload?: ReferenceDetachedReloadPlan;
}

export type ScenarioCategory =
  | "parallel"
  | "refactor"
  | "trap"
  | "anti_swarm"
  | "large_repo";

export interface DogfoodScenario {
  id: string;
  title: string;
  description: string;
  goal: string;
  category?: ScenarioCategory;
  expectedSwarmRecommended?: boolean;
  expectedMinParallelism?: number;
  expectedContractSymbols?: string[];
  expectSkipPerMergeVerify?: boolean;
  files: Record<string, string>;
  perMergeVerifyCommands: string[];
  finalVerifyCommands: string[];
  acceptanceTests: Record<string, string>;
  gradeCommands: string[];
  reference: ReferenceScenario;
}

export interface GradeCommandOutput {
  command: string;
  exitCode: number;
  durationMs: number;
  stdout: string;
  stderr: string;
}

export interface GradeResult {
  scenarioId: string;
  ref: string;
  commitSha: string;
  passed: boolean;
  assertionsPassed?: number;
  assertionsTotal?: number;
  durationMs: number;
  commands: GradeCommandOutput[];
}

export type MastFailureBucket =
  | "scout_bad_split"
  | "worker_impl_bug"
  | "merge_friction"
  | "verifier_false_positive"
  | "infra_or_runtime";

export interface AttemptAttribution {
  taskId: string;
  attempt: number;
  outcome: Exclude<AttemptOutcome, "integrated">;
  bucket: MastFailureBucket;
  reason: string;
  workerHeadSha?: string;
  verifiedIntegrationSha?: string;
  falsePositiveChecked?: boolean;
  falsePositiveConfirmed?: boolean;
}

export interface FailureAttributionSummary {
  totalFailures: number;
  byBucket: Record<MastFailureBucket, number>;
  attempts: AttemptAttribution[];
  falsePositiveChecks: number;
  falsePositivesConfirmed: number;
}

export interface AdaptiveReviewMetrics {
  verifierPolicy?: VerifierPolicy;
  finalAdversarialReview?: boolean;
  verifiersRun: number;
  verifiersSkipped: number;
  verifierPassed: number;
  verifierRejected: number;
  finalReviewRun: boolean;
  finalReviewPassed?: boolean;
  autoRemediationsUsed: number;
  autoAmendmentsUsed: number;
  singleAgentFastPath: boolean;
}

export interface PhaseTimingMetrics {
  scoutMs: number;
  waveMs: number;
  mergeWaitMs: number;
  verifyCmdMs: number;
  verifierMs: number;
  finalReviewMs: number;
  outsideControllerMs?: number;
}

export interface RunTokenBreakdown {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  totalTokens: number;
  turns: number;
}

export interface SwarmRunMetrics {
  runId: string;
  status: RunStatus;
  contractVersion: number;
  workerExecutionMode: WorkerExecutionMode;
  tasksTotal: number;
  tasksIntegrated: number;
  tasksFailed: number;
  tasksSkipped: number;
  totalAttempts: number;
  attemptsByOutcome: Record<string, number>;
  stallDetections: number;
  proposalsTotal: number;
  proposalsApproved: number;
  proposalsRejected: number;
  proposalsDiscarded: number;
  contractAmendments: number;
  workerSteers: number;
  reattachedWorkers: number;
  blackboardCommitted: number;
  budget: BudgetState;
  tokens: RunTokenBreakdown;
  phases: PhaseTimingMetrics;
  durationMs: number;
  review: AdaptiveReviewMetrics;
  attribution: FailureAttributionSummary;
}

export interface MaterializedScenarioRepo {
  repoRoot: string;
  baseCommit: string;
}

export interface ReferenceSmokePhase2Summary {
  admittedTaskIds: string[];
  amendmentsApplied: number;
  reloaded: boolean;
  steeredTaskIds: string[];
  udsRequestsVerified: number;
}

export interface ReferenceSmokeResult {
  scenarioId: string;
  baselinePassed: boolean;
  preGradeFailed: boolean;
  runStatus: RunStatus;
  postGrade: GradeResult;
  metrics: SwarmRunMetrics;
  phase2?: ReferenceSmokePhase2Summary;
}

export interface ScoutEvalCase {
  id: string;
  title: string;
  category: ScenarioCategory;
  goal: string;
  files: Record<string, string>;
  expectedSwarmRecommended: boolean;
  expectedMinParallelism?: number;
  expectedContractSymbols?: string[];
  expectSkipPerMergeVerify?: boolean;
  referenceDraft: ScoutDraft;
}

export interface ScoutDraftScore {
  schemaValid: boolean;
  schemaErrors: string[];
  recommended: boolean;
  expectedSwarmRecommended: boolean;
  routingCorrect: boolean;
  taskCount: number;
  criticalPathLength: number;
  parallelismRatio: number;
  parallelismMet: boolean;
  pathTightnessScore: number;
  broadPatterns: string[];
  overlappingSiblingPairs: string[];
  slugScore: number;
  genericTaskIds: string[];
  contractCoverage: number;
  missingContractSymbols: string[];
  skipPerMergeVerifyMet: boolean;
  compositeScore: number;
  issues: string[];
}

export interface ScoutEvalCaseResult {
  caseId: string;
  title: string;
  category: ScenarioCategory;
  mode: "live" | "replay";
  durationMs: number;
  inputTokens: number;
  outputTokens: number;
  estimatedCostUsd: number;
  draft?: ScoutDraft;
  score?: ScoutDraftScore;
  error?: string;
}

export interface ScoutEvalSummary {
  totalCases: number;
  scoredCases: number;
  errorCases: number;
  schemaValidRate: number;
  routingAccuracy: number;
  swarmPrecision: number;
  swarmRecall: number;
  swarmF1: number;
  truePositives: number;
  trueNegatives: number;
  falsePositives: number;
  falseNegatives: number;
  avgParallelismOnSwarmCases: number;
  avgPathTightness: number;
  avgSlugScore: number;
  avgContractCoverage: number;
  avgCompositeScore: number;
  totalDurationMs: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  totalEstimatedCostUsd: number;
}

export interface ScoutEvalReport {
  timestamp: string;
  mode: "live" | "replay";
  model?: string;
  thinking?: string;
  summary: ScoutEvalSummary;
  cases: ScoutEvalCaseResult[];
}

export type BuiltinCompareArm = "single" | "troop";
export type CompareArm = BuiltinCompareArm | (string & {});

export interface CompareArmConfigEntry {
  name: string;
  config: PersistedTroopConfig;
  source?: string;
}

export interface CompareArmRunResult {
  scenarioId: string;
  arm: CompareArm;
  baseCommit?: string;
  passed: boolean;
  assertionsPassed?: number;
  assertionsTotal?: number;
  durationMs: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  totalTokens?: number;
  estimatedCostUsd: number;
  turns?: number;
  exitCode: number;
  grade?: GradeResult;
  metrics?: SwarmRunMetrics;
  humanInterventions: number;
  singleAgentFastPath: boolean;
  error?: string;
}

export interface CompareArmSummary {
  arm: CompareArm;
  total: number;
  passed: number;
  passRate: number;
  assertionsPassed?: number;
  assertionsTotal?: number;
  assertionPassRate?: number;
  avgDurationMs: number;
  medianDurationMs: number;
  totalDurationMs: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  totalCacheReadTokens: number;
  totalCacheWriteTokens: number;
  totalTokens: number;
  totalEstimatedCostUsd: number;
  totalHumanInterventions: number;
  fastPathCount: number;
  speedupVsSingle?: number;
  costRatioVsSingle?: number;
  inputTokenRatioVsSingle?: number;
  outputTokenRatioVsSingle?: number;
  totalTokenRatioVsSingle?: number;
  phaseTotalsMs?: PhaseTimingMetrics;
  attributionByBucket: Record<MastFailureBucket, number>;
  falsePositivesConfirmed: number;
}

export interface CompareScenarioRow {
  scenarioId: string;
  title: string;
  category: ScenarioCategory;
  baseCommit?: string;
  arms: Partial<Record<CompareArm, CompareArmRunResult>>;
}

export interface CompareReport {
  timestamp: string;
  model?: string;
  thinking?: string;
  arms: CompareArm[];
  armConfigs?: Record<string, PersistedTroopConfig>;
  checkFalsePositives: boolean;
  summaries: CompareArmSummary[];
  scenarios: CompareScenarioRow[];
}
