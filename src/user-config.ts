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
import type {
  ModelThinkingSpec,
  RoleModelOverride,
  RunConfig,
  TroopRole,
  WorkerDifficulty,
} from "./types.ts";

export const VALID_THINKING_LEVELS = Object.freeze([
  "off", "minimal", "low", "medium", "high", "xhigh", "max",
] as const);
export type ThinkingLevelValue = (typeof VALID_THINKING_LEVELS)[number];
const VALID_THINKING_SET = new Set<string>(VALID_THINKING_LEVELS);

export const MODEL_SLOTS = Object.freeze([
  "default",
  "scout",
  "worker",
  "verifier",
  "advisor",
] as const);
export type ModelSlot = (typeof MODEL_SLOTS)[number];
const MODEL_SLOT_SET = new Set<string>(MODEL_SLOTS);

export const WORKER_TIER_SLOTS = Object.freeze(["default", "easy", "medium", "hard"] as const);
export type WorkerTierSlot = (typeof WORKER_TIER_SLOTS)[number];
const WORKER_TIER_SLOT_SET = new Set<string>(WORKER_TIER_SLOTS);

export const CONFIGURABLE_KEYS = Object.freeze([
  "model",
  "scout.model",
  "worker.model",
  "worker.easy",
  "worker.medium",
  "worker.hard",
  "verifier.model",
  "advisor.model",
] as const);
export type ConfigurableKey = (typeof CONFIGURABLE_KEYS)[number];

type SlotTarget =
  | { kind: "role"; slot: Exclude<ModelSlot, "worker"> }
  | { kind: "worker"; tier: WorkerTierSlot };

const KEY_TO_TARGET: Readonly<Record<string, SlotTarget>> = Object.freeze({
  model: { kind: "role", slot: "default" },
  "default.model": { kind: "role", slot: "default" },
  "scout.model": { kind: "role", slot: "scout" },
  "worker.model": { kind: "worker", tier: "default" },
  "worker.default": { kind: "worker", tier: "default" },
  "worker.easy": { kind: "worker", tier: "easy" },
  "worker.easy.model": { kind: "worker", tier: "easy" },
  "worker.medium": { kind: "worker", tier: "medium" },
  "worker.medium.model": { kind: "worker", tier: "medium" },
  "worker.hard": { kind: "worker", tier: "hard" },
  "worker.hard.model": { kind: "worker", tier: "hard" },
  "verifier.model": { kind: "role", slot: "verifier" },
  "advisor.model": { kind: "role", slot: "advisor" },
  advisor: { kind: "role", slot: "advisor" },
});

// Roles that inherit `models.default` (and otherwise the active Pi session model).
// `advisor` is intentionally excluded: it defaults to `off` (`undefined`) and
// NEVER inherits `models.default` or the active Pi session model.
const INHERITING_ROLE_SLOTS: ReadonlyArray<
  readonly [Exclude<ModelSlot, "default" | "advisor">, Exclude<TroopRole, "troop-advisor">]
> = Object.freeze([
  ["scout", "troop-scout"],
  ["worker", "troop-worker"],
  ["verifier", "troop-verifier"],
]);

const LEGACY_ROLE_TO_SLOT: Readonly<Record<TroopRole, Exclude<ModelSlot, "default">>> =
  Object.freeze({
    "troop-scout": "scout",
    "troop-worker": "worker",
    "troop-verifier": "verifier",
    "troop-advisor": "advisor",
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
  "scout.thinking", "worker.thinking", "verifier.thinking", "advisor.thinking",
]);

export interface PersistedWorkerTierModelsConfig {
  default?: string;
  easy?: string;
  medium?: string;
  hard?: string;
}

export type PersistedWorkerModelsConfig =
  | string
  | PersistedWorkerTierModelsConfig;

export interface PersistedModelsConfig {
  default?: string;
  scout?: string;
  worker?: PersistedWorkerModelsConfig;
  verifier?: string;
  advisor?: string;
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
  if (key === "worker.default") return "worker.model";
  if (key === "worker.easy.model") return "worker.easy";
  if (key === "worker.medium.model") return "worker.medium";
  if (key === "worker.hard.model") return "worker.hard";
  if (key === "advisor") return "advisor.model";
  return isConfigurableKey(key) ? key : null;
}

function assertTargetForKey(key: string): SlotTarget {
  const target = KEY_TO_TARGET[key];
  if (target) return target;
  if (RETIRED_PERSISTED_KEYS.has(key) || RETIRED_THINKING_KEYS.has(key)) {
    throw new Error(
      `Config key "${key}" was retired; troop.json now only configures models (provider/model[:thinking]). Supported keys: ${CONFIGURABLE_KEYS.join(", ")}`,
    );
  }
  throw new Error(
    `Unknown config key "${key}". Supported keys: ${CONFIGURABLE_KEYS.join(", ")}`,
  );
}

