import {
  replaceControlCharacters,
  sliceByColumn,
  stripTerminalSequences,
  visibleWidth,
} from "@earendil-works/pi-tui";
import type { TroopStatusSnapshotLike } from "../cli-format.ts";
import { formatDurationMs, formatUsd } from "../format-utils.ts";
import { formatShortRoleLabel } from "../task-lookup.ts";
import type {
  ActiveWorkerActivity,
  PauseReason,
  TaskNode,
} from "../types.ts";
import type { TroopLandingState } from "./types.ts";

export type WidgetThemeTone =
  | "accent"
  | "borderMuted"
  | "success"
  | "warning"
  | "error"
  | "muted"
  | "dim"
  | "text";

export interface MinimalWidgetThemeLike {
  fg?: (token: WidgetThemeTone, text: string) => string;
  bold?: (text: string) => string;
}

export interface StructuralWidgetComponent {
  render(width: number): string[];
  invalidate(): void;
}

export type TroopWidgetFactory = (
  tui: unknown,
  theme: MinimalWidgetThemeLike | undefined,
) => StructuralWidgetComponent;

export interface TroopWidgetRenderOptions {
  width?: number;
  theme?: MinimalWidgetThemeLike;
  landing?: TroopLandingState | null;
  nowMs?: number;
  includeDivider?: boolean;
}

const DEFAULT_WIDTH = 100;
const MAX_TREE_ROWS = 5;
const PROGRESS_BAR_WIDTH = 8;

interface StyledSegment {
  text: string;
  tone?: WidgetThemeTone;
  bold?: boolean;
  separator?: boolean;
}

