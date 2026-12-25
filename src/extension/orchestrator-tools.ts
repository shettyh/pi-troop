import { randomBytes } from "node:crypto";
import path from "node:path";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
  extractTaskFailureReason,
  formatAuditLogs,
  formatBlackboardEntries,
  formatPauseReasonMessage,
  formatStatusReport,
  formatTaskInspection,
  type TroopStatusSnapshotLike,
} from "../cli-format.ts";
import { resolveAdvisorModel } from "../config.ts";
import type {
  ConsultAdvisorInput,
  ConsultAdvisorResult,
} from "../controller/controller.ts";
import {
  TRIAGEABLE_PAUSE_REASONS,
  formatConcurrentConflictsError,
  validateIntermediateSkipPerMergeVerify,
  validatePlanTaskInput,
} from "../controller/dag-mutations.ts";
import type {
  CreateFromPlanInput,
  MutateDagInput,
  MutateDagResult,
} from "../controller.ts";
import {
  evaluateSwarmWorthiness,
  findConcurrentOwnedPathConflicts,
  validateDag,
} from "../dag.ts";
import { formatUsd, shortSha } from "../format-utils.ts";
import { writeFileAtomic } from "../io.ts";
import {
  ADVISOR_ADVICE_JSON_SCHEMA,
  buildPlanCritiqueAdvisorPrompt,
  formatAdvisorOutputInstructions,
  isValidAdvisorConsultationMode,
  parseAdvisorAdvice,
  type PlanCritiqueTaskInput,
} from "../prompts.ts";
import { resolveTaskByRef } from "../task-lookup.ts";
import type {
  AdvisorAdvice,
  AdvisorConsultationMode,
  AgentTelemetryEvent,
  BudgetState,
  ModelThinkingSpec,
  RunConfig,
  RunUsage,
  RunnerAdapter,
  RunnerEvent,
  SpawnRequest,
  TaskNode,
  TroopEvent,
} from "../types.ts";
import {
  loadEffectiveConfig,
  type UserConfigOptions,
} from "../user-config.ts";
import {
  applyAutoWithFallback,
  findLatestCompletedTriageAdvice,
  formatAdvisorTriageWakeupLines,
  resolveAppliedStrategy,
} from "./completion.ts";
import { loadEffectiveConfigWithWarnings } from "./configure-ui.ts";
import {
  executeTroopScout,
  resolveAutoVerifyCommandsForRepo,
} from "./scout-tool.ts";
import { TROOP_WAKEUP_MESSAGE_TYPE } from "./scrollback.ts";
import {
  formatError,
  type ApplyIntegrationResultLike,
  type TroopCompletionSummaryLike,
  type TroopControllerLike,
  type TroopLandingState,
  type UndoIntegrationResultLike,
} from "./types.ts";

export { resolveAutoVerifyCommandsForRepo };

export interface TroopOrchestratorHost {
  resolveRepoRoot(cwd: string): string | null;
  getUserConfigOpts(): UserConfigOptions | undefined;
  ensureRunner(ctx: ExtensionContext): {
    runner: RunnerAdapter | null;
    rolesError?: string;
  };
  getActiveOrWarmSnapshot(): TroopStatusSnapshotLike | null;
  getLandingState(): TroopLandingState | null;
  recordLandingState(state: TroopLandingState | null): void;
  getController(
    ctx: ExtensionContext,
    opts?: { allowTerminal?: boolean },
  ): Promise<TroopControllerLike | null>;
  dispatchFromPlan(
    ctx: ExtensionContext,
    plan: CreateFromPlanInput,
    opts: {
      config: Partial<RunConfig>;
      baseRef?: string;
      autoApplyOverride?: boolean;
      wait?: boolean;
    },
  ): Promise<TroopControllerLike>;
  getPreDispatchScoutCostUsd?(): number;
  recordScoutUsage(delta: BudgetState): void;
  onScoutTelemetry?(ctx: ExtensionContext, event: AgentTelemetryEvent): void;
  consultAdvisor?(
    ctx: ExtensionContext,
    input: ConsultAdvisorInput,
  ): Promise<ConsultAdvisorResult | null>;
  recordAdvisorUsage?(delta: BudgetState): void;
  onAdvisorTelemetry?(ctx: ExtensionContext, event: AgentTelemetryEvent): void;
  onAdvisorEvent?(
    ctx: ExtensionContext,
    event: Extract<
      TroopEvent,
      { type: "advisor_started" | "advisor_completed" | "advisor_failed" }
    >,
  ): void;
  suppressWakeupForRunId(runId: string): () => void;
  handleTerminal(
    ctrl: TroopControllerLike,
    snapshot: TroopStatusSnapshotLike,
    ctx: ExtensionContext | null,
    opts?: { autoApplyOverride?: boolean },
  ): Promise<TroopLandingState | undefined>;
  clearHandledPauseKey(): void;
  emitPlanUpdatedMilestone(
    runId: string,
    title: string,
    detail?: string,
    counts?: { integrated: number; total: number },
  ): void;
  recordTurnOrigin(
    messageType: string | undefined,
    ctx: ExtensionContext,
  ): void;
  resetTurnOrigin?(): void;
  isAutonomousTurn(ctx: ExtensionContext): boolean;
  clearWarmState?(ctx: ExtensionContext): void;
  refreshWidget(
    ctx: ExtensionContext,
    snapshot: TroopStatusSnapshotLike | null,
  ): void;
  syncAndRefresh(
    ctx: ExtensionContext,
    snapshot: TroopStatusSnapshotLike | null,
  ): void;
  clearController(ctx: ExtensionContext): void;
  emitUndoMilestone(runId: string, res: UndoIntegrationResultLike): void;
}

const ACTIVE_RUN_STATUSES = new Set(["running", "verifying_final", "paused"]);

const UNAPPLIED_LANDING_STATUSES = new Set([
  "fallback_branch",
  "skipped",
  "failed",
]);

const HUMAN_CHECKPOINT_PAUSE_REASONS: ReadonlySet<string> = new Set([
  "budget_exceeded",
  "spawn_ceiling",
  "setup_required",
  "integrity_error",
]);

const RECENT_WAVE_FOLLOWUP_REGEX =
  /\b(troop|wave|swarm|advis(?:or|e|ice)|undo|revert|rollback|apply|land|merge|diff|review\s+(?:branch|feedback|notes?|comments?|findings?|issues?|blockers?)|non[- ]?blocking\s+notes?|verif(?:ier|ication)|final\s+verify|verify\s+(?:failed|error|output|commands?)|blockers?|blackboard|contract\s+blocker|follow[- ]?up|stack|next\s+phase|wave\s*2|(?:task|tasks|run)\s+(?:fail(?:ed|ure|ures)?|error(?:s)?|status|blocked|skipped|output|logs?)|(?:fail(?:ed|ure|ures)?|blocked|skipped)\s+tasks?|why\s+did\s+(?:it|that|this|the\s+(?:task|build|tests?|checks?|verify|verification|run))\s+fail|what\s+failed|retry\s+(?:it|that|this|the|failed|tasks?)|audit\s+log|diagnostic|remediat(?:e|ion)|escalat(?:ed|ion))\b|(?<!(?:web|service)\s)\bworkers?\b/i;

const RECENT_SCOUT_FOLLOWUP_REGEX =
  /\b(troop|wave|swarm|scout(?:s|ing)?|advis(?:or|e|ice)|dispatch|findings?|plan)\b/i;

const GENERIC_TASK_ID_STOPWORDS: ReadonlySet<string> = new Set([
  "main",
  "test",
  "tests",
  "docs",
  "core",
  "utils",
  "util",
  "types",
  "type",
  "index",
  "config",
  "setup",
  "build",
  "clean",
  "common",
  "shared",
  "helper",
  "helpers",
  "base",
  "init",
  "data",
  "file",
  "files",
  "code",
  "work",
  "task",
  "tasks",
]);

const DISTINCTIVE_EXTENSIONLESS_BASENAMES: ReadonlySet<string> = new Set([
  "makefile",
  "dockerfile",
  "procfile",
  "justfile",
  "rakefile",
  "gemfile",
  "podfile",
  "vagrantfile",
]);

