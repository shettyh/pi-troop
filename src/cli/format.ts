import { PROFILE_PRESETS, formatToolBudget } from "../config.ts";
import { formatDurationMs, formatUsd, shortSha } from "../format-utils.ts";
import type {
  BlackboardEntry,
  PauseReason,
  SwarmRun,
  TaskInspection,
  TaskNode,
  ToolBudget,
  TroopEvent,
  TroopStatusSnapshot,
} from "../types.ts";
import {
  CONFIG_FIELD_SPECS,
  getEffectiveConfigValue,
  type ConfigSource,
  type ConfigurableKey,
  type EffectiveConfigResult,
  type UntrustedProjectShellCommands,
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

function formatCompactOwnedPaths(
  paths: readonly string[],
  maxShown = 2,
): string {
  if (paths.length === 0) return "(none)";
  if (paths.length <= maxShown) return paths.join(", ");
  return `${paths.slice(0, maxShown).join(", ")} (+${paths.length - maxShown} more)`;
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
    return typeof value === "string" && value.trim().length > 0
      ? value
      : "(none)";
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
