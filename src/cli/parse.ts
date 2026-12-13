export interface SubcommandSpec {
  name: string;
  usage: string;
  description: string;
}

export const TROOP_SUBCOMMAND_SPECS: readonly SubcommandSpec[] = Object.freeze([
  {
    name: "status",
    usage: "/troop status [taskRef] [--logs [limit]]",
    description:
      "Show wave status, phases, tasks with failure reasons, and budget; pass a taskRef for task details or --logs for audit events",
  },
  {
    name: "diff",
    usage: "/troop diff [taskRef]",
    description: "Show diff for the integration branch or a specific task",
  },
  {
    name: "undo",
    usage: "/troop undo",
    description: "Safely revert the most recently applied swarm wave",
  },
  {
    name: "stop",
    usage: "/troop stop [--force]",
    description:
      "Immediately abort the active wave (--force also cleans worktrees & branches; alias: exit)",
  },
  {
    name: "configure",
    usage:
      "/troop configure [show | set <key> <value> | unset <key> | reset]",
    description:
      "Configure global (~/.pi/agent/troop.json) default and per-role models",
  },
  {
    name: "help",
    usage: "/troop help",
    description: "Show /troop command and orchestrator tool overview",
  },
]);

/**
 * Legacy and retired slash subcommands, mapped to their RFC-0004 replacement
 * surfaced cleanly at parse time.
 */
export const REMOVED_SUBCOMMAND_HINTS: Readonly<Record<string, string>> =
  Object.freeze({
    plan: 'Use /troop --plan "<goal>" in chat (or ask Pi to plan and confirm before calling troop_dispatch).',
    run: 'Use /troop "<goal>" in chat, or ask Pi directly (headless: pass the prompt to `pi -p` so Pi calls troop_scout + troop_dispatch).',
    approve:
      "Plans are now confirmed conversationally in chat and launched directly via troop_dispatch.",
    apply:
      'Ask Pi to land the wave via troop_control(action: "apply") (or inspect first with /troop diff).',
    pause:
      'Ask Pi to pause the wave via troop_control(action: "pause") (or use /troop stop to abort).',
    resume:
      'Ask Pi to resume the wave via troop_control(action: "resume") or mutate and resume via troop_update.',
    abort:
      "Use /troop stop (add --force to also clean worktrees and branches).",
    clean:
      "Use /troop stop --force to abort and clean up worktrees and branches (clean landings clean up automatically).",
    "add-task":
      "Describe the new task or flow to Pi in chat — it will add it atomically via troop_update.",
    fail: "Use /troop stop to end the wave (add --force to also clean worktrees and branches).",
    review:
      "Review contracts and tasks directly in chat with Pi before troop_dispatch.",
    inspect:
      "Use /troop status [taskRef] (or ask Pi to inspect via troop_inspect).",
    logs: "Use /troop status --logs [limit] (or troop_inspect(action: \"logs\")).",
    retry:
      "Ask Pi in chat to retry the task (with optional hint or expanded ownedPaths) via troop_update.",
    skip: "Ask Pi in chat to skip the task via troop_update.",
    proposals:
      "Ask Pi in chat to review and approve/reject pending worker proposals via troop_update.",
    amend:
      "Ask Pi in chat to amend contracts.md atomically via troop_update.",
    diagnose:
      "Pi triages failures directly via troop_inspect + troop_update.",
    steer:
      'Tell Pi in chat what the worker should change — it will steer the task via troop_update.',
  });

