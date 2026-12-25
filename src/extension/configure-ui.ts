import type {
  ExtensionCommandContext,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
  Input,
  Key,
  SelectList,
  SettingsList,
  decodePrintableKey,
  isKeyRelease,
  matchesKey,
  truncateToWidth,
  visibleWidth,
  type Component,
  type SelectItem,
  type SelectListTheme,
  type SettingItem,
  type SettingsListTheme,
  type TuiMouseEvent,
  type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import { formatEffectiveConfig, type TroopCommand } from "../cli-format.ts";
import {
  getPersistedConfigValue,
  getWorkerDefaultModelSpec,
  loadEffectiveConfig,
  loadGlobalConfig,
  parseModelThinkingSpec,
  resolveGlobalConfigPath,
  saveGlobalConfig,
  setPersistedConfigKey,
  unsetPersistedConfigKey,
  type ConfigurableKey,
  type EffectiveConfigResult,
  type PersistedTroopConfig,
  type ThinkingLevelValue,
  type UserConfigOptions,
} from "../user-config.ts";
import { formatError } from "./types.ts";

export interface AvailableModelInfo {
  id: string;
  /** `true` if model supports reasoning, `false` if explicitly non-reasoning, `undefined` if unknown. */
  reasoning?: boolean;
}

export interface OverlaySlotDef {
  id: ConfigurableKey | "reset";
  label: string;
  description: string;
  isWorkerTier?: boolean;
  defaultsToOff?: boolean;
}

export const MODELS_OVERLAY_SLOTS: ReadonlyArray<OverlaySlotDef> = [
  {
    id: "model",
    label: "Default (all roles)",
    description: "Fallback model for all roles unless overridden below (inherits session model by default).",
  },
  {
    id: "scout.model",
    label: "Scout",
    description: "Read-only codebase research agents (inherits Default or session model by default).",
  },
  {
    id: "verifier.model",
    label: "Verifier",
    description: "Fresh-context merge-lane adversarial review (inherits Default or session model by default).",
  },
  {
    id: "worker.model",
    label: "Workers (default)",
    description: "Default implementation worker model and fallback for unset Easy/Medium/Hard tiers.",
  },
  {
    id: "worker.easy",
    label: "  Easy",
    description: "Fast/cheap worker tier for docs, isolated tests, and simple leaf tasks.",
    isWorkerTier: true,
  },
  {
    id: "worker.medium",
    label: "  Medium",
    description: "Balanced worker tier for standard feature and integration tasks.",
    isWorkerTier: true,
  },
  {
    id: "worker.hard",
    label: "  Hard",
    description: "High-capability worker tier for sensitive, complex, or escalated tasks.",
    isWorkerTier: true,
  },
  {
    id: "advisor.model",
    label: "Advisor (off by default)",
    description: "Optional stronger read-only model for plan critique, stuck diagnosis, and triage (off unless set).",
    defaultsToOff: true,
  },
  {
    id: "reset",
    label: "Reset all to inherit",
    description: "Clear all model overrides (roles inherit active Pi session model; Advisor resets to off).",
  },
];

const REASONING_PICKER_OPTIONS: ReadonlyArray<{
  value: "default" | ThinkingLevelValue;
  label: string;
  hotkey: string;
  description: string;
}> = [
  { value: "default", label: "default", hotkey: "d", description: "Inherit model default reasoning" },
  { value: "low", label: "low", hotkey: "l", description: "Fast, minimal reasoning" },
  { value: "medium", label: "medium", hotkey: "m", description: "Balanced reasoning effort" },
  { value: "high", label: "high", hotkey: "h", description: "Deep reasoning effort" },
  { value: "xhigh", label: "xhigh", hotkey: "x", description: "Maximum extended reasoning" },
  { value: "off", label: "off", hotkey: "o", description: "Disable reasoning" },
];

const SELECT_FALLBACK_SLOTS: ReadonlyArray<{
  key: ConfigurableKey;
  label: string;
  promptLabel: string;
}> = [
  {
    key: "model",
    label: "Default model (all roles)",
    promptLabel: "default model",
  },
  {
    key: "scout.model",
    label: "Scout model",
    promptLabel: "scout model",
  },
  {
    key: "verifier.model",
    label: "Verifier model",
    promptLabel: "verifier model",
  },
  {
    key: "worker.model",
    label: "Worker model",
    promptLabel: "worker model",
  },
  {
    key: "worker.easy",
    label: "  Worker tier: Easy",
    promptLabel: "easy worker model",
  },
  {
    key: "worker.medium",
    label: "  Worker tier: Medium",
    promptLabel: "medium worker model",
  },
  {
    key: "worker.hard",
    label: "  Worker tier: Hard",
    promptLabel: "hard worker model",
  },
  {
    key: "advisor.model",
    label: "Advisor model (off by default)",
    promptLabel: "advisor model",
  },
];

interface MinimalOverlayTheme {
  fg?: (token: string, text: string) => string;
  bold?: (text: string) => string;
}

function getSessionModelLabel(ctx: ExtensionContext): string | undefined {
  try {
    const rec = (
      ctx as unknown as {
        model?: { provider?: unknown; id?: unknown } | string;
      }
    ).model;
    if (typeof rec === "string" && rec.trim().length > 0) {
      return rec.trim();
    }
    if (rec && typeof rec === "object") {
      const id = typeof rec.id === "string" ? rec.id.trim() : "";
      const provider = typeof rec.provider === "string" ? rec.provider.trim() : "";
      if (id) return provider ? `${provider}/${id}` : id;
    }
  } catch {
    // Ignore unavailable session model metadata.
  }
  return undefined;
}

export function getAvailableModels(ctx: ExtensionContext): AvailableModelInfo[] {
  try {
    const registry = (
      ctx as unknown as {
        modelRegistry?: { getAvailable?: () => unknown };
      }
    ).modelRegistry;
    const avail = registry?.getAvailable?.();
    if (!Array.isArray(avail)) return [];
    const out: AvailableModelInfo[] = [];
    const seen = new Set<string>();
    for (const item of avail) {
      let id: string | undefined;
      let reasoning: boolean | undefined;
      if (typeof item === "string") {
        id = item.trim();
      } else if (item && typeof item === "object") {
        const rec = item as {
          provider?: unknown;
          id?: unknown;
          reasoning?: unknown;
        };
        if (typeof rec.id === "string" && rec.id.trim().length > 0) {
          id =
            typeof rec.provider === "string" && rec.provider.trim().length > 0
              ? `${rec.provider.trim()}/${rec.id.trim()}`
              : rec.id.trim();
        }
        if (typeof rec.reasoning === "boolean") {
          reasoning = rec.reasoning;
        }
      }
      if (id && !seen.has(id)) {
        seen.add(id);
        out.push({
          id,
          ...(reasoning !== undefined ? { reasoning } : {}),
        });
      }
    }
    return out;
  } catch {
    return [];
  }
}

function getAvailableModelIds(ctx: ExtensionContext): string[] {
  return getAvailableModels(ctx).map((m) => m.id);
}

export function isModelReasoningCapable(
  modelId: string,
  availableModels: readonly AvailableModelInfo[],
): boolean {
  const found = availableModels.find((m) => m.id === modelId);
  if (found && typeof found.reasoning === "boolean") {
    return found.reasoning;
  }
  // Custom or unknown model IDs allow reasoning selection so power users aren't blocked.
  return true;
}

export function formatOverlaySlotValue(
  cfg: PersistedTroopConfig,
  slot: OverlaySlotDef,
  sessionModel?: string,
): string {
  if (slot.id === "reset") return "";
  const explicit = getPersistedConfigValue(cfg, slot.id);
  if (explicit) return explicit;
  if (slot.defaultsToOff || slot.id === "advisor.model") {
    return "off";
  }

  const sessionLabel = sessionModel ? `inherit (${sessionModel})` : "inherit (session)";
  if (slot.isWorkerTier) {
    const workerDefault = getWorkerDefaultModelSpec(cfg.models?.worker);
    if (workerDefault) return `inherit → Workers (${workerDefault})`;
    if (cfg.models?.default) return `inherit (${cfg.models.default})`;
    return sessionLabel;
  }
  if (slot.id !== "model" && cfg.models?.default) {
    return `inherit (${cfg.models.default})`;
  }
  return sessionLabel;
}

const MAX_OVERLAY_WARNINGS_SHOWN = 5;
const MAX_LINES_PER_WARNING = 3;

function formatConfigWarningForOverlay(raw: string): string {
  const stripped = raw.replace(/^global config \([^)]*\):\s*/i, "").trim();
  return stripped.length > 0 ? stripped : raw.trim();
}

