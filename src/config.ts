import { createHash, randomBytes } from "node:crypto";
import { isPlainObject } from "./io.ts";
import type {
  ModelThinkingSpec,
  ProposalPolicy,
  RoleModelOverride,
  RunConfig,
  TaskComplexity,
  TaskNode,
  TaskRisk,
  ToolBudget,
  TroopRole,
  VerifierPolicy,
  WorkerDifficulty,
  WorkerExecutionMode,
} from "./types.ts";

export const VALID_VERIFIER_POLICIES = Object.freeze([
  "off",
  "adaptive",
  "always",
] as const satisfies readonly VerifierPolicy[]);

export const VALID_TASK_COMPLEXITIES = Object.freeze([
  "low",
  "medium",
  "high",
] as const satisfies readonly TaskComplexity[]);

export const VALID_WORKER_DIFFICULTIES = Object.freeze([
  "easy",
  "medium",
  "hard",
] as const satisfies readonly WorkerDifficulty[]);

export const VALID_TASK_RISKS = Object.freeze([
  "low",
  "medium",
  "high",
] as const satisfies readonly TaskRisk[]);

export function isValidVerifierPolicy(value: unknown): value is VerifierPolicy {
  return (
    typeof value === "string" &&
    (VALID_VERIFIER_POLICIES as readonly string[]).includes(value)
  );
}

export function isValidTaskComplexity(value: unknown): value is TaskComplexity {
  return (
    typeof value === "string" &&
    (VALID_TASK_COMPLEXITIES as readonly string[]).includes(value)
  );
}

export function isValidWorkerDifficulty(
  value: unknown,
): value is WorkerDifficulty {
  return (
    typeof value === "string" &&
    (VALID_WORKER_DIFFICULTIES as readonly string[]).includes(value)
  );
}

export function normalizeWorkerDifficulty(
  value: unknown,
): WorkerDifficulty | undefined {
  if (typeof value !== "string") return undefined;
  const lower = value.trim().toLowerCase();
  if (lower === "easy" || lower === "low") return "easy";
  if (lower === "medium") return "medium";
  if (lower === "hard" || lower === "high") return "hard";
  return undefined;
}

export function difficultyToComplexity(
  difficulty: WorkerDifficulty,
): TaskComplexity {
  if (difficulty === "easy") return "low";
  if (difficulty === "hard") return "high";
  return "medium";
}

export function complexityToDifficulty(
  complexity: TaskComplexity,
): WorkerDifficulty {
  if (complexity === "low") return "easy";
  if (complexity === "high") return "hard";
  return "medium";
}

export function isValidTaskRisk(value: unknown): value is TaskRisk {
  return (
    typeof value === "string" &&
    (VALID_TASK_RISKS as readonly string[]).includes(value)
  );
}

export const VALID_ROLES = Object.freeze([
  "troop-scout",
  "troop-worker",
  "troop-verifier",
  "troop-advisor",
] as const satisfies readonly TroopRole[]);

export const DEFAULT_MAX_ADVISOR_CALLS_PER_RUN = 3;

export const DEFAULT_SCOUT_TOOL_BUDGET: Readonly<ToolBudget> = Object.freeze({
  soft: 20,
  hard: 25,
});

export const DEFAULT_VERIFIER_TOOL_BUDGET: Readonly<ToolBudget> = Object.freeze({
  soft: 20,
  hard: 25,
});

export type RunConfigInput = Omit<
  Partial<RunConfig>,
  "scoutToolBudget" | "verifierToolBudget"
> & {
  scoutToolBudget?: ToolBudget | null;
  verifierToolBudget?: ToolBudget | null;
};

/** Maximum timeoutMs accepted by both pi-subagents delegation and RPC spawn paths (INT32_MAX, ~24.85 days). */
export const MAX_SUBAGENT_TIMEOUT_MS = 2_147_483_647;

export const DEFAULT_PROTECTED_PATHS: readonly string[] = Object.freeze([
  ".pi/**",
  ".git/**",
  ".githooks/**",
  ".husky/**",
]);