/** Retired goal-command CLI flags, mapped to their RFC-0004 replacement. */
export const RETIRED_FLAG_HINTS: Readonly<Record<string, string>> =
  Object.freeze({
    "--worker-mode":
      "worker execution mode is auto-selected (rpc_detached when pi-subagents supports it, else delegation)",
    "--scout-thinking":
      "configure scout.model via /troop configure set scout.model provider/model:high",
    "--worker-thinking":
      "configure worker.model via /troop configure set worker.model provider/model:high",
    "--verifier-thinking":
      "configure verifier.model via /troop configure set verifier.model provider/model:high",
    "--max-spawns":
      "spawns are unlimited by default; mention a budget cap in chat for troop_dispatch(maxBudgetUsd) if needed",
    "--force-swarm":
      "Pi decides directly in the main window when to call troop_dispatch; just ask Pi to dispatch a swarm wave",
    "--no-apply":
      "ask Pi to pass autoApply: false to troop_dispatch",
    "--apply":
      "auto-apply is enabled by default; ask Pi to pass autoApply: true/false to troop_dispatch",
    "--yes":
      "omit --plan so Pi dispatches directly without gating",
    "-y": "omit --plan so Pi dispatches directly without gating",
    "--profile":
      "profiles were retired; pi-troop uses adaptive verification and balanced defaults automatically",
    "--concurrency":
      "concurrency is managed automatically (default 4 parallel workers)",
    "--max-budget":
      "mention your budget cap in chat so Pi passes maxBudgetUsd to troop_dispatch",
    "--trust-project-commands":
      "project config (.pi/troop.json) was retired; verification commands are auto-detected",
    "--no-verifier":
      "verification policy is managed automatically (adaptive per-task + final adversarial review)",
    "--proposal-policy":
      "worker task proposals are auto-admitted by default",
    "--subagent-timeout":
      "subagent timeouts are managed automatically",
    "--scout-model":
      "set scout.model via /troop configure set scout.model <provider/model[:thinking]>",
    "--worker-model":
      "set worker.model via /troop configure set worker.model <provider/model[:thinking]>",
    "--verifier-model":
      "set verifier.model via /troop configure set verifier.model <provider/model[:thinking]>",
    "--scout-tool-budget":
      "troop_scout queries are read-only and unbounded by default",
    "--verifier-tool-budget":
      "verifier tool budgets are managed automatically",
  });

function removedSubcommandError(sub: string): TroopCommand {
  return {
    kind: "error",
    message: `/troop ${sub} was removed. ${REMOVED_SUBCOMMAND_HINTS[sub]}`,
  };
}

export type TroopCommand =
  | { kind: "help" }
  | { kind: "goal"; goal: string; plan: boolean }
  | { kind: "undo" }
  | { kind: "stop"; force: boolean }
  | { kind: "configure"; action: "wizard" }
  | { kind: "configure"; action: "show" }
  | {
      kind: "configure";
      action: "set";
      key: string;
      value: string;
    }
  | {
      kind: "configure";
      action: "unset";
      key: string;
    }
  | {
      kind: "configure";
      action: "reset";
    }
  | { kind: "status"; taskId?: string; logs?: true; limit?: number }
  | { kind: "diff"; taskId?: string }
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

function splitFlagEquals(tok: string): { flag: string; inlineValue?: string } {
  const eq = tok.indexOf("=");
  if (eq === -1) return { flag: tok };
  return { flag: tok.slice(0, eq), inlineValue: tok.slice(eq + 1) };
}

function parseGoalShortcut(tokens: readonly DetailedToken[]): TroopCommand {
  const goalParts: string[] = [];
  let plan = false;

  for (let i = 0; i < tokens.length; i++) {
    const { value: tok, quoted } = tokens[i];
    if (quoted) {
      goalParts.push(tok);
      continue;
    }
    const { flag } = splitFlagEquals(tok);
    if (tok === "--plan") {
      plan = true;
      continue;
    }
    if (Object.hasOwn(RETIRED_FLAG_HINTS, flag)) {
      return {
        kind: "error",
        message: `Flag ${flag} was retired: ${RETIRED_FLAG_HINTS[flag]}.`,
      };
    }
    if (tok.startsWith("-")) {
      return {
        kind: "error",
        message: `Unknown flag "${tok}" for /troop. Usage: /troop [--plan] "<goal>"`,
      };
    }
    goalParts.push(tok);
  }

  const goal = goalParts.join(" ").trim();
  if (!goal) {
    return {
      kind: "error",
      message: 'Usage: /troop [--plan] "<goal>"',
    };
  }
  return { kind: "goal", goal, plan };
}

const PROJECT_CONFIG_RETIRED_ERROR =
  "Project config (.pi/troop.json) is no longer supported; pi-troop config is global-only in ~/.pi/agent/troop.json.";

function extractConfigurePositionals(
  tail: readonly string[],
  action: "set" | "unset" | "reset",
  usage: string,
): { ok: true; positionals: string[] } | { ok: false; error: string } {
  const positionals: string[] = [];
  for (const tok of tail) {
    if (tok === "--project" || tok.startsWith("--project=")) {
      return { ok: false, error: PROJECT_CONFIG_RETIRED_ERROR };
    }
    if (tok === "--global") {
      continue;
    }
    if (action === "reset") {
      return {
        ok: false,
        error: `Unknown argument "${tok}" for /troop configure reset. ${usage}`,
      };
    }
    if (tok.startsWith("-")) {
      return {
        ok: false,
        error: `Unknown flag "${tok}" for /troop configure ${action}. ${usage}`,
      };
    }
    positionals.push(tok);
  }
  return { ok: true, positionals };
}

