import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
  formatAdvisorModeLabel,
  formatModelThinkingLabel,
  pluralize,
} from "../cli/format.ts";
import { formatDurationMs, formatUsd } from "../format-utils.ts";
import type {
  AdvisorConsultationMode,
  PauseReason,
  TroopEvent,
} from "../types.ts";
import type {
  TroopCompletionSummaryLike,
  TroopLandingState,
} from "./types.ts";
import {
  styleBold,
  styleFg,
  type MinimalWidgetThemeLike,
  type StructuralWidgetComponent,
  type WidgetThemeTone,
} from "./widget.ts";

export const TROOP_MILESTONE_ENTRY_TYPE = "pi-troop-milestone";
export const TROOP_WAKEUP_MESSAGE_TYPE = "pi-troop-wakeup";

export type TroopMilestoneKind =
  | "plan_started"
  | "plan_updated"
  | "task_integrated"
  | "task_failed"
  | "proposal_pending"
  | "pause_checkpoint"
  | "final_verify_started"
  | "advisor_started"
  | "advisor_completed"
  | "advisor_failed"
  | "completed_landed"
  | "completed_branch"
  | "completed_not_applied"
  | "run_failed"
  | "run_undone";

export type AdvisorTroopEvent = Extract<
  TroopEvent,
  { type: "advisor_started" | "advisor_completed" | "advisor_failed" }
>;

export interface TroopMilestoneData {
  runId: string;
  kind: TroopMilestoneKind;
  title: string;
  detail?: string;
  taskId?: string;
  advisorMode?: AdvisorConsultationMode;
  model?: string;
  thinking?: string;
  integratedCount?: number;
  totalTasks?: number;
  timestamp: string;
}

export interface TroopWakeupDetails {
  runId: string;
  goal: string;
  status: string;
  pauseReason?: PauseReason;
  humanDecisionRequired?: boolean;
  landing?: TroopLandingState;
  integratedCount: number;
  totalTasks: number;
  failedCount: number;
  summary?: TroopCompletionSummaryLike;
}

type StructuralComponent = StructuralWidgetComponent;
type ThemeTone = WidgetThemeTone;
type MinimalThemeLike = MinimalWidgetThemeLike;

function clipText(raw: string, maxWidth: number): string {
  const single = raw.replace(/\s+/g, " ").trim();
  const limit = Math.max(8, maxWidth);
  if (single.length <= limit) return single;
  return `${single.slice(0, Math.max(1, limit - 1)).trimEnd()}…`;
}

function milestoneGlyphAndTone(kind: TroopMilestoneKind): {
  glyph: string;
  tone: ThemeTone;
} {
  switch (kind) {
    case "plan_started":
    case "plan_updated":
    case "final_verify_started":
      return { glyph: "◆", tone: "accent" };
    case "advisor_started":
      return { glyph: "✦", tone: "accent" };
    case "advisor_completed":
      return { glyph: "✦", tone: "success" };
    case "advisor_failed":
      return { glyph: "✦", tone: "error" };
    case "task_integrated":
    case "completed_landed":
    case "completed_not_applied":
      return { glyph: "✓", tone: "success" };
    case "proposal_pending":
    case "pause_checkpoint":
    case "completed_branch":
    case "run_undone":
      return { glyph: "⚠", tone: "warning" };
    case "task_failed":
    case "run_failed":
      return { glyph: "✗", tone: "error" };
  }
}

