import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  type Component,
  type OverlayHandle,
  type TUI,
  isKeyRelease,
  matchesKey,
} from "@earendil-works/pi-tui";
import type { TroopStatusSnapshotLike } from "../cli-format.ts";
import { formatAdvisorModeLabel } from "../cli/format.ts";
import type { AgentTelemetryEvent } from "../types.ts";
import { openAgentStreamOverlay } from "./agent-stream-overlay.ts";
import {
  AgentStreamStore,
  FINAL_VERIFIER_AGENT_NODE_ID,
} from "./agent-stream-store.ts";
import type { TroopLandingState } from "./types.ts";
import {
  type MinimalWidgetThemeLike,
  TroopTreeWidget,
} from "./widget.ts";

export interface TuiWithFocusIntrospection extends TUI {
  getFocusedComponent?: () => Component | null;
}

export interface EditorLikeComponent extends Component {
  getText: () => string;
  setText: (text: string) => void;
  isShowingAutocomplete?: () => boolean;
}

export function isMainEditorComponent(
  component: Component | null | undefined,
): component is EditorLikeComponent {
  if (!component || typeof component !== "object") return false;
  const candidate = component as Partial<EditorLikeComponent>;
  return (
    typeof candidate.getText === "function" &&
    typeof candidate.setText === "function"
  );
}

export interface DownArrowGuardInput {
  data: string;
  widgetMounted: boolean;
  hasSelectableRows: boolean;
  hasOverlay: boolean;
  treeFocused: boolean;
  editorText: string;
  focusedComponent: Component | null | undefined;
}

/**
 * Exact 5-condition guard for dropping focus from the main editor into the
 * below-editor swarm tree on `↓`:
 * 1. Swarm tree is mounted and has ≥ 1 selectable row.
 * 2. No overlay/modal is open (`!hasOverlay`).
 * 3. Tree widget is not already focused (`!treeFocused`).
 * 4. Editor is empty (`editorText === ""`) — never hijacks multiline editing or
 *    `↑`/`↓` prompt history browsing.
 * 5. Focused component is the main editor (not an extension dialog or open autocomplete).
 */
export function shouldEnterTreeOnDownArrow(input: DownArrowGuardInput): boolean {
  if (!input.data || isKeyRelease(input.data)) return false;
  if (!matchesKey(input.data, "down")) return false;
  if (!input.widgetMounted || !input.hasSelectableRows) return false;
  if (input.hasOverlay) return false;
  if (input.treeFocused) return false;
  if (input.editorText.length > 0) return false;
  if (!isMainEditorComponent(input.focusedComponent)) return false;
  if (input.focusedComponent.isShowingAutocomplete?.()) return false;
  return true;
}

/**
 * Terminal-input guard for entering the below-editor swarm tree on `↓`,
 * collision-free `Alt+Down`, or macOS Option+T (`†`) when the editor is empty
 * and no overlay is open.
 */
export function shouldEnterTreeOnTerminalInput(
  input: DownArrowGuardInput,
): boolean {
  if (!input.data || isKeyRelease(input.data)) return false;
  const isTriggerKey =
    matchesKey(input.data, "down") ||
    matchesKey(input.data, "alt+down") ||
    input.data === "\x1b\x1b[B" ||
    input.data === "†";
  if (!isTriggerKey) return false;
  if (!input.widgetMounted || !input.hasSelectableRows) return false;
  if (input.hasOverlay) return false;
  if (input.treeFocused) return false;
  if (input.editorText.length > 0) return false;
  if (!isMainEditorComponent(input.focusedComponent)) return false;
  if (input.focusedComponent.isShowingAutocomplete?.()) return false;
  return true;
}

export interface TroopTreeControllerOptions {
  widgetKey: string;
  onSteerWorker?: (
    taskId: string,
    message: string,
  ) => Promise<{ ok: boolean; detail?: string }>;
}

/**
 * Owns the persistent `TroopTreeWidget`, `AgentStreamStore`, `onTerminalInput`
 * zero-shortcut `↓` focus transition, `Alt+T` fallback, and full-pane agent
 * stream overlay lifecycle.
 */
