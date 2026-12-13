import { createHash, randomBytes } from "node:crypto";
import { isPlainObject } from "./io.ts";
import type {
  ProposalPolicy,
  RoleModelOverride,
  RunConfig,
  TaskComplexity,
  TaskNode,
  TaskRisk,
  ToolBudget,
  TroopProfile,
  TroopRole,
  VerifierPolicy,
  WorkerExecutionMode,
  WorktreeNodeModulesMode,
} from "./types.ts";

export const VALID_PROFILES: readonly TroopProfile[] = Object.freeze([
  "fast",
  "balanced",
  "thorough",
] as const);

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

export function isValidTaskRisk(value: unknown): value is TaskRisk {
  return (
    typeof value === "string" &&
    (VALID_TASK_RISKS as readonly string[]).includes(value)
  );
}

export interface ProfilePreset {
  readonly defaultThinking: string;
  readonly verifierPolicy: VerifierPolicy;
  readonly finalAdversarialReview: boolean;
  readonly requireFreshVerifier: boolean;
  readonly proposalPolicy: ProposalPolicy;
  readonly planByDefault: boolean;
  readonly maxAutoRemediations: number;
  readonly maxAutoAmendments: number;
}

export const PROFILE_PRESETS: Readonly<Record<TroopProfile, ProfilePreset>> =
  Object.freeze({
    fast: Object.freeze({
      defaultThinking: "low",
      verifierPolicy: "off" as VerifierPolicy,
      finalAdversarialReview: false,
      requireFreshVerifier: false,
      proposalPolicy: "auto_admit" as ProposalPolicy,
      planByDefault: false,
      maxAutoRemediations: 1,
      maxAutoAmendments: 1,
    }),
    balanced: Object.freeze({
      defaultThinking: "medium",
      verifierPolicy: "adaptive" as VerifierPolicy,
      finalAdversarialReview: true,
      requireFreshVerifier: true,
      proposalPolicy: "auto_admit" as ProposalPolicy,
      planByDefault: false,
      maxAutoRemediations: 2,
      maxAutoAmendments: 1,
    }),
    thorough: Object.freeze({
      defaultThinking: "high",
      verifierPolicy: "always" as VerifierPolicy,
      finalAdversarialReview: true,
      requireFreshVerifier: true,
      proposalPolicy: "human_gate" as ProposalPolicy,
      planByDefault: true,
      maxAutoRemediations: 2,
      maxAutoAmendments: 1,
    }),
  });

export function isValidProfile(value: unknown): value is TroopProfile {
  return (
    typeof value === "string" &&
    (VALID_PROFILES as readonly string[]).includes(value)
  );
}

export function resolveProfilePreset(profile: TroopProfile): ProfilePreset {
  if (!isValidProfile(profile)) {
    throw new Error(
      `Invalid profile "${String(profile)}": expected one of ${VALID_PROFILES.join(", ")}`,
    );
  }
  return PROFILE_PRESETS[profile];
}

/**
 * @deprecated RFC-0004 makes `maxTotalSpawns` genuinely unlimited by default
 * when unset. Retained for backwards compatibility with existing callers/tests.
 */
export function computeDynamicMaxTotalSpawns(initialTaskCount: number): number {
  const safeCount =
    Number.isFinite(initialTaskCount) && initialTaskCount > 0
      ? Math.floor(initialTaskCount)
      : 1;
  return Math.max(32, safeCount * 5);
}

export const VALID_ROLES = Object.freeze([
  "troop-scout",
  "troop-worker",
  "troop-verifier",
] as const satisfies readonly TroopRole[]);

export const VALID_PROPOSAL_POLICIES = Object.freeze([
  "human_gate",
  "auto_admit",
] as const satisfies readonly ProposalPolicy[]);

export const VALID_WORKER_MODES = Object.freeze([
  "delegation",
  "rpc_detached",
] as const satisfies readonly WorkerExecutionMode[]);

export const VALID_NODE_MODULES_MODES = Object.freeze([
  "auto",
  "setup_command",
  "cow_clone",
  "symlink",
] as const satisfies readonly WorktreeNodeModulesMode[]);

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
  maxAutoRemediations: 2,
  maxAutoAmendments: 1,
  stallTimeoutMs: 300_000,
  perMergeVerifyCommands: Object.freeze([]) as unknown as string[],
  finalVerifyCommands: Object.freeze([]) as unknown as string[],
  worktreeNodeModulesMode: "auto",
  requireFreshVerifier: true,
  verifierPolicy: "always",
  finalAdversarialReview: false,
  autoApply: true,
  scopePolicy: "strict",
  protectedPaths: DEFAULT_PROTECTED_PATHS as unknown as string[],
  proposalPolicy: "human_gate",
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

export function formatToolBudget(budget: ToolBudget): string {
  return budget.soft !== undefined
    ? `${budget.soft}/${budget.hard}`
    : String(budget.hard);
}