function escapeRegExp(raw: string): string {
  return raw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function matchesTokenBoundary(lowerPrompt: string, lowerToken: string): boolean {
  if (!lowerToken) return false;
  const re = new RegExp(
    `(?<![a-z0-9_-])${escapeRegExp(lowerToken)}(?![a-z0-9_-])`,
  );
  return re.test(lowerPrompt);
}

function matchesPathOrFileBoundary(
  lowerPrompt: string,
  lowerCandidate: string,
): boolean {
  if (!lowerCandidate) return false;
  const re = new RegExp(
    `(?<![a-z0-9_.-])${escapeRegExp(lowerCandidate)}(?![a-z0-9_-]|\\.[a-z0-9_-])`,
  );
  return re.test(lowerPrompt);
}

function collectPathCandidates(rawPaths: readonly string[]): string[] {
  const candidates = new Set<string>();
  for (const raw of rawPaths) {
    if (typeof raw !== "string") continue;
    const normalized = raw
      .trim()
      .replace(/\\/g, "/")
      .replace(/^\.\//, "")
      .replace(/\/+$/, "");
    if (!normalized) continue;

    // Strip glob segments (e.g. "src/auth/**" -> "src/auth", "src/auth/*.ts" -> "src/auth").
    if (/[*?[\]{}]/.test(normalized)) {
      const segments = normalized.split("/");
      const staticPrefix: string[] = [];
      for (const seg of segments) {
        if (/[*?[\]{}]/.test(seg)) break;
        if (seg.length > 0) staticPrefix.push(seg);
      }
      if (staticPrefix.length >= 2) {
        candidates.add(staticPrefix.join("/").toLowerCase());
      }
      continue;
    }

    const lowerPath = normalized.toLowerCase();
    if (lowerPath.includes("/")) {
      candidates.add(lowerPath);
    }
    const base = path.posix.basename(lowerPath);
    if (
      base &&
      base !== "." &&
      base !== ".." &&
      (/\.[a-z0-9]+$/.test(base) || DISTINCTIVE_EXTENSIONLESS_BASENAMES.has(base))
    ) {
      candidates.add(base);
    }
  }
  return Array.from(candidates);
}

function isDistinctiveTaskId(taskId: string): boolean {
  const lower = taskId.trim().toLowerCase();
  if (!lower) return false;
  // Indexed short slugs like "t1", "t2", "q1"
  if (/^[a-z]\d+$/.test(lower)) return true;
  // Kebab/snake slugs like "auth-types", "sqlite_adapter"
  if (lower.length >= 3 && /[-_]/.test(lower)) return true;
  // Non-generic single-word IDs
  return lower.length >= 4 && !GENERIC_TASK_ID_STOPWORDS.has(lower);
}

export interface RecentScoutContext {
  topics: string[];
  queryIds: string[];
  focusPaths: string[];
}

/**
 * Determines whether a new user prompt is plausibly following up on a recent
 * pre-dispatch `troop_scout` turn (e.g. asking about scout findings or
 * approving/dispatching a wave) versus starting an unrelated user turn.
 */
export function isPromptRelatedToRecentScout(
  prompt: string | undefined,
  scoutContext: RecentScoutContext,
): boolean {
  if (typeof prompt !== "string" || prompt.trim().length === 0) {
    return true;
  }
  if (RECENT_SCOUT_FOLLOWUP_REGEX.test(prompt)) {
    return true;
  }
  const lower = prompt.toLowerCase();
  for (const id of scoutContext.queryIds) {
    if (id.length >= 3 && matchesTokenBoundary(lower, id.toLowerCase())) {
      return true;
    }
  }
  return false;
}

/**
 * Determines whether a new user prompt is plausibly following up on a recently
 * completed/failed warm wave (e.g. "undo that", "apply the branch", "show diff",
 * "what did the verifier say?", "why did that task fail?", or mentioning a run
 * ID, branch name, task ID, or touched file path/basename). Unrelated prompts
 * return `false` so sticky warm wave state clears immediately instead of
 * lingering forever.
 */
export function isPromptRelatedToRecentWave(
  prompt: string | undefined,
  snapshot: TroopStatusSnapshotLike,
  landing: TroopLandingState | null,
): boolean {
  if (typeof prompt !== "string" || prompt.trim().length === 0) {
    return true;
  }
  if (RECENT_WAVE_FOLLOWUP_REGEX.test(prompt)) {
    return true;
  }
  const lower = prompt.toLowerCase();
  if (snapshot.run.id && lower.includes(snapshot.run.id.toLowerCase())) {
    return true;
  }
  if (
    snapshot.run.integrationBranch &&
    lower.includes(snapshot.run.integrationBranch.toLowerCase())
  ) {
    return true;
  }
  if (
    landing?.branchName &&
    lower.includes(landing.branchName.toLowerCase())
  ) {
    return true;
  }

  const touchedPaths: string[] = [];
  for (const task of snapshot.tasks) {
    if (task.id && isDistinctiveTaskId(task.id)) {
      if (matchesTokenBoundary(lower, task.id.trim().toLowerCase())) {
        return true;
      }
    }
    if (Array.isArray(task.ownedPaths)) {
      touchedPaths.push(...task.ownedPaths);
    }
    if (Array.isArray(task.attempts)) {
      for (const attempt of task.attempts) {
        const blockers = attempt.verdict?.blockers;
        if (Array.isArray(blockers)) {
          for (const blocker of blockers) {
            if (typeof blocker.path === "string" && blocker.path.trim()) {
              touchedPaths.push(blocker.path);
            }
          }
        }
      }
    }
  }
  if (Array.isArray(snapshot.recentBlackboard)) {
    for (const entry of snapshot.recentBlackboard) {
      if (Array.isArray(entry.paths)) {
        touchedPaths.push(...entry.paths);
      }
    }
  }

  for (const candidate of collectPathCandidates(touchedPaths)) {
    if (matchesPathOrFileBoundary(lower, candidate)) {
      return true;
    }
  }

  return false;
}

export function resolveEffectiveLandingState(
  snapshot: TroopStatusSnapshotLike | null,
  landing: TroopLandingState | null,
): TroopLandingState | null {
  if (!snapshot) return null;
  const { run } = snapshot;
  if (landing && landing.runId === run.id) {
    return landing;
  }
  if (run.appliedHeadSha) {
    return {
      runId: run.id,
      status: "applied",
      ...(run.targetBranch ? { targetBranch: run.targetBranch } : {}),
      ...(run.preApplyHeadSha
        ? { preApplyHeadSha: run.preApplyHeadSha }
        : {}),
      appliedHeadSha: run.appliedHeadSha,
    };
  }
  if (run.status === "completed" && run.preApplyHeadSha) {
    return {
      runId: run.id,
      status: "undone",
      ...(run.targetBranch ? { targetBranch: run.targetBranch } : {}),
      preApplyHeadSha: run.preApplyHeadSha,
    };
  }
  return null;
}

export function resolveUnappliedCompletedBranch(
  snapshot: TroopStatusSnapshotLike | null,
  landing: TroopLandingState | null,
): string | undefined {
  if (!snapshot || snapshot.run.status !== "completed") {
    return undefined;
  }
  const { run } = snapshot;
  if (run.appliedHeadSha) {
    return undefined;
  }
  const effective = resolveEffectiveLandingState(snapshot, landing);
  if (effective) {
    if (!UNAPPLIED_LANDING_STATUSES.has(effective.status)) {
      return undefined;
    }
    return (
      effective.branchName?.trim() ||
      run.integrationBranch?.trim() ||
      undefined
    );
  }
  if (!run.preApplyHeadSha) {
    return run.integrationBranch?.trim() || undefined;
  }
  return undefined;
}

export function isTroopActiveStatus(status: string | undefined): boolean {
  return typeof status === "string" && ACTIVE_RUN_STATUSES.has(status);
}

/**
 * Builds the ephemeral system-prompt context block injected via
 * `pi.on("before_agent_start")` while a Troop wave is active or warm.
 * Returns `undefined` when idle (zero overhead).
 */
export function buildTroopOrchestratorContext(
  snapshot: TroopStatusSnapshotLike | null,
  landing: TroopLandingState | null,
): string | undefined {
  if (!snapshot || snapshot.run.status === "aborted") {
    return undefined;
  }

  const { run, tasks } = snapshot;
  const isActive = ACTIVE_RUN_STATUSES.has(run.status);
  const isWarmRecent = run.status === "completed" || run.status === "failed";
  if (!isActive && !isWarmRecent) {
    return undefined;
  }

  const integrated = tasks.filter((t) => t.status === "integrated").length;
  const failed = tasks.filter((t) => t.status === "failed").length;
  const effectiveLanding = resolveEffectiveLandingState(snapshot, landing);

  // Warm recent wave: concise 2-3 line landing/branch summary (never tool-locked)
  if (!isActive) {
    const lines: string[] = [
      `[PI-TROOP RECENT WAVE] Run ${run.id} (${run.status}, ${integrated}/${tasks.length} integrated${failed > 0 ? `, ${failed} failed` : ""}) — Goal: ${run.goal}`,
    ];
    if (run.status === "completed") {
      if (effectiveLanding?.status === "applied") {
        lines.push(
          `Landed on ${effectiveLanding.targetBranch ?? "current branch"} via ${effectiveLanding.strategyUsed ?? "ff"} (${shortSha(effectiveLanding.preApplyHeadSha ?? run.baseCommit)}..${shortSha(effectiveLanding.appliedHeadSha)}). Undo via troop_control(action="undo") if asked.`,
        );
      } else if (effectiveLanding?.status === "undone") {
        lines.push(
          `Reverted on ${effectiveLanding.targetBranch ?? "branch"} (restored ${shortSha(effectiveLanding.preApplyHeadSha)}).`,
        );
      } else {
        const unappliedBranch =
          resolveUnappliedCompletedBranch(snapshot, landing) ??
          run.integrationBranch;
        lines.push(
          `Unapplied review branch: \`${unappliedBranch}\`. Land via troop_control(action="apply"), or pass baseRef="${unappliedBranch}" to troop_dispatch for a stacked Wave 2.`,
        );
      }
    } else {
      const diag = snapshot.lastDiagnostic?.trim()
        ? ` — ${snapshot.lastDiagnostic.trim().slice(0, 180)}`
        : "";
      lines.push(
        `Partial work preserved on \`${run.integrationBranch}\`${diag}. Inspect via troop_inspect or start a new wave via troop_dispatch.`,
      );
    }
    lines.push(
      "Direct tools (edit, bash, git) remain unlocked — handle follow-up edits, Git commands (status/stash/merge/push), or another wave directly.",
    );
    return lines.join("\n");
  }

  // Active wave: live snapshot + soft workspace guardrail (zero tool locking)
  const statusStr =
    run.status === "paused" && run.pauseReason
      ? `paused (${run.pauseReason})`
      : run.status;

  const lines: string[] = [
    "[PI-TROOP LIVE WAVE]",
    `Run ID: ${run.id}`,
    `Goal: ${run.goal}`,
    `Status: ${statusStr} | Contract: v${run.contractVersion} | Active workers: ${snapshot.activeWorkers}`,
    `Progress: ${integrated}/${tasks.length} integrated${failed > 0 ? `, ${failed} failed` : ""}`,
    `Budget: ${formatUsd(run.budget.estimatedCostUsd)}${run.config.maxBudgetUsd !== undefined ? ` / ${formatUsd(run.config.maxBudgetUsd)}` : ""} | Spawns: ${run.budget.spawnsUsed}${run.config.maxTotalSpawns !== undefined ? `/${run.config.maxTotalSpawns}` : ""}`,
  ];

  if (run.status === "paused") {
    lines.push(
      `Pause detail: ${formatPauseReasonMessage(run.pauseReason, snapshot)}`,
    );
    if (snapshot.triageContext) {
      const tc = snapshot.triageContext;
      lines.push(
        `Triage: remediationsRemaining=${tc.remediationsRemaining}/${tc.maxAutoRemediations} | amendmentsRemaining=${tc.amendmentsRemaining}/${tc.maxAutoAmendments} | stagnated=${tc.stagnated} | humanDecisionRequired=${tc.humanDecisionRequired}`,
      );
    }
    if (snapshot.lastDiagnostic?.trim()) {
      lines.push(`Diagnostic: ${snapshot.lastDiagnostic.trim().slice(0, 300)}`);
    }
    const triageAdvice = findLatestCompletedTriageAdvice(
      snapshot.recentAdvisorRecords,
    );
    if (triageAdvice?.advice) {
      const modelLabel = triageAdvice.model
        ? `${triageAdvice.model}${triageAdvice.thinking ? `:${triageAdvice.thinking}` : ""}`
        : "advisor";
      lines.push(
        `Advisor counsel (${modelLabel}, ${triageAdvice.advice.confidence}): ${triageAdvice.advice.summary.slice(0, 260)}`,
      );
    }
  }
  if ((snapshot.pendingProposalsCount ?? 0) > 0) {
    lines.push(`Pending proposals: ${snapshot.pendingProposalsCount}`);
  }
  if ((snapshot.pendingContractBlockersCount ?? 0) > 0) {
    lines.push(
      `Pending contract blockers: ${snapshot.pendingContractBlockersCount}`,
    );
  }

  if (tasks.length > 0) {
    const hasPhases = tasks.some(
      (t) => typeof t.phase === "string" && t.phase.trim().length > 0,
    );
    lines.push("Tasks:");
    const shownTasks = tasks.slice(0, 20);
    const formatLiveTaskLine = (task: TaskNode, indent: string): string => {
      const failureReason =
        task.status === "failed" || task.status === "blocked"
          ? extractTaskFailureReason(task, tasks)
          : undefined;
      const act =
        task.status === "running"
          ? snapshot.activeWorkerActivities?.[task.id]?.currentAction
          : undefined;
      const suffix = failureReason
        ? ` — ${failureReason}`
        : act
          ? ` — ${act.slice(0, 80)}`
          : "";
      return `${indent}- ${task.id} [${task.status}] ${task.title}${suffix}`;
    };

    if (hasPhases) {
      const phaseOrder: string[] = [];
      const phaseBuckets = new Map<string, TaskNode[]>();
      for (const task of shownTasks) {
        const key = task.phase?.trim() || "(unphased)";
        let bucket = phaseBuckets.get(key);
        if (!bucket) {
          bucket = [];
          phaseBuckets.set(key, bucket);
          phaseOrder.push(key);
        }
        bucket.push(task);
      }
      for (const p of phaseOrder) {
        lines.push(`  [${p}]`);
        for (const task of phaseBuckets.get(p)!) {
          lines.push(formatLiveTaskLine(task, "    "));
        }
      }
    } else {
      for (const task of shownTasks) {
        lines.push(formatLiveTaskLine(task, "  "));
      }
    }
    if (tasks.length > 20) {
      lines.push(`  - ... (+${tasks.length - 20} more)`);
    }
  }

  const recentBb = (snapshot.recentBlackboard ?? [])
    .filter((e) => e.status !== "discarded")
    .slice(-6);
  if (recentBb.length > 0) {
    lines.push("Recent blackboard:");
    for (const e of recentBb) {
      lines.push(
        `  - [${e.kind}/${e.status}] ${e.taskId}: ${e.summary.slice(0, 140)}`,
      );
    }
  }

  lines.push(
    "",
    "Wave coordination:",
    "- Route changes related to this active wave through `troop_update` rather than editing overlapping files in the working tree so auto-landing fast-forwards cleanly.",
    "- Inspect live details with `troop_inspect` (`status`, `task`, `diff`, `logs`, `contracts`, `blackboard`), evolve the live DAG/contracts/workers with `troop_update`, or control run lifecycle (`pause`, `resume`, `apply`, `undo`, `stop`) with `troop_control`.",
  );

  return lines.join("\n");
}

function formatDiffSummary(diff: {
  stat: string;
  patch: string;
  truncated: boolean;
}): string {
  const parts: string[] = [];
  if (diff.stat.trim()) parts.push(diff.stat.trim());
  if (diff.patch.trim()) {
    const patch = diff.patch.trim();
    parts.push(
      patch.length > 16_000
        ? `${patch.slice(0, 16_000)}\n... [patch truncated]`
        : patch,
    );
  }
  if (diff.truncated) parts.push("... [diff truncated]");
  return parts.join("\n\n") || "(no diff)";
}

function resolveTaskIdOrThrow(tasks: readonly TaskNode[], ref: string): string {
  const resolved = resolveTaskByRef(tasks, ref);
  if (!resolved.ok) {
    throw new Error(resolved.error);
  }
  return resolved.task.id;
}

function textResult<T>(text: string, details: T) {
  return {
    content: [{ type: "text" as const, text }],
    details,
  };
}

function collectPhases(tasks: readonly { phase?: string }[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const t of tasks) {
    const p = t.phase?.trim();
    if (p && !seen.has(p)) {
      seen.add(p);
      out.push(p);
    }
  }
  return out;
}

async function awaitSettledAndFormat(
  host: TroopOrchestratorHost,
  ctx: ExtensionContext,
  ctrl: TroopControllerLike,
  signal: AbortSignal | undefined,
  opts?: { autoApplyOverride?: boolean },
): Promise<{
  detached: boolean;
  snapshot: TroopStatusSnapshotLike;
  landing?: TroopLandingState;
  summary?: TroopCompletionSummaryLike;
  text: string;
}> {
  const initialSnap = ctrl.getSnapshot();
  const runId = initialSnap.run.id;
  const releaseWakeup = host.suppressWakeupForRunId(runId);

  try {
    if (signal?.aborted) {
      const snap = ctrl.getSnapshot();
      return {
        detached: true,
        snapshot: snap,
        text: `Detached from waiting on wave ${snap.run.id} (status: ${snap.run.status}); workers continue running in the background. Use troop_inspect or /troop stop to manage it.`,
      };
    }

    let detached = false;
    let onAbort: (() => void) | undefined;
    try {
      const abortPromise = signal
        ? new Promise<"aborted">((resolve) => {
            onAbort = () => resolve("aborted");
            signal.addEventListener("abort", onAbort, { once: true });
          })
        : null;

      const settledPromise = ctrl.waitUntilSettled().then(() => "settled" as const);
      const outcome = abortPromise
        ? await Promise.race([settledPromise, abortPromise])
        : await settledPromise;

      if (outcome === "aborted") {
        detached = true;
      }
    } finally {
      if (signal && onAbort) {
        signal.removeEventListener("abort", onAbort);
      }
    }

    const finalSnap = ctrl.getSnapshot();
    if (detached) {
      return {
        detached: true,
        snapshot: finalSnap,
        text: `Detached from waiting on wave ${finalSnap.run.id} (status: ${finalSnap.run.status}); workers continue running in the background.`,
      };
    }

    let landing: TroopLandingState | undefined;
    if (
      finalSnap.run.status === "completed" ||
      finalSnap.run.status === "failed"
    ) {
      landing = await host.handleTerminal(ctrl, finalSnap, ctx, {
        autoApplyOverride: opts?.autoApplyOverride,
      });
    } else {
      host.refreshWidget(ctx, finalSnap);
    }

    let summary: TroopCompletionSummaryLike | undefined;
    if (typeof ctrl.getCompletionSummary === "function") {
      try {
        summary = await ctrl.getCompletionSummary();
      } catch {
        // Best-effort completion summary.
      }
    }

    const integrated = finalSnap.tasks.filter(
      (t) => t.status === "integrated",
    ).length;
    const failed = finalSnap.tasks.filter((t) => t.status === "failed").length;
    const lines: string[] = [
      `Wave ${finalSnap.run.id} settled: ${finalSnap.run.status}${finalSnap.run.pauseReason ? ` (${finalSnap.run.pauseReason})` : ""} — ${integrated}/${finalSnap.tasks.length} integrated${failed > 0 ? `, ${failed} failed` : ""}.`,
    ];

    if (landing) {
      if (landing.status === "applied") {
        lines.push(
          `Landed on ${landing.targetBranch ?? "current branch"} via ${landing.strategyUsed ?? "ff"} (${shortSha(landing.preApplyHeadSha ?? finalSnap.run.baseCommit)}..${shortSha(landing.appliedHeadSha)}). Ask Pi to undo to revert.`,
        );
      } else if (landing.status === "fallback_branch") {
        lines.push(
          `Saved on review branch \`${landing.branchName ?? finalSnap.run.integrationBranch}\`${landing.fallbackReason ? ` (${landing.fallbackReason})` : ""}.`,
        );
      } else if (landing.status === "failed") {
        lines.push(
          `Auto-apply failed (${landing.error ?? "unknown error"}); changes remain on \`${finalSnap.run.integrationBranch}\`.`,
        );
      } else if (landing.status === "skipped") {
        lines.push(
          `Not auto-applied (autoApply=false); changes remain on \`${finalSnap.run.integrationBranch}\`.`,
        );
      }
    }

    if (finalSnap.run.status === "paused") {
      lines.push(
        `Pause: ${formatPauseReasonMessage(finalSnap.run.pauseReason, finalSnap)}`,
      );
      if (finalSnap.triageContext) {
        const tc = finalSnap.triageContext;
        lines.push(
          `Triage: remediationsRemaining=${tc.remediationsRemaining}/${tc.maxAutoRemediations} | amendmentsRemaining=${tc.amendmentsRemaining}/${tc.maxAutoAmendments} | stagnated=${tc.stagnated} | humanDecisionRequired=${tc.humanDecisionRequired}`,
        );
        if (tc.failedTasks.length > 0) {
          lines.push(
            `Failed tasks: ${tc.failedTasks.map((ft) => `${ft.id} (${ft.reason.slice(0, 120)})`).join("; ")}`,
          );
        }
        if (tc.pendingContractBlockers.length > 0) {
          lines.push(
            `Contract blockers: ${tc.pendingContractBlockers.map((b) => `${b.taskId}: ${b.summary.slice(0, 120)}`).join("; ")}`,
          );
        }
      }
      if (finalSnap.lastDiagnostic?.trim()) {
        lines.push(`Diagnostic: ${finalSnap.lastDiagnostic.trim().slice(0, 400)}`);
      }
      const advisorLines = formatAdvisorTriageWakeupLines(finalSnap);
      if (advisorLines.length > 0) {
        lines.push(...advisorLines);
      }
    } else if (
      finalSnap.run.status === "failed" &&
      finalSnap.lastDiagnostic?.trim()
    ) {
      lines.push(`Diagnostic: ${finalSnap.lastDiagnostic.trim().slice(0, 400)}`);
    }

    if (summary?.diffStat?.trim()) {
      lines.push("", "Diff stat:", summary.diffStat.trim().slice(0, 1200));
    }

    return {
      detached: false,
      snapshot: finalSnap,
      landing,
      summary,
      text: lines.join("\n"),
    };
  } finally {
    releaseWakeup();
  }
}

function summarizeMutationForMilestone(res: MutateDagResult): {
  title: string;
  detail?: string;
} {
  const parts: string[] = [];
  if (res.addedTasks && res.addedTasks.length > 0) {
    parts.push(
      `+${res.addedTasks.length} task${res.addedTasks.length === 1 ? "" : "s"} (${res.addedTasks.map((t) => t.id).join(", ")})`,
    );
  }
  if (res.updatedTaskIds && res.updatedTaskIds.length > 0) {
    parts.push(`~${res.updatedTaskIds.length} updated`);
  }
  if (res.retriedTaskIds && res.retriedTaskIds.length > 0) {
    parts.push(`retried ${res.retriedTaskIds.join(", ")}`);
  }
  if (res.skippedTaskIds && res.skippedTaskIds.length > 0) {
    parts.push(`skipped ${res.skippedTaskIds.join(", ")}`);
  }
  if (res.steeredResults && res.steeredResults.length > 0) {
    parts.push(
      `steered ${res.steeredResults.map((s) => s.taskId).join(", ")}`,
    );
  }
  if (res.approvedProposals && res.approvedProposals.length > 0) {
    parts.push(
      `approved ${res.approvedProposals.length} proposal${res.approvedProposals.length === 1 ? "" : "s"}`,
    );
  }
  if (res.rejectedProposalIds && res.rejectedProposalIds.length > 0) {
    parts.push(
      `rejected ${res.rejectedProposalIds.length} proposal${res.rejectedProposalIds.length === 1 ? "" : "s"}`,
    );
  }
  if (res.contractVersion !== undefined) {
    parts.push(`contract v${res.contractVersion}`);
  }
  if (res.resumed) {
    parts.push("resumed");
  }
  const detail = parts.join(" · ");
  return {
    title: "Plan updated",
    ...(detail ? { detail } : {}),
  };
}

const TaskComplexitySchema = Type.Union([
  Type.Literal("low"),
  Type.Literal("medium"),
  Type.Literal("high"),
]);

const WorkerDifficultySchema = Type.Union([
  Type.Literal("easy"),
  Type.Literal("medium"),
  Type.Literal("hard"),
]);

const TaskRiskSchema = Type.Union([
  Type.Literal("low"),
  Type.Literal("medium"),
  Type.Literal("high"),
]);

const AdvisorModeSchema = Type.Union([
  Type.Literal("plan_critique"),
  Type.Literal("stuck_diagnosis"),
  Type.Literal("triage_counsel"),
]);

type AdvisorAuditEvent = Extract<
  TroopEvent,
  { type: "advisor_started" | "advisor_completed" | "advisor_failed" }
>;

function formatAdvisorModelDisplay(
  model: string | undefined,
  thinking: string | undefined,
): string {
  if (!model?.trim()) return "advisor";
  const t = thinking?.trim();
  return t ? `${model.trim()}:${t}` : model.trim();
}

function formatAdvisorModeDisplay(mode: AdvisorConsultationMode): string {
  if (mode === "plan_critique") return "plan critique";
  if (mode === "stuck_diagnosis") return "stuck diagnosis";
  return "triage counsel";
}

function formatAdvisorAdviceReport(args: {
  mode: AdvisorConsultationMode;
  model?: string;
  thinking?: string;
  taskId?: string;
  advice: AdvisorAdvice;
}): string {
  const modelLabel = formatAdvisorModelDisplay(args.model, args.thinking);
  const taskPart = args.taskId ? ` · task ${args.taskId}` : "";
  const sections: string[] = [
    `# Troop Advisor (${args.mode}${taskPart} · ${modelLabel} · confidence: ${args.advice.confidence})`,
    `**Summary:** ${args.advice.summary}`,
  ];
  if (args.advice.rootCause?.trim()) {
    sections.push(`**Root Cause:** ${args.advice.rootCause.trim()}`);
  }
  if (args.advice.recommendations.length > 0) {
    sections.push(
      `**Recommendations:**\n${args.advice.recommendations.map((r, i) => `${i + 1}. ${r}`).join("\n")}`,
    );
  }
  if (args.advice.contractGaps && args.advice.contractGaps.length > 0) {
    sections.push(
      `**Contract Gaps:**\n${args.advice.contractGaps.map((g) => `- ${g}`).join("\n")}`,
    );
  }
  if (args.advice.riskFlags && args.advice.riskFlags.length > 0) {
    sections.push(
      `**Risk Flags:**\n${args.advice.riskFlags.map((f) => `- ${f}`).join("\n")}`,
    );
  }
  return sections.join("\n\n");
}

function usageToBudgetDelta(
  usage: RunUsage | undefined,
  spawnsUsed: number,
): BudgetState {
  const isFinNonNeg = (v: unknown): v is number =>
    typeof v === "number" && Number.isFinite(v) && v >= 0;
  const delta: BudgetState = {
    spawnsUsed,
    inputTokens: isFinNonNeg(usage?.inputTokens)
      ? Math.floor(usage.inputTokens)
      : 0,
    outputTokens: isFinNonNeg(usage?.outputTokens)
      ? Math.floor(usage.outputTokens)
      : 0,
    estimatedCostUsd: isFinNonNeg(usage?.costUsd) ? usage.costUsd : 0,
  };
  if (isFinNonNeg(usage?.cacheReadTokens)) {
    delta.cacheReadTokens = Math.floor(usage.cacheReadTokens);
  }
  if (isFinNonNeg(usage?.cacheWriteTokens)) {
    delta.cacheWriteTokens = Math.floor(usage.cacheWriteTokens);
  }
  if (isFinNonNeg(usage?.turns)) {
    delta.turns = Math.floor(usage.turns);
  }
  return delta;
}

function computeSubdirPrefixLocal(
  repoRoot: string,
  cwd: string | undefined,
): string | undefined {
  if (!cwd) return undefined;
  const rel = path.relative(path.resolve(repoRoot), path.resolve(cwd));
  if (!rel || rel === "." || rel.startsWith("..") || path.isAbsolute(rel)) {
    return undefined;
  }
  return rel.split(path.sep).join("/");
}

export interface StandaloneAdvisorInput {
  mode: AdvisorConsultationMode;
  goal?: string;
  question?: string;
  contractsMd?: string;
  tasks?: readonly PlanCritiqueTaskInput[];
  taskId?: string;
  context?: string;
}

export interface StandaloneAdvisorOptions {
  repoRoot: string;
  cwd?: string;
  runner: RunnerAdapter;
  advisorSpec: ModelThinkingSpec;
  activeRunId?: string;
  activeGoal?: string;
  activeContractsMd?: string;
  currentRunCostUsd?: number;
  maxBudgetUsd?: number;
  subagentTimeoutMs?: number;
  signal?: AbortSignal;
  onAgentTelemetry?: (event: AgentTelemetryEvent) => void;
  onAdvisorEvent?: (event: AdvisorAuditEvent) => void;
}

export interface StandaloneAdvisorResult {
  ok: boolean;
  aborted?: boolean;
  skippedReason?: "maxBudgetUsd";
  requestId: string;
  ownerRunId: string;
  mode: AdvisorConsultationMode;
  taskId?: string;
  model: string;
  thinking?: string;
  advice?: AdvisorAdvice;
  error?: string;
  durationMs: number;
  usageDelta: BudgetState;
  events: AdvisorAuditEvent[];
}

export async function executeStandaloneAdvisor(
  input: StandaloneAdvisorInput,
  opts: StandaloneAdvisorOptions,
): Promise<StandaloneAdvisorResult> {
  const ownerRunId =
    opts.activeRunId?.trim() || `adv-${randomBytes(4).toString("hex")}`;
  const requestId = `adv-${randomBytes(6).toString("hex")}`;
  const mode = input.mode;
  const events: AdvisorAuditEvent[] = [];

  const emitAudit = (ev: AdvisorAuditEvent): void => {
    events.push(ev);
    opts.onAdvisorEvent?.(ev);
  };

  const baseCostUsd =
    typeof opts.currentRunCostUsd === "number" &&
    Number.isFinite(opts.currentRunCostUsd) &&
    opts.currentRunCostUsd > 0
      ? opts.currentRunCostUsd
      : 0;
  if (opts.maxBudgetUsd !== undefined && baseCostUsd >= opts.maxBudgetUsd) {
    return {
      ok: false,
      skippedReason: "maxBudgetUsd",
      requestId,
      ownerRunId,
      mode,
      ...(input.taskId ? { taskId: input.taskId } : {}),
      model: opts.advisorSpec.model,
      ...(opts.advisorSpec.thinking
        ? { thinking: opts.advisorSpec.thinking }
        : {}),
      error: `Advisor skipped: maxBudgetUsd (${formatUsd(opts.maxBudgetUsd)}) reached (spent ${formatUsd(baseCostUsd)}).`,
      durationMs: 0,
      usageDelta: usageToBudgetDelta(undefined, 0),
      events,
    };
  }

  const available = await opts.runner.isAvailable();
  if (!available) {
    throw new Error(
      "troop_advise cannot run: pi-subagents runtime roles are unavailable (ensure pi-subagents >= 0.90.0 is installed and loaded).",
    );
  }

  if (opts.signal?.aborted) {
    return {
      ok: false,
      aborted: true,
      requestId,
      ownerRunId,
      mode,
      ...(input.taskId ? { taskId: input.taskId } : {}),
      model: opts.advisorSpec.model,
      ...(opts.advisorSpec.thinking
        ? { thinking: opts.advisorSpec.thinking }
        : {}),
      error: "Aborted before start",
      durationMs: 0,
      usageDelta: usageToBudgetDelta(undefined, 0),
      events,
    };
  }

  const subdirPrefix = computeSubdirPrefixLocal(opts.repoRoot, opts.cwd);
  const effectiveGoal =
    input.goal?.trim() ||
    opts.activeGoal?.trim() ||
    input.question?.trim() ||
    "Repository architecture & wave review";

  let prompt: string;
  if (mode === "plan_critique") {
    const autoVerify = resolveAutoVerifyCommandsForRepo(opts.repoRoot);
    prompt = buildPlanCritiqueAdvisorPrompt({
      goal: effectiveGoal,
      contractsMarkdown:
        input.contractsMd?.trim() ||
        opts.activeContractsMd?.trim() ||
        "(No frozen contracts.md provided yet.)",
      tasks: input.tasks ?? [],
      subdirPrefix,
      perMergeVerifyCommands: autoVerify.perMerge,
      finalVerifyCommands: autoVerify.final,
      focusQuestion: input.question,
      scoutSummary: input.context,
    });
  } else {
    const heading =
      mode === "stuck_diagnosis"
        ? "# Stuck-Task Root-Cause Diagnosis & Tactical Retry Guidance"
        : "# Cross-Task Pause Triage & Recovery Counsel";
    prompt = [
      heading,
      `## Goal\n${effectiveGoal}`,
      ...(input.taskId?.trim() ? [`## Task\n\`${input.taskId.trim()}\``] : []),
      ...(input.question?.trim()
        ? [`## Focus Question\n${input.question.trim()}`]
        : []),
      ...(input.contractsMd?.trim() || opts.activeContractsMd?.trim()
        ? [
            `## Frozen Contract\n${(input.contractsMd ?? opts.activeContractsMd)!.trim()}`,
          ]
        : []),
      ...(input.context?.trim()
        ? [`## Additional Context\n${input.context.trim()}`]
        : []),
      formatAdvisorOutputInstructions(mode),
    ].join("\n\n");
  }

  const shortId = requestId.slice(-8);
  const nodeId = input.taskId?.trim()
    ? `${input.taskId.trim()}:${mode}:${shortId}`
    : `${mode}:${shortId}`;
  const agentNodeId = `advisor:${nodeId}`;
  const label = input.taskId?.trim()
    ? `advisor (${formatAdvisorModeDisplay(mode)}: ${input.taskId.trim()})`
    : `advisor (${formatAdvisorModeDisplay(mode)})`;

  const startMs = Date.now();
  const startedTs = new Date(startMs).toISOString();
  emitAudit({
    schemaVersion: 1,
    timestamp: startedTs,
    runId: ownerRunId,
    type: "advisor_started",
    requestId,
    mode,
    ...(input.taskId ? { taskId: input.taskId } : {}),
    model: opts.advisorSpec.model,
    ...(opts.advisorSpec.thinking ? { thinking: opts.advisorSpec.thinking } : {}),
  });
  opts.onAgentTelemetry?.({
    kind: "runner_event",
    agentNodeId,
    role: "advisor",
    label,
    ...(input.taskId ? { taskId: input.taskId } : {}),
    advisorMode: mode,
    model: opts.advisorSpec.model,
    ...(opts.advisorSpec.thinking ? { thinking: opts.advisorSpec.thinking } : {}),
    event: {
      type: "started",
      runId: requestId,
      requestId,
      nodeId,
    },
    timestamp: startedTs,
  });

  let spawnedRunId: string | undefined;
  let settled = false;
  let resolveDone!: (ev: RunnerEvent) => void;
  const donePromise = new Promise<RunnerEvent>((resolve) => {
    resolveDone = (ev) => {
      if (settled) return;
      settled = true;
      resolve(ev);
    };
  });

  const emitTelemetryEvent = (ev: RunnerEvent): void => {
    opts.onAgentTelemetry?.({
      kind: "runner_event",
      agentNodeId,
      role: "advisor",
      label,
      ...(input.taskId ? { taskId: input.taskId } : {}),
      advisorMode: mode,
      model: opts.advisorSpec.model,
      ...(opts.advisorSpec.thinking
        ? { thinking: opts.advisorSpec.thinking }
        : {}),
      event: ev,
      timestamp: new Date().toISOString(),
    });
  };

  const unsubscribe = opts.runner.onEvent((event: RunnerEvent) => {
    const matches =
      (event.requestId !== undefined && event.requestId === requestId) ||
      (spawnedRunId !== undefined && event.runId === spawnedRunId);
    if (!matches || settled) return;
    if (!spawnedRunId && event.runId) {
      spawnedRunId = event.runId;
    }
    if (event.type === "progress") {
      emitTelemetryEvent(event);
      return;
    }
    if (
      event.type === "completed" ||
      event.type === "failed" ||
      event.type === "stopped"
    ) {
      emitTelemetryEvent(event);
      resolveDone(event);
    }
  });

  let aborted = false;
  const onAbort = (): void => {
    aborted = true;
    if (spawnedRunId) {
      void opts.runner.stop(spawnedRunId).catch(() => {});
    }
    const stoppedEv: RunnerEvent = {
      type: "stopped",
      runId: spawnedRunId ?? "",
      requestId,
      nodeId,
      error: "Aborted",
    };
    emitTelemetryEvent(stoppedEv);
    resolveDone(stoppedEv);
  };
  opts.signal?.addEventListener("abort", onAbort, { once: true });

  const spawnReq: SpawnRequest = {
    ownerRunId,
    nodeId,
    requestId,
    agent: "troop-advisor",
    task: prompt,
    cwd: opts.repoRoot,
    context: "fresh",
    label,
    model: opts.advisorSpec.model,
    ...(opts.advisorSpec.thinking ? { thinking: opts.advisorSpec.thinking } : {}),
    ...(opts.subagentTimeoutMs !== undefined
      ? { timeoutMs: opts.subagentTimeoutMs }
      : {}),
    outputSchema: ADVISOR_ADVICE_JSON_SCHEMA,
  };

  let spawned = false;
  try {
    const { runId } = await opts.runner.spawn(spawnReq);
    spawned = true;
    spawnedRunId = runId;
    if (aborted || opts.signal?.aborted) {
      void opts.runner.stop(runId).catch(() => {});
    }
  } catch (err) {
    const failedEv: RunnerEvent = {
      type: "failed",
      runId: "",
      requestId,
      nodeId,
      error: formatError(err),
    };
    emitTelemetryEvent(failedEv);
    resolveDone(failedEv);
  }

  let terminalEv: RunnerEvent;
  try {
    terminalEv = await donePromise;
  } finally {
    opts.signal?.removeEventListener("abort", onAbort);
    unsubscribe();
  }

  let usage = terminalEv.usage;
  if (!usage && (terminalEv.runId || spawnedRunId)) {
    try {
      const st = await opts.runner.status(terminalEv.runId || spawnedRunId!);
      if (st.usage) usage = st.usage;
    } catch {
      // Best-effort usage recovery.
    }
  }

  const durationMs = Math.max(0, Date.now() - startMs);
  const endedTs = new Date().toISOString();
  const usageDelta = usageToBudgetDelta(usage, spawned ? 1 : 0);

  if (terminalEv.type === "completed") {
    const advice = parseAdvisorAdvice(
      terminalEv.structuredOutput ?? terminalEv.output,
      mode,
    );
    emitAudit({
      schemaVersion: 1,
      timestamp: endedTs,
      runId: ownerRunId,
      type: "advisor_completed",
      requestId,
      mode,
      ...(input.taskId ? { taskId: input.taskId } : {}),
      model: opts.advisorSpec.model,
      ...(opts.advisorSpec.thinking
        ? { thinking: opts.advisorSpec.thinking }
        : {}),
      summary: advice.summary,
      confidence: advice.confidence,
      recommendationsCount: advice.recommendations.length,
      durationMs,
      ...(usage ? { usage } : {}),
    });
    return {
      ok: true,
      requestId,
      ownerRunId,
      mode,
      ...(input.taskId ? { taskId: input.taskId } : {}),
      model: opts.advisorSpec.model,
      ...(opts.advisorSpec.thinking
        ? { thinking: opts.advisorSpec.thinking }
        : {}),
      advice,
      durationMs,
      usageDelta,
      events,
    };
  }

  const errMsg =
    terminalEv.error ||
    (terminalEv.type === "stopped"
      ? "Advisor consultation stopped"
      : "Advisor consultation failed");
  emitAudit({
    schemaVersion: 1,
    timestamp: endedTs,
    runId: ownerRunId,
    type: "advisor_failed",
    requestId,
    mode,
    ...(input.taskId ? { taskId: input.taskId } : {}),
    model: opts.advisorSpec.model,
    ...(opts.advisorSpec.thinking
      ? { thinking: opts.advisorSpec.thinking }
      : {}),
    error: errMsg,
    durationMs,
    ...(usage ? { usage } : {}),
  });
  return {
    ok: false,
    ...(aborted ? { aborted: true } : {}),
    requestId,
    ownerRunId,
    mode,
    ...(input.taskId ? { taskId: input.taskId } : {}),
    model: opts.advisorSpec.model,
    ...(opts.advisorSpec.thinking
      ? { thinking: opts.advisorSpec.thinking }
      : {}),
    error: errMsg,
    durationMs,
    usageDelta,
    events,
  };
}

function buildSettledDetails(
  settled: Awaited<ReturnType<typeof awaitSettledAndFormat>>,
): Record<string, unknown> {
  return {
    runId: settled.snapshot.run.id,
    detached: settled.detached,
    status: settled.snapshot.run.status,
    ...(settled.snapshot.run.pauseReason
      ? { pauseReason: settled.snapshot.run.pauseReason }
      : {}),
    ...(settled.landing ? { landing: settled.landing } : {}),
    ...(settled.summary ? { summary: settled.summary } : {}),
    ...(settled.snapshot.triageContext
      ? { triageContext: settled.snapshot.triageContext }
      : {}),
  };
}

const DISPATCH_TASK_SCHEMA_PROPS = {
  id: Type.String({
    minLength: 1,
    description:
      'Short semantic slug matching /^[a-z0-9][a-z0-9_-]*$/ (e.g. "auth-types", "sqlite-adapter").',
  }),
  title: Type.String({ minLength: 1 }),
  phase: Type.Optional(
    Type.String({
      description: 'Optional phase label for grouping (e.g. "Phase 1: Core").',
    }),
  ),
  description: Type.String({
    minLength: 1,
    description: "Complete worker implementation instructions.",
  }),
  ownedPaths: Type.Array(Type.String({ minLength: 1 }), {
    minItems: 1,
    description:
      "Disjoint canonical repo-root-relative POSIX paths/globs this worker may modify.",
  }),
  dependsOn: Type.Optional(
    Type.Array(Type.String({ minLength: 1 }), {
      description: "Task IDs that must integrate before this task starts.",
    }),
  ),
  acceptanceCriteria: Type.Array(Type.String({ minLength: 1 }), {
    minItems: 1,
    description: "Concrete, observable acceptance criteria for this task.",
  }),
  difficulty: Type.Optional(
    Type.Union([WorkerDifficultySchema, TaskComplexitySchema], {
      description:
        'Task difficulty tier for worker model routing ("easy" | "medium" | "hard").',
    }),
  ),
  complexity: Type.Optional(TaskComplexitySchema),
  risk: Type.Optional(TaskRiskSchema),
  skipPerMergeVerify: Type.Optional(
    Type.Boolean({
      description:
        "Allowed ONLY on intermediate breaking-refactor tasks that have at least one downstream dependent.",
    }),
  ),
};

const DispatchTaskSchema = Type.Object(DISPATCH_TASK_SCHEMA_PROPS);

export function registerTroopOrchestratorHooksAndTools(
  pi: ExtensionAPI,
  host: TroopOrchestratorHost,
): void {
  let activeScoutCalls = 0;
  let activeAdvisorCalls = 0;
  let recentScoutContext: RecentScoutContext | null = null;

  const mergeRecentScoutContext = (
    prev: RecentScoutContext | null,
    queries: ReadonlyArray<{
      id?: string;
      topic: string;
      focusPaths?: string[];
    }>,
    resolvedIds?: readonly string[],
  ): RecentScoutContext => {
    const topics = new Set<string>(prev?.topics ?? []);
    const queryIds = new Set<string>(prev?.queryIds ?? []);
    const focusPaths = new Set<string>(prev?.focusPaths ?? []);
    for (const q of queries) {
      if (typeof q.topic === "string" && q.topic.trim()) {
        topics.add(q.topic.trim());
      }
      if (typeof q.id === "string" && q.id.trim()) {
        queryIds.add(q.id.trim());
      }
      if (Array.isArray(q.focusPaths)) {
        for (const fp of q.focusPaths) {
          if (typeof fp === "string" && fp.trim()) {
            focusPaths.add(fp.trim());
          }
        }
      }
    }
    if (resolvedIds) {
      for (const id of resolvedIds) {
        if (typeof id === "string" && id.trim()) {
          queryIds.add(id.trim());
        }
      }
    }
    return {
      topics: Array.from(topics).slice(-24),
      queryIds: Array.from(queryIds).slice(-24),
      focusPaths: Array.from(focusPaths).slice(-48),
    };
  };

  // 1. Dynamic system prompt context injection (zero overhead when idle, zero tool locking)
  if (typeof pi.on === "function") {
    pi.on("before_agent_start", (event, ctx) => {
      const rawEv = event as {
        messageType?: string;
        prompt?: string;
        message?: { customType?: string };
      };
      if (rawEv.messageType === "user") {
        host.recordTurnOrigin("user", ctx);
      } else if (
        rawEv.messageType === "custom" &&
        (rawEv.message?.customType === undefined ||
          rawEv.message.customType === TROOP_WAKEUP_MESSAGE_TYPE)
      ) {
        host.recordTurnOrigin("custom", ctx);
      } else if (rawEv.messageType === "custom") {
        host.recordTurnOrigin("user", ctx);
      }

      const snap = host.getActiveOrWarmSnapshot();
      const landing = host.getLandingState();

      // Clear sticky warm wave state once the user starts unrelated chat so
      // the completed widget and recent-wave context never linger forever.
      if (
        snap &&
        !isTroopActiveStatus(snap.run.status) &&
        rawEv.messageType === "user" &&
        typeof rawEv.prompt === "string" &&
        rawEv.prompt.trim().length > 0 &&
        !isPromptRelatedToRecentWave(rawEv.prompt, snap, landing)
      ) {
        recentScoutContext = null;
        host.clearWarmState?.(ctx);
        return undefined;
      }

      // Clear completed/stale scout-only widget when Pi scouted and took the
      // direct fast path without dispatching a wave (snap === null). Guard
      // against live scouts in progress and bench/scout-eval dry-run mode.
      const env = host.getUserConfigOpts()?.env ?? process.env;
      const isDryRunDispatch = env.PI_TROOP_DRY_RUN_DISPATCH === "1";
      if (
        !snap &&
        activeScoutCalls === 0 &&
        activeAdvisorCalls === 0 &&
        recentScoutContext !== null &&
        !isDryRunDispatch &&
        rawEv.messageType === "user" &&
        typeof rawEv.prompt === "string" &&
        rawEv.prompt.trim().length > 0 &&
        !isPromptRelatedToRecentScout(rawEv.prompt, recentScoutContext)
      ) {
        recentScoutContext = null;
        host.clearWarmState?.(ctx);
        return undefined;
      }

      const block = buildTroopOrchestratorContext(snap, landing);
      if (!block) return undefined;
      return {
        systemPrompt: `${event.systemPrompt}\n\n${block}`,
      };
    });

    // Track turn origin for queued followUp/steer messages delivered mid-stream
    // (where before_agent_start does not re-fire).
    pi.on("message_start", (event, ctx) => {
      const msg = (event as {
        message?: { role?: string; customType?: string };
      }).message;
      if (!msg) return;
      if (msg.role === "user") {
        host.recordTurnOrigin("user", ctx);
      } else if (
        msg.role === "custom" &&
        msg.customType === TROOP_WAKEUP_MESSAGE_TYPE
      ) {
        host.recordTurnOrigin("custom", ctx);
      }
    });

    // Clear per-turn origin when an agent loop ends so a finished autonomous
    // wakeup turn can never bleed into a subsequent user interaction.
    pi.on("agent_end", () => {
      host.resetTurnOrigin?.();
    });
  }

  if (typeof pi.registerTool !== "function") {
    return;
  }

  // 2. troop_scout (sync, read-only, parallelizable codebase research)
  pi.registerTool({
    name: "troop_scout",
    label: "Troop Scout",
    description:
      "Run 1..N parallel read-only troop-scout research subagents (read/grep/find/ls only) to investigate a repository without bloating main-window context, returning structured findings plus a [TROOP REPO CONTEXT] footer (defaults, auto-detected verify commands, dirty-tree check, repo memory). For small/coupled edits, edit directly with normal Pi tools instead of starting a wave.",
    promptSnippet:
      "Run parallel read-only codebase research before designing contracts/tasks for troop_dispatch (edit directly for small/coupled changes).",
    promptGuidelines: [
      "Use `troop_scout` for parallel read-only codebase research when tackling multi-module features, migrations, or unfamiliar repositories (> 5 files) so raw file reads don't bloat the main window.",
    ],
    annotations: {
      readOnlyHint: true,
    },
    parameters: Type.Object({
      queries: Type.Array(
        Type.Object({
          id: Type.Optional(
            Type.String({
              description: 'Optional short label (e.g. "storage", "api-callers").',
            }),
          ),
          topic: Type.String({
            minLength: 1,
            description: "Short title of the research area.",
          }),
          question: Type.String({
            minLength: 1,
            description: "Specific architectural/codebase questions to answer.",
          }),
          focusPaths: Type.Optional(
            Type.Array(Type.String({ minLength: 1 }), {
              description: "Optional repo-relative paths/globs to inspect first.",
            }),
          ),
        }),
        {
          minItems: 1,
          description:
            "One or more independent research queries executed concurrently up to maxConcurrency.",
        },
      ),
      includeRepoContext: Type.Optional(
        Type.Boolean({
          description:
            "Default true: attach [TROOP REPO CONTEXT] footer with defaults, auto-detected verify commands, dirty-tree status, and repo memory.",
        }),
      ),
    }),
    async execute(_toolCallId, params, signal, onUpdate, ctx) {
      const repoRoot = host.resolveRepoRoot(ctx.cwd);
      if (!repoRoot) {
        throw new Error(
          "troop_scout requires a Git repository (could not resolve repo root from cwd).",
        );
      }
      const { runner, rolesError } = host.ensureRunner(ctx);
      if (!runner) {
        throw new Error(
          rolesError ??
            "troop_scout cannot run: pi-subagents runtime roles are unavailable.",
        );
      }

      const activeSnap = host.getActiveOrWarmSnapshot();
      const isWaveActive =
        activeSnap !== null && isTroopActiveStatus(activeSnap.run.status);
      const activeRunId = isWaveActive ? activeSnap.run.id : undefined;
      const activeGoal = isWaveActive ? activeSnap.run.goal : undefined;
      const currentRunCostUsd = isWaveActive
        ? activeSnap.run.budget.estimatedCostUsd
        : (host.getPreDispatchScoutCostUsd?.() ?? 0);
      const activeMaxBudgetUsd = isWaveActive
        ? activeSnap.run.config.maxBudgetUsd
        : undefined;

      activeScoutCalls += 1;
      let emittedScoutTelemetry = false;
      let scoutSettled = false;
      let resolvedScoutIds: string[] | undefined;
      let res: Awaited<ReturnType<typeof executeTroopScout>>;
      try {
        res = await executeTroopScout(
          {
            queries: params.queries,
            includeRepoContext: params.includeRepoContext,
          },
          {
            repoRoot,
            cwd: ctx.cwd,
            runner,
            activeRunId,
            activeGoal,
            hasUI: ctx.hasUI,
            currentRunCostUsd,
            ...(activeMaxBudgetUsd !== undefined
              ? { maxBudgetUsd: activeMaxBudgetUsd }
              : {}),
            ...(isWaveActive
              ? {
                  scoutToolBudget:
                    activeSnap.run.config.scoutToolBudget ?? null,
                }
              : {}),
            userConfigOpts: host.getUserConfigOpts(),
            signal,
            onAgentTelemetry: host.onScoutTelemetry
              ? (event) => {
                  emittedScoutTelemetry = true;
                  host.onScoutTelemetry?.(ctx, event);
                }
              : undefined,
            onUpdate: onUpdate
              ? (update) => {
                  onUpdate(update);
                }
              : undefined,
          },
        );
        scoutSettled = true;
        resolvedScoutIds = res.results.map((r) => r.id);
      } finally {
        activeScoutCalls = Math.max(0, activeScoutCalls - 1);
        if (!isWaveActive && (emittedScoutTelemetry || scoutSettled)) {
          recentScoutContext = mergeRecentScoutContext(
            recentScoutContext,
            params.queries,
            resolvedScoutIds,
          );
        }
      }

      host.recordScoutUsage(res.usageDelta);

      return textResult(res.text, {
        ok: res.ok,
        aborted: res.aborted,
        ownerRunId: res.ownerRunId,
        succeeded: res.results.filter((r) => r.ok).length,
        total: res.results.length,
        usageDelta: res.usageDelta,
        results: res.results.map((r) => ({
          id: r.id,
          topic: r.topic,
          ok: r.ok,
          ...(r.skippedReason ? { skippedReason: r.skippedReason } : {}),
          ...(r.error ? { error: r.error } : {}),
        })),
      });
    },
  });

  // 2b. troop_advise (read-only stronger-model consultation: plan_critique, stuck_diagnosis, triage_counsel)
  pi.registerTool({
    name: "troop_advise",
    label: "Troop Advise",
    description:
      "Consult the optional read-only stronger-model advisor (`troop-advisor`) for pre-dispatch contract/DAG critique (`plan_critique`), stuck-task failure diagnosis (`stuck_diagnosis`), or cross-task pause triage (`triage_counsel`). Default `off` — when `models.advisor` is unset, returns a crisp non-error notice directing the user to `/troop models` with zero spawns.",
    promptSnippet:
      "Consult the optional read-only stronger-model advisor for plan/contract critiques, stuck-task diagnosis, or pause triage when models.advisor is configured.",
    promptGuidelines: [
      "Use `troop_advise` selectively for pre-dispatch contract/DAG critiques on complex multi-module plans or cross-task pause triage when `models.advisor` is configured (returns a clean disabled notice if `off`).",
    ],
    annotations: {
      readOnlyHint: true,
    },
    parameters: Type.Object({
      mode: Type.Optional(
        AdvisorModeSchema,
      ),
      goal: Type.Optional(
        Type.String({
          minLength: 1,
          description: "Wave goal or problem statement.",
        }),
      ),
      question: Type.Optional(
        Type.String({
          minLength: 1,
          description: "Specific question or aspect to critique/diagnose.",
        }),
      ),
      contractsMd: Type.Optional(
        Type.String({
          minLength: 1,
          description: "Proposed or current contracts.md markdown (for plan_critique).",
        }),
      ),
      tasks: Type.Optional(
        Type.Array(DispatchTaskSchema, {
          description: "Proposed task DAG (for plan_critique).",
        }),
      ),
      taskId: Type.Optional(
        Type.String({
          minLength: 1,
          description: "Target task ID, prefix, or title keyword (for stuck_diagnosis).",
        }),
      ),
      context: Type.Optional(
        Type.String({
          minLength: 1,
          description: "Optional scout summary or additional diagnostic context.",
        }),
      ),
    }),
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const rawParams = params as unknown as Record<string, unknown>;
      const contractsMd =
        typeof params.contractsMd === "string" && params.contractsMd.trim()
          ? params.contractsMd
          : typeof rawParams.contracts === "string" && rawParams.contracts.trim()
            ? rawParams.contracts
            : undefined;

      const activeSnap = host.getActiveOrWarmSnapshot();
      const isWaveActive =
        activeSnap !== null && isTroopActiveStatus(activeSnap.run.status);

      let mode: AdvisorConsultationMode;
      if (params.mode !== undefined) {
        if (!isValidAdvisorConsultationMode(params.mode)) {
          throw new Error(
            `Invalid troop_advise mode "${String(params.mode)}": expected plan_critique, stuck_diagnosis, or triage_counsel.`,
          );
        }
        mode = params.mode;
      } else if (params.taskId?.trim()) {
        mode = "stuck_diagnosis";
      } else if (contractsMd || (params.tasks && params.tasks.length > 0) || !isWaveActive) {
        mode = "plan_critique";
      } else {
        mode = "triage_counsel";
      }

      const effective = loadEffectiveConfig(host.getUserConfigOpts());
      const advisorSpec =
        (isWaveActive ? resolveAdvisorModel(activeSnap.run.config) : undefined) ??
        resolveAdvisorModel(effective.config);

      // CRITICAL GUARDRAIL: when models.advisor is unset (`off`), return a crisp,
      // non-error guidance result — NEVER throw or silently fall back to session model.
      if (!advisorSpec) {
        return textResult(
          "Advisor is currently disabled (`models.advisor` is `off`). Configure an explicit stronger advisor model via `/troop models` (or set `models.advisor` in `~/.pi/agent/troop.json`) to enable `troop_advise`. Proceed directly with your current model.",
          {
            ok: true,
            disabled: true,
            mode,
            reason: "advisor_off",
          },
        );
      }

      const repoRoot = host.resolveRepoRoot(ctx.cwd);
      if (!repoRoot) {
        throw new Error(
          "troop_advise requires a Git repository (could not resolve repo root from cwd).",
        );
      }

      const critiqueTasks: PlanCritiqueTaskInput[] | undefined = params.tasks?.map(
        (t) => ({
          id: t.id,
          title: t.title,
          ...(t.phase ? { phase: t.phase } : {}),
          description: t.description,
          dependsOn: t.dependsOn ?? [],
          ownedPaths: t.ownedPaths,
          acceptanceCriteria: t.acceptanceCriteria,
          ...(t.skipPerMergeVerify
            ? { skipPerMergeVerify: t.skipPerMergeVerify }
            : {}),
          ...(t.difficulty === "easy" ||
          t.difficulty === "medium" ||
          t.difficulty === "hard"
            ? { difficulty: t.difficulty }
            : {}),
          ...(t.risk ? { risk: t.risk } : {}),
        }),
      );

      // Active-wave controller-mediated path (uses RunnerSessionTracker, SQLite AdvisorRecord, TroopEvent audit log)
      if (isWaveActive && typeof host.consultAdvisor === "function") {
        activeAdvisorCalls += 1;
        try {
          const res = await host.consultAdvisor(ctx, {
            mode,
            goal: params.goal,
            question: params.question,
            contractsMd,
            tasks: critiqueTasks,
            taskId: params.taskId,
            context: params.context,
            advisorModelOverride: advisorSpec,
            signal,
          });
          if (res !== null) {
            if (res.disabled) {
              return textResult(
                "Advisor is currently disabled (`models.advisor` is `off`). Configure an explicit stronger advisor model via `/troop models` to enable `troop_advise`.",
                {
                  ok: true,
                  disabled: true,
                  mode,
                  reason: "advisor_off",
                },
              );
            }
            if (res.skippedReason === "maxBudgetUsd" || res.skippedReason === "spawn_ceiling") {
              return textResult(
                res.error ??
                  `Advisor consultation skipped (${res.skippedReason}).`,
                {
                  ok: false,
                  skippedReason: res.skippedReason,
                  mode,
                },
              );
            }
            if (res.ok && res.advice) {
              return textResult(
                formatAdvisorAdviceReport({
                  mode,
                  model: res.model,
                  thinking: res.thinking,
                  taskId: res.taskId,
                  advice: res.advice,
                }),
                {
                  ok: true,
                  mode,
                  requestId: res.requestId,
                  model: res.model,
                  ...(res.thinking ? { thinking: res.thinking } : {}),
                  ...(res.taskId ? { taskId: res.taskId } : {}),
                  advice: res.advice,
                  ...(res.durationMs !== undefined
                    ? { durationMs: res.durationMs }
                    : {}),
                  ...(res.usage ? { usage: res.usage } : {}),
                },
              );
            }
            return textResult(
              `Advisor consultation (${mode}) failed: ${res.error ?? "unknown error"}`,
              {
                ok: false,
                mode,
                requestId: res.requestId,
                model: res.model,
                ...(res.thinking ? { thinking: res.thinking } : {}),
                ...(res.taskId ? { taskId: res.taskId } : {}),
                error: res.error ?? "unknown error",
                ...(res.durationMs !== undefined
                  ? { durationMs: res.durationMs }
                  : {}),
              },
            );
          }
        } finally {
          activeAdvisorCalls = Math.max(0, activeAdvisorCalls - 1);
        }
      }

      // Standalone pre-dispatch (or mock controller) path — mirrors troop_scout!
      const { runner, rolesError } = host.ensureRunner(ctx);
      if (!runner) {
        throw new Error(
          rolesError ??
            "troop_advise cannot run: pi-subagents runtime roles are unavailable.",
        );
      }

      const currentRunCostUsd = isWaveActive
        ? activeSnap.run.budget.estimatedCostUsd
        : (host.getPreDispatchScoutCostUsd?.() ?? 0);
      const effectiveMaxBudgetUsd = isWaveActive
        ? activeSnap.run.config.maxBudgetUsd
        : effective.config.maxBudgetUsd;

      activeAdvisorCalls += 1;
      let res: StandaloneAdvisorResult;
      try {
        res = await executeStandaloneAdvisor(
          {
            mode,
            goal: params.goal,
            question: params.question,
            contractsMd,
            tasks: critiqueTasks,
            taskId: params.taskId,
            context: params.context,
          },
          {
            repoRoot,
            cwd: ctx.cwd,
            runner,
            advisorSpec,
            activeRunId: isWaveActive ? activeSnap.run.id : undefined,
            activeGoal: isWaveActive ? activeSnap.run.goal : undefined,
            activeContractsMd: isWaveActive
              ? activeSnap.contractsMarkdown
              : undefined,
            currentRunCostUsd,
            ...(effectiveMaxBudgetUsd !== undefined
              ? { maxBudgetUsd: effectiveMaxBudgetUsd }
              : {}),
            ...(effective.config.subagentTimeoutMs !== undefined
              ? { subagentTimeoutMs: effective.config.subagentTimeoutMs }
              : {}),
            signal,
            onAgentTelemetry: (ev) => {
              if (host.onAdvisorTelemetry) {
                host.onAdvisorTelemetry(ctx, ev);
              } else {
                host.onScoutTelemetry?.(ctx, ev);
              }
            },
            onAdvisorEvent: (ev) => {
              host.onAdvisorEvent?.(ctx, ev);
            },
          },
        );
      } finally {
        activeAdvisorCalls = Math.max(0, activeAdvisorCalls - 1);
        if (!isWaveActive) {
          recentScoutContext = mergeRecentScoutContext(
            recentScoutContext,
            [{ topic: `advisor:${mode}`, id: `advisor-${mode}` }],
          );
        }
      }

      if (
        res.usageDelta.spawnsUsed > 0 ||
        res.usageDelta.inputTokens > 0 ||
        res.usageDelta.outputTokens > 0 ||
        (res.usageDelta.cacheReadTokens ?? 0) > 0 ||
        (res.usageDelta.cacheWriteTokens ?? 0) > 0 ||
        (res.usageDelta.turns ?? 0) > 0 ||
        res.usageDelta.estimatedCostUsd > 0
      ) {
        if (host.recordAdvisorUsage) {
          host.recordAdvisorUsage(res.usageDelta);
        } else {
          host.recordScoutUsage(res.usageDelta);
        }
      }

      if (res.skippedReason === "maxBudgetUsd") {
        return textResult(
          res.error ?? "Advisor consultation skipped: maxBudgetUsd reached.",
          {
            ok: false,
            skippedReason: "maxBudgetUsd",
            mode,
            requestId: res.requestId,
            model: res.model,
            ...(res.thinking ? { thinking: res.thinking } : {}),
            usageDelta: res.usageDelta,
            events: res.events,
          },
        );
      }

      if (res.ok && res.advice) {
        return textResult(
          formatAdvisorAdviceReport({
            mode,
            model: res.model,
            thinking: res.thinking,
            taskId: res.taskId,
            advice: res.advice,
          }),
          {
            ok: true,
            mode,
            requestId: res.requestId,
            ownerRunId: res.ownerRunId,
            model: res.model,
            ...(res.thinking ? { thinking: res.thinking } : {}),
            ...(res.taskId ? { taskId: res.taskId } : {}),
            advice: res.advice,
            durationMs: res.durationMs,
            usageDelta: res.usageDelta,
            events: res.events,
          },
        );
      }

      return textResult(
        `Advisor consultation (${mode}) failed: ${res.error ?? "unknown error"}`,
        {
          ok: false,
          ...(res.aborted ? { aborted: true } : {}),
          mode,
          requestId: res.requestId,
          ownerRunId: res.ownerRunId,
          model: res.model,
          ...(res.thinking ? { thinking: res.thinking } : {}),
          ...(res.taskId ? { taskId: res.taskId } : {}),
          error: res.error ?? "unknown error",
          durationMs: res.durationMs,
          usageDelta: res.usageDelta,
          events: res.events,
        },
      );
    },
  });

  // 3. troop_dispatch (validate plan + launch wave; async in UI, auto-wait in headless)
  pi.registerTool({
    name: "troop_dispatch",
    label: "Troop Dispatch",
    description:
      "Validate a main-window-authored wave plan (frozen contracts.md + acyclic task DAG with disjoint ownedPaths), initialize isolated Git worktrees + SQLite state, and launch parallel troop-worker execution with deterministic merge verification and fresh-context adversarial review. Anti-swarm fast path: edit directly with normal Pi tools for single-task or strictly sequential tiny changes (<= 3 files). Plan approval: dispatch clear, well-scoped goals directly; pause conversationally for plan approval ONLY when a goal is large/multi-phase, high-risk, or architecturally ambiguous.",
    promptSnippet:
      "Validate and launch a parallel pi-troop wave (edit directly for single-task/tiny sequential work; pause for plan approval only on large, risky, or ambiguous goals).",
    promptGuidelines: [
      "Swarm vs. solo routing: dispatch a parallel wave via `troop_dispatch` whenever a coding request creates or modifies 2+ independent parallelizable modules/components (e.g., parallel adapters, collectors, subcommands, storage backends, domain engines) OR a multi-module refactor spanning >= 4 concrete files across distinct areas. Stay on the direct single-agent fast path (normal Pi tools, no swarm) ONLY for single-file fixes, simple renames, or tightly sequential 1–3 file edits with zero independent parallel branches.",
      "Plan & contract discipline: write a complete, self-contained frozen `contracts` markdown specifying exact exported type names, function signatures, parameter orders, return shapes, error classes, and behavioral invariants. Use short semantic kebab-case task IDs (never `t0`/`t1`), tight concrete disjoint `ownedPaths` (avoid broad globs like `src/**` that serialize work), and set `skipPerMergeVerify: true` ONLY on intermediate breaking-refactor contract tasks that have downstream dependents.",
      "Execution autonomy: dispatch clear, well-scoped goals directly without pausing for plan approval; pause in chat for confirmation ONLY when requirements are genuinely ambiguous, high-risk, or involve major unrequested architectural tradeoffs.",
    ],
    parameters: Type.Object({
      goal: Type.String({
        minLength: 1,
        description: "Overall wave goal.",
      }),
      contracts: Type.String({
        minLength: 1,
        description:
          "Full markdown content for contracts.md (v1): shared types, signatures, invariants, file ownership boundaries.",
      }),
      tasks: Type.Array(DispatchTaskSchema, {
        minItems: 1,
        description:
          "Acyclic DAG of tasks with disjoint ownedPaths across concurrent tasks.",
      }),
      baseRef: Type.Optional(
        Type.String({
          description:
            "Optional git base ref (e.g. unapplied review branch for Wave 2 stacking).",
        }),
      ),
      autoApply: Type.Optional(
        Type.Boolean({
          description: "Optional per-wave auto-apply override.",
        }),
      ),
      maxBudgetUsd: Type.Optional(
        Type.Number({
          exclusiveMinimum: 0,
          description: "Optional USD budget cap for this wave.",
        }),
      ),
      wait: Type.Optional(
        Type.Boolean({
          description:
            "Wait until the wave settles (completed, failed, or paused checkpoint). Defaults to false in interactive UI and true in headless mode.",
        }),
      ),
    }),
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      // Defense-in-depth security invariant: reject forbidden fields even if injected dynamically.
      const rawParams = params as unknown as Record<string, unknown>;
      for (const forbidden of [
        "profile",
        "verifyCommands",
        "skipVerifier",
        "trustProjectCommands",
      ]) {
        if (forbidden in rawParams && rawParams[forbidden] !== undefined) {
          throw new Error(
            `Forbidden parameter "${forbidden}" is not allowed on troop_dispatch.`,
          );
        }
      }

      const repoRoot = host.resolveRepoRoot(ctx.cwd);
      if (!repoRoot) {
        throw new Error(
          "troop_dispatch requires a Git repository (could not resolve repo root from cwd).",
        );
      }

      const trimmedGoal = params.goal.trim();
      if (!trimmedGoal) {
        throw new Error("troop_dispatch requires a non-empty goal.");
      }
      if (!params.contracts.trim()) {
        throw new Error("troop_dispatch requires non-empty contracts markdown.");
      }
      if (!Array.isArray(params.tasks) || params.tasks.length === 0) {
        throw new Error("troop_dispatch requires at least one task.");
      }

      const userConfigOpts = host.getUserConfigOpts();
      const env = userConfigOpts?.env ?? process.env;

      // Frozen dry-run evaluation hook (bench/scout-eval.ts):
      // run full pre-flight validation and write .pi/troop/dry-run-plan.json without git/worker side effects.
      if (env.PI_TROOP_DRY_RUN_DISPATCH === "1") {
        const normalizedTasks = params.tasks.map((t, i) =>
          validatePlanTaskInput(t, `tasks[${i}]`),
        );
        const effective = loadEffectiveConfig(userConfigOpts);
        const pathOpts = {
          caseInsensitive:
            process.platform === "darwin" || process.platform === "win32",
        };
        const dagCheck = validateDag(
          normalizedTasks,
          effective.config.protectedPaths,
          pathOpts,
        );
        if (!dagCheck.valid) {
          throw new Error(`Invalid plan DAG: ${dagCheck.errors.join("; ")}`);
        }
        const conflicts = findConcurrentOwnedPathConflicts(
          normalizedTasks,
          pathOpts,
        );
        if (conflicts.length > 0) {
          throw new Error(formatConcurrentConflictsError(conflicts));
        }
        validateIntermediateSkipPerMergeVerify(
          normalizedTasks,
          normalizedTasks,
        );

        const planPath = path.join(
          repoRoot,
          ".pi",
          "troop",
          "dry-run-plan.json",
        );
        const dryRunPayload = {
          goal: trimmedGoal,
          contractsMarkdown: params.contracts,
          tasks: normalizedTasks,
          swarmRecommendation: {
            recommended: true,
            rationale: "Main-window orchestrator dispatched swarm wave.",
          },
        };
        writeFileAtomic(planPath, `${JSON.stringify(dryRunPayload, null, 2)}\n`);

        return textResult(
          `Dry-run plan validated and written to ${planPath} (${normalizedTasks.length} task${normalizedTasks.length === 1 ? "" : "s"}).`,
          {
            ok: true,
            dryRun: true,
            planPath,
            taskCount: normalizedTasks.length,
          },
        );
      }

      // Anti-swarm fast path: avoid spawning worktrees for single-task or
      // strictly sequential tiny plans (unless explicitly stacking onto baseRef).
      if (!params.baseRef?.trim()) {
        const worthiness = evaluateSwarmWorthiness(
          params.tasks.map((t) => ({
            id: t.id,
            dependsOn: t.dependsOn ?? [],
            ownedPaths: t.ownedPaths,
          })),
        );
        if (!worthiness.worthy) {
          return textResult(
            `Fast path recommended (skipped swarm dispatch): ${worthiness.reason}`,
            {
              ok: false,
              fastPathRecommended: true,
              swarmWorthiness: worthiness,
            },
          );
        }
      }

      const effective = loadEffectiveConfigWithWarnings(ctx, userConfigOpts);
      const mergedConfig: Partial<RunConfig> = { ...effective.overrides };

      if (params.maxBudgetUsd !== undefined) {
        if (
          !Number.isFinite(params.maxBudgetUsd) ||
          params.maxBudgetUsd <= 0
        ) {
          throw new Error("maxBudgetUsd must be a positive number.");
        }
        mergedConfig.maxBudgetUsd = params.maxBudgetUsd;
      }

      if (params.autoApply !== undefined) {
        mergedConfig.autoApply = params.autoApply;
      }

      // Auto-detect fast per-merge checks (typecheck/lint + fast repo-memory commands)
      // separately from full final verification commands, demoting slow (>30s) commands.
      const autoVerify = resolveAutoVerifyCommandsForRepo(repoRoot);
      if (autoVerify.perMerge.length > 0) {
        mergedConfig.perMergeVerifyCommands = autoVerify.perMerge;
      }
      if (autoVerify.final.length > 0) {
        mergedConfig.finalVerifyCommands = autoVerify.final;
      }

      const shouldWait = params.wait ?? !ctx.hasUI;

      const ctrl = await host.dispatchFromPlan(
        ctx,
        {
          goal: trimmedGoal,
          contractsMarkdown: params.contracts,
          tasks: params.tasks,
        },
        {
          config: mergedConfig,
          baseRef: params.baseRef?.trim() || undefined,
          autoApplyOverride: mergedConfig.autoApply,
          wait: shouldWait,
        },
      );
      recentScoutContext = null;

      const startedSnap = ctrl.getSnapshot();
      const phases = collectPhases(startedSnap.tasks);

      if (!shouldWait) {
        const phaseNote =
          phases.length > 0 ? ` | phases: ${phases.join(", ")}` : "";
        const statusLabel =
          startedSnap.run.status === "paused" && startedSnap.run.pauseReason
            ? `${startedSnap.run.status} (${startedSnap.run.pauseReason})`
            : startedSnap.run.status;
        return textResult(
          `Dispatched wave ${startedSnap.run.id} (${startedSnap.tasks.length} task${startedSnap.tasks.length === 1 ? "" : "s"}, status: ${statusLabel}, branch: ${startedSnap.run.integrationBranch}${phaseNote}). Progress will stream as scrollback milestones; you will be woken on completion or if triage/decision is needed.`,
          {
            ok: true,
            runId: startedSnap.run.id,
            status: startedSnap.run.status,
            ...(startedSnap.run.pauseReason
              ? { pauseReason: startedSnap.run.pauseReason }
              : {}),
            integrationBranch: startedSnap.run.integrationBranch,
            taskCount: startedSnap.tasks.length,
            phases,
          },
        );
      }

      const settled = await awaitSettledAndFormat(host, ctx, ctrl, signal, {
        autoApplyOverride: mergedConfig.autoApply,
      });
      return textResult(settled.text, {
        ok: true,
        ...buildSettledDetails(settled),
        integrationBranch: settled.snapshot.run.integrationBranch,
        taskCount: settled.snapshot.tasks.length,
        phases,
      });
    },
  });

  // 4. troop_update (sync atomic live-DAG, contract & worker mutation)
  pi.registerTool({
    name: "troop_update",
    label: "Troop Update",
    description:
      "Atomically mutate an active or paused wave inside a single locked SQLite transaction: amend contracts.md, add new multi-task flows (with intra-batch dependsOn and beforeTaskIds), update pending/queued/blocked/failed tasks, steer running workers, retry failed tasks (with optional hint or expanded non-protected ownedPaths), skip tasks, approve/reject worker proposals, and resume.",
    promptSnippet:
      "Atomically evolve the active/paused wave DAG, amend contracts, steer/retry/skip tasks, or approve/reject proposals.",
    parameters: Type.Object({
      amendContracts: Type.Optional(
        Type.Object({
          contracts: Type.String({
            minLength: 1,
            description: "Full updated contracts.md markdown.",
          }),
          summary: Type.String({
            minLength: 1,
            description: "1-line summary of what changed.",
          }),
          allowBreaking: Type.Optional(
            Type.Boolean({
              description:
                "Required only when removed/modified diff lines exist while >=1 task is already integrated (confirm with user first).",
            }),
          ),
          whitelistedTaskIds: Type.Optional(
            Type.Array(Type.String({ minLength: 1 }), {
              description:
                "In-flight tasks exempt from stale reset during a breaking contract amendment.",
            }),
          ),
        }),
      ),
      addTasks: Type.Optional(
        Type.Array(
          Type.Object({
            ...DISPATCH_TASK_SCHEMA_PROPS,
            beforeTaskIds: Type.Optional(
              Type.Array(Type.String({ minLength: 1 }), {
                description:
                  "Existing pending/queued/blocked tasks that should depend on this new task.",
              }),
            ),
          }),
        ),
      ),
      updateTasks: Type.Optional(
        Type.Array(
          Type.Object({
            taskId: Type.String({
              minLength: 1,
              description:
                "Target task ID, unique prefix, or unique title keyword (must be pending, unleased ready, blocked, or failed).",
            }),
            title: Type.Optional(Type.String({ minLength: 1 })),
            phase: Type.Optional(Type.Union([Type.String(), Type.Null()])),
            description: Type.Optional(Type.String({ minLength: 1 })),
            appendDescription: Type.Optional(Type.String({ minLength: 1 })),
            ownedPaths: Type.Optional(
              Type.Array(Type.String({ minLength: 1 }), { minItems: 1 }),
            ),
            dependsOn: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
            addDependsOn: Type.Optional(
              Type.Array(Type.String({ minLength: 1 })),
            ),
            acceptanceCriteria: Type.Optional(
              Type.Array(Type.String({ minLength: 1 }), { minItems: 1 }),
            ),
            appendAcceptanceCriteria: Type.Optional(
              Type.Array(Type.String({ minLength: 1 }), { minItems: 1 }),
            ),
            difficulty: Type.Optional(
              Type.Union([WorkerDifficultySchema, TaskComplexitySchema]),
            ),
            complexity: Type.Optional(TaskComplexitySchema),
            risk: Type.Optional(TaskRiskSchema),
          }),
        ),
      ),
      steerTasks: Type.Optional(
        Type.Array(
          Type.Object({
            taskId: Type.String({
              minLength: 1,
              description:
                "Target task ID, unique prefix, or unique title keyword.",
            }),
            message: Type.String({
              minLength: 1,
              description: "Plain-English steering instruction.",
            }),
          }),
        ),
      ),
      retryTasks: Type.Optional(
        Type.Array(
          Type.Object({
            taskId: Type.String({
              minLength: 1,
              description:
                "Target task ID, unique prefix, or unique title keyword.",
            }),
            hint: Type.Optional(Type.String({ minLength: 1 })),
            ownedPaths: Type.Optional(
              Type.Array(Type.String({ minLength: 1 }), { minItems: 1 }),
            ),
          }),
        ),
      ),
      skipTaskIds: Type.Optional(
        Type.Array(
          Type.Object({
            taskId: Type.String({
              minLength: 1,
              description:
                "Target task ID, unique prefix, or unique title keyword.",
            }),
            unblockDependents: Type.Optional(Type.Boolean()),
          }),
        ),
      ),
      approveProposals: Type.Optional(
        Type.Array(
          Type.Object({
            proposalId: Type.String({ minLength: 1 }),
            dependsOn: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
            blocks: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
            ownedPaths: Type.Optional(
              Type.Array(Type.String({ minLength: 1 }), { minItems: 1 }),
            ),
          }),
        ),
      ),
      rejectProposals: Type.Optional(
        Type.Array(
          Type.Object({
            proposalId: Type.String({ minLength: 1 }),
            reason: Type.Optional(Type.String()),
          }),
        ),
      ),
      resume: Type.Optional(
        Type.Boolean({
          description:
            "Resume the wave if paused. Defaults to true when paused on a triageable failure/blocker.",
        }),
      ),
      wait: Type.Optional(
        Type.Boolean({
          description:
            "Wait until the wave settles after mutating/resuming. Defaults to false in interactive UI and true in headless mode when execution resumes.",
        }),
      ),
    }),
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      // Capture turn origin synchronously before any await so an async wakeup
      // arriving mid-call cannot misclassify an operator-directed mutation.
      const isAutonomous = host.isAutonomousTurn(ctx);
      const ctrl = await host.getController(ctx, { allowTerminal: false });
      if (!ctrl) {
        return textResult("No active or paused pi-troop wave to update.", {
          ok: false,
        });
      }
      if (typeof ctrl.mutateDag !== "function") {
        throw new Error(
          "This controller instance does not support atomic mutateDag updates.",
        );
      }

      const beforeSnap = ctrl.getSnapshot();
      const tasks = beforeSnap.tasks;

      // Resolve flexible task references (exact ID, unique prefix, or unique title keyword) cleanly up front.
      const addedTaskIds = new Set(
        (params.addTasks ?? [])
          .map((t) => (typeof t.id === "string" ? t.id.trim() : ""))
          .filter((id) => id.length > 0),
      );
      const resolvedUpdateTasks = params.updateTasks?.map((u) => ({
        ...u,
        taskId: resolveTaskIdOrThrow(tasks, u.taskId),
      }));
      const resolvedSteerTasks = params.steerTasks?.map((s) => {
        const trimmedRef = s.taskId.trim();
        if (addedTaskIds.has(trimmedRef)) {
          return { ...s, taskId: trimmedRef };
        }
        return {
          ...s,
          taskId: resolveTaskIdOrThrow(tasks, s.taskId),
        };
      });
      const resolvedRetryTasks = params.retryTasks?.map((r) => ({
        ...r,
        taskId: resolveTaskIdOrThrow(tasks, r.taskId),
      }));
      const resolvedSkipTaskIds = params.skipTaskIds?.map((s) => ({
        ...s,
        taskId: resolveTaskIdOrThrow(tasks, s.taskId),
      }));

      const isTriageablePause =
        beforeSnap.run.status === "paused" &&
        beforeSnap.run.pauseReason !== undefined &&
        TRIAGEABLE_PAUSE_REASONS.has(beforeSnap.run.pauseReason);
      const effectiveResume =
        params.resume !== undefined ? params.resume : isTriageablePause;

      const mutationInput: MutateDagInput = {
        ...(params.amendContracts !== undefined
          ? { amendContracts: params.amendContracts }
          : {}),
        ...(params.addTasks !== undefined ? { addTasks: params.addTasks } : {}),
        ...(resolvedUpdateTasks !== undefined
          ? { updateTasks: resolvedUpdateTasks }
          : {}),
        ...(resolvedSteerTasks !== undefined
          ? { steerTasks: resolvedSteerTasks }
          : {}),
        ...(resolvedRetryTasks !== undefined
          ? { retryTasks: resolvedRetryTasks }
          : {}),
        ...(resolvedSkipTaskIds !== undefined
          ? { skipTaskIds: resolvedSkipTaskIds }
          : {}),
        ...(params.approveProposals !== undefined
          ? { approveProposals: params.approveProposals }
          : {}),
        ...(params.rejectProposals !== undefined
          ? { rejectProposals: params.rejectProposals }
          : {}),
        resume: effectiveResume,
        isAutonomousTurn: isAutonomous,
      };

      const preSuppressWait = params.wait ?? (!ctx.hasUI && effectiveResume);
      const releaseWakeup = preSuppressWait
        ? host.suppressWakeupForRunId(beforeSnap.run.id)
        : null;

      try {
        const res = await ctrl.mutateDag(mutationInput);

        if (!res.ok) {
          if (res.requiresConfirmation) {
            const affected =
              res.affectedIntegratedTasks &&
              res.affectedIntegratedTasks.length > 0
                ? res.affectedIntegratedTasks.join(", ")
                : "(none)";
            const diffBlock = res.contractsUnifiedDiff
              ? `\n\nContracts diff:\n\`\`\`diff\n${res.contractsUnifiedDiff.slice(0, 4000)}\n\`\`\``
              : "";
            return textResult(
              `Breaking contract amendment affects already-integrated tasks (${affected}). Re-call troop_update with allowBreaking: true and any reconciliation addTasks (confirm with the user first if user-facing requirements changed).${diffBlock}`,
              {
                ...res,
              },
            );
          }
          if (res.humanDecisionRequired) {
            return textResult(
              `Autonomous update halted (humanDecisionRequired: true): ${res.reason ?? "Human decision required."} Present the root cause and options to the user and wait for their reply.`,
              {
                ...res,
              },
            );
          }
          return textResult(
            `Update rejected: ${res.reason ?? "unknown reason"}`,
            { ...res },
          );
        }

        const afterSnap = ctrl.getSnapshot();
        if (res.resumed || afterSnap.run.status !== "paused") {
          host.clearHandledPauseKey();
        }

        const milestone = summarizeMutationForMilestone(res);
        const integrated = afterSnap.tasks.filter(
          (t) => t.status === "integrated",
        ).length;
        host.emitPlanUpdatedMilestone(
          afterSnap.run.id,
          milestone.title,
          milestone.detail,
          { integrated, total: afterSnap.tasks.length },
        );
        host.syncAndRefresh(ctx, afterSnap);

        const shouldWait =
          params.wait ?? (!ctx.hasUI && Boolean(res.resumed));

        if (shouldWait) {
          const settled = await awaitSettledAndFormat(host, ctx, ctrl, signal);
          const prefix = milestone.detail
            ? `Updated wave ${afterSnap.run.id} (${milestone.detail}).\n\n`
            : `Updated wave ${afterSnap.run.id}.\n\n`;
          return textResult(`${prefix}${settled.text}`, {
            ...res,
            ...buildSettledDetails(settled),
          });
        }

        const summaryLine = milestone.detail
          ? `Updated wave ${afterSnap.run.id} (${milestone.detail}). Run status: ${afterSnap.run.status}.`
          : `Updated wave ${afterSnap.run.id}. Run status: ${afterSnap.run.status}.`;
        return textResult(summaryLine, {
          ...res,
          runId: afterSnap.run.id,
          status: afterSnap.run.status,
        });
      } finally {
        releaseWakeup?.();
      }
    },
  });

  // 5. troop_inspect (sync, read-only — includes blackboard)
  pi.registerTool({
    name: "troop_inspect",
    label: "Troop Inspect",
    description:
      "Read-only live view into the active or latest pi-troop wave (status, task details, diff, audit logs, frozen contracts.md, or worker blackboard entries).",
    promptSnippet:
      "Inspect live or recent pi-troop wave status, task details, diffs, audit logs, contracts, or blackboard.",
    annotations: {
      readOnlyHint: true,
    },
    parameters: Type.Object({
      action: Type.Enum(
        ["status", "task", "diff", "logs", "contracts", "blackboard"],
        {
          description: "What to inspect in the Troop wave.",
        },
      ),
      taskId: Type.Optional(
        Type.String({
          description:
            "Task ID, unique prefix, or unique title keyword (required for action='task', optional for action='diff' or action='blackboard').",
        }),
      ),
      limit: Type.Optional(
        Type.Integer({
          minimum: 1,
          maximum: 200,
          description:
            "Max entries for action='logs' or action='blackboard' (default 20, max 200).",
        }),
      ),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const ctrl = await host.getController(ctx, { allowTerminal: true });
      if (!ctrl) {
        return textResult("No active or recent pi-troop wave found.", {
          ok: false,
          action: params.action,
        });
      }

      const snap = ctrl.getSnapshot();
      switch (params.action) {
        case "status": {
          const report = formatStatusReport(snap);
          const landing = host.getLandingState();
          const landingNote =
            landing && landing.runId === snap.run.id
              ? `\nLanding: ${landing.status}${landing.targetBranch ? ` (${landing.targetBranch})` : landing.branchName ? ` (${landing.branchName})` : ""}`
              : "";
          return textResult(`${report}${landingNote}`, {
            ok: true,
            action: "status",
            runId: snap.run.id,
            status: snap.run.status,
            landing,
          });
        }
        case "task": {
          if (!params.taskId?.trim()) {
            throw new Error(
              'troop_inspect(action="task") requires a non-empty taskId.',
            );
          }
          const resolvedTaskId = resolveTaskIdOrThrow(
            snap.tasks,
            params.taskId.trim(),
          );
          const inspection = ctrl.inspectTask(resolvedTaskId);
          return textResult(
            formatTaskInspection(inspection, Date.now(), {
              allTasks: snap.tasks,
            }),
            {
              ok: true,
              action: "task",
              taskId: resolvedTaskId,
              status: inspection.task.status,
            },
          );
        }
        case "diff": {
          const rawTaskRef = params.taskId?.trim();
          const resolvedTaskId = rawTaskRef
            ? resolveTaskIdOrThrow(snap.tasks, rawTaskRef)
            : undefined;
          const diff = await ctrl.diff(resolvedTaskId);
          return textResult(formatDiffSummary(diff), {
            ok: true,
            action: "diff",
            taskId: resolvedTaskId,
            truncated: diff.truncated,
          });
        }
        case "logs": {
          const limit = Math.min(Math.max(1, params.limit ?? 20), 200);
          const events = ctrl.getRecentAuditEvents(limit);
          return textResult(
            formatAuditLogs(events, { runId: snap.run.id, limit }),
            {
              ok: true,
              action: "logs",
              count: events.length,
            },
          );
        }
        case "contracts": {
          const body =
            snap.contractsMarkdown?.trim() || "(no contracts frozen yet)";
          return textResult(
            `Contract v${snap.run.contractVersion} (run ${snap.run.id}):\n\n${body}`,
            {
              ok: true,
              action: "contracts",
              contractVersion: snap.run.contractVersion,
            },
          );
        }
        case "blackboard": {
          const limit = Math.min(Math.max(1, params.limit ?? 20), 200);
          const rawTaskRef = params.taskId?.trim();
          const resolvedTaskId = rawTaskRef
            ? resolveTaskIdOrThrow(snap.tasks, rawTaskRef)
            : undefined;
          const entries =
            typeof ctrl.getBlackboard === "function"
              ? ctrl.getBlackboard({
                  ...(resolvedTaskId ? { taskId: resolvedTaskId } : {}),
                  limit,
                })
              : (snap.recentBlackboard ?? [])
                  .filter(
                    (e) => !resolvedTaskId || e.taskId === resolvedTaskId,
                  )
                  .slice(-limit);
          return textResult(
            formatBlackboardEntries(entries, {
              runId: snap.run.id,
              taskId: resolvedTaskId,
            }),
            {
              ok: true,
              action: "blackboard",
              count: entries.length,
              ...(resolvedTaskId ? { taskId: resolvedTaskId } : {}),
              entries,
            },
          );
        }
      }
    },
  });

  // 6. troop_control (narrowed strictly to run-level lifecycle switches)
  pi.registerTool({
    name: "troop_control",
    label: "Troop Control",
    description:
      "Execute run-level pi-troop lifecycle switches: pause, resume (optionally raising maxBudgetUsd or raising/uncapping maxTotalSpawns), apply, undo, or stop.",
    promptSnippet:
      "Control the active/recent pi-troop wave lifecycle (pause, resume, apply, undo, stop).",
    parameters: Type.Object({
      action: Type.Enum(["pause", "resume", "apply", "undo", "stop"], {
        description: "Lifecycle action to execute.",
      }),
      maxBudgetUsd: Type.Optional(
        Type.Number({
          exclusiveMinimum: 0,
          description:
            "Optional new USD budget cap (for operator-directed resume only; rejected on autonomous turns).",
        }),
      ),
      maxTotalSpawns: Type.Optional(
        Type.Union([Type.Integer({ minimum: 1 }), Type.Null()], {
          description:
            "Optional new spawn ceiling (positive integer, or null to uncap) for operator-directed resume only (rejected on autonomous turns).",
        }),
      ),
      stopActive: Type.Optional(
        Type.Boolean({
          description: "Stop active workers immediately when pausing.",
        }),
      ),
      force: Type.Optional(
        Type.Boolean({
          description: "Also clean up worktrees and branches when stopping.",
        }),
      ),
      wait: Type.Optional(
        Type.Boolean({
          description:
            "For resume: wait until the wave settles. Defaults to false in interactive UI and true in headless mode.",
        }),
      ),
    }),
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      // Capture turn origin synchronously before any await to prevent races.
      const isAutonomous = host.isAutonomousTurn(ctx);
      const allowTerminal =
        params.action === "apply" ||
        params.action === "undo" ||
        params.action === "stop";
      const ctrl = await host.getController(ctx, { allowTerminal });
      if (!ctrl) {
        if (params.action === "stop" && host.getActiveOrWarmSnapshot()) {
          host.clearController(ctx);
          return textResult("Cleared warm pi-troop wave state.", {
            ok: true,
            action: "stop",
          });
        }
        return textResult(
          `No pi-troop wave available for action "${params.action}".`,
          { ok: false, action: params.action },
        );
      }

      switch (params.action) {
        case "pause": {
          const stopActive = Boolean(params.stopActive);
          await ctrl.pause({ stopActive, reason: "user" });
          const snap = ctrl.getSnapshot();
          host.syncAndRefresh(ctx, snap);
          return textResult(
            stopActive
              ? `Paused wave ${snap.run.id} (active workers stopped).`
              : `Pausing wave ${snap.run.id} (draining active workers).`,
            { ok: true, action: "pause", runId: snap.run.id, stopActive },
          );
        }

        case "resume": {
          const beforeSnap = ctrl.getSnapshot();
          const pauseReason = beforeSnap.run.pauseReason;

          if (isAutonomous) {
            if (
              params.maxBudgetUsd !== undefined ||
              params.maxTotalSpawns !== undefined
            ) {
              return textResult(
                `Autonomous resume halted (humanDecisionRequired: true): raising or modifying maxBudgetUsd/maxTotalSpawns requires explicit user approval. Present the current budget/spawn state (${formatPauseReasonMessage(pauseReason, beforeSnap)}) to the user and wait for their reply.`,
                {
                  ok: false,
                  humanDecisionRequired: true,
                  action: "resume",
                  pauseReason,
                },
              );
            }

            const isHumanCheckpoint =
              beforeSnap.run.status === "paused" &&
              ((pauseReason !== undefined &&
                HUMAN_CHECKPOINT_PAUSE_REASONS.has(pauseReason)) ||
                beforeSnap.triageContext?.humanDecisionRequired !== false);
            if (isHumanCheckpoint) {
              return textResult(
                `Autonomous resume halted (humanDecisionRequired: true): wave ${beforeSnap.run.id} is paused on a human checkpoint (${pauseReason ?? "paused"}). ${formatPauseReasonMessage(pauseReason, beforeSnap)} — ask the user how to proceed and wait for their reply.`,
                {
                  ok: false,
                  humanDecisionRequired: true,
                  action: "resume",
                  pauseReason,
                },
              );
            }
          }

          const resumeOpts: {
            maxBudgetUsd?: number;
            maxTotalSpawns?: number | null;
            isAutonomousTurn?: boolean;
          } = {
            isAutonomousTurn: isAutonomous,
          };
          if (params.maxBudgetUsd !== undefined) {
            if (
              !Number.isFinite(params.maxBudgetUsd) ||
              params.maxBudgetUsd <= 0
            ) {
              throw new Error("maxBudgetUsd must be a positive number.");
            }
            resumeOpts.maxBudgetUsd = params.maxBudgetUsd;
          }
          if (params.maxTotalSpawns !== undefined) {
            if (
              params.maxTotalSpawns !== null &&
              (!Number.isInteger(params.maxTotalSpawns) ||
                params.maxTotalSpawns < 1)
            ) {
              throw new Error(
                "maxTotalSpawns must be a positive integer or null.",
              );
            }
            resumeOpts.maxTotalSpawns = params.maxTotalSpawns;
          }

          const shouldWait = params.wait ?? !ctx.hasUI;
          const releaseWakeup = shouldWait
            ? host.suppressWakeupForRunId(beforeSnap.run.id)
            : null;

          try {
            host.clearHandledPauseKey();
            await ctrl.resume(resumeOpts);
            const snap = ctrl.getSnapshot();
            host.syncAndRefresh(ctx, snap);

            if (shouldWait) {
              const settled = await awaitSettledAndFormat(
                host,
                ctx,
                ctrl,
                signal,
              );
              return textResult(
                `Resumed wave ${snap.run.id}.\n\n${settled.text}`,
                {
                  ok: true,
                  action: "resume",
                  ...buildSettledDetails(settled),
                  ...(resumeOpts.maxBudgetUsd !== undefined
                    ? { maxBudgetUsd: resumeOpts.maxBudgetUsd }
                    : {}),
                  ...(resumeOpts.maxTotalSpawns !== undefined
                    ? { maxTotalSpawns: resumeOpts.maxTotalSpawns }
                    : {}),
                },
              );
            }

            const extras: string[] = [];
            if (resumeOpts.maxBudgetUsd !== undefined) {
              extras.push(`maxBudgetUsd=${formatUsd(resumeOpts.maxBudgetUsd)}`);
            }
            if (resumeOpts.maxTotalSpawns !== undefined) {
              extras.push(
                `maxTotalSpawns=${resumeOpts.maxTotalSpawns === null ? "unlimited" : resumeOpts.maxTotalSpawns}`,
              );
            }
            return textResult(
              `Resumed wave ${snap.run.id}${extras.length > 0 ? ` (${extras.join(", ")})` : ""}.`,
              {
                ok: true,
                action: "resume",
                runId: snap.run.id,
                status: snap.run.status,
                ...(snap.run.pauseReason
                  ? { pauseReason: snap.run.pauseReason }
                  : {}),
                ...(resumeOpts.maxBudgetUsd !== undefined
                  ? { maxBudgetUsd: resumeOpts.maxBudgetUsd }
                  : {}),
                ...(resumeOpts.maxTotalSpawns !== undefined
                  ? { maxTotalSpawns: resumeOpts.maxTotalSpawns }
                  : {}),
              },
            );
          } finally {
            releaseWakeup?.();
          }
        }

        case "apply": {
          const res: ApplyIntegrationResultLike =
            await applyAutoWithFallback(ctrl);
          const freshSnap = ctrl.getSnapshot();
          if (!res.ok) {
            const err = res.error ?? "Failed to apply integration branch.";
            const prevLanding = host.getLandingState();
            const alreadyApplied =
              prevLanding?.runId === freshSnap.run.id &&
              prevLanding.status === "applied";
            if (!alreadyApplied) {
              host.recordLandingState({
                runId: freshSnap.run.id,
                status: "failed",
                error: err,
                branchName: freshSnap.run.integrationBranch,
              });
            }
            host.refreshWidget(ctx, freshSnap);
            return textResult(err, { ok: false, action: "apply", result: res });
          }

          const strategy = resolveAppliedStrategy(res);
          if (
            strategy === "ff" ||
            strategy === "merge" ||
            strategy === "cherry-pick"
          ) {
            try {
              await ctrl.clean({ deleteBranches: true });
            } catch {
              // Best-effort cleanup.
            }
            const postSnap = ctrl.getSnapshot();
            const preSha =
              res.preApplyHeadSha ??
              postSnap.run.preApplyHeadSha ??
              postSnap.run.baseCommit;
            const headSha =
              res.appliedHeadSha ??
              res.headSha ??
              postSnap.run.appliedHeadSha ??
              postSnap.run.expectedIntegrationSha;
            host.recordLandingState({
              runId: postSnap.run.id,
              status: "applied",
              strategyUsed: strategy,
              targetBranch:
                res.targetBranch ?? res.branchName ?? postSnap.run.targetBranch,
              preApplyHeadSha: preSha,
              appliedHeadSha: headSha,
            });
            host.refreshWidget(ctx, postSnap);
            return textResult(
              `Applied wave changes via ${strategy} (${shortSha(preSha)}..${shortSha(headSha)}). Ask Pi to undo to revert.`,
              { ok: true, action: "apply", strategy, result: res },
            );
          }

          host.recordLandingState({
            runId: freshSnap.run.id,
            status: "fallback_branch",
            strategyUsed: strategy,
            branchName: res.branchName ?? freshSnap.run.integrationBranch,
            fallbackReason: res.fallbackReason,
            appliedHeadSha: res.appliedHeadSha ?? res.headSha,
          });
          host.refreshWidget(ctx, freshSnap);
          return textResult(
            `Saved wave changes to branch ${res.branchName ?? freshSnap.run.integrationBranch}${res.fallbackReason ? ` (${res.fallbackReason})` : ""}.`,
            { ok: true, action: "apply", strategy, result: res },
          );
        }

        case "undo": {
          const snap = ctrl.getSnapshot();
          if (typeof ctrl.undo !== "function") {
            return textResult(
              "Undo is not supported by this controller instance.",
              { ok: false, action: "undo" },
            );
          }
          const res = await ctrl.undo();
          if (!res.ok) {
            const manual = res.manualCommand
              ? ` Manual command: \`${res.manualCommand}\``
              : "";
            return textResult(
              `Could not undo wave ${snap.run.id}: ${res.error ?? "preconditions not met"}.${manual}`,
              { ok: false, action: "undo", result: res },
            );
          }
          const freshSnap = ctrl.getSnapshot();
          host.emitUndoMilestone(freshSnap.run.id, res);
          host.refreshWidget(ctx, freshSnap);
          return textResult(
            `Reverted wave ${freshSnap.run.id}${res.branchName ? ` on ${res.branchName}` : ""} (${shortSha(res.revertedFromSha)} -> ${shortSha(res.restoredHeadSha)}).`,
            { ok: true, action: "undo", result: res },
          );
        }

        case "stop": {
          const snap = ctrl.getSnapshot();
          const isTerminal =
            snap.run.status === "completed" ||
            snap.run.status === "failed" ||
            snap.run.status === "aborted";
          if (!isTerminal) {
            await ctrl.abort();
          }
          if (params.force) {
            try {
              await ctrl.clean({ deleteBranches: true });
            } catch {
              // Best-effort forced cleanup.
            }
          }
          try {
            await ctrl.shutdown();
          } catch {
            // Ignore shutdown cleanup errors on stop.
          }
          host.clearController(ctx);
          return textResult(
            `Stopped pi-troop wave ${snap.run.id}${params.force ? " (cleaned worktrees & branches)" : ""}.`,
            {
              ok: true,
              action: "stop",
              runId: snap.run.id,
              force: Boolean(params.force),
            },
          );
        }
      }
    },
  });
}
