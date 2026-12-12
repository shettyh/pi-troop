import type { TroopStatusSnapshotLike } from "../cli-format.ts";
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
  // Strip ANSI escape sequences and collapse whitespace to a single space.
  return raw
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function clipText(raw: string, maxCols: number): string {
  const clean = sanitizeInline(raw);
  const limit = Math.max(0, Math.floor(maxCols));
  if (limit === 0) return "";
  if (clean.length <= limit) return clean;
  if (limit === 1) return "…";
  const budget = limit - 1;
  const slice = clean.slice(0, budget);
  const lastSpace = slice.lastIndexOf(" ");
  if (lastSpace > Math.floor(budget * 0.65)) {
    return `${slice.slice(0, lastSpace).trimEnd()}…`;
  }
  return `${slice.trimEnd()}…`;
}

function renderSegmentsClamped(
  segments: readonly StyledSegment[],
  maxWidth: number,
  theme: MinimalWidgetThemeLike | undefined,
): string {
  const limit = Math.max(1, Math.floor(maxWidth));
  let used = 0;
  const parts: string[] = [];

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (!seg.text) continue;
    const remaining = limit - used;
    if (remaining <= 0) break;

    if (seg.text.length <= remaining) {
      parts.push(renderSegment(seg, theme));
      used += seg.text.length;
    } else {
      const clipped =
        remaining === 1
          ? "…"
          : `${seg.text.slice(0, remaining - 1).trimEnd()}…`;
      parts.push(renderSegment({ ...seg, text: clipped }, theme));
      used = limit;
      break;
    }
  }

  return parts.join("");
}

function pluralize(
  count: number,
  singular: string,
  plural = `${singular}s`,
): string {
  return `${count} ${count === 1 ? singular : plural}`;
}

function formatUsd(cost: number): string {
  if (!Number.isFinite(cost) || cost <= 0) return "";
  if (cost < 0.01) return `$${cost.toFixed(4)}`;
  return `$${cost.toFixed(2)}`;
}

function formatDurationMs(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  if (totalSec < 60) return `${totalSec}s`;
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  if (mins < 60) return `${mins}m${String(secs).padStart(2, "0")}s`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  return `${hours}h${String(remMins).padStart(2, "0")}m`;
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
  verifying: number;
} {
  let integrated = 0;
  let failed = 0;
  let blocked = 0;
  let verifying = 0;
  for (const t of tasks) {
    if (t.status === "integrated") integrated++;
    else if (t.status === "failed") failed++;
    else if (t.status === "blocked") blocked++;
    else if (t.status === "verifying") verifying++;
  }
  return { total: tasks.length, integrated, failed, blocked, verifying };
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
      return "budget limit reached — /troop resume or ask in chat to raise it";
    case "spawn_ceiling":
      return "spawn ceiling reached — /troop resume --max-spawns <n> or ask in chat";
    case "setup_required":
      return 'worktree setup required — /troop resume --worktree-setup "<cmd>"';
    case "proposal_review":
      return `${pluralize(Math.max(1, pendingProposals), "pending proposal")} — /troop proposals or ask in chat`;
    case "contract_amendment":
      return `${pluralize(Math.max(1, pendingBlockers), "contract blocker")} — /troop amend or ask in chat`;
    case "task_failed":
      return "task failed — /troop status or ask in chat to retry/skip";
    case "verifier_error":
    case "verifier_escalation":
      return "verifier requires attention — /troop status or ask in chat";
    case "final_verify_failed":
      return "final verification failed — /troop status or ask in chat";
    case "recovered":
      return "recovered after reload — /troop resume to continue";
    case "user":
    default:
      return "paused — /troop resume or ask in chat";
  }
}