function wrapTextLines(
  text: string,
  maxWidth: number,
  maxLines: number,
): string[] {
  const limit = Math.max(8, Math.floor(maxWidth));
  const words = text.replace(/\s+/g, " ").trim().split(" ").filter(Boolean);
  if (words.length === 0) return [];
  const out: string[] = [];
  let current = "";

  for (const word of words) {
    const candidate = current ? `${current} ${word}` : word;
    if (visibleWidth(candidate) <= limit) {
      current = candidate;
      continue;
    }
    if (current) {
      out.push(current);
      if (out.length >= maxLines) {
        const lastIdx = out.length - 1;
        out[lastIdx] = truncateToWidth(`${out[lastIdx]!} …`, limit, "…");
        return out;
      }
      current = visibleWidth(word) <= limit ? word : truncateToWidth(word, limit, "…");
    } else {
      out.push(truncateToWidth(word, limit, "…"));
      if (out.length >= maxLines) {
        return out;
      }
      current = "";
    }
  }
  if (current) {
    out.push(current);
  }
  return out;
}

function filterModelPickerItems(
  allItems: readonly SelectItem[],
  filter: string,
): SelectItem[] {
  const tokens = filter
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  if (tokens.length === 0) {
    return [...allItems];
  }
  return allItems.filter((item) => {
    const valuePart =
      item.value === "__inherit__" ||
      item.value === "__clear__" ||
      item.value === "__custom__"
        ? ""
        : item.value;
    const haystack = `${item.label} ${valuePart} ${item.description ?? ""}`.toLowerCase();
    return tokens.every((tok) => haystack.includes(tok));
  });
}

function extractFilterTextInput(data: string): string | undefined {
  if (!data || isKeyRelease(data)) return undefined;
  const decoded = decodePrintableKey(data);
  if (decoded !== undefined && decoded.length > 0) {
    return decoded;
  }
  if (!/[\x00-\x1f\x7f\x1b]/.test(data)) {
    return data;
  }
  return undefined;
}

const notifiedWarningSignatures = new WeakMap<ExtensionContext, Set<string>>();

/**
 * Loads global effective config and emits a single deduplicated summary
 * warning per `ExtensionContext` for a given `(configPath, warnings)` set.
 */
