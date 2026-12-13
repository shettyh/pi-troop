import { PROFILE_PRESETS, formatToolBudget } from "../config.ts";
import { formatDurationMs, formatUsd, shortSha } from "../format-utils.ts";
import type {
  ActiveWorkerActivity,
  ApplyAmendmentResult,
  BlackboardEntry,
  ContractAmendmentDraft,
  PauseReason,
  ProposalSpliceDiagnostics,
  ScoutDraft,
  ScoutTaskDraft,
  SwarmRun,
  TaskInspection,
  TaskNode,
  ToolBudget,
  TroopEvent,
  TroopTriageContext,
} from "../types.ts";
import {
  CONFIG_FIELD_SPECS,
  getEffectiveConfigValue,
  type ConfigSource,
  type ConfigurableKey,
  type EffectiveConfigResult,
  type UntrustedProjectShellCommands,
} from "../user-config.ts";

export interface TroopStatusSnapshotLike {
  run: SwarmRun;
  tasks: TaskNode[];
  blackboardCount: number;
  recentBlackboard?: BlackboardEntry[];
  contractsMarkdown: string;
  activeWorkers: number;
  mergeQueueDepth: number;
  pendingProposalsCount?: number;
  pendingContractBlockersCount?: number;
  draftTaskCount?: number;
  activeWorkerActivities?: Record<string, ActiveWorkerActivity>;
  lastDiagnostic?: string;
  activeVerifyingTaskId?: string;
  triageContext?: TroopTriageContext;
}

const MAX_WIDGET_LIVE_LINES = 4;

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

function pluralize(count: number, singular: string, plural = `${singular}s`): string {
  return `${count} ${count === 1 ? singular : plural}`;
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

function countTasksByStatus(tasks: readonly TaskNode[]): {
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
      return `paused (proposal_review) — ${propLabel}${failedSuffix}; ask Pi to approve/reject via troop_update`;
    }
    case "contract_amendment": {
      const blockerLabel =
        pendingBlockers > 0
          ? pluralize(pendingBlockers, "contract blocker")
          : "contract amendment needed";
      return `paused (contract_amendment) — ${blockerLabel}; inspect via troop_inspect(action="blackboard") and amend via troop_update`;
    }
    case "budget_exceeded":
      return 'paused (budget_exceeded) — ask Pi to raise budget and resume via troop_control(action="resume", maxBudgetUsd=...) or /troop stop';
    case "spawn_ceiling":
      return 'paused (spawn_ceiling) — spawns are unlimited by default; ask Pi to raise or uncap maxTotalSpawns via troop_control(action="resume", maxTotalSpawns=...) or /troop stop';
    case "final_verify_failed":
      return "paused (final_verify_failed) — inspect via troop_inspect and remediate via troop_update, or /troop stop";
    case "verifier_escalation":
      return "paused (verifier_escalation) — inspect via troop_inspect and remediate via troop_update, or /troop stop";
    case "task_failed": {
      const target = failedTasks[0]?.id ?? "<taskId>";
      return `paused (task_failed) — inspect /troop status ${target} and retry/skip via troop_update, or /troop stop`;
    }
    case "verifier_error":
      return 'paused (verifier_error) — inspect /troop status or resume via troop_control(action="resume")';
    case "recovered":
      return 'paused (recovered) — inspect /troop status or resume via troop_control(action="resume")';
    case "integrity_error":
      return "paused (integrity_error) — the integration branch changed outside pi-troop (ref CAS mismatch); inspect with /troop diff and /troop status --logs, then /troop stop (resuming is unsafe)";
    case "setup_required":
      return 'paused (setup_required) — configure worktreeSetupCommand via /troop configure set worktreeSetupCommand "<cmd>" --project, then resume via troop_control(action="resume")';
    default:
      return `paused (${reason}) — inspect /troop status or resume via troop_control(action="resume")`;
  }
}