function cloneRoleModels(
  roleModels: Partial<Record<TroopRole, RoleModelOverride>> | undefined,
): Partial<Record<TroopRole, RoleModelOverride>> | undefined {
  if (!roleModels) return undefined;
  const result: Partial<Record<TroopRole, RoleModelOverride>> = {};
  for (const role of VALID_ROLES) {
    const override = roleModels[role];
    if (override) {
      result[role] = { ...override };
    }
  }
  return result;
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

export function resolveWorkerModelForTask(
  config: Pick<RunConfig, "roleModels" | "complexityModels">,
  task: Pick<TaskNode, "complexity">,
): RoleModelOverride | undefined {
  const base = config.roleModels?.["troop-worker"];
  const complexityOverride = task.complexity
    ? config.complexityModels?.[task.complexity]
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

export function resolveRunConfig(partial?: Partial<RunConfig>): RunConfig {
  let profile: TroopProfile | undefined;
  let profilePreset: ProfilePreset | undefined;
  if (partial?.profile !== undefined) {
    if (!isValidProfile(partial.profile)) {
      throw new Error(
        `Invalid profile "${String(partial.profile)}": expected one of ${VALID_PROFILES.join(", ")}`,
      );
    }
    profile = partial.profile;
    profilePreset = PROFILE_PRESETS[profile];
  }

  const maxConcurrency =
    partial?.maxConcurrency ?? DEFAULT_RUN_CONFIG.maxConcurrency;
  const maxQueuedForMerge = partial?.maxQueuedForMerge ?? maxConcurrency;

  const proposalPolicy: ProposalPolicy =
    partial?.proposalPolicy ??
    profilePreset?.proposalPolicy ??
    DEFAULT_RUN_CONFIG.proposalPolicy;
  if (proposalPolicy !== "human_gate" && proposalPolicy !== "auto_admit") {
    throw new Error(
      `Invalid proposalPolicy "${String(proposalPolicy)}": expected "human_gate" or "auto_admit"`,
    );
  }

  const maxAutoRemediations =
    partial?.maxAutoRemediations ??
    profilePreset?.maxAutoRemediations ??
    DEFAULT_RUN_CONFIG.maxAutoRemediations ??
    2;
  if (
    typeof maxAutoRemediations !== "number" ||
    !Number.isInteger(maxAutoRemediations) ||
    maxAutoRemediations < 0
  ) {
    throw new Error(
      `Invalid maxAutoRemediations "${String(maxAutoRemediations)}": expected a non-negative integer`,
    );
  }

  const maxAutoAmendments =
    partial?.maxAutoAmendments ??
    profilePreset?.maxAutoAmendments ??
    DEFAULT_RUN_CONFIG.maxAutoAmendments ??
    1;
  if (
    typeof maxAutoAmendments !== "number" ||
    !Number.isInteger(maxAutoAmendments) ||
    maxAutoAmendments < 0
  ) {
    throw new Error(
      `Invalid maxAutoAmendments "${String(maxAutoAmendments)}": expected a non-negative integer`,
    );
  }

  const maxProposedTasksPerRun =
    partial?.maxProposedTasksPerRun ??
    DEFAULT_RUN_CONFIG.maxProposedTasksPerRun;
  if (
    typeof maxProposedTasksPerRun !== "number" ||
    !Number.isInteger(maxProposedTasksPerRun) ||
    maxProposedTasksPerRun < 0
  ) {
    throw new Error(
      `Invalid maxProposedTasksPerRun "${String(maxProposedTasksPerRun)}": expected a non-negative integer`,
    );
  }

  const maxProposalDepth =
    partial?.maxProposalDepth ?? DEFAULT_RUN_CONFIG.maxProposalDepth;
  if (
    typeof maxProposalDepth !== "number" ||
    !Number.isInteger(maxProposalDepth) ||
    maxProposalDepth < 0
  ) {
    throw new Error(
      `Invalid maxProposalDepth "${String(maxProposalDepth)}": expected a non-negative integer`,
    );
  }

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

  if (partial?.verifierPolicy !== undefined && !isValidVerifierPolicy(partial.verifierPolicy)) {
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

  let verifierPolicy: VerifierPolicy;
  if (coercedOffFromLegacyFlag) {
    verifierPolicy = "off";
  } else if (partial?.verifierPolicy !== undefined) {
    verifierPolicy = partial.verifierPolicy;
  } else if (partial?.requireFreshVerifier === false) {
    verifierPolicy = "off";
  } else if (partial?.requireFreshVerifier === true) {
    verifierPolicy = profilePreset
      ? profilePreset.verifierPolicy === "off"
        ? "always"
        : profilePreset.verifierPolicy
      : "always";
  } else if (profilePreset) {
    verifierPolicy = profilePreset.verifierPolicy;
  } else {
    verifierPolicy = DEFAULT_RUN_CONFIG.requireFreshVerifier ? "always" : "off";
  }

  const requireFreshVerifier = verifierPolicy !== "off";

  let finalAdversarialReview: boolean;
  if (coercedOffFromLegacyFlag) {
    finalAdversarialReview = false;
  } else if (partial?.finalAdversarialReview !== undefined) {
    finalAdversarialReview = partial.finalAdversarialReview;
  } else if (verifierPolicy === "off") {
    finalAdversarialReview = false;
  } else {
    finalAdversarialReview = profilePreset?.finalAdversarialReview ?? false;
  }

  const config: RunConfig = {
    ...(profile ? { profile } : {}),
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
    partial?.scoutToolBudget !== undefined &&
    partial.scoutToolBudget !== null
  ) {
    config.scoutToolBudget = validateToolBudget(
      partial.scoutToolBudget,
      "scoutToolBudget",
    );
  }
  if (
    partial?.verifierToolBudget !== undefined &&
    partial.verifierToolBudget !== null
  ) {
    config.verifierToolBudget = validateToolBudget(
      partial.verifierToolBudget,
      "verifierToolBudget",
    );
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
  const complexityModels = validateAndCloneComplexityModels(
    partial?.complexityModels,
  );
  if (complexityModels !== undefined) {
    config.complexityModels = complexityModels;
  }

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