export class TroopTreeController {
  readonly store = new AgentStreamStore();
  private readonly widgetKey: string;
  private readonly onSteerWorker?: TroopTreeControllerOptions["onSteerWorker"];

  private widget: TroopTreeWidget | null = null;
  private mountedCtx: ExtensionContext | null = null;
  private tui: TuiWithFocusIntrospection | null = null;
  private savedEditor: Component | null = null;
  private terminalInputCtx: ExtensionContext | null = null;
  private unsubscribeTerminalInput: (() => void) | null = null;
  private activeOverlayHandle: OverlayHandle | null = null;
  private activeOverlayClose: (() => void) | null = null;
  private overlayOpen = false;
  private currentSnapshot: TroopStatusSnapshotLike | null = null;
  private currentLanding: TroopLandingState | null = null;

  constructor(opts: TroopTreeControllerOptions) {
    this.widgetKey = opts.widgetKey;
    this.onSteerWorker = opts.onSteerWorker;
  }

  private captureSavedEditorIfFocused(): void {
    const focused = this.tui?.getFocusedComponent?.();
    if (isMainEditorComponent(focused)) {
      this.savedEditor = focused;
    }
  }

  private getOrCreateWidget(): TroopTreeWidget {
    if (!this.widget) {
      this.widget = new TroopTreeWidget({
        onBeforeFocus: () => {
          this.captureSavedEditorIfFocused();
        },
        onSelectAgent: (agentNodeId) => {
          const ctx = this.mountedCtx;
          if (ctx) {
            void this.openStreamForAgent(ctx, agentNodeId);
          }
        },
        onReturnToEditor: (forwardInput) => {
          this.restoreFocusToEditor(forwardInput);
        },
      });
    }
    return this.widget;
  }

  /**
   * Eagerly attaches the `onTerminalInput` listener (e.g. on `session_start`)
   * so pi-troop registers ahead of sibling extensions that may also bind `↓`.
   */
  attachTerminalInput(ctx: ExtensionContext): void {
    this.ensureTerminalInputHook(ctx);
  }

  private ensureTerminalInputHook(ctx: ExtensionContext): void {
    if (!ctx.hasUI || typeof ctx.ui.onTerminalInput !== "function") return;
    if (this.unsubscribeTerminalInput && this.terminalInputCtx === ctx) return;
    if (this.unsubscribeTerminalInput) {
      try {
        this.unsubscribeTerminalInput();
      } catch {
        // Ignore prior terminal input unsubscribe errors.
      }
      this.unsubscribeTerminalInput = null;
      this.terminalInputCtx = null;
    }
    this.terminalInputCtx = ctx;
    this.unsubscribeTerminalInput = ctx.ui.onTerminalInput((data) => {
      const tui = this.tui;
      const widget = this.widget;
      const focused = tui?.getFocusedComponent?.();
      const activeUiCtx = this.mountedCtx ?? ctx;
      const editorText =
        typeof activeUiCtx.ui.getEditorText === "function"
          ? activeUiCtx.ui.getEditorText()
          : "";
      const shouldEnter = shouldEnterTreeOnTerminalInput({
        data,
        widgetMounted: Boolean(this.mountedCtx && widget && !widget.isEmpty()),
        hasSelectableRows: Boolean(widget?.hasSelectableRows()),
        hasOverlay: Boolean(this.overlayOpen || tui?.hasOverlay?.()),
        treeFocused: Boolean(widget?.focused),
        editorText,
        focusedComponent: focused,
      });
      if (!shouldEnter || !widget || !tui) {
        return undefined;
      }
      this.savedEditor = focused ?? null;
      widget.enterFocus(0);
      tui.setFocus(widget);
      tui.requestRender();
      return { consume: true };
    });
  }