export function loadEffectiveConfigWithWarnings(
  ctx: ExtensionContext,
  userConfigOpts?: UserConfigOptions,
): EffectiveConfigResult {
  const effective = loadEffectiveConfig(userConfigOpts);
  if (effective.warnings.length > 0) {
    const sig = `${effective.globalConfigPath}\0${effective.warnings.join("\n")}`;
    let seen = notifiedWarningSignatures.get(ctx);
    if (!seen) {
      seen = new Set<string>();
      notifiedWarningSignatures.set(ctx, seen);
    }
    if (!seen.has(sig)) {
      seen.add(sig);
      ctx.ui.notify(
        `pi-troop: ${effective.warnings.length} config warning(s) in ${effective.globalConfigPath}; run /troop models for details.`,
        "warning",
      );
    }
  }
  return effective;
}

// ---------------------------------------------------------------------------
// Unified SettingsList Overlay Component (`/troop models`)
// ---------------------------------------------------------------------------

export interface ModelsOverlayOptions {
  availableModels: readonly AvailableModelInfo[];
  sessionModel?: string;
  userConfigOpts?: UserConfigOptions;
  theme?: MinimalOverlayTheme;
  onRequestRender?: () => void;
  onClose: () => void;
}

type ActiveSubView =
  | { kind: "none" }
  | {
      kind: "model_picker";
      slot: OverlaySlotDef;
      allItems: SelectItem[];
      filteredItems: SelectItem[];
      filter: string;
      list: SelectList;
    }
  | { kind: "custom_input"; slot: OverlaySlotDef; input: Input; error?: string }
  | { kind: "reasoning_picker"; slot: OverlaySlotDef; modelId: string; list: SelectList };

export class TroopModelsOverlayComponent implements Component {
  private readonly availableModels: readonly AvailableModelInfo[];
  private readonly sessionModel?: string;
  private readonly userConfigOpts?: UserConfigOptions;
  private readonly theme?: MinimalOverlayTheme;
  private readonly onRequestRender?: () => void;
  private readonly onClose: () => void;

  private readonly settingsList: SettingsList;
  private selectedSlotIndex = 0;
  private subView: ActiveSubView = { kind: "none" };
  private statusNotice?: { text: string; isError?: boolean };
  private configWarnings: string[] = [];

  constructor(opts: ModelsOverlayOptions) {
    this.availableModels = opts.availableModels;
    this.sessionModel = opts.sessionModel;
    this.userConfigOpts = opts.userConfigOpts;
    this.theme = opts.theme;
    this.onRequestRender = opts.onRequestRender;
    this.onClose = opts.onClose;

    const fg = (token: string, text: string): string =>
      this.theme?.fg ? this.theme.fg(token, text) : text;
    const bold = (text: string): string =>
      this.theme?.bold ? this.theme.bold(text) : text;

    const settingsTheme: SettingsListTheme = {
      label: (text, selected) => (selected ? bold(fg("accent", text)) : text),
      value: (text, selected) =>
        selected ? fg("accent", text) : fg("muted", text),
      description: (text) => fg("dim", text),
      cursor: fg("accent", "▸ "),
      hint: () => "",
    };

    const effective = loadEffectiveConfig(this.userConfigOpts);
    const cfg = effective.globalConfig;
    this.configWarnings = [...effective.warnings];
    const items: SettingItem[] = MODELS_OVERLAY_SLOTS.map((slot) => ({
      id: slot.id,
      label: slot.label,
      description: slot.description,
      currentValue: formatOverlaySlotValue(cfg, slot, this.sessionModel),
    }));

    this.settingsList = new SettingsList(
      items,
      MODELS_OVERLAY_SLOTS.length + 1,
      settingsTheme,
      () => {},
      () => this.onClose(),
    );
  }

  getConfigWarnings(): readonly string[] {
    return this.configWarnings;
  }

  private getSelectListTheme(): SelectListTheme {
    const fg = (token: string, text: string): string =>
      this.theme?.fg ? this.theme.fg(token, text) : text;
    const bold = (text: string): string =>
      this.theme?.bold ? this.theme.bold(text) : text;
    return {
      selectedPrefix: (text) => fg("accent", text),
      selectedText: (text) => bold(fg("accent", text)),
      description: (text) => fg("dim", text),
      scrollInfo: (text) => fg("dim", text),
      noMatch: (text) => fg("dim", text),
    };
  }

  private syncSelectedIndexFromSettingsList(): void {
    const idx = (this.settingsList as unknown as { selectedIndex?: unknown })
      .selectedIndex;
    if (
      typeof idx === "number" &&
      idx >= 0 &&
      idx < MODELS_OVERLAY_SLOTS.length
    ) {
      this.selectedSlotIndex = idx;
    }
  }

  getSelectedSlot(): OverlaySlotDef {
    this.syncSelectedIndexFromSettingsList();
    return MODELS_OVERLAY_SLOTS[this.selectedSlotIndex] ?? MODELS_OVERLAY_SLOTS[0]!;
  }

  canEditReasoningForSelectedSlot(): boolean {
    const slot = this.getSelectedSlot();
    if (slot.id === "reset") return false;
    const cfg = loadGlobalConfig(this.userConfigOpts);
    const raw = getPersistedConfigValue(cfg, slot.id);
    if (!raw) return false;
    try {
      const parsed = parseModelThinkingSpec(raw);
      if (!parsed.model) return false;
      return isModelReasoningCapable(parsed.model, this.availableModels);
    } catch {
      return false;
    }
  }

  private refreshValues(): void {
    const effective = loadEffectiveConfig(this.userConfigOpts);
    const cfg = effective.globalConfig;
    this.configWarnings = [...effective.warnings];
    for (const slot of MODELS_OVERLAY_SLOTS) {
      this.settingsList.updateValue(
        slot.id,
        formatOverlaySlotValue(cfg, slot, this.sessionModel),
      );
    }
    this.onRequestRender?.();
  }

  private isOffByDefaultSlot(slot: OverlaySlotDef): boolean {
    return Boolean(slot.defaultsToOff || slot.id === "advisor.model");
  }

