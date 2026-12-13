import {
  MAX_SUBAGENT_TIMEOUT_MS,
  VALID_PROFILES,
  VALID_PROPOSAL_POLICIES,
} from "../config.ts";
import type {
  ProposalPolicy,
  RoleModelOverride,
  RunConfig,
  TroopProfile,
  TroopRole,
} from "../types.ts";
import {
  parseModelThinkingSpec,
  parseToolBudgetValue,
} from "../user-config.ts";
import type { ApplyIntegrationMode } from "../worktree.ts";

export interface SubcommandSpec {
  name: string;
  usage: string;
  description: string;
}

const PLAN_RUN_PRIMARY_FLAGS =
  "[--plan] [--no-apply] [--yes] [--profile <fast|balanced|thorough>] [--max-budget <usd|none>] [--concurrency <n>] [--trust-project-commands]";

const PLAN_RUN_COMMON_FLAGS =
  "[--profile <fast|balanced|thorough>] [--concurrency <n>] [--max-budget <usd|none>] [--force-swarm] [--trust-project-commands] [--subagent-timeout <ms|none>] [--scout-tool-budget <soft/hard|hard|none>] [--verifier-tool-budget <soft/hard|hard|none>] [--no-verifier] [--proposal-policy <human_gate|auto_admit>] [--scout-model <m[:t]>] [--worker-model <m[:t]>] [--verifier-model <m[:t]>]";

export const TROOP_SUBCOMMAND_SPECS: readonly SubcommandSpec[] = Object.freeze([
  {
    name: "status",
    usage: "/troop status [taskId] [--logs [limit]]",
    description:
      "Show run status, tasks with failure reasons, and budget; pass a taskId for task details or --logs for recent audit events",
  },
  {
    name: "diff",
    usage: "/troop diff [taskId]",
    description: "Show diff for the integration branch or a specific task",
  },
  {
    name: "undo",
    usage: "/troop undo",
    description: "Safely revert the most recently auto-applied swarm wave",
  },
  {
    name: "stop",
    usage: "/troop stop [--force]",
    description: "Stop the active swarm run immediately (alias: exit)",
  },
  {
    name: "configure",
    usage:
      "/troop configure [show | set <key> <value> [--project] | unset <key> [--project] | reset [--project]]",
    description:
      "Configure global (~/.pi/agent/troop.json) or project (.pi/troop.json) defaults and role models",
  },
  {
    name: "help",
    usage: "/troop help [--all]",
    description:
      "Show /troop command help (--all includes headless/scripting aliases)",
  },
]);

/** Minimal headless/scripting aliases (shown only by `/troop help --all`). */
export const TROOP_LEGACY_SUBCOMMAND_SPECS: readonly SubcommandSpec[] =
  Object.freeze([
    {
      name: "plan",
      usage: `/troop plan <goal> ${PLAN_RUN_COMMON_FLAGS}`,
      description:
        'Alias for /troop "<goal>" --plan: scout, review contracts, then run and auto-apply on approval',
    },
    {
      name: "run",
      usage: `/troop run <goal> [--yes] [--plan] [--no-apply] ${PLAN_RUN_COMMON_FLAGS}`,
      description:
        'Alias for /troop "<goal>" (contract review unless --yes)',
    },
    {
      name: "approve",
      usage: "/troop approve",
      description:
        "Approve and freeze the pending contract_review draft and start the swarm (headless)",
    },
    {
      name: "apply",
      usage: "/troop apply [auto|ff|merge|cherry-pick|branch] [branchName]",
      description: "Manually land a completed run's integration branch",
    },
    {
      name: "pause",
      usage: "/troop pause [--stop-active]",
      description:
        "Pause dispatching (drains active workers unless --stop-active)",
    },
    {
      name: "resume",
      usage:
        '/troop resume [--max-budget <usd|none>] [--max-spawns <n|none>] [--worktree-setup "<cmd>"]',
      description:
        "Resume a paused run (optionally raising caps or setting a worktree setup command)",
    },
    {
      name: "abort",
      usage: "/troop abort",
      description: "Abort the active swarm run (scripted alias of /troop stop)",
    },
    {
      name: "clean",
      usage: "/troop clean [--delete-branches]",
      description: "Clean up worktrees and temporary refs for the run",
    },
  ]);

