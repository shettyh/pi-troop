import { formatDurationMs, formatUsd, shortSha } from "../format-utils.ts";
import type {
  ActiveWorkerActivity,
  AdvisorConsultationMode,
  BlackboardEntry,
  PauseReason,
  SwarmRun,
  TaskComplexity,
  TaskInspection,
  TaskNode,
  TroopEvent,
  TroopStatusSnapshot,
  WorkerDifficulty,
} from "../types.ts";
import {
  getWorkerDefaultModelSpec,
  getWorkerTierModelSpec,
  hasTieredWorkerModels,
  type EffectiveConfigResult,
} from "../user-config.ts";

export type TroopStatusSnapshotLike = TroopStatusSnapshot;

function truncateSingleLine(raw: string, maxLen: number): string {
  const collapsed = raw.replace(/\s+/g, " ").trim();
  if (collapsed.length <= maxLen) return collapsed;
  const budget = Math.max(1, maxLen - 1);
  const slice = collapsed.slice(0, budget);
  const lastSpace = slice.lastIndexOf(" ");
  if (lastSpace > Math.floor(budget * 0.7)) {
    return `${slice.slice(0, lastSpace).trimEnd()}…`;
  }
  return `${slice.trimEnd()}…`;
}

function formatShortTime(iso: unknown): string {
  if (typeof iso !== "string" || iso.trim().length === 0) {
    return "??:??:??";
  }
  const m = /T(\d{2}:\d{2}:\d{2})/.exec(iso);
  if (m) return m[1];
  const parsed = Date.parse(iso);
  if (Number.isFinite(parsed)) {
    return new Date(parsed).toISOString().slice(11, 19);
  }
  return iso.slice(0, 8);
}

function formatActivityElapsed(
  startedAt: string,
  nowMs: number,
): string | undefined {
  const startMs = Date.parse(startedAt);
  if (!Number.isFinite(startMs)) return undefined;
  return formatDurationMs(Math.max(0, nowMs - startMs));
}

export function pluralize(
  count: number,
  singular: string,
  plural = `${singular}s`,
): string {
  return `${count} ${count === 1 ? singular : plural}`;
}

export function formatAdvisorModeLabel(
  mode: AdvisorConsultationMode | undefined,
): string {
  switch (mode) {
    case "plan_critique":
      return "plan critique";
    case "stuck_diagnosis":
      return "stuck diagnosis";
    case "triage_counsel":
      return "triage";
    default:
      return "consultation";
  }
}

export function formatModelThinkingLabel(
  model: string | undefined,
  thinking: string | undefined,
): string | undefined {
  const cleanModel = model?.trim();
  if (!cleanModel) return undefined;
  const cleanThinking = thinking?.trim();
  return cleanThinking ? `${cleanModel}:${cleanThinking}` : cleanModel;
}

function formatBudgetCost(budget: SwarmRun["budget"]): string {
  if (
    budget.estimatedCostUsd === 0 &&
    (budget.inputTokens > 0 || budget.outputTokens > 0)
  ) {
    return "n/a";
  }
  return formatUsd(budget.estimatedCostUsd);
}

export function countTasksByStatus(tasks: readonly TaskNode[]): {
  total: number;
  integrated: number;
  active: number;
  queued: number;
  failed: number;
  blocked: number;
  skipped: number;
} {
  let integrated = 0;
  let active = 0;
  let queued = 0;
  let failed = 0;
  let blocked = 0;
  let skipped = 0;
  for (const t of tasks) {
    switch (t.status) {
      case "integrated":
        integrated++;
        break;
      case "running":
      case "verifying":
        active++;
        break;
      case "queued_for_merge":
        queued++;
        break;
      case "failed":
        failed++;
        break;
      case "blocked":
        blocked++;
        break;
      case "skipped":
        skipped++;
        break;
    }
  }
  return {
    total: tasks.length,
    integrated,
    active,
    queued,
    failed,
    blocked,
    skipped,
  };
}

export function formatPauseReasonMessage(
  pauseReason: PauseReason | undefined,
  snapshot?: TroopStatusSnapshotLike,
): string {
  const reason = pauseReason ?? "user";
  const pendingProposals = snapshot?.pendingProposalsCount ?? 0;
  const pendingBlockers = snapshot?.pendingContractBlockersCount ?? 0;
  const failedTasks = snapshot
    ? snapshot.tasks.filter((t) => t.status === "failed")
    : [];

  switch (pauseReason) {
    case "proposal_review": {
      const propLabel =
        pendingProposals > 0
          ? pluralize(pendingProposals, "pending proposal")
          : "proposals awaiting review";
      const failedSuffix =
        failedTasks.length > 0
          ? ` (${pluralize(failedTasks.length, "failed task")})`
          : "";
      return `paused (proposal_review) — ${propLabel}${failedSuffix}; reviewing proposals or tell Pi how to proceed`;
    }
    case "contract_amendment": {
      const blockerLabel =
        pendingBlockers > 0
          ? pluralize(pendingBlockers, "contract blocker")
          : "contract amendment needed";
      return `paused (contract_amendment) — ${blockerLabel}; updating shared contracts or tell Pi how to proceed`;
    }
    case "budget_exceeded":
      return "paused (budget_exceeded) — tell Pi to raise the budget and continue, or run /troop stop";
    case "spawn_ceiling":
      return "paused (spawn_ceiling) — tell Pi to raise the spawn limit and continue, or run /troop stop";
    case "final_verify_failed":
      return "paused (final_verify_failed) — final checks failed; tell Pi how to fix or run /troop stop";
    case "verifier_escalation":
      return "paused (verifier_escalation) — review flagged an issue; tell Pi how to fix or run /troop stop";
    case "task_failed": {
      const target = failedTasks[0]?.id ?? "task";
      return `paused (task_failed) — ${target} failed; tell Pi to retry/skip or run /troop stop`;
    }
    case "verifier_error":
      return "paused (verifier_error) — review hit a transient error; retrying or tell Pi to resume";
    case "recovered":
      return "paused (recovered) — tell Pi to resume or run /troop stop";
    case "integrity_error":
      return "paused (integrity_error) — the integration branch changed outside pi-troop (ref CAS mismatch); ask Pi to inspect the diff, then run /troop stop";
    case "setup_required":
      return "paused (setup_required) — worktree dependency setup failed; fix repository dependencies or lockfile, then tell Pi to resume or run /troop stop";
    default:
      return `paused (${reason}) — tell Pi to resume or run /troop stop`;
  }
}