  private saveSlotSpec(slot: OverlaySlotDef, spec: string): void {
    if (slot.id === "reset") return;
    try {
      const updated = setPersistedConfigKey(
        loadGlobalConfig(this.userConfigOpts),
        slot.id,
        spec,
      );
      saveGlobalConfig(updated, this.userConfigOpts);
      const savedVal = getPersistedConfigValue(updated, slot.id);
      const clearedLabel = this.isOffByDefaultSlot(slot) ? "off" : "inherit";
      this.statusNotice = {
        text: savedVal
          ? `${slot.label.trim()} → ${savedVal}`
          : `${slot.label.trim()} → ${clearedLabel}`,
      };
      this.subView = { kind: "none" };
      this.refreshValues();
    } catch (err) {
      this.statusNotice = { text: formatError(err), isError: true };
      this.onRequestRender?.();
    }
  }

  private clearSlot(slot: OverlaySlotDef): void {
    if (slot.id === "reset") return;
    try {
      const updated = unsetPersistedConfigKey(
        loadGlobalConfig(this.userConfigOpts),
        slot.id,
      );
      saveGlobalConfig(updated, this.userConfigOpts);
      const clearedLabel = this.isOffByDefaultSlot(slot) ? "off" : "inherit";
      this.statusNotice = { text: `${slot.label.trim()} → ${clearedLabel}` };
      this.subView = { kind: "none" };
      this.refreshValues();
    } catch (err) {
      this.statusNotice = { text: formatError(err), isError: true };
      this.onRequestRender?.();
    }
  }

  private resetAll(): void {
    try {
      saveGlobalConfig({}, this.userConfigOpts);
      this.statusNotice = {
        text: "All slots reset (roles inherit session model; Advisor off).",
      };
      this.subView = { kind: "none" };
      this.refreshValues();
    } catch (err) {
      this.statusNotice = { text: formatError(err), isError: true };
      this.onRequestRender?.();
    }
  }

  private openReasoningPicker(slot: OverlaySlotDef, modelId: string): void {
    const items: SelectItem[] = REASONING_PICKER_OPTIONS.map((opt) => ({
      value: opt.value,
      label: `[${opt.hotkey}] ${opt.label}`,
      description: opt.description,
    }));
    const list = new SelectList(items, items.length, this.getSelectListTheme());
    list.onSelect = (item) => {
      const spec =
        item.value === "default" ? modelId : `${modelId}:${item.value}`;
      this.saveSlotSpec(slot, spec);
    };
    list.onCancel = () => {
      this.subView = { kind: "none" };
      this.onRequestRender?.();
    };
    this.subView = { kind: "reasoning_picker", slot, modelId, list };
    this.onRequestRender?.();
  }

  private openCustomInput(slot: OverlaySlotDef): void {
    const isOffSlot = this.isOffByDefaultSlot(slot);
    const input = new Input({
      placeholder: isOffSlot
        ? "provider/model[:thinking] or off (blank keeps current)"
        : "provider/model[:thinking] (blank keeps current)",
    });
    input.focused = true;
    input.onSubmit = (raw) => {
      const trimmed = raw.trim();
      if (!trimmed) {
        this.subView = { kind: "none" };
        this.onRequestRender?.();
        return;
      }
      try {
        if (slot.id !== "reset") {
          const preview = setPersistedConfigKey({}, slot.id, trimmed);
          const normalized = getPersistedConfigValue(preview, slot.id);
          if (normalized === undefined) {
            this.clearSlot(slot);
            return;
          }
          const parsed = parseModelThinkingSpec(normalized);
          if (!parsed.model) {
            throw new Error("Missing model ID");
          }
          if (
            parsed.thinking !== undefined ||
            !isModelReasoningCapable(parsed.model, this.availableModels)
          ) {
            this.saveSlotSpec(slot, normalized);
          } else {
            this.openReasoningPicker(slot, parsed.model);
          }
        }
      } catch (err) {
        this.subView = {
          kind: "custom_input",
          slot,
          input,
          error: formatError(err),
        };
        this.onRequestRender?.();
      }
    };
    input.onEscape = () => {
      this.subView = { kind: "none" };
      this.onRequestRender?.();
    };
    this.subView = { kind: "custom_input", slot, input };
    this.onRequestRender?.();
  }

  private buildModelPickerList(
    slot: OverlaySlotDef,
    items: SelectItem[],
  ): SelectList {
    const list = new SelectList(
      items,
      Math.min(12, Math.max(1, items.length)),
      this.getSelectListTheme(),
    );
    list.onSelect = (item) => {
      if (item.value === "__inherit__" || item.value === "__clear__") {
        this.clearSlot(slot);
        return;
      }
      if (item.value === "__custom__") {
        this.openCustomInput(slot);
        return;
      }
      const modelId = item.value;
      if (isModelReasoningCapable(modelId, this.availableModels)) {
        this.openReasoningPicker(slot, modelId);
      } else {
        this.saveSlotSpec(slot, modelId);
      }
    };
    list.onCancel = () => {
      this.subView = { kind: "none" };
      this.onRequestRender?.();
    };
    return list;
  }

  private updateModelPickerFilter(nextFilter: string): void {
    if (this.subView.kind !== "model_picker") return;
    const filteredItems = filterModelPickerItems(
      this.subView.allItems,
      nextFilter,
    );
    const list = this.buildModelPickerList(this.subView.slot, filteredItems);
    this.subView = {
      kind: "model_picker",
      slot: this.subView.slot,
      allItems: this.subView.allItems,
      filteredItems,
      filter: nextFilter,
      list,
    };
    this.onRequestRender?.();
  }

