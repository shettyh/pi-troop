import type {
  ExtensionCommandContext,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { formatEffectiveConfig, type TroopCommand } from "../cli-format.ts";
import {
  getPersistedConfigValue,
  loadEffectiveConfig,
  loadGlobalConfig,
  resolveGlobalConfigPath,
  saveGlobalConfig,
  setPersistedConfigKey,
  unsetPersistedConfigKey,
  type ConfigurableKey,
  type EffectiveConfigResult,
  type PersistedTroopConfig,
  type UserConfigOptions,
} from "../user-config.ts";
import { formatError } from "./types.ts";

const MODEL_SLOT_ITEMS: ReadonlyArray<{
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
    key: "worker.model",
    label: "Worker model",
    promptLabel: "worker model",
  },
  {
    key: "verifier.model",
    label: "Verifier model",
    promptLabel: "verifier model",
  },
];

function getAvailableModelIds(ctx: ExtensionCommandContext): string[] {
  try {
    const registry = (
      ctx as unknown as {
        modelRegistry?: { getAvailable?: () => unknown };
      }
    ).modelRegistry;
    const avail = registry?.getAvailable?.();
    if (!Array.isArray(avail)) return [];
    const out: string[] = [];
    const seen = new Set<string>();
    for (const item of avail) {
      let id: string | undefined;
      if (typeof item === "string") {
        id = item.trim();
      } else if (item && typeof item === "object") {
        const rec = item as { provider?: unknown; id?: unknown };
        if (typeof rec.id === "string" && rec.id.trim().length > 0) {
          id =
            typeof rec.provider === "string" && rec.provider.trim().length > 0
              ? `${rec.provider.trim()}/${rec.id.trim()}`
              : rec.id.trim();
        }
      }
      if (id && !seen.has(id)) {
        seen.add(id);
        out.push(id);
      }
    }
    return out;
  } catch {
    return [];
  }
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
        `pi-troop: ${effective.warnings.length} config warning(s) in ${effective.globalConfigPath}; run /troop configure show for details.`,
        "warning",
      );
    }
  }
  return effective;
}

function formatSlotMenuValue(
  cfg: PersistedTroopConfig,
  key: ConfigurableKey,
): string {
  const current = getPersistedConfigValue(cfg, key);
  if (current) return current;
  if (key !== "model" && cfg.models?.default) {
    return `inherit default (${cfg.models.default})`;
  }
  return "inherit session";
}

async function editModelSlot(
  ctx: ExtensionCommandContext,
  item: (typeof MODEL_SLOT_ITEMS)[number],
  userConfigOpts?: UserConfigOptions,
): Promise<void> {
  const cfg = loadGlobalConfig(userConfigOpts);
  const current = getPersistedConfigValue(cfg, item.key);
  const keepOpt = `Keep current (${current ?? "inherit"})`;
  const inheritOpt = "Inherit (clear override)";
  const customOpt = "Custom provider/model[:thinking]...";

  const choice = await ctx.ui.select(`Select ${item.promptLabel}`, [
    keepOpt,
    inheritOpt,
    customOpt,
    ...getAvailableModelIds(ctx),
    "Cancel",
  ]);
  if (!choice || choice === "Cancel" || choice === keepOpt) return;

  try {
    if (choice === inheritOpt) {
      const saved = saveGlobalConfig(
        unsetPersistedConfigKey(loadGlobalConfig(userConfigOpts), item.key),
        userConfigOpts,
      );
      ctx.ui.notify(`Cleared ${item.key} in ${saved}.`, "info");
      return;
    }

    let spec: string | undefined = choice;
    if (choice === customOpt) {
      const raw = await ctx.ui.input(
        `Enter ${item.promptLabel} (provider/model or provider/model:high; blank keeps ${current ?? "inherit"})`,
        "provider/model[:thinking]",
      );
      if (raw === undefined || raw.trim().length === 0) return;
      spec = raw.trim();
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
        : `Cleared ${item.key} in ${saved}.`,
      "info",
    );
  } catch (err) {
    ctx.ui.notify(formatError(err), "error");
  }
}

async function runConfigureWizard(
  ctx: ExtensionCommandContext,
  userConfigOpts?: UserConfigOptions,
): Promise<void> {
  const configPath = resolveGlobalConfigPath(userConfigOpts);

  while (true) {
    const cfg = loadGlobalConfig(userConfigOpts);
    const labelToItem = new Map<string, (typeof MODEL_SLOT_ITEMS)[number]>();
    const slotOptions: string[] = [];

    for (const item of MODEL_SLOT_ITEMS) {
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
      await editModelSlot(ctx, item, userConfigOpts);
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
        `${formatEffectiveConfig(effective)}\n\nInteractive /troop configure wizard requires a TUI session. Use /troop configure show|set|unset|reset in non-interactive mode.`,
        "info",
      );
      return;
    }
    await runConfigureWizard(ctx, userConfigOpts);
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