function buildNextCommandHints(snapshot: TroopStatusSnapshotLike): string[] {
  const { run } = snapshot;
  const hints: string[] = [];

  if (run.status === "completed") {
    hints.push(
      run.appliedHeadSha
        ? "Ask Pi to inspect the diff or undo"
        : "Ask Pi to inspect the diff or apply",
    );
    return hints;
  }
  if (run.status === "running") {
    hints.push("Chat with Pi to steer or add work", "/troop stop");
    return hints;
  }
  if (run.status === "paused") {
    if (run.pauseReason === "integrity_error") {
      hints.push("Ask Pi to inspect the diff", "/troop stop");
    } else {
      hints.push("Tell Pi how to proceed or resume", "/troop stop");
    }
  }
  return hints;
}

export interface ResolvedTaskRoutingInfo {
  difficulty?: WorkerDifficulty;
  escalatedFrom?: WorkerDifficulty;
  modelUsed?: string;
  thinkingUsed?: string;
}

function difficultyRank(tier: WorkerDifficulty): 0 | 1 | 2 {
  if (tier === "easy") return 0;
  if (tier === "hard") return 2;
  return 1;
}

function normalizeComplexityToDifficulty(
  complexity: TaskComplexity | undefined,
): WorkerDifficulty | undefined {
  if (complexity === "low") return "easy";
  if (complexity === "medium") return "medium";
  if (complexity === "high") return "hard";
  return undefined;
}

/**
 * Resolves effective difficulty tier, escalation origin, and actual model/thinking
 * spec from active worker activity, recorded attempts, and task metadata.
 */
export function resolveTaskRoutingInfo(
  task: Pick<
    TaskNode,
    "difficulty" | "complexity" | "attempts" | "retryResetAttempt"
  >,
  activeActivity?: Pick<
    ActiveWorkerActivity,
    "difficulty" | "tier" | "escalatedFrom" | "model" | "thinking"
  >,
): ResolvedTaskRoutingInfo {
  const lastAttempt =
    task.attempts.length > 0
      ? task.attempts[task.attempts.length - 1]
      : undefined;
  const activeDifficulty = activeActivity?.difficulty ?? activeActivity?.tier;
  const explicitDifficulty =
    activeDifficulty ?? lastAttempt?.difficulty ?? task.difficulty;
  const complexityDifficulty = normalizeComplexityToDifficulty(task.complexity);
  const effectiveDifficulty = explicitDifficulty ?? complexityDifficulty;

  let escalatedFrom = activeActivity?.escalatedFrom;
  if (!escalatedFrom && effectiveDifficulty) {
    const resetAfter = task.retryResetAttempt ?? 0;
    const postResetAttempts = task.attempts.filter(
      (a) => a.attempt > resetAfter && a.difficulty !== undefined,
    );
    const attemptPool =
      postResetAttempts.length > 0
        ? postResetAttempts
        : task.attempts.filter((a) => a.difficulty !== undefined);
    const firstAttemptDiff = attemptPool[0]?.difficulty;
    const baseDiff =
      firstAttemptDiff ?? task.difficulty ?? complexityDifficulty;
    if (
      baseDiff &&
      difficultyRank(effectiveDifficulty) > difficultyRank(baseDiff)
    ) {
      escalatedFrom = baseDiff;
    }
  }

  const modelUsed = activeActivity?.model ?? lastAttempt?.modelUsed;
  const thinkingUsed = activeActivity?.thinking ?? lastAttempt?.thinkingUsed;

  return {
    ...(explicitDifficulty !== undefined
      ? { difficulty: explicitDifficulty }
      : escalatedFrom !== undefined && effectiveDifficulty !== undefined
        ? { difficulty: effectiveDifficulty }
        : {}),
    ...(escalatedFrom !== undefined ? { escalatedFrom } : {}),
    ...(modelUsed ? { modelUsed } : {}),
    ...(thinkingUsed ? { thinkingUsed } : {}),
  };
}

export function formatDependenciesWithStatus(
  dependsOn: readonly string[],
  allTasks?: readonly TaskNode[],
): string {
  if (dependsOn.length === 0) return "(none)";
  if (!allTasks || allTasks.length === 0) {
    return dependsOn.join(", ");
  }
  const byId = new Map(allTasks.map((t) => [t.id, t]));
  return dependsOn
    .map((depId) => {
      const dep = byId.get(depId);
      return dep ? `${depId} (${dep.status})` : depId;
    })
    .join(", ");
}