  private openModelPicker(slot: OverlaySlotDef): void {
    if (slot.id === "reset") {
      this.resetAll();
      return;
    }
    const clearItem: SelectItem = this.isOffByDefaultSlot(slot)
      ? {
          value: "__clear__",
          label: "Off (disabled)",
          description: "Disable advisor consultations (default; zero extra calls/cost)",
        }
      : {
          value: "__inherit__",
          label: "Inherit (clear override)",
          description: slot.isWorkerTier
            ? "Inherit from Workers (default), Default, or active session"
            : slot.id === "model"
              ? "Inherit active Pi session model"
              : "Inherit from Default (all roles) or active Pi session",
        };
    const allItems: SelectItem[] = [
      clearItem,
      {
        value: "__custom__",
        label: "Custom provider/model...",
        description: "Type an explicit provider/model or provider/model:thinking",
      },
      ...this.availableModels.map((m) => ({
        value: m.id,
        label: m.id,
        ...(m.reasoning === true
          ? { description: "reasoning" }
          : m.reasoning === false
            ? { description: "standard" }
            : {}),
      })),
    ];

    const list = this.buildModelPickerList(slot, allItems);
    this.subView = {
      kind: "model_picker",
      slot,
      allItems,
      filteredItems: allItems,
      filter: "",
      list,
    };
    this.onRequestRender?.();
  }

  invalidate(): void {
    this.settingsList.invalidate();
  }

  handleInput(data: string): void {
    if (this.subView.kind === "custom_input") {
      this.subView.input.handleInput(data);
      this.onRequestRender?.();
      return;
    }

    if (this.subView.kind === "model_picker") {
      if (isKeyRelease(data)) {
        return;
      }
      if (matchesKey(data, Key.escape)) {
        if (this.subView.filter.length > 0) {
          this.updateModelPickerFilter("");
        } else {
          this.subView = { kind: "none" };
          this.onRequestRender?.();
        }
        return;
      }
      if (matchesKey(data, Key.ctrl("c"))) {
        this.subView = { kind: "none" };
        this.onRequestRender?.();
        return;
      }
      if (matchesKey(data, Key.ctrl("u"))) {
        if (this.subView.filter.length > 0) {
          this.updateModelPickerFilter("");
        }
        return;
      }
      if (matchesKey(data, Key.backspace)) {
        if (this.subView.filter.length > 0) {
          const next = Array.from(this.subView.filter).slice(0, -1).join("");
          this.updateModelPickerFilter(next);
        }
        return;
      }
      if (
        matchesKey(data, Key.up) ||
        matchesKey(data, Key.down) ||
        matchesKey(data, Key.pageUp) ||
        matchesKey(data, Key.pageDown) ||
        matchesKey(data, Key.enter) ||
        matchesKey(data, Key.return)
      ) {
        if (this.subView.filteredItems.length > 0) {
          this.subView.list.handleInput(data);
          this.onRequestRender?.();
        }
        return;
      }
      const text = extractFilterTextInput(data);
      if (text !== undefined) {
        if (this.subView.filter.length === 0 && text.trim().length === 0) {
          return;
        }
        this.updateModelPickerFilter(this.subView.filter + text);
        return;
      }
      if (this.subView.filteredItems.length > 0) {
        this.subView.list.handleInput(data);
        this.onRequestRender?.();
      }
      return;
    }

    if (this.subView.kind === "reasoning_picker") {
      // 1-keypress hotkeys: d/l/m/h/x/o
      const lower = data.length === 1 ? data.toLowerCase() : "";
      const hotkeyMatch = REASONING_PICKER_OPTIONS.find(
        (opt) => opt.hotkey === lower,
      );
      if (hotkeyMatch) {
        const { slot, modelId } = this.subView;
        const spec =
          hotkeyMatch.value === "default"
            ? modelId
            : `${modelId}:${hotkeyMatch.value}`;
        this.saveSlotSpec(slot, spec);
        return;
      }
      this.subView.list.handleInput(data);
      this.onRequestRender?.();
      return;
    }

    // Main SettingsList view
    this.syncSelectedIndexFromSettingsList();
    const slot = this.getSelectedSlot();

    if (matchesKey(data, Key.escape) || matchesKey(data, Key.ctrl("c"))) {
      this.onClose();
      return;
    }

    if (
      matchesKey(data, Key.enter) ||
      matchesKey(data, Key.return) ||
      data === " "
    ) {
      this.openModelPicker(slot);
      return;
    }

    if (matchesKey(data, Key.backspace)) {
      if (slot.id !== "reset") {
        this.clearSlot(slot);
      }
      return;
    }

    if (data === "r" || data === "R") {
      if (slot.id !== "reset" && this.canEditReasoningForSelectedSlot()) {
        const cfg = loadGlobalConfig(this.userConfigOpts);
        const raw = getPersistedConfigValue(cfg, slot.id);
        if (raw) {
          const parsed = parseModelThinkingSpec(raw);
          if (parsed.model) {
            this.openReasoningPicker(slot, parsed.model);
          }
        }
      }
      return;
    }

    this.settingsList.handleInput(data);
    this.syncSelectedIndexFromSettingsList();
    this.onRequestRender?.();
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    // Adjust y for bordered box chrome above the active child component:
    //   y=0 top border, y=1 session subtitle, y=2 divider
    //   main settingsList: 3 (top border + subtitle + divider)
    //   reasoning_picker: 4 (top border + subtitle + divider + picker title)
    //   model_picker: 5 (top border + subtitle + divider + picker title + filter bar)
    //   custom_input: 5 (top border + subtitle + divider + title + hint)
    const innerX = Math.max(0, event.x - 2);
    if (this.subView.kind === "model_picker") {
      if (this.subView.filteredItems.length === 0) return undefined;
      const y = event.y - 5;
      if (y < 0) return undefined;
      const res = this.subView.list.handleMouse({ ...event, x: innerX, y });
      if (res) this.onRequestRender?.();
      return res;
    }
    if (this.subView.kind === "reasoning_picker") {
      const y = event.y - 4;
      if (y < 0) return undefined;
      const res = this.subView.list.handleMouse({ ...event, x: innerX, y });
      if (res) this.onRequestRender?.();
      return res;
    }
    if (this.subView.kind === "custom_input") {
      const y = event.y - 5;
      if (y !== 0) return undefined;
      const res = this.subView.input.handleMouse({ ...event, x: innerX, y });
      if (res) this.onRequestRender?.();
      return res;
    }
    const y = event.y - 3;
    if (y < 0) return undefined;
    const res = this.settingsList.handleMouse({ ...event, x: innerX, y });
    this.syncSelectedIndexFromSettingsList();
    if (res?.handled && event.button === "left" && event.type === "click") {
      this.openModelPicker(this.getSelectedSlot());
      return { handled: true };
    }
    if (res) this.onRequestRender?.();
    return res;
  }