function normalizeWorkerModelsConfig(
  raw: unknown,
  prefix: string,
): PersistedWorkerModelsConfig | undefined {
  if (typeof raw === "string") {
    return normalizeModelSpecString(raw, '"models.worker"', prefix);
  }
  if (!isPlainObject(raw)) {
    throw new Error(
      `${prefix}Invalid "models.worker": expected a model string or an object with optional keys ${WORKER_TIER_SLOTS.join(", ")}`,
    );
  }
  const out: PersistedWorkerTierModelsConfig = {};
  for (const [tierKey, tierVal] of Object.entries(raw)) {
    if (!WORKER_TIER_SLOT_SET.has(tierKey)) {
      throw new Error(
        `${prefix}Unknown worker tier "${tierKey}" in "models.worker". Expected one of: ${WORKER_TIER_SLOTS.join(", ")}`,
      );
    }
    if (tierVal === undefined) continue;
    const normalized = normalizeModelSpecString(
      tierVal,
      `"models.worker.${tierKey}"`,
      prefix,
    );
    if (normalized !== undefined) {
      out[tierKey as WorkerTierSlot] = normalized;
    }
  }
  const keys = Object.keys(out);
  if (keys.length === 0) return undefined;
  if (keys.length === 1 && out.default !== undefined) {
    return out.default;
  }
  return out;
}

export function getWorkerDefaultModelSpec(
  worker: PersistedWorkerModelsConfig | undefined,
): string | undefined {
  if (typeof worker === "string") return worker;
  return worker?.default;
}

export function getWorkerTierModelSpec(
  worker: PersistedWorkerModelsConfig | undefined,
  tier: WorkerDifficulty,
): string | undefined {
  if (!worker || typeof worker === "string") return undefined;
  return worker[tier];
}

export function hasTieredWorkerModels(
  worker: PersistedWorkerModelsConfig | undefined,
): boolean {
  if (!worker || typeof worker === "string") return false;
  return (
    worker.easy !== undefined ||
    worker.medium !== undefined ||
    worker.hard !== undefined
  );
}

