import type {
  ExtensionCommandContext,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
  formatEffectiveConfig,
  formatUntrustedProjectCommandsDetails,
  type TroopCommand,
} from "../cli-format.ts";
import { PROFILE_PRESETS, VALID_PROFILES } from "../config.ts";
import { formatUsd } from "../format-utils.ts";
import type { RunConfig, TroopProfile } from "../types.ts";
import {
  DEFAULT_PROFILE,
  PROJECT_ONLY_KEYS,
  applyProfileDefaults,
  detectSuggestedFinalVerifyCommands,
  getPersistedConfigValue,
  isProjectOnlyKey,
  loadEffectiveConfig,
  loadGlobalConfig,
  loadProjectConfig,
  mergeConfigOverrides,
  resolveGlobalConfigPath,
  resolveProjectConfigPath,
  saveGlobalConfig,
  saveProjectConfig,
  serializePersistedConfig,
  setPersistedConfigKey,
  trustProjectCommands,
  unsetPersistedConfigKey,
  validatePersistedConfig,
  type ConfigurableKey,
  type PersistedTroopConfig,
  type UserConfigOptions,
} from "../user-config.ts";
import { formatError } from "./types.ts";

type ConfigScope = "global" | "project";

interface ScopedConfigAccess {
  load(scope: ConfigScope): PersistedTroopConfig;
  save(scope: ConfigScope, cfg: PersistedTroopConfig): string;
  path(scope: ConfigScope): string;
}

function createScopedConfigAccess(
  repoRoot: string | null,
  userConfigOpts?: UserConfigOptions,
): ScopedConfigAccess {
  const requireRepo = (): string => {
    if (!repoRoot) {
      throw new Error("Project config requires a Git repository");
    }
    return repoRoot;
  };
  return {
    load: (scope) =>
      scope === "project"
        ? loadProjectConfig(requireRepo())
        : loadGlobalConfig(userConfigOpts),
    save: (scope, cfg) =>
      scope === "project"
        ? saveProjectConfig(requireRepo(), cfg)
        : saveGlobalConfig(cfg, userConfigOpts),
    path: (scope) =>
      scope === "project" && repoRoot
        ? resolveProjectConfigPath(repoRoot)
        : resolveGlobalConfigPath(userConfigOpts),
  };
}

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

/**
 * Wizard scope guard: repository shell commands and protectedPaths are
 * project-level invariants and may never be saved into the global config.
 */
export function assertWizardScopeAllowed(
  scope: ConfigScope,
  key: string,
): void {
  if (scope === "global" && isProjectOnlyKey(key)) {
    throw new Error(
      `"${key}" is project-only: repository shell commands and protectedPaths belong in .pi/troop.json, never in the global ~/.pi/agent/troop.json. Switch the wizard scope to project.`,
    );
  }
}

export interface ResolveRunEffectiveOverridesOptions {
  /** Honor untrusted project shell commands for this run (e.g. via PI_TROOP_TRUST_PROJECT_COMMANDS=1). */
  trustProjectCommands?: boolean;
}

export interface ResolveRunEffectiveOverridesResult {
  overrides: Partial<RunConfig>;
  /** True when `.pi/troop.json` contained untrusted shell commands and the user declined them. */
  projectCommandsDeclined: boolean;
}

/**
 * Loads global + project config, enforces the untrusted project shell command
 * gate, merges CLI overrides, and expands intent-profile defaults (explicit
 * JSON / CLI keys always win over profile defaults), also reporting whether
 * untrusted project shell commands were explicitly declined.
 *
 * Headless sessions (`!ctx.hasUI`) fail loudly when `.pi/troop.json` contains
 * untrusted shell commands unless `PI_TROOP_TRUST_PROJECT_COMMANDS=1` (or
 * `opts.trustProjectCommands`) is set.
 */