export const TROOP_ALL_SUBCOMMAND_SPECS: readonly SubcommandSpec[] =
  Object.freeze([...TROOP_SUBCOMMAND_SPECS, ...TROOP_LEGACY_SUBCOMMAND_SPECS]);

/**
 * Manual DAG-surgery subcommands removed by RFC-0003 Option A, mapped to the
 * replacement surfaced in the parse error.
 */
export const REMOVED_SUBCOMMAND_HINTS: Readonly<Record<string, string>> =
  Object.freeze({
    "add-task":
      'Describe the missing work to Pi in chat (it can start a follow-up wave), or start a new run with /troop "<goal>".',
    fail: "Use /troop stop to end the run (add --force to also clean worktrees and branches).",
    review:
      "Run bare /troop to reopen contract review (headless: /troop approve or /troop abort).",
    inspect: "Use /troop status <taskId>.",
    logs: "Use /troop status --logs [limit].",
    retry:
      'Run bare /troop for recovery actions on a paused run, or ask Pi naturally (e.g. "retry task <id> with a hint").',
    skip: 'Run bare /troop for recovery actions on a paused run, or ask Pi naturally (e.g. "skip task <id>").',
    proposals:
      "Run bare /troop to review pending task proposals, or ask Pi to approve/reject them.",
    amend:
      "Run bare /troop to review a pending contract amendment, or ask Pi naturally.",
    diagnose:
      "Diagnosis and remediation run automatically; run bare /troop for recovery actions, or ask Pi naturally.",
    steer:
      'Tell Pi in chat what the worker should change (e.g. "tell task <id> to use the new API").',
  });

/** CLI flags retired by RFC-0003 Phase B, mapped to their replacement. */
export const RETIRED_FLAG_HINTS: Readonly<Record<string, string>> =
  Object.freeze({
    "--worker-mode":
      "the worker execution mode is auto-selected (rpc_detached when pi-subagents supports it, else delegation)",
    "--scout-thinking":
      "use inline thinking on the model, e.g. --scout-model provider/model:high, or --profile",
    "--worker-thinking":
      "use inline thinking on the model, e.g. --worker-model provider/model:high, or --profile",
    "--verifier-thinking":
      "use inline thinking on the model, e.g. --verifier-model provider/model:high, or --profile",
    "--max-spawns":
      "the spawn ceiling is derived automatically; use --max-budget for cost control",
  });

function removedSubcommandError(sub: string): TroopCommand {
  return {
    kind: "error",
    message: `/troop ${sub} was removed. ${REMOVED_SUBCOMMAND_HINTS[sub]}`,
  };
}

export type TroopCommand =
  | { kind: "help"; all?: boolean }
  | { kind: "undo" }
  | { kind: "stop"; force: boolean }
  | {
      kind: "plan";
      goal: string;
      configOverrides: Partial<RunConfig>;
      trustProjectCommands?: true;
      forceSwarm?: true;
    }
  | {
      kind: "run";
      goal: string;
      yes: boolean;
      configOverrides: Partial<RunConfig>;
      trustProjectCommands?: true;
      forceSwarm?: true;
      /** True when --yes/-y was passed explicitly (suppresses profile plan gate). */
      explicitYes?: true;
    }
  | { kind: "configure"; action: "wizard" }
  | { kind: "configure"; action: "show" }
  | {
      kind: "configure";
      action: "set";
      key: string;
      value: string;
      scope: "global" | "project";
    }
  | {
      kind: "configure";
      action: "unset";
      key: string;
      scope: "global" | "project";
    }
  | {
      kind: "configure";
      action: "reset";
      scope: "global" | "project";
    }
  | { kind: "approve" }
  | { kind: "status"; taskId?: string; logs?: true; limit?: number }
  | { kind: "diff"; taskId?: string }
  | {
      kind: "apply";
      mode?: ApplyIntegrationMode | "auto";
      branchName?: string;
    }
  | { kind: "pause"; stopActive: boolean }
  | {
      kind: "resume";
      maxBudgetUsd?: number | null;
      maxTotalSpawns?: number | null;
      worktreeSetupCommand?: string;
    }
  | { kind: "abort" }
  | { kind: "clean"; deleteBranches: boolean }
  | { kind: "error"; message: string };

