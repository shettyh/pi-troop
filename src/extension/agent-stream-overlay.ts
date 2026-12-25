import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  type Component,
  type Focusable,
  Input,
  type OverlayHandle,
  ScrollView,
  type TUI,
  type TuiMouseEvent,
  type TuiMouseEventResult,
  isKeyRelease,
  matchesKey,
  replaceControlCharacters,
  sliceByColumn,
  visibleWidth,
  wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import {
  formatAdvisorModeLabel,
  formatModelThinkingLabel,
} from "../cli/format.ts";
import { formatDurationMs, formatUsd } from "../format-utils.ts";
import type {
  AgentStreamEntry,
  AgentStreamMeta,
  AgentStreamStore,
} from "./agent-stream-store.ts";
import {
  type MinimalWidgetThemeLike,
  type WidgetThemeTone,
  stripTerminalEscapes,
  styleBold,
  styleFg,
} from "./widget.ts";

const DEFAULT_STREAM_RENDER_THROTTLE_MS = 150;
const MIN_BODY_ROWS = 6;
const DEFAULT_TERM_ROWS = 30;
const CHROME_ROWS = 6; // top border + header + divider + divider + input + footer + bottom border (minus shared)

export interface AgentStreamOverlayOptions {
  store: AgentStreamStore;
  initialAgentNodeId: string;
  getAgentIds: () => string[];
  tui?: TUI;
  theme?: MinimalWidgetThemeLike;
  throttleMs?: number;
  getNowMs?: () => number;
  onSteerWorker?: (
    taskId: string,
    message: string,
  ) => Promise<{ ok: boolean; detail?: string }>;
  onClose: () => void;
}

function sanitizeLine(raw: string): string {
  return replaceControlCharacters(stripTerminalEscapes(raw))
    .replace(/\s+/g, " ")
    .trim();
}

function sanitizeMultilineEntry(raw: string): string[] {
  const normalized = stripTerminalEscapes(raw)
    .replace(/\r\n?/g, "\n")
    .replace(/[\u2028\u2029]/g, "\n");
  const cleanedLines = normalized.split("\n").map((line) => {
    const expanded = line.replace(/\t/g, "  ");
    const leadingMatch = /^ */.exec(expanded);
    const leadingSpaces = Math.min(8, leadingMatch ? leadingMatch[0].length : 0);
    const body = replaceControlCharacters(
      expanded.slice(leadingMatch ? leadingMatch[0].length : 0),
    ).trimEnd();
    if (!body.trim()) return "";
    return `${" ".repeat(leadingSpaces)}${body}`;
  });

  let start = 0;
  while (start < cleanedLines.length && cleanedLines[start] === "") {
    start++;
  }
  let end = cleanedLines.length;
  while (end > start && cleanedLines[end - 1] === "") {
    end--;
  }
  const sliced = cleanedLines.slice(start, end);
  return sliced.length > 0 ? sliced : [""];
}

function formatClock(iso: string): string {
  const m = /T(\d{2}:\d{2}:\d{2})/.exec(iso);
  if (m) return m[1]!;
  const parsed = Date.parse(iso);
  if (Number.isFinite(parsed)) {
    return new Date(parsed).toISOString().slice(11, 19);
  }
  return "??:??:??";
}

function formatElapsed(startedAt: string, endedAt: string | undefined, nowMs: number): string {
  const startMs = Date.parse(startedAt);
  if (!Number.isFinite(startMs)) return "0s";
  const endMs = endedAt ? Date.parse(endedAt) : nowMs;
  const effectiveEnd = Number.isFinite(endMs) ? endMs : nowMs;
  return formatDurationMs(Math.max(0, effectiveEnd - startMs));
}

function padOrClampToWidth(line: string, targetWidth: number): string {
  const limit = Math.max(0, Math.floor(targetWidth));
  if (limit === 0) return "";
  const vw = visibleWidth(line);
  if (vw === limit) return line;
  if (vw < limit) return `${line}${" ".repeat(limit - vw)}`;
  if (limit === 1) return "…";
  return `${sliceByColumn(line, 0, limit - 1, true)}…`;
}