export async function resolveRunEffectiveOverridesWithTrust(
  ctx: ExtensionContext,
  repoRoot: string,
  cliOverrides: Partial<RunConfig>,
  userConfigOpts?: UserConfigOptions,
  opts?: ResolveRunEffectiveOverridesOptions,
): Promise<ResolveRunEffectiveOverridesResult> {
  const env = userConfigOpts?.env ?? process.env;
  const trustedViaEnv = env.PI_TROOP_TRUST_PROJECT_COMMANDS === "1";
  const trustProjectCommandsForRun =
    opts?.trustProjectCommands === true || trustedViaEnv;

  let effective = loadEffectiveConfig(repoRoot, userConfigOpts, {
    trustProjectCommands: trustProjectCommandsForRun,
  });
  let projectCommandsDeclined = false;
  if (effective.deprecationWarnings.length > 0) {
    ctx.ui.notify(
      `pi-troop: ignored ${effective.deprecationWarnings.length} deprecated config setting(s); run /troop configure show for details.`,
      "warning",
    );
  }
  if (effective.projectCommandsTrustedViaFlag) {
    const sourceLabel = trustedViaEnv
      ? "PI_TROOP_TRUST_PROJECT_COMMANDS=1"
      : "trust override";
    ctx.ui.notify(
      `Honoring project shell commands from .pi/troop.json for this run (${sourceLabel}; trust not persisted).`,
      "info",
    );
  }
  if (effective.untrustedProjectShellCommands) {
    const untrusted = effective.untrustedProjectShellCommands;
    const details = formatUntrustedProjectCommandsDetails(untrusted);
    if (!ctx.hasUI) {
      throw new Error(
        `Refusing to start: .pi/troop.json contains untrusted project shell commands and this session is non-interactive.\n${details}\nSet PI_TROOP_TRUST_PROJECT_COMMANDS=1 to honor them for this run, trust them once interactively, or remove them from .pi/troop.json.`,
      );
    }
    const ok = await ctx.ui.confirm(
      "Trust project shell commands?",
      `Allow pi-troop to run project-configured shell commands from .pi/troop.json?\n\n${details}`,
    );
    if (ok) {
      trustProjectCommands(repoRoot, untrusted.fingerprint, userConfigOpts);
      effective = loadEffectiveConfig(repoRoot, userConfigOpts);
      ctx.ui.notify(
        `Trusted project shell commands for ${repoRoot} (${untrusted.fingerprint.slice(0, 12)}).`,
        "info",
      );
    } else {
      projectCommandsDeclined = true;
      ctx.ui.notify(
        "Ignored untrusted project shell commands in .pi/troop.json for this run.",
        "warning",
      );
    }
  }
  return {
    overrides: applyProfileDefaults(
      mergeConfigOverrides(effective.overrides, cliOverrides),
    ),
    projectCommandsDeclined,
  };
}

/**
 * Loads global + project config, enforces the untrusted project shell command
 * gate, merges CLI overrides, and expands intent-profile defaults (explicit
 * JSON / CLI keys always win over profile defaults).
 *
 * Headless sessions (`!ctx.hasUI`) fail loudly when `.pi/troop.json` contains
 * untrusted shell commands unless `PI_TROOP_TRUST_PROJECT_COMMANDS=1` (or
 * `opts.trustProjectCommands`) is set.
 */
export async function resolveRunEffectiveOverrides(
  ctx: ExtensionContext,
  repoRoot: string,
  cliOverrides: Partial<RunConfig>,
  userConfigOpts?: UserConfigOptions,
  opts?: ResolveRunEffectiveOverridesOptions,
): Promise<Partial<RunConfig>> {
  const { overrides } = await resolveRunEffectiveOverridesWithTrust(
    ctx,
    repoRoot,
    cliOverrides,
    userConfigOpts,
    opts,
  );
  return overrides;
}

export function describeProfile(profile: TroopProfile): string {
  const p = PROFILE_PRESETS[profile];
  const verifierSummary = p.finalAdversarialReview
    ? `${p.verifierPolicy} + final review`
    : p.verifierPolicy;
  return `thinking ${p.defaultThinking} · verifier ${verifierSummary} · proposals ${p.proposalPolicy} · plan gate ${p.planByDefault ? "on" : "off"} · auto-remediations ${p.maxAutoRemediations}`;
}

const ROLE_PREFIXES = ["scout", "worker", "verifier"] as const;
type RolePrefix = (typeof ROLE_PREFIXES)[number];

function roleModelKey(prefix: RolePrefix): ConfigurableKey {
  return `${prefix}.model` as ConfigurableKey;
}

function summarizeModels(cfg: PersistedTroopConfig): string {
  const specs = ROLE_PREFIXES.map(
    (p) => getPersistedConfigValue(cfg, roleModelKey(p)) as string | undefined,
  );
  if (specs.every((s) => s === undefined)) return "inherit";
  if (specs.every((s) => s === specs[0])) return specs[0] as string;
  return ROLE_PREFIXES.map((p, i) => `${p}=${specs[i] ?? "inherit"}`).join(
    ", ",
  );
}