interface DetailedToken {
  value: string;
  quoted: boolean;
}

type ParseResult<T> = { ok: true; value: T } | { ok: false; error: string };

function tokenizeArgsDetailed(
  input: string,
): { ok: true; tokens: DetailedToken[] } | { ok: false; error: string } {
  const tokens: DetailedToken[] = [];
  let current = "";
  let inToken = false;
  let tokenQuoted = false;
  let quote: "'" | '"' | null = null;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i];

    if (quote !== null) {
      if (ch === quote) {
        quote = null;
      } else if (quote === '"' && ch === "\\" && i + 1 < input.length) {
        i++;
        current += input[i];
      } else {
        current += ch;
      }
      continue;
    }

    if (ch === "'" || ch === '"') {
      quote = ch;
      inToken = true;
      tokenQuoted = true;
      continue;
    }

    if (ch === "\\" && i + 1 < input.length) {
      i++;
      current += input[i];
      inToken = true;
      continue;
    }

    if (/\s/.test(ch)) {
      if (inToken) {
        tokens.push({ value: current, quoted: tokenQuoted });
        current = "";
        inToken = false;
        tokenQuoted = false;
      }
      continue;
    }

    current += ch;
    inToken = true;
  }

  if (quote !== null) {
    return { ok: false, error: `Unterminated ${quote} quote in arguments` };
  }
  if (inToken) {
    tokens.push({ value: current, quoted: tokenQuoted });
  }
  return { ok: true, tokens };
}

export function tokenizeArgs(
  input: string,
): { ok: true; tokens: string[] } | { ok: false; error: string } {
  const res = tokenizeArgsDetailed(input);
  if (!res.ok) return res;
  return { ok: true, tokens: res.tokens.map((t) => t.value) };
}

function parsePositiveInt(
  raw: string | undefined,
  flag: string,
): ParseResult<number> {
  if (raw === undefined || !/^\d+$/.test(raw)) {
    return { ok: false, error: `${flag} requires a positive integer` };
  }
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 1) {
    return { ok: false, error: `${flag} requires a positive integer` };
  }
  return { ok: true, value: n };
}

function parseClearablePositiveInt(
  raw: string | undefined,
  flag: string,
  max?: number,
): ParseResult<number | null> {
  const errMsg =
    max !== undefined
      ? `${flag} requires an integer between 1 and ${max} or none/unlimited`
      : `${flag} requires a positive integer or none/unlimited`;
  if (raw === undefined || raw.trim().length === 0) {
    return {
      ok: false,
      error: errMsg,
    };
  }
  const trimmed = raw.trim();
  const lower = trimmed.toLowerCase();
  if (lower === "none" || lower === "unlimited") {
    return { ok: true, value: null };
  }
  if (!/^\d+$/.test(trimmed)) {
    return {
      ok: false,
      error: errMsg,
    };
  }
  const n = Number(trimmed);
  if (!Number.isSafeInteger(n) || n < 1 || (max !== undefined && n > max)) {
    return {
      ok: false,
      error: errMsg,
    };
  }
  return { ok: true, value: n };
}

function parseClearablePositiveNumber(
  raw: string | undefined,
  flag: string,
): ParseResult<number | null> {
  if (raw === undefined || raw.trim().length === 0) {
    return {
      ok: false,
      error: `${flag} requires a positive number or none/unlimited`,
    };
  }
  const trimmed = raw.trim();
  const lower = trimmed.toLowerCase();
  if (lower === "none" || lower === "unlimited") {
    return { ok: true, value: null };
  }
  const n = Number(trimmed);
  if (!Number.isFinite(n) || n <= 0) {
    return {
      ok: false,
      error: `${flag} requires a positive number or none/unlimited`,
    };
  }
  return { ok: true, value: n };
}

const VALID_PROPOSAL_POLICY_SET = new Set<string>(VALID_PROPOSAL_POLICIES);
const VALID_PROFILE_SET = new Set<string>(VALID_PROFILES);