export const DEFAULT_RUN_CONFIG: Readonly<RunConfig> = Object.freeze({
  maxConcurrency: 4,
  maxQueuedForMerge: 4,
  maxRetriesPerTask: 2,
  maxInterruptionsPerTask: 3,
  maxVerifierRetries: 1,
  maxAutoRemediations: 5,
  maxAutoAmendments: 3,
  maxAdvisorCallsPerRun: DEFAULT_MAX_ADVISOR_CALLS_PER_RUN,
  scoutToolBudget: DEFAULT_SCOUT_TOOL_BUDGET,
  verifierToolBudget: DEFAULT_VERIFIER_TOOL_BUDGET,
  stallTimeoutMs: 300_000,
  perMergeVerifyCommands: Object.freeze([]) as unknown as string[],
  finalVerifyCommands: Object.freeze([]) as unknown as string[],
  worktreeNodeModulesMode: "auto",
  requireFreshVerifier: true,
  verifierPolicy: "adaptive",
  finalAdversarialReview: true,
  autoApply: true,
  scopePolicy: "strict",
  protectedPaths: DEFAULT_PROTECTED_PATHS as unknown as string[],
  proposalPolicy: "auto_admit",
  maxProposedTasksPerRun: 8,
  maxProposalDepth: 2,
  onTaskFailure: "continue_independent",
  workerExecutionMode: "delegation",
});

export const VALID_ID_REGEX = /^[a-z0-9][a-z0-9_-]*$/;

export function assertValidId(id: string, label = "id"): void {
  if (typeof id !== "string" || !VALID_ID_REGEX.test(id)) {
    throw new Error(
      `Invalid ${label} "${String(id)}": must match ${VALID_ID_REGEX.source}`,
    );
  }
}

export function generateRunId(): string {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  const stamp = [
    now.getUTCFullYear(),
    pad(now.getUTCMonth() + 1),
    pad(now.getUTCDate()),
    "-",
    pad(now.getUTCHours()),
    pad(now.getUTCMinutes()),
    pad(now.getUTCSeconds()),
  ].join("");
  const suffix = randomBytes(3).toString("hex");
  return `${stamp}-${suffix}`;
}

export function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export function validateToolBudget(
  value: unknown,
  field: string,
  prefix = "",
): ToolBudget {
  if (!isPlainObject(value)) {
    throw new Error(
      `${prefix}Invalid "${field}": expected an object with positive integer "hard" and optional "soft"`,
    );
  }
  for (const key of Object.keys(value)) {
    if (key !== "soft" && key !== "hard") {
      throw new Error(
        `${prefix}Unknown field "${key}" in "${field}" (expected "soft" or "hard")`,
      );
    }
  }
  const hard = value.hard;
  if (typeof hard !== "number" || !Number.isSafeInteger(hard) || hard < 1) {
    throw new Error(
      `${prefix}Invalid "${field}.hard": expected a positive integer`,
    );
  }
  if (value.soft !== undefined) {
    const soft = value.soft;
    if (typeof soft !== "number" || !Number.isSafeInteger(soft) || soft < 1) {
      throw new Error(
        `${prefix}Invalid "${field}.soft": expected a positive integer`,
      );
    }
    if (soft > hard) {
      throw new Error(
        `${prefix}Invalid "${field}": "soft" (${soft}) must be <= "hard" (${hard})`,
      );
    }
    return { soft, hard };
  }
  return { hard };
}

const DISALLOWED_ADVISOR_MODEL_TOKENS = new Set(["inherit", "none", "off"]);