function buildNextCommandHints(snapshot: TroopStatusSnapshotLike): string[] {
  const { run } = snapshot;
  const pendingProposals = snapshot.pendingProposalsCount ?? 0;
  const pendingBlockers = snapshot.pendingContractBlockersCount ?? 0;
  const hints: string[] = [];

  if (run.status === "completed") {
    hints.push(
      "/troop diff",
      run.appliedHeadSha ? "/troop undo" : 'troop_control(action="apply")',
    );
    return hints;
  }
  if (run.status === "contract_review") {
    hints.push("/troop stop");
    return hints;
  }
  if (run.status === "running") {
    if (pendingProposals > 0 || pendingBlockers > 0) {
      hints.push("troop_update (review pending items)");
    }
    hints.push("/troop diff", "/troop stop");
    return hints;
  }
  if (run.status === "paused") {
    switch (run.pauseReason) {
      case "proposal_review":
      case "contract_amendment":
      case "final_verify_failed":
      case "verifier_escalation":
      case "task_failed":
        hints.push("troop_update (remediate/resume)", "/troop stop");
        break;
      case "budget_exceeded":
        hints.push(
          'troop_control(action="resume", maxBudgetUsd=...)',
          "/troop stop",
        );
        break;
      case "spawn_ceiling":
        hints.push(
          'troop_control(action="resume", maxTotalSpawns=...)',
          "/troop stop",
        );
        break;
      case "setup_required":
        hints.push(
          '/troop configure set worktreeSetupCommand "<cmd>" --project',
          'troop_control(action="resume")',
          "/troop stop",
        );
        break;
      case "integrity_error":
        hints.push("/troop diff", "/troop status --logs", "/troop stop");
        break;
      default:
        if (pendingProposals > 0 || pendingBlockers > 0) {
          hints.push("troop_update (review pending items)");
        }
        hints.push('troop_control(action="resume")', "/troop diff", "/troop stop");
        break;
    }
  }
  return hints;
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
  if (pendingProposals > 0) {
    activityParts.push(pluralize(pendingProposals, "pending proposal"));
  }
  if (pendingBlockers > 0) {
    activityParts.push(pluralize(pendingBlockers, "contract blocker"));
  }

  const lines: string[] = [
    `pi-troop run ${run.id}`,
    `Goal: ${run.goal}`,
    `Status: ${statusLabel} | Contract: v${run.contractVersion} | Policy: ${run.config.proposalPolicy} | Workers: ${run.config.workerExecutionMode}`,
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
    attentionItems.push(
      `${pluralize(pendingProposals, "pending proposal")} (troop_update)`,
    );
  }
  if (pendingBlockers > 0) {
    attentionItems.push(
      `${pluralize(pendingBlockers, "contract blocker")} (troop_update)`,
    );
  }
  if (counts.failed > 0 && pendingProposals > 0) {
    attentionItems.push(pluralize(counts.failed, "failed task"));
  }
  if (attentionItems.length > 0) {
    lines.push(`Attention: ${attentionItems.join(" | ")}`);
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
    return `${indent}- ${task.id} [${task.status}] ${task.title} | ${attemptsStr}${lastOutcome} | ${pathsStr}${liveSuffix}${reasonSuffix}`;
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
  } else if (run.status === "contract_review") {
    if (
      typeof snapshot.draftTaskCount === "number" &&
      snapshot.draftTaskCount > 0
    ) {
      lines.push("", `Draft: ${snapshot.draftTaskCount} task(s) awaiting review`);
    } else {
      lines.push("", "Tasks: (awaiting contract approval)");
    }
  } else {
    lines.push("", "Tasks: (none yet)");
  }

  const hints = buildNextCommandHints(snapshot);
  if (hints.length > 0) {
    lines.push("", `Next: ${hints.join("  |  ")}`);
  }
  lines.push("Inspect: /troop status <taskId>  |  /troop status --logs");

  return lines.join("\n");
}

export const formatTroopStatus = formatStatusReport;

export function formatFooterStatus(
  snapshot: TroopStatusSnapshotLike | null,
): string | undefined {
  if (!snapshot) return undefined;
  const { run, tasks, activeWorkers, mergeQueueDepth } = snapshot;
  const counts = countTasksByStatus(tasks);

  switch (run.status) {
    case "scouting":
      return "troop: scouting...";
    case "contract_review":
      return typeof snapshot.draftTaskCount === "number" &&
        snapshot.draftTaskCount > 0
        ? `troop: contract_review (${snapshot.draftTaskCount} tasks)`
        : "troop: contract_review";
    case "running": {
      const verifyingId =
        snapshot.activeVerifyingTaskId ??
        tasks.find((t) => t.status === "verifying")?.id;
      const details: string[] = [];
      if (activeWorkers > 0) {
        details.push(`${activeWorkers} active`);
      }
      if (verifyingId) {
        details.push(`verifying ${verifyingId}`);
      } else if (activeWorkers === 0 && mergeQueueDepth > 0) {
        details.push(`${mergeQueueDepth} queued`);
      }
      const suffix = details.length > 0 ? ` (${details.join(", ")})` : "";
      return `troop: running ${counts.integrated}/${counts.total}${suffix}`;
    }
    case "verifying_final":
      return `troop: verifying_final ${counts.integrated}/${counts.total}`;
    case "paused":
      return `troop: paused (${run.pauseReason ?? "user"})`;
    case "completed":
      return `troop: completed ${counts.integrated}/${counts.total}`;
    case "failed":
      return `troop: failed ${counts.integrated}/${counts.total}`;
    case "aborted":
      return "troop: aborted";
  }
}