const C1_ESCAPE_REGEX = /[\x90\x98\x9b\x9d-\x9f]/;
// Non-SGR/cursor 7-bit CSI sequences (pi-tui's stripTerminalSequences only ends CSI on m/G/H/J/K).
const NON_SGR_CURSOR_CSI_REGEX = /\x1b\[[0-?]*[ -/]*[@-FIL-ln-~]/g;
// Residual sequences beyond pi-tui's stripTerminalSequences:
// DCS/SOS/PM, unterminated OSC/APC, other 7-bit CSI, 2-byte/nF ESC, and 8-bit C1 sequences.
const EXTRA_TERMINAL_ESCAPE_REGEX =
  /\x1b\][\s\S]*?(?:\x07|\x1b\\|$)|\x1b[PX^_][\s\S]*?(?:\x1b\\|\x07|$)|\x1b\[[0-?]*[ -/]*[@-~]|\x1b[ -/]*[@-~]|\x9b[0-?]*[ -/]*[@-~]|[\x90\x98\x9d-\x9f][\s\S]*?(?:\x9c|\x07|\x1b\\|$)/g;

export function stripTerminalEscapes(raw: string): string {
  if (!raw.includes("\x1b") && !C1_ESCAPE_REGEX.test(raw)) {
    return raw;
  }
  const pre = raw.includes("\x1b[")
    ? raw.replace(NON_SGR_CURSOR_CSI_REGEX, "")
    : raw;
  const stripped = stripTerminalSequences(pre);
  if (!stripped.includes("\x1b") && !C1_ESCAPE_REGEX.test(stripped)) {
    return stripped;
  }
  return stripped.replace(EXTRA_TERMINAL_ESCAPE_REGEX, "");
}

export function measureVisibleWidth(raw: string): number {
  if (raw.length === 0) return 0;
  return visibleWidth(stripTerminalEscapes(raw));
}

function styleFg(
  theme: MinimalWidgetThemeLike | undefined,
  token: WidgetThemeTone,
  text: string,
): string {
  if (!text) return "";
  if (typeof theme?.fg === "function") {
    try {
      return theme.fg(token, text);
    } catch {
      if (token === "borderMuted") {
        try {
          return theme.fg("dim", text);
        } catch {
          return text;
        }
      }
      return text;
    }
  }
  return text;
}

function styleBold(
  theme: MinimalWidgetThemeLike | undefined,
  text: string,
): string {
  if (!text) return "";
  if (typeof theme?.bold === "function") {
    try {
      return theme.bold(text);
    } catch {
      return text;
    }
  }
  return text;
}

function renderSegment(
  seg: StyledSegment,
  theme: MinimalWidgetThemeLike | undefined,
): string {
  let out = seg.text;
  if (seg.bold) {
    out = styleBold(theme, out);
  }
  if (seg.tone) {
    out = styleFg(theme, seg.tone, out);
  }
  return out;
}

function sanitizeInline(raw: string): string {
  // Strip CSI, OSC, DCS, APC, PM, SOS, 2-byte ESC, C0/C1 controls, and collapse whitespace (incl. \u2028/\u2029).
  return replaceControlCharacters(stripTerminalEscapes(raw))
    .replace(/\s+/g, " ")
    .trim();
}

function clipText(raw: string, maxCols: number): string {
  const clean = sanitizeInline(raw);
  const limit = Math.max(0, Math.floor(maxCols));
  if (limit === 0) return "";
  if (visibleWidth(clean) <= limit) return clean;
  if (limit === 1) return "…";
  const budget = limit - 1;
  const slice = sliceByColumn(clean, 0, budget, true);
  const lastSpace = slice.lastIndexOf(" ");
  if (lastSpace > 0) {
    const wordPrefix = slice.slice(0, lastSpace).trimEnd();
    if (visibleWidth(wordPrefix) > Math.floor(budget * 0.65)) {
      return `${wordPrefix}…`;
    }
  }
  const trimmed = slice.trimEnd();
  return `${trimmed}…`;
}

function isSeparatorOrBlank(seg: StyledSegment): boolean {
  return Boolean(seg.separator) || seg.text.trim().length === 0;
}

function renderSegmentsClamped(
  segments: readonly StyledSegment[],
  maxWidth: number,
  theme: MinimalWidgetThemeLike | undefined,
): string {
  const limit = Math.floor(maxWidth);
  if (!Number.isFinite(limit) || limit <= 0) return "";

  const accepted: Array<{ seg: StyledSegment; text: string; width: number }> =
    [];
  let used = 0;
  let clipped = false;

  const dropTrailingSeparators = () => {
    while (
      accepted.length > 0 &&
      (accepted[accepted.length - 1].seg.separator ||
        accepted[accepted.length - 1].text.trim().length === 0)
    ) {
      const removed = accepted.pop()!;
      used -= removed.width;
    }
  };

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (!seg.text) continue;
    const segWidth = visibleWidth(seg.text);
    const remaining = limit - used;

    if (segWidth <= remaining) {
      accepted.push({ seg, text: seg.text, width: segWidth });
      used += segWidth;
      continue;
    }

    clipped = true;

    if (isSeparatorOrBlank(seg) || remaining <= 0) {
      dropTrailingSeparators();
      break;
    }

    const precededBySeparator =
      accepted.length > 0 &&
      isSeparatorOrBlank(accepted[accepted.length - 1].seg);

    if (remaining === 1) {
      if (precededBySeparator) {
        dropTrailingSeparators();
      } else {
        accepted.push({ seg, text: "…", width: 1 });
        used += 1;
      }
      break;
    }

    const prefix = sliceByColumn(seg.text, 0, remaining - 1, true).trimEnd();
    if (prefix.length === 0) {
      if (precededBySeparator) {
        dropTrailingSeparators();
      } else {
        accepted.push({ seg, text: "…", width: 1 });
        used += 1;
      }
      break;
    }

    const clippedText = `${prefix}…`;
    const clippedWidth = visibleWidth(clippedText);
    accepted.push({ seg, text: clippedText, width: clippedWidth });
    used += clippedWidth;
    break;
  }

  if (clipped) {
    dropTrailingSeparators();
    if (accepted.length > 0) {
      const last = accepted[accepted.length - 1];
      const trimmed = last.text.trimEnd();
      if (trimmed.length === 0) {
        accepted.pop();
        dropTrailingSeparators();
      } else if (trimmed !== last.text) {
        last.text = trimmed;
        last.width = visibleWidth(trimmed);
      }
    }
    if (accepted.length === 0) {
      const firstContent = segments.find(
        (s) => s.text && !isSeparatorOrBlank(s),
      );
      return renderSegment(
        { ...(firstContent ?? { text: "…" }), text: "…" },
        theme,
      );
    }
  }

  return accepted
    .map((a) => renderSegment({ ...a.seg, text: a.text }, theme))
    .join("");
}

function pluralize(
  count: number,
  singular: string,
  plural = `${singular}s`,
): string {
  return `${count} ${count === 1 ? singular : plural}`;
}

function formatElapsed(startedAt: string, nowMs: number): string | undefined {
  const startMs = Date.parse(startedAt);
  if (!Number.isFinite(startMs)) return undefined;
  return formatDurationMs(Math.max(0, nowMs - startMs));
}

function countTasks(tasks: readonly TaskNode[]): {
  total: number;
  integrated: number;
  failed: number;
  blocked: number;
} {
  let integrated = 0;
  let failed = 0;
  let blocked = 0;
  for (const t of tasks) {
    if (t.status === "integrated") integrated++;
    else if (t.status === "failed") failed++;
    else if (t.status === "blocked") blocked++;
  }
  return { total: tasks.length, integrated, failed, blocked };
}

function buildProgressBarSegments(
  done: number,
  total: number,
  barWidth = PROGRESS_BAR_WIDTH,
): StyledSegment[] {
  if (total <= 0 || barWidth <= 0) return [];
  const ratio = Math.max(0, Math.min(1, done / total));
  let filled = Math.round(ratio * barWidth);
  if (done > 0 && filled === 0) filled = 1;
  if (done < total && filled === barWidth) filled = barWidth - 1;
  const empty = Math.max(0, barWidth - filled);
  const segs: StyledSegment[] = [];
  if (filled > 0) {
    segs.push({ text: "█".repeat(filled), tone: "success" });
  }
  if (empty > 0) {
    segs.push({ text: "░".repeat(empty), tone: "dim" });
  }
  return segs;
}