function parseConfigureCommand(rest: readonly string[]): TroopCommand {
  const usage =
    "Usage: /troop configure [show | set <key> <value> | unset <key> | reset]";
  if (rest.length === 0) {
    return { kind: "configure", action: "wizard" };
  }

  const [action, ...tail] = rest;
  if (action === "--project" || action.startsWith("--project=")) {
    return { kind: "error", message: PROJECT_CONFIG_RETIRED_ERROR };
  }
  if (action === "--global" && tail.length === 0) {
    return { kind: "configure", action: "wizard" };
  }

  if (action === "wizard" || action === "show") {
    for (const tok of tail) {
      if (tok === "--project" || tok.startsWith("--project=")) {
        return { kind: "error", message: PROJECT_CONFIG_RETIRED_ERROR };
      }
      if (tok === "--global") continue;
      return { kind: "error", message: usage };
    }
    return { kind: "configure", action };
  }

  if (action === "set" || action === "unset" || action === "reset") {
    const parsed = extractConfigurePositionals(tail, action, usage);
    if (!parsed.ok) return { kind: "error", message: parsed.error };
    const { positionals } = parsed;

    if (action === "reset") {
      return { kind: "configure", action: "reset" };
    }
    if (action === "unset") {
      if (positionals.length !== 1) return { kind: "error", message: usage };
      return { kind: "configure", action: "unset", key: positionals[0] };
    }
    if (positionals.length !== 2) return { kind: "error", message: usage };
    const [key, value] = positionals;
    return {
      kind: "configure",
      action: "set",
      key,
      value,
    };
  }

  return {
    kind: "error",
    message: `Unknown /troop configure action "${action}". ${usage}`,
  };
}

const STATUS_USAGE = "Usage: /troop status [taskRef] [--logs [limit]]";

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
      if (
        raw === undefined &&
        rest[i + 1] !== undefined &&
        /^\d+$/.test(rest[i + 1])
      ) {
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
      message: `Pass either a taskRef or --logs, not both. ${STATUS_USAGE}`,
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
    return parseGoalShortcut(tokens);
  }

  const sub = first.value;
  const rest = restDetailed.map((t) => t.value);

  if (Object.hasOwn(REMOVED_SUBCOMMAND_HINTS, sub)) {
    return removedSubcommandError(sub);
  }

  switch (sub) {
    case "help":
    case "--help":
    case "-h": {
      if (rest.length === 0) {
        return { kind: "help" };
      }
      return { kind: "error", message: "Usage: /troop help" };
    }

    case "undo": {
      if (rest.length > 0) {
        return { kind: "error", message: "Usage: /troop undo" };
      }
      return { kind: "undo" };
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

    case "configure":
      return parseConfigureCommand(rest);

    case "status":
      return parseStatusCommand(rest);

    case "diff":
      if (rest.length > 1 || (rest[0] && rest[0].startsWith("-"))) {
        return { kind: "error", message: "Usage: /troop diff [taskRef]" };
      }
      return rest[0] ? { kind: "diff", taskId: rest[0] } : { kind: "diff" };

    default:
      if (tokens.length === 1 && !sub.startsWith("-")) {
        return {
          kind: "error",
          message: `Unknown /troop subcommand "${sub}". Run /troop help for available commands, or wrap a one-word goal in quotes: /troop "${sub}"`,
        };
      }
      return parseGoalShortcut(tokens);
  }
}

export function formatHelpText(): string {
  const lines = [
    "pi-troop — main-window multi-agent swarm orchestration",
    "",
    "Orchestrator tools (invoked naturally by Pi in chat):",
    "  troop_scout    Parallel read-only codebase research + repo context",
    "  troop_dispatch Validate & launch a parallel wave in isolated worktrees",
    "  troop_update   Atomically add flows, edit tasks, amend contracts, or steer/retry",
    "  troop_inspect  Read status, task details, diff, logs, contracts, or blackboard",
    "  troop_control  Lifecycle switches: pause, resume, apply, undo, stop",
    "",
    "Slash commands (zero-LLM utilities + prompt shortcut):",
    '  /troop [--plan] "<goal>"   Ask Pi to orchestrate <goal> (--plan confirms first)',
    "  /troop                     Show active wave status (or this help when idle)",
  ];
  for (const spec of TROOP_SUBCOMMAND_SPECS) {
    lines.push(`  ${spec.usage.padEnd(26)} ${spec.description}`);
  }
  return lines.join("\n");
}