function roleGlyphAndTone(meta: AgentStreamMeta | undefined): {
  glyph: string;
  tone: WidgetThemeTone;
} {
  if (!meta) return { glyph: "●", tone: "muted" };
  if (meta.stalled) return { glyph: "⚠", tone: "warning" };
  if (meta.status === "failed") return { glyph: "✗", tone: "error" };
  if (meta.status === "completed") {
    return { glyph: meta.role === "advisor" ? "✦" : "✓", tone: "success" };
  }
  if (meta.status === "stopped") return { glyph: "–", tone: "dim" };
  if (meta.role === "advisor") return { glyph: "✦", tone: "accent" };
  if (meta.role === "scout") return { glyph: "⌕", tone: "accent" };
  if (meta.role === "verifier" || meta.role === "final_verifier") {
    return { glyph: "◆", tone: "accent" };
  }
  return { glyph: "●", tone: "accent" };
}

function formatRoleBadge(meta: AgentStreamMeta | undefined): string {
  if (!meta) return "agent";
  const base =
    meta.role === "final_verifier"
      ? "final-verifier"
      : meta.role === "advisor"
        ? meta.advisorMode
          ? `advisor (${formatAdvisorModeLabel(meta.advisorMode)})`
          : "advisor"
        : meta.role;
  const shortTier = (t: AgentStreamMeta["tier"]) =>
    t === "easy" ? "easy" : t === "medium" ? "med" : t === "hard" ? "hard" : undefined;
  const tierPart = shortTier(meta.tier);
  const escPart = meta.escalatedFrom ? shortTier(meta.escalatedFrom) : undefined;
  const tierLabel =
    tierPart && escPart ? `${tierPart} ↑${escPart}` : tierPart;
  const modelLabel = formatModelThinkingLabel(meta.model, meta.thinking);
  if (tierLabel && modelLabel) return `${base} [${tierLabel}: ${modelLabel}]`;
  if (tierLabel) return `${base} [${tierLabel}]`;
  if (modelLabel) return `${base} [${modelLabel}]`;
  return base;
}

function isGenericAdvisorLabel(
  label: string,
  meta: AgentStreamMeta | undefined,
): boolean {
  if (!meta || meta.role !== "advisor") return false;
  const lower = label.toLowerCase();
  if (
    lower === "advisor" ||
    lower.startsWith("troop-advisor:") ||
    lower.startsWith("advisor:")
  ) {
    return true;
  }
  if (meta.advisorMode) {
    const modeLabel = formatAdvisorModeLabel(meta.advisorMode).toLowerCase();
    if (lower === `advisor (${modeLabel})` || lower === `advisor ${modeLabel}`) {
      return true;
    }
  }
  return false;
}

function renderStreamEntryLines(
  entry: AgentStreamEntry,
  innerWidth: number,
  theme: MinimalWidgetThemeLike | undefined,
): string[] {
  const clock = formatClock(entry.ts);
  let glyph = "│";
  let tone: WidgetThemeTone = "text";
  switch (entry.kind) {
    case "action":
      glyph = "▸";
      tone = "accent";
      break;
    case "output":
      glyph = "│";
      tone = "text";
      break;
    case "verify":
      glyph = "✓";
      tone = "success";
      break;
    case "verdict":
      glyph = "◆";
      tone = "success";
      break;
    case "steer":
      glyph = "⇢";
      tone = "warning";
      break;
    case "error":
      glyph = "✗";
      tone = "error";
      break;
    case "status":
      glyph = "·";
      tone = "muted";
      break;
  }

  const prefixPlain = `${clock}  ${glyph} `;
  const prefixWidth = visibleWidth(prefixPlain);
  const textWidth = Math.max(8, innerWidth - prefixWidth);
  const logicalLines = sanitizeMultilineEntry(entry.text);
  const indent = " ".repeat(prefixWidth);
  const out: string[] = [];

  for (const logicalLine of logicalLines) {
    const wrapped =
      logicalLine.length > 0
        ? wrapTextWithAnsi(logicalLine, textWidth)
        : [""];
    for (const chunk of wrapped) {
      if (out.length === 0) {
        out.push(
          `${styleFg(theme, "dim", clock)}  ${styleFg(theme, tone, glyph)} ${styleFg(theme, tone, chunk || " ")}`,
        );
      } else {
        out.push(chunk ? `${indent}${styleFg(theme, tone, chunk)}` : indent);
      }
    }
  }
  return out;
}