function shortPauseLabel(reason: PauseReason | undefined): string {
  switch (reason) {
    case "budget_exceeded":
      return "budget limit";
    case "spawn_ceiling":
      return "spawn limit";
    case "setup_required":
      return "setup required";
    case "proposal_review":
      return "proposal review";
    case "contract_amendment":
      return "contract blocker";
    case "task_failed":
      return "task failed";
    case "verifier_error":
      return "verifier error";
    case "verifier_escalation":
      return "verifier escalation";
    case "final_verify_failed":
      return "final verify failed";
    case "integrity_error":
      return "integrity error";
    case "recovered":
      return "recovered";
    case "user":
    default:
      return "paused";
  }
}

function buildPauseAttentionText(
  snapshot: TroopStatusSnapshotLike,
): string {
  const { run } = snapshot;
  const pendingProposals = snapshot.pendingProposalsCount ?? 0;
  const pendingBlockers = snapshot.pendingContractBlockersCount ?? 0;
  switch (run.pauseReason) {
    case "budget_exceeded":
      return "budget limit reached — ask Pi to raise maxBudgetUsd & resume, or /troop stop";
    case "spawn_ceiling":
      return "spawn ceiling reached — ask Pi to resume or /troop stop";
    case "setup_required":
      return "worktree setup required — configure worktreeSetupCommand (--project) & resume";
    case "proposal_review":
      return `${pluralize(Math.max(1, pendingProposals), "pending proposal")} — review in chat via troop_update`;
    case "contract_amendment":
      return `${pluralize(Math.max(1, pendingBlockers), "contract blocker")} — inspect & amend via troop_update`;
    case "task_failed":
      return "task failed — /troop status or remediate via troop_update";
    case "verifier_error":
    case "verifier_escalation":
      return "verifier requires attention — /troop status or remediate via troop_update";
    case "final_verify_failed":
      return "final verification failed — /troop status or remediate via troop_update";
    case "integrity_error":
      return "integration branch diverged externally — /troop status or /troop diff to inspect";
    case "recovered":
      return "recovered after reload — ask Pi to resume or /troop stop";
    case "user":
    default:
      return "paused — ask Pi to resume or /troop stop";
  }
}

function joinWithDot(groups: StyledSegment[][]): StyledSegment[] {
  const out: StyledSegment[] = [];
  for (let i = 0; i < groups.length; i++) {
    const group = groups[i];
    if (group.length === 0) continue;
    if (out.length > 0) {
      out.push({ text: " · ", tone: "dim", separator: true });
    }
    out.push(...group);
  }
  return out;
}

function resolveDotTone(
  snapshot: TroopStatusSnapshotLike,
  landing: TroopLandingState | null | undefined,
  hasStalledWorker: boolean,
): WidgetThemeTone {
  const { run, tasks } = snapshot;
  const counts = countTasks(tasks);
  const pendingProposals = snapshot.pendingProposalsCount ?? 0;
  const pendingBlockers = snapshot.pendingContractBlockersCount ?? 0;

  switch (run.status) {
    case "scouting":
    case "verifying_final":
      return "accent";
    case "running": {
      const hasHumanGatedProposals =
        pendingProposals > 0 && run.config.proposalPolicy !== "auto_admit";
      if (
        hasStalledWorker ||
        pendingBlockers > 0 ||
        hasHumanGatedProposals ||
        counts.failed > 0
      ) {
        return "warning";
      }
      return "accent";
    }
    case "contract_review":
    case "paused":
      return "warning";
    case "failed":
      return "error";
    case "completed":
      if (landing?.status === "failed") return "error";
      if (
        landing?.status === "fallback_branch" ||
        landing?.status === "skipped"
      ) {
        return "warning";
      }
      if (landing?.status === "undone") return "muted";
      return "success";
    case "aborted":
    default:
      return "dim";
  }
}