  private mountWidgetIfNeeded(ctx: ExtensionContext): void {
    const widget = this.getOrCreateWidget();
    this.ensureTerminalInputHook(ctx);
    if (this.mountedCtx === ctx) {
      return;
    }
    this.mountedCtx = ctx;
    ctx.ui.setWidget(
      this.widgetKey,
      (tui, theme) => {
        this.tui = tui as TuiWithFocusIntrospection;
        widget.bindHost(tui, theme as unknown as MinimalWidgetThemeLike);
        return widget;
      },
      { placement: "belowEditor" },
    );
    ctx.ui.setStatus(this.widgetKey, undefined);
  }

  private unmountWidget(ctx: ExtensionContext | null): void {
    const targetCtx = ctx ?? this.mountedCtx;
    if (this.widget?.focused) {
      this.restoreFocusToEditor();
    }
    this.mountedCtx = null;
    if (targetCtx?.hasUI) {
      targetCtx.ui.setWidget(this.widgetKey, undefined, {
        placement: "belowEditor",
      });
      targetCtx.ui.setStatus(this.widgetKey, undefined);
    }
  }

  private restoreFocusToEditor(forwardInput?: string): void {
    const widget = this.widget;
    if (widget) {
      widget.focused = false;
    }
    const target = this.savedEditor;
    if (this.tui && target) {
      this.tui.setFocus(target);
      if (forwardInput && typeof target.handleInput === "function") {
        target.handleInput(forwardInput);
      }
      this.tui.requestRender();
    } else {
      this.tui?.requestRender();
    }
  }

  refresh(
    ctx: ExtensionContext | null,
    snapshot: TroopStatusSnapshotLike | null,
    landing: TroopLandingState | null,
  ): void {
    this.currentSnapshot =
      snapshot && snapshot.run.status !== "aborted" ? snapshot : null;
    this.currentLanding = landing;

    if (!ctx || !ctx.hasUI) return;

    const scouts = this.store.listScouts();
    const advisors = this.store.listAdvisors();
    if (!this.currentSnapshot && scouts.length === 0 && advisors.length === 0) {
      this.unmountWidget(ctx);
      return;
    }

    this.mountWidgetIfNeeded(ctx);
    this.getOrCreateWidget().update({
      snapshot: this.currentSnapshot,
      landing: this.currentLanding,
      scouts,
      advisors,
      hasFinalVerifierStream: this.store.has(FINAL_VERIFIER_AGENT_NODE_ID),
    });
  }

  handleTelemetry(
    ctx: ExtensionContext | null,
    event: AgentTelemetryEvent,
  ): void {
    this.store.applyTelemetryEvent(event);
    if (
      event.kind === "runner_event" &&
      (event.role === "scout" || event.role === "advisor")
    ) {
      this.refresh(ctx ?? this.mountedCtx, this.currentSnapshot, this.currentLanding);
    } else if (this.widget && !this.widget.isEmpty()) {
      this.widget.update({
        scouts: this.store.listScouts(),
        advisors: this.store.listAdvisors(),
        hasFinalVerifierStream: this.store.has(FINAL_VERIFIER_AGENT_NODE_ID),
      });
    }
  }

  beginNewRun(): void {
    this.store.clear({
      preserveScouts: true,
      preserveAdvisors: this.currentSnapshot === null,
    });
  }

  clearAll(ctx: ExtensionContext | null): void {
    this.closeActiveOverlay();
    this.currentSnapshot = null;
    this.currentLanding = null;
    this.store.clear();
    this.unmountWidget(ctx);
  }

  focusTreeFromShortcut(ctx: ExtensionContext): void {
    if (!ctx.hasUI) return;
    const widget = this.widget;
    const tui = this.tui;
    if (!widget || !tui || widget.isEmpty() || !widget.hasSelectableRows()) {
      return;
    }
    if (this.overlayOpen || tui.hasOverlay?.()) {
      return;
    }
    if (widget.focused) {
      this.restoreFocusToEditor();
      return;
    }
    const focused = tui.getFocusedComponent?.();
    if (isMainEditorComponent(focused)) {
      this.savedEditor = focused;
    }
    widget.enterFocus(0);
    tui.setFocus(widget);
    tui.requestRender();
  }