  private padOrClampToWidth(line: string, targetWidth: number): string {
    const limit = Math.max(0, Math.floor(targetWidth));
    if (limit === 0) return "";
    const vw = visibleWidth(line);
    if (vw === limit) return line;
    if (vw < limit) return `${line}${" ".repeat(limit - vw)}`;
    const truncated = truncateToWidth(line, limit, "…");
    const tw = visibleWidth(truncated);
    return tw < limit ? `${truncated}${" ".repeat(limit - tw)}` : truncated;
  }

  render(width: number): string[] {
    const safeWidth = Math.max(30, Math.floor(width));
    const innerWidth = Math.max(10, safeWidth - 4);
    const fg = (token: string, text: string): string => {
      if (!this.theme?.fg) return text;
      try {
        return this.theme.fg(token, text);
      } catch {
        if (token === "borderMuted") {
          try {
            return this.theme.fg("dim", text);
          } catch {
            return text;
          }
        }
        return text;
      }
    };
    const bold = (text: string): string =>
      this.theme?.bold ? this.theme.bold(text) : text;

    const side = fg("borderMuted", "│");
    const boxLine = (content: string): string =>
      `${side} ${this.padOrClampToWidth(content, innerWidth)} ${side}`;
    const divider = fg("borderMuted", `├${"─".repeat(Math.max(0, safeWidth - 2))}┤`);
    const bottomBorder = fg(
      "borderMuted",
      `└${"─".repeat(Math.max(0, safeWidth - 2))}┘`,
    );

    const titlePlain = "pi-troop Models";
    const fillCount = Math.max(1, safeWidth - 4 - visibleWidth(titlePlain) - 1);
    const topBorder = this.padOrClampToWidth(
      fg("borderMuted", "┌─ ") +
        bold(fg("accent", titlePlain)) +
        fg("borderMuted", ` ${"─".repeat(fillCount)}┐`),
      safeWidth,
    );

    const sessionSubtitle = this.sessionModel
      ? fg("dim", `Session: ${this.sessionModel}`)
      : fg("dim", "All roles inherit active session model by default");

    const lines: string[] = [topBorder, boxLine(sessionSubtitle), divider];

    if (this.subView.kind === "model_picker") {
      lines.push(
        boxLine(bold(`Select model for ${this.subView.slot.label.trim()}`)),
      );
      const filterLine =
        this.subView.filter.length > 0
          ? `${fg("accent", "Filter:")} ${this.subView.filter}${fg("accent", "▏")}  ${fg("dim", `(${this.subView.filteredItems.length}/${this.subView.allItems.length})`)}`
          : fg("dim", "Filter: type to search models…");
      lines.push(boxLine(filterLine));
      if (this.subView.filteredItems.length === 0) {
        lines.push(
          boxLine(
            fg("dim", `  No matching models for "${this.subView.filter}"`),
          ),
        );
      } else {
        for (const row of this.subView.list.render(innerWidth)) {
          lines.push(boxLine(row));
        }
      }
      lines.push(divider);
      const pickerHint =
        this.subView.filter.length > 0
          ? "[↑/↓ navigate]  [Enter choose]  [Backspace delete]  [Esc clear filter]"
          : "[type to filter]  [↑/↓ navigate]  [Enter choose]  [Esc back]";
      lines.push(boxLine(fg("dim", pickerHint)));
      lines.push(bottomBorder);
      return lines;
    }

    if (this.subView.kind === "custom_input") {
      lines.push(
        boxLine(bold(`Custom model for ${this.subView.slot.label.trim()}`)),
      );
      lines.push(
        boxLine(
          fg(
            "dim",
            "Enter provider/model or provider/model:thinking (blank keeps current)",
          ),
        ),
      );
      for (const row of this.subView.input.render(innerWidth)) {
        lines.push(boxLine(row));
      }
      if (this.subView.error) {
        lines.push(boxLine(fg("error", this.subView.error)));
      }
      lines.push(divider);
      lines.push(boxLine(fg("dim", "[Enter save]  [Esc cancel]")));
      lines.push(bottomBorder);
      return lines;
    }

    if (this.subView.kind === "reasoning_picker") {
      lines.push(
        boxLine(
          bold(
            `Reasoning for ${this.subView.slot.label.trim()} (${this.subView.modelId})`,
          ),
        ),
      );
      for (const row of this.subView.list.render(innerWidth)) {
        lines.push(boxLine(row));
      }
      lines.push(divider);
      lines.push(
        boxLine(
          fg("dim", "[d/l/m/h/x/o quick-pick]  [Enter select]  [Esc back]"),
        ),
      );
      lines.push(bottomBorder);
      return lines;
    }

    // Main SettingsList view — strip SettingsList's built-in trailing hint/blank lines
    const rawSettingsLines = this.settingsList
      .render(innerWidth)
      .filter((line) => !/enter\/space to change/i.test(line));
    while (
      rawSettingsLines.length > 0 &&
      rawSettingsLines[rawSettingsLines.length - 1]!.trim().length === 0
    ) {
      rawSettingsLines.pop();
    }
    for (const row of rawSettingsLines) {
      lines.push(boxLine(row));
    }

    if (this.configWarnings.length > 0) {
      lines.push(boxLine(""));
      const count = this.configWarnings.length;
      lines.push(
        boxLine(
          bold(
            fg(
              "warning",
              `⚠ Config ${count === 1 ? "warning" : `warnings (${count})`}:`,
            ),
          ),
        ),
      );
      const shown = this.configWarnings.slice(0, MAX_OVERLAY_WARNINGS_SHOWN);
      const textBudget = Math.max(10, innerWidth - 4);
      for (const rawWarn of shown) {
        const clean = formatConfigWarningForOverlay(rawWarn);
        const wrapped = wrapTextLines(clean, textBudget, MAX_LINES_PER_WARNING);
        for (let i = 0; i < wrapped.length; i++) {
          const prefix = i === 0 ? "  • " : "    ";
          lines.push(boxLine(fg("warning", `${prefix}${wrapped[i]!}`)));
        }
      }
      const hidden = this.configWarnings.length - shown.length;
      if (hidden > 0) {
        lines.push(
          boxLine(fg("dim", `  … (+${hidden} more config warning(s))`)),
        );
      }
    }

    if (this.statusNotice) {
      lines.push(boxLine(""));
      lines.push(
        boxLine(
          fg(
            this.statusNotice.isError ? "error" : "success",
            `  ${this.statusNotice.text}`,
          ),
        ),
      );
    }

    const canReason = this.canEditReasoningForSelectedSlot();
    const slot = this.getSelectedSlot();
    const clearHint = this.isOffByDefaultSlot(slot)
      ? "[Backspace off]"
      : "[Backspace inherit]";
    const hints = [
      "[Enter/Space select]",
      ...(canReason ? ["[r reasoning]"] : []),
      ...(slot.id !== "reset" ? [clearHint] : []),
      "[Esc close]",
    ];
    lines.push(divider);
    lines.push(boxLine(fg("dim", hints.join("  "))));
    lines.push(bottomBorder);
    return lines;
  }
}