function buildSummarySegments(
  snapshot: TroopStatusSnapshotLike,
  landing: TroopLandingState | null | undefined,
  width: number,
  verifyingCount: number,
): StyledSegment[] {
  const { run, tasks, activeWorkers, mergeQueueDepth } = snapshot;
  const counts = countTasks(tasks);
  const pendingProposals = snapshot.pendingProposalsCount ?? 0;
  const pendingBlockers = snapshot.pendingContractBlockersCount ?? 0;
  const costText = formatUsd(run.budget.estimatedCostUsd, {
    emptyWhenZero: true,
  });
  const showBar = width >= 72 && counts.total > 0;

  switch (run.status) {
    case "scouting":
      return [{ text: "scouting codebase…", tone: "muted" }];

    case "contract_review": {
      const taskHint =
        typeof snapshot.draftTaskCount === "number" &&
        snapshot.draftTaskCount > 0
          ? ` (${pluralize(snapshot.draftTaskCount, "task")})`
          : "";
      return [
        { text: `plan ready${taskHint}`, tone: "warning" },
        { text: " — /troop to review", tone: "muted" },
      ];
    }

    case "running": {
      const groups: StyledSegment[][] = [];
      if (counts.total > 0) {
        const progressGroup: StyledSegment[] = [];
        if (showBar) {
          progressGroup.push(
            ...buildProgressBarSegments(counts.integrated, counts.total),
            { text: " " },
          );
        }
        progressGroup.push({
          text: `${counts.integrated}/${counts.total}`,
          tone: "text",
        });
        groups.push(progressGroup);
      }
      const activePhase = resolveActivePhaseSummary(tasks);
      if (activePhase) {
        groups.push([{ text: activePhase, tone: "accent" }]);
      }
      if (activeWorkers > 0) {
        groups.push([{ text: `${activeWorkers} active`, tone: "muted" }]);
      }
      if (verifyingCount > 0) {
        groups.push([{ text: `${verifyingCount} verifying`, tone: "accent" }]);
      }
      if (
        activeWorkers === 0 &&
        verifyingCount === 0 &&
        mergeQueueDepth > 0
      ) {
        groups.push([{ text: `${mergeQueueDepth} queued`, tone: "muted" }]);
      }
      if (counts.failed > 0) {
        groups.push([{ text: `${counts.failed} failed`, tone: "error" }]);
      }
      if (counts.blocked > 0) {
        groups.push([{ text: `${counts.blocked} blocked`, tone: "warning" }]);
      }
      if (pendingBlockers > 0) {
        groups.push([
          { text: pluralize(pendingBlockers, "blocker"), tone: "warning" },
        ]);
      }
      if (pendingProposals > 0 && run.config.proposalPolicy !== "auto_admit") {
        groups.push([
          { text: pluralize(pendingProposals, "proposal"), tone: "warning" },
        ]);
      }
      if (run.contractVersion > 1) {
        groups.push([{ text: `v${run.contractVersion}`, tone: "dim" }]);
      }
      if (costText) {
        groups.push([{ text: costText, tone: "dim" }]);
      }
      return joinWithDot(groups);
    }

    case "verifying_final": {
      const groups: StyledSegment[][] = [];
      if (counts.total > 0) {
        const progressGroup: StyledSegment[] = [];
        if (showBar) {
          progressGroup.push(
            ...buildProgressBarSegments(counts.integrated, counts.total),
            { text: " " },
          );
        }
        progressGroup.push({
          text: `${counts.integrated}/${counts.total}`,
          tone: "text",
        });
        groups.push(progressGroup);
      }
      groups.push([{ text: "final verification…", tone: "accent" }]);
      if (costText) {
        groups.push([{ text: costText, tone: "dim" }]);
      }
      return joinWithDot(groups);
    }

    case "paused": {
      const label = shortPauseLabel(run.pauseReason);
      const pausePrefix = label === "paused" ? "paused" : `paused: ${label}`;
      const groups: StyledSegment[][] = [
        [{ text: pausePrefix, tone: "warning" }],
      ];
      if (counts.total > 0) {
        groups.push([
          { text: `${counts.integrated}/${counts.total}`, tone: "muted" },
        ]);
      }
      if (activeWorkers > 0) {
        groups.push([{ text: `${activeWorkers} draining`, tone: "muted" }]);
      }
      if (counts.failed > 0) {
        groups.push([{ text: `${counts.failed} failed`, tone: "error" }]);
      }
      if (run.contractVersion > 1) {
        groups.push([{ text: `v${run.contractVersion}`, tone: "dim" }]);
      }
      if (costText) {
        groups.push([{ text: costText, tone: "dim" }]);
      }
      return joinWithDot(groups);
    }

    case "completed": {
      const ratio = counts.total > 0 ? `${counts.integrated}/${counts.total}` : "";
      const ratioPrefix = ratio ? `${ratio} ` : "";
      if (landing?.status === "applied") {
        const groups: StyledSegment[][] = [
          [{ text: `${ratioPrefix}landed`, tone: "success" }],
          [
            {
              text: "/troop undo",
              tone: "muted",
            },
          ],
        ];
        return joinWithDot(groups);
      }
      if (landing?.status === "fallback_branch") {
        const branch = sanitizeInline(
          landing.branchName ?? run.integrationBranch,
        );
        const groups: StyledSegment[][] = [
          [{ text: `${ratioPrefix}on ${branch}`, tone: "warning" }],
          [{ text: "/troop diff or ask in chat", tone: "muted" }],
        ];
        return joinWithDot(groups);
      }
      if (landing?.status === "failed") {
        const groups: StyledSegment[][] = [
          [{ text: `${ratioPrefix}auto-apply failed`, tone: "error" }],
          [{ text: "/troop diff or ask in chat", tone: "muted" }],
        ];
        return joinWithDot(groups);
      }
      if (landing?.status === "skipped") {
        const branch = sanitizeInline(
          landing.branchName ?? run.integrationBranch,
        );
        const groups: StyledSegment[][] = [
          [{ text: `${ratioPrefix}ready on ${branch}`, tone: "warning" }],
          [{ text: "/troop diff or ask in chat", tone: "muted" }],
        ];
        return joinWithDot(groups);
      }
      if (landing?.status === "undone") {
        const groups: StyledSegment[][] = [
          [{ text: "reverted", tone: "muted" }],
        ];
        return joinWithDot(groups);
      }
      const groups: StyledSegment[][] = [
        [{ text: `${ratioPrefix}done`, tone: "success" }],
        [
          {
            text: "/troop diff",
            tone: "muted",
          },
        ],
      ];
      return joinWithDot(groups);
    }

    case "failed": {
      const groups: StyledSegment[][] = [[{ text: "failed", tone: "error" }]];
      if (counts.total > 0) {
        groups.push([
          { text: `${counts.integrated}/${counts.total}`, tone: "muted" },
        ]);
      }
      if (counts.failed > 0) {
        groups.push([{ text: `${counts.failed} failed`, tone: "error" }]);
      }
      if (costText) {
        groups.push([{ text: costText, tone: "dim" }]);
      }
      return joinWithDot(groups);
    }

    case "aborted":
    default:
      return [];
  }
}

