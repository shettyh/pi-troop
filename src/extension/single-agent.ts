import type {
  ScoutDraft,
  ScoutTaskDraft,
  TaskComplexity,
  TaskRisk,
} from "../types.ts";
import {
  safeSlice,
  sanitizeControlChars,
  sanitizeSingleLine,
} from "./session-context.ts";

export interface SingleAgentHandoffOptions {
  /**
   * When true (e.g. user explicitly declined untrusted project shell commands),
   * omit all scout-suggested verification commands from the handoff prompt.
   */
  omitSuggestedCommands?: boolean;
}

const MAX_CONTRACTS_EXCERPT_CHARS = 2500;

const LEVEL_RANK: Readonly<Record<TaskComplexity | TaskRisk, number>> = {
  low: 1,
  medium: 2,
  high: 3,
};

function dedupeStrings(items: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    const trimmed = item.trim();
    if (trimmed.length > 0 && !seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  return out;
}

function highestLevel<T extends TaskComplexity | TaskRisk>(
  values: readonly (T | undefined)[],
): T | undefined {
  let best: T | undefined;
  let bestRank = 0;
  for (const val of values) {
    if (!val) continue;
    const rank = LEVEL_RANK[val] ?? 0;
    if (rank > bestRank) {
      best = val;
      bestRank = rank;
    }
  }
  return best;
}

function truncateExcerpt(raw: string, maxChars: number): string {
  const trimmed = sanitizeControlChars(raw);
  if (trimmed.length <= maxChars) return trimmed;
  const suffix = "\n… [truncated]";
  const budget = Math.max(1, maxChars - suffix.length);
  return `${safeSlice(trimmed, budget).trimEnd()}${suffix}`;
}

/**
 * When a non-interactive (headless) run gets `swarmRecommendation.recommended === false`
 * with multiple tasks, collapses the draft into a single consolidated scoped task
 * so headless execution still verifies and lands cleanly with 1 worker instead of
 * paying multi-task fan-out and merge overhead.
 */
export function collapseDraftToSingleTask(
  draft: ScoutDraft,
  goal: string,
): ScoutDraft {
  if (draft.tasks.length <= 1) {
    return draft;
  }

  const first = draft.tasks[0]!;
  const consolidatedId = first.id.trim() || "main";
  const trimmedGoal = goal.trim();
  const title =
    trimmedGoal.length > 0
      ? trimmedGoal.length <= 80
        ? trimmedGoal
        : `${safeSlice(trimmedGoal, 79).trimEnd()}…`
      : first.title;

  const ownedPaths = dedupeStrings(draft.tasks.flatMap((t) => t.ownedPaths));
  const acceptanceCriteria = dedupeStrings(
    draft.tasks.flatMap((t) => t.acceptanceCriteria),
  );
  const verifyCommands = dedupeStrings(
    draft.tasks.flatMap((t) => t.verifyCommands ?? []),
  );

  const subtaskLines = draft.tasks.map(
    (t) => `- ${t.id} (${t.title}): ${t.description.trim()}`,
  );
  const descriptionParts: string[] = [];
  if (trimmedGoal.length > 0) {
    descriptionParts.push(
      `Consolidated single-worker execution for goal: ${trimmedGoal}`,
    );
  }
  if (draft.swarmRecommendation.rationale.trim().length > 0) {
    descriptionParts.push(
      `Scout rationale: ${draft.swarmRecommendation.rationale.trim()}`,
    );
  }
  descriptionParts.push("Scope breakdown:", ...subtaskLines);

  const complexity = highestLevel(draft.tasks.map((t) => t.complexity));
  const risk = highestLevel(draft.tasks.map((t) => t.risk));

  const consolidatedTask: ScoutTaskDraft = {
    id: consolidatedId,
    title,
    description: descriptionParts.join("\n"),
    dependsOn: [],
    ownedPaths,
    acceptanceCriteria:
      acceptanceCriteria.length > 0
        ? acceptanceCriteria
        : ["All requested changes are implemented and verified"],
    ...(verifyCommands.length > 0 ? { verifyCommands } : {}),
    skipPerMergeVerify: false,
    skipVerifier: false,
    ...(complexity ? { complexity } : {}),
    ...(risk ? { risk } : {}),
  };

  return {
    ...draft,
    tasks: [consolidatedTask],
  };
}

/**
 * Builds a concise handoff prompt for Pi's main agent when a `/troop` run routes
 * to single-agent execution directly in-session (zero worktree/merge overhead).
 */
export function buildSingleAgentHandoffMessage(
  goal: string,
  draft: ScoutDraft,
  opts?: SingleAgentHandoffOptions,
): string {
  const trimmedGoal = sanitizeSingleLine(goal);
  const rationale =
    sanitizeSingleLine(draft.swarmRecommendation.rationale) ||
    "Task is small or tightly coupled; direct single-agent execution is faster and safer.";

  const lines: string[] = [
    "[PI-TROOP SINGLE-AGENT HANDOFF]",
    `Goal: ${trimmedGoal}`,
    `Scout rationale: ${rationale}`,
  ];

  const ownedPaths = dedupeStrings(
    draft.tasks.flatMap((t) => t.ownedPaths).map(sanitizeSingleLine),
  );
  if (ownedPaths.length > 0) {
    lines.push("", `Likely files: ${ownedPaths.join(", ")}`);
  }

  if (draft.tasks.length > 0) {
    lines.push("", "Planned steps from scout:");
    for (const task of draft.tasks.slice(0, 8)) {
      const taskId = sanitizeSingleLine(task.id);
      const taskTitle = sanitizeSingleLine(task.title);
      lines.push(`- ${taskId}: ${taskTitle}`);
      const criteria = task.acceptanceCriteria
        .map(sanitizeSingleLine)
        .filter((c) => c.length > 0);
      if (criteria.length > 0) {
        lines.push(`  Criteria: ${criteria.join("; ")}`);
      }
    }
    if (draft.tasks.length > 8) {
      lines.push(`- ... (+${draft.tasks.length - 8} more)`);
    }
  }

  const contracts = sanitizeControlChars(draft.contractsMarkdown);
  if (contracts.length > 0) {
    lines.push(
      "",
      "Key contract & interface notes:",
      truncateExcerpt(contracts, MAX_CONTRACTS_EXCERPT_CHARS),
    );
  }

  const omitSuggestedCommands = opts?.omitSuggestedCommands === true;
  if (!omitSuggestedCommands) {
    const verifyCmds = dedupeStrings(
      [
        ...draft.suggestedPerMergeVerifyCommands,
        ...draft.suggestedFinalVerifyCommands,
        ...draft.tasks.flatMap((t) => t.verifyCommands ?? []),
      ].map(sanitizeSingleLine),
    );
    if (verifyCmds.length > 0) {
      lines.push(
        "",
        "Advisory verification commands (unverified scout suggestions — inspect before running):",
      );
      for (const cmd of verifyCmds) {
        lines.push(`- ${cmd}`);
      }
    }
  }

  lines.push(
    "",
    omitSuggestedCommands
      ? "INSTRUCTION: The swarm draft has been aborted so you can implement this goal directly in the current working tree with zero worktree/merge overhead. Project shell commands were declined for this run, so scout-suggested verification commands were omitted — do not run unverified repository shell commands without asking the user first. Implement the changes carefully and report what changed."
      : "INSTRUCTION: The swarm draft has been aborted so you can implement this goal directly in the current working tree with zero worktree/merge overhead. Implement the changes carefully and report what changed. Any verification commands listed above are advisory, unverified scout suggestions: inspect them before running and ask the user to confirm any non-standard, mutating, or untrusted shell commands.",
  );

  return lines.join("\n");
}