/**
 * Full-pane live stream viewer overlay for an individual swarm agent.
 * Uses Pi TUI's `ScrollView({ follow: "end" })` + embedded `Input` command bar.
 * Exit via `Esc` or typing `/back` / `/main` in the command bar.
 */
export class AgentStreamOverlayComponent implements Component, Focusable {
  focused = true;
  readonly capturesViewportInput = true;

  private readonly store: AgentStreamStore;
  private readonly getAgentIds: () => string[];
  private readonly tui?: TUI;
  private readonly theme?: MinimalWidgetThemeLike;
  private readonly throttleMs: number;
  private readonly getNowMs: () => number;
  private readonly onSteerWorker?: AgentStreamOverlayOptions["onSteerWorker"];
  private readonly onClose: () => void;

  private currentAgentNodeId: string;
  private readonly contentComponent: Component;
  private readonly scrollView: ScrollView;
  private readonly commandInput: Input;
  private statusNotice?: string;
  private unsubscribeStore?: () => void;
  private throttleTimer?: ReturnType<typeof setTimeout>;
  private lastRenderNotifyMs = 0;
  private closed = false;

  constructor(opts: AgentStreamOverlayOptions) {
    this.store = opts.store;
    this.getAgentIds = opts.getAgentIds;
    this.tui = opts.tui;
    this.theme = opts.theme;
    this.throttleMs =
      opts.throttleMs !== undefined && opts.throttleMs >= 0
        ? opts.throttleMs
        : DEFAULT_STREAM_RENDER_THROTTLE_MS;
    this.getNowMs = opts.getNowMs ?? (() => Date.now());
    this.onSteerWorker = opts.onSteerWorker;
    this.onClose = opts.onClose;
    this.currentAgentNodeId = opts.initialAgentNodeId;

    this.contentComponent = {
      render: (width: number) => this.renderStreamBodyLines(width),
      invalidate() {},
    };
    this.scrollView = new ScrollView(this.contentComponent, {
      follow: "end",
      scrollbar: "auto",
    });

    this.commandInput = new Input({
      prompt: "> ",
      placeholder: "Type /back or press Esc to return to main",
    });
    this.commandInput.focused = true;
    this.commandInput.onEscape = () => {
      this.close();
    };
    this.commandInput.onSubmit = (raw) => {
      void this.handleCommandSubmit(raw);
    };

    this.unsubscribeStore = this.store.onUpdate((changedId) => {
      if (this.closed) return;
      if (changedId === this.currentAgentNodeId) {
        this.scheduleThrottledRender();
      }
    });
  }

  getCurrentAgentNodeId(): string {
    return this.currentAgentNodeId;
  }

  getScrollTop(): number {
    return this.scrollView.scrollTop;
  }

  isFollowingEnd(): boolean {
    return this.scrollView.isFollowingEnd;
  }

  getInputValue(): string {
    return this.commandInput.getValue();
  }

  private scheduleThrottledRender(): void {
    if (this.closed || !this.tui) return;
    if (this.throttleMs <= 0) {
      this.tui.requestRender();
      return;
    }
    const now = Date.now();
    const elapsed = now - this.lastRenderNotifyMs;
    if (elapsed >= this.throttleMs && !this.throttleTimer) {
      this.lastRenderNotifyMs = now;
      this.tui.requestRender();
      return;
    }
    if (!this.throttleTimer) {
      const delay = Math.max(1, this.throttleMs - elapsed);
      this.throttleTimer = setTimeout(() => {
        this.throttleTimer = undefined;
        if (!this.closed) {
          this.lastRenderNotifyMs = Date.now();
          this.tui?.requestRender();
        }
      }, delay);
      this.throttleTimer.unref?.();
    }
  }