interface ActiveAgentRow {
  kind: "worker" | "verifier";
  taskId: string;
  taskTitle?: string;
  phase?: string;
  action: string;
  attempt?: number;
  elapsed?: string;
  stalled?: boolean;
}

function resolveActivePhaseSummary(tasks: readonly TaskNode[]): string | undefined {
  const phaseOrder: string[] = [];
  const phaseTasks = new Map<string, TaskNode[]>();
  for (const t of tasks) {
    const label = t.phase?.trim();
    if (!label) continue;
    let bucket = phaseTasks.get(label);
    if (!bucket) {
      bucket = [];
      phaseTasks.set(label, bucket);
      phaseOrder.push(label);
    }
    bucket.push(t);
  }
  if (phaseOrder.length === 0) return undefined;

  const activePhase =
    phaseOrder.find((p) =>
      phaseTasks
        .get(p)!
        .some(
          (t) =>
            t.status === "running" ||
            t.status === "verifying" ||
            t.status === "queued_for_merge",
        ),
    ) ??
    phaseOrder.find((p) =>
      phaseTasks.get(p)!.some((t) => t.status !== "integrated" && t.status !== "skipped"),
    ) ??
    phaseOrder[phaseOrder.length - 1]!;

  const clean = clipText(activePhase, 22);
  return `[${clean}]`;
}

interface AttentionRow {
  kind: "attention";
  glyph: "⚠" | "✗";
  tone: "warning" | "error";
  text: string;
}

interface OverflowRow {
  kind: "overflow";
  count: number;
  shown: number;
}

type TreeRow = ActiveAgentRow | AttentionRow | OverflowRow;

const TASK_SCOPED_PAUSE_REASONS = new Set<PauseReason>([
  "task_failed",
  "verifier_error",
  "verifier_escalation",
  "setup_required",
]);

function agentOverflowPriority(row: ActiveAgentRow): number {
  if (row.kind === "worker" && row.stalled) return 0;
  if (row.kind === "verifier") return 1;
  return 2;
}

export function sliceActiveAgentsForBudget(
  activeAgents: readonly ActiveAgentRow[],
  agentBudget: number,
): TreeRow[] {
  if (agentBudget <= 0 || activeAgents.length === 0) {
    return [];
  }
  if (activeAgents.length <= agentBudget) {
    return [...activeAgents];
  }
  const prioritized = [...activeAgents].sort(
    (a, b) => agentOverflowPriority(a) - agentOverflowPriority(b),
  );
  if (agentBudget === 1) {
    return [{ kind: "overflow", count: prioritized.length, shown: 0 }];
  }
  const shown = agentBudget - 1;
  return [
    ...prioritized.slice(0, shown),
    { kind: "overflow", count: prioritized.length - shown, shown },
  ];
}