export function extractTaskFailureReason(
  task: TaskNode,
  allTasks?: readonly TaskNode[],
): string | undefined {
  if (task.status === "failed") {
    for (let i = task.attempts.length - 1; i >= 0; i--) {
      const att = task.attempts[i];
      if (att.verdict?.escalation?.summary?.trim()) {
        return truncateSingleLine(att.verdict.escalation.summary, 100);
      }
      if (att.verdict && att.verdict.blockers.length > 0) {
        const first = att.verdict.blockers[0];
        if (first?.description?.trim()) {
          return truncateSingleLine(first.description, 100);
        }
      }
      if (att.summary && att.summary.trim().length > 0) {
        return truncateSingleLine(att.summary, 100);
      }
    }
    return undefined;
  }

  if (task.status === "blocked") {
    if (allTasks && task.dependsOn.length > 0) {
      const byId = new Map(allTasks.map((t) => [t.id, t]));
      const problematic = task.dependsOn
        .map((id) => byId.get(id))
        .filter(
          (dep): dep is TaskNode =>
            dep !== undefined &&
            (dep.status === "failed" ||
              dep.status === "skipped" ||
              dep.status === "blocked"),
        );
      if (problematic.length > 0) {
        return `blocked by ${problematic.map((d) => `${d.id} (${d.status})`).join(", ")}`;
      }
    }
    for (let i = task.attempts.length - 1; i >= 0; i--) {
      const att = task.attempts[i];
      if (att.outcome === "contract_blocked") {
        const cleanSummary = att.summary?.trim()
          ? truncateSingleLine(att.summary, 90)
          : "";
        if (!cleanSummary) return "contract blocker";
        return /^contract blocker\b/i.test(cleanSummary)
          ? cleanSummary
          : `contract blocker: ${cleanSummary}`;
      }
      if (att.verdict?.escalation?.summary?.trim()) {
        return truncateSingleLine(att.verdict.escalation.summary, 100);
      }
      if (att.summary && att.summary.trim().length > 0) {
        return truncateSingleLine(att.summary, 100);
      }
    }
    if (task.dependsOn.length > 0) {
      return `waiting on ${task.dependsOn.join(", ")}`;
    }
  }

  return undefined;
}