export async function runModelsOverlay(
  ctx: ExtensionCommandContext,
  userConfigOpts?: UserConfigOptions,
): Promise<void> {
  const canUseCustomOverlay =
    typeof ctx.ui.custom === "function" &&
    (ctx.mode === "tui" || ctx.mode === undefined);

  if (canUseCustomOverlay) {
    const availableModels = getAvailableModels(ctx);
    const sessionModel = getSessionModelLabel(ctx);
    await ctx.ui.custom<void>(
      (tui, theme, _keybindings, done) =>
        new TroopModelsOverlayComponent({
          availableModels,
          sessionModel,
          userConfigOpts,
          theme: theme as unknown as MinimalOverlayTheme,
          onRequestRender: () => tui.requestRender(),
          onClose: () => done(undefined),
        }),
      {
        overlay: true,
        overlayOptions: {
          width: "80%",
          maxHeight: "85%",
          anchor: "center",
        },
      },
    );
    return;
  }

  await runSelectFallbackWizard(ctx, userConfigOpts);
}

// ---------------------------------------------------------------------------
// Select-Dialog Fallback (non-TUI / RPC / test mocks without ctx.ui.custom)
// ---------------------------------------------------------------------------

function formatSlotMenuValue(
  cfg: PersistedTroopConfig,
  key: ConfigurableKey,
): string {
  const current = getPersistedConfigValue(cfg, key);
  if (current) return current;
  if (key === "advisor.model") return "off";
  if (key === "worker.easy" || key === "worker.medium" || key === "worker.hard") {
    const workerDefault = getWorkerDefaultModelSpec(cfg.models?.worker);
    if (workerDefault) return `inherit → Workers (${workerDefault})`;
  }
  if (key !== "model" && cfg.models?.default) {
    return `inherit default (${cfg.models.default})`;
  }
  return "inherit session";
}