function collectActiveAgentRows(
  snapshot: TroopStatusSnapshotLike,
  nowMs: number,
): { rows: ActiveAgentRow[]; verifyingCount: number; hasStalled: boolean } {
  const { tasks, activeWorkerActivities } = snapshot;
  const taskMap = new Map<string, TaskNode>();
  for (const t of tasks) {
    taskMap.set(t.id, t);
  }

  // Collect verifying task IDs first so verifying tasks are never duplicated as workers.
  const seenVerifying = new Set<string>();
  const verifierRows: ActiveAgentRow[] = [];
  const pushVerifying = (taskId: string) => {
    if (seenVerifying.has(taskId)) return;
    seenVerifying.add(taskId);
    const task = taskMap.get(taskId);
    verifierRows.push({
      kind: "verifier",
      taskId: sanitizeInline(taskId),
      taskTitle: task?.title ? sanitizeInline(task.title) : undefined,
      phase: task?.phase?.trim() ? sanitizeInline(task.phase) : undefined,
      action: "verifying…",
    });
  };

  if (snapshot.activeVerifyingTaskId) {
    pushVerifying(snapshot.activeVerifyingTaskId);
  }
  for (const t of tasks) {
    if (t.status === "verifying") {
      pushVerifying(t.id);
    }
  }

  const workerRows: ActiveAgentRow[] = [];
  const seenWorkers = new Set<string>();
  let hasStalled = false;

  const pushActivity = (act: ActiveWorkerActivity) => {
    if (seenVerifying.has(act.taskId) || seenWorkers.has(act.taskId)) return;
    const task = taskMap.get(act.taskId);
    // Ignore stale activity entries for tasks that are no longer running.
    if (task && task.status !== "running") return;
    seenWorkers.add(act.taskId);
    if (act.stalled) hasStalled = true;
    const cleanAction = act.currentAction
      ? sanitizeInline(act.currentAction)
      : "";
    const cleanRecent = act.recentOutput ? sanitizeInline(act.recentOutput) : "";
    const action = cleanAction || cleanRecent || "working…";
    workerRows.push({
      kind: "worker",
      taskId: sanitizeInline(act.taskId),
      taskTitle: task?.title ? sanitizeInline(task.title) : undefined,
      phase: task?.phase?.trim() ? sanitizeInline(task.phase) : undefined,
      action,
      attempt: act.attempt,
      elapsed: formatElapsed(act.startedAt, nowMs),
      stalled: act.stalled,
    });
  };

  if (activeWorkerActivities) {
    for (const t of tasks) {
      if (t.status === "running" && activeWorkerActivities[t.id]) {
        pushActivity(activeWorkerActivities[t.id]);
      }
    }
    for (const act of Object.values(activeWorkerActivities)) {
      pushActivity(act);
    }
  }

  // Fallback for running tasks before their first activity heartbeat arrives.
  for (const t of tasks) {
    if (
      t.status === "running" &&
      !seenWorkers.has(t.id) &&
      !seenVerifying.has(t.id)
    ) {
      seenWorkers.add(t.id);
      const lastAttempt = t.attempts[t.attempts.length - 1];
      workerRows.push({
        kind: "worker",
        taskId: sanitizeInline(t.id),
        taskTitle: t.title ? sanitizeInline(t.title) : undefined,
        phase: t.phase?.trim() ? sanitizeInline(t.phase) : undefined,
        action: "starting…",
        attempt: lastAttempt?.attempt,
        elapsed: lastAttempt?.startedAt
          ? formatElapsed(lastAttempt.startedAt, nowMs)
          : undefined,
      });
    }
  }

  return {
    rows: [...workerRows, ...verifierRows],
    verifyingCount: seenVerifying.size,
    hasStalled,
  };
}

function buildTreeRows(
  snapshot: TroopStatusSnapshotLike,
  activeAgents: readonly ActiveAgentRow[],
): TreeRow[] {
  const { run, tasks } = snapshot;

  if (run.status === "running") {
    const attention: AttentionRow[] = [];
    const pendingBlockers = snapshot.pendingContractBlockersCount ?? 0;
    const pendingProposals = snapshot.pendingProposalsCount ?? 0;

    if (pendingBlockers > 0) {
      attention.push({
        kind: "attention",
        glyph: "⚠",
        tone: "warning",
        text: `${pluralize(pendingBlockers, "contract blocker")} — review via troop_update`,
      });
    }
    if (pendingProposals > 0 && run.config.proposalPolicy !== "auto_admit") {
      attention.push({
        kind: "attention",
        glyph: "⚠",
        tone: "warning",
        text: `${pluralize(pendingProposals, "pending proposal")} — review via troop_update`,
      });
    }

    const cappedAttention = attention.slice(0, MAX_TREE_ROWS);
    const agentBudget = Math.max(0, MAX_TREE_ROWS - cappedAttention.length);
    const visibleAgents = sliceActiveAgentsForBudget(activeAgents, agentBudget);

    return [...visibleAgents, ...cappedAttention];
  }

  if (run.status === "paused") {
    const rows: TreeRow[] = [
      {
        kind: "attention",
        glyph: "⚠",
        tone: "warning",
        text: buildPauseAttentionText(snapshot),
      },
    ];
    const diag = snapshot.lastDiagnostic
      ? sanitizeInline(snapshot.lastDiagnostic)
      : "";
    if (diag) {
      const isTaskScoped =
        run.pauseReason !== undefined &&
        TASK_SCOPED_PAUSE_REASONS.has(run.pauseReason);
      const target = isTaskScoped
        ? tasks.find((t) => t.status === "failed" || t.status === "blocked")
        : undefined;
      const cleanId = target ? sanitizeInline(target.id) : "";
      const prefix = cleanId ? `${cleanId} — ` : "";
      const suffix = cleanId ? ` (/troop status ${cleanId})` : "";
      rows.push({
        kind: "attention",
        glyph: "✗",
        tone: "error",
        text: `${prefix}${diag}${suffix}`,
      });
    }
    if (activeAgents.length > 0) {
      const agentBudget = Math.max(0, MAX_TREE_ROWS - rows.length);
      rows.push(...sliceActiveAgentsForBudget(activeAgents, agentBudget));
    }
    return rows;
  }

  if (run.status === "failed") {
    const failedTasks = tasks.filter((t) => t.status === "failed");
    const diag = snapshot.lastDiagnostic
      ? sanitizeInline(snapshot.lastDiagnostic)
      : "";
    if (diag) {
      const firstFailed = failedTasks[0];
      const cleanId = firstFailed ? sanitizeInline(firstFailed.id) : "";
      const cleanTitle = firstFailed?.title
        ? clipText(firstFailed.title, 24)
        : "";
      const prefix = cleanId
        ? `${cleanId}${cleanTitle ? ` · ${cleanTitle}` : ""} — `
        : "";
      const suffix = cleanId
        ? ` (/troop status ${cleanId})`
        : " (/troop status)";
      return [
        {
          kind: "attention",
          glyph: "✗",
          tone: "error",
          text: `${prefix}${diag}${suffix}`,
        },
      ];
    }
    if (failedTasks.length > 0) {
      return failedTasks.slice(0, 2).map((t) => {
        const cleanId = sanitizeInline(t.id);
        const cleanTitle = t.title ? clipText(t.title, 28) : "";
        return {
          kind: "attention" as const,
          glyph: "✗" as const,
          tone: "error" as const,
          text: `${cleanId}${cleanTitle ? ` · ${cleanTitle}` : ""} failed — /troop status ${cleanId}`,
        };
      });
    }
    return [
      {
        kind: "attention",
        glyph: "✗",
        tone: "error",
        text: "Run failed — /troop status for details",
      },
    ];
  }

  // scouting, contract_review, verifying_final, completed -> calm 1-line bar
  return [];
}