export function formatStatusReport(
  snapshot: TroopStatusSnapshotLike,
  nowMs = Date.now(),
): string {
  const { run, tasks, blackboardCount, activeWorkers, mergeQueueDepth } =
    snapshot;
  const pendingProposals = snapshot.pendingProposalsCount ?? 0;
  const pendingBlockers = snapshot.pendingContractBlockersCount ?? 0;
  const activeAdvisors = Object.values(snapshot.activeAdvisorActivities ?? {});
  const recentAdvisors = snapshot.recentAdvisorRecords ?? [];
  const advisorCalls = Math.max(
    snapshot.advisorCalls ?? 0,
    run.advisorCallsUsed ?? 0,
    recentAdvisors.length,
  );
  const counts = countTasksByStatus(tasks);
  const statusLabel =
    run.status === "paused" && run.pauseReason
      ? `paused (${run.pauseReason})`
      : run.status;

  const activityParts: string[] = [
    `${activeWorkers} active worker(s)`,
    `${mergeQueueDepth} queued for merge`,
    pluralize(blackboardCount, "blackboard entry", "blackboard entries"),
  ];
  if (activeAdvisors.length > 0) {
    activityParts.push(pluralize(activeAdvisors.length, "active advisor"));
  }
  if (advisorCalls > 0) {
    activityParts.push(pluralize(advisorCalls, "advisor call"));
  }
  if (pendingProposals > 0) {
    activityParts.push(pluralize(pendingProposals, "pending proposal"));
  }
  if (pendingBlockers > 0) {
    activityParts.push(pluralize(pendingBlockers, "contract blocker"));
  }

  const lines: string[] = [
    `pi-troop run ${run.id}`,
    `Goal: ${run.goal}`,
    `Status: ${statusLabel} | Contract: v${run.contractVersion}`,
    `Integration: ${run.integrationBranch} @ ${shortSha(run.expectedIntegrationSha)} (base ${shortSha(run.baseCommit)})`,
    `Budget: ${formatBudgetCost(run.budget)}${run.config.maxBudgetUsd !== undefined ? ` / ${formatUsd(run.config.maxBudgetUsd)}` : ""} | Tokens: ${run.budget.inputTokens} in / ${run.budget.outputTokens} out | Spawns: ${run.budget.spawnsUsed}${run.config.maxTotalSpawns !== undefined ? `/${run.config.maxTotalSpawns}` : ""}`,
    `Activity: ${activityParts.join(", ")}`,
  ];

  if (run.status === "paused") {
    lines.push(`Pause: ${formatPauseReasonMessage(run.pauseReason, snapshot)}`);
    if (snapshot.lastDiagnostic && snapshot.lastDiagnostic.trim().length > 0) {
      lines.push(
        `Diagnostic: ${truncateSingleLine(snapshot.lastDiagnostic, 400)}`,
      );
    }
  }

  const attentionItems: string[] = [];
  if (pendingProposals > 0) {
    attentionItems.push(pluralize(pendingProposals, "pending proposal"));
  }
  if (pendingBlockers > 0) {
    attentionItems.push(pluralize(pendingBlockers, "contract blocker"));
  }
  if (counts.failed > 0 && pendingProposals > 0) {
    attentionItems.push(pluralize(counts.failed, "failed task"));
  }
  if (attentionItems.length > 0) {
    lines.push(`Attention: ${attentionItems.join(" | ")}`);
  }

  if (advisorCalls > 0 || activeAdvisors.length > 0) {
    const cap = run.config.maxAdvisorCallsPerRun;
    const headerSummary =
      advisorCalls > 0
        ? cap !== undefined
          ? `${advisorCalls}/${cap} call${cap === 1 ? "" : "s"}`
          : pluralize(advisorCalls, "call")
        : `${activeAdvisors.length} active`;
    lines.push(`Advisor: ${headerSummary}`);
    const seenRequestIds = new Set<string>();
    for (const act of activeAdvisors) {
      seenRequestIds.add(act.requestId);
      const modeLabel = formatAdvisorModeLabel(act.mode);
      const modelSpec = formatModelThinkingLabel(act.model, act.thinking);
      const modelPart = modelSpec ? ` [${modelSpec}]` : "";
      const taskPart = act.taskId ? ` (${act.taskId})` : "";
      const elapsed = formatActivityElapsed(act.startedAt, nowMs);
      const elapsedPart = elapsed ? ` ${elapsed}` : "";
      const stalledPart = act.stalled ? " [stalled?]" : "";
      const actionText = act.currentAction
        ? `: ${truncateSingleLine(act.currentAction, 80)}`
        : act.recentOutput
          ? `: ${truncateSingleLine(act.recentOutput, 80)}`
          : "";
      lines.push(
        `  - [running] ${modeLabel}${taskPart}${modelPart}${elapsedPart}${stalledPart}${actionText}`,
      );
    }
    const recentToShow = recentAdvisors
      .filter((rec) => !seenRequestIds.has(rec.requestId))
      .slice(-3)
      .reverse();
    for (const rec of recentToShow) {
      const modeLabel = formatAdvisorModeLabel(rec.mode);
      const modelSpec = formatModelThinkingLabel(rec.model, rec.thinking);
      const modelPart = modelSpec ? ` [${modelSpec}]` : "";
      const taskPart = rec.taskId ? ` (${rec.taskId})` : "";
      const durPart =
        rec.durationMs !== undefined
          ? ` (${formatDurationMs(rec.durationMs)})`
          : "";
      const detail =
        rec.status === "failed"
          ? rec.error
            ? `: ${truncateSingleLine(rec.error, 100)}`
            : ""
          : (rec.advice?.summary ?? rec.summary)
            ? `: ${truncateSingleLine((rec.advice?.summary ?? rec.summary)!, 100)}`
            : "";
      lines.push(
        `  - [${rec.status}] ${modeLabel}${taskPart}${modelPart}${durPart}${detail}`,
      );
    }
  }

  const formatTaskLine = (task: TaskNode, indent: string): string => {
    const attemptsStr = `${task.attempts.length} att`;
    const lastOutcome =
      task.attempts.length > 0
        ? ` (${task.attempts[task.attempts.length - 1].outcome})`
        : "";
    const pathsStr = formatCompactOwnedPaths(task.ownedPaths, 2);
    const act =
      task.status === "running"
        ? snapshot.activeWorkerActivities?.[task.id]
        : undefined;
    const routing = resolveTaskRoutingInfo(task, act);
    const modelSpec = formatModelThinkingLabel(
      routing.modelUsed,
      routing.thinkingUsed,
    );
    const tierPart = routing.difficulty
      ? routing.escalatedFrom
        ? `${routing.difficulty} (escalated from ${routing.escalatedFrom})`
        : routing.difficulty
      : undefined;
    const modelOrThinkingPart =
      modelSpec ??
      (routing.thinkingUsed ? `thinking=${routing.thinkingUsed}` : undefined);
    let routingSuffix = "";
    if (tierPart && modelOrThinkingPart) {
      routingSuffix = ` | ${tierPart} [${modelOrThinkingPart}]`;
    } else if (tierPart) {
      routingSuffix = ` | tier: ${tierPart}`;
    } else if (modelOrThinkingPart) {
      routingSuffix = ` | model: ${modelOrThinkingPart}`;
    } else if (task.complexity) {
      routingSuffix = ` | complexity: ${task.complexity}`;
    }

    const depsSuffix =
      task.dependsOn.length > 0
        ? ` | deps: ${formatDependenciesWithStatus(task.dependsOn, tasks)}`
        : "";

    let liveSuffix = "";
    if (act) {
      const elapsed = formatActivityElapsed(act.startedAt, nowMs);
      const actionSummary = act.currentAction
        ? truncateSingleLine(act.currentAction, 64)
        : act.recentOutput
          ? truncateSingleLine(act.recentOutput, 64)
          : undefined;
      const stalledTag = act.stalled ? " [stalled?]" : "";
      const elapsedTag = elapsed ? ` ${elapsed}` : "";
      const actionPart = actionSummary ? `: ${actionSummary}` : "";
      liveSuffix = ` | active${elapsedTag}${stalledTag}${actionPart}`;
    }
    let reasonSuffix = "";
    if (task.status === "failed" || task.status === "blocked") {
      const failureReason = extractTaskFailureReason(task, tasks);
      if (failureReason) {
        reasonSuffix = ` | reason: ${failureReason}`;
      }
    }
    return `${indent}- ${task.id} [${task.status}] ${task.title} | ${attemptsStr}${lastOutcome}${routingSuffix}${depsSuffix} | ${pathsStr}${liveSuffix}${reasonSuffix}`;
  };

  if (tasks.length > 0) {
    const hasPhases = tasks.some(
      (t) => typeof t.phase === "string" && t.phase.trim().length > 0,
    );
    lines.push("", "Tasks:");
    if (hasPhases) {
      const phaseOrder: string[] = [];
      const phaseBuckets = new Map<string, TaskNode[]>();
      for (const task of tasks) {
        const phaseKey =
          typeof task.phase === "string" && task.phase.trim().length > 0
            ? task.phase.trim()
            : "(unphased)";
        let bucket = phaseBuckets.get(phaseKey);
        if (!bucket) {
          bucket = [];
          phaseBuckets.set(phaseKey, bucket);
          phaseOrder.push(phaseKey);
        }
        bucket.push(task);
      }
      for (const phaseName of phaseOrder) {
        const bucket = phaseBuckets.get(phaseName)!;
        const doneInPhase = bucket.filter(
          (t) => t.status === "integrated",
        ).length;
        lines.push(
          `  Phase: ${phaseName} (${doneInPhase}/${bucket.length})`,
        );
        for (const task of bucket) {
          lines.push(formatTaskLine(task, "    "));
        }
      }
    } else {
      for (const task of tasks) {
        lines.push(formatTaskLine(task, "  "));
      }
    }
  } else {
    lines.push("", "Tasks: (none yet)");
  }

  const hints = buildNextCommandHints(snapshot);
  if (hints.length > 0) {
    lines.push("", `Next: ${hints.join("  |  ")}`);
  }

  return lines.join("\n");
}

function formatCompactOwnedPaths(
  paths: readonly string[],
  maxShown = 2,
): string {
  if (paths.length === 0) return "(none)";
  if (paths.length <= maxShown) return paths.join(", ");
  return `${paths.slice(0, maxShown).join(", ")} (+${paths.length - maxShown} more)`;
}

