import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  DEFAULT_PROTECTED_PATHS,
  DEFAULT_RUN_CONFIG,
  VALID_ROLES,
  resolveRunConfig,
} from "./config.ts";
import { isPlainObject, writeFileAtomic } from "./io.ts";
import type { RoleModelOverride, RunConfig, TroopRole } from "./types.ts";

export const VALID_THINKING_LEVELS = Object.freeze([
  "off", "minimal", "low", "medium", "high", "xhigh", "max",
] as const);
export type ThinkingLevelValue = (typeof VALID_THINKING_LEVELS)[number];
const VALID_THINKING_SET = new Set<string>(VALID_THINKING_LEVELS);

export const MODEL_SLOTS = Object.freeze(["default", "scout", "worker", "verifier"] as const);
export type ModelSlot = (typeof MODEL_SLOTS)[number];
const MODEL_SLOT_SET = new Set<string>(MODEL_SLOTS);

export const CONFIGURABLE_KEYS = Object.freeze([
  "model", "scout.model", "worker.model", "verifier.model",
] as const);
export type ConfigurableKey = (typeof CONFIGURABLE_KEYS)[number];

const KEY_TO_SLOT: Readonly<Record<string, ModelSlot>> = Object.freeze({
  model: "default",
  "default.model": "default",
  "scout.model": "scout",
  "worker.model": "worker",
  "verifier.model": "verifier",
});

const ROLE_SLOTS: ReadonlyArray<readonly [Exclude<ModelSlot, "default">, TroopRole]> =
  Object.freeze([
    ["scout", "troop-scout"],
    ["worker", "troop-worker"],
    ["verifier", "troop-verifier"],
  ]);

const LEGACY_ROLE_TO_SLOT: Readonly<Record<TroopRole, Exclude<ModelSlot, "default">>> =
  Object.freeze({
    "troop-scout": "scout",
    "troop-worker": "worker",
    "troop-verifier": "verifier",
  });

/**
 * Retired top-level keys from earlier troop.json versions. Legacy files still
 * load cleanly: retired keys are ignored with a warning and dropped on next save.
 */
export const RETIRED_PERSISTED_KEYS: ReadonlySet<string> = new Set<string>([
  "profile", "maxConcurrency", "maxBudgetUsd", "autoApply", "verifierPolicy",
  "finalAdversarialReview", "requireFreshVerifier", "complexityModels",
  "proposalPolicy", "maxAutoRemediations", "maxAutoAmendments",
  "scoutToolBudget", "verifierToolBudget", "subagentTimeoutMs",
  "worktreeNodeModulesMode", "preserveVerifyCachePaths", "protectedPaths",
  "worktreeSetupCommand", "perMergeVerifyCommands", "finalVerifyCommands",
  "trustedProjectCommands", "workerExecutionMode", "maxTotalSpawns",
  "stallTimeoutMs", "maxProposedTasksPerRun", "maxProposalDepth",
]);

const RETIRED_THINKING_KEYS = new Set<string>([
  "scout.thinking", "worker.thinking", "verifier.thinking",
]);

export interface PersistedModelsConfig {
  default?: string;
  scout?: string;
  worker?: string;
  verifier?: string;
}

export interface PersistedTroopConfig {
  models?: PersistedModelsConfig;
}

export interface UserConfigOptions {
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
}

export type ConfigSource = "default" | "global";

export interface EffectiveConfigResult {
  config: RunConfig;
  overrides: Partial<RunConfig>;
  globalConfigPath: string;
  globalConfigExists: boolean;
  globalConfig: PersistedTroopConfig;
  sources: Record<ConfigurableKey, ConfigSource>;
  /** Non-fatal warnings for retired keys or migrated legacy `roleModels`. */
  warnings: string[];
}

export interface ParsedModelThinkingSpec {
  model?: string;
  thinking?: ThinkingLevelValue;
  clear?: boolean;
}

export function resolveGlobalConfigPath(opts?: UserConfigOptions): string {
  const override = (opts?.env ?? process.env).PI_TROOP_GLOBAL_CONFIG?.trim();
  if (override) return path.resolve(override);
  return path.join(opts?.homeDir ?? os.homedir(), ".pi", "agent", "troop.json");
}

export function isValidThinkingLevel(value: string): value is ThinkingLevelValue {
  return VALID_THINKING_SET.has(value.trim().toLowerCase());
}