function joinWithDot(groups: StyledSegment[][]): StyledSegment[] {
  const out: StyledSegment[] = [];
  for (let i = 0; i < groups.length; i++) {
    const group = groups[i];
    if (group.length === 0) continue;
    if (out.length > 0) {
      out.push({ text: " · ", tone: "dim" });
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
    case "running":
      if (
        hasStalledWorker ||
        pendingBlockers > 0 ||
        pendingProposals > 0 ||
        counts.failed > 0
      ) {
        return "warning";
      }
      return "accent";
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
  const costText = formatUsd(run.budget.estimatedCostUsd);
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
      if (pendingProposals > 0) {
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
              text: "ready for follow-ups (/troop undo · /troop stop)",
              tone: "muted",
            },
          ],
        ];
        return joinWithDot(groups);
      }
      if (landing?.status === "fallback_branch") {
        const branch = landing.branchName ?? run.integrationBranch;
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
        const branch = landing.branchName ?? run.integrationBranch;
        const groups: StyledSegment[][] = [
          [{ text: `${ratioPrefix}ready on ${branch}`, tone: "warning" }],
          [{ text: "/troop diff or ask in chat", tone: "muted" }],
        ];
        return joinWithDot(groups);
      }
      if (landing?.status === "undone") {
        const groups: StyledSegment[][] = [
          [{ text: "reverted", tone: "muted" }],
          [{ text: "ready for follow-ups (/troop stop)", tone: "muted" }],
        ];
        return joinWithDot(groups);
      }
      const groups: StyledSegment[][] = [
        [{ text: `${ratioPrefix}done`, tone: "success" }],
        [
          {
            text: "ready for follow-ups (/troop diff · /troop stop)",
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
  action: string;
  attempt?: number;
  elapsed?: string;
  stalled?: boolean;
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
}

type TreeRow = ActiveAgentRow | AttentionRow | OverflowRow;

function collectActiveAgentRows(
  snapshot: TroopStatusSnapshotLike,
  nowMs: number,
): { rows: ActiveAgentRow[]; verifyingCount: number; hasStalled: boolean } {
  const { tasks, activeWorkerActivities } = snapshot;
  const taskMap = new Map<string, TaskNode>();
  for (const t of tasks) {
    taskMap.set(t.id, t);
  }

  const rows: ActiveAgentRow[] = [];
  const seenWorkers = new Set<string>();
  let hasStalled = false;

  const pushActivity = (act: ActiveWorkerActivity) => {
    if (seenWorkers.has(act.taskId)) return;
    seenWorkers.add(act.taskId);
    if (act.stalled) hasStalled = true;
    const task = taskMap.get(act.taskId);
    const action = act.currentAction?.trim()
      ? act.currentAction
      : act.recentOutput?.trim()
        ? act.recentOutput
        : "working…";
    rows.push({
      kind: "worker",
      taskId: act.taskId,
      taskTitle: task?.title,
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
    if (t.status === "running" && !seenWorkers.has(t.id)) {
      seenWorkers.add(t.id);
      const lastAttempt = t.attempts[t.attempts.length - 1];
      rows.push({
        kind: "worker",
        taskId: t.id,
        taskTitle: t.title,
        action: "starting…",
        attempt: lastAttempt?.attempt,
        elapsed: lastAttempt?.startedAt
          ? formatElapsed(lastAttempt.startedAt, nowMs)
          : undefined,
      });
    }
  }

  const seenVerifying = new Set<string>();
  const pushVerifying = (taskId: string) => {
    if (seenVerifying.has(taskId)) return;
    seenVerifying.add(taskId);
    const task = taskMap.get(taskId);
    rows.push({
      kind: "verifier",
      taskId,
      taskTitle: task?.title,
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

  return { rows, verifyingCount: seenVerifying.size, hasStalled };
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
        text: `${pluralize(pendingBlockers, "contract blocker")} — /troop amend or ask in chat`,
      });
    }
    if (pendingProposals > 0) {
      attention.push({
        kind: "attention",
        glyph: "⚠",
        tone: "warning",
        text: `${pluralize(pendingProposals, "pending proposal")} — /troop proposals or ask in chat`,
      });
    }

    const agentBudget = Math.max(0, MAX_TREE_ROWS - attention.length);
    let visibleAgents: TreeRow[];
    if (activeAgents.length <= agentBudget) {
      visibleAgents = [...activeAgents];
    } else if (agentBudget <= 1) {
      visibleAgents = [{ kind: "overflow", count: activeAgents.length }];
    } else {
      const shown = agentBudget - 1;
      visibleAgents = [
        ...activeAgents.slice(0, shown),
        { kind: "overflow", count: activeAgents.length - shown },
      ];
    }

    return [...visibleAgents, ...attention];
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
    const diag = snapshot.lastDiagnostic?.trim();
    if (diag) {
      const target = tasks.find(
        (t) => t.status === "failed" || t.status === "blocked",
      );
      const prefix = target ? `${target.id} — ` : "";
      const suffix = target ? ` (/troop status ${target.id})` : "";
      rows.push({
        kind: "attention",
        glyph: "✗",
        tone: "error",
        text: `${prefix}${sanitizeInline(diag)}${suffix}`,
      });
    }
    return rows;
  }

  if (run.status === "failed") {
    const failedTasks = tasks.filter((t) => t.status === "failed");
    const diag = snapshot.lastDiagnostic?.trim();
    if (diag) {
      const firstFailed = failedTasks[0];
      const prefix = firstFailed
        ? `${firstFailed.id}${firstFailed.title ? ` · ${clipText(firstFailed.title, 24)}` : ""} — `
        : "";
      const suffix = firstFailed
        ? ` (/troop status ${firstFailed.id})`
        : " (/troop status)";
      return [
        {
          kind: "attention",
          glyph: "✗",
          tone: "error",
          text: `${prefix}${sanitizeInline(diag)}${suffix}`,
        },
      ];
    }
    if (failedTasks.length > 0) {
      return failedTasks.slice(0, 2).map((t) => ({
        kind: "attention" as const,
        glyph: "✗" as const,
        tone: "error" as const,
        text: `${t.id}${t.title ? ` · ${clipText(t.title, 28)}` : ""} failed — /troop status ${t.id}`,
      }));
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
  const contentWidth = Math.max(8, width - 6);

  const attemptText =
    row.attempt !== undefined && row.attempt > 1 ? ` #${row.attempt}` : "";

  const showTitle =
    width >= 96 && Boolean(row.taskTitle && row.taskTitle.trim().length > 0);
  const titleBudget = Math.min(24, Math.max(10, Math.floor(contentWidth * 0.25)));
  const titlePart = showTitle
    ? ` · ${clipText(row.taskTitle ?? "", titleBudget)}`
    : "";
  const labelPlain = `${row.taskId}${titlePart}`;

  // Trailing meta (stalled tag + elapsed time)
  const trailingSegments: StyledSegment[] = [];
  let trailingWidth = 0;
  if (row.stalled) {
    trailingSegments.push({ text: "[stalled?]", tone: "warning" });
    trailingWidth += "[stalled?]".length;
  }
  if (row.elapsed) {
    if (trailingSegments.length > 0) {
      trailingSegments.push({ text: " " });
      trailingWidth += 1;
    }
    trailingSegments.push({ text: row.elapsed, tone: "dim" });
    trailingWidth += row.elapsed.length;
  }

  const labelTotalLen = labelPlain.length + attemptText.length;
  const minActionGap = 2;
  const trailingGap = trailingWidth > 0 ? 2 : 0;
  const actionBudget =
    contentWidth - labelTotalLen - minActionGap - trailingGap - trailingWidth;

  const segments: StyledSegment[] = [
    { text: connector, tone: "borderMuted" },
    { text: glyph, tone: glyphTone },
    { text: " " },
    { text: labelPlain, tone: "text" },
  ];

  if (attemptText) {
    segments.push({ text: attemptText, tone: "dim" });
  }

  if (actionBudget >= 6) {
    const clippedAction = clipText(row.action, actionBudget);
    segments.push({ text: "  " });
    segments.push({ text: clippedAction, tone: "muted" });
    if (trailingWidth > 0) {
      const usedSoFar =
        labelTotalLen + minActionGap + clippedAction.length;
      const pad = Math.max(2, contentWidth - usedSoFar - trailingWidth);
      segments.push({ text: " ".repeat(pad) });
      segments.push(...trailingSegments);
    }
  } else if (trailingWidth > 0 && contentWidth - labelTotalLen - 2 >= trailingWidth) {
    const pad = Math.max(2, contentWidth - labelTotalLen - trailingWidth);
    segments.push({ text: " ".repeat(pad) });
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
      return renderSegmentsClamped(
        [
          { text: connector, tone: "borderMuted" },
          { text: `… +${row.count} more active`, tone: "dim" },
        ],
        width,
        theme,
      );
    }

    case "attention": {
      const connector = isLast ? " └─ " : " ├─ ";
      const textBudget = Math.max(8, width - 6);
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

  const width = Math.max(24, Math.floor(opts?.width ?? DEFAULT_WIDTH));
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
    (acc, s) => acc + s.text.length,
    0,
  );

  // Prefix ` ● Troop(` (9) + `)` (1) + `  ` (2) = 12 cols around goal text.
  const goalWrapperCols = 12;
  const maxGoalCols = Math.min(44, Math.max(10, Math.floor(width * 0.4)));
  const availableForGoal = Math.max(
    10,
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
    rootSegments.push({ text: "  " });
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
  const capturedNowMs = opts?.nowMs ?? Date.now();
  return (_tui, theme) => ({
    render(width: number): string[] {
      return renderTroopWidgetLines(snapshot, {
        ...opts,
        nowMs: capturedNowMs,
        width,
        theme,
      });
    },
    invalidate(): void {
      // Stateless per snapshot; pi calls render(width) on resize/redraw.
    },
  });
}