function normalizeAdvisorModelSpecString(
  raw: unknown,
  fieldLabel: string,
  prefix: string,
): string | undefined {
  if (typeof raw !== "string" || raw.trim().length === 0) {
    throw new Error(
      `${prefix}Invalid ${fieldLabel}: expected a non-empty model string (provider/model[:thinking]) or "off"`,
    );
  }
  const trimmed = raw.trim();
  const lower = trimmed.toLowerCase();
  if (lower === "off" || lower === "none") return undefined;
  if (lower === "inherit") {
    throw new Error(
      `${prefix}Invalid ${fieldLabel}: advisor defaults to "off" and cannot inherit the default or session model (use "off" to disable, or specify provider/model[:thinking])`,
    );
  }
  const lastColon = trimmed.lastIndexOf(":");
  if (lastColon !== -1) {
    const suffix = trimmed.slice(lastColon + 1).trim().toLowerCase();
    const modelPart = trimmed.slice(0, lastColon).trim();
    if (VALID_THINKING_SET.has(suffix) && modelPart.toLowerCase() === "off") {
      throw new Error(
        `${prefix}Invalid ${fieldLabel}: cannot attach ":${suffix}" to "${modelPart}" (use "off" alone to disable)`,
      );
    }
  }
  return normalizeModelSpecString(raw, fieldLabel, prefix);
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
      let specStr =
        slot === "advisor"
          ? normalizeAdvisorModelSpecString(
              roleVal.model,
              `"roleModels.${roleKey}.model"`,
              prefix,
            )
          : normalizeModelSpecString(
              roleVal.model,
              `"roleModels.${roleKey}.model"`,
              prefix,
            );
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
      if (specStr !== undefined) {
        if (slot === "worker") {
          if (target.worker === undefined) {
            target.worker = specStr;
            migratedAny = true;
          } else if (
            typeof target.worker !== "string" &&
            target.worker.default === undefined
          ) {
            target.worker = { ...target.worker, default: specStr };
            migratedAny = true;
          }
        } else if (target[slot] === undefined) {
          target[slot] = specStr;
          migratedAny = true;
        }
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
      if (slot === "worker") {
        const normalizedWorker = normalizeWorkerModelsConfig(val, prefix);
        if (normalizedWorker !== undefined) models.worker = normalizedWorker;
      } else if (slot === "advisor") {
        const normalizedAdvisor = normalizeAdvisorModelSpecString(
          val,
          '"models.advisor"',
          prefix,
        );
        if (normalizedAdvisor !== undefined) {
          models.advisor = normalizedAdvisor;
        }
      } else {
        const normalized = normalizeModelSpecString(val, `"models.${slot}"`, prefix);
        if (normalized !== undefined) {
          models[slot as Exclude<ModelSlot, "worker" | "advisor">] = normalized;
        }
      }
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
 * Resolves the optional `models.advisor` specification into a `ModelThinkingSpec`.
 * CRITICAL INVARIANT: when `models.advisor` is omitted/unset (or `"off"`/`"none"`),
 * this ALWAYS returns `undefined` (`off`) — NEVER inherits `models.default` or
 * the active Pi session model.
 */
export function resolveAdvisorModelSpec(
  models: PersistedModelsConfig | undefined,
): ModelThinkingSpec | undefined {
  const rawSpec = models?.advisor;
  if (!rawSpec) return undefined;
  const normalized = normalizeAdvisorModelSpecString(
    rawSpec,
    '"models.advisor"',
    "",
  );
  if (!normalized) return undefined;
  const parsed = parseModelThinkingSpec(normalized);
  if (parsed.clear || !parsed.model) return undefined;
  return {
    model: parsed.model,
    ...(parsed.thinking !== undefined ? { thinking: parsed.thinking } : {}),
  };
}

/**
 * Expands `{ default?, scout?, worker?, verifier?, advisor? }` into per-role overrides.
 * Omitting `:thinking` leaves `thinking` undefined so `pi-subagents` inherits
 * Pi's active session thinking consistently in delegation and `rpc_detached`.
 * Note: `troop-advisor` NEVER inherits `models.default` — it is only populated
 * when `models.advisor` is explicitly configured.
 */
export function resolveRoleModels(
  models: PersistedModelsConfig | undefined,
): Partial<Record<TroopRole, RoleModelOverride>> | undefined {
  if (!models) return undefined;
  const out: Partial<Record<TroopRole, RoleModelOverride>> = {};
  for (const [slot, role] of INHERITING_ROLE_SLOTS) {
    const rawSpec =
      slot === "worker"
        ? (getWorkerDefaultModelSpec(models.worker) ?? models.default)
        : (models[slot] ?? models.default);
    if (!rawSpec) continue;
    const parsed = parseModelThinkingSpec(rawSpec);
    if (!parsed.clear && parsed.model) {
      out[role] = {
        model: parsed.model,
        ...(parsed.thinking !== undefined ? { thinking: parsed.thinking } : {}),
      };
    }
  }
  const advisorSpec = resolveAdvisorModelSpec(models);
  if (advisorSpec) {
    out["troop-advisor"] = { ...advisorSpec };
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * Expands explicit worker tier overrides (`models.worker.{easy,medium,hard}`)
 * into `RunConfig["workerTierModels"]`. Unset tiers remain absent so routing
 * gracefully inherits `worker.default -> models.default -> active session`.
 */
export function resolveWorkerTierModels(
  models: PersistedModelsConfig | undefined,
): Partial<Record<WorkerDifficulty, RoleModelOverride>> | undefined {
  const worker = models?.worker;
  if (!worker || typeof worker === "string") return undefined;
  const out: Partial<Record<WorkerDifficulty, RoleModelOverride>> = {};
  for (const tier of ["easy", "medium", "hard"] as const) {
    const rawSpec = worker[tier];
    if (!rawSpec) continue;
    const parsed = parseModelThinkingSpec(rawSpec);
    if (!parsed.clear && parsed.model) {
      out[tier] = {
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
  const workerTierModels = resolveWorkerTierModels(loaded.config.models);
  const advisorModel = resolveAdvisorModelSpec(loaded.config.models);
  const overrides: Partial<RunConfig> = {
    ...(roleModels ? { roleModels } : {}),
    ...(workerTierModels ? { workerTierModels } : {}),
    ...(advisorModel ? { advisorModel } : {}),
  };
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
      "worker.model":
        getWorkerDefaultModelSpec(models?.worker) !== undefined ? "global" : "default",
      "worker.easy":
        getWorkerTierModelSpec(models?.worker, "easy") !== undefined ? "global" : "default",
      "worker.medium":
        getWorkerTierModelSpec(models?.worker, "medium") !== undefined ? "global" : "default",
      "worker.hard":
        getWorkerTierModelSpec(models?.worker, "hard") !== undefined ? "global" : "default",
      "verifier.model": models?.verifier !== undefined ? "global" : "default",
      "advisor.model": models?.advisor !== undefined ? "global" : "default",
    },
    warnings: loaded.warnings,
  };
}

function updateWorkerSlot(
  current: PersistedWorkerModelsConfig | undefined,
  tier: WorkerTierSlot,
  value: string | undefined,
): PersistedWorkerModelsConfig | undefined {
  const obj: PersistedWorkerTierModelsConfig =
    typeof current === "string"
      ? { default: current }
      : current
        ? { ...current }
        : {};
  if (value === undefined) delete obj[tier];
  else obj[tier] = value;

  const keys = Object.keys(obj);
  if (keys.length === 0) return undefined;
  if (keys.length === 1 && obj.default !== undefined) return obj.default;
  return obj;
}

export function setPersistedConfigKey(
  cfg: PersistedTroopConfig,
  key: string,
  rawValue: string,
): PersistedTroopConfig {
  const target = assertTargetForKey(key);
  const normalized =
    target.kind === "role" && target.slot === "advisor"
      ? normalizeAdvisorModelSpecString(rawValue, `"${key}"`, "")
      : normalizeModelSpecString(rawValue, `"${key}"`, "");
  const models: PersistedModelsConfig = { ...cfg.models };
  if (target.kind === "worker") {
    const nextWorker = updateWorkerSlot(models.worker, target.tier, normalized);
    if (nextWorker === undefined) delete models.worker;
    else models.worker = nextWorker;
  } else if (normalized === undefined) {
    delete models[target.slot];
  } else {
    models[target.slot] = normalized;
  }
  return Object.keys(models).length > 0 ? { models } : {};
}

export function unsetPersistedConfigKey(
  cfg: PersistedTroopConfig,
  key: string,
): PersistedTroopConfig {
  const target = assertTargetForKey(key);
  const models: PersistedModelsConfig = { ...cfg.models };
  if (target.kind === "worker") {
    const nextWorker = updateWorkerSlot(models.worker, target.tier, undefined);
    if (nextWorker === undefined) delete models.worker;
    else models.worker = nextWorker;
  } else {
    delete models[target.slot];
  }
  return Object.keys(models).length > 0 ? { models } : {};
}

export function getPersistedConfigValue(
  cfg: PersistedTroopConfig,
  key: string,
): string | undefined {
  const target = assertTargetForKey(key);
  if (target.kind === "worker") {
    return target.tier === "default"
      ? getWorkerDefaultModelSpec(cfg.models?.worker)
      : getWorkerTierModelSpec(cfg.models?.worker, target.tier);
  }
  return cfg.models?.[target.slot];
}

function readTextFileSafe(filePath: string): string | undefined {
  try {
    return fs.readFileSync(filePath, "utf8");
  } catch {
    return undefined;
  }
}

export interface SuggestedVerifyCommands {
  perMerge: string[];
  final: string[];
}

/**
 * Splits suggested repository verification commands into fast per-merge static
 * checks (`typecheck`, `lint`) and full final verification commands (including tests).
 */
export function detectSuggestedVerifyCommands(
  repoRoot: string,
): SuggestedVerifyCommands {
  const perMerge: string[] = [];
  const final: string[] = [];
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
      if (typeof scripts[name] === "string") {
        const cmd = runScript(name);
        perMerge.push(cmd);
        final.push(cmd);
      }
    }
    if (typeof scripts.test === "string" && !/no test specified/i.test(scripts.test)) {
      final.push(`${pm} test`);
    }
  }

  if (exists("Cargo.toml")) final.push("cargo test");
  if (exists("go.mod")) final.push("go test ./...");

  const pyproject = readTextFileSafe(path.join(repoRoot, "pyproject.toml"));
  if (pyproject !== undefined) {
    final.push(
      /pytest/i.test(pyproject) || exists("tests")
        ? "python -m pytest"
        : "python -m compileall -q .",
    );
  }

  if (final.length === 0) {
    const makefile =
      readTextFileSafe(path.join(repoRoot, "Makefile")) ??
      readTextFileSafe(path.join(repoRoot, "makefile"));
    if (makefile !== undefined) {
      if (/^check\s*:/m.test(makefile)) final.push("make check");
      else if (/^test\s*:/m.test(makefile)) final.push("make test");
    }
  }

  return {
    perMerge: Array.from(new Set(perMerge)),
    final: Array.from(new Set(final)),
  };
}

/**
 * Suggests project `finalVerifyCommands` from repository manifests
 * (package.json scripts, Cargo.toml, go.mod, pyproject.toml, Makefile targets).
 */
export function detectSuggestedFinalVerifyCommands(repoRoot: string): string[] {
  return detectSuggestedVerifyCommands(repoRoot).final;
}

export { DEFAULT_RUN_CONFIG, DEFAULT_PROTECTED_PATHS };