export function formatEffectiveConfig(effective: EffectiveConfigResult): string {
  const models = effective.globalConfig.models;
  const defaultModel = models?.default;
  const workerDefault = getWorkerDefaultModelSpec(models?.worker);
  const formatRole = (slot: "scout" | "worker" | "verifier"): string => {
    const explicit = slot === "worker" ? workerDefault : models?.[slot];
    if (explicit) return `${explicit} [global]`;
    if (defaultModel) return `${defaultModel} [from model]`;
    return "(inherit session) [default]";
  };
  const formatWorkerTier = (tier: "easy" | "medium" | "hard"): string => {
    const explicit = getWorkerTierModelSpec(models?.worker, tier);
    if (explicit) return `${explicit} [global]`;
    if (workerDefault) return `${workerDefault} [from worker.model]`;
    if (defaultModel) return `${defaultModel} [from model]`;
    return "(inherit session) [default]";
  };

  const advisorDisplay = models?.advisor
    ? `${models.advisor} [global]`
    : "off [default]";

  const lines: string[] = [
    "pi-troop configuration",
    `Config file: ${effective.globalConfigPath} (${effective.globalConfigExists ? "exists" : "not created"})`,
    "",
    "Models:",
    `  model (default): ${defaultModel ?? "(inherit session)"} [${effective.sources.model}]`,
    `  scout.model:     ${formatRole("scout")}`,
    `  worker.model:    ${formatRole("worker")}`,
    ...(hasTieredWorkerModels(models?.worker)
      ? [
          `    worker.easy:   ${formatWorkerTier("easy")}`,
          `    worker.medium: ${formatWorkerTier("medium")}`,
          `    worker.hard:   ${formatWorkerTier("hard")}`,
        ]
      : []),
    `  verifier.model:  ${formatRole("verifier")}`,
    `  advisor.model:   ${advisorDisplay}`,
  ];

  if (effective.warnings.length > 0) {
    lines.push("", "[WARNING] Config notes (non-fatal):");
    for (const w of effective.warnings) {
      lines.push(`  - ${w}`);
    }
  }

  lines.push("", "Command: /troop models");

  return lines.join("\n");
}

function formatAttemptDuration(startedAt: string, endedAt: string): string {
  const startMs = Date.parse(startedAt);
  const endMs = Date.parse(endedAt);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) {
    return "n/a";
  }
  return formatDurationMs(Math.max(0, endMs - startMs));
}

export interface FormatTaskInspectionOptions {
  allTasks?: readonly TaskNode[];
}

