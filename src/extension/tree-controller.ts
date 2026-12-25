import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  type Component,
  type OverlayHandle,
  type TUI,
  isKeyRelease,
  matchesKey,
} from "@earendil-works/pi-tui";
import type { TroopStatusSnapshotLike } from "../cli-format.ts";
import type { AgentTelemetryEvent, TaskInspection } from "../types.ts";
import { openAgentStreamOverlay } from "./agent-stream-overlay.ts";
import {
  AgentStreamStore,
  FINAL_VERIFIER_AGENT_NODE_ID,
  workerAgentNodeId,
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
  getSnapshot?: () => TroopStatusSnapshotLike | null | undefined;
  getTaskInspection?: (taskId: string) => TaskInspection | null | undefined;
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
  private readonly getSnapshot?: TroopTreeControllerOptions["getSnapshot"];
  private readonly getTaskInspection?: TroopTreeControllerOptions["getTaskInspection"];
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
    this.getSnapshot = opts.getSnapshot;
    this.getTaskInspection = opts.getTaskInspection;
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

    if (this.currentSnapshot) {
      for (const agent of this.store.listAgents()) {
        if (
          agent.role === "worker" ||
          agent.role === "verifier" ||
          agent.role === "final_verifier"
        ) {
          this.seedMetadataForAgent(agent.agentNodeId);
        }
      }
    }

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

    // Ensure metadata and persisted SQLite/snapshot context exist even for a task
    // that has not emitted stream events yet (pending, blocked, failed, post-/reload).
    this.seedMetadataForAgent(agentNodeId);

    const wrappedSteer = this.onSteerWorker
      ? async (
          taskId: string,
          message: string,
        ): Promise<{ ok: boolean; detail?: string }> => {
          const res = await this.onSteerWorker!(taskId, message);
          if (res.ok) {
            this.seedMetadataForAgent(workerAgentNodeId(taskId));
          }
          return res;
        }
      : undefined;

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
        onBeforeSwitchAgent: (nextId) => {
          this.seedMetadataForAgent(nextId);
        },
        onSteerWorker: wrappedSteer,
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

  private resolveLatestSnapshot(): TroopStatusSnapshotLike | null {
    if (typeof this.getSnapshot === "function") {
      try {
        const fresh = this.getSnapshot();
        if (fresh && fresh.run.status !== "aborted") {
          this.currentSnapshot = fresh;
          return fresh;
        }
      } catch {
        // Fall back to cached snapshot when live controller query is unavailable.
      }
    }
    return this.currentSnapshot;
  }

  private resolveTaskInspection(taskId: string): TaskInspection | null {
    if (typeof this.getTaskInspection !== "function") return null;
    try {
      return this.getTaskInspection(taskId) ?? null;
    } catch {
      return null;
    }
  }

  private seedMetadataForAgent(agentNodeId: string): void {
    const snap = this.resolveLatestSnapshot();
    if (!snap) return;

    let taskInspection: TaskInspection | null = null;
    if (agentNodeId.startsWith("worker:")) {
      const taskId = agentNodeId.slice("worker:".length);
      if (taskId) {
        taskInspection = this.resolveTaskInspection(taskId);
      }
    } else if (
      agentNodeId.startsWith("verifier:") &&
      agentNodeId !== FINAL_VERIFIER_AGENT_NODE_ID
    ) {
      const taskId = agentNodeId.slice("verifier:".length);
      if (taskId) {
        taskInspection = this.resolveTaskInspection(taskId);
      }
    }

    this.store.hydrateFromSnapshot(agentNodeId, snap, { taskInspection });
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