  requestClose(): void {
    this.close();
  }

  private close(): void {
    if (this.closed) return;
    this.closed = true;
    this.dispose();
    this.onClose();
  }

  dispose(): void {
    if (this.throttleTimer) {
      clearTimeout(this.throttleTimer);
      this.throttleTimer = undefined;
    }
    this.unsubscribeStore?.();
    this.unsubscribeStore = undefined;
  }

  invalidate(): void {
    this.scrollView.invalidate();
    this.commandInput.invalidate();
  }

  private cycleAgent(delta: -1 | 1): void {
    const ids = this.getAgentIds();
    if (ids.length <= 1) return;
    const idx = ids.indexOf(this.currentAgentNodeId);
    const nextIdx =
      idx === -1 ? 0 : (idx + delta + ids.length) % ids.length;
    this.currentAgentNodeId = ids[nextIdx]!;
    this.statusNotice = undefined;
    this.scrollView.scrollToEnd();
    this.tui?.requestRender();
  }

  private async handleCommandSubmit(raw: string): Promise<void> {
    const trimmed = raw.trim();
    this.commandInput.setValue("");
    if (!trimmed) {
      this.tui?.requestRender();
      return;
    }

    const lower = trimmed.toLowerCase();
    if (lower === "/back" || lower === "/main") {
      this.close();
      return;
    }

    const meta = this.store.getMeta(this.currentAgentNodeId);
    const canSteer =
      meta?.role === "worker" &&
      meta.status === "running" &&
      Boolean(meta.taskId) &&
      typeof this.onSteerWorker === "function";

    if (canSteer && meta?.taskId) {
      this.statusNotice = "Sending steer…";
      this.tui?.requestRender();
      try {
        const res = await this.onSteerWorker!(meta.taskId, trimmed);
        if (this.closed) return;
        if (res.ok) {
          this.store.recordSteer(
            this.currentAgentNodeId,
            trimmed,
            res.detail,
          );
          this.statusNotice = res.detail
            ? `Steered (${res.detail})`
            : "Steered worker";
        } else {
          this.statusNotice = res.detail || "Could not steer worker";
        }
      } catch (err) {
        if (this.closed) return;
        const msg = err instanceof Error ? err.message : String(err);
        this.statusNotice = `Steer error: ${sanitizeLine(msg)}`;
      }
      this.scrollView.scrollToEnd();
      this.tui?.requestRender();
      return;
    }

    this.statusNotice = "Type /back or press Esc to return to main";
    this.tui?.requestRender();
  }

  handleInput(data: string): void {
    if (this.closed || !data || isKeyRelease(data)) return;

    if (matchesKey(data, "escape")) {
      this.close();
      return;
    }

    // Stream scrolling keys work even when typing in the command bar.
    const pageStep = Math.max(4, this.scrollView.viewportHeight - 2);
    if (matchesKey(data, "up")) {
      this.scrollView.scrollBy(-1);
      this.tui?.requestRender();
      return;
    }
    if (matchesKey(data, "down")) {
      this.scrollView.scrollBy(1);
      this.tui?.requestRender();
      return;
    }
    if (matchesKey(data, "pageUp")) {
      this.scrollView.scrollBy(-pageStep);
      this.tui?.requestRender();
      return;
    }
    if (matchesKey(data, "pageDown")) {
      this.scrollView.scrollBy(pageStep);
      this.tui?.requestRender();
      return;
    }

    const inputEmpty = this.commandInput.getValue().length === 0;
    if (inputEmpty) {
      if (matchesKey(data, "home")) {
        this.scrollView.scrollToStart();
        this.tui?.requestRender();
        return;
      }
      if (matchesKey(data, "end")) {
        this.scrollView.scrollToEnd();
        this.tui?.requestRender();
        return;
      }
      if (matchesKey(data, "left")) {
        this.cycleAgent(-1);
        return;
      }
      if (matchesKey(data, "right")) {
        this.cycleAgent(1);
        return;
      }
      if (data === "f" && !this.scrollView.isFollowingEnd) {
        this.scrollView.scrollToEnd();
        this.tui?.requestRender();
        return;
      }
    }

    this.statusNotice = undefined;
    this.commandInput.focused = true;
    this.commandInput.handleInput(data);
    this.tui?.requestRender();
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (event.type === "wheel" && event.wheelDelta) {
      this.scrollView.scrollBy(event.wheelDelta);
      this.tui?.requestRender();
      return { handled: true, render: true };
    }
    return undefined;
  }

