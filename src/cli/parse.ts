export interface SubcommandSpec {
  name: string;
  usage: string;
  description: string;
}

export const TROOP_SUBCOMMAND_SPECS: readonly SubcommandSpec[] = Object.freeze([
  {
    name: "models",
    usage: "/troop models",
    description: "Configure default, scout, verifier, and worker models",
  },
  {
    name: "stop",
    usage: "/troop stop",
    description: "Stop the active wave and clean up temporary worktrees",
  },
]);

/**
 * Legacy-compatible configure command union preserved for `configure-ui.ts`
 * (PR 2 owns rewriting `configure-ui.ts`). `parseTroopCommand` itself only
 * produces `ParsedTroopCommand`.
 */
export type TroopConfigureAction =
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
    };

export type ParsedTroopCommand =
  | { kind: "empty" }
  | { kind: "goal"; goal: string }
  | { kind: "models" }
  | { kind: "stop" };

export type TroopCommand = ParsedTroopCommand | TroopConfigureAction;

interface DetailedToken {
  value: string;
  quoted: boolean;
}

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

/**
 * Parses `/troop ...` arguments under the minimal 3-command, 0-flag surface:
 * - Empty input -> `{ kind: "empty" }`
 * - Exact unquoted `"models"` -> `{ kind: "models" }`
 * - Exact unquoted `"stop"` -> `{ kind: "stop" }`
 * - Everything else (single words, multi-word plain English starting with any
 *   verb including `"stop"`/`"models"`, embedded `--flags`, contractions) ->
 *   `{ kind: "goal", goal }`.
 */
export function parseTroopCommand(args: string): ParsedTroopCommand {
  const trimmed = args.trim();
  if (trimmed.length === 0) {
    return { kind: "empty" };
  }

  if (trimmed === "models") {
    return { kind: "models" };
  }
  if (trimmed === "stop") {
    return { kind: "stop" };
  }

  // Unwrap a single outer matching quote pair (e.g. `/troop "Add OAuth"` or `/troop "stop"`)
  // without breaking plain-English contractions or interior quotes.
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    const tokenized = tokenizeArgsDetailed(trimmed);
    if (
      tokenized.ok &&
      tokenized.tokens.length === 1 &&
      tokenized.tokens[0]!.quoted
    ) {
      const inner = tokenized.tokens[0]!.value.trim();
      if (inner.length === 0) {
        return { kind: "empty" };
      }
      return { kind: "goal", goal: inner };
    }
  }

  return { kind: "goal", goal: trimmed };
}

export function formatHelpText(): string {
  return [
    "pi-troop — multi-agent swarm orchestration:",
    "  /troop <goal>   Start a swarm wave (or steer the active wave)",
    "  /troop models   Configure optional scout, verifier, and worker models",
    "  /troop stop     Stop the active wave and clean up temporary worktrees",
  ].join("\n");
}
