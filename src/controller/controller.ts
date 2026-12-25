import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import {
  DEFAULT_MAX_ADVISOR_CALLS_PER_RUN,
  VALID_ROLES,
  assertValidId,
  generateRunId,
  isResolvedRunConfig,
  resolveAdvisorModel,
  resolveRunConfig,
  sha256,
} from "../config.ts";
import {
  findConcurrentOwnedPathConflicts,
  isFailureOutcome,
  isMergeEligible,
  recomputeTaskStates,
  selectNextMergeTask,
  validateDag,
} from "../dag.ts";
import { formatDurationMs } from "../format-utils.ts";
import { writeFileAtomic } from "../io.ts";
import {
  ADVISOR_ADVICE_JSON_SCHEMA,
  buildAdvisorGuidanceSection,
  buildPlanCritiqueAdvisorPrompt,
  buildStuckTaskAdvisorPrompt,
  buildTriageAdvisorPrompt,
  formatAdvisorOutputInstructions,
  parseAdvisorAdvice,
  type PlanCritiqueTaskInput,
} from "../prompts.ts";
import {
  arbitrateDeferredProposals,
  buildProposalDiagnostics,
  type ProposalArbitrationResult,
} from "../proposals.ts";
import { updateRepoMemoryFromRun } from "../repo-memory.ts";
import { TroopStore, findActiveRun, getRunDir, isRunTerminal } from "../store.ts";
import { resolveTaskByRef } from "../task-lookup.ts";
import type {
  AdvisorAdvice,
  AdvisorConsultationMode,
  AdvisorRecord,
  BlackboardEntry,
  BudgetState,
  ModelThinkingSpec,
  PauseReason,
  ProposalSpliceDiagnostics,
  ProposalStatus,
  RunConfig,
  RunUsage,
  RunnerAdapter,
  SpawnRequest,
  SteerTaskResult,
  SwarmRun,
  TaskInspection,
  TaskNode,
  TroopCompletionSummary,
  TroopEvent,
  TroopRole,
  TroopStatusSnapshot,
  TroopTriageContext,
  UndoApplyResult,
} from "../types.ts";
import {
  WorktreeManager,
  integrationRef,
  taskBranch,
  taskRef,
  type ApplyIntegrationMode,
  type ApplyIntegrationResult,
  type DiffStatAndPatchResult,
} from "../worktree.ts";
import { WorkerBridgeHost } from "./bridge-host.ts";
import {
  TRIAGEABLE_PAUSE_REASONS,
  formatConcurrentConflictsError,
  mutateDagImpl,
  validateIntermediateSkipPerMergeVerify,
  validatePlanTaskInput,
} from "./dag-mutations.ts";
import { runFinalVerification, runMergeLane } from "./merge-pipeline.ts";
import { reconcileRunOnOpen } from "./recovery.ts";
import {
  RunnerSessionTracker,
  type ChildStallInfo,
} from "./runner-sessions.ts";
import {
  isSettledRunStatus,
  makePinnedTaskFlags,
  nextAttemptNumber,
  nowIso,
  type AuditEventPayload,
  type CleanOptions,
  type ControllerHost,
  type CreateFromPlanInput,
  type CreateFromPlanOptions,
  type EscalationContext,
  type MutateDagInput,
  type MutateDagResult,
  type PauseOptions,
  type PinnedRunIntegrity,
  type PinnedTaskFlags,
  type ResumeOptions,
  type TroopControllerOptions,
} from "./types.ts";
import {
  checkCeilingsLocked,
  dispatchReadyTasksLocked,
  handleWorkerTerminalEvent,
  modelSpecsEqual,
  recordWorkerInterruptedLocked,
  type StuckTaskAdvisorRequest,
} from "./worker-lifecycle.ts";

const LAST_DIAGNOSTIC_FILENAME = "last-diagnostic.txt";
const DEFAULT_AUDIT_LOGS_LIMIT = 20;
const MAX_AUDIT_LOGS_LIMIT = 200;
const DEFAULT_VERIFIER_RETRY_BACKOFF_MS = 250;
const DEFAULT_MAX_VERIFIER_RETRIES = 2;
const HUMAN_CHECKPOINT_PAUSE_REASONS: ReadonlySet<PauseReason> = new Set([
  "budget_exceeded",
  "spawn_ceiling",
  "setup_required",
  "integrity_error",
]);
const RECOVERABLE_TRIAGE_ADVISOR_PAUSE_REASONS: ReadonlySet<PauseReason> =
  new Set([
    "contract_amendment",
    "verifier_escalation",
    "final_verify_failed",
    "task_failed",
  ]);
const RECENT_ADVISOR_RECORDS_LIMIT = 12;

export interface ConsultAdvisorInput {
  mode: AdvisorConsultationMode;
  goal?: string;
  question?: string;
  contractsMd?: string;
  tasks?: readonly PlanCritiqueTaskInput[];
  taskId?: string;
  context?: string;
  perMergeVerifyCommands?: readonly string[];
  finalVerifyCommands?: readonly string[];
  advisorModelOverride?: ModelThinkingSpec;
  signal?: AbortSignal;
}

export interface ConsultAdvisorResult {
  ok: boolean;
  disabled?: boolean;
  skippedReason?: "advisor_off" | "maxBudgetUsd" | "spawn_ceiling" | "closed";
  requestId?: string;
  mode: AdvisorConsultationMode;
  taskId?: string;
  model?: string;
  thinking?: string;
  advice?: AdvisorAdvice;
  record?: AdvisorRecord;
  error?: string;
  durationMs?: number;
  usage?: RunUsage;
}

function formatAdvisorModelSpec(spec: ModelThinkingSpec): string {
  return spec.thinking ? `${spec.model}:${spec.thinking}` : spec.model;
}

function formatAdvisorModeLabel(mode: AdvisorConsultationMode): string {
  if (mode === "plan_critique") return "plan critique";
  if (mode === "stuck_diagnosis") return "stuck diagnosis";
  return "triage counsel";
}

function combineAbortSignals(
  a: AbortSignal,
  b: AbortSignal | undefined,
): { signal: AbortSignal; cleanup: () => void } {
  if (!b) {
    return { signal: a, cleanup: () => {} };
  }
  const ac = new AbortController();
  if (a.aborted || b.aborted) {
    ac.abort();
    return { signal: ac.signal, cleanup: () => {} };
  }
  const onAbort = () => ac.abort();
  a.addEventListener("abort", onAbort, { once: true });
  b.addEventListener("abort", onAbort, { once: true });
  return {
    signal: ac.signal,
    cleanup: () => {
      a.removeEventListener("abort", onAbort);
      b.removeEventListener("abort", onAbort);
    },
  };
}