export function formatTaskInspection(
  inspection: TaskInspection,
  nowMs = Date.now(),
  opts?: FormatTaskInspectionOptions,
): string {
  const { runId, task, blackboard, proposals, activeActivity } = inspection;
  const routing = resolveTaskRoutingInfo(task, activeActivity);
  const failureReason =
    task.status === "failed" || task.status === "blocked"
      ? extractTaskFailureReason(task, opts?.allTasks)
      : undefined;

  const lines: string[] = [
    `Task ${task.id} [${task.status}] — ${task.title}`,
    `Run: ${runId}`,
    ...(task.phase?.trim() ? [`Phase: ${task.phase.trim()}`] : []),
    `Description: ${task.description}`,
    `Dependencies: ${formatDependenciesWithStatus(task.dependsOn, opts?.allTasks)}`,
    ...(failureReason ? [`Reason: ${failureReason}`] : []),
  ];

  const routingParts: string[] = [];
  if (routing.difficulty) {
    routingParts.push(
      routing.escalatedFrom
        ? `difficulty=${routing.difficulty} (escalated from ${routing.escalatedFrom})`
        : `difficulty=${routing.difficulty}`,
    );
  }
  if (routing.modelUsed) {
    routingParts.push(`model=${routing.modelUsed}`);
  }
  if (routing.thinkingUsed) {
    routingParts.push(`thinking=${routing.thinkingUsed}`);
  }
  if (routingParts.length > 0) {
    lines.push(`Routing: ${routingParts.join(", ")}`);
  }

  const metaFlags: string[] = [];
  if (routing.difficulty) metaFlags.push(`difficulty=${routing.difficulty}`);
  if (routing.escalatedFrom) {
    metaFlags.push(`escalatedFrom=${routing.escalatedFrom}`);
  }
  if (task.complexity) metaFlags.push(`complexity=${task.complexity}`);
  if (task.risk) metaFlags.push(`risk=${task.risk}`);
  if (task.leaseHeld) metaFlags.push("leaseHeld");
  if (task.skipPerMergeVerify) metaFlags.push("skipPerMergeVerify");
  if (task.skipVerifier) metaFlags.push("skipVerifier");
  if (task.activeContractVersion !== undefined) {
    metaFlags.push(`activeContract=v${task.activeContractVersion}`);
  }
  if (task.integratedContractVersion !== undefined) {
    metaFlags.push(`integratedContract=v${task.integratedContractVersion}`);
  }
  if (metaFlags.length > 0) {
    lines.push(`Flags: ${metaFlags.join(", ")}`);
  }

  lines.push("", `Owned paths (${task.ownedPaths.length}):`);
  if (task.ownedPaths.length === 0) {
    lines.push("  (none)");
  } else {
    for (const p of task.ownedPaths) {
      lines.push(`  - ${p}`);
    }
  }

  lines.push("", `Acceptance criteria (${task.acceptanceCriteria.length}):`);
  if (task.acceptanceCriteria.length === 0) {
    lines.push("  (none)");
  } else {
    for (const c of task.acceptanceCriteria) {
      lines.push(`  - ${c}`);
    }
  }

  if (task.verifyCommands && task.verifyCommands.length > 0) {
    lines.push("", `Verify commands (${task.verifyCommands.length}):`);
    for (const cmd of task.verifyCommands) {
      lines.push(`  - ${cmd}`);
    }
  }

  if (task.steeringNotes && task.steeringNotes.length > 0) {
    lines.push("", `Steering notes (${task.steeringNotes.length}):`);
    for (const note of task.steeringNotes) {
      lines.push(`  - ${note}`);
    }
  }

  if (activeActivity) {
    const elapsed = formatActivityElapsed(activeActivity.startedAt, nowMs);
    const idleMs = Date.parse(activeActivity.lastActivityAt);
    const idleStr = Number.isFinite(idleMs)
      ? formatDurationMs(Math.max(0, nowMs - idleMs))
      : undefined;
    lines.push(
      "",
      `Live worker activity (attempt #${activeActivity.attempt}${activeActivity.stalled ? " [stalled?]" : ""}):`,
    );
    lines.push(
      `  Elapsed: ${elapsed ?? "n/a"}${idleStr ? ` | Quiet: ${idleStr}` : ""}`,
    );
    const activeTier = activeActivity.difficulty ?? activeActivity.tier;
    if (activeTier || activeActivity.escalatedFrom) {
      const tierLine =
        activeTier && activeActivity.escalatedFrom
          ? `${activeTier} (escalated from ${activeActivity.escalatedFrom})`
          : (activeTier ?? `escalated from ${activeActivity.escalatedFrom}`);
      lines.push(`  Tier: ${tierLine}`);
    }
    const activeModelSpec = formatModelThinkingLabel(
      activeActivity.model,
      activeActivity.thinking,
    );
    if (activeModelSpec) {
      lines.push(`  Model: ${activeModelSpec}`);
    } else if (activeActivity.thinking) {
      lines.push(`  Thinking: ${activeActivity.thinking}`);
    }
    if (activeActivity.toolName) {
      lines.push(`  Tool: ${activeActivity.toolName}`);
    }
    if (activeActivity.currentAction) {
      lines.push(`  Action: ${activeActivity.currentAction}`);
    }
    if (activeActivity.recentOutput) {
      lines.push(`  Recent output: ${activeActivity.recentOutput}`);
    }
  }

  lines.push("", `Attempts (${task.attempts.length}):`);
  if (task.attempts.length === 0) {
    lines.push("  (none)");
  } else {
    let prevAttemptDifficulty: WorkerDifficulty | undefined =
      task.difficulty ?? normalizeComplexityToDifficulty(task.complexity);
    for (const att of task.attempts) {
      const dur = formatAttemptDuration(att.startedAt, att.endedAt);
      const attMetaParts: string[] = [];
      if (att.difficulty) {
        const escalatedTag =
          prevAttemptDifficulty &&
          difficultyRank(att.difficulty) > difficultyRank(prevAttemptDifficulty)
            ? ` (escalated from ${prevAttemptDifficulty})`
            : "";
        attMetaParts.push(`difficulty=${att.difficulty}${escalatedTag}`);
        prevAttemptDifficulty = att.difficulty;
      }
      const attModelSpec = formatModelThinkingLabel(
        att.modelUsed,
        att.thinkingUsed,
      );
      if (attModelSpec) {
        attMetaParts.push(`model=${attModelSpec}`);
      } else if (att.thinkingUsed) {
        attMetaParts.push(`thinking=${att.thinkingUsed}`);
      }
      const attMetaSuffix =
        attMetaParts.length > 0 ? ` | ${attMetaParts.join(" | ")}` : "";
      lines.push(
        `  #${att.attempt} [${att.outcome}] (${dur}, contract v${att.contractVersion})${attMetaSuffix}`,
      );
      if (att.summary.trim().length > 0) {
        for (const summaryLine of att.summary.split("\n")) {
          lines.push(`    ${summaryLine}`);
        }
      }
      if (att.verdict) {
        if (att.verdict.blockers.length > 0) {
          for (const b of att.verdict.blockers) {
            const loc = b.line !== undefined ? `${b.path}:${b.line}` : b.path;
            lines.push(
              `    Blocker [${b.category}] ${loc}: ${b.description} (fix: ${b.requiredFix})`,
            );
          }
        }
        if (att.verdict.escalation) {
          lines.push(
            `    Escalation [${att.verdict.escalation.kind}]: ${att.verdict.escalation.summary}`,
          );
        }
      }
    }
  }

  lines.push("", `Blackboard entries (${blackboard.length}):`);
  if (blackboard.length === 0) {
    lines.push("  (none)");
  } else {
    for (const entry of blackboard) {
      const attPart =
        entry.attempt !== undefined ? ` attempt #${entry.attempt}` : "";
      lines.push(
        `  - [${entry.kind}/${entry.status}]${attPart} (${entry.createdAt})`,
      );
      for (const bodyLine of entry.summary.split("\n")) {
        lines.push(`    ${bodyLine}`);
      }
      if (entry.paths && entry.paths.length > 0) {
        lines.push(`    Paths: ${entry.paths.join(", ")}`);
      }
    }
  }

  lines.push("", `Proposals (${proposals.length}):`);
  if (proposals.length === 0) {
    lines.push("  (none)");
  } else {
    for (const p of proposals) {
      const admitted = p.admittedTaskId ? ` -> ${p.admittedTaskId}` : "";
      lines.push(
        `  - ${p.id} [${p.status}] ${p.title} (attempt #${p.proposedByAttempt}${admitted})`,
      );
      lines.push(`    Paths: ${p.ownedPaths.join(", ")}`);
      lines.push(`    Rationale: ${p.rationale}`);
      if (p.rejectionReason) {
        lines.push(`    Reason: ${p.rejectionReason}`);
      }
    }
  }

  return lines.join("\n");
}