export function formatWidgetLines(
  snapshot: TroopStatusSnapshotLike | null,
  nowMs = Date.now(),
): string[] {
  if (!snapshot) return [];
  const { run, tasks, blackboardCount, activeWorkers, mergeQueueDepth } =
    snapshot;
  const pendingProposals = snapshot.pendingProposalsCount ?? 0;
  const pendingBlockers = snapshot.pendingContractBlockersCount ?? 0;
  const counts = countTasksByStatus(tasks);
  const pauseTag =
    run.status === "paused" && run.pauseReason ? ` (${run.pauseReason})` : "";
  const modeTag =
    run.config.workerExecutionMode === "rpc_detached" ? " · rpc_detached" : "";

  const budgetParts: string[] = [
    `budget: ${formatBudgetCost(run.budget)}`,
    `spawns ${run.budget.spawnsUsed}${run.config.maxTotalSpawns !== undefined ? `/${run.config.maxTotalSpawns}` : ""}`,
    `bb ${blackboardCount}`,
  ];
  if (pendingProposals > 0) {
    budgetParts.push(pluralize(pendingProposals, "proposal"));
  }
  if (pendingBlockers > 0) {
    budgetParts.push(pluralize(pendingBlockers, "blocker"));
  }

  const lines: string[] = [
    `pi-troop [${run.id}] ${run.status}${pauseTag} · v${run.contractVersion}${modeTag}`,
    `tasks: ${counts.integrated}/${counts.total} done · ${activeWorkers} active · ${mergeQueueDepth} merge-q · ${counts.failed} failed${counts.blocked > 0 ? ` · ${counts.blocked} blocked` : ""}`,
    budgetParts.join(" · "),
  ];

  if (run.status === "paused") {
    lines.push(formatPauseReasonMessage(run.pauseReason, snapshot));
    if (snapshot.lastDiagnostic && snapshot.lastDiagnostic.trim().length > 0) {
      lines.push(`  diag: ${truncateSingleLine(snapshot.lastDiagnostic, 110)}`);
      const inspectTarget =
        tasks.find((t) => t.status === "failed" || t.status === "blocked")
          ?.id ?? "<taskId>";
      lines.push(
        `  Run /troop status ${inspectTarget} or /troop status --logs for details`,
      );
    }
  } else if (run.status === "completed") {
    lines.push(
      run.appliedHeadSha
        ? "completed — /troop diff or /troop undo"
        : 'completed — /troop diff or troop_control(action="apply")',
    );
  } else if (run.status === "running") {
    if (pendingBlockers > 0 && pendingProposals > 0) {
      lines.push(
        `attention: ${pendingBlockers} contract blocker(s) · ${pendingProposals} proposal(s) — troop_update`,
      );
    } else if (pendingBlockers > 0) {
      lines.push(
        `${pluralize(pendingBlockers, "contract blocker")} — troop_update`,
      );
    } else if (pendingProposals > 0) {
      lines.push(
        `${pluralize(pendingProposals, "pending proposal")} — troop_update`,
      );
    }

    const liveLines: string[] = [];
    const seenVerifying = new Set<string>();
    const pushVerifying = (taskId: string) => {
      if (seenVerifying.has(taskId)) return;
      seenVerifying.add(taskId);
      liveLines.push(`  ✓ verifying ${taskId}`);
    };
    if (snapshot.activeVerifyingTaskId) {
      pushVerifying(snapshot.activeVerifyingTaskId);
    }
    for (const t of tasks) {
      if (t.status === "verifying") {
        pushVerifying(t.id);
      }
    }

    const activities = snapshot.activeWorkerActivities;
    if (activities) {
      const seenWorkers = new Set<string>();
      const pushActivity = (act: ActiveWorkerActivity) => {
        if (seenWorkers.has(act.taskId)) return;
        seenWorkers.add(act.taskId);
        const elapsed = formatActivityElapsed(act.startedAt, nowMs);
        const action = act.currentAction
          ? truncateSingleLine(act.currentAction, 64)
          : act.recentOutput
            ? truncateSingleLine(act.recentOutput, 64)
            : "working...";
        const stalledTag = act.stalled ? " [stalled?]" : "";
        liveLines.push(
          `  ▶ ${act.taskId}${elapsed ? ` (${elapsed})` : ""} ${action}${stalledTag}`,
        );
      };
      for (const t of tasks) {
        if (t.status === "running" && activities[t.id]) {
          pushActivity(activities[t.id]);
        }
      }
      for (const act of Object.values(activities)) {
        pushActivity(act);
      }
    }

    if (liveLines.length <= MAX_WIDGET_LIVE_LINES) {
      lines.push(...liveLines);
    } else {
      const shown = MAX_WIDGET_LIVE_LINES - 1;
      lines.push(...liveLines.slice(0, shown));
      lines.push(`  … (+${liveLines.length - shown} more active)`);
    }
  }

  return lines;
}