  private renderStreamBodyLines(innerWidth: number): string[] {
    const snap = this.store.getSnapshot(this.currentAgentNodeId);
    const lines: string[] = [];

    if (!snap || snap.entries.length === 0) {
      const waitingMsg =
        snap?.meta.status === "completed"
          ? "Agent completed without buffered stream output."
          : snap?.meta.status === "failed"
            ? `Agent failed${snap.meta.error ? `: ${snap.meta.error}` : "."}`
            : "Waiting for agent activity…";
      lines.push(styleFg(this.theme, "dim", waitingMsg));
      return lines;
    }

    if (snap.truncatedCount > 0) {
      lines.push(
        styleFg(
          this.theme,
          "dim",
          `… (${snap.truncatedCount} earlier line${snap.truncatedCount === 1 ? "" : "s"} truncated)`,
        ),
      );
    }

    for (const entry of snap.entries) {
      lines.push(...renderStreamEntryLines(entry, innerWidth, this.theme));
    }
    return lines;
  }

  private resolveBodyHeight(): number {
    const termRows =
      (
        this.tui?.terminal as
          | { rows?: number; height?: number }
          | undefined
      )?.rows ??
      (
        this.tui?.terminal as
          | { rows?: number; height?: number }
          | undefined
      )?.height ??
      DEFAULT_TERM_ROWS;
    const maxOverlayRows = Math.max(
      MIN_BODY_ROWS + CHROME_ROWS,
      Math.floor(termRows * 0.94),
    );
    return Math.max(MIN_BODY_ROWS, maxOverlayRows - CHROME_ROWS);
  }