function parseEnumFlag<T extends string>(
  raw: string | undefined,
  flag: string,
  allowed: readonly T[],
  allowedSet: ReadonlySet<string>,
): ParseResult<T> {
  if (raw === undefined || raw.length === 0) {
    return {
      ok: false,
      error: `${flag} requires a value: ${allowed.join(" or ")}`,
    };
  }
  if (!allowedSet.has(raw)) {
    return {
      ok: false,
      error: `Invalid ${flag} "${raw}". Expected one of: ${allowed.join(", ")}`,
    };
  }
  return { ok: true, value: raw as T };
}

const ROLE_MODEL_FLAGS: Readonly<Record<string, TroopRole>> = Object.freeze({
  "--scout-model": "troop-scout",
  "--worker-model": "troop-worker",
  "--verifier-model": "troop-verifier",
});

function applyRoleModelFlag(
  configOverrides: Partial<RunConfig>,
  role: TroopRole,
  flag: string,
  raw: string | undefined,
): { ok: true } | { ok: false; error: string } {
  if (raw === undefined || raw.trim().length === 0) {
    return {
      ok: false,
      error: `${flag} requires a model specification (e.g. provider/model, provider/model:high, or inherit)`,
    };
  }
  let spec;
  try {
    spec = parseModelThinkingSpec(raw);
  } catch (err) {
    return {
      ok: false,
      error: `${flag}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  configOverrides.roleModels = configOverrides.roleModels ?? {};
  const existing: RoleModelOverride = {
    ...(configOverrides.roleModels[role] ?? {}),
  };
  if (spec.clear) {
    existing.model = undefined;
    existing.thinking = undefined;
  } else {
    existing.model = spec.model;
    existing.thinking = spec.thinking;
  }
  configOverrides.roleModels[role] = existing;
  return { ok: true };
}

const TOOL_BUDGET_FLAGS: Readonly<
  Record<string, "scoutToolBudget" | "verifierToolBudget">
> = Object.freeze({
  "--scout-tool-budget": "scoutToolBudget",
  "--verifier-tool-budget": "verifierToolBudget",
});

function applyToolBudgetFlag(
  configOverrides: Partial<RunConfig>,
  field: "scoutToolBudget" | "verifierToolBudget",
  flag: string,
  raw: string | undefined,
): { ok: true } | { ok: false; error: string } {
  if (raw === undefined || raw.trim().length === 0) {
    return {
      ok: false,
      error: `${flag} requires a tool budget (<soft>/<hard>, <hard>, or none/unlimited)`,
    };
  }
  let parsed;
  try {
    parsed = parseToolBudgetValue(raw, field);
  } catch (err) {
    return {
      ok: false,
      error: `${flag}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  configOverrides[field] = parsed ?? undefined;
  return { ok: true };
}

function splitFlagEquals(tok: string): { flag: string; inlineValue?: string } {
  const eq = tok.indexOf("=");
  if (eq === -1) return { flag: tok };
  return { flag: tok.slice(0, eq), inlineValue: tok.slice(eq + 1) };
}

function parsePlanOrRun(
  sub: "default" | "plan" | "run",
  rest: readonly DetailedToken[],
): TroopCommand {
  const configOverrides: Partial<RunConfig> = {};
  const goalParts: string[] = [];
  let yes = sub === "default";
  let explicitYes = false;
  let trustProjectCommands = false;
  let forceSwarm = false;
  let forcePlan = sub === "plan";

  for (let i = 0; i < rest.length; i++) {
    const { value: tok, quoted } = rest[i];
    if (quoted) {
      goalParts.push(tok);
      continue;
    }
    const { flag, inlineValue } = splitFlagEquals(tok);
    const readInlineOrNext = (): string | undefined =>
      inlineValue !== undefined ? inlineValue : rest[++i]?.value;

    if (Object.hasOwn(RETIRED_FLAG_HINTS, flag)) {
      return {
        kind: "error",
        message: `Flag ${flag} was retired: ${RETIRED_FLAG_HINTS[flag]}.`,
      };
    }

    if (flag === "--concurrency") {
      const parsed = parsePositiveInt(readInlineOrNext(), "--concurrency");
      if (!parsed.ok) return { kind: "error", message: parsed.error };
      configOverrides.maxConcurrency = parsed.value;
    } else if (flag === "--profile") {
      const parsed = parseEnumFlag<TroopProfile>(
        readInlineOrNext(),
        "--profile",
        VALID_PROFILES,
        VALID_PROFILE_SET,
      );
      if (!parsed.ok) return { kind: "error", message: parsed.error };
      configOverrides.profile = parsed.value;
    } else if (tok === "--trust-project-commands") {
      trustProjectCommands = true;
    } else if (tok === "--force-swarm") {
      forceSwarm = true;
    } else if (flag === "--max-budget") {
      const parsed = parseClearablePositiveNumber(
        readInlineOrNext(),
        "--max-budget",
      );
      if (!parsed.ok) return { kind: "error", message: parsed.error };
      configOverrides.maxBudgetUsd = parsed.value ?? undefined;
    } else if (flag === "--subagent-timeout") {
      const parsed = parseClearablePositiveInt(
        readInlineOrNext(),
        "--subagent-timeout",
        MAX_SUBAGENT_TIMEOUT_MS,
      );
      if (!parsed.ok) return { kind: "error", message: parsed.error };
      configOverrides.subagentTimeoutMs = parsed.value ?? undefined;
    } else if (tok === "--no-verifier") {
      configOverrides.requireFreshVerifier = false;
    } else if (sub !== "plan" && tok === "--plan") {
      forcePlan = true;
      yes = false;
    } else if (sub !== "plan" && tok === "--no-apply") {
      configOverrides.autoApply = false;
    } else if (sub !== "plan" && tok === "--apply") {
      configOverrides.autoApply = true;
    } else if (flag === "--proposal-policy") {
      const parsed = parseEnumFlag<ProposalPolicy>(
        readInlineOrNext(),
        "--proposal-policy",
        VALID_PROPOSAL_POLICIES,
        VALID_PROPOSAL_POLICY_SET,
      );
      if (!parsed.ok) return { kind: "error", message: parsed.error };
      configOverrides.proposalPolicy = parsed.value;
    } else if (Object.hasOwn(TOOL_BUDGET_FLAGS, flag)) {
      const res = applyToolBudgetFlag(
        configOverrides,
        TOOL_BUDGET_FLAGS[flag],
        flag,
        readInlineOrNext(),
      );
      if (!res.ok) return { kind: "error", message: res.error };
    } else if (Object.hasOwn(ROLE_MODEL_FLAGS, flag)) {
      const res = applyRoleModelFlag(
        configOverrides,
        ROLE_MODEL_FLAGS[flag],
        flag,
        readInlineOrNext(),
      );
      if (!res.ok) return { kind: "error", message: res.error };
    } else if (sub !== "plan" && (tok === "--yes" || tok === "-y")) {
      yes = true;
      explicitYes = true;
    } else if (tok.startsWith("-")) {
      const cmdLabel = sub === "default" ? "/troop" : `/troop ${sub}`;
      return { kind: "error", message: `Unknown flag "${tok}" for ${cmdLabel}` };
    } else {
      goalParts.push(tok);
    }
  }

  const goal = goalParts.join(" ").trim();
  if (!goal) {
    const usage =
      sub === "default"
        ? `Usage: /troop "<goal>" ${PLAN_RUN_PRIMARY_FLAGS} (advanced: /troop help --all)`
        : `Usage: /troop ${sub} <goal>${sub === "run" ? " [--yes] [--plan] [--no-apply]" : ""} ${PLAN_RUN_COMMON_FLAGS}`;
    return { kind: "error", message: usage };
  }

  if (forcePlan) {
    const planCmd: Extract<TroopCommand, { kind: "plan" }> = {
      kind: "plan",
      goal,
      configOverrides,
    };
    if (trustProjectCommands) planCmd.trustProjectCommands = true;
    if (forceSwarm) planCmd.forceSwarm = true;
    return planCmd;
  }
  const cmd: Extract<TroopCommand, { kind: "run" }> = {
    kind: "run",
    goal,
    yes,
    configOverrides,
  };
  if (trustProjectCommands) cmd.trustProjectCommands = true;
  if (forceSwarm) cmd.forceSwarm = true;
  if (explicitYes) cmd.explicitYes = true;
  return cmd;
}

function extractConfigureScope(
  tail: readonly string[],
  action: "set" | "unset" | "reset",
  usage: string,
):
  | { ok: true; scope: "global" | "project"; positionals: string[] }
  | { ok: false; error: string } {
  let scope: "global" | "project" = "global";
  const positionals: string[] = [];
  for (const tok of tail) {
    if (tok === "--project") {
      scope = "project";
    } else if (tok === "--global") {
      scope = "global";
    } else if (action === "reset") {
      return {
        ok: false,
        error: `Unknown argument "${tok}" for /troop configure reset. ${usage}`,
      };
    } else if (
      tok.startsWith("-") &&
      (action === "unset" || positionals.length === 0)
    ) {
      return {
        ok: false,
        error: `Unknown flag "${tok}" for /troop configure ${action}. ${usage}`,
      };
    } else {
      positionals.push(tok);
    }
  }
  return { ok: true, scope, positionals };
}

function parseConfigureCommand(rest: readonly string[]): TroopCommand {
  const usage =
    "Usage: /troop configure [show | set <key> <value> [--project] | unset <key> [--project] | reset [--project]]";
  if (rest.length === 0) {
    return { kind: "configure", action: "wizard" };
  }

  const [action, ...tail] = rest;
  if (action === "wizard" || action === "show") {
    if (tail.length > 0) return { kind: "error", message: usage };
    return { kind: "configure", action };
  }

  if (action === "set" || action === "unset" || action === "reset") {
    const parsed = extractConfigureScope(tail, action, usage);
    if (!parsed.ok) return { kind: "error", message: parsed.error };
    const { scope, positionals } = parsed;

    if (action === "reset") {
      return { kind: "configure", action: "reset", scope };
    }
    if (action === "unset") {
      if (positionals.length !== 1) return { kind: "error", message: usage };
      return { kind: "configure", action: "unset", key: positionals[0], scope };
    }
    if (positionals.length < 2) return { kind: "error", message: usage };
    const [key, ...valueParts] = positionals;
    return {
      kind: "configure",
      action: "set",
      key,
      value: valueParts.join(" "),
      scope,
    };
  }

  return {
    kind: "error",
    message: `Unknown /troop configure action "${action}". ${usage}`,
  };
}

const VALID_APPLY_MODES = new Set<ApplyIntegrationMode | "auto">([
  "auto",
  "ff",
  "merge",
  "cherry-pick",
  "branch",
]);

const ZERO_ARG_COMMANDS = new Set<"approve" | "abort" | "undo">([
  "approve",
  "abort",
  "undo",
]);

const STATUS_USAGE = "Usage: /troop status [taskId] [--logs [limit]]";

function parseStatusCommand(rest: readonly string[]): TroopCommand {
  let taskId: string | undefined;
  let logs = false;
  let limit: number | undefined;
  for (let i = 0; i < rest.length; i++) {
    const tok = rest[i];
    const { flag, inlineValue } = splitFlagEquals(tok);
    if (flag === "--logs") {
      logs = true;
      let raw = inlineValue;
      if (raw === undefined && rest[i + 1] !== undefined && /^\d+$/.test(rest[i + 1])) {
        raw = rest[++i];
      }
      if (raw !== undefined) {
        const parsed = parsePositiveInt(raw, "--logs");
        if (!parsed.ok) {
          return {
            kind: "error",
            message: `${STATUS_USAGE} (limit must be an integer between 1 and 200)`,
          };
        }
        limit = Math.min(parsed.value, 200);
      }
    } else if (tok.startsWith("-")) {
      return {
        kind: "error",
        message: `Unknown flag "${tok}" for /troop status. ${STATUS_USAGE}`,
      };
    } else if (taskId === undefined) {
      taskId = tok;
    } else {
      return { kind: "error", message: STATUS_USAGE };
    }
  }
  if (taskId !== undefined && logs) {
    return {
      kind: "error",
      message: `Pass either a taskId or --logs, not both. ${STATUS_USAGE}`,
    };
  }
  const cmd: Extract<TroopCommand, { kind: "status" }> = { kind: "status" };
  if (taskId !== undefined) cmd.taskId = taskId;
  if (logs) cmd.logs = true;
  if (limit !== undefined) cmd.limit = limit;
  return cmd;
}

export function parseTroopCommand(args: string): TroopCommand {
  const tokenized = tokenizeArgsDetailed(args.trim());
  if (!tokenized.ok) {
    return { kind: "error", message: tokenized.error };
  }

  const tokens = tokenized.tokens;
  if (tokens.length === 0) {
    return { kind: "help" };
  }

  const [first, ...restDetailed] = tokens;
  if (first.quoted) {
    return parsePlanOrRun("default", tokens);
  }

  const sub = first.value;
  const rest = restDetailed.map((t) => t.value);

  if (Object.hasOwn(REMOVED_SUBCOMMAND_HINTS, sub)) {
    return removedSubcommandError(sub);
  }

  if (ZERO_ARG_COMMANDS.has(sub as "approve" | "abort" | "undo")) {
    if (rest.length > 0) {
      return { kind: "error", message: `Usage: /troop ${sub}` };
    }
    return { kind: sub as "approve" | "abort" | "undo" };
  }

  switch (sub) {
    case "help":
    case "--help":
    case "-h": {
      if (rest.length === 0) {
        return { kind: "help" };
      }
      if (rest.length === 1 && (rest[0] === "--all" || rest[0] === "-a")) {
        return { kind: "help", all: true };
      }
      return { kind: "error", message: "Usage: /troop help [--all]" };
    }

    case "stop":
    case "exit": {
      let force = false;
      for (const tok of rest) {
        if (tok === "--force" || tok === "-f") {
          force = true;
        } else {
          return {
            kind: "error",
            message: `Unknown argument "${tok}" for /troop stop. Usage: /troop stop [--force]`,
          };
        }
      }
      return { kind: "stop", force };
    }

    case "plan":
    case "run":
      return parsePlanOrRun(sub, restDetailed);

    case "configure":
      return parseConfigureCommand(rest);

    case "status":
      return parseStatusCommand(rest);

    case "diff":
      if (rest.length > 1 || (rest[0] && rest[0].startsWith("-"))) {
        return { kind: "error", message: "Usage: /troop diff [taskId]" };
      }
      return rest[0] ? { kind: "diff", taskId: rest[0] } : { kind: "diff" };

    case "apply": {
      if (rest.length === 0) {
        return { kind: "apply" };
      }
      const mode = rest[0] as ApplyIntegrationMode | "auto";
      if (!VALID_APPLY_MODES.has(mode)) {
        return {
          kind: "error",
          message: `Invalid apply mode "${rest[0]}". Expected one of: auto, ff, merge, cherry-pick, branch`,
        };
      }
      if (rest.length > 2) {
        return {
          kind: "error",
          message:
            "Usage: /troop apply [auto|ff|merge|cherry-pick|branch] [branchName]",
        };
      }
      return rest[1]
        ? { kind: "apply", mode, branchName: rest[1] }
        : { kind: "apply", mode };
    }

    case "pause": {
      let stopActive = false;
      for (const tok of rest) {
        if (tok === "--stop-active") {
          stopActive = true;
        } else {
          return {
            kind: "error",
            message: `Unknown argument "${tok}" for /troop pause. Usage: /troop pause [--stop-active]`,
          };
        }
      }
      return { kind: "pause", stopActive };
    }

    case "resume": {
      let maxBudgetUsd: number | null | undefined;
      let maxTotalSpawns: number | null | undefined;
      let worktreeSetupCommand: string | undefined;
      for (let i = 0; i < restDetailed.length; i++) {
        const { value: tok } = restDetailed[i];
        const { flag, inlineValue } = splitFlagEquals(tok);
        if (flag === "--max-budget") {
          const raw =
            inlineValue !== undefined ? inlineValue : restDetailed[++i]?.value;
          const parsed = parseClearablePositiveNumber(raw, "--max-budget");
          if (!parsed.ok) return { kind: "error", message: parsed.error };
          maxBudgetUsd = parsed.value;
        } else if (flag === "--max-spawns") {
          const raw =
            inlineValue !== undefined ? inlineValue : restDetailed[++i]?.value;
          const parsed = parseClearablePositiveInt(raw, "--max-spawns");
          if (!parsed.ok) return { kind: "error", message: parsed.error };
          maxTotalSpawns = parsed.value;
        } else if (flag === "--worktree-setup") {
          let raw: string | undefined;
          if (inlineValue !== undefined) {
            raw = inlineValue;
          } else {
            const nextTok = restDetailed[++i];
            if (!nextTok || (!nextTok.quoted && nextTok.value.startsWith("--"))) {
              return {
                kind: "error",
                message: "--worktree-setup requires a non-empty command",
              };
            }
            raw = nextTok.value;
          }
          const trimmed = raw.trim();
          if (!trimmed) {
            return {
              kind: "error",
              message: "--worktree-setup requires a non-empty command",
            };
          }
          worktreeSetupCommand = trimmed;
        } else {
          return {
            kind: "error",
            message: `Unknown argument "${tok}" for /troop resume`,
          };
        }
      }
      const cmd: TroopCommand = { kind: "resume" };
      if (maxBudgetUsd !== undefined) cmd.maxBudgetUsd = maxBudgetUsd;
      if (maxTotalSpawns !== undefined) cmd.maxTotalSpawns = maxTotalSpawns;
      if (worktreeSetupCommand !== undefined) {
        cmd.worktreeSetupCommand = worktreeSetupCommand;
      }
      return cmd;
    }

    case "clean": {
      let deleteBranches = false;
      for (const tok of rest) {
        if (tok === "--delete-branches") {
          deleteBranches = true;
        } else {
          return {
            kind: "error",
            message: `Unknown argument "${tok}" for /troop clean. Usage: /troop clean [--delete-branches]`,
          };
        }
      }
      return { kind: "clean", deleteBranches };
    }

    default:
      if (tokens.length === 1 && !sub.startsWith("-")) {
        return {
          kind: "error",
          message: `Unknown /troop subcommand "${sub}". Run /troop help for available commands, or wrap a one-word goal in quotes: /troop "${sub}"`,
        };
      }
      return parsePlanOrRun("default", tokens);
  }
}

export function formatHelpText(opts?: { all?: boolean }): string {
  const allSpecByName = new Map(
    TROOP_ALL_SUBCOMMAND_SPECS.map((s) => [s.name, s]),
  );
  const lines = [
    "pi-troop — live multi-agent swarm orchestration",
    "",
    "Quick start:",
    `  /troop "<goal>" ${PLAN_RUN_PRIMARY_FLAGS}`,
    "    Scout, run the swarm to completion, auto-apply changes, and summarize results",
    "    (--plan gates on a readable contracts.md review first; profiles: fast | balanced | thorough)",
    "  /troop",
    "    Open contextual actions hub (when a run exists) or show this help",
    "",
    "Live chat orchestration:",
    "  While a swarm runs (or after it completes/pauses), just talk naturally in Pi chat",
    "  to inspect status, steer workers, retry/skip tasks, raise budget, approve proposals,",
    "  undo, or follow up. Bare /troop offers the same recovery actions as a menu.",
    "",
    "Primary commands:",
  ];

  const pushSpecs = (names: readonly string[]) => {
    for (const name of names) {
      const spec = allSpecByName.get(name);
      if (!spec) continue;
      lines.push(`  ${spec.usage}`);
      lines.push(`    ${spec.description}`);
    }
  };

  pushSpecs(TROOP_SUBCOMMAND_SPECS.map((s) => s.name));

  if (opts?.all) {
    lines.push("", "Headless / scripting aliases:");
    pushSpecs(TROOP_LEGACY_SUBCOMMAND_SPECS.map((s) => s.name));
    lines.push(
      "",
      "Advanced goal flags:",
      `  ${PLAN_RUN_COMMON_FLAGS}`,
      "",
      `Removed: ${Object.keys(REMOVED_SUBCOMMAND_HINTS).join(", ")} (use bare /troop, /troop status, /troop stop, or ask Pi naturally).`,
    );
  } else {
    lines.push(
      "",
      "Run /troop help --all to see headless/scripting aliases and advanced flags.",
    );
  }

  return lines.join("\n");
}