function validateAndCloneAdvisorModel(
  raw: unknown,
  fieldLabel = "advisorModel",
): ModelThinkingSpec | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!isPlainObject(raw)) {
    throw new Error(
      `Invalid "${fieldLabel}": expected an object with "model" and optional "thinking"`,
    );
  }
  for (const field of Object.keys(raw)) {
    if (field !== "model" && field !== "thinking") {
      throw new Error(
        `Unknown field "${field}" in "${fieldLabel}" (expected "model" or "thinking")`,
      );
    }
  }
  if (raw.model === undefined) {
    if (raw.thinking !== undefined) {
      throw new Error(
        `Invalid "${fieldLabel}": thinking requires an explicit model override (advisor defaults to "off" and cannot inherit)`,
      );
    }
    return undefined;
  }
  if (typeof raw.model !== "string" || raw.model.trim().length === 0) {
    throw new Error(
      `Invalid "${fieldLabel}.model": expected a non-empty string`,
    );
  }
  const model = raw.model.trim();
  if (/\s/.test(model)) {
    throw new Error(
      `Invalid "${fieldLabel}.model": model name must not contain whitespace`,
    );
  }
  if (DISALLOWED_ADVISOR_MODEL_TOKENS.has(model.toLowerCase())) {
    throw new Error(
      `Invalid "${fieldLabel}.model": "${model}" is not a valid advisor model (leave advisorModel unset to disable; advisor never inherits default/session model)`,
    );
  }
  const entry: ModelThinkingSpec = { model };
  if (raw.thinking !== undefined) {
    if (typeof raw.thinking !== "string" || raw.thinking.trim().length === 0) {
      throw new Error(
        `Invalid "${fieldLabel}.thinking": expected a non-empty string`,
      );
    }
    entry.thinking = raw.thinking.trim().toLowerCase();
  }
  return entry;
}

/**
 * Resolves the explicit advisor model spec from a RunConfig.
 * CRITICAL INVARIANT: returns `undefined` (off) unless an explicit advisor
 * model is configured — NEVER falls back to `models.default`, worker,
 * verifier, scout, or the active Pi session model.
 */
export function resolveAdvisorModel(
  config: Pick<RunConfig, "advisorModel" | "roleModels"> | undefined,
): ModelThinkingSpec | undefined {
  if (!config) return undefined;
  if (config.advisorModel?.model) {
    return {
      model: config.advisorModel.model,
      ...(config.advisorModel.thinking !== undefined
        ? { thinking: config.advisorModel.thinking }
        : {}),
    };
  }
  const roleEntry = config.roleModels?.["troop-advisor"];
  if (roleEntry?.model) {
    return {
      model: roleEntry.model,
      ...(roleEntry.thinking !== undefined
        ? { thinking: roleEntry.thinking }
        : {}),
    };
  }
  return undefined;
}