  render(rawWidth: number): string[] {
    const width = Math.max(20, Math.floor(rawWidth));
    const innerWidth = Math.max(12, width - 4);
    const theme = this.theme;
    const nowMs = this.getNowMs();
    const meta = this.store.getMeta(this.currentAgentNodeId);
    const { glyph, tone } = roleGlyphAndTone(meta);
    const ids = this.getAgentIds();
    const pos = ids.indexOf(this.currentAgentNodeId);
    const counterText =
      ids.length > 1 && pos >= 0 ? ` ${pos + 1}/${ids.length} ` : "";

    const rawLabel = sanitizeLine(meta?.label ?? this.currentAgentNodeId);
    const roleBadge = formatRoleBadge(meta);
    const attemptPart =
      meta?.attempt !== undefined && meta.attempt > 1
        ? ` · #${meta.attempt}`
        : "";
    const statusPart = meta?.status ? ` · ${meta.status}` : "";
    const elapsedPart = meta?.startedAt
      ? ` · ${formatElapsed(meta.startedAt, meta.endedAt, nowMs)}`
      : "";
    const costPart =
      meta?.estimatedCostUsd !== undefined && meta.estimatedCostUsd > 0
        ? ` · ${formatUsd(meta.estimatedCostUsd)}`
        : "";

    const headerSubject = isGenericAdvisorLabel(rawLabel, meta)
      ? meta?.taskId
        ? `${sanitizeLine(meta.taskId)} ── ${roleBadge}`
        : roleBadge
      : `${rawLabel} ── ${roleBadge}`;
    const headerPlain = `${glyph} ${headerSubject}${attemptPart}${statusPart}${elapsedPart}${costPart}`;
    const counterWidth = visibleWidth(counterText);
    const headerMaxCols = Math.max(10, width - 6 - counterWidth);
    const clippedHeader =
      visibleWidth(headerPlain) > headerMaxCols
        ? `${sliceByColumn(headerPlain, 0, Math.max(1, headerMaxCols - 1), true)}…`
        : headerPlain;
    const fillCount = Math.max(
      1,
      width - 5 - visibleWidth(clippedHeader) - counterWidth,
    );

    const topBorder =
      styleFg(theme, "borderMuted", "┌─ ") +
      styleFg(theme, tone, glyph) +
      " " +
      styleBold(theme, clippedHeader.slice(glyph.length + 1)) +
      styleFg(theme, "borderMuted", ` ${"─".repeat(fillCount)}`) +
      (counterText ? styleFg(theme, "dim", counterText) : "") +
      styleFg(theme, "borderMuted", "┐");

    const bodyHeight = this.resolveBodyHeight();
    const allBodyLines = this.scrollView.render(innerWidth);
    this.scrollView.updateLayout(allBodyLines.length, bodyHeight, () => {
      this.tui?.requestRender();
    });
    const visibleBody = allBodyLines.slice(
      this.scrollView.scrollTop,
      this.scrollView.scrollTop + bodyHeight,
    );

    const lines: string[] = [padOrClampToWidth(topBorder, width)];
    const side = styleFg(theme, "borderMuted", "│");

    for (let i = 0; i < bodyHeight; i++) {
      const content = visibleBody[i] ?? "";
      lines.push(`${side} ${padOrClampToWidth(content, innerWidth)} ${side}`);
    }

    lines.push(
      styleFg(theme, "borderMuted", `├${"─".repeat(Math.max(0, width - 2))}┤`),
    );

    // Command input row
    this.commandInput.focused = this.focused;
    const inputLines = this.commandInput.render(innerWidth);
    const inputRow = inputLines[0] ?? "> ";
    lines.push(`${side} ${padOrClampToWidth(inputRow, innerWidth)} ${side}`);

    // Footer hint / status notice
    const isRunningWorker =
      meta?.role === "worker" && meta.status === "running" && Boolean(meta.taskId);
    const followLabel = this.scrollView.isFollowingEnd ? "ON" : "PAUSED";
    const defaultHint = isRunningWorker
      ? `[Esc or /back] main · [Enter] steer worker · [←/→] agent · [↑/↓] scroll · [f] follow:${followLabel}`
      : `[Esc or /back] main · [←/→] agent · [↑/↓ PgUp/PgDn] scroll · [f] follow:${followLabel}`;
    const footerText = this.statusNotice ?? defaultHint;
    const footerTone: WidgetThemeTone = this.statusNotice ? "warning" : "dim";
    lines.push(
      `${side} ${padOrClampToWidth(styleFg(theme, footerTone, footerText), innerWidth)} ${side}`,
    );

    lines.push(
      styleFg(theme, "borderMuted", `└${"─".repeat(Math.max(0, width - 2))}┘`),
    );

    return lines;
  }
}

export interface OpenAgentStreamOverlayParams {
  ctx: ExtensionContext;
  store: AgentStreamStore;
  initialAgentNodeId: string;
  getAgentIds: () => string[];
  onSteerWorker?: AgentStreamOverlayOptions["onSteerWorker"];
  onHandle?: (handle: OverlayHandle) => void;
  onCloseReady?: (close: () => void) => void;
  onClosed?: () => void;
}

export async function openAgentStreamOverlay(
  params: OpenAgentStreamOverlayParams,
): Promise<boolean> {
  const { ctx } = params;
  if (!ctx.hasUI || ctx.mode !== "tui" || typeof ctx.ui.custom !== "function") {
    return false;
  }

  await ctx.ui.custom<void>(
    (tui, theme, _keybindings, done) => {
      const comp = new AgentStreamOverlayComponent({
        store: params.store,
        initialAgentNodeId: params.initialAgentNodeId,
        getAgentIds: params.getAgentIds,
        tui,
        theme: theme as unknown as MinimalWidgetThemeLike,
        onSteerWorker: params.onSteerWorker,
        onClose: () => {
          done(undefined);
        },
      });
      params.onCloseReady?.(() => comp.requestClose());
      return comp;
    },
    {
      overlay: true,
      overlayOptions: {
        width: "98%",
        maxHeight: "96%",
        anchor: "center",
      },
      onHandle: params.onHandle,
    },
  );
  params.onClosed?.();
  return true;
}