const MAX_SUMMARY_OWNED_PATHS = 2;
const MAX_SUMMARY_BULLETS = 5;

interface TaskWaveGroup {
  wave: number;
  fallback: boolean;
  tasks: ScoutTaskDraft[];
}

function computeTaskWaves(tasks: readonly ScoutTaskDraft[]): TaskWaveGroup[] {
  if (tasks.length === 0) return [];
  const waves: TaskWaveGroup[] = [];
  const resolvedIds = new Set<string>();
  const remaining = new Set<number>(tasks.map((_, i) => i));

  let waveNum = 0;
  while (remaining.size > 0) {
    const waveIndices: number[] = [];
    for (const idx of remaining) {
      const task = tasks[idx];
      const ready =
        waveNum === 0
          ? task.dependsOn.length === 0
          : task.dependsOn.every((dep) => resolvedIds.has(dep));
      if (ready) waveIndices.push(idx);
    }
    if (waveIndices.length === 0) break;

    const waveTasks: ScoutTaskDraft[] = [];
    for (const idx of waveIndices) {
      remaining.delete(idx);
      waveTasks.push(tasks[idx]);
      resolvedIds.add(tasks[idx].id);
    }
    waves.push({ wave: waveNum, fallback: false, tasks: waveTasks });
    waveNum++;
  }

  if (remaining.size > 0) {
    waves.push({
      wave: waveNum,
      fallback: true,
      tasks: [...remaining].map((idx) => tasks[idx]),
    });
  }

  return waves;
}

function formatCompactOwnedPaths(
  paths: readonly string[],
  maxShown = MAX_SUMMARY_OWNED_PATHS,
): string {
  if (paths.length === 0) return "(none)";
  if (paths.length <= maxShown) return paths.join(", ");
  return `${paths.slice(0, maxShown).join(", ")} (+${paths.length - maxShown} more)`;
}

function appendCappedBulletSection(
  lines: string[],
  heading: string,
  items: readonly string[],
  maxItems = MAX_SUMMARY_BULLETS,
): void {
  if (items.length === 0) return;
  lines.push("", `${heading}:`);
  for (const item of items.slice(0, maxItems)) {
    lines.push(`  - ${item}`);
  }
  if (items.length > maxItems) {
    lines.push(`  ... (+${items.length - maxItems} more)`);
  }
}

export function formatContractReviewSummary(draft: ScoutDraft): string {
  const lines: string[] = [];

  if (!draft.swarmRecommendation.recommended) {
    lines.push(
      `[WARNING] Swarm NOT recommended: ${draft.swarmRecommendation.rationale}`,
      "",
    );
  } else {
    lines.push(
      `Swarm recommended: ${draft.swarmRecommendation.rationale}`,
      "",
    );
  }

  if (draft.tasks.length === 0) {
    lines.push("Tasks (0): (none)");
  } else {
    lines.push(`Tasks (${draft.tasks.length}):`);
    for (const group of computeTaskWaves(draft.tasks)) {
      lines.push(
        group.fallback
          ? `  Wave ${group.wave} (unresolved deps):`
          : `  Wave ${group.wave}:`,
      );
      for (const t of group.tasks) {
        const flags: string[] = [];
        if (t.complexity) flags.push(`complexity=${t.complexity}`);
        if (t.risk) flags.push(`risk=${t.risk}`);
        if (t.skipPerMergeVerify) flags.push("skipPerMergeVerify");
        if (t.skipVerifier) flags.push("skipVerifier");
        const flagStr = flags.length > 0 ? ` [${flags.join(", ")}]` : "";
        lines.push(`    - ${t.id}: ${t.title}${flagStr}`);

        const detailParts: string[] = [];
        if ((group.wave > 0 || group.fallback) && t.dependsOn.length > 0) {
          detailParts.push(`deps: ${t.dependsOn.join(", ")}`);
        }
        detailParts.push(`paths: ${formatCompactOwnedPaths(t.ownedPaths)}`);
        lines.push(`      ${detailParts.join(" | ")}`);
      }
    }
  }

  lines.push(
    "",
    `Per-merge verify: ${draft.suggestedPerMergeVerifyCommands.length > 0 ? draft.suggestedPerMergeVerifyCommands.join(" && ") : "(none)"}`,
    `Final verify: ${draft.suggestedFinalVerifyCommands.length > 0 ? draft.suggestedFinalVerifyCommands.join(" && ") : "(none)"}`,
  );

  if (draft.suggestedWorktreeSetupCommand) {
    lines.push(`Worktree setup: ${draft.suggestedWorktreeSetupCommand}`);
  }
  if (
    draft.suggestedPreserveVerifyCachePaths &&
    draft.suggestedPreserveVerifyCachePaths.length > 0
  ) {
    lines.push(
      `Preserve verify caches: ${draft.suggestedPreserveVerifyCachePaths.join(", ")}`,
    );
  }

  appendCappedBulletSection(lines, "Assumptions", draft.assumptions);
  appendCappedBulletSection(lines, "Risks", draft.risks);

  const contractBytes = Buffer.byteLength(draft.contractsMarkdown, "utf8");
  const contractLineCount = draft.contractsMarkdown
    .replace(/\r\n/g, "\n")
    .trimEnd()
    .split("\n").length;
  const excerpt = formatContractsExcerpt(draft.contractsMarkdown);
  lines.push(
    "",
    `contracts.md (${pluralize(contractLineCount, "line")}, ${contractBytes} bytes):`,
  );
  if (excerpt.text.length === 0) {
    lines.push("  (empty)");
  } else {
    for (const l of excerpt.text.split("\n")) {
      lines.push(l.length > 0 ? `  ${l}` : "");
    }
  }
  if (excerpt.abridged) {
    lines.push("  (excerpt — choose [View full contracts.md] to read everything)");
  }

  return lines.join("\n");
}