function cloneRoleModels(
  roleModels: Partial<Record<TroopRole, RoleModelOverride>> | undefined,
): Partial<Record<TroopRole, RoleModelOverride>> | undefined {
  if (!roleModels) return undefined;
  const result: Partial<Record<TroopRole, RoleModelOverride>> = {};
  for (const role of VALID_ROLES) {
    const override = roleModels[role];
    if (!override) continue;
    if (role === "troop-advisor") {
      const validated = validateAndCloneAdvisorModel(
        override,
        'roleModels["troop-advisor"]',
      );
      if (validated) result[role] = validated;
    } else {
      result[role] = { ...override };
    }
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

function validateAndCloneComplexityModels(
  raw: unknown,
): Partial<Record<TaskComplexity, RoleModelOverride>> | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!isPlainObject(raw)) {
    throw new Error(
      'Invalid "complexityModels": expected an object mapping low|medium|high to { model?, thinking? }',
    );
  }
  const result: Partial<Record<TaskComplexity, RoleModelOverride>> = {};
  for (const [key, val] of Object.entries(raw)) {
    if (val === undefined) continue;
    if (!isValidTaskComplexity(key)) {
      throw new Error(
        `Invalid complexity "${key}" in "complexityModels": expected one of ${VALID_TASK_COMPLEXITIES.join(", ")}`,
      );
    }
    if (!isPlainObject(val)) {
      throw new Error(
        `Invalid "complexityModels.${key}": expected an object with optional "model" and "thinking"`,
      );
    }
    for (const field of Object.keys(val)) {
      if (field !== "model" && field !== "thinking") {
        throw new Error(
          `Unknown field "${field}" in "complexityModels.${key}" (expected "model" or "thinking")`,
        );
      }
    }
    const entry: RoleModelOverride = {};
    if (val.model !== undefined) {
      if (typeof val.model !== "string" || val.model.trim().length === 0) {
        throw new Error(
          `Invalid "complexityModels.${key}.model": expected a non-empty string`,
        );
      }
      entry.model = val.model.trim();
    }
    if (val.thinking !== undefined) {
      if (typeof val.thinking !== "string" || val.thinking.trim().length === 0) {
        throw new Error(
          `Invalid "complexityModels.${key}.thinking": expected a non-empty string`,
        );
      }
      entry.thinking = val.thinking.trim();
    }
    if (entry.model !== undefined || entry.thinking !== undefined) {
      result[key] = entry;
    }
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

function validateAndCloneWorkerTierModels(
  raw: unknown,
): Partial<Record<WorkerDifficulty, RoleModelOverride>> | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!isPlainObject(raw)) {
    throw new Error(
      'Invalid "workerTierModels": expected an object mapping easy|medium|hard to { model, thinking? }',
    );
  }
  const result: Partial<Record<WorkerDifficulty, RoleModelOverride>> = {};
  for (const [key, val] of Object.entries(raw)) {
    if (val === undefined) continue;
    const normalizedTier = normalizeWorkerDifficulty(key);
    if (!normalizedTier) {
      throw new Error(
        `Invalid worker tier "${key}" in "workerTierModels": expected one of ${VALID_WORKER_DIFFICULTIES.join(", ")}`,
      );
    }
    if (!isPlainObject(val)) {
      throw new Error(
        `Invalid "workerTierModels.${key}": expected an object with "model" and optional "thinking"`,
      );
    }
    for (const field of Object.keys(val)) {
      if (field !== "model" && field !== "thinking") {
        throw new Error(
          `Unknown field "${field}" in "workerTierModels.${key}" (expected "model" or "thinking")`,
        );
      }
    }
    const entry: RoleModelOverride = {};
    if (val.model !== undefined) {
      if (typeof val.model !== "string" || val.model.trim().length === 0) {
        throw new Error(
          `Invalid "workerTierModels.${key}.model": expected a non-empty string`,
        );
      }
      entry.model = val.model.trim();
    }
    if (val.thinking !== undefined) {
      if (typeof val.thinking !== "string" || val.thinking.trim().length === 0) {
        throw new Error(
          `Invalid "workerTierModels.${key}.thinking": expected a non-empty string`,
        );
      }
      if (entry.model === undefined) {
        throw new Error(
          `Invalid "workerTierModels.${key}": thinking requires an explicit model override`,
        );
      }
      entry.thinking = val.thinking.trim();
    }
    if (entry.model !== undefined) {
      result[normalizedTier] = entry;
    }
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

export function resolveWorkerModelForTask(
  config: Pick<RunConfig, "roleModels" | "workerTierModels" | "complexityModels">,
  task: Pick<TaskNode, "complexity" | "difficulty">,
): RoleModelOverride | undefined {
  const base = config.roleModels?.["troop-worker"];
  const effectiveDifficulty =
    task.difficulty ??
    (task.complexity ? complexityToDifficulty(task.complexity) : undefined);

  if (effectiveDifficulty) {
    const tierOverride = config.workerTierModels?.[effectiveDifficulty];
    if (tierOverride?.model !== undefined) {
      return { ...tierOverride };
    }
  }

  const effectiveComplexity =
    task.complexity ??
    (task.difficulty ? difficultyToComplexity(task.difficulty) : undefined);
  const complexityOverride = effectiveComplexity
    ? config.complexityModels?.[effectiveComplexity]
    : undefined;
  if (
    !complexityOverride ||
    (complexityOverride.model === undefined &&
      complexityOverride.thinking === undefined)
  ) {
    return base ? { ...base } : undefined;
  }
  const merged: RoleModelOverride = {};
  const model = complexityOverride.model ?? base?.model;
  const thinking = complexityOverride.thinking ?? base?.thinking;
  if (model !== undefined) merged.model = model;
  if (thinking !== undefined) merged.thinking = thinking;
  return merged.model !== undefined || merged.thinking !== undefined
    ? merged
    : undefined;
}

function assertNonNegativeInteger(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new Error(
      `Invalid ${field} "${String(value)}": expected a non-negative integer`,
    );
  }
  return value;
}

const RESOLVED_RUN_CONFIG_BRAND = Symbol("pi-troop.resolvedRunConfig");

export function isResolvedRunConfig(value: unknown): value is RunConfig {
  return Boolean(
    value &&
      typeof value === "object" &&
      (value as Record<PropertyKey, unknown>)[RESOLVED_RUN_CONFIG_BRAND] ===
        true,
  );
}

export function resolveRunConfig(partial?: RunConfigInput): RunConfig {
  const isAlreadyResolved = isResolvedRunConfig(partial);
  const maxConcurrency =
    partial?.maxConcurrency ?? DEFAULT_RUN_CONFIG.maxConcurrency;
  const maxQueuedForMerge = partial?.maxQueuedForMerge ?? maxConcurrency;

  const proposalPolicy: ProposalPolicy =
    partial?.proposalPolicy ?? DEFAULT_RUN_CONFIG.proposalPolicy;
  if (proposalPolicy !== "human_gate" && proposalPolicy !== "auto_admit") {
    throw new Error(
      `Invalid proposalPolicy "${String(proposalPolicy)}": expected "human_gate" or "auto_admit"`,
    );
  }

  const maxAutoRemediations = assertNonNegativeInteger(
    partial?.maxAutoRemediations ?? DEFAULT_RUN_CONFIG.maxAutoRemediations ?? 5,
    "maxAutoRemediations",
  );
  const maxAutoAmendments = assertNonNegativeInteger(
    partial?.maxAutoAmendments ?? DEFAULT_RUN_CONFIG.maxAutoAmendments ?? 3,
    "maxAutoAmendments",
  );
  const maxAdvisorCallsPerRun = assertNonNegativeInteger(
    partial?.maxAdvisorCallsPerRun ??
      DEFAULT_RUN_CONFIG.maxAdvisorCallsPerRun ??
      DEFAULT_MAX_ADVISOR_CALLS_PER_RUN,
    "maxAdvisorCallsPerRun",
  );
  const maxProposedTasksPerRun = assertNonNegativeInteger(
    partial?.maxProposedTasksPerRun ??
      DEFAULT_RUN_CONFIG.maxProposedTasksPerRun,
    "maxProposedTasksPerRun",
  );
  const maxProposalDepth = assertNonNegativeInteger(
    partial?.maxProposalDepth ?? DEFAULT_RUN_CONFIG.maxProposalDepth,
    "maxProposalDepth",
  );

  const workerExecutionMode: WorkerExecutionMode =
    partial?.workerExecutionMode ?? DEFAULT_RUN_CONFIG.workerExecutionMode;
  if (
    workerExecutionMode !== "delegation" &&
    workerExecutionMode !== "rpc_detached"
  ) {
    throw new Error(
      `Invalid workerExecutionMode "${String(workerExecutionMode)}": expected "delegation" or "rpc_detached"`,
    );
  }

  if (
    partial?.verifierPolicy !== undefined &&
    !isValidVerifierPolicy(partial.verifierPolicy)
  ) {
    throw new Error(
      `Invalid verifierPolicy "${String(partial.verifierPolicy)}": expected one of ${VALID_VERIFIER_POLICIES.join(", ")}`,
    );
  }
  if (
    partial?.finalAdversarialReview !== undefined &&
    typeof partial.finalAdversarialReview !== "boolean"
  ) {
    throw new Error(
      `Invalid finalAdversarialReview "${String(partial.finalAdversarialReview)}": expected a boolean`,
    );
  }

  const coercedOffFromLegacyFlag =
    partial?.requireFreshVerifier === false && partial?.verifierPolicy !== "off";
  const verifierPolicy: VerifierPolicy =
    partial?.requireFreshVerifier === false
      ? "off"
      : (partial?.verifierPolicy ?? DEFAULT_RUN_CONFIG.verifierPolicy);
  const requireFreshVerifier = verifierPolicy !== "off";
  const finalAdversarialReview = coercedOffFromLegacyFlag
    ? false
    : (partial?.finalAdversarialReview ??
      (verifierPolicy === "off"
        ? false
        : DEFAULT_RUN_CONFIG.finalAdversarialReview));

  const config: RunConfig = {
    maxConcurrency,
    maxQueuedForMerge,
    maxRetriesPerTask:
      partial?.maxRetriesPerTask ?? DEFAULT_RUN_CONFIG.maxRetriesPerTask,
    maxInterruptionsPerTask:
      partial?.maxInterruptionsPerTask ??
      DEFAULT_RUN_CONFIG.maxInterruptionsPerTask,
    maxVerifierRetries:
      partial?.maxVerifierRetries ?? DEFAULT_RUN_CONFIG.maxVerifierRetries,
    maxAutoRemediations,
    maxAutoAmendments,
    maxAdvisorCallsPerRun,
    stallTimeoutMs:
      partial?.stallTimeoutMs ?? DEFAULT_RUN_CONFIG.stallTimeoutMs,
    perMergeVerifyCommands: [
      ...(partial?.perMergeVerifyCommands ??
        DEFAULT_RUN_CONFIG.perMergeVerifyCommands),
    ],
    finalVerifyCommands: [
      ...(partial?.finalVerifyCommands ??
        DEFAULT_RUN_CONFIG.finalVerifyCommands),
    ],
    worktreeNodeModulesMode:
      partial?.worktreeNodeModulesMode ??
      DEFAULT_RUN_CONFIG.worktreeNodeModulesMode,
    requireFreshVerifier,
    verifierPolicy,
    finalAdversarialReview,
    autoApply: partial?.autoApply ?? DEFAULT_RUN_CONFIG.autoApply,
    scopePolicy: "strict",
    protectedPaths: [
      ...(partial?.protectedPaths ?? DEFAULT_PROTECTED_PATHS),
    ],
    proposalPolicy,
    maxProposedTasksPerRun,
    maxProposalDepth,
    onTaskFailure: partial?.onTaskFailure ?? DEFAULT_RUN_CONFIG.onTaskFailure,
    workerExecutionMode,
  };

  if (
    partial?.scoutToolBudget === null ||
    (isAlreadyResolved && partial?.scoutToolBudget === undefined)
  ) {
    // Explicit null (or already-resolved unlimited config) opts out to unlimited scout tool calls.
  } else if (partial?.scoutToolBudget !== undefined) {
    config.scoutToolBudget = validateToolBudget(
      partial.scoutToolBudget,
      "scoutToolBudget",
    );
  } else {
    config.scoutToolBudget = { ...DEFAULT_SCOUT_TOOL_BUDGET };
  }
  if (
    partial?.verifierToolBudget === null ||
    (isAlreadyResolved && partial?.verifierToolBudget === undefined)
  ) {
    // Explicit null (or already-resolved unlimited config) opts out to unlimited verifier tool calls.
  } else if (partial?.verifierToolBudget !== undefined) {
    config.verifierToolBudget = validateToolBudget(
      partial.verifierToolBudget,
      "verifierToolBudget",
    );
  } else {
    config.verifierToolBudget = { ...DEFAULT_VERIFIER_TOOL_BUDGET };
  }
  if (
    partial?.maxTotalSpawns !== undefined &&
    partial.maxTotalSpawns !== null
  ) {
    if (
      typeof partial.maxTotalSpawns !== "number" ||
      !Number.isSafeInteger(partial.maxTotalSpawns) ||
      partial.maxTotalSpawns < 1
    ) {
      throw new Error(
        `Invalid maxTotalSpawns "${String(partial.maxTotalSpawns)}": expected a positive integer`,
      );
    }
    config.maxTotalSpawns = partial.maxTotalSpawns;
  }
  if (
    partial?.subagentTimeoutMs !== undefined &&
    partial.subagentTimeoutMs !== null
  ) {
    if (
      typeof partial.subagentTimeoutMs !== "number" ||
      !Number.isSafeInteger(partial.subagentTimeoutMs) ||
      partial.subagentTimeoutMs < 1 ||
      partial.subagentTimeoutMs > MAX_SUBAGENT_TIMEOUT_MS
    ) {
      throw new Error(
        `Invalid subagentTimeoutMs "${String(partial.subagentTimeoutMs)}": expected an integer between 1 and ${MAX_SUBAGENT_TIMEOUT_MS}`,
      );
    }
    config.subagentTimeoutMs = partial.subagentTimeoutMs;
  }
  if (
    partial?.maxBudgetUsd !== undefined &&
    partial.maxBudgetUsd !== null
  ) {
    if (
      typeof partial.maxBudgetUsd !== "number" ||
      !Number.isFinite(partial.maxBudgetUsd) ||
      partial.maxBudgetUsd <= 0
    ) {
      throw new Error(
        `Invalid maxBudgetUsd "${String(partial.maxBudgetUsd)}": expected a positive number`,
      );
    }
    config.maxBudgetUsd = partial.maxBudgetUsd;
  }
  if (partial?.worktreeSetupCommand !== undefined) {
    config.worktreeSetupCommand = partial.worktreeSetupCommand;
  }
  if (partial?.preserveVerifyCachePaths !== undefined) {
    config.preserveVerifyCachePaths = [...partial.preserveVerifyCachePaths];
  }
  const roleModels = cloneRoleModels(partial?.roleModels);
  if (roleModels !== undefined) {
    config.roleModels = roleModels;
  }
  const workerTierModels = validateAndCloneWorkerTierModels(
    partial?.workerTierModels,
  );
  if (workerTierModels !== undefined) {
    config.workerTierModels = workerTierModels;
  }
  const complexityModels = validateAndCloneComplexityModels(
    partial?.complexityModels,
  );
  if (complexityModels !== undefined) {
    config.complexityModels = complexityModels;
  }
  // Advisor defaults to `undefined` (`off`) and NEVER inherits `models.default`
  // or other roles. Only an explicit `advisorModel` (or explicit
  // `roleModels["troop-advisor"]`) activates it.
  const advisorModel =
    validateAndCloneAdvisorModel(partial?.advisorModel, "advisorModel") ??
    (roleModels?.["troop-advisor"]
      ? validateAndCloneAdvisorModel(
          roleModels["troop-advisor"],
          'roleModels["troop-advisor"]',
        )
      : undefined);
  if (advisorModel !== undefined) {
    config.advisorModel = advisorModel;
  }

  Object.defineProperty(config, RESOLVED_RUN_CONFIG_BRAND, {
    value: true,
    enumerable: false,
    configurable: false,
    writable: false,
  });

  return config;
}

export interface ResolveWorkerExecutionModeOptions {
  explicitMode?: WorkerExecutionMode;
  rpcCapabilities?: {
    asyncSpawn?: boolean;
    suppressNotify?: boolean;
    [key: string]: unknown;
  };
  supportsSuppressNotify?: boolean;
}

/**
 * Resolves the preferred worker execution mode.
 * Explicit overrides always win (preserving existing configs & tests).
 * When omitted, auto-prefers `rpc_detached` if `pi-subagents` advertises
 * `suppressNotify` capability alongside async spawn support.
 */
export function resolvePreferredWorkerExecutionMode(
  opts?: ResolveWorkerExecutionModeOptions,
): WorkerExecutionMode {
  if (opts?.explicitMode !== undefined) {
    if (
      opts.explicitMode !== "delegation" &&
      opts.explicitMode !== "rpc_detached"
    ) {
      throw new Error(
        `Invalid workerExecutionMode "${String(opts.explicitMode)}": expected "delegation" or "rpc_detached"`,
      );
    }
    return opts.explicitMode;
  }
  if (
    opts?.supportsSuppressNotify === true ||
    (opts?.rpcCapabilities?.suppressNotify === true &&
      opts.rpcCapabilities.asyncSpawn !== false)
  ) {
    return "rpc_detached";
  }
  return DEFAULT_RUN_CONFIG.workerExecutionMode;
}