function formatScopedValue(value: unknown): string {
  if (value === undefined) return "inherit";
  if (value === null) return "unlimited";
  if (Array.isArray(value)) return value.length > 0 ? value.join(" ; ") : "(none)";
  return String(value);
}

async function runConfigureWizard(
  ctx: ExtensionCommandContext,
  repoRoot: string | null,
  userConfigOpts?: UserConfigOptions,
): Promise<void> {
  const access = createScopedConfigAccess(repoRoot, userConfigOpts);
  let scope: ConfigScope = "global";

  const saveKey = (
    key: ConfigurableKey,
    mutate: (cfg: PersistedTroopConfig) => PersistedTroopConfig,
    label: string,
  ): void => {
    try {
      assertWizardScopeAllowed(scope, key);
      const saved = access.save(scope, mutate(access.load(scope)));
      ctx.ui.notify(`Updated ${label} in ${saved}.`, "info");
    } catch (err) {
      ctx.ui.notify(formatError(err), "error");
    }
  };

  const editProfile = async (): Promise<void> => {
    const cur = access.load(scope).profile;
    const optToProfile = new Map<string, TroopProfile>();
    const options: string[] = [];
    for (const p of VALID_PROFILES) {
      const label = `${p}${p === DEFAULT_PROFILE ? " (default)" : ""}${p === cur ? " [current]" : ""} — ${describeProfile(p)}`;
      optToProfile.set(label, p);
      options.push(label);
    }
    const unsetOpt = "Unset (inherit)";
    options.push(unsetOpt, "Cancel");
    const picked = await ctx.ui.select(`Profile (${scope})`, options);
    if (!picked || picked === "Cancel") return;
    if (picked === unsetOpt) {
      saveKey("profile", (c) => unsetPersistedConfigKey(c, "profile"), "profile");
      return;
    }
    const profile = optToProfile.get(picked);
    if (!profile) return;
    saveKey(
      "profile",
      (c) => setPersistedConfigKey(c, "profile", profile),
      `profile = ${profile}`,
    );
  };

  const promptModelSpec = async (
    title: string,
    current: string | undefined,
  ): Promise<string | undefined> => {
    const raw = await ctx.ui.input(
      `${title} (provider/model or provider/model:high; blank keeps ${current ?? "inherit"})`,
      "provider/model[:thinking]",
    );
    if (raw === undefined) return undefined;
    const trimmed = raw.trim();
    // Empty Enter keeps the current value; use "Inherit" to clear.
    return trimmed.length > 0 ? trimmed : undefined;
  };

  const editRoleModels = async (): Promise<void> => {
    while (true) {
      const cfg = access.load(scope);
      const optionToPrefix = new Map<string, RolePrefix>();
      const options: string[] = [];
      for (const prefix of ROLE_PREFIXES) {
        const spec = getPersistedConfigValue(cfg, roleModelKey(prefix));
        const label = `${prefix}: ${typeof spec === "string" ? spec : "inherit"}`;
        optionToPrefix.set(label, prefix);
        options.push(label);
      }
      options.push("Back");
      const picked = await ctx.ui.select(`Role models (${scope})`, options);
      if (!picked || picked === "Back") return;
      const prefix = optionToPrefix.get(picked);
      if (!prefix) return;
      const key = roleModelKey(prefix);
      const current = getPersistedConfigValue(cfg, key) as string | undefined;
      const keepOpt = `Keep current (${current ?? "inherit"})`;
      const inheritOpt = "Inherit (clear override)";
      const customOpt = "Custom model string...";
      const choice = await ctx.ui.select(`Select ${prefix} model (${scope})`, [
        keepOpt,
        inheritOpt,
        customOpt,
        ...getAvailableModelIds(ctx),
        "Cancel",
      ]);
      if (!choice || choice === "Cancel" || choice === keepOpt) continue;
      if (choice === inheritOpt) {
        saveKey(key, (c) => unsetPersistedConfigKey(c, key), `${prefix} model`);
        continue;
      }
      const spec =
        choice === customOpt
          ? await promptModelSpec(`Enter ${prefix} model`, current)
          : choice;
      if (spec === undefined) continue;
      saveKey(
        key,
        (c) => setPersistedConfigKey(c, key, spec),
        `${prefix} model = ${spec}`,
      );
    }
  };

  const editModel = async (): Promise<void> => {
    const cfg = access.load(scope);
    const summary = summarizeModels(cfg);
    const keepOpt = `Keep current (${summary})`;
    const customOpt = "Custom model string...";
    const rolesOpt = "[Customize scout / worker / verifier roles]";
    const inheritOpt = "Inherit (clear all role overrides)";
    const choice = await ctx.ui.select(
      `Model for all roles (${scope}; thinking follows the profile unless you add :thinking)`,
      [
        keepOpt,
        ...getAvailableModelIds(ctx),
        customOpt,
        rolesOpt,
        inheritOpt,
        "Cancel",
      ],
    );
    if (!choice || choice === "Cancel" || choice === keepOpt) return;
    if (choice === rolesOpt) {
      await editRoleModels();
      return;
    }
    if (choice === inheritOpt) {
      saveKey(
        "scout.model",
        (c) =>
          ROLE_PREFIXES.reduce(
            (acc, p) => unsetPersistedConfigKey(acc, roleModelKey(p)),
            c,
          ),
        "model (all roles)",
      );
      return;
    }
    const spec =
      choice === customOpt
        ? await promptModelSpec("Enter model for all roles", summary)
        : choice;
    if (spec === undefined) return;
    saveKey(
      "scout.model",
      (c) =>
        ROLE_PREFIXES.reduce(
          (acc, p) => setPersistedConfigKey(acc, roleModelKey(p), spec),
          c,
        ),
      `model (all roles) = ${spec}`,
    );
  };

  const editBudget = async (): Promise<void> => {
    const cur = access.load(scope).maxBudgetUsd;
    const customOpt = "Custom...";
    const unlimitedOpt = "Unlimited";
    const unsetOpt = "Unset (inherit)";
    const choice = await ctx.ui.select(
      `Max budget per run (${scope}; current: ${typeof cur === "number" ? formatUsd(cur) : formatScopedValue(cur)})`,
      ["$5", "$10", "$25", customOpt, unlimitedOpt, unsetOpt, "Cancel"],
    );
    if (!choice || choice === "Cancel") return;
    if (choice === unsetOpt) {
      saveKey(
        "maxBudgetUsd",
        (c) => unsetPersistedConfigKey(c, "maxBudgetUsd"),
        "maxBudgetUsd",
      );
      return;
    }
    let raw: string | undefined;
    if (choice === unlimitedOpt) raw = "unlimited";
    else if (choice === customOpt) {
      const entered = await ctx.ui.input(
        "Max budget in USD (blank keeps current)",
        "e.g. 15",
      );
      if (entered === undefined || entered.trim().length === 0) return;
      raw = entered.trim().replace(/^\$/, "");
    } else raw = choice.replace(/^\$/, "");
    const value = raw;
    saveKey(
      "maxBudgetUsd",
      (c) => setPersistedConfigKey(c, "maxBudgetUsd", value),
      `maxBudgetUsd = ${value}`,
    );
  };

  const editConcurrency = async (): Promise<void> => {
    const cur = access.load(scope).maxConcurrency;
    const customOpt = "Custom...";
    const unsetOpt = "Unset (inherit)";
    const choice = await ctx.ui.select(
      `Max parallel workers (${scope}; current: ${formatScopedValue(cur)})`,
      ["2", "3", "4", "6", "8", customOpt, unsetOpt, "Cancel"],
    );
    if (!choice || choice === "Cancel") return;
    if (choice === unsetOpt) {
      saveKey(
        "maxConcurrency",
        (c) => unsetPersistedConfigKey(c, "maxConcurrency"),
        "maxConcurrency",
      );
      return;
    }
    let value = choice;
    if (choice === customOpt) {
      const entered = await ctx.ui.input(
        "Max parallel workers (positive integer; blank keeps current)",
        "e.g. 5",
      );
      if (entered === undefined || entered.trim().length === 0) return;
      value = entered.trim();
    }
    saveKey(
      "maxConcurrency",
      (c) => setPersistedConfigKey(c, "maxConcurrency", value),
      `maxConcurrency = ${value}`,
    );
  };

  const editAutoApply = async (): Promise<void> => {
    const applyOpt = "Auto-apply clean waves";
    const keepOpt = "Keep on review branch";
    const unsetOpt = "Unset (inherit default: auto-apply)";
    const choice = await ctx.ui.select(`Landing (${scope})`, [
      applyOpt,
      keepOpt,
      unsetOpt,
      "Cancel",
    ]);
    if (!choice || choice === "Cancel") return;
    if (choice === unsetOpt) {
      saveKey(
        "autoApply",
        (c) => unsetPersistedConfigKey(c, "autoApply"),
        "autoApply",
      );
      return;
    }
    const value = choice === applyOpt ? "true" : "false";
    saveKey(
      "autoApply",
      (c) => setPersistedConfigKey(c, "autoApply", value),
      `autoApply = ${value}`,
    );
  };

  const editFinalVerify = async (): Promise<void> => {
    if (!repoRoot) {
      ctx.ui.notify(
        "finalVerifyCommands is project-only and requires a Git repository.",
        "error",
      );
      return;
    }
    if (scope !== "project") {
      ctx.ui.notify(
        "finalVerifyCommands is project-only: repository shell commands are never saved to the global ~/.pi/agent/troop.json. Switch scope to project first.",
        "warning",
      );
      return;
    }
    const cur = access.load("project").finalVerifyCommands;
    const detected = detectSuggestedFinalVerifyCommands(repoRoot);
    const detectedOpt =
      detected.length > 0 && detected.join(" ; ") !== (cur ?? []).join(" ; ")
        ? `Use detected: ${detected.join(" ; ")}`
        : undefined;
    const customOpt = "Custom (semicolon-separated)...";
    const clearOpt = "Clear (inherit)";
    const choice = await ctx.ui.select(
      `Final verify commands (project; current: ${formatScopedValue(cur)})`,
      [...(detectedOpt ? [detectedOpt] : []), customOpt, clearOpt, "Cancel"],
    );
    if (!choice || choice === "Cancel") return;
    if (choice === clearOpt) {
      saveKey(
        "finalVerifyCommands",
        (c) => unsetPersistedConfigKey(c, "finalVerifyCommands"),
        "finalVerifyCommands",
      );
      return;
    }
    let value: string;
    if (choice === detectedOpt) {
      value = JSON.stringify(detected);
    } else {
      const entered = await ctx.ui.input(
        "Final verify commands (semicolon-separated; blank keeps current)",
        detected.length > 0 ? detected.join("; ") : "npm test",
      );
      if (entered === undefined || entered.trim().length === 0) return;
      value = entered;
    }
    saveKey(
      "finalVerifyCommands",
      (c) => setPersistedConfigKey(c, "finalVerifyCommands", value),
      "finalVerifyCommands",
    );
    ctx.ui.notify(
      "New project shell commands require a one-time trust confirmation on the next run.",
      "info",
    );
  };

  while (true) {
    const targetPath = access.path(scope);
    const cfg = access.load(scope);
    const switchLabel = repoRoot
      ? `Switch scope -> ${scope === "global" ? "project (.pi/troop.json)" : "global (~/.pi/agent/troop.json)"}`
      : null;
    const actions = new Map<string, () => Promise<void>>();
    const options: string[] = [];
    const add = (label: string, fn: () => Promise<void>) => {
      actions.set(label, fn);
      options.push(label);
    };
    add(`Profile: ${formatScopedValue(cfg.profile)}`, editProfile);
    add(`Model: ${summarizeModels(cfg)}`, editModel);
    add(
      `Budget: ${typeof cfg.maxBudgetUsd === "number" ? formatUsd(cfg.maxBudgetUsd) : formatScopedValue(cfg.maxBudgetUsd)}`,
      editBudget,
    );
    add(`Concurrency: ${formatScopedValue(cfg.maxConcurrency)}`, editConcurrency);
    add(
      `Auto-apply: ${cfg.autoApply === undefined ? "inherit" : cfg.autoApply ? "on" : "off (keep on review branch)"}`,
      editAutoApply,
    );
    add(
      `Final verify commands (project only): ${scope === "project" ? formatScopedValue(cfg.finalVerifyCommands) : "n/a in global scope"}`,
      editFinalVerify,
    );
    const showLabel = "Show effective config";
    const jsonLabel = "Open JSON in editor (advanced Tier-2 keys)";
    const resetLabel = `Reset ${scope} config`;
    const menu = [
      ...(switchLabel ? [switchLabel] : []),
      ...options,
      showLabel,
      jsonLabel,
      resetLabel,
      "Done",
    ];

    const choice = await ctx.ui.select(
      `pi-troop configure [${scope}: ${targetPath}]`,
      menu,
    );
    if (!choice || choice === "Done") {
      return;
    }

    if (switchLabel && choice === switchLabel) {
      scope = scope === "global" ? "project" : "global";
      continue;
    }

    const action = actions.get(choice);
    if (action) {
      await action();
      continue;
    }

    if (choice === showLabel) {
      const effective = loadEffectiveConfig(repoRoot, userConfigOpts);
      ctx.ui.notify(formatEffectiveConfig(effective), "info");
      continue;
    }

    if (choice === jsonLabel) {
      const edited = await ctx.ui.editor(
        `Edit ${scope} config (${targetPath})`,
        `${JSON.stringify(serializePersistedConfig(cfg), null, 2)}\n`,
      );
      if (edited === undefined) continue;
      try {
        const parsed = JSON.parse(edited);
        const validated = validatePersistedConfig(parsed, {
          scope,
          sourceLabel: `${scope} config`,
        });
        if (scope === "global") {
          const blocked = PROJECT_ONLY_KEYS.filter(
            (k) => (validated as Record<string, unknown>)[k] !== undefined,
          );
          if (blocked.length > 0) {
            throw new Error(
              `${blocked.join(", ")} ${blocked.length === 1 ? "is" : "are"} project-only and cannot be saved to the global config; put ${blocked.length === 1 ? "it" : "them"} in .pi/troop.json`,
            );
          }
        }
        const saved = access.save(scope, validated);
        ctx.ui.notify(`Saved validated ${scope} config to ${saved}.`, "info");
      } catch (err) {
        ctx.ui.notify(
          `Invalid ${scope} config JSON (not saved): ${formatError(err)}`,
          "error",
        );
      }
      continue;
    }

    if (choice === resetLabel) {
      const confirmed = await ctx.ui.confirm(
        `Reset ${scope} config?`,
        `Clear all saved settings in ${targetPath}?`,
      );
      if (confirmed) {
        const saved = access.save(scope, {});
        ctx.ui.notify(`Reset ${scope} config (${saved}).`, "info");
      }
    }
  }
}