  async openStreamForAgent(
    ctx: ExtensionContext,
    agentNodeId: string,
  ): Promise<boolean> {
    if (this.overlayOpen) return false;
    if (!ctx.hasUI || ctx.mode !== "tui") return false;

    const focused = this.tui?.getFocusedComponent?.();
    if (isMainEditorComponent(focused)) {
      this.savedEditor = focused;
    }

    // Ensure metadata exists even for a task that has not emitted stream events yet.
    this.seedMetadataForAgent(agentNodeId);

    this.overlayOpen = true;
    try {
      const opened = await openAgentStreamOverlay({
        ctx,
        store: this.store,
        initialAgentNodeId: agentNodeId,
        getAgentIds: () => {
          const fromWidget = this.widget?.getSelectableAgentIds() ?? [];
          if (fromWidget.length > 0) return fromWidget;
          return this.store.listAgents().map((a) => a.agentNodeId);
        },
        onSteerWorker: this.onSteerWorker,
        onHandle: (handle) => {
          this.activeOverlayHandle = handle;
        },
        onCloseReady: (closeFn) => {
          this.activeOverlayClose = closeFn;
        },
      });
      return opened;
    } finally {
      this.overlayOpen = false;
      this.activeOverlayHandle = null;
      this.activeOverlayClose = null;
      this.restoreFocusToEditor();
    }
  }