function computeFailureSignature(
  kind: string,
  failingTarget: string,
  errorText: string,
): string {
  const normalizedTarget = failingTarget.trim().replace(/\s+/g, " ");
  const normalizedError = errorText
    .replace(/\x1b\[[0-9;]*[a-zA-Z]/g, "")
    .replace(/\/[^\s:'"]+\/\.pi\/troop\/[^\s:'"]+/g, "<worktree>")
    .replace(/\/(?:tmp|var\/folders|private\/var\/folders)\/[^\s:'"]+/g, "<tmp>")
    .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/g, "<ts>")
    .replace(/\b[0-9a-f]{7,40}\b/gi, "<sha>")
    .replace(/\b\d+(?:\.\d+)?(?:ms|s)\b/gi, "<dur>")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 1000);
  return sha256(
    `${kind.trim().toLowerCase()}|${normalizedTarget}|${normalizedError}`,
  );
}

export class TroopController {
  readonly runId: string;
  readonly repoRoot: string;
  readonly store: TroopStore;
  readonly worktree: WorktreeManager;
  readonly runner: RunnerAdapter;

  private readonly onStateChange?: (snapshot: TroopStatusSnapshot) => void;
  private readonly onAlert?: (
    message: string,
    level: "info" | "warning" | "error",
  ) => void;
  private readonly onAgentTelemetry?: TroopControllerOptions["onAgentTelemetry"];
  private readonly verifierRetryBackoffMs: number;
  private readonly autoResumeOnRecover: boolean;

  private readonly sessions: RunnerSessionTracker;
  private readonly bridgeHost: WorkerBridgeHost;
  private readonly host: ControllerHost;

  private lockChain: Promise<void> = Promise.resolve();
  private pinned?: PinnedRunIntegrity;
  private lastDiagnostic?: string;
  private lastEscalation?: EscalationContext;
  private readonly consecutiveVerifierErrorTasks = new Set<string>();
  private readonly stoppingTaskIds = new Set<string>();
  private readonly advisingTaskIds = new Set<string>();
  private readonly activeAdvisorPromises = new Set<Promise<void>>();
  private sessionModel?: ModelThinkingSpec;
  private triageAdvisorPromise: Promise<void> | null = null;
  private lastTriageAdvisorPauseSignature?: string;

  private mergeLanePromise: Promise<void> | null = null;
  private finalVerifyPromise: Promise<void> | null = null;
  private pendingDrainPauseReason: PauseReason | null = null;
  private verifyAbortController = new AbortController();
  private tickScheduled = false;
  private closed = false;
  private settledWaiters: Array<(run: SwarmRun) => void> = [];

  private constructor(
    runId: string,
    store: TroopStore,
    worktree: WorktreeManager,
    opts: TroopControllerOptions & { sessionModel?: ModelThinkingSpec },
  ) {
    this.runId = runId;
    this.repoRoot = worktree.repoRoot;
    this.store = store;
    this.worktree = worktree;
    this.runner = opts.runner;
    this.onStateChange = opts.onStateChange;
    this.onAlert = opts.onAlert;
    this.onAgentTelemetry = opts.onAgentTelemetry;
    this.sessionModel = opts.sessionModel;
    this.verifierRetryBackoffMs =
      typeof opts.verifierRetryBackoffMs === "number" &&
      Number.isFinite(opts.verifierRetryBackoffMs) &&
      opts.verifierRetryBackoffMs >= 0
        ? opts.verifierRetryBackoffMs
        : DEFAULT_VERIFIER_RETRY_BACKOFF_MS;
    this.autoResumeOnRecover = opts.autoResumeOnRecover !== false;

    this.sessions = new RunnerSessionTracker({
      runner: opts.runner,
      pollIntervalMs: opts.reattachedWorkerPollIntervalMs,
      isClosed: () => this.closed,
      getStallConfig: () => {
        if (this.closed) return { stallTimeoutMs: 0, isRpcDetached: false };
        try {
          const cfg = this.store.getRun()?.config;
          return {
            stallTimeoutMs: cfg?.stallTimeoutMs ?? 0,
            isRpcDetached: cfg?.workerExecutionMode === "rpc_detached",
          };
        } catch {
          return { stallTimeoutMs: 0, isRpcDetached: false };
        }
      },
      onWorkerTerminal: (event) => {
        void handleWorkerTerminalEvent(this.host, event).catch((err) => {
          const msg = err instanceof Error ? err.message : String(err);
          this.appendAudit({ type: "error", scope: "worker_event", message: msg });
          this.emitAlert(`Worker event error: ${msg}`, "error");
        });
      },
      onActivityChange: () => {
        this.emitStateChange();
      },
      onAgentTelemetry: (event) => {
        this.emitAgentTelemetry(event);
      },
      onStallDetected: (info) => {
        const idleSec = Math.max(1, Math.round(info.idleMs / 1000));
        const elapsedStr = formatDurationMs(info.elapsedMs);
        const detailParts = [`running ${elapsedStr}`];
        if (info.currentAction) {
          detailParts.push(`last action: ${info.currentAction}`);
        }
        const targetDesc = info.taskId
          ? `${info.label} (${info.role}, task "${info.taskId}")`
          : `${info.label} (${info.role})`;
        this.appendAudit({
          type: "stall_detected",
          role: info.role,
          taskId: info.taskId,
          requestId: info.requestId,
          runnerRunId: info.runnerRunId,
          idleMs: info.idleMs,
        });
        const isSteerableWorker =
          info.role === "troop-worker" &&
          info.isRpcDetached &&
          this.runner.supportsSteer &&
          Boolean(info.taskId);
        if (isSteerableWorker && info.runnerRunId) {
          // Stage 1 soft nudge for steerable detached workers (best-effort, does not reset watchdog).
          void this.runner
            .steer(
              info.runnerRunId,
              "Status check: you have been idle without progress. Please summarize progress or finish the task.",
            )
            .catch(() => {
              // Ignore soft-nudge delivery failures; Stage 2 will recycle if still wedged.
            });
        }
        const steerHint =
          isSteerableWorker && info.taskId
            ? `Inspect "${info.taskId}" in the tree widget (↓/Alt+T), ask Pi in chat to steer it or pause, or run /troop stop to abort.`
            : info.taskId
              ? `Inspect "${info.taskId}" in the tree widget (↓/Alt+T), ask Pi in chat to pause or retry it, or run /troop stop to abort.`
              : `Inspect the wave in the tree widget (↓/Alt+T), ask Pi in chat to pause or retry, or run /troop stop to abort.`;
        this.emitAlert(
          `Stall detected: ${targetDesc} has been quiet for ${idleSec}s (${detailParts.join(", ")}). ${steerHint}`,
          "warning",
        );
      },
      onStallRecycle: (info) => {
        void this.recycleStalledWorker(info).catch((err) => {
          const msg = err instanceof Error ? err.message : String(err);
          this.appendAudit({
            type: "error",
            scope: "stall_recycle",
            taskId: info.taskId,
            message: msg,
          });
          this.emitAlert(`Stall recycle error: ${msg}`, "error");
        });
      },
    });

    this.bridgeHost = new WorkerBridgeHost({
      runId,
      repoRoot: worktree.repoRoot,
      store,
      worktree,
      requireRun: () => this.requireRun(),
      touchTaskActivity: (taskId) => this.sessions.touchTaskActivity(taskId),
      appendAudit: (payload) => this.appendAudit(payload),
      emitStateChange: () => this.emitStateChange(),
      emitAlert: (msg, level) => this.emitAlert(msg, level),
      onContractBlockerPosted: () => {
        this.pendingDrainPauseReason = "contract_amendment";
      },
    });

    this.host = {
      runId: this.runId,
      repoRoot: this.repoRoot,
      store: this.store,
      worktree: this.worktree,
      runner: this.runner,
      sessions: this.sessions,
      bridgeHost: this.bridgeHost,
      isClosed: () => this.closed,
      withLock: (fn) => this.withLock(fn),
      requireRun: () => this.requireRun(),
      getVerifierRetryBackoffMs: () => this.verifierRetryBackoffMs,
      shouldAutoResumeOnRecover: () => this.autoResumeOnRecover,
      getPinned: () => this.pinned,
      pinFromStore: (run, tasks) => this.pinFromStore(run, tasks),
      pinTaskFlags: (task) => this.pinTaskFlags(task),
      setLastDiagnostic: (diag) => this.setLastDiagnostic(diag),
      clearLastDiagnostic: () => this.clearLastDiagnostic(),
      loadPersistedDiagnostic: () => this.loadPersistedDiagnostic(),
      recordLastEscalation: (ctx) => {
        this.lastEscalation = ctx;
      },
      recordVerifierErrorTask: (taskId) => {
        this.consecutiveVerifierErrorTasks.add(taskId);
        return this.consecutiveVerifierErrorTasks.size;
      },
      clearVerifierErrorTasks: () => {
        this.consecutiveVerifierErrorTasks.clear();
      },
      getPendingDrainPauseReason: () => this.pendingDrainPauseReason,
      setPendingDrainPauseReason: (reason) => {
        this.pendingDrainPauseReason = reason;
      },
      getVerifyAbortSignal: () => this.verifyAbortController.signal,
      resetVerifyAbortController: () => {
        this.verifyAbortController = new AbortController();
      },
      abortVerifyForMutation: () => {
        this.verifyAbortController.abort();
        const runIds = this.sessions.collectDelegationRunIdsByPrefix(
          "final:verify:",
        );
        this.verifyAbortController = new AbortController();
        return runIds;
      },
      isMergeLaneActive: () => this.mergeLanePromise !== null,
      getExtraHeldTaskIds: () => {
        if (this.advisingTaskIds.size === 0) return this.stoppingTaskIds;
        const merged = new Set(this.stoppingTaskIds);
        for (const id of this.advisingTaskIds) merged.add(id);
        return merged;
      },
      markTaskStopping: (taskId) => {
        this.stoppingTaskIds.add(taskId);
      },
      unmarkTaskStopping: (taskId) => {
        this.stoppingTaskIds.delete(taskId);
      },
      computeTriageContext: (run, tasks) =>
        this.computeTriageContext(run, tasks),
      steerTask: (taskId, message) => this.steerTask(taskId, message),
      applyRecomputedStates: () => this.applyRecomputedStates(),
      appendAudit: (payload) => this.appendAudit(payload),
      emitStateChange: () => this.emitStateChange(),
      emitAlert: (msg, level) => this.emitAlert(msg, level),
      scheduleTick: () => this.scheduleTick(),
      completeRunLocked: () => this.completeRunLocked(),
      handleFinalVerifyFailedLocked: (diag) =>
        this.handleFinalVerifyFailedLocked(diag),
      initiateDrainPauseLocked: (reason, msg) =>
        this.initiateDrainPauseLocked(reason, msg),
      transitionToPausedLocked: (reason) =>
        this.transitionToPausedLocked(reason),
      finalizeProposalArbitrationSideEffects: (arb) =>
        this.finalizeProposalArbitrationSideEffects(arb),
    };
  }

  // -------------------------------------------------------------------------
  // Static Constructors
  // -------------------------------------------------------------------------

  private static async resolveWorktreeManager(
    opts: TroopControllerOptions,
  ): Promise<WorktreeManager> {
    return opts.worktreeManager ?? WorktreeManager.create(opts.cwd ?? opts.repoRoot);
  }

  static async createFromPlan(
    plan: CreateFromPlanInput,
    opts: CreateFromPlanOptions & { sessionModel?: ModelThinkingSpec },
  ): Promise<TroopController> {
    if (!plan || typeof plan !== "object" || Array.isArray(plan)) {
      throw new Error("Plan must be an object with goal, contractsMarkdown, and tasks");
    }
    const trimmedGoal = typeof plan.goal === "string" ? plan.goal.trim() : "";
    if (!trimmedGoal) {
      throw new Error("Goal must be a non-empty string");
    }
    if (
      typeof plan.contractsMarkdown !== "string" ||
      plan.contractsMarkdown.trim().length === 0
    ) {
      throw new Error("contractsMarkdown must be a non-empty string");
    }
    if (!Array.isArray(plan.tasks) || plan.tasks.length === 0) {
      throw new Error("Plan must contain at least one task");
    }

    const normalizedTasks = plan.tasks.map((t, i) =>
      validatePlanTaskInput(t, `tasks[${i}]`),
    );

    const worktree = await TroopController.resolveWorktreeManager(opts);
    const active = findActiveRun(worktree.repoRoot);
    if (active) {
      throw new Error(
        `Active pi-troop run "${active.id}" (${active.status}) already exists in ${worktree.repoRoot}. Inspect via the tree widget (↓/Alt+T), ask Pi in chat to inspect, pause, or resume it, or run /troop stop to abort.`,
      );
    }

    const runnerWithCaps = opts.runner as RunnerAdapter & {
      supportsRpcSuppressNotify?: () => boolean;
    };
    const configAlreadyResolved = isResolvedRunConfig(opts.config);
    const mergedConfig = resolveRunConfig({
      ...opts.config,
      ...(configAlreadyResolved && opts.config?.scoutToolBudget === undefined
        ? { scoutToolBudget: null }
        : {}),
      ...(configAlreadyResolved && opts.config?.verifierToolBudget === undefined
        ? { verifierToolBudget: null }
        : {}),
      ...(opts.config?.maxVerifierRetries === undefined
        ? { maxVerifierRetries: DEFAULT_MAX_VERIFIER_RETRIES }
        : {}),
      ...(opts.config?.workerExecutionMode === undefined &&
      runnerWithCaps.supportsRpcSuppressNotify?.() === true
        ? { workerExecutionMode: "rpc_detached" }
        : {}),
    });

    const pathOpts = { caseInsensitive: worktree.caseInsensitive };
    const dagCheck = validateDag(
      normalizedTasks,
      mergedConfig.protectedPaths,
      pathOpts,
    );
    if (!dagCheck.valid) {
      throw new Error(`Invalid plan DAG: ${dagCheck.errors.join("; ")}`);
    }

    const conflicts = findConcurrentOwnedPathConflicts(normalizedTasks, pathOpts);
    if (conflicts.length > 0) {
      throw new Error(formatConcurrentConflictsError(conflicts));
    }

    validateIntermediateSkipPerMergeVerify(normalizedTasks, normalizedTasks);

    for (const cachePath of mergedConfig.preserveVerifyCachePaths ?? []) {
      const check = await worktree.isPreservableVerifyCachePath(
        worktree.repoRoot,
        cachePath,
        mergedConfig.protectedPaths,
      );
      if (!check.valid) {
        const reason =
          check.error ?? `Invalid preserveVerifyCachePath "${cachePath}"`;
        const hint = reason.includes("not ignored by Git")
          ? `Add "${cachePath}" to .gitignore or remove it from preserveVerifyCachePaths.`
          : `Remove or fix "${cachePath}" in preserveVerifyCachePaths (must be a canonical, untracked, Git-ignored path outside protectedPaths).`;
        throw new Error(`${reason}. ${hint}`);
      }
    }

    const baseCommit = await worktree.resolveCommitRef(opts.baseRef ?? "HEAD");
    const targetBranch = await worktree.getCurrentBranch();

    if (!mergedConfig.worktreeSetupCommand?.trim()) {
      const preFlight = await worktree.checkDependencyProvisioningPreFlight(
        mergedConfig,
        {
          baseCommit,
          targetSha: baseCommit,
          taskOwnedPaths: normalizedTasks.flatMap((t) => t.ownedPaths),
        },
      );
      if (preFlight.blocked) {
        const detail =
          preFlight.reason ??
          "Worktree dependency provisioning requires worktreeSetupCommand";
        throw new Error(
          `Cannot dispatch wave: ${detail}. Ensure repository dependencies and lockfiles support isolated worktrees and retry.`,
        );
      }
    }

    // All pre-flight validations passed; now initialize Git branches, worktree, and SQLite store.
    await worktree.ensureGitExclude();
    const runId = generateRunId();
    const runDir = getRunDir(worktree.repoRoot, runId);
    let store: TroopStore | undefined;
    let controller: TroopController | undefined;
    let branchesCreated = false;
    let loopStarted = false;

    try {
      await worktree.initIntegrationBranch(runId, baseCommit);
      branchesCreated = true;
      await worktree.ensureVerifyWorktree(runId, baseCommit);

      store = new TroopStore(worktree.repoRoot, runId);
      controller = new TroopController(runId, store, worktree, opts);

      const { sha256: contractHash } = store.writeContracts(
        plan.contractsMarkdown,
      );

      const isFiniteNonNeg = (v: unknown): v is number =>
        typeof v === "number" && Number.isFinite(v) && v >= 0;
      const sanitizeBudgetNum = (v: unknown): number =>
        isFiniteNonNeg(v) ? v : 0;
      const hasInitialBudget = opts.initialBudget !== undefined;
      const seededBudget: BudgetState | undefined = hasInitialBudget
        ? {
            spawnsUsed: Math.floor(
              sanitizeBudgetNum(opts.initialBudget?.spawnsUsed),
            ),
            inputTokens: Math.floor(
              sanitizeBudgetNum(opts.initialBudget?.inputTokens),
            ),
            outputTokens: Math.floor(
              sanitizeBudgetNum(opts.initialBudget?.outputTokens),
            ),
            ...(isFiniteNonNeg(opts.initialBudget?.cacheReadTokens)
              ? {
                  cacheReadTokens: Math.floor(
                    opts.initialBudget.cacheReadTokens,
                  ),
                }
              : {}),
            ...(isFiniteNonNeg(opts.initialBudget?.cacheWriteTokens)
              ? {
                  cacheWriteTokens: Math.floor(
                    opts.initialBudget.cacheWriteTokens,
                  ),
                }
              : {}),
            ...(isFiniteNonNeg(opts.initialBudget?.turns)
              ? { turns: Math.floor(opts.initialBudget.turns) }
              : {}),
            estimatedCostUsd: sanitizeBudgetNum(
              opts.initialBudget?.estimatedCostUsd,
            ),
          }
        : undefined;

      const createdRun = store.transaction(() => {
        let run = store!.createRun({
          goal: trimmedGoal,
          baseCommit,
          targetBranch,
          config: mergedConfig,
          status: "running",
          contractVersion: 1,
          contractSha256: contractHash,
          expectedIntegrationSha: baseCommit,
        });
        if (seededBudget) {
          run = store!.updateRun({ budget: seededBudget });
        }
        store!.insertTasks(
          normalizedTasks.map((t) => ({
            id: t.id,
            title: t.title,
            phase: t.phase,
            description: t.description,
            dependsOn: [...t.dependsOn],
            ownedPaths: [...t.ownedPaths],
            acceptanceCriteria: [...t.acceptanceCriteria],
            skipPerMergeVerify: t.skipPerMergeVerify,
            skipVerifier: false,
            complexity: t.complexity,
            difficulty: t.difficulty,
            risk: t.risk,
            proposalDepth: 0,
            leaseHeld: false,
            status: "pending",
            worktreeBranch: taskBranch(runId, t.id),
          })),
        );
        controller!.applyRecomputedStates();
        return run;
      });

      controller.pinFromStore(createdRun, store.listTasks());
      await controller.bridgeHost.install();

      controller.appendAudit({
        type: "run_created",
        goal: trimmedGoal,
        baseCommit: createdRun.baseCommit,
      });
      controller.appendAudit({
        type: "contract_frozen",
        contractVersion: 1,
        contractSha256: contractHash,
        taskCount: normalizedTasks.length,
      });
      controller.emitStateChange();
      loopStarted = true;
      await controller.tick();
      return controller;
    } catch (err) {
      if (controller) {
        if (loopStarted) {
          await controller.abort().catch(() => {});
        }
        await controller.shutdown().catch(() => {});
      } else if (store) {
        try {
          store.close();
        } catch {
          // Ignore close error on rollback.
        }
      }
      if (branchesCreated) {
        await worktree.cleanupRunWorktrees(runId, true).catch(() => {});
      }
      try {
        rmSync(runDir, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup of failed run dir.
      }
      throw err;
    }
  }

  static async openActive(
    opts: TroopControllerOptions & { sessionModel?: ModelThinkingSpec },
  ): Promise<TroopController | null> {
    const worktree = await TroopController.resolveWorktreeManager(opts);
    const active = findActiveRun(worktree.repoRoot);
    if (!active) return null;
    return TroopController.openRun(active.id, {
      ...opts,
      worktreeManager: worktree,
    });
  }

  static async openRun(
    runId: string,
    opts: TroopControllerOptions & { sessionModel?: ModelThinkingSpec },
  ): Promise<TroopController> {
    assertValidId(runId, "runId");
    const worktree = await TroopController.resolveWorktreeManager(opts);
    const store = new TroopStore(worktree.repoRoot, runId);
    if (!store.getRun()) {
      store.close();
      throw new Error(`Run "${runId}" does not exist in ${worktree.repoRoot}`);
    }

    const controller = new TroopController(runId, store, worktree, opts);
    try {
      await reconcileRunOnOpen(controller.host);
    } catch (err) {
      await controller.shutdown();
      throw err;
    }
    return controller;
  }

  setSessionModel(spec: ModelThinkingSpec | undefined): void {
    this.sessionModel = spec
      ? {
          model: spec.model,
          ...(spec.thinking !== undefined ? { thinking: spec.thinking } : {}),
        }
      : undefined;
  }

  // -------------------------------------------------------------------------
  // Atomic Live-DAG Mutations & Blackboard
  // -------------------------------------------------------------------------

  async mutateDag(mutation: MutateDagInput): Promise<MutateDagResult> {
    const res = await mutateDagImpl(this.host, mutation);
    if (res.ok && res.resumed && !mutation.isAutonomousTurn) {
      this.lastTriageAdvisorPauseSignature = undefined;
    }
    return res;
  }

  getBlackboard(opts?: { taskId?: string; limit?: number }): BlackboardEntry[] {
    this.requireRun();
    const limit =
      opts?.limit !== undefined && Number.isFinite(opts.limit)
        ? Math.min(MAX_AUDIT_LOGS_LIMIT, Math.max(1, Math.floor(opts.limit)))
        : undefined;
    return this.store.readBlackboard({
      includeProvisional: true,
      ...(opts?.taskId !== undefined ? { taskId: opts.taskId } : {}),
      ...(limit !== undefined ? { limit } : {}),
    });
  }

  // -------------------------------------------------------------------------
  // Scheduling Loop & Settling
  // -------------------------------------------------------------------------

  async tick(): Promise<void> {
    await this.withLock(async () => {
      if (this.closed) return;
      const run = this.requireRun();
      if (run.status !== "running") {
        this.maybeResolveSettled(run);
        return;
      }
      if (this.triageAdvisorPromise) {
        return;
      }

      this.applyRecomputedStates();

      // Re-arbitrate deferred proposals under auto_admit once in-flight blocks targets settle.
      if (
        !this.pendingDrainPauseReason &&
        run.config.proposalPolicy === "auto_admit"
      ) {
        const protectedPaths =
          this.pinned?.protectedPaths ?? run.config.protectedPaths;
        const deferredArb = this.store.transaction(() => {
          const arb = arbitrateDeferredProposals(
            this.store,
            this.runId,
            {
              proposalPolicy: run.config.proposalPolicy,
              maxProposalDepth: run.config.maxProposalDepth,
              maxProposedTasksPerRun: run.config.maxProposedTasksPerRun,
              protectedPaths: [...protectedPaths],
            },
            { caseInsensitive: this.worktree.caseInsensitive },
          );
          if (arb.autoAdmitted.length > 0 || arb.rejected.length > 0) {
            this.applyRecomputedStates();
          }
          return arb;
        });
        if (
          deferredArb.autoAdmitted.length > 0 ||
          deferredArb.rejected.length > 0
        ) {
          this.finalizeProposalArbitrationSideEffects({
            autoAdmitted: deferredArb.autoAdmitted,
            rejected: deferredArb.rejected,
            pendingReview: [],
          });
          this.emitStateChange();
        }
      }

      // 1. Unless draining toward a pause, start serialized merge lane and dispatch ready workers.
      if (!this.pendingDrainPauseReason) {
        if (!this.mergeLanePromise && !this.finalVerifyPromise) {
          const nextMerge = selectNextMergeTask(this.store.listTasks());
          if (nextMerge) {
            this.store.updateTask(nextMerge.id, { status: "verifying" });
            this.appendAudit({
              type: "task_status_changed",
              taskId: nextMerge.id,
              from: "queued_for_merge",
              to: "verifying",
            });
            this.emitStateChange();
            const mergeTaskId = nextMerge.id;
            this.mergeLanePromise = runMergeLane(this.host, mergeTaskId)
              .catch(async (err) => {
                if (this.closed) return;
                const msg = err instanceof Error ? err.message : String(err);
                try {
                  const liveRun = this.requireRun();
                  const intSha =
                    this.pinned?.expectedIntegrationSha ??
                    liveRun.expectedIntegrationSha;
                  await this.worktree.resetVerifyWorktree(
                    this.runId,
                    intSha,
                    liveRun.config,
                    { baseCommit: liveRun.baseCommit },
                  );
                } catch {
                  // Best-effort verify worktree reset on unexpected merge-lane error.
                }
                await this.withLock(async () => {
                  if (this.closed) return;
                  const liveTask = this.store.getTask(mergeTaskId);
                  if (liveTask && liveTask.status === "verifying") {
                    this.store.updateTask(mergeTaskId, {
                      status: "queued_for_merge",
                      candidateCommitSha: null,
                    });
                  }
                  const diag = `Merge/verify lane error for task "${mergeTaskId}": ${msg}`;
                  this.setLastDiagnostic(diag);
                  this.appendAudit({
                    type: "error",
                    scope: "merge_lane",
                    taskId: mergeTaskId,
                    message: msg,
                  });
                  this.initiateDrainPauseLocked("verifier_error", diag);
                  this.emitStateChange();
                });
              })
              .finally(() => {
                this.mergeLanePromise = null;
                this.scheduleTick();
              });
          }
        }

        await dispatchReadyTasksLocked(this.host, {
          getSessionModel: () => this.sessionModel,
          startStuckTaskAdvisor: (req) => this.startStuckTaskAdvisorLocked(req),
        });
      }

      // 2. Check drain completion or quiescence.
      const afterTasks = this.store.listTasks();
      const activeWorkerCount = afterTasks.filter(
        (t) => t.status === "running",
      ).length;
      const verifyingCount = afterTasks.filter(
        (t) => t.status === "verifying",
      ).length;

      if (this.pendingDrainPauseReason) {
        if (
          activeWorkerCount === 0 &&
          verifyingCount === 0 &&
          !this.mergeLanePromise &&
          !this.finalVerifyPromise &&
          !this.triageAdvisorPromise &&
          this.activeAdvisorPromises.size === 0
        ) {
          const reason = this.pendingDrainPauseReason;
          this.pendingDrainPauseReason = null;
          this.maybeAutoHealOrPauseLocked(reason);
        }
        return;
      }

      const taskMap = new Map(afterTasks.map((t) => [t.id, t]));
      const mergeEligibleCount = afterTasks.filter((t) =>
        isMergeEligible(t, taskMap),
      ).length;

      if (
        activeWorkerCount === 0 &&
        verifyingCount === 0 &&
        !this.mergeLanePromise &&
        !this.finalVerifyPromise &&
        !this.triageAdvisorPromise &&
        this.activeAdvisorPromises.size === 0 &&
        mergeEligibleCount === 0
      ) {
        const actionablePendingProposals = this.store
          .listProposals({ status: "pending" })
          .filter(
            (p) => taskMap.get(p.proposedByTaskId)?.status === "integrated",
          );
        if (actionablePendingProposals.length > 0) {
          this.transitionToPausedLocked("proposal_review");
          return;
        }

        const nonSkipped = afterTasks.filter((t) => t.status !== "skipped");
        const allIntegrated =
          nonSkipped.length > 0 &&
          nonSkipped.every((t) => t.status === "integrated");
        const anyFailed = afterTasks.some((t) => t.status === "failed");

        if (allIntegrated) {
          if (!this.finalVerifyPromise) {
            this.store.updateRun({ status: "verifying_final" });
            this.appendAudit({
              type: "run_status_changed",
              from: "running",
              to: "verifying_final",
            });
            this.emitStateChange();
            const verifySignal = this.verifyAbortController.signal;
            this.finalVerifyPromise = runFinalVerification(this.host)
              .catch(async (err) => {
                if (this.closed) return;
                const msg = err instanceof Error ? err.message : String(err);
                if (!verifySignal.aborted) {
                  try {
                    const liveRun = this.requireRun();
                    const intSha =
                      this.pinned?.expectedIntegrationSha ??
                      liveRun.expectedIntegrationSha;
                    await this.worktree.resetVerifyWorktree(
                      this.runId,
                      intSha,
                      liveRun.config,
                      { baseCommit: liveRun.baseCommit },
                    );
                  } catch {
                    // Best-effort verify worktree reset on unexpected final-verify error.
                  }
                }
                await this.withLock(async () => {
                  if (
                    this.closed ||
                    verifySignal.aborted ||
                    this.requireRun().status !== "verifying_final"
                  ) {
                    return;
                  }
                  const diag = `Final verification error: ${msg}`;
                  this.setLastDiagnostic(diag);
                  this.appendAudit({
                    type: "error",
                    scope: "verifying_final",
                    message: msg,
                  });
                  this.emitAlert(diag, "error");
                  this.transitionToPausedLocked("final_verify_failed");
                });
              })
              .finally(() => {
                this.finalVerifyPromise = null;
                if (this.closed) return;
                const live = this.store.getRun();
                if (live && isSettledRunStatus(live.status)) {
                  this.maybeResolveSettled(live);
                } else {
                  this.scheduleTick();
                }
              });
          }
          return;
        }

        if (anyFailed) {
          this.maybeAutoHealOrPauseLocked("task_failed");
          return;
        }

        if (nonSkipped.length === 0) {
          await this.completeRunLocked();
          return;
        }

        const anyReady = afterTasks.some((t) => t.status === "ready");
        if (
          !anyReady &&
          this.stoppingTaskIds.size === 0 &&
          this.advisingTaskIds.size === 0
        ) {
          const stuckTasks = nonSkipped.filter(
            (t) => t.status !== "integrated",
          );
          const stuckDesc = stuckTasks
            .map((t) => `${t.id} (${t.status})`)
            .join(", ");
          const diag = `Wave cannot make further progress: remaining non-integrated tasks are blocked or unmergeable: ${stuckDesc}. Skip/unblock, update dependencies, or retry tasks to proceed.`;
          this.setLastDiagnostic(diag);
          this.emitAlert(diag, "warning");
          this.transitionToPausedLocked("task_failed");
          return;
        }
      }
    });
  }

  waitUntilSettled(): Promise<SwarmRun> {
    const run = this.requireRun();
    if (
      this.closed ||
      (isSettledRunStatus(run.status) &&
        !this.mergeLanePromise &&
        !this.finalVerifyPromise &&
        !this.triageAdvisorPromise &&
        this.activeAdvisorPromises.size === 0)
    ) {
      return Promise.resolve(run);
    }
    return new Promise<SwarmRun>((resolve) => {
      this.settledWaiters.push(resolve);
    });
  }

  // -------------------------------------------------------------------------
  // Operator Controls
  // -------------------------------------------------------------------------

  async pause(opts?: PauseOptions): Promise<SwarmRun> {
    const reason: PauseReason = opts?.reason ?? "user";
    let activeRunIdsToStop: string[] = [];

    await this.withLock(async () => {
      const run = this.requireRun();
      if (isRunTerminal(run.status)) {
        throw new Error(
          `Cannot pause terminal run "${this.runId}" (${run.status})`,
        );
      }
      const wasPaused = run.status === "paused";
      if (wasPaused && !opts?.stopActive) return;

      if (!wasPaused) {
        this.pendingDrainPauseReason = reason;
      }
      if (opts?.stopActive) {
        this.verifyAbortController.abort();
        this.verifyAbortController = new AbortController();
        activeRunIdsToStop = this.sessions.collectActiveRunIds(
          this.store
            .listTasks()
            .filter((t) => t.status === "running" && t.activeRunId)
            .map((t) => t.activeRunId!),
        );
      }
    });

    for (const rId of activeRunIdsToStop) {
      await this.runner.stop(rId);
    }

    await this.withLock(async () => {
      const liveRun = this.requireRun();
      if (liveRun.status === "paused") {
        this.emitStateChange();
        this.maybeResolveSettled(liveRun);
        return;
      }
      const activeCount = this.store
        .listTasks()
        .filter((t) => t.status === "running" || t.status === "verifying").length;
      if (
        activeCount === 0 &&
        !this.mergeLanePromise &&
        !this.finalVerifyPromise &&
        !this.triageAdvisorPromise &&
        this.activeAdvisorPromises.size === 0
      ) {
        const pending = this.pendingDrainPauseReason ?? reason;
        this.pendingDrainPauseReason = null;
        this.transitionToPausedLocked(pending);
      }
    });

    return this.requireRun();
  }

  async resume(opts?: ResumeOptions): Promise<SwarmRun> {
    const resumed = await this.withLock(async () => {
      const run = this.requireRun();
      if (run.status !== "paused") {
        throw new Error(
          `Cannot resume run "${this.runId}" from status "${run.status}" (must be paused)`,
        );
      }
      if (run.pauseReason === "integrity_error") {
        throw new Error(
          `Cannot resume run "${this.runId}": integration branch diverged externally (integrity_error). Inspect the integration branch, then run /troop stop.`,
        );
      }

      if (opts?.isAutonomousTurn === true) {
        if (
          opts.maxBudgetUsd === null ||
          (opts.maxBudgetUsd !== undefined &&
            run.config.maxBudgetUsd !== undefined &&
            opts.maxBudgetUsd > run.config.maxBudgetUsd)
        ) {
          throw new Error(
            `Cannot raise or clear maxBudgetUsd during an autonomous turn (humanDecisionRequired).`,
          );
        }
        if (
          opts.maxTotalSpawns === null ||
          (opts.maxTotalSpawns !== undefined &&
            run.config.maxTotalSpawns !== undefined &&
            opts.maxTotalSpawns > run.config.maxTotalSpawns)
        ) {
          throw new Error(
            `Cannot raise or clear maxTotalSpawns during an autonomous turn (humanDecisionRequired).`,
          );
        }
        const triage = this.computeTriageContext(run, this.store.listTasks());
        if (
          (run.pauseReason !== undefined &&
            HUMAN_CHECKPOINT_PAUSE_REASONS.has(run.pauseReason)) ||
          triage.humanDecisionRequired === true
        ) {
          throw new Error(
            `Cannot autonomously resume run "${this.runId}": humanDecisionRequired is true (pauseReason: "${run.pauseReason ?? "unknown"}"). Wait for operator confirmation before resuming.`,
          );
        }
      }

      const nextConfig: RunConfig = { ...run.config };
      if (opts?.maxBudgetUsd === null) {
        delete nextConfig.maxBudgetUsd;
      } else if (opts?.maxBudgetUsd !== undefined) {
        if (
          typeof opts.maxBudgetUsd !== "number" ||
          !Number.isFinite(opts.maxBudgetUsd) ||
          opts.maxBudgetUsd <= 0
        ) {
          throw new Error(
            "maxBudgetUsd must be a positive number or null (unlimited)",
          );
        }
        nextConfig.maxBudgetUsd = opts.maxBudgetUsd;
      }
      if (opts?.maxTotalSpawns === null) {
        delete nextConfig.maxTotalSpawns;
      } else if (opts?.maxTotalSpawns !== undefined) {
        if (
          typeof opts.maxTotalSpawns !== "number" ||
          !Number.isSafeInteger(opts.maxTotalSpawns) ||
          opts.maxTotalSpawns < 1
        ) {
          throw new Error(
            "maxTotalSpawns must be a positive integer or null (unlimited)",
          );
        }
        nextConfig.maxTotalSpawns = opts.maxTotalSpawns;
      }
      if (opts?.worktreeSetupCommand !== undefined) {
        const trimmedSetup = opts.worktreeSetupCommand.trim();
        if (!trimmedSetup) {
          throw new Error("worktreeSetupCommand must be a non-empty command");
        }
        nextConfig.worktreeSetupCommand = trimmedSetup;
      }

      if (
        run.pauseReason === "budget_exceeded" &&
        nextConfig.maxBudgetUsd !== undefined &&
        run.budget.estimatedCostUsd >= nextConfig.maxBudgetUsd
      ) {
        throw new Error(
          `Budget ceiling still reached ($${run.budget.estimatedCostUsd.toFixed(4)} >= $${nextConfig.maxBudgetUsd}). Raise or clear maxBudgetUsd above current spend to resume.`,
        );
      }
      if (run.pauseReason === "spawn_ceiling") {
        const effectiveMaxSpawns = nextConfig.maxTotalSpawns;
        if (
          effectiveMaxSpawns !== undefined &&
          run.budget.spawnsUsed >= effectiveMaxSpawns
        ) {
          throw new Error(
            `Spawn ceiling still reached (${run.budget.spawnsUsed} >= ${effectiveMaxSpawns}). Raise or clear maxTotalSpawns above ${run.budget.spawnsUsed} to resume.`,
          );
        }
      }

      this.pendingDrainPauseReason = null;
      this.lastTriageAdvisorPauseSignature = undefined;
      this.verifyAbortController = new AbortController();
      this.consecutiveVerifierErrorTasks.clear();
      this.clearLastDiagnostic();

      const updated = this.store.updateRun({
        status: "running",
        pauseReason: null,
        ...(opts?.isAutonomousTurn === true
          ? {}
          : { lastFailureSignature: null }),
        config: nextConfig,
      });

      this.pinFromStore(updated, this.store.listTasks());
      await this.bridgeHost.install();
      this.applyRecomputedStates();

      this.appendAudit({
        type: "run_status_changed",
        from: "paused",
        to: "running",
        reason:
          opts?.isAutonomousTurn === true
            ? "Resumed autonomously"
            : opts?.worktreeSetupCommand !== undefined
              ? "Resumed by operator (updated worktreeSetupCommand)"
              : "Resumed by operator",
      });
      this.emitStateChange();
      return updated;
    });

    await this.tick();
    return resumed;
  }

  async diff(taskId?: string): Promise<DiffStatAndPatchResult> {
    const run = this.requireRun();
    if (!taskId) {
      const head =
        (await this.worktree.resolveRef(integrationRef(this.runId))) ??
        run.expectedIntegrationSha;
      return this.worktree.diffStatAndPatch(run.baseCommit, head);
    }

    const task = this.store.getTask(taskId);
    if (!task) throw new Error(`Unknown task "${taskId}"`);

    const branchSha = await this.worktree.resolveRef(
      taskRef(this.runId, taskId),
    );
    if (branchSha) {
      let base = task.attemptBaseSha ?? run.baseCommit;
      if (base === branchSha) {
        const lastAttempt = task.attempts[task.attempts.length - 1];
        base =
          lastAttempt?.verifiedIntegrationSha ??
          lastAttempt?.baseIntegrationSha ??
          run.baseCommit;
      }
      return this.worktree.diffStatAndPatch(base, branchSha);
    }

    const lastIntegrated = [...task.attempts]
      .reverse()
      .find((a) => a.outcome === "integrated" && a.verifiedIntegrationSha);
    if (lastIntegrated?.verifiedIntegrationSha) {
      return this.worktree.diffStatAndPatch(
        lastIntegrated.baseIntegrationSha,
        lastIntegrated.verifiedIntegrationSha,
      );
    }
    return { stat: "", patch: "", truncated: false };
  }

  async apply(
    mode: ApplyIntegrationMode,
    branchName?: string,
  ): Promise<ApplyIntegrationResult> {
    return this.withLock(async () => {
      const run = this.requireRun();
      if (run.status !== "completed") {
        return {
          ok: false,
          mode,
          error: `Run "${this.runId}" is "${run.status}"; only completed runs can be applied.`,
        };
      }
      const effectiveBranchName =
        mode === "auto"
          ? (branchName ?? `troop/result-${this.runId}`)
          : branchName;
      const res = await this.worktree.applyIntegration(
        integrationRef(this.runId),
        mode,
        effectiveBranchName,
      );
      if (res.ok) {
        const strategy =
          res.strategyUsed ?? (mode === "auto" ? undefined : mode);
        const landedOnCheckout =
          strategy === "ff" ||
          strategy === "merge" ||
          strategy === "cherry-pick";
        if (landedOnCheckout && res.preApplyHeadSha && res.appliedHeadSha) {
          this.store.updateRun({
            targetBranch: res.targetBranch ?? null,
            preApplyHeadSha: res.preApplyHeadSha,
            appliedHeadSha: res.appliedHeadSha,
          });
        }
        this.appendAudit({
          type: "run_applied",
          mode: res.mode,
          ...(strategy ? { strategyUsed: strategy } : {}),
          ...(res.targetBranch ? { targetBranch: res.targetBranch } : {}),
          ...(res.branchName ? { branchName: res.branchName } : {}),
          ...(res.preApplyHeadSha
            ? { preApplyHeadSha: res.preApplyHeadSha }
            : {}),
          ...(res.appliedHeadSha ? { appliedHeadSha: res.appliedHeadSha } : {}),
          ...(res.fallbackReason ? { fallbackReason: res.fallbackReason } : {}),
        });
        this.emitStateChange();
      }
      return res;
    });
  }

  async undo(): Promise<UndoApplyResult> {
    return this.withLock(async () => {
      const run = this.requireRun();
      const preSha = run.preApplyHeadSha;
      const appliedSha = run.appliedHeadSha;

      if (!preSha || !appliedSha) {
        return {
          ok: false,
          error:
            "Cannot undo: no applied commit range is recorded for this run (it was not landed directly onto a branch or was already undone).",
        };
      }

      const manualCommand = `git revert ${preSha}..${appliedSha}`;

      const currentBranch = await this.worktree.getCurrentBranch();
      if (run.targetBranch) {
        if (!currentBranch) {
          return {
            ok: false,
            error: `Cannot undo: repository is on detached HEAD (expected branch "${run.targetBranch}").`,
            manualCommand,
          };
        }
        if (currentBranch !== run.targetBranch) {
          return {
            ok: false,
            error: `Cannot undo: checked-out branch is "${currentBranch}", expected "${run.targetBranch}".`,
            manualCommand,
          };
        }
      } else if (currentBranch) {
        return {
          ok: false,
          error: `Cannot undo: run was applied on detached HEAD, but repository is now on branch "${currentBranch}".`,
          manualCommand,
        };
      }

      const headSha = await this.worktree.resolveRef("HEAD");
      if (!headSha || headSha !== appliedSha) {
        return {
          ok: false,
          error: `Cannot undo: HEAD is at ${headSha ? headSha.slice(0, 8) : "unknown"}, expected applied commit ${appliedSha.slice(0, 8)} (newer commits exist on this branch).`,
          manualCommand,
        };
      }

      const isClean = await this.worktree.isWorkingTreeClean();
      if (!isClean) {
        return {
          ok: false,
          error:
            "Cannot undo: working tree has uncommitted changes. Commit or stash them first.",
          manualCommand,
        };
      }

      const resolvedPre = await this.worktree.resolveRef(`${preSha}^{commit}`);
      if (!resolvedPre) {
        return {
          ok: false,
          error: `Cannot undo: pre-apply commit ${preSha.slice(0, 8)} is not reachable in git.`,
          manualCommand,
        };
      }

      const resetRes = await this.worktree.resetMerge(resolvedPre);
      if (!resetRes.ok) {
        return {
          ok: false,
          error: `Cannot undo safely without overwriting working tree files: ${resetRes.error}`,
          manualCommand,
        };
      }
      this.store.updateRun({ appliedHeadSha: null });
      this.appendAudit({
        type: "run_undone",
        revertedFromSha: appliedSha,
        restoredHeadSha: resolvedPre,
        ...(currentBranch ? { branchName: currentBranch } : {}),
      });
      this.emitStateChange();

      return {
        ok: true,
        revertedFromSha: appliedSha,
        restoredHeadSha: resolvedPre,
        ...(currentBranch ? { branchName: currentBranch } : {}),
      };
    });
  }

  listProposals(status?: ProposalStatus): ProposalSpliceDiagnostics[] {
    const proposals = this.store.listProposals(status ? { status } : undefined);
    return buildProposalDiagnostics(proposals, this.store.listTasks());
  }

  async steerTask(taskId: string, message: string): Promise<SteerTaskResult> {
    const trimmed = message.trim();
    if (!trimmed) {
      throw new Error("Steer message must be a non-empty string");
    }

    type SteerPlan =
      | { kind: "live"; runnerRunId: string }
      | {
          kind: "restart_running";
          runnerRunId?: string;
          expectedActiveRunId?: string;
          expectedPendingSpawnRequestId?: string;
          currentAttempt: number;
          rollbackSha: string;
        }
      | { kind: "done"; result: SteerTaskResult };

    let shouldKickLoop = false;
    const plan = await this.withLock<SteerPlan>(async () => {
      const run = this.requireRun();
      const task = this.store.getTask(taskId);
      if (!task) throw new Error(`Unknown task "${taskId}"`);

      if (task.status === "running") {
        const canLiveSteer =
          run.config.workerExecutionMode === "rpc_detached" &&
          this.runner.supportsSteer;
        const activeRunId =
          task.activeRunId ?? this.sessions.findActiveRunIdForTask(taskId);

        if (canLiveSteer && activeRunId) {
          return { kind: "live", runnerRunId: activeRunId };
        }

        // Delegation / non-live-steerable fallback:
        // Detach active worker BEFORE stopping so any stopped/late event from the
        // cancelled worker cannot race or burn failure/interruption escalation.
        const detachedMeta = this.sessions.detachActiveWorkerForTask(taskId);
        const runnerRunId = activeRunId ?? detachedMeta?.runnerRunId;
        const currentAttempt = detachedMeta?.attempt ?? nextAttemptNumber(task);
        const rollbackSha =
          task.attemptBaseSha ??
          detachedMeta?.attemptBaseSha ??
          this.pinned?.expectedIntegrationSha ??
          run.expectedIntegrationSha;

        this.store.transaction(() => {
          this.store.revokeAttemptTokens(task.id, currentAttempt);
          this.store.appendTaskSteeringNote(task.id, trimmed);
        });

        return {
          kind: "restart_running",
          runnerRunId,
          expectedActiveRunId: task.activeRunId,
          expectedPendingSpawnRequestId: task.pendingSpawnRequestId,
          currentAttempt,
          rollbackSha,
        };
      }

      if (
        task.status === "pending" ||
        task.status === "ready" ||
        task.status === "blocked"
      ) {
        this.store.appendTaskSteeringNote(task.id, trimmed);
        this.appendAudit({
          type: "worker_steered",
          taskId,
          message: trimmed,
          mode: "queued_note",
        });
        this.emitStateChange();
        return {
          kind: "done",
          result: { mode: "queued_note", taskId, message: trimmed },
        };
      }

      if (task.status === "queued_for_merge") {
        const integrationSha =
          this.pinned?.expectedIntegrationSha ?? run.expectedIntegrationSha;
        const targetSha = task.attemptBaseSha ?? integrationSha;
        const nextAttemptNum = nextAttemptNumber(task);
        await this.worktree.rollbackWorkerWorktree(this.runId, task.id, targetSha);
        this.store.transaction(() => {
          this.store.appendTaskSteeringNote(task.id, trimmed);
          this.store.discardAttemptBlackboard(task.id, nextAttemptNum, false);
          this.store.discardAttemptProposals(
            task.id,
            nextAttemptNum,
            "Steered while queued_for_merge",
          );
          this.store.updateTask(task.id, {
            status: "ready",
            attemptBaseSha: targetSha,
            activeRunId: null,
            pendingSpawnRequestId: null,
            candidateCommitSha: null,
            leaseHeld: false,
          });
          this.applyRecomputedStates();
        });
        this.appendAudit({
          type: "worker_steered",
          taskId,
          message: trimmed,
          mode: "retry_with_note",
        });
        this.appendAudit({
          type: "task_status_changed",
          taskId,
          from: "queued_for_merge",
          to: "ready",
          reason: "Steered while queued for merge; re-queued with steering note",
        });
        this.emitStateChange();
        shouldKickLoop = run.status === "running";
        return {
          kind: "done",
          result: { mode: "retry_with_note", taskId, message: trimmed },
        };
      }

      if (task.status === "verifying") {
        // Queue the steering note while the merge lane finishes its active step;
        // Step 5 checks steeringNotes length and re-queues cleanly without
        // merging stale code or racing on the active worktree.
        this.store.appendTaskSteeringNote(task.id, trimmed);
        this.appendAudit({
          type: "worker_steered",
          taskId,
          message: trimmed,
          mode: "queued_note",
        });
        this.emitStateChange();
        return {
          kind: "done",
          result: { mode: "queued_note", taskId, message: trimmed },
        };
      }

      if (task.status === "failed") {
        const latestAttempt =
          task.attempts.length > 0
            ? task.attempts[task.attempts.length - 1]
            : undefined;
        const latestAttemptNum = latestAttempt?.attempt ?? 0;
        const integrationSha =
          this.pinned?.expectedIntegrationSha ?? run.expectedIntegrationSha;
        const staleContract =
          (task.activeContractVersion ?? 0) < run.contractVersion;
        const wasRebaseConflict = latestAttempt?.outcome === "rebase_conflict";
        const targetSha =
          staleContract || wasRebaseConflict
            ? integrationSha
            : (task.attemptBaseSha ?? integrationSha);

        await this.worktree.rollbackWorkerWorktree(this.runId, task.id, targetSha);

        this.store.transaction(() => {
          this.store.appendTaskSteeringNote(task.id, trimmed);
          if (staleContract) {
            this.store.setTaskRetryContext(task.id, {
              contractAmendedNote: `Contract amended to v${run.contractVersion}; prior attempt diagnostics cleared and worktree reset to current integration.`,
            });
          }
          if (this.store.getLastEscalatedTaskId() === task.id) {
            this.store.setLastEscalatedTaskId(null);
          }
          this.store.updateTask(task.id, {
            status: "ready",
            retryResetAttempt: latestAttemptNum,
            attemptBaseSha: targetSha,
            activeContractVersion: staleContract
              ? null
              : task.activeContractVersion,
            activeRunId: null,
            pendingSpawnRequestId: null,
            candidateCommitSha: null,
            leaseHeld: false,
          });
          this.applyRecomputedStates();
        });

        this.appendAudit({
          type: "worker_steered",
          taskId,
          message: trimmed,
          mode: "retry_with_note",
        });
        this.appendAudit({
          type: "task_status_changed",
          taskId,
          from: "failed",
          to: "ready",
          reason: "Steered failed task; reset to ready with steering note",
        });
        this.emitStateChange();
        shouldKickLoop = run.status === "running";
        return {
          kind: "done",
          result: { mode: "retry_with_note", taskId, message: trimmed },
        };
      }

      throw new Error(
        `Cannot steer task "${taskId}" in status "${task.status}"`,
      );
    });

    if (plan.kind === "done") {
      if (shouldKickLoop) this.scheduleTick();
      return plan.result;
    }

    if (plan.kind === "live") {
      await this.runner.steer(plan.runnerRunId, trimmed);
      this.sessions.touchTaskActivity(taskId);
      this.appendAudit({
        type: "worker_steered",
        taskId,
        runnerRunId: plan.runnerRunId,
        message: trimmed,
        mode: "live",
      });
      return { mode: "live", taskId, message: trimmed };
    }

    // plan.kind === "restart_running"
    if (plan.runnerRunId) {
      try {
        await this.runner.stop(plan.runnerRunId);
      } catch {
        // Best-effort cancellation of active delegation worker.
      }
    }

    await this.withLock(async () => {
      if (this.closed) return;
      const run = this.requireRun();
      const liveTask = this.store.getTask(taskId);
      if (
        !liveTask ||
        liveTask.status !== "running" ||
        liveTask.pendingSpawnRequestId !== plan.expectedPendingSpawnRequestId ||
        liveTask.activeRunId !== plan.expectedActiveRunId
      ) {
        // Another concurrent steerTask already transitioned or respawned this task;
        // our steering note is already persisted for the restarted worker.
        this.appendAudit({
          type: "worker_steered",
          taskId,
          ...(plan.runnerRunId ? { runnerRunId: plan.runnerRunId } : {}),
          message: trimmed,
          mode: "retry_with_note",
        });
        return;
      }

      await this.worktree.rollbackWorkerWorktree(
        this.runId,
        taskId,
        plan.rollbackSha,
      );

      this.store.transaction(() => {
        this.store.discardAttemptBlackboard(taskId, plan.currentAttempt, false);
        this.store.discardAttemptProposals(
          taskId,
          plan.currentAttempt,
          "Steered and restarted with user note",
        );
        this.store.updateTask(taskId, {
          status: "ready",
          leaseHeld: true,
          activeRunId: null,
          pendingSpawnRequestId: null,
          candidateCommitSha: null,
          attemptBaseSha: plan.rollbackSha,
        });
      });

      this.appendAudit({
        type: "worker_steered",
        taskId,
        ...(plan.runnerRunId ? { runnerRunId: plan.runnerRunId } : {}),
        message: trimmed,
        mode: "retry_with_note",
      });
      this.appendAudit({
        type: "task_status_changed",
        taskId,
        from: "running",
        to: "ready",
        reason: "Steered in non-live mode; restarted with steering note",
      });
      this.emitStateChange();
      shouldKickLoop = run.status === "running";
    });

    if (shouldKickLoop) {
      this.scheduleTick();
    }
    return { mode: "retry_with_note", taskId, message: trimmed };
  }

  getBridgeSocketPath(): string | undefined {
    return this.bridgeHost.getSocketPath();
  }

  async abort(): Promise<SwarmRun> {
    const extraRunIds = this.store
      .listTasks()
      .filter((t) => t.status === "running" && t.activeRunId)
      .map((t) => t.activeRunId!);
    await this.sessions.stopAll(extraRunIds);
    return this.withLock(async () => {
      const run = this.requireRun();
      if (isRunTerminal(run.status)) return run;
      this.verifyAbortController.abort();
      this.sessions.stopAllTimers();
      await this.bridgeHost.uninstall();
      const updated = this.store.updateRun({
        status: "aborted",
        pauseReason: null,
      });
      this.appendAudit({
        type: "run_status_changed",
        from: run.status,
        to: "aborted",
        reason: "Aborted by operator",
      });
      this.emitStateChange();
      this.maybeResolveSettled(updated);
      return updated;
    });
  }

  async clean(opts?: CleanOptions): Promise<void> {
    const run = this.requireRun();
    if (!isRunTerminal(run.status)) {
      throw new Error(
        `Cannot clean active run "${this.runId}" (${run.status}); abort or complete it first.`,
      );
    }
    await this.worktree.cleanupRunWorktrees(
      this.runId,
      Boolean(opts?.deleteBranches),
    );
  }

  getSnapshot(): TroopStatusSnapshot {
    const run = this.requireRun();
    const tasks = this.store.listTasks();
    const taskMap = new Map(tasks.map((t) => [t.id, t]));
    const activeWorkers = tasks.filter((t) => t.status === "running").length;
    const mergeQueueDepth = tasks.filter((t) =>
      isMergeEligible(t, taskMap),
    ).length;
    const allBlackboard = this.store.readBlackboard({
      includeProvisional: true,
    });
    const blackboardCount = allBlackboard.length;
    const recentBlackboard = allBlackboard.slice(-12);
    const pendingProposalsCount = this.store
      .listProposals({ status: "pending" })
      .filter((p) => taskMap.get(p.proposedByTaskId)?.status === "integrated")
      .length;
    const pendingContractBlockersCount =
      this.store.listPendingContractBlockers().length;
    const contractsMarkdown = existsSync(this.store.contractsPath)
      ? readFileSync(this.store.contractsPath, "utf8")
      : "";
    const activeWorkerActivities = this.sessions.getActiveWorkerActivities();
    const activeVerifierActivities =
      this.sessions.getActiveVerifierActivities();
    const activeAdvisorActivities = this.sessions.getActiveAdvisorActivities();
    const advisorCalls = run.advisorCallsUsed ?? 0;
    const recentAdvisorRecords = this.store.listAdvisorRecords({
      limit: RECENT_ADVISOR_RECORDS_LIMIT,
    });
    const activeVerifyingTaskId = tasks.find(
      (t) => t.status === "verifying",
    )?.id;
    const lastDiagnostic = this.lastDiagnostic;
    const triageContext =
      run.status === "paused" && run.pauseReason !== undefined
        ? this.computeTriageContext(run, tasks)
        : undefined;
    return {
      run,
      tasks,
      blackboardCount,
      recentBlackboard,
      contractsMarkdown,
      activeWorkers,
      mergeQueueDepth,
      pendingProposalsCount,
      pendingContractBlockersCount,
      activeWorkerActivities,
      ...(Object.keys(activeVerifierActivities).length > 0
        ? { activeVerifierActivities }
        : {}),
      ...(Object.keys(activeAdvisorActivities).length > 0
        ? { activeAdvisorActivities }
        : {}),
      ...(advisorCalls > 0 ? { advisorCalls } : {}),
      ...(recentAdvisorRecords.length > 0 ? { recentAdvisorRecords } : {}),
      ...(lastDiagnostic !== undefined ? { lastDiagnostic } : {}),
      ...(activeVerifyingTaskId !== undefined
        ? { activeVerifyingTaskId }
        : {}),
      ...(triageContext !== undefined ? { triageContext } : {}),
    };
  }

  inspectTask(taskId: string): TaskInspection {
    const run = this.requireRun();
    const task = this.store.getTask(taskId);
    if (!task) {
      throw new Error(`Unknown task "${taskId}"`);
    }
    const blackboard = this.store
      .readBlackboard({ includeProvisional: true })
      .filter((entry) => entry.taskId === taskId);
    const proposals = this.store.listProposals({ taskId });
    const activeActivity = this.sessions.getActiveWorkerActivities()[taskId];
    return {
      runId: run.id,
      task,
      blackboard,
      proposals,
      ...(activeActivity ? { activeActivity } : {}),
    };
  }

  getRecentAuditEvents(limit = DEFAULT_AUDIT_LOGS_LIMIT): TroopEvent[] {
    this.requireRun();
    const safeLimit =
      typeof limit === "number" && Number.isFinite(limit)
        ? Math.min(MAX_AUDIT_LOGS_LIMIT, Math.max(1, Math.floor(limit)))
        : DEFAULT_AUDIT_LOGS_LIMIT;
    return this.store.readEvents({ limit: safeLimit, resilient: true });
  }

  getLastDiagnostic(): string | undefined {
    return this.lastDiagnostic;
  }

  async getCompletionSummary(): Promise<TroopCompletionSummary> {
    const run = this.requireRun();
    const tasks = this.store.listTasks();

    const createdMs = Date.parse(run.createdAt);
    const endMs = isRunTerminal(run.status)
      ? Date.parse(run.updatedAt)
      : Date.now();
    const durationMs =
      Number.isFinite(createdMs) && Number.isFinite(endMs)
        ? Math.max(0, endMs - createdMs)
        : 0;

    const counts = {
      total: tasks.length,
      integrated: 0,
      failed: 0,
      skipped: 0,
      blocked: 0,
      active: 0,
      queued: 0,
    };

    const taskSummaries: TroopCompletionSummary["tasks"] = [];
    for (const t of tasks) {
      if (t.status === "integrated") counts.integrated++;
      else if (t.status === "failed") counts.failed++;
      else if (t.status === "skipped") counts.skipped++;
      else if (t.status === "blocked") counts.blocked++;
      else if (t.status === "running" || t.status === "verifying")
        counts.active++;
      else counts.queued++;

      const lastAttempt =
        t.attempts.length > 0 ? t.attempts[t.attempts.length - 1] : undefined;
      const lastIntegrated = [...t.attempts]
        .reverse()
        .find((a) => a.outcome === "integrated");
      const commitSha =
        lastIntegrated?.verifiedIntegrationSha ?? t.candidateCommitSha;
      const summary =
        t.status === "integrated"
          ? (lastIntegrated?.summary ?? lastAttempt?.summary)
          : t.status !== "failed"
            ? lastAttempt?.summary
            : undefined;
      const error =
        t.status === "failed"
          ? lastAttempt?.summary
          : lastAttempt && isFailureOutcome(lastAttempt.outcome)
            ? lastAttempt.summary
            : undefined;

      taskSummaries.push({
        id: t.id,
        title: t.title,
        ...(t.phase ? { phase: t.phase } : {}),
        status: t.status,
        ...(summary ? { summary } : {}),
        ...(error ? { error } : {}),
        ...(commitSha ? { commitSha } : {}),
        ownedPaths: [...t.ownedPaths],
      });
    }

    const highlightKinds = new Set(["decision", "warning", "interface_note"]);
    const blackboardHighlights = this.store
      .readBlackboard({ includeProvisional: true })
      .filter((e) => e.status !== "discarded" && highlightKinds.has(e.kind))
      .slice(-12)
      .map((e) => ({
        id: e.id,
        category: e.kind,
        title:
          e.paths && e.paths.length > 0
            ? `${e.kind} (${e.paths.join(", ")})`
            : e.kind,
        body: e.summary,
        ...(e.taskId ? { authorTaskId: e.taskId } : {}),
      }));

    let diffStat = "";
    try {
      const intHead = await this.worktree.resolveRef(integrationRef(this.runId));
      if (intHead) {
        diffStat = await this.worktree.diffStat(run.baseCommit, intHead);
      } else if (run.preApplyHeadSha && run.appliedHeadSha) {
        diffStat = await this.worktree.diffStat(
          run.preApplyHeadSha,
          run.appliedHeadSha,
        );
      } else if (run.baseCommit && run.expectedIntegrationSha) {
        diffStat = await this.worktree.diffStat(
          run.baseCommit,
          run.expectedIntegrationSha,
        );
      }
    } catch {
      diffStat = "";
    }

    let contractsExcerpt = "";
    try {
      if (existsSync(this.store.contractsPath)) {
        const raw = readFileSync(this.store.contractsPath, "utf8").trim();
        contractsExcerpt =
          raw.length > 2500
            ? `${raw.slice(0, 2500)}\n... [truncated]`
            : raw;
      }
    } catch {
      contractsExcerpt = "";
    }

    return {
      runId: run.id,
      goal: run.goal,
      status: run.status,
      ...(run.pauseReason ? { pauseReason: run.pauseReason } : {}),
      durationMs,
      budget: { ...run.budget },
      counts,
      tasks: taskSummaries,
      blackboardHighlights,
      diffStat,
      contractsExcerpt,
      ...(run.targetBranch ? { targetBranch: run.targetBranch } : {}),
      ...(run.preApplyHeadSha ? { preApplyHeadSha: run.preApplyHeadSha } : {}),
      ...(run.appliedHeadSha ? { appliedHeadSha: run.appliedHeadSha } : {}),
    };
  }

  async recordExternalBudget(
    source: string,
    delta: Partial<BudgetState>,
  ): Promise<SwarmRun | null> {
    return this.withLock(async () => {
      if (this.closed) return null;
      const run = this.store.getRun();
      if (!run) return null;

      const isFiniteNonNeg = (v: unknown): v is number =>
        typeof v === "number" && Number.isFinite(v) && v >= 0;
      const sanitizeNonNegInt = (v: unknown): number =>
        isFiniteNonNeg(v) ? Math.floor(v) : 0;
      const sanitizePosInt = (v: unknown): number =>
        typeof v === "number" && Number.isFinite(v) && v > 0
          ? Math.floor(v)
          : 0;
      const sanitizePosFloat = (v: unknown): number =>
        typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0;

      const spawnsDelta = sanitizePosInt(delta.spawnsUsed);
      const inputDelta = sanitizePosInt(delta.inputTokens);
      const outputDelta = sanitizePosInt(delta.outputTokens);
      const cacheReadDelta = sanitizePosInt(delta.cacheReadTokens);
      const cacheWriteDelta = sanitizePosInt(delta.cacheWriteTokens);
      const turnsDelta = sanitizePosInt(delta.turns);
      const costDelta = sanitizePosFloat(delta.estimatedCostUsd);

      if (
        spawnsDelta === 0 &&
        inputDelta === 0 &&
        outputDelta === 0 &&
        cacheReadDelta === 0 &&
        cacheWriteDelta === 0 &&
        turnsDelta === 0 &&
        costDelta === 0
      ) {
        return run;
      }

      const nextBudget: BudgetState = {
        spawnsUsed: run.budget.spawnsUsed + spawnsDelta,
        inputTokens: run.budget.inputTokens + inputDelta,
        outputTokens: run.budget.outputTokens + outputDelta,
        estimatedCostUsd: run.budget.estimatedCostUsd + costDelta,
      };
      if (
        isFiniteNonNeg(run.budget.cacheReadTokens) ||
        isFiniteNonNeg(delta.cacheReadTokens)
      ) {
        nextBudget.cacheReadTokens =
          sanitizeNonNegInt(run.budget.cacheReadTokens) + cacheReadDelta;
      }
      if (
        isFiniteNonNeg(run.budget.cacheWriteTokens) ||
        isFiniteNonNeg(delta.cacheWriteTokens)
      ) {
        nextBudget.cacheWriteTokens =
          sanitizeNonNegInt(run.budget.cacheWriteTokens) + cacheWriteDelta;
      }
      if (isFiniteNonNeg(run.budget.turns) || isFiniteNonNeg(delta.turns)) {
        nextBudget.turns = sanitizeNonNegInt(run.budget.turns) + turnsDelta;
      }

      const updated = this.store.updateRun({ budget: nextBudget });
      const trimmedSource = source.trim() || "external";

      const auditUsage: RunUsage = {
        inputTokens: inputDelta,
        outputTokens: outputDelta,
        ...(isFiniteNonNeg(delta.cacheReadTokens)
          ? { cacheReadTokens: cacheReadDelta }
          : {}),
        ...(isFiniteNonNeg(delta.cacheWriteTokens)
          ? { cacheWriteTokens: cacheWriteDelta }
          : {}),
        ...(isFiniteNonNeg(delta.turns) ? { turns: turnsDelta } : {}),
        costUsd: costDelta,
      };

      const auditRole: TroopRole = (
        VALID_ROLES as readonly string[]
      ).includes(trimmedSource)
        ? (trimmedSource as TroopRole)
        : "troop-scout";

      this.appendAudit({
        type: "budget_updated",
        role: auditRole,
        runnerRunId: trimmedSource,
        usage: auditUsage,
        totalBudget: updated.budget,
      });
      this.emitStateChange();

      if (
        updated.status === "running" ||
        updated.status === "verifying_final"
      ) {
        const ceiling = checkCeilingsLocked(updated);
        if (ceiling) {
          const alertMsg =
            ceiling === "budget_exceeded"
              ? `Budget ceiling reached after ${trimmedSource} ($${updated.budget.estimatedCostUsd.toFixed(4)} >= $${updated.config.maxBudgetUsd})`
              : `Spawn ceiling reached after ${trimmedSource} (${updated.budget.spawnsUsed} >= ${updated.config.maxTotalSpawns})`;
          this.initiateDrainPauseLocked(ceiling, alertMsg);
        }
      }

      return this.requireRun();
    });
  }

  async shutdown(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.verifyAbortController.abort();
    this.sessions.shutdown();
    // Close & unlink UDS IPC server and unregister in-process bridge WITHOUT
    // calling runner.stop() so detached rpc_detached workers survive /reload.
    await this.bridgeHost.uninstall();

    await Promise.allSettled(
      [
        this.mergeLanePromise,
        this.finalVerifyPromise,
        this.triageAdvisorPromise,
        ...this.activeAdvisorPromises,
      ].filter(Boolean) as Promise<void>[],
    );
    await this.lockChain.catch(() => {});
    if (this.settledWaiters.length > 0) {
      let latestRun: SwarmRun | undefined;
      try {
        latestRun = this.store.getRun();
      } catch {
        // Ignore store read error during shutdown.
      }
      const waiters = this.settledWaiters;
      this.settledWaiters = [];
      if (latestRun) {
        for (const resolve of waiters) {
          resolve(latestRun);
        }
      }
    }
    this.store.close();
  }

  // -------------------------------------------------------------------------
  // Internal State & Lifecycle Helpers
  // -------------------------------------------------------------------------

  private async completeRunLocked(): Promise<void> {
    const current = this.requireRun();
    const updated = this.store.updateRun({
      status: "completed",
      pauseReason: null,
    });
    await this.bridgeHost.uninstall();
    this.appendAudit({
      type: "run_status_changed",
      from: current.status,
      to: "completed",
    });
    try {
      await this.worktree.ensureGitExclude();
      updateRepoMemoryFromRun(this.repoRoot, {
        run: updated,
        tasks: this.store.listTasks(),
        blackboard: this.store.readBlackboard({ includeProvisional: false }),
        events: this.store.readEvents(),
      });
    } catch {
      // Best-effort cross-run repository memory persistence must never fail a completed run.
    }
    this.emitStateChange();
    this.maybeResolveSettled(updated);
  }

  private initiateDrainPauseLocked(reason: PauseReason, alertMsg?: string): void {
    if (!this.pendingDrainPauseReason) {
      this.pendingDrainPauseReason = reason;
    }
    if (alertMsg) this.emitAlert(alertMsg, "warning");

    const activeCount = this.store
      .listTasks()
      .filter((t) => t.status === "running" || t.status === "verifying").length;
    if (
      activeCount === 0 &&
      !this.mergeLanePromise &&
      !this.finalVerifyPromise &&
      !this.triageAdvisorPromise &&
      this.activeAdvisorPromises.size === 0
    ) {
      const pendingReason = this.pendingDrainPauseReason;
      this.pendingDrainPauseReason = null;
      this.maybeAutoHealOrPauseLocked(pendingReason);
    }
  }

  private commitTransitionToPausedLocked(reason: PauseReason): void {
    const current = this.requireRun();
    if (isRunTerminal(current.status)) return;
    if (current.status === "paused" && current.pauseReason === reason) {
      this.maybeResolveSettled(current);
      return;
    }
    const updated = this.store.updateRun({ status: "paused", pauseReason: reason });
    this.appendAudit({
      type: "run_status_changed",
      from: current.status,
      to: "paused",
      pauseReason: reason,
    });
    this.emitStateChange();
    this.maybeResolveSettled(updated);
  }

  private transitionToPausedLocked(reason: PauseReason): void {
    const current = this.requireRun();
    if (isRunTerminal(current.status)) return;
    if (current.status === "paused" && current.pauseReason === reason) {
      this.maybeResolveSettled(current);
      return;
    }
    if (this.maybeStartTriageCounselBeforePauseLocked(current, reason)) {
      return;
    }
    this.commitTransitionToPausedLocked(reason);
  }

  private maybeResolveSettled(run: SwarmRun): void {
    if (
      !isSettledRunStatus(run.status) ||
      this.mergeLanePromise ||
      this.finalVerifyPromise ||
      this.triageAdvisorPromise ||
      this.activeAdvisorPromises.size > 0 ||
      this.settledWaiters.length === 0
    ) {
      return;
    }
    const waiters = this.settledWaiters;
    this.settledWaiters = [];
    for (const resolve of waiters) resolve(run);
  }

  // -------------------------------------------------------------------------
  // Advisor Consultation (On-Demand + Automatic Stuck Diagnosis & Triage)
  // -------------------------------------------------------------------------

  private async resolveDelegationUsage(
    event: { runId?: string; usage?: RunUsage },
  ): Promise<RunUsage | undefined> {
    if (event.usage) return event.usage;
    if (!event.runId) return undefined;
    try {
      const status = await this.runner.status(event.runId);
      return status.usage;
    } catch {
      return undefined;
    }
  }

  private resolveAdvisorCwd(
    mode: AdvisorConsultationMode,
    task?: TaskNode,
    run?: SwarmRun,
  ): string {
    if (
      mode === "stuck_diagnosis" &&
      task?.worktreePath &&
      existsSync(task.worktreePath)
    ) {
      return task.worktreePath;
    }
    if (mode === "triage_counsel" && run && run.expectedIntegrationSha !== run.baseCommit) {
      const verifyWt = this.worktree.verifyWorktreePath(this.runId);
      if (existsSync(verifyWt)) {
        return verifyWt;
      }
    }
    return this.repoRoot;
  }

  async consultAdvisor(
    input: ConsultAdvisorInput,
  ): Promise<ConsultAdvisorResult> {
    if (this.closed) {
      return {
        ok: false,
        skippedReason: "closed",
        mode: input.mode,
        error: "Controller is closed.",
      };
    }

    const prep = await this.withLock(async () => {
      if (this.closed) {
        return { kind: "closed" as const };
      }
      const run = this.requireRun();
      const advisorSpec =
        resolveAdvisorModel(run.config) ?? input.advisorModelOverride;
      if (!advisorSpec) {
        return { kind: "disabled" as const };
      }
      const ceiling = checkCeilingsLocked(run);
      if (ceiling) {
        return {
          kind: "ceiling" as const,
          ceiling,
          run,
        };
      }

      const tasks = this.store.listTasks();
      const contractsMarkdown = existsSync(this.store.contractsPath)
        ? readFileSync(this.store.contractsPath, "utf8")
        : "";
      const blackboardEntries = this.store.readBlackboard({
        includeProvisional: true,
      });
      const pendingProposals = this.store.listProposals({ status: "pending" });

      let targetTask: TaskNode | undefined;
      if (input.taskId?.trim()) {
        const resolved = resolveTaskByRef(tasks, input.taskId.trim());
        if (!resolved.ok) {
          throw new Error(resolved.error);
        }
        targetTask = resolved.task;
      } else if (input.mode === "stuck_diagnosis") {
        targetTask =
          tasks.find((t) => t.status === "failed") ??
          tasks.find((t) => t.status === "running") ??
          tasks.find((t) => t.attempts.length > 0);
      }

      const retryContext = targetTask
        ? this.store.getTaskRetryContext(targetTask.id)
        : undefined;
      const triageContext = this.computeTriageContext(run, tasks);

      const requestId = randomUUID();
      const startedAt = nowIso();
      const runningRecord: AdvisorRecord = {
        requestId,
        mode: input.mode,
        ...(targetTask ? { taskId: targetTask.id } : {}),
        status: "running",
        model: advisorSpec.model,
        ...(advisorSpec.thinking ? { thinking: advisorSpec.thinking } : {}),
        startedAt,
      };

      this.store.transaction(() => {
        this.store.updateRun({
          advisorCallsUsed: (run.advisorCallsUsed ?? 0) + 1,
        });
        this.store.addBudgetUsage(undefined, true);
        this.store.upsertAdvisorRecord(runningRecord);
      });

      this.appendAudit({
        type: "advisor_started",
        requestId,
        mode: input.mode,
        ...(targetTask ? { taskId: targetTask.id } : {}),
        model: advisorSpec.model,
        ...(advisorSpec.thinking ? { thinking: advisorSpec.thinking } : {}),
      });
      this.emitStateChange();

      return {
        kind: "ready" as const,
        run,
        advisorSpec,
        tasks,
        targetTask,
        contractsMarkdown,
        blackboardEntries,
        pendingProposals,
        retryContext,
        triageContext,
        requestId,
        runningRecord,
        verifySignal: this.verifyAbortController.signal,
      };
    });

    if (prep.kind === "closed") {
      return {
        ok: false,
        skippedReason: "closed",
        mode: input.mode,
        error: "Controller is closed.",
      };
    }
    if (prep.kind === "disabled") {
      return {
        ok: true,
        disabled: true,
        skippedReason: "advisor_off",
        mode: input.mode,
      };
    }
    if (prep.kind === "ceiling") {
      const msg =
        prep.ceiling === "budget_exceeded"
          ? `Advisor skipped: maxBudgetUsd (${prep.run.config.maxBudgetUsd}) ceiling reached ($${prep.run.budget.estimatedCostUsd.toFixed(4)} spent).`
          : `Advisor skipped: maxTotalSpawns (${prep.run.config.maxTotalSpawns}) ceiling reached (${prep.run.budget.spawnsUsed} spawns used).`;
      return {
        ok: false,
        skippedReason:
          prep.ceiling === "budget_exceeded" ? "maxBudgetUsd" : "spawn_ceiling",
        mode: input.mode,
        error: msg,
      };
    }

    const startMs = Date.now();
    const {
      run,
      advisorSpec,
      tasks,
      targetTask,
      contractsMarkdown,
      blackboardEntries,
      pendingProposals,
      retryContext,
      triageContext,
      requestId,
      runningRecord,
      verifySignal,
    } = prep;

    let prompt: string;
    if (input.mode === "plan_critique") {
      const critiqueTasks: PlanCritiqueTaskInput[] = input.tasks
        ? [...input.tasks]
        : tasks.map((t) => ({
            id: t.id,
            title: t.title,
            ...(t.phase ? { phase: t.phase } : {}),
            description: t.description,
            dependsOn: t.dependsOn,
            ownedPaths: t.ownedPaths,
            acceptanceCriteria: t.acceptanceCriteria,
            ...(t.verifyCommands ? { verifyCommands: t.verifyCommands } : {}),
            ...(t.skipPerMergeVerify
              ? { skipPerMergeVerify: t.skipPerMergeVerify }
              : {}),
            ...(t.skipVerifier ? { skipVerifier: t.skipVerifier } : {}),
            ...(t.difficulty ? { difficulty: t.difficulty } : {}),
            ...(t.risk ? { risk: t.risk } : {}),
          }));
      prompt = buildPlanCritiqueAdvisorPrompt({
        goal: input.goal?.trim() || run.goal,
        contractsMarkdown: input.contractsMd?.trim() || contractsMarkdown,
        tasks: critiqueTasks,
        subdirPrefix: this.worktree.subdirPrefix,
        perMergeVerifyCommands:
          input.perMergeVerifyCommands ?? run.config.perMergeVerifyCommands,
        finalVerifyCommands:
          input.finalVerifyCommands ?? run.config.finalVerifyCommands,
        focusQuestion: input.question,
        scoutSummary: input.context,
      });
    } else if (input.mode === "stuck_diagnosis" && targetTask) {
      let diffText: string | undefined;
      try {
        const diffRes = await this.diff(targetTask.id);
        if (diffRes.patch.trim()) diffText = diffRes.patch;
      } catch {
        // Best-effort diff attachment.
      }
      prompt = buildStuckTaskAdvisorPrompt({
        run,
        task: targetTask,
        contractsMarkdown,
        allTasks: tasks,
        blackboardEntries,
        retryContext,
        diffText,
        subdirPrefix: this.worktree.subdirPrefix,
        focusQuestion:
          [input.question?.trim(), input.context?.trim()]
            .filter(Boolean)
            .join("\n\n") || undefined,
      });
    } else if (input.mode === "triage_counsel") {
      let diffStat: string | undefined;
      try {
        if (run.baseCommit !== run.expectedIntegrationSha) {
          diffStat = await this.worktree.diffStat(
            run.baseCommit,
            run.expectedIntegrationSha,
          );
        }
      } catch {
        // Best-effort diffStat attachment.
      }
      prompt = buildTriageAdvisorPrompt({
        run,
        tasks,
        contractsMarkdown,
        blackboardEntries,
        pauseReason: run.pauseReason,
        triageContext,
        pendingProposals,
        lastDiagnostic: this.lastDiagnostic ?? this.loadPersistedDiagnostic(),
        diffStat,
        subdirPrefix: this.worktree.subdirPrefix,
        focusQuestion:
          [input.question?.trim(), input.context?.trim()]
            .filter(Boolean)
            .join("\n\n") || undefined,
      });
    } else {
      prompt = [
        "# Stuck-Task Root-Cause Diagnosis",
        `## Goal\n${input.goal?.trim() || run.goal}`,
        ...(input.question?.trim()
          ? [`## Question\n${input.question.trim()}`]
          : []),
        ...(input.context?.trim()
          ? [`## Context\n${input.context.trim()}`]
          : []),
        formatAdvisorOutputInstructions(input.mode),
      ].join("\n\n");
    }

    const shortId = requestId.slice(0, 8);
    const nodeId = targetTask
      ? `${targetTask.id}:${input.mode}:${shortId}`
      : `${input.mode}:${shortId}`;
    const label = targetTask
      ? `advisor (${formatAdvisorModeLabel(input.mode)}: ${targetTask.id})`
      : `advisor (${formatAdvisorModeLabel(input.mode)})`;
    const spawnReq: SpawnRequest = {
      ownerRunId: this.runId,
      nodeId,
      requestId,
      agent: "troop-advisor",
      task: prompt,
      cwd: this.resolveAdvisorCwd(input.mode, targetTask, run),
      context: "fresh",
      label,
      model: advisorSpec.model,
      ...(advisorSpec.thinking ? { thinking: advisorSpec.thinking } : {}),
      ...(run.config.subagentTimeoutMs !== undefined
        ? { timeoutMs: run.config.subagentTimeoutMs }
        : {}),
      outputSchema: ADVISOR_ADVICE_JSON_SCHEMA,
    };

    const { signal: combinedSignal, cleanup: cleanupSignal } =
      combineAbortSignals(verifySignal, input.signal);

    let event: import("../types.ts").RunnerEvent;
    try {
      event = await this.sessions.runDelegation(spawnReq, {
        signal: combinedSignal,
        ...(targetTask ? { taskId: targetTask.id } : {}),
        advisorMode: input.mode,
      });
    } finally {
      cleanupSignal();
    }

    const usage = await this.resolveDelegationUsage(event);
    const durationMs = Math.max(0, Date.now() - startMs);
    const endedAt = nowIso();

    if (this.closed) {
      return {
        ok: false,
        skippedReason: "closed",
        requestId,
        mode: input.mode,
        ...(targetTask ? { taskId: targetTask.id } : {}),
        model: advisorSpec.model,
        ...(advisorSpec.thinking ? { thinking: advisorSpec.thinking } : {}),
        error: "Controller closed during advisor consultation.",
        durationMs,
        ...(usage ? { usage } : {}),
      };
    }

    return this.withLock(async () => {
      if (this.closed) {
        return {
          ok: false,
          skippedReason: "closed" as const,
          requestId,
          mode: input.mode,
          ...(targetTask ? { taskId: targetTask.id } : {}),
          model: advisorSpec.model,
          ...(advisorSpec.thinking ? { thinking: advisorSpec.thinking } : {}),
          error: "Controller closed during advisor consultation.",
          durationMs,
          ...(usage ? { usage } : {}),
        };
      }

      if (usage) {
        const totalBudget = this.store.addBudgetUsage(usage, false);
        this.appendAudit({
          type: "budget_updated",
          role: "troop-advisor",
          runnerRunId: event.runId || requestId,
          usage,
          totalBudget,
        });
      }

      if (event.type === "completed") {
        const advice = parseAdvisorAdvice(
          event.structuredOutput ?? event.output,
          input.mode,
        );
        const completedRecord = this.store.upsertAdvisorRecord({
          ...runningRecord,
          status: "completed",
          endedAt,
          durationMs,
          advice,
          summary: advice.summary,
          ...(usage ? { usage } : {}),
        });
        this.appendAudit({
          type: "advisor_completed",
          requestId,
          mode: input.mode,
          ...(targetTask ? { taskId: targetTask.id } : {}),
          model: advisorSpec.model,
          ...(advisorSpec.thinking ? { thinking: advisorSpec.thinking } : {}),
          summary: advice.summary,
          confidence: advice.confidence,
          recommendationsCount: advice.recommendations.length,
          durationMs,
          ...(usage ? { usage } : {}),
        });
        this.emitStateChange();
        return {
          ok: true,
          requestId,
          mode: input.mode,
          ...(targetTask ? { taskId: targetTask.id } : {}),
          model: advisorSpec.model,
          ...(advisorSpec.thinking ? { thinking: advisorSpec.thinking } : {}),
          advice,
          record: completedRecord,
          durationMs,
          ...(usage ? { usage } : {}),
        };
      }

      const errMsg =
        event.error ||
        (event.type === "stopped"
          ? "Advisor consultation stopped"
          : "Advisor consultation failed");
      const failedRecord = this.store.upsertAdvisorRecord({
        ...runningRecord,
        status: "failed",
        endedAt,
        durationMs,
        error: errMsg,
        ...(usage ? { usage } : {}),
      });
      this.appendAudit({
        type: "advisor_failed",
        requestId,
        mode: input.mode,
        ...(targetTask ? { taskId: targetTask.id } : {}),
        model: advisorSpec.model,
        ...(advisorSpec.thinking ? { thinking: advisorSpec.thinking } : {}),
        error: errMsg,
        durationMs,
        ...(usage ? { usage } : {}),
      });
      this.emitStateChange();
      return {
        ok: false,
        requestId,
        mode: input.mode,
        ...(targetTask ? { taskId: targetTask.id } : {}),
        model: advisorSpec.model,
        ...(advisorSpec.thinking ? { thinking: advisorSpec.thinking } : {}),
        record: failedRecord,
        error: errMsg,
        durationMs,
        ...(usage ? { usage } : {}),
      };
    });
  }

  private startStuckTaskAdvisorLocked(req: StuckTaskAdvisorRequest): void {
    const run = this.requireRun();
    const requestId = randomUUID();
    const startedAt = nowIso();
    const startMs = Date.now();
    const runningRecord: AdvisorRecord = {
      requestId,
      mode: "stuck_diagnosis",
      taskId: req.task.id,
      attempt: req.attemptNum,
      status: "running",
      model: req.advisorSpec.model,
      ...(req.advisorSpec.thinking ? { thinking: req.advisorSpec.thinking } : {}),
      startedAt,
    };

    this.store.transaction(() => {
      this.store.updateRun({
        advisorCallsUsed: (run.advisorCallsUsed ?? 0) + 1,
      });
      this.store.addBudgetUsage(undefined, true);
      this.store.upsertAdvisorRecord(runningRecord);
    });

    this.advisingTaskIds.add(req.task.id);
    this.appendAudit({
      type: "advisor_started",
      requestId,
      mode: "stuck_diagnosis",
      taskId: req.task.id,
      attempt: req.attemptNum,
      model: req.advisorSpec.model,
      ...(req.advisorSpec.thinking ? { thinking: req.advisorSpec.thinking } : {}),
    });
    this.emitStateChange();

    const blackboardEntries = this.store.readBlackboard({
      includeProvisional: true,
    });
    const verifySignal = this.verifyAbortController.signal;

    let promise!: Promise<void>;
    promise = (async () => {
      try {
        let diffText: string | undefined;
        if (!req.retryContext?.diffSummary?.trim()) {
          try {
            const diffRes = await this.diff(req.task.id);
            if (diffRes.patch.trim()) diffText = diffRes.patch;
          } catch {
            // Best-effort diff attachment for stuck_diagnosis.
          }
        }

        const prompt = buildStuckTaskAdvisorPrompt({
          run,
          task: req.task,
          contractsMarkdown: req.contractsMarkdown,
          allTasks: req.allTasks,
          blackboardEntries,
          retryContext: req.retryContext,
          diffText,
          subdirPrefix: this.worktree.subdirPrefix,
        });

        const shortId = requestId.slice(0, 8);
        const spawnReq: SpawnRequest = {
          ownerRunId: this.runId,
          nodeId: `${req.task.id}:stuck_diagnosis:${req.attemptNum}:${shortId}`,
          requestId,
          agent: "troop-advisor",
          task: prompt,
          cwd: this.resolveAdvisorCwd("stuck_diagnosis", req.task, run),
          context: "fresh",
          label: `advisor (${req.task.id} #${req.attemptNum})`,
          model: req.advisorSpec.model,
          ...(req.advisorSpec.thinking
            ? { thinking: req.advisorSpec.thinking }
            : {}),
          ...(run.config.subagentTimeoutMs !== undefined
            ? { timeoutMs: run.config.subagentTimeoutMs }
            : {}),
          outputSchema: ADVISOR_ADVICE_JSON_SCHEMA,
        };

        const event = await this.sessions.runDelegation(spawnReq, {
          signal: verifySignal,
          taskId: req.task.id,
          advisorMode: "stuck_diagnosis",
        });

        const usage = await this.resolveDelegationUsage(event);
        const durationMs = Math.max(0, Date.now() - startMs);
        const endedAt = nowIso();

        await this.withLock(async () => {
          if (this.closed) return;
          if (usage) {
            const totalBudget = this.store.addBudgetUsage(usage, false);
            this.appendAudit({
              type: "budget_updated",
              role: "troop-advisor",
              runnerRunId: event.runId || requestId,
              usage,
              totalBudget,
            });
          }

          if (event.type === "completed") {
            const advice = parseAdvisorAdvice(
              event.structuredOutput ?? event.output,
              "stuck_diagnosis",
            );
            const formattedGuidance = buildAdvisorGuidanceSection(advice, {
              model: formatAdvisorModelSpec(req.advisorSpec),
            });
            this.store.upsertAdvisorRecord({
              ...runningRecord,
              status: "completed",
              endedAt,
              durationMs,
              advice,
              summary: advice.summary,
              ...(usage ? { usage } : {}),
            });
            if (formattedGuidance) {
              const liveTask = this.store.getTask(req.task.id);
              if (liveTask && liveTask.status === "ready") {
                const existingCtx =
                  this.store.getTaskRetryContext(req.task.id) ?? {};
                this.store.setTaskRetryContext(req.task.id, {
                  ...existingCtx,
                  advisorGuidance: formattedGuidance,
                });
              }
            }
            this.appendAudit({
              type: "advisor_completed",
              requestId,
              mode: "stuck_diagnosis",
              taskId: req.task.id,
              attempt: req.attemptNum,
              model: req.advisorSpec.model,
              ...(req.advisorSpec.thinking
                ? { thinking: req.advisorSpec.thinking }
                : {}),
              summary: advice.summary,
              confidence: advice.confidence,
              recommendationsCount: advice.recommendations.length,
              durationMs,
              ...(usage ? { usage } : {}),
            });
          } else {
            const errMsg =
              event.error ||
              (event.type === "stopped"
                ? "Stuck-task advisor stopped"
                : "Stuck-task advisor failed");
            this.store.upsertAdvisorRecord({
              ...runningRecord,
              status: "failed",
              endedAt,
              durationMs,
              error: errMsg,
              ...(usage ? { usage } : {}),
            });
            this.appendAudit({
              type: "advisor_failed",
              requestId,
              mode: "stuck_diagnosis",
              taskId: req.task.id,
              attempt: req.attemptNum,
              model: req.advisorSpec.model,
              ...(req.advisorSpec.thinking
                ? { thinking: req.advisorSpec.thinking }
                : {}),
              error: errMsg,
              durationMs,
              ...(usage ? { usage } : {}),
            });
          }
        });
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        const durationMs = Math.max(0, Date.now() - startMs);
        await this.withLock(async () => {
          if (this.closed) return;
          this.store.upsertAdvisorRecord({
            ...runningRecord,
            status: "failed",
            endedAt: nowIso(),
            durationMs,
            error: errMsg,
          });
          this.appendAudit({
            type: "advisor_failed",
            requestId,
            mode: "stuck_diagnosis",
            taskId: req.task.id,
            attempt: req.attemptNum,
            model: req.advisorSpec.model,
            ...(req.advisorSpec.thinking
              ? { thinking: req.advisorSpec.thinking }
              : {}),
            error: errMsg,
            durationMs,
          });
        }).catch(() => {});
      } finally {
        this.advisingTaskIds.delete(req.task.id);
        this.activeAdvisorPromises.delete(promise);
        if (!this.closed) {
          this.emitStateChange();
          this.scheduleTick();
        }
      }
    })();

    this.activeAdvisorPromises.add(promise);
  }

  private maybeStartTriageCounselBeforePauseLocked(
    current: SwarmRun,
    reason: PauseReason,
  ): boolean {
    if (this.closed || this.triageAdvisorPromise) return false;
    if (!RECOVERABLE_TRIAGE_ADVISOR_PAUSE_REASONS.has(reason)) return false;

    const advisorSpec = resolveAdvisorModel(current.config);
    if (!advisorSpec) return false;

    if (modelSpecsEqual(advisorSpec, this.sessionModel, this.sessionModel?.thinking)) {
      return false;
    }

    const maxAdvisorCalls =
      current.config.maxAdvisorCallsPerRun ?? DEFAULT_MAX_ADVISOR_CALLS_PER_RUN;
    if ((current.advisorCallsUsed ?? 0) >= maxAdvisorCalls) {
      return false;
    }

    if (checkCeilingsLocked(current) !== null) {
      return false;
    }

    const tasks = this.store.listTasks();
    const triageCtx = this.computeTriageContext(
      { ...current, pauseReason: reason },
      tasks,
    );
    const pauseSignature = `${reason}:${triageCtx.failureSignature ?? "none"}:${current.contractVersion}`;
    if (this.lastTriageAdvisorPauseSignature === pauseSignature) {
      return false;
    }
    this.lastTriageAdvisorPauseSignature = pauseSignature;

    const requestId = randomUUID();
    const startedAt = nowIso();
    const startMs = Date.now();
    const runningRecord: AdvisorRecord = {
      requestId,
      mode: "triage_counsel",
      status: "running",
      model: advisorSpec.model,
      ...(advisorSpec.thinking ? { thinking: advisorSpec.thinking } : {}),
      startedAt,
    };

    this.store.transaction(() => {
      this.store.updateRun({
        advisorCallsUsed: (current.advisorCallsUsed ?? 0) + 1,
      });
      this.store.addBudgetUsage(undefined, true);
      this.store.upsertAdvisorRecord(runningRecord);
    });

    this.appendAudit({
      type: "advisor_started",
      requestId,
      mode: "triage_counsel",
      model: advisorSpec.model,
      ...(advisorSpec.thinking ? { thinking: advisorSpec.thinking } : {}),
    });
    this.emitStateChange();

    const contractsMarkdown = existsSync(this.store.contractsPath)
      ? readFileSync(this.store.contractsPath, "utf8")
      : "";
    const blackboardEntries = this.store.readBlackboard({
      includeProvisional: true,
    });
    const pendingProposals = this.store.listProposals({ status: "pending" });
    const lastDiagnostic = this.lastDiagnostic ?? this.loadPersistedDiagnostic();
    const verifySignal = this.verifyAbortController.signal;

    const triagePromise = (async () => {
      try {
        let diffStat: string | undefined;
        try {
          if (current.baseCommit !== current.expectedIntegrationSha) {
            diffStat = await this.worktree.diffStat(
              current.baseCommit,
              current.expectedIntegrationSha,
            );
          }
        } catch {
          // Best-effort diffStat attachment for triage counsel.
        }

        const prompt = buildTriageAdvisorPrompt({
          run: current,
          tasks,
          contractsMarkdown,
          blackboardEntries,
          pauseReason: reason,
          triageContext: triageCtx,
          pendingProposals,
          lastDiagnostic,
          diffStat,
          subdirPrefix: this.worktree.subdirPrefix,
        });

        const shortId = requestId.slice(0, 8);
        const spawnReq: SpawnRequest = {
          ownerRunId: this.runId,
          nodeId: `triage_counsel:${reason}:${shortId}`,
          requestId,
          agent: "troop-advisor",
          task: prompt,
          cwd: this.resolveAdvisorCwd("triage_counsel", undefined, current),
          context: "fresh",
          label: `advisor (triage: ${reason})`,
          model: advisorSpec.model,
          ...(advisorSpec.thinking ? { thinking: advisorSpec.thinking } : {}),
          ...(current.config.subagentTimeoutMs !== undefined
            ? { timeoutMs: current.config.subagentTimeoutMs }
            : {}),
          outputSchema: ADVISOR_ADVICE_JSON_SCHEMA,
        };

        const event = await this.sessions.runDelegation(spawnReq, {
          signal: verifySignal,
          advisorMode: "triage_counsel",
        });

        const usage = await this.resolveDelegationUsage(event);
        const durationMs = Math.max(0, Date.now() - startMs);
        const endedAt = nowIso();

        await this.withLock(async () => {
          this.triageAdvisorPromise = null;
          if (this.closed) return;

          if (usage) {
            const totalBudget = this.store.addBudgetUsage(usage, false);
            this.appendAudit({
              type: "budget_updated",
              role: "troop-advisor",
              runnerRunId: event.runId || requestId,
              usage,
              totalBudget,
            });
          }

          if (event.type === "completed") {
            const advice = parseAdvisorAdvice(
              event.structuredOutput ?? event.output,
              "triage_counsel",
            );
            this.store.upsertAdvisorRecord({
              ...runningRecord,
              status: "completed",
              endedAt,
              durationMs,
              advice,
              summary: advice.summary,
              ...(usage ? { usage } : {}),
            });
            this.appendAudit({
              type: "advisor_completed",
              requestId,
              mode: "triage_counsel",
              model: advisorSpec.model,
              ...(advisorSpec.thinking
                ? { thinking: advisorSpec.thinking }
                : {}),
              summary: advice.summary,
              confidence: advice.confidence,
              recommendationsCount: advice.recommendations.length,
              durationMs,
              ...(usage ? { usage } : {}),
            });
          } else {
            const errMsg =
              event.error ||
              (event.type === "stopped"
                ? "Triage advisor stopped"
                : "Triage advisor failed");
            this.store.upsertAdvisorRecord({
              ...runningRecord,
              status: "failed",
              endedAt,
              durationMs,
              error: errMsg,
              ...(usage ? { usage } : {}),
            });
            this.appendAudit({
              type: "advisor_failed",
              requestId,
              mode: "triage_counsel",
              model: advisorSpec.model,
              ...(advisorSpec.thinking
                ? { thinking: advisorSpec.thinking }
                : {}),
              error: errMsg,
              durationMs,
              ...(usage ? { usage } : {}),
            });
          }

          const live = this.requireRun();
          if (isRunTerminal(live.status)) {
            this.maybeResolveSettled(live);
            return;
          }
          const effectiveReason = this.pendingDrainPauseReason ?? reason;
          this.pendingDrainPauseReason = null;
          this.commitTransitionToPausedLocked(effectiveReason);
        });
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        const durationMs = Math.max(0, Date.now() - startMs);
        await this.withLock(async () => {
          this.triageAdvisorPromise = null;
          if (this.closed) return;
          this.store.upsertAdvisorRecord({
            ...runningRecord,
            status: "failed",
            endedAt: nowIso(),
            durationMs,
            error: errMsg,
          });
          this.appendAudit({
            type: "advisor_failed",
            requestId,
            mode: "triage_counsel",
            model: advisorSpec.model,
            ...(advisorSpec.thinking ? { thinking: advisorSpec.thinking } : {}),
            error: errMsg,
            durationMs,
          });
          const live = this.requireRun();
          if (isRunTerminal(live.status)) {
            this.maybeResolveSettled(live);
            return;
          }
          const effectiveReason = this.pendingDrainPauseReason ?? reason;
          this.pendingDrainPauseReason = null;
          this.commitTransitionToPausedLocked(effectiveReason);
        }).catch(() => {
          this.triageAdvisorPromise = null;
        });
      }
    })();

    this.triageAdvisorPromise = triagePromise;
    return true;
  }

  private computeTriageContext(
    run: SwarmRun,
    tasks: readonly TaskNode[],
  ): TroopTriageContext {
    const pauseReason: PauseReason = run.pauseReason ?? "user";
    const remediationsUsed = run.autoRemediationsUsed ?? 0;
    const maxAutoRemediations = run.config.maxAutoRemediations ?? 5;
    const remediationsRemaining = Math.max(
      0,
      maxAutoRemediations - remediationsUsed,
    );
    const amendmentsUsed = run.autoAmendmentsUsed ?? 0;
    const maxAutoAmendments = run.config.maxAutoAmendments ?? 3;
    const amendmentsRemaining = Math.max(
      0,
      maxAutoAmendments - amendmentsUsed,
    );

    const failedTasks = tasks
      .filter((t) => t.status === "failed")
      .map((t) => {
        const last =
          t.attempts.length > 0 ? t.attempts[t.attempts.length - 1] : undefined;
        return {
          id: t.id,
          title: t.title,
          reason: last?.summary ?? "Task failed",
          ...(last?.outcome ? { lastAttemptOutcome: last.outcome } : {}),
        };
      });

    const pendingContractBlockers = this.store.listPendingContractBlockers();
    const diagnostic = this.lastDiagnostic ?? this.loadPersistedDiagnostic();

    let failureSignature: string | undefined;
    if (pauseReason === "final_verify_failed") {
      if (diagnostic) {
        failureSignature = computeFailureSignature(
          "final_verify_failed",
          "final_verify",
          diagnostic,
        );
      }
    } else if (pauseReason === "task_failed") {
      if (failedTasks.length > 0) {
        const sortedFailed = [...failedTasks].sort((a, b) =>
          a.id.localeCompare(b.id),
        );
        const target = sortedFailed.map((t) => t.id).join(",");
        const errText = sortedFailed
          .map((t) => `${t.id}:${t.lastAttemptOutcome ?? ""}:${t.reason}`)
          .join("\n");
        failureSignature = computeFailureSignature(
          "task_failed",
          target,
          errText,
        );
      } else if (diagnostic) {
        failureSignature = computeFailureSignature(
          "task_failed",
          "task_failed",
          diagnostic,
        );
      }
    } else if (pauseReason === "verifier_escalation") {
      const escalatedTaskId =
        this.store.getLastEscalatedTaskId() ??
        this.lastEscalation?.taskId ??
        "verifier_escalation";
      const errText = diagnostic ?? this.lastEscalation?.summary ?? "";
      failureSignature = computeFailureSignature(
        "verifier_escalation",
        escalatedTaskId,
        errText,
      );
    } else if (pauseReason === "contract_amendment") {
      if (pendingContractBlockers.length > 0) {
        const target = pendingContractBlockers.map((b) => b.taskId).join(",");
        const errText = pendingContractBlockers
          .map((b) => `${b.taskId}:${b.summary}`)
          .join("\n");
        failureSignature = computeFailureSignature(
          "contract_amendment",
          target,
          errText,
        );
      } else if (diagnostic) {
        failureSignature = computeFailureSignature(
          "contract_amendment",
          "contract_amendment",
          diagnostic,
        );
      }
    } else if (pauseReason === "proposal_review") {
      const pendingProps = this.store.listProposals({ status: "pending" });
      if (pendingProps.length > 0) {
        const target = pendingProps.map((p) => p.id).sort().join(",");
        const errText = pendingProps
          .map((p) => `${p.id}:${p.title}`)
          .sort()
          .join("\n");
        failureSignature = computeFailureSignature(
          "proposal_review",
          target,
          errText,
        );
      }
    } else if (pauseReason === "verifier_error") {
      const errText = diagnostic ?? "verifier_error";
      failureSignature = computeFailureSignature(
        "verifier_error",
        "verifier",
        errText,
      );
    }

    const stagnated = Boolean(
      failureSignature &&
        run.lastFailureSignature &&
        failureSignature === run.lastFailureSignature,
    );

    const ceiling = checkCeilingsLocked(run);
    const isTriageable = TRIAGEABLE_PAUSE_REASONS.has(pauseReason);
    let humanDecisionRequired: boolean;
    if (!isTriageable || ceiling !== null) {
      humanDecisionRequired = true;
    } else if (pauseReason === "contract_amendment") {
      humanDecisionRequired =
        stagnated || remediationsRemaining <= 0 || amendmentsRemaining <= 0;
    } else if (pauseReason === "task_failed" && failedTasks.length === 0) {
      humanDecisionRequired = true;
    } else {
      humanDecisionRequired = stagnated || remediationsRemaining <= 0;
    }

    return {
      pauseReason,
      remediationsUsed,
      maxAutoRemediations,
      remediationsRemaining,
      amendmentsUsed,
      maxAutoAmendments,
      amendmentsRemaining,
      ...(failureSignature !== undefined ? { failureSignature } : {}),
      stagnated,
      humanDecisionRequired,
      failedTasks,
      pendingContractBlockers,
      ...(diagnostic !== undefined ? { diagnostic } : {}),
    };
  }

  private handleFinalVerifyFailedLocked(diagnostic: string): void {
    const live = this.requireRun();
    if (live.status !== "verifying_final") return;
    this.setLastDiagnostic(diagnostic);
    this.transitionToPausedLocked("final_verify_failed");
  }

  private maybeAutoHealOrPauseLocked(reason: PauseReason): void {
    const run = this.requireRun();
    if (isRunTerminal(run.status)) return;

    if (reason === "task_failed" && !this.lastDiagnostic) {
      const failedTasks = this.store
        .listTasks()
        .filter((t) => t.status === "failed");
      if (failedTasks.length > 0) {
        const blocks = failedTasks.map((failedTask) => {
          const lastAttempt =
            failedTask.attempts[failedTask.attempts.length - 1];
          const retryCtx = this.store.getTaskRetryContext(failedTask.id);
          return [
            `Task "${failedTask.id}" ("${failedTask.title}") failed after exhausting retries.`,
            `Owned paths: ${failedTask.ownedPaths.join(", ")}`,
            lastAttempt
              ? `Last attempt #${lastAttempt.attempt} outcome: ${lastAttempt.outcome}\n${lastAttempt.summary}`
              : "",
            retryCtx?.violatingPaths?.length
              ? `Scope violating paths: ${retryCtx.violatingPaths.join(", ")}`
              : "",
            retryCtx?.failedCommand
              ? `Failed command: ${retryCtx.failedCommand} (exit ${retryCtx.exitCode ?? "unknown"})`
              : "",
          ]
            .filter(Boolean)
            .join("\n");
        });
        this.setLastDiagnostic(blocks.join("\n\n"));
      }
    }

    // Main-window triage delegation: never spawn hidden diagnosis/amendment scouts
    // and never overwrite run.lastFailureSignature upon pausing.
    this.transitionToPausedLocked(reason);
  }

  private async recycleStalledWorker(info: ChildStallInfo): Promise<void> {
    if (this.closed || info.role !== "troop-worker" || !info.taskId) return;
    const taskId = info.taskId;

    const detachPlan = await this.withLock(async () => {
      if (this.closed) return null;
      const run = this.requireRun();
      if (run.status !== "running") return null;
      const task = this.store.getTask(taskId);
      if (!task || task.status !== "running") return null;
      if (
        task.pendingSpawnRequestId !== info.requestId &&
        (!info.runnerRunId || task.activeRunId !== info.runnerRunId)
      ) {
        return null;
      }

      const detachedMeta = this.sessions.detachActiveWorkerForTask(taskId);
      if (!detachedMeta) return null;
      const runnerRunId =
        info.runnerRunId ?? task.activeRunId ?? detachedMeta.runnerRunId;
      this.store.revokeAttemptTokens(taskId, detachedMeta.attempt);
      return {
        meta: detachedMeta,
        runnerRunId,
        expectedPendingSpawnRequestId: task.pendingSpawnRequestId,
      };
    });

    if (!detachPlan) return;

    if (detachPlan.runnerRunId) {
      try {
        await this.runner.stop(detachPlan.runnerRunId);
      } catch {
        // Best-effort cancellation of wedged worker process.
      }
    }

    await this.withLock(async () => {
      if (this.closed) return;
      const liveTask = this.store.getTask(taskId);
      if (
        !liveTask ||
        liveTask.status !== "running" ||
        liveTask.pendingSpawnRequestId !==
          detachPlan.expectedPendingSpawnRequestId
      ) {
        return;
      }

      const idleStr = formatDurationMs(info.idleMs);
      const summary = `Stalled worker "${taskId}" recycled after ${idleStr} without progress`;
      await recordWorkerInterruptedLocked(
        this.host,
        liveTask,
        detachPlan.meta,
        detachPlan.runnerRunId,
        summary,
        "live",
      );
      this.appendAudit({
        type: "recovery_action",
        action: "stall_worker_recycled",
        taskId,
        details: summary,
      });
      this.emitAlert(`${summary}; rolling back worktree and retrying.`, "warning");
      this.emitStateChange();
      this.scheduleTick();
    });
  }

  private scheduleTick(): void {
    if (this.closed || this.tickScheduled) return;
    this.tickScheduled = true;
    queueMicrotask(() => {
      this.tickScheduled = false;
      void this.tick().catch((err) => {
        const msg = err instanceof Error ? err.message : String(err);
        this.appendAudit({ type: "error", scope: "tick", message: msg });
        this.emitAlert(`Controller tick error: ${msg}`, "error");
      });
    });
  }

  private finalizeProposalArbitrationSideEffects(
    arbitration: ProposalArbitrationResult,
  ): void {
    for (const {
      proposal,
      task,
      convertedBlocksToDeps,
    } of arbitration.autoAdmitted) {
      this.pinTaskFlags({
        id: task.id,
        verifyCommands: undefined,
        skipPerMergeVerify: false,
        skipVerifier: false,
      });
      this.appendAudit({
        type: "proposal_resolved",
        proposalId: proposal.id,
        status: "approved",
        admittedTaskId: task.id,
      });
      this.appendAudit({
        type: "task_added",
        taskId: task.id,
        title: task.title,
      });
      const convNote =
        convertedBlocksToDeps && convertedBlocksToDeps.length > 0
          ? ` (converted integrated blocks -> dependsOn: ${convertedBlocksToDeps.join(", ")})`
          : "";
      this.appendAudit({
        type: "recovery_action",
        action: "auto_admit_proposal",
        taskId: task.id,
        details: `Auto-admitted proposal ${proposal.id} ("${proposal.title}") as ${task.id}${convNote}`,
      });
    }

    for (const { proposal, reason } of arbitration.rejected) {
      this.appendAudit({
        type: "proposal_resolved",
        proposalId: proposal.id,
        status: "rejected",
        rejectionReason: reason,
      });
    }

    if (arbitration.pendingReview.length > 0) {
      const details = arbitration.pendingReview.map((diag) => {
        const nonSpliceNote =
          diag.nonSpliceableBlocks.length > 0
            ? ` (non-spliceable blocks: ${diag.nonSpliceableBlocks.map((b) => `${b.taskId}[${b.status}${b.leaseHeld ? ",leased" : ""}]`).join(", ")})`
            : "";
        return `${diag.proposal.id}: "${diag.proposal.title}"${nonSpliceNote}`;
      });
      this.emitAlert(
        `${arbitration.pendingReview.length} task proposal(s) awaiting review: ${details.join("; ")}. Run /troop or ask in chat to approve or reject live.`,
        "info",
      );
    }
  }

  private pinFromStore(run: SwarmRun, tasks: readonly TaskNode[]): void {
    const taskFlags = new Map<string, PinnedTaskFlags>();
    for (const t of tasks) {
      taskFlags.set(t.id, makePinnedTaskFlags(t));
    }
    this.pinned = {
      contractSha256: run.contractSha256,
      expectedIntegrationSha: run.expectedIntegrationSha,
      perMergeVerifyCommands: [...run.config.perMergeVerifyCommands],
      finalVerifyCommands: [...run.config.finalVerifyCommands],
      preserveVerifyCachePaths: [
        ...(run.config.preserveVerifyCachePaths ?? []),
      ],
      protectedPaths: [...run.config.protectedPaths],
      taskFlags,
    };
  }

  private pinTaskFlags(
    task: Pick<
      TaskNode,
      "id" | "verifyCommands" | "skipPerMergeVerify" | "skipVerifier"
    >,
  ): void {
    this.pinned?.taskFlags.set(task.id, makePinnedTaskFlags(task));
  }

  private applyRecomputedStates(): ReturnType<typeof recomputeTaskStates> {
    const transitions = recomputeTaskStates(this.store.listTasks());
    for (const tr of transitions) {
      this.store.updateTask(tr.taskId, { status: tr.to });
      this.appendAudit({
        type: "task_status_changed",
        taskId: tr.taskId,
        from: tr.from,
        to: tr.to,
      });
    }
    return transitions;
  }

  private requireRun(): SwarmRun {
    const run = this.store.getRun();
    if (!run) {
      throw new Error(`Run "${this.runId}" not found in TroopStore`);
    }
    return run;
  }

  private setLastDiagnostic(diagnostic: string): void {
    this.lastDiagnostic = diagnostic;
    const diagPath = path.join(this.store.runDir, LAST_DIAGNOSTIC_FILENAME);
    writeFileAtomic(diagPath, diagnostic);
  }

  private clearLastDiagnostic(): void {
    this.lastDiagnostic = undefined;
    const diagPath = path.join(this.store.runDir, LAST_DIAGNOSTIC_FILENAME);
    try {
      rmSync(diagPath, { force: true });
    } catch {
      // Best-effort cleanup of persisted diagnostic file.
    }
  }

  private loadPersistedDiagnostic(): string | undefined {
    const diagPath = path.join(this.store.runDir, LAST_DIAGNOSTIC_FILENAME);
    if (!existsSync(diagPath)) {
      this.lastDiagnostic = undefined;
      return undefined;
    }
    try {
      this.lastDiagnostic = readFileSync(diagPath, "utf8");
      return this.lastDiagnostic;
    } catch {
      this.lastDiagnostic = undefined;
      return undefined;
    }
  }

  private appendAudit(payload: AuditEventPayload): void {
    if (this.closed) return;
    const event = {
      schemaVersion: 1 as const,
      timestamp: nowIso(),
      runId: this.runId,
      ...payload,
    } as TroopEvent;
    this.store.appendEvent(event);
    this.forwardAuditTelemetry(event);
  }

  private emitAgentTelemetry(
    event: Parameters<NonNullable<TroopControllerOptions["onAgentTelemetry"]>>[0],
  ): void {
    if (this.closed || !this.onAgentTelemetry) return;
    try {
      this.onAgentTelemetry(event);
    } catch {
      // Telemetry listeners must never destabilize controller execution.
    }
  }

  private forwardAuditTelemetry(event: TroopEvent): void {
    if (!this.onAgentTelemetry) return;
    if (event.type === "verify_command_finished") {
      const agentNodeId =
        event.phase === "final"
          ? "verifier:final"
          : event.taskId
            ? `verifier:${event.taskId}`
            : "verifier:final";
      this.emitAgentTelemetry({
        kind: "verify_command",
        agentNodeId,
        command: event.command,
        exitCode: event.exitCode,
        durationMs: event.durationMs,
        ...(event.outputSnippet !== undefined
          ? { outputSnippet: event.outputSnippet }
          : {}),
        ...(event.dirtyPaths !== undefined
          ? { dirtyPaths: event.dirtyPaths }
          : {}),
        timestamp: event.timestamp,
      });
    } else if (event.type === "verifier_verdict") {
      this.emitAgentTelemetry({
        kind: "verdict",
        agentNodeId: `verifier:${event.taskId}`,
        verdict: event.verdict,
        ...(event.lenses !== undefined ? { lenses: event.lenses } : {}),
        timestamp: event.timestamp,
      });
    } else if (event.type === "final_verifier_verdict") {
      this.emitAgentTelemetry({
        kind: "verdict",
        agentNodeId: "verifier:final",
        verdict: event.verdict,
        ...(event.lenses !== undefined ? { lenses: event.lenses } : {}),
        timestamp: event.timestamp,
      });
    } else if (event.type === "worker_steered") {
      this.emitAgentTelemetry({
        kind: "steer",
        agentNodeId: `worker:${event.taskId}`,
        message: event.message,
        ...(event.mode !== undefined ? { mode: event.mode } : {}),
        timestamp: event.timestamp,
      });
    }
  }

  private emitStateChange(): void {
    if (this.closed || !this.onStateChange) return;
    try {
      this.onStateChange(this.getSnapshot());
    } catch {
      // Listener errors must never destabilize controller state machine.
    }
  }

  private emitAlert(
    message: string,
    level: "info" | "warning" | "error",
  ): void {
    this.onAlert?.(message, level);
  }

  private withLock<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.lockChain.then(fn, fn);
    this.lockChain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }
}