function renderActiveAgentTreeLine(
  row: ActiveAgentRow,
  isLast: boolean,
  width: number,
  theme: MinimalWidgetThemeLike | undefined,
): string {
  const connector = isLast ? " └─ " : " ├─ ";
  const glyph =
    row.kind === "verifier" ? "◆" : row.stalled ? "⚠" : "●";
  const glyphTone: WidgetThemeTone =
    row.kind === "verifier"
      ? "accent"
      : row.stalled
        ? "warning"
        : "accent";

  // Available width after ` ├─ ● ` (6 cols)
  const contentWidth = Math.max(0, width - 6);

  const attemptText =
    row.attempt !== undefined && row.attempt > 1 ? ` #${row.attempt}` : "";

  const cleanTaskId = sanitizeInline(row.taskId);
  const rolePrefix =
    row.kind === "verifier"
      ? `${formatShortRoleLabel("troop-verifier")} `
      : "";
  const showTitle =
    width >= 96 && Boolean(row.taskTitle && row.taskTitle.trim().length > 0);
  const titleBudget = Math.min(24, Math.max(10, Math.floor(contentWidth * 0.25)));
  const phasePrefix =
    width >= 104 && row.phase ? `[${clipText(row.phase, 16)}] ` : "";
  const titlePart = showTitle
    ? ` · ${clipText(row.taskTitle ?? "", titleBudget)}`
    : "";
  const labelPlain = `${rolePrefix}${phasePrefix}${cleanTaskId}${titlePart}`;

  // Trailing meta (stalled tag + elapsed time)
  const trailingSegments: StyledSegment[] = [];
  let trailingWidth = 0;
  if (row.stalled) {
    trailingSegments.push({ text: "[stalled?]", tone: "warning" });
    trailingWidth += visibleWidth("[stalled?]");
  }
  if (row.elapsed) {
    if (trailingSegments.length > 0) {
      trailingSegments.push({ text: " ", separator: true });
      trailingWidth += 1;
    }
    trailingSegments.push({ text: row.elapsed, tone: "dim" });
    trailingWidth += visibleWidth(row.elapsed);
  }

  const labelTotalWidth =
    visibleWidth(labelPlain) + visibleWidth(attemptText);
  const minActionGap = 2;
  const trailingGap = trailingWidth > 0 ? 2 : 0;
  const actionBudget =
    contentWidth - labelTotalWidth - minActionGap - trailingGap - trailingWidth;

  const segments: StyledSegment[] = [
    { text: connector, tone: "borderMuted" },
    { text: glyph, tone: glyphTone },
    { text: " " },
    { text: labelPlain, tone: "text" },
  ];

  if (attemptText) {
    segments.push({ text: attemptText, tone: "dim" });
  }

  const clippedAction =
    actionBudget >= 6 ? clipText(row.action, actionBudget) : "";
  if (clippedAction.length > 0) {
    segments.push({ text: "  ", separator: true });
    segments.push({ text: clippedAction, tone: "muted" });
    if (trailingWidth > 0) {
      const usedSoFar =
        labelTotalWidth + minActionGap + visibleWidth(clippedAction);
      const pad = Math.max(2, contentWidth - usedSoFar - trailingWidth);
      segments.push({ text: " ".repeat(pad), separator: true });
      segments.push(...trailingSegments);
    }
  } else if (
    trailingWidth > 0 &&
    contentWidth - labelTotalWidth - 2 >= trailingWidth
  ) {
    const pad = Math.max(2, contentWidth - labelTotalWidth - trailingWidth);
    segments.push({ text: " ".repeat(pad), separator: true });
    segments.push(...trailingSegments);
  }

  return renderSegmentsClamped(segments, width, theme);
}