export function summarizeAuditEvent(ev: TroopEvent): {
  taskId?: string;
  summary: string;
} {
  switch (ev.type) {
    case "run_created":
      return {
        summary: `goal="${truncateSingleLine(ev.goal, 80)}" base=${shortSha(ev.baseCommit)}`,
      };
    case "run_status_changed":
      return {
        summary: `${ev.from} -> ${ev.to}${ev.pauseReason ? ` (${ev.pauseReason})` : ""}${ev.reason ? `: ${truncateSingleLine(ev.reason, 100)}` : ""}`,
      };
    case "contract_frozen":
      return {
        summary: `v${ev.contractVersion} (${shortSha(ev.contractSha256)}), ${ev.taskCount} tasks`,
      };
    case "task_status_changed":
      return {
        taskId: ev.taskId,
        summary: `${ev.from} -> ${ev.to}${ev.reason ? ` (${truncateSingleLine(ev.reason, 100)})` : ""}`,
      };
    case "task_added":
      return {
        taskId: ev.taskId,
        summary: `"${truncateSingleLine(ev.title, 80)}"${ev.beforeTaskId ? ` (before ${ev.beforeTaskId})` : ""}`,
      };
    case "lease_acquired":
      return {
        taskId: ev.taskId,
        summary: formatCompactOwnedPaths(ev.ownedPaths, 3),
      };
    case "lease_released":
      return {
        taskId: ev.taskId,
        summary: ev.reason,
      };
    case "worker_spawned":
      return {
        taskId: ev.taskId,
        summary: `attempt #${ev.attempt} (${ev.agent}, run=${ev.runnerRunId})`,
      };
    case "attempt_recorded":
      return {
        taskId: ev.taskId,
        summary: `attempt #${ev.attempt} ${ev.outcome}: ${truncateSingleLine(ev.summary, 120)}`,
      };
    case "verify_command_finished":
      return {
        taskId: ev.taskId,
        summary: `${ev.phase} exit=${ev.exitCode} (${formatDurationMs(ev.durationMs)}) \`${truncateSingleLine(ev.command, 80)}\``,
      };
    case "verifier_verdict":
      return {
        taskId: ev.taskId,
        summary: `attempt #${ev.attempt} ${ev.verdict.pass ? "PASS" : `REJECT (${ev.verdict.blockers.length} blocker(s))`}${ev.lenses && ev.lenses.length > 0 ? ` [${ev.lenses.join(",")}]` : ""}${ev.verdict.escalation ? ` escalation=${ev.verdict.escalation.kind}` : ""}`,
      };
    case "verifier_skipped":
      return {
        taskId: ev.taskId,
        summary: `attempt #${ev.attempt} skipped (policy=${ev.policy}${ev.reasons.length > 0 ? `: ${truncateSingleLine(ev.reasons.join("; "), 120)}` : ""})`,
      };
    case "final_verifier_verdict":
      return {
        summary: `${ev.verdict.pass ? "PASS" : `REJECT (${ev.verdict.blockers.length} blocker(s))`}${ev.lenses.length > 0 ? ` [${ev.lenses.join(",")}]` : ""}${ev.verdict.escalation ? ` escalation=${ev.verdict.escalation.kind}` : ""}`,
      };
    case "integration_advanced":
      return {
        taskId: ev.taskId,
        summary: `${shortSha(ev.previousSha)} -> ${shortSha(ev.newSha)}`,
      };
    case "blackboard_posted":
      return {
        taskId: ev.taskId,
        summary: `${ev.kind} (${ev.status}, id=${ev.entryId})`,
      };
    case "blackboard_status_changed":
      return {
        taskId: ev.taskId,
        summary: `attempt #${ev.attempt} ${ev.from} -> ${ev.to} (${ev.count})`,
      };
    case "budget_updated":
      return {
        summary: `${ev.role} +${formatUsd(ev.usage.costUsd)} (total ${formatBudgetCost(ev.totalBudget)}, spawns ${ev.totalBudget.spawnsUsed})`,
      };
    case "recovery_action":
      return {
        taskId: ev.taskId,
        summary: `${ev.action}${ev.details ? `: ${truncateSingleLine(ev.details, 100)}` : ""}`,
      };
    case "stall_detected":
      return {
        taskId: ev.taskId,
        summary: `${ev.role} quiet ${Math.max(1, Math.round(ev.idleMs / 1000))}s`,
      };
    case "proposal_created":
      return {
        taskId: ev.proposedByTaskId,
        summary: `${ev.proposalId} "${truncateSingleLine(ev.title, 80)}"`,
      };
    case "proposal_resolved":
      return {
        summary: `${ev.proposalId} ${ev.status}${ev.admittedTaskId ? ` -> ${ev.admittedTaskId}` : ""}${ev.rejectionReason ? `: ${truncateSingleLine(ev.rejectionReason, 80)}` : ""}`,
      };
    case "contract_amended":
      return {
        summary: `v${ev.fromVersion} -> v${ev.toVersion}: ${truncateSingleLine(ev.summary, 100)}`,
      };
    case "worker_steered":
      return {
        taskId: ev.taskId,
        summary: truncateSingleLine(ev.message, 100),
      };
    case "dag_mutated": {
      const parts: string[] = [];
      if (ev.addedTaskIds.length > 0) {
        parts.push(`+${ev.addedTaskIds.length} task(s): ${ev.addedTaskIds.join(", ")}`);
      }
      if (ev.updatedTaskIds.length > 0) {
        parts.push(`~${ev.updatedTaskIds.length} updated`);
      }
      if (ev.retriedTaskIds.length > 0) {
        parts.push(`retried ${ev.retriedTaskIds.join(", ")}`);
      }
      if (ev.skippedTaskIds.length > 0) {
        parts.push(`skipped ${ev.skippedTaskIds.join(", ")}`);
      }
      if (ev.steeredTaskIds.length > 0) {
        parts.push(`steered ${ev.steeredTaskIds.join(", ")}`);
      }
      if (ev.contractVersion !== undefined) {
        parts.push(
          `contract v${ev.contractVersion}${ev.contractSummary ? ` (${truncateSingleLine(ev.contractSummary, 60)})` : ""}`,
        );
      }
      if (ev.resumed) parts.push("resumed");
      return {
        summary: parts.length > 0 ? parts.join(" | ") : "mutated",
      };
    }
    case "run_applied": {
      const strategy = ev.strategyUsed ?? ev.mode ?? "auto";
      const branch =
        strategy === "branch"
          ? (ev.branchName ?? ev.targetBranch)
          : (ev.targetBranch ?? ev.branchName);
      const pre = ev.preApplyHeadSha ? shortSha(ev.preApplyHeadSha) : undefined;
      const post = ev.appliedHeadSha ? shortSha(ev.appliedHeadSha) : undefined;
      const range =
        pre && post ? ` (${pre}..${post})` : post ? ` @ ${post}` : "";
      const reason = ev.fallbackReason
        ? ` — ${truncateSingleLine(ev.fallbackReason, 100)}`
        : "";
      return {
        summary: `${strategy}${branch ? ` -> ${branch}` : ""}${range}${reason}`,
      };
    }
    case "run_undone": {
      const from = ev.revertedFromSha ? shortSha(ev.revertedFromSha) : "unknown";
      const to = ev.restoredHeadSha ? shortSha(ev.restoredHeadSha) : "unknown";
      const branch = ev.branchName ? ` on ${ev.branchName}` : "";
      return { summary: `${from} -> ${to}${branch}` };
    }
    case "advisor_started": {
      const modeLabel = formatAdvisorModeLabel(ev.mode);
      const modelSpec = formatModelThinkingLabel(ev.model, ev.thinking);
      const modelPart = modelSpec ? ` [${modelSpec}]` : "";
      const attPart =
        ev.attempt !== undefined ? ` attempt #${ev.attempt}` : "";
      return {
        ...(ev.taskId ? { taskId: ev.taskId } : {}),
        summary: `${modeLabel}${modelPart}${attPart} (req=${ev.requestId})`,
      };
    }
    case "advisor_completed": {
      const modeLabel = formatAdvisorModeLabel(ev.mode);
      const modelSpec = formatModelThinkingLabel(ev.model, ev.thinking);
      const modelPart = modelSpec ? ` [${modelSpec}]` : "";
      const meta: string[] = [];
      if (ev.confidence) meta.push(ev.confidence);
      if (ev.recommendationsCount !== undefined) {
        meta.push(pluralize(ev.recommendationsCount, "rec"));
      }
      if (ev.durationMs !== undefined) {
        meta.push(formatDurationMs(ev.durationMs));
      }
      if (ev.usage && ev.usage.costUsd > 0) {
        meta.push(formatUsd(ev.usage.costUsd));
      }
      const metaPart = meta.length > 0 ? ` (${meta.join(", ")})` : "";
      const summaryPart = ev.summary?.trim()
        ? `: ${truncateSingleLine(ev.summary, 120)}`
        : "";
      return {
        ...(ev.taskId ? { taskId: ev.taskId } : {}),
        summary: `${modeLabel}${modelPart}${metaPart}${summaryPart}`,
      };
    }
    case "advisor_failed": {
      const modeLabel = formatAdvisorModeLabel(ev.mode);
      const modelSpec = formatModelThinkingLabel(ev.model, ev.thinking);
      const modelPart = modelSpec ? ` [${modelSpec}]` : "";
      const durPart =
        ev.durationMs !== undefined
          ? ` (${formatDurationMs(ev.durationMs)})`
          : "";
      return {
        ...(ev.taskId ? { taskId: ev.taskId } : {}),
        summary: `${modeLabel}${modelPart}${durPart} failed: ${truncateSingleLine(ev.error, 140)}`,
      };
    }
    case "error":
      return {
        taskId: ev.taskId,
        summary: `[${ev.scope}] ${truncateSingleLine(ev.message, 320)}`,
      };
    default: {
      const unknownEv = ev as unknown as Record<string, unknown>;
      const taskId =
        typeof unknownEv.taskId === "string" && unknownEv.taskId.length > 0
          ? unknownEv.taskId
          : undefined;
      const detail =
        typeof unknownEv.message === "string"
          ? unknownEv.message
          : typeof unknownEv.summary === "string"
            ? unknownEv.summary
            : typeof unknownEv.reason === "string"
              ? unknownEv.reason
              : undefined;
      return {
        ...(taskId ? { taskId } : {}),
        summary: detail ? truncateSingleLine(detail, 200) : "(unrecognized event)",
      };
    }
  }
}