export function parseModelThinkingSpec(raw: string): ParsedModelThinkingSpec {
  const trimmed = raw.trim();
  if (!trimmed) throw new Error("Model specification cannot be empty");
  const lower = trimmed.toLowerCase();
  if (lower === "inherit" || lower === "none") return { clear: true };

  const lastColon = trimmed.lastIndexOf(":");
  if (lastColon !== -1) {
    const suffix = trimmed.slice(lastColon + 1).trim().toLowerCase();
    if (VALID_THINKING_SET.has(suffix)) {
      const modelPart = trimmed.slice(0, lastColon).trim();
      if (!modelPart) {
        throw new Error(
          `Invalid model specification "${raw}": missing model name before ":${suffix}"`,
        );
      }
      const modelLower = modelPart.toLowerCase();
      if (modelLower === "inherit" || modelLower === "none") {
        throw new Error(
          `Invalid model specification "${raw}": cannot attach ":${suffix}" to "${modelPart}" (use "inherit" or "none" alone to clear)`,
        );
      }
      if (/\s/.test(modelPart)) {
        throw new Error(
          `Invalid model specification "${raw}": model name must not contain whitespace`,
        );
      }
      return { model: modelPart, thinking: suffix as ThinkingLevelValue };
    }
  }
  if (/\s/.test(trimmed)) {
    throw new Error(
      `Invalid model specification "${raw}": model name must not contain whitespace`,
    );
  }
  return { model: trimmed };
}

export function isConfigurableKey(key: string): key is ConfigurableKey {
  return (CONFIGURABLE_KEYS as readonly string[]).includes(key);
}

export function resolveConfigurableKey(key: string): ConfigurableKey | null {
  if (key === "default.model") return "model";
  return isConfigurableKey(key) ? key : null;
}

function assertSlotForKey(key: string): ModelSlot {
  const slot = KEY_TO_SLOT[key];
  if (slot) return slot;
  if (RETIRED_PERSISTED_KEYS.has(key) || RETIRED_THINKING_KEYS.has(key)) {
    throw new Error(
      `Config key "${key}" was retired; troop.json now only configures models (provider/model[:thinking]). Supported keys: ${CONFIGURABLE_KEYS.join(", ")}`,
    );
  }
  throw new Error(
    `Unknown config key "${key}". Supported keys: ${CONFIGURABLE_KEYS.join(", ")}`,
  );
}