  private seedMetadataForAgent(agentNodeId: string): void {
    if (this.store.has(agentNodeId)) return;
    const snap = this.currentSnapshot;
    if (!snap) return;

    if (agentNodeId.startsWith("worker:")) {
      const taskId = agentNodeId.slice("worker:".length);
      const task = snap.tasks.find((t) => t.id === taskId);
      if (task) {
        const act = snap.activeWorkerActivities?.[taskId];
        const status =
          task.status === "running"
            ? "running"
            : task.status === "integrated"
              ? "completed"
              : task.status === "failed"
                ? "failed"
                : "queued";
        this.store.upsertAgent(agentNodeId, {
          role: "worker",
          label: task.title ? `${task.id} · ${task.title}` : task.id,
          taskId: task.id,
          status,
          ...(act?.attempt !== undefined ? { attempt: act.attempt } : {}),
          ...(act?.model ? { model: act.model } : {}),
          ...(act?.thinking ? { thinking: act.thinking } : {}),
          ...(act?.difficulty || act?.tier
            ? { tier: act.difficulty ?? act.tier }
            : {}),
          ...(act?.escalatedFrom ? { escalatedFrom: act.escalatedFrom } : {}),
          ...(act?.startedAt ? { startedAt: act.startedAt } : {}),
        });
      }
    } else if (agentNodeId.startsWith("verifier:")) {
      const target = agentNodeId.slice("verifier:".length);
      if (target === "final") {
        this.store.upsertAgent(agentNodeId, {
          role: "final_verifier",
          label: "final-verify",
          status:
            snap.run.status === "verifying_final" ? "running" : "completed",
        });
      } else {
        const task = snap.tasks.find((t) => t.id === target);
        this.store.upsertAgent(agentNodeId, {
          role: "verifier",
          label: task?.title
            ? `verifier ${target} · ${task.title}`
            : `verifier ${target}`,
          taskId: target,
          status: task?.status === "verifying" ? "running" : "completed",
        });
      }
    } else if (agentNodeId.startsWith("advisor:")) {
      const rawId = agentNodeId.slice("advisor:".length);
      const act =
        snap.activeAdvisorActivities?.[agentNodeId] ??
        snap.activeAdvisorActivities?.[rawId] ??
        Object.values(snap.activeAdvisorActivities ?? {}).find(
          (a) => a.agentNodeId === agentNodeId || a.requestId === rawId,
        );
      const rec = snap.recentAdvisorRecords?.find(
        (r) =>
          `advisor:${r.requestId}` === agentNodeId || r.requestId === rawId,
      );
      if (act) {
        this.store.upsertAgent(agentNodeId, {
          role: "advisor",
          label:
            act.label ||
            (act.mode
              ? `advisor (${formatAdvisorModeLabel(act.mode)})`
              : "advisor"),
          ...(act.mode ? { advisorMode: act.mode } : {}),
          ...(act.requestId ? { requestId: act.requestId } : {}),
          ...(act.taskId ? { taskId: act.taskId } : {}),
          ...(act.model ? { model: act.model } : {}),
          ...(act.thinking ? { thinking: act.thinking } : {}),
          status: "running",
          startedAt: act.startedAt,
          lastActivityAt: act.lastActivityAt,
          ...(act.currentAction ? { currentAction: act.currentAction } : {}),
          ...(act.toolName ? { toolName: act.toolName } : {}),
          ...(act.stalled !== undefined ? { stalled: act.stalled } : {}),
        });
      } else if (rec) {
        const status =
          rec.status === "running"
            ? "running"
            : rec.status === "completed"
              ? "completed"
              : "failed";
        this.store.upsertAgent(agentNodeId, {
          role: "advisor",
          label: `advisor (${formatAdvisorModeLabel(rec.mode)})`,
          advisorMode: rec.mode,
          requestId: rec.requestId,
          ...(rec.taskId ? { taskId: rec.taskId } : {}),
          ...(rec.attempt !== undefined ? { attempt: rec.attempt } : {}),
          ...(rec.model ? { model: rec.model } : {}),
          ...(rec.thinking ? { thinking: rec.thinking } : {}),
          status,
          startedAt: rec.startedAt,
          ...(rec.endedAt ? { endedAt: rec.endedAt } : {}),
          lastActivityAt: rec.endedAt ?? rec.startedAt,
          ...(rec.error ? { error: rec.error } : {}),
          ...(rec.usage?.costUsd !== undefined
            ? { estimatedCostUsd: rec.usage.costUsd }
            : {}),
        });
        if (rec.advice) {
          this.store.appendEntry(agentNodeId, {
            ts: rec.endedAt ?? rec.startedAt,
            kind: "output",
            text: [
              `Summary (${rec.advice.confidence} confidence): ${rec.advice.summary}`,
              ...(rec.advice.rootCause
                ? [`Root cause: ${rec.advice.rootCause}`]
                : []),
              ...rec.advice.recommendations.map((r, i) => `${i + 1}. ${r}`),
            ].join("\n"),
          });
        } else if (rec.summary) {
          this.store.appendEntry(agentNodeId, {
            ts: rec.endedAt ?? rec.startedAt,
            kind: "output",
            text: rec.summary,
          });
        } else if (rec.error) {
          this.store.appendEntry(agentNodeId, {
            ts: rec.endedAt ?? rec.startedAt,
            kind: "error",
            text: rec.error,
          });
        }
      } else {
        this.store.upsertAgent(agentNodeId, {
          role: "advisor",
        });
      }
    }
  }

  private closeActiveOverlay(): void {
    const closeFn = this.activeOverlayClose;
    this.activeOverlayClose = null;
    if (closeFn) {
      try {
        closeFn();
      } catch {
        // Ignore overlay close errors.
      }
      this.activeOverlayHandle = null;
      this.overlayOpen = false;
      return;
    }
    if (this.activeOverlayHandle) {
      try {
        this.activeOverlayHandle.hide();
      } catch {
        // Ignore overlay teardown errors.
      }
      this.activeOverlayHandle = null;
    }
    this.overlayOpen = false;
  }

  dispose(ctx?: ExtensionContext | null): void {
    this.closeActiveOverlay();
    if (this.unsubscribeTerminalInput) {
      try {
        this.unsubscribeTerminalInput();
      } catch {
        // Ignore terminal input unsubscribe errors.
      }
      this.unsubscribeTerminalInput = null;
    }
    this.terminalInputCtx = null;
    this.unmountWidget(ctx ?? this.mountedCtx);
    this.widget?.dispose();
    this.widget = null;
    this.tui = null;
    this.savedEditor = null;
    this.currentSnapshot = null;
    this.currentLanding = null;
    this.store.clear();
  }
}