export async function handleConfigureCommand(
  ctx: ExtensionCommandContext,
  cmd: Extract<TroopCommand, { kind: "configure" }>,
  repoRoot: string | null,
  userConfigOpts?: UserConfigOptions,
): Promise<void> {
  if (cmd.action === "show") {
    const effective = loadEffectiveConfig(repoRoot, userConfigOpts);
    ctx.ui.notify(formatEffectiveConfig(effective), "info");
    return;
  }

  if (cmd.action === "wizard") {
    if (!ctx.hasUI) {
      const effective = loadEffectiveConfig(repoRoot, userConfigOpts);
      ctx.ui.notify(
        `${formatEffectiveConfig(effective)}\n\nInteractive /troop configure wizard requires a TUI session. Use /troop configure show|set|unset|reset in non-interactive mode.`,
        "info",
      );
      return;
    }
    await runConfigureWizard(ctx, repoRoot, userConfigOpts);
    return;
  }

  if (cmd.scope === "project" && !repoRoot) {
    ctx.ui.notify(
      "Project config (.pi/troop.json) requires a Git repository (could not resolve repo root from cwd).",
      "error",
    );
    return;
  }

  const access = createScopedConfigAccess(repoRoot, userConfigOpts);

  if (cmd.action === "set") {
    assertWizardScopeAllowed(cmd.scope, cmd.key);
    const updated = setPersistedConfigKey(
      access.load(cmd.scope),
      cmd.key,
      cmd.value,
    );
    const savedPath = access.save(cmd.scope, updated);
    ctx.ui.notify(
      `Updated ${cmd.scope} config (${savedPath}): ${cmd.key} = ${cmd.value}`,
      "info",
    );
    return;
  }

  if (cmd.action === "unset") {
    const updated = unsetPersistedConfigKey(access.load(cmd.scope), cmd.key);
    const savedPath = access.save(cmd.scope, updated);
    ctx.ui.notify(
      `Unset ${cmd.key} in ${cmd.scope} config (${savedPath}).`,
      "info",
    );
    return;
  }

  // action === "reset"
  const targetPath = access.path(cmd.scope);
  if (ctx.hasUI) {
    const ok = await ctx.ui.confirm(
      `Reset ${cmd.scope} config?`,
      `Clear all saved settings in ${targetPath}?`,
    );
    if (!ok) {
      ctx.ui.notify("Config reset cancelled.", "info");
      return;
    }
  }
  const savedPath = access.save(cmd.scope, {});
  ctx.ui.notify(`Reset ${cmd.scope} config (${savedPath}).`, "info");
}