function normalizeModelSpecString(
  raw: unknown,
  fieldLabel: string,
  prefix: string,
): string | undefined {
  if (typeof raw !== "string" || raw.trim().length === 0) {
    throw new Error(
      `${prefix}Invalid ${fieldLabel}: expected a non-empty model string (provider/model[:thinking])`,
    );
  }
  let spec: ParsedModelThinkingSpec;
  try {
    spec = parseModelThinkingSpec(raw);
  } catch (err) {
    throw new Error(
      `${prefix}Invalid ${fieldLabel}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (spec.clear || !spec.model) return undefined;
  return spec.thinking ? `${spec.model}:${spec.thinking}` : spec.model;
}

function migrateLegacyRoleModels(
  rawRoleModels: unknown,
  target: PersistedModelsConfig,
  prefix: string,
  warnings?: string[],
): void {
  if (!isPlainObject(rawRoleModels)) {
    throw new Error(`${prefix}Invalid "roleModels": expected an object`);
  }
  let migratedAny = false;
  for (const [roleKey, roleVal] of Object.entries(rawRoleModels)) {
    if (!(VALID_ROLES as readonly string[]).includes(roleKey)) {
      throw new Error(
        `${prefix}Invalid role "${roleKey}" in "roleModels". Expected one of: ${VALID_ROLES.join(", ")}`,
      );
    }
    if (!isPlainObject(roleVal)) {
      throw new Error(`${prefix}Invalid "roleModels.${roleKey}": expected an object with "model"`);
    }
    const slot = LEGACY_ROLE_TO_SLOT[roleKey as TroopRole];
    if (roleVal.model !== undefined) {
      let specStr = normalizeModelSpecString(roleVal.model, `"roleModels.${roleKey}.model"`, prefix);
      if (roleVal.thinking !== undefined) {
        if (typeof roleVal.thinking !== "string" || !isValidThinkingLevel(roleVal.thinking)) {
          throw new Error(
            `${prefix}Invalid "roleModels.${roleKey}.thinking": expected one of ${VALID_THINKING_LEVELS.join(", ")}`,
          );
        }
        const normThinking = roleVal.thinking.trim().toLowerCase();
        if (specStr !== undefined) {
          if (parseModelThinkingSpec(specStr).thinking) {
            warnings?.push(
              `${prefix}Ignored separate "roleModels.${roleKey}.thinking" because model "${specStr}" already specifies thinking.`,
            );
          } else {
            specStr = `${specStr}:${normThinking}`;
          }
        }
      }
      if (specStr !== undefined && target[slot] === undefined) {
        target[slot] = specStr;
        migratedAny = true;
      }
    } else if (roleVal.thinking !== undefined) {
      if (typeof roleVal.thinking !== "string" || !isValidThinkingLevel(roleVal.thinking)) {
        throw new Error(
          `${prefix}Invalid "roleModels.${roleKey}.thinking": expected one of ${VALID_THINKING_LEVELS.join(", ")}`,
        );
      }
      warnings?.push(
        `${prefix}Ignored "roleModels.${roleKey}.thinking" without a model (troop.json requires "provider/model[:thinking]").`,
      );
    }
  }
  if (migratedAny) {
    warnings?.push(`${prefix}Migrated legacy "roleModels" to "models" (will be rewritten on next save).`);
  } else {
    warnings?.push(`${prefix}Ignored legacy "roleModels" (use "models" instead; dropped on next save).`);
  }
}

export function validatePersistedConfig(
  raw: unknown,
  opts?: { sourceLabel?: string; warnings?: string[] },
): PersistedTroopConfig {
  const prefix = opts?.sourceLabel ? `${opts.sourceLabel}: ` : "";
  const warnings = opts?.warnings;
  if (!isPlainObject(raw)) {
    throw new Error(`${prefix}Config must be a JSON object`);
  }

  for (const key of Object.keys(raw)) {
    if (key === "$schema" || key === "models" || key === "roleModels") continue;
    if (RETIRED_PERSISTED_KEYS.has(key)) {
      warnings?.push(
        `${prefix}Ignored retired config key "${key}" (troop.json is now models-only; dropped on next save).`,
      );
      continue;
    }
    throw new Error(`${prefix}Unknown config key "${key}". Allowed keys: models`);
  }

  const models: PersistedModelsConfig = {};
  if (raw.models !== undefined) {
    if (!isPlainObject(raw.models)) {
      throw new Error(
        `${prefix}Invalid "models": expected an object with optional keys ${MODEL_SLOTS.join(", ")}`,
      );
    }
    for (const [slot, val] of Object.entries(raw.models)) {
      if (!MODEL_SLOT_SET.has(slot)) {
        throw new Error(
          `${prefix}Unknown model slot "${slot}" in "models". Expected one of: ${MODEL_SLOTS.join(", ")}`,
        );
      }
      if (val === undefined) continue;
      const normalized = normalizeModelSpecString(val, `"models.${slot}"`, prefix);
      if (normalized !== undefined) models[slot as ModelSlot] = normalized;
    }
  }
  if (raw.roleModels !== undefined) {
    migrateLegacyRoleModels(raw.roleModels, models, prefix, warnings);
  }
  return Object.keys(models).length > 0 ? { models } : {};
}

function readGlobalConfigFile(filePath: string): {
  exists: boolean;
  config: PersistedTroopConfig;
  warnings: string[];
} {
  if (!fs.existsSync(filePath)) return { exists: false, config: {}, warnings: [] };
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch (err) {
    const label = err instanceof SyntaxError ? "Malformed JSON in" : "Failed to read";
    throw new Error(
      `${label} global config (${filePath}): ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  const warnings: string[] = [];
  const config = validatePersistedConfig(parsed, {
    sourceLabel: `global config (${filePath})`,
    warnings,
  });
  return { exists: true, config, warnings };
}

export function loadGlobalConfig(opts?: UserConfigOptions): PersistedTroopConfig {
  return readGlobalConfigFile(resolveGlobalConfigPath(opts)).config;
}

export function saveGlobalConfig(
  cfg: PersistedTroopConfig,
  opts?: UserConfigOptions,
): string {
  const filePath = resolveGlobalConfigPath(opts);
  const validated = validatePersistedConfig(cfg, {
    sourceLabel: `global config (${filePath})`,
  });
  writeFileAtomic(filePath, `${JSON.stringify(validated, null, 2)}\n`, { mode: 0o600 });
  return filePath;
}

/**
 * Expands `{ default?, scout?, worker?, verifier? }` into per-role overrides.
 * Omitting `:thinking` leaves `thinking` undefined so `pi-subagents` inherits
 * Pi's active session thinking consistently in delegation and `rpc_detached`.
 */
export function resolveRoleModels(
  models: PersistedModelsConfig | undefined,
): Partial<Record<TroopRole, RoleModelOverride>> | undefined {
  if (!models) return undefined;
  const out: Partial<Record<TroopRole, RoleModelOverride>> = {};
  for (const [slot, role] of ROLE_SLOTS) {
    const rawSpec = models[slot] ?? models.default;
    if (!rawSpec) continue;
    const parsed = parseModelThinkingSpec(rawSpec);
    if (!parsed.clear && parsed.model) {
      out[role] = {
        model: parsed.model,
        ...(parsed.thinking !== undefined ? { thinking: parsed.thinking } : {}),
      };
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function loadEffectiveConfig(opts?: UserConfigOptions): EffectiveConfigResult {
  const globalConfigPath = resolveGlobalConfigPath(opts);
  const loaded = readGlobalConfigFile(globalConfigPath);
  const roleModels = resolveRoleModels(loaded.config.models);
  const overrides: Partial<RunConfig> = roleModels ? { roleModels } : {};
  const config = resolveRunConfig(overrides);
  const models = loaded.config.models;

  return {
    config,
    overrides,
    globalConfigPath,
    globalConfigExists: loaded.exists,
    globalConfig: loaded.config,
    sources: {
      model: models?.default !== undefined ? "global" : "default",
      "scout.model": models?.scout !== undefined ? "global" : "default",
      "worker.model": models?.worker !== undefined ? "global" : "default",
      "verifier.model": models?.verifier !== undefined ? "global" : "default",
    },
    warnings: loaded.warnings,
  };
}

export function setPersistedConfigKey(
  cfg: PersistedTroopConfig,
  key: string,
  rawValue: string,
): PersistedTroopConfig {
  const slot = assertSlotForKey(key);
  const normalized = normalizeModelSpecString(rawValue, `"${key}"`, "");
  const models: PersistedModelsConfig = { ...cfg.models };
  if (normalized === undefined) delete models[slot];
  else models[slot] = normalized;
  return Object.keys(models).length > 0 ? { models } : {};
}

export function unsetPersistedConfigKey(
  cfg: PersistedTroopConfig,
  key: string,
): PersistedTroopConfig {
  const slot = assertSlotForKey(key);
  const models: PersistedModelsConfig = { ...cfg.models };
  delete models[slot];
  return Object.keys(models).length > 0 ? { models } : {};
}

export function getPersistedConfigValue(
  cfg: PersistedTroopConfig,
  key: string,
): string | undefined {
  return cfg.models?.[assertSlotForKey(key)];
}

function readTextFileSafe(filePath: string): string | undefined {
  try {
    return fs.readFileSync(filePath, "utf8");
  } catch {
    return undefined;
  }
}

/**
 * Suggests project `finalVerifyCommands` from repository manifests
 * (package.json scripts, Cargo.toml, go.mod, pyproject.toml, Makefile targets).
 */
export function detectSuggestedFinalVerifyCommands(repoRoot: string): string[] {
  const out: string[] = [];
  const exists = (name: string) => fs.existsSync(path.join(repoRoot, name));

  const pkgText = readTextFileSafe(path.join(repoRoot, "package.json"));
  let pkg: unknown;
  if (pkgText !== undefined) {
    try { pkg = JSON.parse(pkgText); } catch { /* ignore malformed package.json */ }
  }
  if (isPlainObject(pkg) && isPlainObject(pkg.scripts)) {
    const scripts = pkg.scripts as Record<string, unknown>;
    const pm = exists("pnpm-lock.yaml")
      ? "pnpm"
      : exists("yarn.lock")
        ? "yarn"
        : exists("bun.lockb") || exists("bun.lock")
          ? "bun"
          : "npm";
    const runScript = (name: string) => `${pm} run ${name}`;
    for (const name of ["typecheck", "lint"]) {
      if (typeof scripts[name] === "string") out.push(runScript(name));
    }
    if (typeof scripts.test === "string" && !/no test specified/i.test(scripts.test)) {
      out.push(`${pm} test`);
    }
  }

  if (exists("Cargo.toml")) out.push("cargo test");
  if (exists("go.mod")) out.push("go test ./...");

  const pyproject = readTextFileSafe(path.join(repoRoot, "pyproject.toml"));
  if (pyproject !== undefined) {
    out.push(
      /pytest/i.test(pyproject) || exists("tests")
        ? "python -m pytest"
        : "python -m compileall -q .",
    );
  }

  if (out.length === 0) {
    const makefile =
      readTextFileSafe(path.join(repoRoot, "Makefile")) ??
      readTextFileSafe(path.join(repoRoot, "makefile"));
    if (makefile !== undefined) {
      if (/^check\s*:/m.test(makefile)) out.push("make check");
      else if (/^test\s*:/m.test(makefile)) out.push("make test");
    }
  }

  return Array.from(new Set(out));
}

export { DEFAULT_RUN_CONFIG, DEFAULT_PROTECTED_PATHS };
