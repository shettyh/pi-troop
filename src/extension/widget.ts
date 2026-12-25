import {
  type Component,
  type Focusable,
  type TUI,
  type TuiMouseEvent,
  type TuiMouseEventResult,
  decodePrintableKey,
  isKeyRelease,
  matchesKey,
  replaceControlCharacters,
  sliceByColumn,
  stripTerminalSequences,
  visibleWidth,
} from "@earendil-works/pi-tui";
import {
  countTasksByStatus,
  extractTaskFailureReason,
  pluralize,
  type TroopStatusSnapshotLike,
} from "../cli-format.ts";
import {
  formatAdvisorModeLabel,
  formatModelThinkingLabel,
  resolveTaskRoutingInfo,
} from "../cli/format.ts";
import { formatDurationMs, formatUsd } from "../format-utils.ts";
import { formatShortRoleLabel } from "../task-lookup.ts";
import type {
  ActiveVerifierActivity,
  ActiveWorkerActivity,
  AdvisorConsultationMode,
  PauseReason,
  TaskNode,
  WorkerTier,
} from "../types.ts";
import type { AgentStreamMeta } from "./agent-stream-store.ts";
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
  scouts?: readonly AgentStreamMeta[];
  advisors?: readonly AgentStreamMeta[];
  nowMs?: number;
  includeDivider?: boolean;
  showTreeHint?: boolean;
}

const DEFAULT_WIDTH = 100;
const MAX_TREE_ROWS = 5;
const MAX_EXPANDED_ROWS = 12;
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