export function buildAdvisorMilestoneData(
  event: AdvisorTroopEvent,
): TroopMilestoneData {
  const modeLabel = formatAdvisorModeLabel(event.mode);
  const modelSpec = formatModelThinkingLabel(event.model, event.thinking);
  const modelPart = modelSpec ? ` [${modelSpec}]` : "";
  const prefix = `advisor (${modeLabel})${modelPart}`;

  if (event.type === "advisor_started") {
    const target = event.taskId
      ? `diagnosing ${event.taskId}${event.attempt !== undefined ? ` (#${event.attempt})` : ""}…`
      : "consulting…";
    return {
      runId: event.runId,
      kind: "advisor_started",
      title: `${prefix} — ${target}`,
      ...(event.taskId ? { taskId: event.taskId } : {}),
      advisorMode: event.mode,
      ...(event.model ? { model: event.model } : {}),
      ...(event.thinking ? { thinking: event.thinking } : {}),
      timestamp: event.timestamp,
    };
  }

  if (event.type === "advisor_completed") {
    const cleanSummary = event.summary?.replace(/\s+/g, " ").trim();
    const body = event.taskId
      ? cleanSummary
        ? `${event.taskId}: ${cleanSummary}`
        : `${event.taskId} diagnosed`
      : cleanSummary || "completed";
    const metaParts: string[] = [];
    if (event.confidence) metaParts.push(`${event.confidence} confidence`);
    if (event.recommendationsCount !== undefined) {
      metaParts.push(pluralize(event.recommendationsCount, "recommendation"));
    }
    if (event.durationMs !== undefined) {
      metaParts.push(formatDurationMs(event.durationMs));
    }
    if (event.usage && event.usage.costUsd > 0) {
      metaParts.push(formatUsd(event.usage.costUsd));
    }
    return {
      runId: event.runId,
      kind: "advisor_completed",
      title: `${prefix} — ${body}`,
      ...(metaParts.length > 0 ? { detail: metaParts.join(" · ") } : {}),
      ...(event.taskId ? { taskId: event.taskId } : {}),
      advisorMode: event.mode,
      ...(event.model ? { model: event.model } : {}),
      ...(event.thinking ? { thinking: event.thinking } : {}),
      timestamp: event.timestamp,
    };
  }

  const cleanErr = event.error.replace(/\s+/g, " ").trim() || "failed";
  const failBody = event.taskId
    ? `${event.taskId} failed: ${cleanErr}`
    : `failed: ${cleanErr}`;
  const detail =
    event.durationMs !== undefined
      ? formatDurationMs(event.durationMs)
      : undefined;
  return {
    runId: event.runId,
    kind: "advisor_failed",
    title: `${prefix} — ${failBody}`,
    ...(detail ? { detail } : {}),
    ...(event.taskId ? { taskId: event.taskId } : {}),
    advisorMode: event.mode,
    ...(event.model ? { model: event.model } : {}),
    ...(event.thinking ? { thinking: event.thinking } : {}),
    timestamp: event.timestamp,
  };
}

export function emitAdvisorMilestone(
  pi: ExtensionAPI,
  event: AdvisorTroopEvent,
): boolean {
  return emitTroopMilestone(pi, buildAdvisorMilestoneData(event));
}

export function renderMilestoneLines(
  data: TroopMilestoneData,
  width: number,
  expanded: boolean,
  theme?: MinimalThemeLike,
): string[] {
  const { glyph, tone } = milestoneGlyphAndTone(data.kind);
  const badge = styleFg(theme, tone, `${glyph} [troop]`);
  const headlineBudget = Math.max(20, width - 12);
  const titleText = clipText(data.title, headlineBudget);
  const headerLine = `${badge} ${styleBold(theme, titleText)}`;

  const lines: string[] = [headerLine];
  if (data.detail && data.detail.trim().length > 0) {
    const detailWidth = Math.max(20, width - 4);
    const detailText = expanded
      ? data.detail.trim()
      : clipText(data.detail, detailWidth);
    for (const part of detailText.split("\n")) {
      lines.push(`  ${styleFg(theme, "muted", clipText(part, detailWidth))}`);
    }
  }
  return lines;
}

export function renderWakeupLines(
  details: TroopWakeupDetails | undefined,
  width: number,
  expanded: boolean,
  theme?: MinimalThemeLike,
): string[] {
  const status = details?.status ?? "update";
  let glyph = "◆";
  let tone: ThemeTone = "accent";
  let summaryText = "Swarm update — summarizing results...";

  if (status === "completed") {
    glyph = "✓";
    tone =
      details?.landing?.status === "fallback_branch" ||
      details?.landing?.status === "failed"
        ? "warning"
        : "success";
    const progress =
      details && details.totalTasks > 0
        ? ` (${details.integratedCount}/${details.totalTasks})`
        : "";
    const landTag =
      details?.landing?.status === "applied"
        ? ` · landed on ${details.landing.targetBranch ?? "branch"}`
        : details?.landing?.status === "fallback_branch"
          ? ` · saved on ${details.landing.branchName ?? "review branch"}`
          : "";
    summaryText = `Run ${details?.runId ?? ""} completed${progress}${landTag}`;
  } else if (status === "paused") {
    glyph = "⏸";
    tone = "warning";
    const actionHint =
      details?.humanDecisionRequired === false
        ? "triaging"
        : "awaiting decision";
    summaryText = `Run ${details?.runId ?? ""} paused (${details?.pauseReason ?? "checkpoint"}) — ${actionHint}`;
  } else if (status === "failed") {
    glyph = "✗";
    tone = "error";
    summaryText = `Run ${details?.runId ?? ""} failed — summarizing diagnostics`;
  }

  const badge = styleFg(theme, tone, `${glyph} [troop]`);
  const headline = clipText(summaryText.trim(), Math.max(20, width - 12));
  const lines: string[] = [`${badge} ${styleBold(theme, headline)}`];

  if (expanded && details) {
    const detailWidth = Math.max(20, width - 4);
    lines.push(
      `  ${styleFg(theme, "muted", clipText(`Goal: ${details.goal}`, detailWidth))}`,
    );
    if (details.landing?.fallbackReason) {
      lines.push(
        `  ${styleFg(theme, "muted", clipText(`Landing: ${details.landing.fallbackReason}`, detailWidth))}`,
      );
    } else if (details.landing?.error) {
      lines.push(
        `  ${styleFg(theme, "muted", clipText(`Landing error: ${details.landing.error}`, detailWidth))}`,
      );
    }
  }

  return lines;
}

export function registerTroopScrollbackRenderers(pi: ExtensionAPI): void {
  if (typeof pi.registerEntryRenderer === "function") {
    pi.registerEntryRenderer<TroopMilestoneData>(
      TROOP_MILESTONE_ENTRY_TYPE,
      (entry, options, theme) => {
        const data = entry.data;
        if (!data || typeof data.title !== "string") {
          return undefined;
        }
        const component: StructuralComponent = {
          render(width: number) {
            return renderMilestoneLines(
              data,
              width,
              options.expanded,
              theme as unknown as MinimalThemeLike,
            );
          },
          invalidate() {},
        };
        return component;
      },
    );
  }

  if (typeof pi.registerMessageRenderer === "function") {
    pi.registerMessageRenderer<TroopWakeupDetails>(
      TROOP_WAKEUP_MESSAGE_TYPE,
      (message, options, theme) => {
        // Always return a compact component when display: true so Pi does not
        // fall back to dumping the raw wakeup prompt in a default box.
        const component: StructuralComponent = {
          render(width: number) {
            return renderWakeupLines(
              message.details,
              width,
              options.expanded,
              theme as unknown as MinimalThemeLike,
            );
          },
          invalidate() {},
        };
        return component;
      },
    );
  }
}

export function emitTroopMilestone(
  pi: ExtensionAPI,
  data: Omit<TroopMilestoneData, "timestamp"> & { timestamp?: string },
): boolean {
  if (typeof pi.appendEntry !== "function") {
    return false;
  }
  const payload: TroopMilestoneData = {
    ...data,
    timestamp: data.timestamp ?? new Date().toISOString(),
  };
  try {
    pi.appendEntry(TROOP_MILESTONE_ENTRY_TYPE, payload);
    return true;
  } catch {
    return false;
  }
}

export function emitTroopWakeup(
  pi: ExtensionAPI,
  ctx: ExtensionContext | null,
  content: string,
  details: TroopWakeupDetails,
): boolean {
  // Headless safety: never trigger an LLM turn when there is no interactive UI.
  if (!ctx || !ctx.hasUI) {
    return false;
  }
  if (typeof pi.sendMessage !== "function") {
    return false;
  }
  try {
    pi.sendMessage(
      {
        customType: TROOP_WAKEUP_MESSAGE_TYPE,
        content,
        display: true,
        details,
      },
      {
        triggerTurn: true,
        deliverAs: "followUp",
      },
    );
    return true;
  } catch {
    return false;
  }
}