export function formatAuditLogs(
  events: readonly TroopEvent[],
  opts?: { runId?: string; limit?: number },
): string {
  if (events.length === 0) {
    return `No audit events recorded${opts?.runId ? ` for run ${opts.runId}` : ""}.`;
  }
  const runSuffix = opts?.runId ? ` (${opts.runId})` : "";
  const lines: string[] = [
    `Recent audit logs${runSuffix} (${pluralize(events.length, "event")}):`,
  ];
  for (const ev of events) {
    const timeStr = formatShortTime(ev.timestamp);
    const { taskId, summary } = summarizeAuditEvent(ev);
    const taskPart = taskId ? ` [${taskId}]` : "";
    lines.push(`  ${timeStr} ${ev.type}${taskPart} — ${summary}`);
  }
  return lines.join("\n");
}

export function formatBlackboardEntries(
  entries: readonly BlackboardEntry[],
  opts?: { runId?: string; taskId?: string },
): string {
  const scope = [
    opts?.runId ? `run ${opts.runId}` : undefined,
    opts?.taskId ? `task ${opts.taskId}` : undefined,
  ]
    .filter(Boolean)
    .join(", ");
  if (entries.length === 0) {
    return `No blackboard entries found${scope ? ` (${scope})` : ""}.`;
  }
  const lines: string[] = [
    `Blackboard entries${scope ? ` (${scope})` : ""} (${pluralize(entries.length, "entry", "entries")}):`,
  ];
  for (const e of entries) {
    const timeStr = formatShortTime(e.createdAt);
    const pathsPart =
      e.paths && e.paths.length > 0 ? ` | paths: ${e.paths.join(", ")}` : "";
    lines.push(
      `  - [${e.kind}/${e.status}] ${e.taskId} (${timeStr}): ${e.summary}${pathsPart}`,
    );
  }
  return lines.join("\n");
}