async function editModelSlotFallback(
  ctx: ExtensionCommandContext,
  item: (typeof SELECT_FALLBACK_SLOTS)[number],
  userConfigOpts?: UserConfigOptions,
): Promise<void> {
  const cfg = loadGlobalConfig(userConfigOpts);
  const current = getPersistedConfigValue(cfg, item.key);
  const isAdvisor = item.key === "advisor.model";
  const defaultLabel = isAdvisor ? "off" : "inherit";
  const keepOpt = `Keep current (${current ?? defaultLabel})`;
  const clearOpt = isAdvisor ? "Off (disabled)" : "Inherit (clear override)";
  const customOpt = "Custom provider/model[:thinking]...";
  const availableModels = getAvailableModels(ctx);

  const choice = await ctx.ui.select(`Select ${item.promptLabel}`, [
    keepOpt,
    clearOpt,
    customOpt,
    ...getAvailableModelIds(ctx),
    "Cancel",
  ]);
  if (!choice || choice === "Cancel" || choice === keepOpt) return;

  try {
    if (choice === clearOpt) {
      const saved = saveGlobalConfig(
        unsetPersistedConfigKey(loadGlobalConfig(userConfigOpts), item.key),
        userConfigOpts,
      );
      ctx.ui.notify(
        isAdvisor
          ? `Disabled advisor (cleared ${item.key}) in ${saved}.`
          : `Cleared ${item.key} in ${saved}.`,
        "info",
      );
      return;
    }

    let spec: string | undefined = choice;
    if (choice === customOpt) {
      const raw = await ctx.ui.input(
        `Enter ${item.promptLabel} (provider/model or provider/model:high; blank keeps ${current ?? defaultLabel})`,
        isAdvisor ? "provider/model[:thinking] or off" : "provider/model[:thinking]",
      );
      if (raw === undefined || raw.trim().length === 0) return;
      spec = raw.trim();
    } else if (
      availableModels.some((m) => m.id === choice && m.reasoning === true)
    ) {
      const reasoningChoice = await ctx.ui.select(
        `Select reasoning for ${choice}`,
        ["default", "low", "medium", "high", "xhigh", "off"],
      );
      if (!reasoningChoice) return;
      if (reasoningChoice !== "default") {
        spec = `${choice}:${reasoningChoice}`;
      }
    }

    const updated = setPersistedConfigKey(
      loadGlobalConfig(userConfigOpts),
      item.key,
      spec,
    );
    const saved = saveGlobalConfig(updated, userConfigOpts);
    const normalized = getPersistedConfigValue(updated, item.key);
    ctx.ui.notify(
      normalized !== undefined
        ? `Updated ${item.key} = ${normalized} in ${saved}.`
        : isAdvisor
          ? `Disabled advisor (cleared ${item.key}) in ${saved}.`
          : `Cleared ${item.key} in ${saved}.`,
      "info",
    );
  } catch (err) {
    ctx.ui.notify(formatError(err), "error");
  }
}

async function runSelectFallbackWizard(
  ctx: ExtensionCommandContext,
  userConfigOpts?: UserConfigOptions,
): Promise<void> {
  const configPath = resolveGlobalConfigPath(userConfigOpts);

  while (true) {
    const cfg = loadGlobalConfig(userConfigOpts);
    const labelToItem = new Map<string, (typeof SELECT_FALLBACK_SLOTS)[number]>();
    const slotOptions: string[] = [];

    for (const item of SELECT_FALLBACK_SLOTS) {
      const label = `${item.label}: ${formatSlotMenuValue(cfg, item.key)}`;
      labelToItem.set(label, item);
      slotOptions.push(label);
    }

    const showLabel = "Show effective config";
    const resetLabel = "Reset config";
    const choice = await ctx.ui.select(
      `pi-troop configure (${configPath})`,
      [...slotOptions, showLabel, resetLabel, "Done"],
    );
    if (!choice || choice === "Done") return;

    const item = labelToItem.get(choice);
    if (item) {
      await editModelSlotFallback(ctx, item, userConfigOpts);
      continue;
    }

    if (choice === showLabel) {
      const effective = loadEffectiveConfig(userConfigOpts);
      ctx.ui.notify(formatEffectiveConfig(effective), "info");
      continue;
    }

    if (choice === resetLabel) {
      const confirmed = await ctx.ui.confirm(
        "Reset config?",
        `Clear all saved settings in ${configPath}?`,
      );
      if (confirmed) {
        const saved = saveGlobalConfig({}, userConfigOpts);
        ctx.ui.notify(`Reset config (${saved}).`, "info");
      }
    }
  }
}

export async function handleConfigureCommand(
  ctx: ExtensionCommandContext,
  cmd: Extract<TroopCommand, { kind: "configure" }>,
  userConfigOpts?: UserConfigOptions,
): Promise<void> {
  if (cmd.action === "show") {
    const effective = loadEffectiveConfig(userConfigOpts);
    ctx.ui.notify(formatEffectiveConfig(effective), "info");
    return;
  }

  if (cmd.action === "wizard") {
    if (!ctx.hasUI) {
      const effective = loadEffectiveConfig(userConfigOpts);
      ctx.ui.notify(
        `${formatEffectiveConfig(effective)}\n\nInteractive /troop models overlay requires a TUI session.`,
        "info",
      );
      return;
    }
    await runModelsOverlay(ctx, userConfigOpts);
    return;
  }

  if (cmd.action === "set") {
    const updated = setPersistedConfigKey(
      loadGlobalConfig(userConfigOpts),
      cmd.key,
      cmd.value,
    );
    const savedPath = saveGlobalConfig(updated, userConfigOpts);
    const normalized = getPersistedConfigValue(updated, cmd.key);
    ctx.ui.notify(
      normalized !== undefined
        ? `Updated config (${savedPath}): ${cmd.key} = ${normalized}`
        : `Cleared ${cmd.key} in config (${savedPath}).`,
      "info",
    );
    return;
  }

  if (cmd.action === "unset") {
    const updated = unsetPersistedConfigKey(
      loadGlobalConfig(userConfigOpts),
      cmd.key,
    );
    const savedPath = saveGlobalConfig(updated, userConfigOpts);
    ctx.ui.notify(`Unset ${cmd.key} in config (${savedPath}).`, "info");
    return;
  }

  // action === "reset"
  const targetPath = resolveGlobalConfigPath(userConfigOpts);
  if (ctx.hasUI) {
    const ok = await ctx.ui.confirm(
      "Reset config?",
      `Clear all saved settings in ${targetPath}?`,
    );
    if (!ok) {
      ctx.ui.notify("Config reset cancelled.", "info");
      return;
    }
  }
  const savedPath = saveGlobalConfig({}, userConfigOpts);
  ctx.ui.notify(`Reset config (${savedPath}).`, "info");
}