const CONTRACTS_EXCERPT_MAX_LINES = 40;
const CONTRACTS_EXCERPT_SECTION_LINES = 4;

/**
 * Builds a readable excerpt of `contracts.md`. Short contracts are shown in
 * full (blank runs collapsed); long ones are condensed to every heading plus
 * the first few content lines of each section, capped at `maxLines`.
 */
export function formatContractsExcerpt(
  markdown: string,
  opts?: { maxLines?: number; sectionLines?: number },
): { text: string; abridged: boolean } {
  const maxLines = opts?.maxLines ?? CONTRACTS_EXCERPT_MAX_LINES;
  const sectionLines = opts?.sectionLines ?? CONTRACTS_EXCERPT_SECTION_LINES;
  const lines = markdown
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((l) => l.replace(/\s+$/, ""));
  const nonBlank = lines.filter((l) => l.trim().length > 0).length;

  let out: string[] = [];
  let abridged = false;
  if (nonBlank <= maxLines) {
    let prevBlank = true;
    for (const l of lines) {
      if (l.trim().length === 0) {
        if (!prevBlank) out.push("");
        prevBlank = true;
        continue;
      }
      out.push(l);
      prevBlank = false;
    }
    while (out.length > 0 && out[out.length - 1] === "") out.pop();
  } else {
    abridged = true;
    let inFence = false;
    let shownInSection = 0;
    let elided = false;
    const flushElided = () => {
      if (elided) out.push("  …");
      elided = false;
    };
    for (const l of lines) {
      const t = l.trim();
      if (/^(```|~~~)/.test(t)) {
        inFence = !inFence;
        continue;
      }
      if (!inFence && /^#{1,6}\s/.test(t)) {
        flushElided();
        out.push(t);
        shownInSection = 0;
        continue;
      }
      if (t.length === 0) continue;
      if (shownInSection < sectionLines) {
        out.push(inFence ? `    ${t}` : l);
        shownInSection++;
      } else {
        elided = true;
      }
    }
    flushElided();
  }

  if (out.length > maxLines) {
    const hidden = out.length - maxLines;
    out = out.slice(0, maxLines);
    out.push(`… (+${pluralize(hidden, "more line", "more lines")})`);
    abridged = true;
  }
  return { text: out.join("\n"), abridged };
}

export function formatProposalsList(
  diagnostics: readonly ProposalSpliceDiagnostics[],
): string {
  if (diagnostics.length === 0) {
    return "No task proposals found.";
  }

  const pendingCount = diagnostics.filter(
    (d) => d.proposal.status === "pending",
  ).length;
  const lines: string[] = [
    `Task proposals (${diagnostics.length} total, ${pendingCount} pending):`,
  ];

  for (const diag of diagnostics) {
    const p = diag.proposal;
    const admittedSuffix = p.admittedTaskId ? ` -> task ${p.admittedTaskId}` : "";
    lines.push(
      `  - ${p.id} [${p.status}] ${p.title} (by ${p.proposedByTaskId}#${p.proposedByAttempt}${admittedSuffix})`,
    );
    lines.push(
      `    Paths: ${p.ownedPaths.length > 0 ? p.ownedPaths.join(", ") : "(none)"}`,
    );
    lines.push(
      `    Deps: ${p.dependsOn.length > 0 ? p.dependsOn.join(", ") : "(none)"}`,
    );

    const hasBlocksInfo =
      (p.blocks && p.blocks.length > 0) ||
      diag.spliceableBlocks.length > 0 ||
      diag.nonSpliceableBlocks.length > 0 ||
      (diag.missingBlocks && diag.missingBlocks.length > 0);
    if (hasBlocksInfo) {
      const requested =
        p.blocks && p.blocks.length > 0 ? p.blocks.join(", ") : "(none)";
      lines.push(`    Blocks: ${requested}`);
    }
    if (diag.spliceableBlocks.length > 0) {
      lines.push(
        `    Spliceable blocks (held): ${diag.spliceableBlocks.join(", ")}`,
      );
    }
    if (diag.nonSpliceableBlocks.length > 0) {
      const formatted = diag.nonSpliceableBlocks
        .map((t) => `${t.taskId} (${t.status}${t.leaseHeld ? ", leased" : ""})`)
        .join(", ");
      lines.push(
        `    [WARNING] Non-spliceable blocks: ${formatted} — override blocks/dependsOn via troop_update(approveProposals) when approving`,
      );
    }
    if (diag.missingBlocks && diag.missingBlocks.length > 0) {
      lines.push(
        `    [WARNING] Missing block targets: ${diag.missingBlocks.join(", ")}`,
      );
    }

    lines.push(`    Rationale: ${p.rationale}`);
    if (p.acceptanceCriteria.length > 0) {
      lines.push(`    Criteria: ${p.acceptanceCriteria.join("; ")}`);
    }
    if (p.status === "rejected" && p.rejectionReason) {
      lines.push(`    Rejection reason: ${p.rejectionReason}`);
    } else if (p.status === "discarded" && p.rejectionReason) {
      lines.push(`    Discard reason: ${p.rejectionReason}`);
    }
  }

  if (pendingCount > 0) {
    lines.push(
      "",
      'Actions: ask Pi to approve/reject pending proposals via troop_update (e.g. "approve proposal <id>")',
    );
  }

  return lines.join("\n");
}

const MAX_AMENDMENT_DIFF_DISPLAY_CHARS = 8192;

export function formatAmendmentDraft(
  draft: ContractAmendmentDraft,
  staleTaskIds: readonly string[],
): string {
  const lines: string[] = [
    "Contract Amendment Draft",
    `Summary: ${draft.summary}`,
    `Amended contracts.md: ${Buffer.byteLength(draft.amendedContractsMarkdown, "utf8")} bytes`,
  ];

  if (
    draft.contractsUnifiedDiff &&
    draft.contractsUnifiedDiff.trim().length > 0
  ) {
    const rawDiff = draft.contractsUnifiedDiff.trimEnd();
    const displayDiff =
      rawDiff.length > MAX_AMENDMENT_DIFF_DISPLAY_CHARS
        ? `${rawDiff.slice(0, MAX_AMENDMENT_DIFF_DISPLAY_CHARS)}\n... [diff truncated]`
        : rawDiff;
    lines.push("", "Contract diff:", displayDiff);
  }

  if (draft.reconciliationTasks.length > 0) {
    lines.push("", `Reconciliation tasks (${draft.reconciliationTasks.length}):`);
    for (const t of draft.reconciliationTasks) {
      const deps =
        t.dependsOn.length > 0 ? `deps: ${t.dependsOn.join(",")}` : "wave-0";
      lines.push(
        `  - ${t.id}: ${t.title} (${deps}) -> ${t.ownedPaths.join(", ")}`,
      );
    }
  } else {
    lines.push("", "Reconciliation tasks: (none)");
  }

  const dispByTask = new Map(
    draft.staleTaskDispositions.map((d) => [d.taskId, d]),
  );
  const orderedStaleIds = [
    ...new Set([
      ...staleTaskIds,
      ...draft.staleTaskDispositions.map((d) => d.taskId),
    ]),
  ];

  if (orderedStaleIds.length > 0) {
    lines.push("", `Stale in-progress tasks (${orderedStaleIds.length}):`);
    for (const taskId of orderedStaleIds) {
      const disp = dispByTask.get(taskId);
      if (disp) {
        lines.push(`  - ${taskId}: [${disp.action}] ${disp.rationale}`);
      } else {
        lines.push(
          `  - ${taskId}: [reset (default)] not whitelisted — will reset cleanly to amended integration`,
        );
      }
    }
  } else {
    lines.push("", "Stale in-progress tasks: (none)");
  }

  return lines.join("\n");
}

export function formatAmendmentApplied(result: ApplyAmendmentResult): string {
  const lines: string[] = [
    `Applied contract amendment for run ${result.run.id}: now at Contract v${result.run.contractVersion} (${shortSha(result.run.contractSha256)}).`,
    `Resolved contract blockers: ${result.resolvedBlockersCount}`,
    `Added reconciliation tasks (${result.addedTasks.length}): ${result.addedTasks.length > 0 ? result.addedTasks.map((t) => `${t.id} (${t.title})`).join(", ") : "(none)"}`,
    `Whitelisted stale tasks (${result.whitelistedTaskIds.length}): ${result.whitelistedTaskIds.length > 0 ? result.whitelistedTaskIds.join(", ") : "(none)"}`,
    `Reset stale tasks (${result.resetTaskIds.length}): ${result.resetTaskIds.length > 0 ? result.resetTaskIds.join(", ") : "(none)"}`,
    'Next: /troop status  |  troop_control(action="resume") or troop_update(resume: true)',
  ];
  return lines.join("\n");
}

function formatConfigDisplayValue(key: ConfigurableKey, value: unknown): string {
  if (key.endsWith(".model")) {
    return typeof value === "string" && value.length > 0 ? value : "(inherit)";
  }
  if (key === "maxBudgetUsd") {
    return typeof value === "number" ? formatUsd(value) : "(unlimited)";
  }
  if (key === "subagentTimeoutMs") {
    return typeof value === "number" ? String(value) : "(unlimited)";
  }
  if (key === "scoutToolBudget" || key === "verifierToolBudget") {
    if (value && typeof value === "object" && "hard" in value) {
      return formatToolBudget(value as ToolBudget);
    }
    return "(unlimited)";
  }
  if (key === "complexityModels") {
    if (typeof value === "string") {
      return value.trim().length > 0 ? value : "(none)";
    }
    if (value && typeof value === "object" && !Array.isArray(value)) {
      const entries = Object.entries(
        value as Record<string, { model?: string; thinking?: string } | undefined>,
      )
        .filter(([, spec]) => spec && (spec.model || spec.thinking))
        .map(([tier, spec]) => {
          const m = spec?.model ?? "(inherit)";
          const t = spec?.thinking ? `:${spec.thinking}` : "";
          return `${tier}=${m}${t}`;
        });
      return entries.length > 0 ? entries.join(", ") : "(none)";
    }
    return "(none)";
  }
  if (key === "worktreeSetupCommand") {
    return typeof value === "string" && value.length > 0 ? value : "(none)";
  }
  if (Array.isArray(value)) {
    return value.length > 0 ? value.join(", ") : "(none)";
  }
  if (value === undefined) {
    return "(none)";
  }
  return String(value);
}

export function formatUntrustedProjectCommandsDetails(
  untrusted: UntrustedProjectShellCommands,
): string {
  const lines: string[] = [
    `Project config: ${untrusted.projectConfigPath}`,
    `Fingerprint: ${untrusted.fingerprint.slice(0, 12)}`,
  ];
  if (untrusted.worktreeSetupCommand) {
    lines.push(`  worktreeSetupCommand: ${untrusted.worktreeSetupCommand}`);
  }
  if (
    untrusted.perMergeVerifyCommands &&
    untrusted.perMergeVerifyCommands.length > 0
  ) {
    lines.push(
      `  perMergeVerifyCommands: ${untrusted.perMergeVerifyCommands.join(" ; ")}`,
    );
  }
  if (
    untrusted.finalVerifyCommands &&
    untrusted.finalVerifyCommands.length > 0
  ) {
    lines.push(
      `  finalVerifyCommands: ${untrusted.finalVerifyCommands.join(" ; ")}`,
    );
  }
  return lines.join("\n");
}

function formatConfigRow(
  key: ConfigurableKey,
  value: unknown,
  source: ConfigSource,
): string {
  return `  ${key}: ${formatConfigDisplayValue(key, value)} [${source}]`;
}

const TIER1_CONFIG_KEYS: readonly ConfigurableKey[] = [
  "profile",
  "scout.model",
  "worker.model",
  "verifier.model",
  "maxBudgetUsd",
  "maxConcurrency",
  "autoApply",
  "finalVerifyCommands",
];

const EFFECTIVE_CONFIG_SECTIONS: ReadonlyArray<{
  title: string;
  keys: readonly ConfigurableKey[];
}> = [
  {
    title: "Essentials (Tier 1: /troop configure)",
    keys: TIER1_CONFIG_KEYS,
  },
  {
    title: "Advanced (Tier 2: JSON / CLI overrides)",
    keys: CONFIG_FIELD_SPECS.map((s) => s.key).filter(
      (k) => !TIER1_CONFIG_KEYS.includes(k),
    ),
  },
];

export function formatEffectiveConfig(effective: EffectiveConfigResult): string {
  const { config, sources } = effective;
  const preset = PROFILE_PRESETS[effective.profile];
  const lines: string[] = [
    "pi-troop effective configuration",
    `Global config:  ${effective.globalConfigPath} (${effective.globalConfigExists ? "exists" : "not created"})`,
    `Project config: ${effective.projectConfigPath ? `${effective.projectConfigPath} (${effective.projectConfigExists ? "exists" : "not created"})` : "(not in a Git repository)"}`,
    "",
    `Profile: ${effective.profile} [${sources.profile}]`,
    `  implies: thinking ${preset.defaultThinking} (when a model has no :thinking) · verifierPolicy ${preset.verifierPolicy} · finalAdversarialReview ${preset.finalAdversarialReview} · proposalPolicy ${preset.proposalPolicy} · plan gate ${preset.planByDefault ? "on" : "off"} · maxAutoRemediations ${preset.maxAutoRemediations} · maxAutoAmendments ${preset.maxAutoAmendments}`,
  ];

  for (const section of EFFECTIVE_CONFIG_SECTIONS) {
    lines.push("", `${section.title}:`);
    for (const key of section.keys) {
      if (key === "profile") continue;
      lines.push(
        formatConfigRow(
          key,
          getEffectiveConfigValue(config, key),
          sources[key],
        ),
      );
    }
  }

  if (effective.deprecationWarnings.length > 0) {
    lines.push("", "[WARNING] Deprecated config (non-fatal):");
    for (const w of effective.deprecationWarnings) {
      lines.push(`  - ${w}`);
    }
  }

  if (effective.untrustedProjectShellCommands) {
    lines.push(
      "",
      "[WARNING] Untrusted project shell commands in .pi/troop.json (NOT applied until trusted):",
      formatUntrustedProjectCommandsDetails(
        effective.untrustedProjectShellCommands,
      ),
      "Interactive runs prompt once to trust them; headless runs fail unless PI_TROOP_TRUST_PROJECT_COMMANDS=1 is set.",
    );
  }

  lines.push(
    "",
    "Commands: /troop configure  |  /troop configure set <key> <value> [--project]  |  /troop configure unset <key> [--project]  |  /troop configure reset [--project]",
  );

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

export function formatTaskInspection(
  inspection: TaskInspection,
  nowMs = Date.now(),
): string {
  const { runId, task, blackboard, proposals, activeActivity } = inspection;
  const lines: string[] = [
    `Task ${task.id} [${task.status}] — ${task.title}`,
    `Run: ${runId}`,
    ...(task.phase?.trim() ? [`Phase: ${task.phase.trim()}`] : []),
    `Description: ${task.description}`,
    `Dependencies: ${task.dependsOn.length > 0 ? task.dependsOn.join(", ") : "(none)"}`,
  ];

  const metaFlags: string[] = [];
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
    for (const att of task.attempts) {
      const dur = formatAttemptDuration(att.startedAt, att.endedAt);
      lines.push(
        `  #${att.attempt} [${att.outcome}] (${dur}, contract v${att.contractVersion})`,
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

function summarizeAuditEvent(ev: TroopEvent): {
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
    case "error":
      return {
        taskId: ev.taskId,
        summary: `[${ev.scope}] ${truncateSingleLine(ev.message, 320)}`,
      };
    default: {
      const unknownEv = ev as unknown as Record<string, unknown>;
      if (unknownEv.type === "run_applied") {
        const strategy =
          typeof unknownEv.strategyUsed === "string"
            ? unknownEv.strategyUsed
            : typeof unknownEv.mode === "string"
              ? unknownEv.mode
              : "auto";
        const branch =
          typeof unknownEv.targetBranch === "string"
            ? unknownEv.targetBranch
            : typeof unknownEv.branchName === "string"
              ? unknownEv.branchName
              : undefined;
        const pre =
          typeof unknownEv.preApplyHeadSha === "string"
            ? shortSha(unknownEv.preApplyHeadSha)
            : undefined;
        const post =
          typeof unknownEv.appliedHeadSha === "string"
            ? shortSha(unknownEv.appliedHeadSha)
            : undefined;
        const range = pre && post ? ` (${pre}..${post})` : post ? ` @ ${post}` : "";
        const reason =
          typeof unknownEv.fallbackReason === "string"
            ? ` — ${truncateSingleLine(unknownEv.fallbackReason, 100)}`
            : "";
        return {
          summary: `${strategy}${branch ? ` -> ${branch}` : ""}${range}${reason}`,
        };
      }
      if (unknownEv.type === "run_undone") {
        const from =
          typeof unknownEv.revertedFromSha === "string"
            ? shortSha(unknownEv.revertedFromSha)
            : "unknown";
        const to =
          typeof unknownEv.restoredHeadSha === "string"
            ? shortSha(unknownEv.restoredHeadSha)
            : "unknown";
        const branch =
          typeof unknownEv.branchName === "string"
            ? ` on ${unknownEv.branchName}`
            : "";
        return {
          summary: `${from} -> ${to}${branch}`,
        };
      }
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