export function styleFg(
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

export function styleBold(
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

function formatElapsed(startedAt: string, nowMs: number): string | undefined {
  const startMs = Date.parse(startedAt);
  if (!Number.isFinite(startMs)) return undefined;
  return formatDurationMs(Math.max(0, nowMs - startMs));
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

function isAutonomousTriagePause(snapshot: TroopStatusSnapshotLike): boolean {
  return (
    snapshot.run.status === "paused" &&
    snapshot.triageContext?.humanDecisionRequired === false
  );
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
      return "worktree setup required — fix repo dependencies & resume, or /troop stop";
    case "proposal_review":
      return `${pluralize(Math.max(1, pendingProposals), "pending proposal")} — ask Pi to review in chat`;
    case "contract_amendment":
      return `${pluralize(Math.max(1, pendingBlockers), "contract blocker")} — ask Pi to review & amend in chat`;
    case "task_failed":
      return "task failed — ask Pi to retry or fix";
    case "verifier_error":
    case "verifier_escalation":
      return "verifier requires attention — ask Pi to review or fix";
    case "final_verify_failed":
      return "final verification failed — ask Pi to retry or fix";
    case "integrity_error":
      return "integration branch diverged externally — ask Pi to inspect diff";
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
  const counts = countTasksByStatus(tasks);
  const pendingProposals = snapshot.pendingProposalsCount ?? 0;
  const pendingBlockers = snapshot.pendingContractBlockersCount ?? 0;

  switch (run.status) {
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
    case "paused":
      return isAutonomousTriagePause(snapshot) ? "accent" : "warning";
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
  activeAdvisorCount = 0,
): StyledSegment[] {
  const { run, tasks, activeWorkers, mergeQueueDepth } = snapshot;
  const counts = countTasksByStatus(tasks);
  const pendingProposals = snapshot.pendingProposalsCount ?? 0;
  const pendingBlockers = snapshot.pendingContractBlockersCount ?? 0;
  const costText = formatUsd(run.budget.estimatedCostUsd, {
    emptyWhenZero: true,
  });
  const showBar = width >= 72 && counts.total > 0;

  switch (run.status) {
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
      if (activeAdvisorCount > 0) {
        groups.push([{ text: `${activeAdvisorCount} advising`, tone: "accent" }]);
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
      const autoTriaging = isAutonomousTriagePause(snapshot);
      const pausePrefix = autoTriaging
        ? label === "paused"
          ? "auto-triaging…"
          : `auto-triaging: ${label}`
        : label === "paused"
          ? "paused"
          : `paused: ${label}`;
      const groups: StyledSegment[][] = [
        [{ text: pausePrefix, tone: autoTriaging ? "accent" : "warning" }],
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
              text: "ask Pi to undo",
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
          [{ text: "ask Pi for diff or apply", tone: "muted" }],
        ];
        return joinWithDot(groups);
      }
      if (landing?.status === "failed") {
        const groups: StyledSegment[][] = [
          [{ text: `${ratioPrefix}auto-apply failed`, tone: "error" }],
          [{ text: "ask Pi for diff or apply", tone: "muted" }],
        ];
        return joinWithDot(groups);
      }
      if (landing?.status === "skipped") {
        const branch = sanitizeInline(
          landing.branchName ?? run.integrationBranch,
        );
        const groups: StyledSegment[][] = [
          [{ text: `${ratioPrefix}ready on ${branch}`, tone: "warning" }],
          [{ text: "ask Pi for diff or apply", tone: "muted" }],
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
            text: "ask Pi for diff",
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
  kind: "worker" | "verifier" | "scout" | "final_verifier" | "advisor";
  agentNodeId?: string;
  taskId: string;
  taskTitle?: string;
  phase?: string;
  action: string;
  attempt?: number;
  elapsed?: string;
  stalled?: boolean;
  tierBadge?: string;
  advisorStatus?: "running" | "completed" | "failed" | "stopped";
}

interface ResolvedAdvisorItem {
  agentNodeId: string;
  requestId?: string;
  mode?: AdvisorConsultationMode;
  taskId?: string;
  modelSpec?: string;
  status: "running" | "completed" | "failed" | "stopped";
  action: string;
  startedAt?: string;
  endedAt?: string;
  durationMs?: number;
  elapsed?: string;
  stalled?: boolean;
}

function canonicalAdvisorNodeId(
  agentNodeId?: string,
  requestId?: string,
): string {
  if (agentNodeId && agentNodeId.trim().length > 0) {
    return agentNodeId.startsWith("advisor:")
      ? agentNodeId
      : `advisor:${agentNodeId}`;
  }
  if (requestId && requestId.trim().length > 0) {
    return requestId.startsWith("advisor:")
      ? requestId
      : `advisor:${requestId}`;
  }
  return "advisor:consultation";
}

function formatAdvisorActionSummary(item: ResolvedAdvisorItem): string {
  const modeLabel = formatAdvisorModeLabel(item.mode);
  const modeWithTask = item.taskId
    ? `${modeLabel} (${sanitizeInline(item.taskId)})`
    : modeLabel;
  const cleanAction = sanitizeInline(item.action);

  if (item.status === "running") {
    if (cleanAction && cleanAction !== "consulting…") {
      return `${modeWithTask} · ${cleanAction}`;
    }
    return `${modeWithTask} · consulting…`;
  }
  if (item.status === "completed") {
    if (cleanAction && cleanAction !== "done" && cleanAction !== "completed") {
      return `${modeWithTask} · ✓ ${cleanAction}`;
    }
    return `${modeWithTask} · ✓ done`;
  }
  if (item.status === "failed") {
    if (cleanAction && cleanAction !== "failed") {
      return `${modeWithTask} · ✗ ${cleanAction}`;
    }
    return `${modeWithTask} · ✗ failed`;
  }
  return `${modeWithTask} · stopped`;
}

function advisorStatusTone(item: ResolvedAdvisorItem): WidgetThemeTone {
  if (item.stalled) return "warning";
  switch (item.status) {
    case "running":
      return "accent";
    case "completed":
      return "success";
    case "failed":
      return "error";
    case "stopped":
    default:
      return "dim";
  }
}

function resolveAdvisorItems(
  snapshot: TroopStatusSnapshotLike | null | undefined,
  storeAdvisors: readonly AgentStreamMeta[] | undefined,
  nowMs: number,
): ResolvedAdvisorItem[] {
  const hasActive =
    snapshot?.activeAdvisorActivities !== undefined &&
    Object.keys(snapshot.activeAdvisorActivities).length > 0;
  const hasRecent =
    snapshot?.recentAdvisorRecords !== undefined &&
    snapshot.recentAdvisorRecords.length > 0;
  const hasStore = storeAdvisors !== undefined && storeAdvisors.length > 0;
  if (!hasActive && !hasRecent && !hasStore) {
    return [];
  }

  const orderedKeys: string[] = [];
  const byNodeId = new Map<string, ResolvedAdvisorItem>();
  const nodeIdByRequestId = new Map<string, string>();

  const registerKey = (key: string, requestId?: string): void => {
    if (!byNodeId.has(key)) {
      orderedKeys.push(key);
    }
    if (requestId) {
      nodeIdByRequestId.set(requestId, key);
    }
  };

  if (storeAdvisors) {
    for (const s of storeAdvisors) {
      const key = canonicalAdvisorNodeId(s.agentNodeId, s.requestId);
      const status: ResolvedAdvisorItem["status"] =
        s.status === "queued" ? "running" : s.status;
      const modelSpec = formatModelThinkingLabel(s.model, s.thinking);
      const action = s.currentAction
        ? sanitizeInline(s.currentAction)
        : status === "completed"
          ? "done"
          : status === "failed"
            ? s.error
              ? sanitizeInline(s.error)
              : "failed"
            : status === "stopped"
              ? "stopped"
              : "consulting…";
      const endRef = s.endedAt ? Date.parse(s.endedAt) : nowMs;
      const elapsed = s.startedAt
        ? formatElapsed(s.startedAt, Number.isFinite(endRef) ? endRef : nowMs)
        : undefined;
      registerKey(key, s.requestId);
      byNodeId.set(key, {
        agentNodeId: key,
        ...(s.requestId ? { requestId: s.requestId } : {}),
        ...(s.advisorMode ? { mode: s.advisorMode } : {}),
        ...(s.taskId ? { taskId: s.taskId } : {}),
        ...(modelSpec ? { modelSpec } : {}),
        status,
        action,
        startedAt: s.startedAt,
        ...(s.endedAt ? { endedAt: s.endedAt } : {}),
        ...(elapsed ? { elapsed } : {}),
        ...(s.stalled !== undefined ? { stalled: s.stalled } : {}),
      });
    }
  }

  if (snapshot?.recentAdvisorRecords) {
    for (const rec of snapshot.recentAdvisorRecords) {
      const existingKey =
        nodeIdByRequestId.get(rec.requestId) ??
        canonicalAdvisorNodeId(undefined, rec.requestId);
      const existing = byNodeId.get(existingKey);
      const modelSpec =
        formatModelThinkingLabel(rec.model, rec.thinking) ??
        existing?.modelSpec;
      const summaryText = rec.advice?.summary ?? rec.summary;
      const recAction =
        rec.status === "failed"
          ? rec.error
            ? sanitizeInline(rec.error)
            : "failed"
          : rec.status === "completed"
            ? summaryText
              ? sanitizeInline(summaryText)
              : "done"
            : existing?.action || "consulting…";
      const endRef = rec.endedAt ? Date.parse(rec.endedAt) : nowMs;
      const elapsed =
        rec.durationMs !== undefined
          ? formatDurationMs(Math.max(0, rec.durationMs))
          : rec.startedAt
            ? formatElapsed(
                rec.startedAt,
                Number.isFinite(endRef) ? endRef : nowMs,
              )
            : existing?.elapsed;
      registerKey(existingKey, rec.requestId);
      byNodeId.set(existingKey, {
        agentNodeId: existingKey,
        requestId: rec.requestId,
        mode: rec.mode ?? existing?.mode,
        ...(rec.taskId || existing?.taskId
          ? { taskId: rec.taskId ?? existing?.taskId }
          : {}),
        ...(modelSpec ? { modelSpec } : {}),
        status: rec.status,
        action: recAction,
        startedAt: rec.startedAt ?? existing?.startedAt,
        ...(rec.endedAt || existing?.endedAt
          ? { endedAt: rec.endedAt ?? existing?.endedAt }
          : {}),
        ...(rec.durationMs !== undefined ? { durationMs: rec.durationMs } : {}),
        ...(elapsed ? { elapsed } : {}),
        ...(rec.status === "running" && existing?.stalled !== undefined
          ? { stalled: existing.stalled }
          : {}),
      });
    }
  }

  if (snapshot?.activeAdvisorActivities) {
    for (const act of Object.values(snapshot.activeAdvisorActivities)) {
      const existingKey =
        (act.requestId ? nodeIdByRequestId.get(act.requestId) : undefined) ??
        canonicalAdvisorNodeId(act.agentNodeId, act.requestId);
      const existing = byNodeId.get(existingKey);
      const modelSpec =
        formatModelThinkingLabel(act.model, act.thinking) ??
        existing?.modelSpec;
      const cleanAction = act.currentAction
        ? sanitizeInline(act.currentAction)
        : "";
      const cleanRecent = act.recentOutput
        ? sanitizeInline(act.recentOutput)
        : "";
      const action =
        cleanAction ||
        cleanRecent ||
        (existing?.status === "running" ? existing.action : "") ||
        "consulting…";
      const elapsed = formatElapsed(act.startedAt, nowMs) ?? existing?.elapsed;
      registerKey(existingKey, act.requestId);
      byNodeId.set(existingKey, {
        agentNodeId: existingKey,
        requestId: act.requestId,
        mode: act.mode ?? existing?.mode,
        ...(act.taskId || existing?.taskId
          ? { taskId: act.taskId ?? existing?.taskId }
          : {}),
        ...(modelSpec ? { modelSpec } : {}),
        status: "running",
        action,
        startedAt: act.startedAt,
        ...(elapsed ? { elapsed } : {}),
        ...(act.stalled !== undefined
          ? { stalled: act.stalled }
          : existing?.stalled !== undefined
            ? { stalled: existing.stalled }
            : {}),
      });
    }
  }

  return orderedKeys
    .map((key) => byNodeId.get(key))
    .filter((item): item is ResolvedAdvisorItem => item !== undefined);
}

function advisorItemToActiveRow(item: ResolvedAdvisorItem): ActiveAgentRow {
  return {
    kind: "advisor",
    agentNodeId: item.agentNodeId,
    taskId: "advisor",
    tierBadge: item.modelSpec ? `[${item.modelSpec}]` : undefined,
    action: formatAdvisorActionSummary(item),
    elapsed: item.elapsed,
    stalled: item.stalled,
    advisorStatus: item.status,
  };
}

function hasConfiguredTierModels(snapshot: TroopStatusSnapshotLike): boolean {
  const wt = snapshot.run.config.workerTierModels;
  if (
    wt &&
    Boolean(
      wt.easy?.model ||
        wt.easy?.thinking ||
        wt.medium?.model ||
        wt.medium?.thinking ||
        wt.hard?.model ||
        wt.hard?.thinking,
    )
  ) {
    return true;
  }
  const cm = snapshot.run.config.complexityModels;
  if (!cm) return false;
  return Boolean(
    cm.low?.model ||
      cm.low?.thinking ||
      cm.medium?.model ||
      cm.medium?.thinking ||
      cm.high?.model ||
      cm.high?.thinking,
  );
}

function formatTierBadge(
  tier: WorkerTier | undefined,
  showTier: boolean,
  escalated = false,
): string | undefined {
  if (!showTier || !tier) return undefined;
  const short = tier === "easy" ? "easy" : tier === "medium" ? "med" : "hard";
  return escalated ? `[↑${short}]` : `[${short}]`;
}

function resolveWorkerTierAndEscalation(
  act: ActiveWorkerActivity | undefined,
  task: TaskNode | undefined,
): {
  tier: WorkerTier | undefined;
  escalated: boolean;
  hasExplicitDifficulty: boolean;
} {
  if (task) {
    const routing = resolveTaskRoutingInfo(task, act);
    const fallbackTier: WorkerTier | undefined =
      routing.difficulty ??
      (task.complexity === "low"
        ? "easy"
        : task.complexity === "medium"
          ? "medium"
          : task.complexity === "high"
            ? "hard"
            : undefined);
    const escalated = Boolean(
      act?.escalated || act?.escalatedFrom || routing.escalatedFrom,
    );
    const hasExplicitDifficulty = Boolean(
      task.difficulty ||
        act?.difficulty ||
        task.attempts.some((a) => a.difficulty !== undefined),
    );
    return {
      tier: fallbackTier,
      escalated,
      hasExplicitDifficulty,
    };
  }
  const tier = act?.difficulty ?? act?.tier;
  const escalated = Boolean(act?.escalated || act?.escalatedFrom);
  return {
    tier,
    escalated,
    hasExplicitDifficulty: Boolean(act?.difficulty),
  };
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
  glyph: "⚠" | "✗" | "◆";
  tone: "warning" | "error" | "accent" | "muted";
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
  if ((row.kind === "worker" || row.kind === "advisor") && row.stalled) return 0;
  if (row.kind === "advisor" && row.advisorStatus === "running") return 1;
  if (row.kind === "verifier") return 1;
  if (row.kind === "advisor") return 2;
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
  storeAdvisors?: readonly AgentStreamMeta[],
): {
  rows: ActiveAgentRow[];
  verifyingCount: number;
  activeAdvisorCount: number;
  hasStalled: boolean;
} {
  const { tasks, activeWorkerActivities, activeVerifierActivities } = snapshot;
  const taskMap = new Map<string, TaskNode>();
  for (const t of tasks) {
    taskMap.set(t.id, t);
  }
  const tieredConfigured = hasConfiguredTierModels(snapshot);

  // Collect verifying task IDs first so verifying tasks are never duplicated as workers.
  const seenVerifying = new Set<string>();
  const verifierRows: ActiveAgentRow[] = [];
  let hasStalled = false;
  const pushVerifying = (taskId: string) => {
    if (seenVerifying.has(taskId)) return;
    seenVerifying.add(taskId);
    const task = taskMap.get(taskId);
    const vAct: ActiveVerifierActivity | undefined =
      activeVerifierActivities?.[taskId];
    const cleanAction = vAct?.currentAction
      ? sanitizeInline(vAct.currentAction)
      : "";
    const cleanRecent = vAct?.recentOutput
      ? sanitizeInline(vAct.recentOutput)
      : "";
    if (vAct?.stalled) hasStalled = true;
    verifierRows.push({
      kind: "verifier",
      agentNodeId: `verifier:${taskId}`,
      taskId: sanitizeInline(taskId),
      taskTitle: task?.title ? sanitizeInline(task.title) : undefined,
      phase: task?.phase?.trim() ? sanitizeInline(task.phase) : undefined,
      action: cleanAction || cleanRecent || "verifying…",
      elapsed: vAct?.startedAt
        ? formatElapsed(vAct.startedAt, nowMs)
        : undefined,
      stalled: vAct?.stalled,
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
    const { tier, escalated } = resolveWorkerTierAndEscalation(act, task);
    const tierBadge = formatTierBadge(
      tier,
      tieredConfigured || escalated,
      escalated,
    );
    workerRows.push({
      kind: "worker",
      agentNodeId: `worker:${act.taskId}`,
      taskId: sanitizeInline(act.taskId),
      taskTitle: task?.title ? sanitizeInline(task.title) : undefined,
      phase: task?.phase?.trim() ? sanitizeInline(task.phase) : undefined,
      action,
      attempt: act.attempt,
      elapsed: formatElapsed(act.startedAt, nowMs),
      stalled: act.stalled,
      tierBadge,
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
      const { tier, escalated } = resolveWorkerTierAndEscalation(undefined, t);
      workerRows.push({
        kind: "worker",
        agentNodeId: `worker:${t.id}`,
        taskId: sanitizeInline(t.id),
        taskTitle: t.title ? sanitizeInline(t.title) : undefined,
        phase: t.phase?.trim() ? sanitizeInline(t.phase) : undefined,
        action: "starting…",
        attempt: lastAttempt?.attempt,
        elapsed: lastAttempt?.startedAt
          ? formatElapsed(lastAttempt.startedAt, nowMs)
          : undefined,
        tierBadge: formatTierBadge(
          tier,
          tieredConfigured || escalated,
          escalated,
        ),
      });
    }
  }

  const resolvedAdvisors = resolveAdvisorItems(snapshot, storeAdvisors, nowMs);
  const activeAdvisorItems = resolvedAdvisors.filter(
    (a) => a.status === "running",
  );
  const recentAdvisorItems = resolvedAdvisors.filter(
    (a) => a.status !== "running",
  );
  for (const adv of activeAdvisorItems) {
    if (adv.stalled) hasStalled = true;
  }
  const advisorRows: ActiveAgentRow[] = [
    ...activeAdvisorItems.map(advisorItemToActiveRow),
    ...recentAdvisorItems.slice(-1).map(advisorItemToActiveRow),
  ];

  return {
    rows: [...advisorRows, ...workerRows, ...verifierRows],
    verifyingCount: seenVerifying.size,
    activeAdvisorCount: activeAdvisorItems.length,
    hasStalled,
  };
}

function collectAttentionRows(
  snapshot: TroopStatusSnapshotLike,
): AttentionRow[] {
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
        text: `${pluralize(pendingBlockers, "contract blocker")} — ask Pi to review in chat`,
      });
    }
    if (pendingProposals > 0 && run.config.proposalPolicy !== "auto_admit") {
      attention.push({
        kind: "attention",
        glyph: "⚠",
        tone: "warning",
        text: `${pluralize(pendingProposals, "pending proposal")} — ask Pi to review in chat`,
      });
    }
    return attention;
  }

  if (run.status === "paused") {
    const autoTriaging = isAutonomousTriagePause(snapshot);
    const pauseLabel = shortPauseLabel(run.pauseReason);
    const rows: AttentionRow[] = [
      autoTriaging
        ? {
            kind: "attention",
            glyph: "◆",
            tone: "accent",
            text:
              pauseLabel === "paused"
                ? "auto-triaging…"
                : `auto-triaging ${pauseLabel}…`,
          }
        : {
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
      rows.push({
        kind: "attention",
        glyph: "✗",
        tone: autoTriaging ? "muted" : "error",
        text: `${prefix}${diag}`,
      });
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
      return [
        {
          kind: "attention",
          glyph: "✗",
          tone: "error",
          text: `${prefix}${diag}`,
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
          text: `${cleanId}${cleanTitle ? ` · ${cleanTitle}` : ""} failed — ask Pi to retry or fix`,
        };
      });
    }
    return [
      {
        kind: "attention",
        glyph: "✗",
        tone: "error",
        text: "Run failed — ask Pi for details",
      },
    ];
  }

  return [];
}

function buildTreeRows(
  snapshot: TroopStatusSnapshotLike,
  activeAgents: readonly ActiveAgentRow[],
): TreeRow[] {
  const { run } = snapshot;

  if (run.status === "running") {
    const attention = collectAttentionRows(snapshot);
    const cappedAttention = attention.slice(0, MAX_TREE_ROWS);
    const agentBudget = Math.max(0, MAX_TREE_ROWS - cappedAttention.length);
    const visibleAgents = sliceActiveAgentsForBudget(activeAgents, agentBudget);

    return [...visibleAgents, ...cappedAttention];
  }

  if (run.status === "paused") {
    const rows: TreeRow[] = [...collectAttentionRows(snapshot)];
    if (activeAgents.length > 0) {
      const agentBudget = Math.max(0, MAX_TREE_ROWS - rows.length);
      rows.push(...sliceActiveAgentsForBudget(activeAgents, agentBudget));
    }
    return rows;
  }

  if (run.status === "failed") {
    const failureRows: TreeRow[] = [...collectAttentionRows(snapshot)];
    const hasDiag = Boolean(snapshot.lastDiagnostic?.trim());
    const advisorRows = activeAgents.filter((a) => a.kind === "advisor");
    if (!hasDiag && advisorRows.length > 0 && failureRows.length < MAX_TREE_ROWS) {
      const budget = Math.max(0, MAX_TREE_ROWS - failureRows.length);
      failureRows.push(...sliceActiveAgentsForBudget(advisorRows, budget));
    }
    return failureRows;
  }

  if (run.status === "verifying_final") {
    const runningAdvisors = activeAgents.filter(
      (a) => a.kind === "advisor" && a.advisorStatus === "running",
    );
    if (runningAdvisors.length > 0) {
      return sliceActiveAgentsForBudget(runningAdvisors, MAX_TREE_ROWS);
    }
  }

  // verifying_final (no active advisor), completed -> calm 1-line bar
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
    row.kind === "advisor"
      ? "✦"
      : row.kind === "verifier" || row.kind === "final_verifier"
        ? "◆"
        : row.kind === "scout"
          ? "⌕"
          : row.stalled
            ? "⚠"
            : "●";
  const glyphTone: WidgetThemeTone =
    row.kind === "advisor"
      ? row.stalled
        ? "warning"
        : row.advisorStatus === "completed"
          ? "success"
          : row.advisorStatus === "failed"
            ? "error"
            : row.advisorStatus === "stopped"
              ? "dim"
              : "accent"
      : row.kind === "verifier" || row.kind === "final_verifier"
        ? "accent"
        : row.stalled
          ? "warning"
          : "accent";

  // Available width after ` ├─ ● ` (6 cols)
  const contentWidth = Math.max(0, width - 6);

  const attemptText =
    row.attempt !== undefined && row.attempt > 1 ? ` #${row.attempt}` : "";
  const showTierBadge = row.kind === "advisor" || width >= 60;
  const tierText = showTierBadge && row.tierBadge ? ` ${row.tierBadge}` : "";

  const cleanTaskId = sanitizeInline(row.taskId);
  const rolePrefix =
    row.kind === "verifier"
      ? `${formatShortRoleLabel("troop-verifier")} `
      : row.kind === "scout"
        ? "scout "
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
    visibleWidth(labelPlain) +
    visibleWidth(tierText) +
    visibleWidth(attemptText);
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

  if (tierText) {
    segments.push({ text: tierText, tone: "accent" });
  }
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
    case "scout":
    case "final_verifier":
    case "advisor":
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

  const {
    rows: activeAgents,
    verifyingCount,
    activeAdvisorCount,
    hasStalled,
  } = collectActiveAgentRows(snapshot, nowMs, opts?.advisors);

  const dotTone = resolveDotTone(snapshot, landing, hasStalled);
  const summarySegments = buildSummarySegments(
    snapshot,
    landing,
    width,
    verifyingCount,
    activeAdvisorCount,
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

// ---------------------------------------------------------------------------
// Persistent Stateful Focusable Tree Widget
// ---------------------------------------------------------------------------

export interface InteractiveTreeGroupNode {
  kind: "group";
  groupId: string;
  label: string;
  doneCount: number;
  totalCount: number;
  allDone: boolean;
  collapsed: boolean;
  depth: number;
}

export interface InteractiveTreeAgentNode {
  kind: "agent";
  agentNodeId: string;
  parentGroupId?: string;
  role: "scout" | "worker" | "verifier" | "merge" | "final_verifier" | "advisor";
  glyph: string;
  tone: WidgetThemeTone;
  label: string;
  tierBadge?: string;
  attempt?: number;
  action: string;
  elapsed?: string;
  stalled?: boolean;
  depth: number;
  isLastInBranch: boolean;
  ancestorHasMore: boolean[];
}

export type InteractiveTreeNode =
  | InteractiveTreeGroupNode
  | InteractiveTreeAgentNode;

type RenderedRowTarget =
  | { kind: "root" }
  | { kind: "group"; groupId: string; nodeIndex: number }
  | { kind: "agent"; agentNodeId: string; nodeIndex?: number }
  | null;

export interface TroopTreeWidgetState {
  snapshot?: TroopStatusSnapshotLike | null;
  landing?: TroopLandingState | null;
  scouts?: readonly AgentStreamMeta[];
  advisors?: readonly AgentStreamMeta[];
  hasFinalVerifierStream?: boolean;
}

export interface TroopTreeWidgetOptions {
  tui?: TUI;
  theme?: MinimalWidgetThemeLike;
  getNowMs?: () => number;
  onBeforeFocus?: () => void;
  onSelectAgent?: (agentNodeId: string) => void;
  onReturnToEditor?: (forwardInput?: string) => void;
}

function taskStatusGlyphAndTone(
  task: TaskNode,
  stalled: boolean | undefined,
): { glyph: string; tone: WidgetThemeTone } {
  if (stalled) return { glyph: "⚠", tone: "warning" };
  switch (task.status) {
    case "running":
      return { glyph: "●", tone: "accent" };
    case "verifying":
      return { glyph: "◆", tone: "accent" };
    case "queued_for_merge":
      return { glyph: "⧗", tone: "muted" };
    case "integrated":
      return { glyph: "✓", tone: "success" };
    case "failed":
      return { glyph: "✗", tone: "error" };
    case "blocked":
      return { glyph: "⚠", tone: "warning" };
    case "skipped":
      return { glyph: "–", tone: "dim" };
    case "pending":
    case "ready":
    default:
      return { glyph: "○", tone: "dim" };
  }
}

function scoutStatusGlyphAndTone(
  scout: AgentStreamMeta,
): { glyph: string; tone: WidgetThemeTone } {
  if (scout.stalled) return { glyph: "⚠", tone: "warning" };
  switch (scout.status) {
    case "running":
    case "queued":
      return { glyph: "⌕", tone: "accent" };
    case "completed":
      return { glyph: "✓", tone: "success" };
    case "failed":
      return { glyph: "✗", tone: "error" };
    case "stopped":
    default:
      return { glyph: "–", tone: "dim" };
  }
}

function isPlainPrintableInput(data: string): boolean {
  if (!data) return false;
  const decoded = decodePrintableKey(data);
  if (decoded !== undefined && decoded.length > 0) {
    return true;
  }
  if (data.length === 1) {
    const code = data.charCodeAt(0);
    return code >= 0x20 && code <= 0x7e;
  }
  return false;
}

function renderTreePrefix(
  depth: number,
  isLast: boolean,
  ancestorHasMore: readonly boolean[],
): string {
  let prefix = " ";
  for (let d = 0; d < depth - 1; d++) {
    prefix += ancestorHasMore[d] ? "│  " : "   ";
  }
  prefix += isLast ? "└─ " : "├─ ";
  return prefix;
}

function appendRightHintToLine(
  baseSegments: StyledSegment[],
  hintCandidates: string | readonly string[],
  width: number,
  theme: MinimalWidgetThemeLike | undefined,
): string {
  const candidates =
    typeof hintCandidates === "string" ? [hintCandidates] : hintCandidates;
  const baseWidth = baseSegments.reduce(
    (acc, seg) => acc + visibleWidth(seg.text),
    0,
  );
  if (width >= 30) {
    const minGap = width >= 60 ? 2 : 1;
    for (const hintText of candidates) {
      const hintWidth = visibleWidth(hintText);
      if (baseWidth + minGap + hintWidth <= width) {
        const pad = width - baseWidth - hintWidth;
        return renderSegmentsClamped(
          [
            ...baseSegments,
            { text: " ".repeat(pad), separator: true },
            { text: hintText, tone: "dim" },
          ],
          width,
          theme,
        );
      }
    }
  }
  return renderSegmentsClamped(baseSegments, width, theme);
}

/**
 * Persistent, stateful, Focusable below-editor swarm tree widget.
 * Mounted once via `ctx.ui.setWidget("pi-troop", factory, { placement: "belowEditor" })`
 * and updated in-place via `.update(...)` so selection, fold state, and mouse hit-targets
 * survive every live telemetry redraw.
 */
export class TroopTreeWidget implements Component, Focusable {
  focused = false;

  private tui?: TUI;
  private theme?: MinimalWidgetThemeLike;
  private readonly getNowMs: () => number;
  private readonly onBeforeFocus?: () => void;
  private readonly onSelectAgent?: (agentNodeId: string) => void;
  private readonly onReturnToEditor?: (forwardInput?: string) => void;

  private snapshot: TroopStatusSnapshotLike | null = null;
  private landing: TroopLandingState | null = null;
  private scouts: AgentStreamMeta[] = [];
  private advisors: AgentStreamMeta[] = [];
  private hasFinalVerifierStream = false;

  private selectedIndex = 0;
  private scrollOffset = 0;
  private readonly collapsedGroups = new Set<string>();
  private readonly userToggledGroups = new Set<string>();
  private cachedNodes: InteractiveTreeNode[] = [];
  private renderedRowTargets: RenderedRowTarget[] = [];

  constructor(opts?: TroopTreeWidgetOptions) {
    this.tui = opts?.tui;
    this.theme = opts?.theme;
    this.getNowMs = opts?.getNowMs ?? (() => Date.now());
    this.onBeforeFocus = opts?.onBeforeFocus;
    this.onSelectAgent = opts?.onSelectAgent;
    this.onReturnToEditor = opts?.onReturnToEditor;
  }

  bindHost(tui: TUI | undefined, theme: MinimalWidgetThemeLike | undefined): void {
    this.tui = tui;
    this.theme = theme;
  }

  update(state: TroopTreeWidgetState): void {
    if ("snapshot" in state) {
      this.snapshot = state.snapshot ?? null;
    }
    if ("landing" in state) {
      this.landing = state.landing ?? null;
    }
    if (state.scouts !== undefined) {
      this.scouts = [...state.scouts];
    }
    if (state.advisors !== undefined) {
      this.advisors = [...state.advisors];
    }
    if (state.hasFinalVerifierStream !== undefined) {
      this.hasFinalVerifierStream = state.hasFinalVerifierStream;
    }

    // Auto-collapse finished scouts once a wave starts unless user explicitly toggled scouts.
    const anyScoutActive = this.scouts.some(
      (s) => s.status === "running" || s.status === "queued",
    );
    if (!this.userToggledGroups.has("scouts")) {
      if (anyScoutActive || !this.snapshot) {
        this.collapsedGroups.delete("scouts");
      } else if (this.scouts.length > 0 && this.snapshot) {
        this.collapsedGroups.add("scouts");
      }
    }

    this.cachedNodes = this.buildInteractiveNodes(this.getNowMs());
    this.clampSelection();
    this.tui?.requestRender();
  }

  isEmpty(): boolean {
    const hasRun =
      this.snapshot !== null && this.snapshot.run.status !== "aborted";
    return !hasRun && this.scouts.length === 0 && this.advisors.length === 0;
  }

  hasSelectableRows(): boolean {
    const nodes = this.buildInteractiveNodes(this.getNowMs());
    return nodes.length > 0;
  }

  getSelectableAgentIds(): string[] {
    const ids: string[] = [];
    const seen = new Set<string>();
    const push = (id: string) => {
      if (!seen.has(id)) {
        seen.add(id);
        ids.push(id);
      }
    };
    for (const scout of this.scouts) {
      push(scout.agentNodeId);
    }
    const snap =
      this.snapshot && this.snapshot.run.status !== "aborted"
        ? this.snapshot
        : null;
    for (const adv of resolveAdvisorItems(snap, this.advisors, this.getNowMs())) {
      push(adv.agentNodeId);
    }
    if (snap) {
      for (const task of snap.tasks) {
        push(`worker:${task.id}`);
        const hasVerifier =
          task.status === "verifying" ||
          Boolean(snap.activeVerifierActivities?.[task.id]) ||
          task.attempts.some((a) => a.verdict !== undefined);
        if (hasVerifier) {
          push(`verifier:${task.id}`);
        }
      }
      if (
        snap.run.status === "verifying_final" ||
        Boolean(snap.activeVerifierActivities?.final) ||
        this.hasFinalVerifierStream
      ) {
        push("verifier:final");
      }
    }
    return ids;
  }

  enterFocus(index = 0): void {
    this.focused = true;
    this.cachedNodes = this.buildInteractiveNodes(this.getNowMs());
    this.selectedIndex = Math.max(
      0,
      Math.min(index, Math.max(0, this.cachedNodes.length - 1)),
    );
    this.ensureSelectedVisible();
    this.tui?.requestRender();
  }

  getSelectedIndex(): number {
    return this.selectedIndex;
  }

  getSelectedNode(): InteractiveTreeNode | undefined {
    return this.cachedNodes[this.selectedIndex];
  }

  invalidate(): void {
    // Re-computed dynamically per render.
  }

  dispose(): void {
    this.focused = false;
    this.renderedRowTargets = [];
  }

  private clampSelection(): void {
    if (this.cachedNodes.length === 0) {
      this.selectedIndex = 0;
      this.scrollOffset = 0;
      return;
    }
    if (this.selectedIndex >= this.cachedNodes.length) {
      this.selectedIndex = this.cachedNodes.length - 1;
    }
    if (this.selectedIndex < 0) {
      this.selectedIndex = 0;
    }
    this.ensureSelectedVisible();
  }

  private ensureSelectedVisible(): void {
    if (this.selectedIndex < this.scrollOffset) {
      this.scrollOffset = this.selectedIndex;
    } else if (this.selectedIndex >= this.scrollOffset + MAX_EXPANDED_ROWS) {
      this.scrollOffset = Math.max(0, this.selectedIndex - MAX_EXPANDED_ROWS + 1);
    }
  }

  private toggleGroup(groupId: string): void {
    this.userToggledGroups.add(groupId);
    if (this.collapsedGroups.has(groupId)) {
      this.collapsedGroups.delete(groupId);
    } else {
      this.collapsedGroups.add(groupId);
    }
    this.cachedNodes = this.buildInteractiveNodes(this.getNowMs());
    this.clampSelection();
    this.tui?.requestRender();
  }

  handleInput(data: string): void {
    if (!data || isKeyRelease(data)) return;

    this.cachedNodes = this.buildInteractiveNodes(this.getNowMs());
    this.clampSelection();

    if (matchesKey(data, "escape")) {
      this.focused = false;
      this.onReturnToEditor?.();
      this.tui?.requestRender();
      return;
    }

    if (matchesKey(data, "down") || data === "j") {
      if (this.cachedNodes.length > 0) {
        this.selectedIndex = Math.min(
          this.cachedNodes.length - 1,
          this.selectedIndex + 1,
        );
        this.ensureSelectedVisible();
        this.tui?.requestRender();
      }
      return;
    }

    if (matchesKey(data, "up") || data === "k") {
      if (this.selectedIndex <= 0) {
        this.focused = false;
        this.onReturnToEditor?.();
        this.tui?.requestRender();
        return;
      }
      this.selectedIndex -= 1;
      this.ensureSelectedVisible();
      this.tui?.requestRender();
      return;
    }

    const current = this.cachedNodes[this.selectedIndex];

    if (matchesKey(data, "right")) {
      if (current?.kind === "group" && current.collapsed) {
        this.toggleGroup(current.groupId);
      }
      return;
    }

    if (matchesKey(data, "left")) {
      if (current?.kind === "group" && !current.collapsed) {
        this.toggleGroup(current.groupId);
        return;
      }
      if (current?.kind === "agent" && current.parentGroupId) {
        const parentIdx = this.cachedNodes.findIndex(
          (n) => n.kind === "group" && n.groupId === current.parentGroupId,
        );
        if (parentIdx >= 0) {
          this.selectedIndex = parentIdx;
          this.ensureSelectedVisible();
          this.tui?.requestRender();
        }
      }
      return;
    }

    if (matchesKey(data, "enter") || matchesKey(data, "return")) {
      if (!current) return;
      if (current.kind === "group") {
        this.toggleGroup(current.groupId);
        return;
      }
      this.onSelectAgent?.(current.agentNodeId);
      return;
    }

    // Never trap the user: any printable character immediately returns focus to the
    // main editor and forwards the keystroke.
    if (isPlainPrintableInput(data)) {
      this.focused = false;
      this.onReturnToEditor?.(data);
      this.tui?.requestRender();
    }
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (event.button !== "left") {
      return undefined;
    }
    const target = this.renderedRowTargets[event.y];
    if (!target) return undefined;

    // In pi-tui, a left click dispatches `press` (mousedown) followed by `click`
    // (mouseup) when `press` returns handled. Consume `press` without mutating
    // state so `click` executes the action exactly once.
    if (event.type === "press") {
      return { handled: true, render: false };
    }
    if (event.type !== "click") {
      return undefined;
    }

    if (target.kind === "root") {
      if (this.focused) {
        this.focused = false;
        this.onReturnToEditor?.();
        return { handled: true, render: true };
      }
      if (this.hasSelectableRows()) {
        this.onBeforeFocus?.();
        this.enterFocus(0);
        return { handled: true, focus: true, render: true };
      }
      return { handled: true };
    }

    if (target.kind === "group") {
      this.onBeforeFocus?.();
      this.selectedIndex = target.nodeIndex;
      this.toggleGroup(target.groupId);
      return { handled: true, focus: true, render: true };
    }

    if (target.kind === "agent") {
      if (target.nodeIndex !== undefined) {
        this.selectedIndex = target.nodeIndex;
      }
      this.onSelectAgent?.(target.agentNodeId);
      return { handled: true, render: true };
    }

    return undefined;
  }

  private buildInteractiveNodes(nowMs: number): InteractiveTreeNode[] {
    const nodes: InteractiveTreeNode[] = [];
    const snap =
      this.snapshot && this.snapshot.run.status !== "aborted"
        ? this.snapshot
        : null;
    const resolvedAdvisors = resolveAdvisorItems(snap, this.advisors, nowMs);
    const hasAdvisors = resolvedAdvisors.length > 0;
    const hasTasks = Boolean(snap && snap.tasks.length > 0);
    const hasFinalVerify = Boolean(
      snap &&
        (snap.run.status === "verifying_final" ||
          snap.activeVerifierActivities?.final ||
          this.hasFinalVerifierStream),
    );

    // 1. Scouts branch (only when present)
    if (this.scouts.length > 0) {
      const doneScouts = this.scouts.filter(
        (s) => s.status === "completed",
      ).length;
      const allDone =
        doneScouts === this.scouts.length &&
        this.scouts.every(
          (s) => s.status !== "running" && s.status !== "queued",
        );
      const collapsed = this.collapsedGroups.has("scouts");
      const hasSiblingsAfterScouts = hasAdvisors || hasTasks || hasFinalVerify;
      nodes.push({
        kind: "group",
        groupId: "scouts",
        label: "scouts",
        doneCount: doneScouts,
        totalCount: this.scouts.length,
        allDone,
        collapsed,
        depth: 1,
      });
      if (!collapsed) {
        for (let i = 0; i < this.scouts.length; i++) {
          const scout = this.scouts[i]!;
          const { glyph, tone } = scoutStatusGlyphAndTone(scout);
          const action =
            scout.currentAction ||
            (scout.status === "completed"
              ? "done"
              : scout.status === "failed"
                ? (scout.error ?? "failed")
                : scout.status === "stopped"
                  ? "stopped"
                  : "scouting…");
          const endRef = scout.endedAt ? Date.parse(scout.endedAt) : nowMs;
          const elapsed = formatElapsed(
            scout.startedAt,
            Number.isFinite(endRef) ? endRef : nowMs,
          );
          nodes.push({
            kind: "agent",
            agentNodeId: scout.agentNodeId,
            parentGroupId: "scouts",
            role: "scout",
            glyph,
            tone,
            label: sanitizeInline(scout.label),
            action: sanitizeInline(action),
            elapsed,
            stalled: scout.stalled,
            depth: 2,
            isLastInBranch: i === this.scouts.length - 1,
            ancestorHasMore: [hasSiblingsAfterScouts],
          });
        }
      }
    }

    // 2. Advisor consultations (only when active or ran; zero noise when off/unused)
    if (hasAdvisors) {
      for (let i = 0; i < resolvedAdvisors.length; i++) {
        const adv = resolvedAdvisors[i]!;
        nodes.push({
          kind: "agent",
          agentNodeId: adv.agentNodeId,
          role: "advisor",
          glyph: "✦",
          tone: advisorStatusTone(adv),
          label: "advisor",
          tierBadge: adv.modelSpec ? `[${adv.modelSpec}]` : undefined,
          action: formatAdvisorActionSummary(adv),
          elapsed: adv.elapsed,
          stalled: adv.stalled,
          depth: 1,
          isLastInBranch:
            i === resolvedAdvisors.length - 1 && !hasTasks && !hasFinalVerify,
          ancestorHasMore: [],
        });
      }
    }

    if (!snap) {
      return nodes;
    }

    const tieredConfigured = hasConfiguredTierModels(snap);
    const taskById = new Map(snap.tasks.map((t) => [t.id, t]));
    const hasPhases = snap.tasks.some(
      (t) => typeof t.phase === "string" && t.phase.trim().length > 0,
    );

    const pushTaskSubtree = (
      task: TaskNode,
      depth: number,
      isLastTask: boolean,
      ancestorHasMore: boolean[],
      parentGroupId?: string,
    ) => {
      const act = snap.activeWorkerActivities?.[task.id];
      const vAct = snap.activeVerifierActivities?.[task.id];
      const { glyph, tone } = taskStatusGlyphAndTone(task, act?.stalled);
      const { tier, escalated, hasExplicitDifficulty } =
        resolveWorkerTierAndEscalation(act, task);
      const tierBadge = formatTierBadge(
        tier,
        tieredConfigured || escalated || hasExplicitDifficulty,
        escalated,
      );
      const lastAttempt = task.attempts[task.attempts.length - 1];
      const attempt = act?.attempt ?? lastAttempt?.attempt;

      let action: string;
      if (task.status === "running") {
        action =
          (act?.currentAction && sanitizeInline(act.currentAction)) ||
          (act?.recentOutput && sanitizeInline(act.recentOutput)) ||
          "working…";
      } else if (task.status === "verifying") {
        action =
          (vAct?.currentAction && sanitizeInline(vAct.currentAction)) ||
          "verifying…";
      } else if (task.status === "queued_for_merge") {
        action = "queued for merge";
      } else if (task.status === "integrated") {
        action = "integrated";
      } else if (task.status === "failed") {
        const failureReason = extractTaskFailureReason(task, snap.tasks);
        action = failureReason ? sanitizeInline(failureReason) : "failed";
      } else if (task.status === "blocked") {
        const blockerReason = extractTaskFailureReason(task, snap.tasks);
        action = blockerReason ? sanitizeInline(blockerReason) : "blocked";
      } else if (task.status === "skipped") {
        action = "skipped";
      } else if (task.status === "pending" && task.dependsOn.length > 0) {
        const unmet = task.dependsOn.filter((depId) => {
          const dep = taskById.get(depId);
          if (!dep) return true;
          if (dep.status === "integrated") return false;
          if (dep.status === "skipped" && dep.unblockDependentsOnSkip) {
            return false;
          }
          return true;
        });
        const waitingIds = unmet.length > 0 ? unmet : task.dependsOn;
        action = `waiting on ${waitingIds.map((id) => sanitizeInline(id)).join(", ")}`;
      } else if (task.status === "ready") {
        action = "ready";
      } else {
        action = "pending";
      }

      const elapsed = act?.startedAt
        ? formatElapsed(act.startedAt, nowMs)
        : task.status === "running" && lastAttempt?.startedAt
          ? formatElapsed(lastAttempt.startedAt, nowMs)
          : undefined;

      const cleanId = sanitizeInline(task.id);
      const cleanTitle = task.title ? sanitizeInline(task.title) : "";
      const label = cleanTitle ? `${cleanId} · ${cleanTitle}` : cleanId;

      nodes.push({
        kind: "agent",
        agentNodeId: `worker:${task.id}`,
        parentGroupId,
        role: "worker",
        glyph,
        tone,
        label,
        tierBadge,
        attempt,
        action,
        elapsed,
        stalled: act?.stalled,
        depth,
        isLastInBranch: isLastTask,
        ancestorHasMore,
      });

      // Child sub-nodes under task: verifier / merge
      const children: Array<{
        role: "verifier" | "merge";
        agentNodeId: string;
        glyph: string;
        tone: WidgetThemeTone;
        label: string;
        action: string;
        elapsed?: string;
        stalled?: boolean;
      }> = [];

      const hasVerifierNode =
        task.status === "verifying" ||
        Boolean(vAct) ||
        (lastAttempt?.verdict !== undefined && !lastAttempt.verdict.pass);
      if (hasVerifierNode) {
        const vAction =
          (vAct?.currentAction && sanitizeInline(vAct.currentAction)) ||
          (task.status === "verifying"
            ? "verifying…"
            : lastAttempt?.verdict && !lastAttempt.verdict.pass
              ? `rejected (${lastAttempt.verdict.blockers.length} blocker${lastAttempt.verdict.blockers.length === 1 ? "" : "s"})`
              : "verified");
        children.push({
          role: "verifier",
          agentNodeId: `verifier:${task.id}`,
          glyph: vAct?.stalled ? "⚠" : "◆",
          tone:
            vAct?.stalled
              ? "warning"
              : task.status === "verifying"
                ? "accent"
                : lastAttempt?.verdict?.pass === false
                  ? "error"
                  : "success",
          label: "verifier",
          action: vAction,
          elapsed: vAct?.startedAt
            ? formatElapsed(vAct.startedAt, nowMs)
            : undefined,
          stalled: vAct?.stalled,
        });
      }

      if (task.status === "queued_for_merge") {
        children.push({
          role: "merge",
          agentNodeId: `worker:${task.id}`,
          glyph: "⇄",
          tone: "muted",
          label: "merge",
          action: "waiting in merge lane…",
        });
      }

      const childAncestors = [...ancestorHasMore, !isLastTask];
      for (let c = 0; c < children.length; c++) {
        const child = children[c]!;
        nodes.push({
          kind: "agent",
          agentNodeId: child.agentNodeId,
          parentGroupId,
          role: child.role,
          glyph: child.glyph,
          tone: child.tone,
          label: child.label,
          action: child.action,
          elapsed: child.elapsed,
          stalled: child.stalled,
          depth: depth + 1,
          isLastInBranch: c === children.length - 1,
          ancestorHasMore: childAncestors,
        });
      }
    };

    if (hasPhases) {
      const phaseOrder: string[] = [];
      const phaseBuckets = new Map<string, TaskNode[]>();
      for (const t of snap.tasks) {
        const key = t.phase?.trim() || "General";
        let list = phaseBuckets.get(key);
        if (!list) {
          list = [];
          phaseBuckets.set(key, list);
          phaseOrder.push(key);
        }
        list.push(t);
      }

      for (let p = 0; p < phaseOrder.length; p++) {
        const phaseName = phaseOrder[p]!;
        const bucket = phaseBuckets.get(phaseName)!;
        const doneCount = bucket.filter(
          (t) => t.status === "integrated" || t.status === "skipped",
        ).length;
        const groupId = `phase:${phaseName}`;
        const collapsed = this.collapsedGroups.has(groupId);
        const hasSiblingsAfterPhase = p < phaseOrder.length - 1 || hasFinalVerify;
        nodes.push({
          kind: "group",
          groupId,
          label: sanitizeInline(phaseName),
          doneCount,
          totalCount: bucket.length,
          allDone: doneCount === bucket.length,
          collapsed,
          depth: 1,
        });
        if (!collapsed) {
          for (let i = 0; i < bucket.length; i++) {
            pushTaskSubtree(
              bucket[i]!,
              2,
              i === bucket.length - 1,
              [hasSiblingsAfterPhase],
              groupId,
            );
          }
        }
      }
    } else {
      for (let i = 0; i < snap.tasks.length; i++) {
        pushTaskSubtree(
          snap.tasks[i]!,
          1,
          i === snap.tasks.length - 1 && !hasFinalVerify,
          [],
        );
      }
    }

    if (hasFinalVerify) {
      const fv = snap.activeVerifierActivities?.final;
      nodes.push({
        kind: "agent",
        agentNodeId: "verifier:final",
        role: "final_verifier",
        glyph: fv?.stalled ? "⚠" : "◆",
        tone: fv?.stalled ? "warning" : "accent",
        label: "final-verify",
        action:
          (fv?.currentAction && sanitizeInline(fv.currentAction)) ||
          (snap.run.status === "verifying_final"
            ? "final verification…"
            : "completed"),
        elapsed: fv?.startedAt ? formatElapsed(fv.startedAt, nowMs) : undefined,
        stalled: fv?.stalled,
        depth: 1,
        isLastInBranch: true,
        ancestorHasMore: [],
      });
    }

    return nodes;
  }

  private renderRootLine(
    width: number,
    nowMs: number,
    hint: string | readonly string[] | undefined,
  ): string {
    const theme = this.theme;
    const snap =
      this.snapshot && this.snapshot.run.status !== "aborted"
        ? this.snapshot
        : null;

    if (!snap) {
      const resolvedAdvisors = resolveAdvisorItems(null, this.advisors, nowMs);
      const runningScouts = this.scouts.filter(
        (s) => s.status === "running" || s.status === "queued",
      ).length;
      const doneScouts = this.scouts.filter(
        (s) => s.status === "completed",
      ).length;
      const runningAdvisors = resolvedAdvisors.filter(
        (a) => a.status === "running",
      ).length;
      const doneAdvisors = resolvedAdvisors.filter(
        (a) => a.status === "completed",
      ).length;
      const failedAdvisors = resolvedAdvisors.filter(
        (a) => a.status === "failed",
      ).length;

      if (this.scouts.length === 0 && resolvedAdvisors.length > 0) {
        const dotTone: WidgetThemeTone =
          runningAdvisors > 0
            ? "accent"
            : failedAdvisors > 0 && doneAdvisors === 0
              ? "error"
              : "success";
        const title =
          runningAdvisors > 0
            ? "Troop(Consulting advisor…)"
            : "Troop(Advisor consultation)";
        const summary =
          runningAdvisors > 0
            ? `${runningAdvisors} advising`
            : `${doneAdvisors}/${resolvedAdvisors.length} consulted`;
        const baseSegments: StyledSegment[] = [
          { text: " " },
          { text: "●", tone: dotTone },
          { text: " " },
          { text: title, bold: true },
          { text: "  ", separator: true },
          { text: summary, tone: dotTone },
        ];
        return hint
          ? appendRightHintToLine(baseSegments, hint, width, theme)
          : renderSegmentsClamped(baseSegments, width, theme);
      }

      const dotTone: WidgetThemeTone =
        runningScouts > 0 || runningAdvisors > 0 ? "accent" : "success";
      const summary =
        runningScouts > 0
          ? `${runningScouts} scouting`
          : `${doneScouts}/${this.scouts.length} scouted`;
      const baseSegments: StyledSegment[] = [
        { text: " " },
        { text: "●", tone: dotTone },
        { text: " " },
        { text: "Troop(Scouting codebase…)", bold: true },
        { text: "  ", separator: true },
        { text: summary, tone: runningScouts > 0 ? "accent" : "success" },
        ...(runningAdvisors > 0
          ? [
              { text: " · ", tone: "dim" as const, separator: true },
              { text: `${runningAdvisors} advising`, tone: "accent" as const },
            ]
          : []),
      ];
      return hint
        ? appendRightHintToLine(baseSegments, hint, width, theme)
        : renderSegmentsClamped(baseSegments, width, theme);
    }

    const { verifyingCount, activeAdvisorCount, hasStalled } =
      collectActiveAgentRows(snap, nowMs, this.advisors);
    const dotTone = resolveDotTone(snap, this.landing, hasStalled);
    const summarySegments = buildSummarySegments(
      snap,
      this.landing,
      width,
      verifyingCount,
      activeAdvisorCount,
    );
    const shortestHint =
      typeof hint === "string"
        ? hint
        : Array.isArray(hint) && hint.length > 0
          ? hint[hint.length - 1]
          : undefined;
    const hintMinGap = width >= 60 ? 2 : 1;
    const hintBudget =
      shortestHint && width >= 30 ? visibleWidth(shortestHint) + hintMinGap : 0;
    const summaryWidth = summarySegments.reduce(
      (acc, s) => acc + visibleWidth(s.text),
      0,
    );
    const goalWrapperCols = 12;
    const minGoalCols = Math.min(10, Math.max(1, width - 10));
    const maxGoalCols = Math.min(
      44,
      Math.max(minGoalCols, Math.floor(width * 0.4)),
    );
    const availableForGoal = Math.max(
      minGoalCols,
      Math.min(maxGoalCols, width - goalWrapperCols - summaryWidth - hintBudget),
    );
    const goalRaw = sanitizeInline(snap.run.goal || snap.run.id);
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

    return hint
      ? appendRightHintToLine(rootSegments, hint, width, theme)
      : renderSegmentsClamped(rootSegments, width, theme);
  }

  private renderInteractiveNodeLine(
    node: InteractiveTreeNode,
    selected: boolean,
    width: number,
  ): string {
    const theme = this.theme;
    const cursor = selected ? "▸" : " ";

    if (node.kind === "group") {
      const fold = node.collapsed ? "▸" : "▾";
      const statusGlyph = node.allDone ? "✓ " : "";
      const countText = `(${node.doneCount}/${node.totalCount})`;
      const segs: StyledSegment[] = [
        { text: cursor, tone: selected ? "accent" : "dim", bold: selected },
        { text: "├─ ", tone: "borderMuted" },
        { text: `${fold} `, tone: selected ? "accent" : "muted" },
        ...(statusGlyph
          ? [{ text: statusGlyph, tone: "success" as const }]
          : []),
        {
          text: `${node.label} `,
          tone: selected ? "accent" : "text",
          bold: selected,
        },
        { text: countText, tone: "dim" },
      ];
      return renderSegmentsClamped(segs, width, theme);
    }

    const rawPrefix = renderTreePrefix(
      node.depth,
      node.isLastInBranch,
      node.ancestorHasMore,
    );
    // Replace leading space with selection cursor when selected.
    const prefixBody = rawPrefix.slice(1);
    const prefixCols = 1 + visibleWidth(prefixBody) + 2; // cursor + prefixBody + glyph + space
    const contentWidth = Math.max(0, width - prefixCols);

    const showTierBadge = node.role === "advisor" || width >= 60;
    const tierText = showTierBadge && node.tierBadge ? ` ${node.tierBadge}` : "";
    const attemptText =
      node.attempt !== undefined && node.attempt > 1 ? ` #${node.attempt}` : "";

    const trailingSegments: StyledSegment[] = [];
    let trailingWidth = 0;
    if (node.stalled) {
      trailingSegments.push({ text: "[stalled?]", tone: "warning" });
      trailingWidth += visibleWidth("[stalled?]");
    }
    if (node.elapsed) {
      if (trailingSegments.length > 0) {
        trailingSegments.push({ text: " ", separator: true });
        trailingWidth += 1;
      }
      trailingSegments.push({ text: node.elapsed, tone: "dim" });
      trailingWidth += visibleWidth(node.elapsed);
    }

    const labelBudget = Math.max(
      12,
      Math.min(40, Math.floor(contentWidth * 0.48)),
    );
    const clippedLabel = clipText(node.label, labelBudget);
    const labelTotalWidth =
      visibleWidth(clippedLabel) +
      visibleWidth(tierText) +
      visibleWidth(attemptText);
    const minActionGap = 2;
    const trailingGap = trailingWidth > 0 ? 2 : 0;
    const actionBudget =
      contentWidth -
      labelTotalWidth -
      minActionGap -
      trailingGap -
      trailingWidth;

    const segs: StyledSegment[] = [
      { text: cursor, tone: selected ? "accent" : "dim", bold: selected },
      { text: prefixBody, tone: "borderMuted" },
      { text: node.glyph, tone: node.tone },
      { text: " " },
      {
        text: clippedLabel,
        tone: selected ? "accent" : "text",
        bold: selected,
      },
    ];

    if (tierText) {
      segs.push({ text: tierText, tone: "accent" });
    }
    if (attemptText) {
      segs.push({ text: attemptText, tone: "dim" });
    }

    const clippedAction =
      actionBudget >= 6 ? clipText(node.action, actionBudget) : "";
    if (clippedAction.length > 0) {
      segs.push({ text: "  ", separator: true });
      segs.push({ text: clippedAction, tone: selected ? "text" : "muted" });
      if (trailingWidth > 0) {
        const usedSoFar =
          labelTotalWidth + minActionGap + visibleWidth(clippedAction);
        const pad = Math.max(2, contentWidth - usedSoFar - trailingWidth);
        segs.push({ text: " ".repeat(pad), separator: true });
        segs.push(...trailingSegments);
      }
    } else if (
      trailingWidth > 0 &&
      contentWidth - labelTotalWidth - 2 >= trailingWidth
    ) {
      const pad = Math.max(2, contentWidth - labelTotalWidth - trailingWidth);
      segs.push({ text: " ".repeat(pad), separator: true });
      segs.push(...trailingSegments);
    }

    return renderSegmentsClamped(segs, width, theme);
  }

  render(rawWidth: number): string[] {
    this.renderedRowTargets = [];
    if (this.isEmpty()) return [];
    if (!Number.isFinite(rawWidth)) return [];
    const width = Math.floor(rawWidth);
    if (width <= 0) return [];

    const nowMs = this.getNowMs();
    this.cachedNodes = this.buildInteractiveNodes(nowMs);
    this.clampSelection();

    const lines: string[] = [];

    if (this.focused && this.cachedNodes.length > 0) {
      const focusedSnap =
        this.snapshot && this.snapshot.run.status !== "aborted"
          ? this.snapshot
          : null;
      lines.push(
        this.renderRootLine(width, nowMs, [
          "↑/↓ select · Enter stream · Esc editor",
          "↑/↓ · Enter · Esc",
          "↑/↓·Esc",
          "Esc",
        ]),
      );
      this.renderedRowTargets.push({ kind: "root" });

      // Keep pause / diagnostic / attention banners visible while inspecting tasks in focused mode.
      const bannerRows = focusedSnap
        ? collectAttentionRows(focusedSnap).slice(0, 2)
        : [];
      for (const banner of bannerRows) {
        const textBudget = Math.max(0, width - 5);
        const clipped = clipText(banner.text, textBudget);
        lines.push(
          renderSegmentsClamped(
            [
              { text: " │ ", tone: "borderMuted" },
              { text: banner.glyph, tone: banner.tone },
              { text: " " },
              { text: clipped, tone: banner.tone },
            ],
            width,
            this.theme,
          ),
        );
        this.renderedRowTargets.push(null);
      }

      const start = this.scrollOffset;
      const end = Math.min(
        this.cachedNodes.length,
        start + MAX_EXPANDED_ROWS,
      );

      if (start > 0) {
        lines.push(
          renderSegmentsClamped(
            [{ text: ` │  ↑ ${start} more above`, tone: "dim" }],
            width,
            this.theme,
          ),
        );
        this.renderedRowTargets.push(null);
      }

      for (let i = start; i < end; i++) {
        const node = this.cachedNodes[i]!;
        lines.push(
          this.renderInteractiveNodeLine(node, i === this.selectedIndex, width),
        );
        this.renderedRowTargets.push(
          node.kind === "group"
            ? { kind: "group", groupId: node.groupId, nodeIndex: i }
            : { kind: "agent", agentNodeId: node.agentNodeId, nodeIndex: i },
        );
      }

      const remainingBelow = this.cachedNodes.length - end;
      if (remainingBelow > 0) {
        lines.push(
          renderSegmentsClamped(
            [{ text: ` │  ↓ ${remainingBelow} more below`, tone: "dim" }],
            width,
            this.theme,
          ),
        );
        this.renderedRowTargets.push(null);
      }

      lines.push(styleFg(this.theme, "borderMuted", "─".repeat(width)));
      this.renderedRowTargets.push(null);
      return lines;
    }

    // Compact unfocused mode
    const snap =
      this.snapshot && this.snapshot.run.status !== "aborted"
        ? this.snapshot
        : null;
    const resolvedAdvisors = resolveAdvisorItems(snap, this.advisors, nowMs);
    const hasActiveScouts = this.scouts.some(
      (s) => s.status === "running" || s.status === "queued",
    );
    const hasActiveAdvisors = resolvedAdvisors.some(
      (a) => a.status === "running",
    );
    const hasActiveRunAgents = Boolean(
      snap &&
        (snap.activeWorkers > 0 ||
          Boolean(snap.activeVerifyingTaskId) ||
          snap.run.status === "verifying_final" ||
          snap.tasks.some(
            (t) => t.status === "running" || t.status === "verifying",
          )),
    );
    const hasLiveAgents =
      hasActiveScouts || hasActiveAdvisors || hasActiveRunAgents;
    const hint =
      this.cachedNodes.length > 0
        ? hasLiveAgents
          ? ["↓/Alt+T tree", "↓/Alt+T", "↓"]
          : ["↓ / Alt+T tree", "↓/Alt+T", "↓ tree", "↓"]
        : undefined;
    lines.push(this.renderRootLine(width, nowMs, hint));
    this.renderedRowTargets.push({ kind: "root" });

    if (!snap) {
      // Pre-dispatch mode: show active/recent scout and advisor rows directly.
      const preRows: ActiveAgentRow[] = [
        ...this.scouts.map((s): ActiveAgentRow => {
          const endRef = s.endedAt ? Date.parse(s.endedAt) : nowMs;
          return {
            kind: "scout",
            agentNodeId: s.agentNodeId,
            taskId: sanitizeInline(s.label),
            action:
              s.currentAction ||
              (s.status === "completed"
                ? "done"
                : s.status === "failed"
                  ? (s.error ?? "failed")
                  : "scouting…"),
            elapsed: formatElapsed(
              s.startedAt,
              Number.isFinite(endRef) ? endRef : nowMs,
            ),
            stalled: s.stalled,
          };
        }),
        ...resolvedAdvisors.map(advisorItemToActiveRow),
      ];
      const visiblePre = preRows.slice(0, MAX_TREE_ROWS);
      for (let i = 0; i < visiblePre.length; i++) {
        const row = visiblePre[i]!;
        const isLast =
          i === visiblePre.length - 1 && preRows.length <= MAX_TREE_ROWS;
        lines.push(renderTreeRowLine(row, isLast, width, this.theme));
        this.renderedRowTargets.push(
          row.agentNodeId
            ? { kind: "agent", agentNodeId: row.agentNodeId }
            : null,
        );
      }
      if (preRows.length > MAX_TREE_ROWS) {
        lines.push(
          renderTreeRowLine(
            {
              kind: "overflow",
              count: preRows.length - MAX_TREE_ROWS,
              shown: MAX_TREE_ROWS,
            },
            true,
            width,
            this.theme,
          ),
        );
        this.renderedRowTargets.push(null);
      }
      lines.push(styleFg(this.theme, "borderMuted", "─".repeat(width)));
      this.renderedRowTargets.push(null);
      return lines;
    }

    const { rows: activeAgents } = collectActiveAgentRows(
      snap,
      nowMs,
      this.advisors,
    );
    const treeRows = buildTreeRows(snap, activeAgents);

    // Include compact collapsed scouts summary when running and scouts ran.
    const compactItems: Array<{
      line: string;
      target: RenderedRowTarget;
    }> = [];

    if (this.scouts.length > 0 && snap.run.status === "running") {
      const doneScouts = this.scouts.filter((s) => s.status === "completed").length;
      const runningScouts = this.scouts.filter(
        (s) => s.status === "running" || s.status === "queued",
      );
      if (runningScouts.length > 0) {
        const s = runningScouts[0]!;
        const row: ActiveAgentRow = {
          kind: "scout",
          agentNodeId: s.agentNodeId,
          taskId: sanitizeInline(s.label),
          action: s.currentAction || "scouting…",
          elapsed: formatElapsed(s.startedAt, nowMs),
          stalled: s.stalled,
        };
        compactItems.push({
          line: renderTreeRowLine(
            row,
            treeRows.length === 0,
            width,
            this.theme,
          ),
          target: { kind: "agent", agentNodeId: s.agentNodeId },
        });
      } else {
        const connector = treeRows.length === 0 ? " └─ " : " ├─ ";
        compactItems.push({
          line: renderSegmentsClamped(
            [
              { text: connector, tone: "borderMuted" },
              { text: "✓ ", tone: "success" },
              {
                text: `scouts (${doneScouts}/${this.scouts.length})`,
                tone: "muted",
              },
            ],
            width,
            this.theme,
          ),
          target: { kind: "group", groupId: "scouts", nodeIndex: 0 },
        });
      }
    }

    if (snap.run.status === "verifying_final") {
      const fv = snap.activeVerifierActivities?.final;
      const runningAdvisorRows = treeRows.filter(
        (r): r is ActiveAgentRow =>
          r.kind === "advisor" && r.advisorStatus === "running",
      );
      for (const advRow of runningAdvisorRows) {
        compactItems.push({
          line: renderTreeRowLine(advRow, false, width, this.theme),
          target: advRow.agentNodeId
            ? { kind: "agent", agentNodeId: advRow.agentNodeId }
            : null,
        });
      }
      const row: ActiveAgentRow = {
        kind: "final_verifier",
        agentNodeId: "verifier:final",
        taskId: "final-verify",
        action:
          (fv?.currentAction && sanitizeInline(fv.currentAction)) ||
          "final verification…",
        elapsed: fv?.startedAt ? formatElapsed(fv.startedAt, nowMs) : undefined,
        stalled: fv?.stalled,
      };
      compactItems.push({
        line: renderTreeRowLine(row, true, width, this.theme),
        target: { kind: "agent", agentNodeId: "verifier:final" },
      });
    } else {
      for (let i = 0; i < treeRows.length; i++) {
        const row = treeRows[i]!;
        const isLast = i === treeRows.length - 1;
        const target: RenderedRowTarget =
          row.kind === "worker" ||
          row.kind === "verifier" ||
          row.kind === "scout" ||
          row.kind === "final_verifier" ||
          row.kind === "advisor"
            ? {
                kind: "agent",
                agentNodeId:
                  row.agentNodeId ??
                  (row.kind === "verifier"
                    ? `verifier:${row.taskId}`
                    : row.kind === "advisor"
                      ? `advisor:${row.taskId}`
                      : `worker:${row.taskId}`),
              }
            : null;
        compactItems.push({
          line: renderTreeRowLine(row, isLast, width, this.theme),
          target,
        });
      }
    }

    for (const item of compactItems) {
      lines.push(item.line);
      this.renderedRowTargets.push(item.target);
    }

    lines.push(styleFg(this.theme, "borderMuted", "─".repeat(width)));
    this.renderedRowTargets.push(null);
    return lines;
  }
}