function renderTreeRowLine(
  row: TreeRow,
  isLast: boolean,
  width: number,
  theme: MinimalWidgetThemeLike | undefined,
): string {
  switch (row.kind) {
    case "worker":
    case "verifier":
      return renderActiveAgentTreeLine(row, isLast, width, theme);

    case "overflow": {
      const connector = isLast ? " └─ " : " ├─ ";
      const label =
        row.shown === 0
          ? `… ${row.count} active`
          : `… +${row.count} more active`;
      return renderSegmentsClamped(
        [
          { text: connector, tone: "borderMuted" },
          { text: label, tone: "dim" },
        ],
        width,
        theme,
      );
    }

    case "attention": {
      const connector = isLast ? " └─ " : " ├─ ";
      const textBudget = Math.max(0, width - 6);
      const clipped = clipText(row.text, textBudget);
      return renderSegmentsClamped(
        [
          { text: connector, tone: "borderMuted" },
          { text: row.glyph, tone: row.tone },
          { text: " " },
          { text: clipped, tone: row.tone },
        ],
        width,
        theme,
      );
    }
  }
}

export function renderTroopWidgetLines(
  snapshot: TroopStatusSnapshotLike | null,
  opts?: TroopWidgetRenderOptions,
): string[] {
  if (!snapshot || snapshot.run.status === "aborted") {
    return [];
  }

  const rawWidth = opts?.width ?? DEFAULT_WIDTH;
  if (!Number.isFinite(rawWidth)) {
    return [];
  }
  const width = Math.floor(rawWidth);
  if (width <= 0) {
    return [];
  }

  const theme = opts?.theme;
  const nowMs = opts?.nowMs ?? Date.now();
  const landing = opts?.landing;
  const includeDivider = opts?.includeDivider !== false;

  const { rows: activeAgents, verifyingCount, hasStalled } =
    collectActiveAgentRows(snapshot, nowMs);

  const dotTone = resolveDotTone(snapshot, landing, hasStalled);
  const summarySegments = buildSummarySegments(
    snapshot,
    landing,
    width,
    verifyingCount,
  );
  const summaryWidth = summarySegments.reduce(
    (acc, s) => acc + visibleWidth(s.text),
    0,
  );

  // Prefix ` ● Troop(` (9) + `)` (1) + `  ` (2) = 12 cols around goal text.
  const goalWrapperCols = 12;
  const minGoalCols = Math.min(10, Math.max(1, width - 10));
  const maxGoalCols = Math.min(44, Math.max(minGoalCols, Math.floor(width * 0.4)));
  const availableForGoal = Math.max(
    minGoalCols,
    Math.min(maxGoalCols, width - goalWrapperCols - summaryWidth),
  );
  const goalRaw = sanitizeInline(snapshot.run.goal || snapshot.run.id);
  const clippedGoal = clipText(goalRaw, availableForGoal);

  const rootSegments: StyledSegment[] = [
    { text: " " },
    { text: "●", tone: dotTone },
    { text: " " },
    { text: `Troop(${clippedGoal})`, bold: true },
  ];
  if (summarySegments.length > 0) {
    rootSegments.push({ text: "  ", separator: true });
    rootSegments.push(...summarySegments);
  }

  const lines: string[] = [
    renderSegmentsClamped(rootSegments, width, theme),
  ];

  const treeRows = buildTreeRows(snapshot, activeAgents);
  for (let i = 0; i < treeRows.length; i++) {
    lines.push(
      renderTreeRowLine(treeRows[i], i === treeRows.length - 1, width, theme),
    );
  }

  if (includeDivider) {
    lines.push(styleFg(theme, "borderMuted", "─".repeat(width)));
  }

  return lines;
}

export function createTroopWidgetFactory(
  snapshot: TroopStatusSnapshotLike,
  opts?: Omit<TroopWidgetRenderOptions, "width" | "theme">,
): TroopWidgetFactory {
  return (_tui, theme) => ({
    render(width: number): string[] {
      return renderTroopWidgetLines(snapshot, {
        ...opts,
        nowMs: opts?.nowMs ?? Date.now(),
        width,
        theme,
      });
    },
    invalidate(): void {
      // Stateless per snapshot; pi calls render(width) on resize/redraw.
    },
  });
}
