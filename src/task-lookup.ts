import type { TroopRole } from "./types.ts";

export type TaskLookupResult<T> =
  | { ok: true; task: T }
  | { ok: false; error: string; candidates?: T[] };

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function buildAmbiguousError<T extends { id: string }>(
  ref: string,
  matches: readonly T[],
): string {
  return `Task reference "${ref}" is ambiguous; matches: ${matches.map((t) => t.id).join(", ")}. Specify a more specific task ID.`;
}

function buildNotFoundError<T extends { id: string }>(
  ref: string,
  tasks: readonly T[],
): string {
  if (tasks.length === 0) {
    return `Task "${ref}" not found (no tasks available).`;
  }
  return `Task "${ref}" not found. Available tasks: ${tasks.map((t) => t.id).join(", ")}`;
}

/**
 * Resolves a human-supplied task reference against a task list.
 * Precedence:
 *   1. Exact `id` match
 *   2. Case-insensitive `id` match
 *   3. Unique case-insensitive `id` prefix match
 *   4. Unique case-insensitive word match (then substring match) in `title`
 */
export function resolveTaskByRef<T extends { id: string; title: string }>(
  tasks: readonly T[],
  ref: string,
): TaskLookupResult<T> {
  const trimmed = ref.trim();
  if (trimmed.length === 0) {
    return {
      ok: false,
      error:
        tasks.length === 0
          ? "Task reference cannot be empty (no tasks available)."
          : `Task reference cannot be empty. Available tasks: ${tasks.map((t) => t.id).join(", ")}`,
    };
  }

  if (tasks.length === 0) {
    return { ok: false, error: buildNotFoundError(trimmed, tasks) };
  }

  // 1. Exact ID match
  const exact = tasks.find((t) => t.id === trimmed);
  if (exact) {
    return { ok: true, task: exact };
  }

  const lower = trimmed.toLowerCase();

  // 2. Case-insensitive ID match
  const ciExact = tasks.filter((t) => t.id.toLowerCase() === lower);
  if (ciExact.length === 1) {
    return { ok: true, task: ciExact[0]! };
  }
  if (ciExact.length > 1) {
    return {
      ok: false,
      error: buildAmbiguousError(trimmed, ciExact),
      candidates: ciExact,
    };
  }

  // 3. Unique ID prefix match (case-insensitive)
  const prefixMatches = tasks.filter((t) => t.id.toLowerCase().startsWith(lower));
  if (prefixMatches.length === 1) {
    return { ok: true, task: prefixMatches[0]! };
  }
  if (prefixMatches.length > 1) {
    return {
      ok: false,
      error: buildAmbiguousError(trimmed, prefixMatches),
      candidates: prefixMatches,
    };
  }

  // 4. Unique case-insensitive word match, then substring match in title
  const wordRegex = new RegExp(
    `(?<![a-z0-9])${escapeRegExp(lower)}(?![a-z0-9])`,
    "i",
  );
  const wordMatches = tasks.filter((t) => wordRegex.test(t.title));
  if (wordMatches.length === 1) {
    return { ok: true, task: wordMatches[0]! };
  }
  if (wordMatches.length > 1) {
    return {
      ok: false,
      error: buildAmbiguousError(trimmed, wordMatches),
      candidates: wordMatches,
    };
  }

  const substringMatches = tasks.filter((t) =>
    t.title.toLowerCase().includes(lower),
  );
  if (substringMatches.length === 1) {
    return { ok: true, task: substringMatches[0]! };
  }
  if (substringMatches.length > 1) {
    return {
      ok: false,
      error: buildAmbiguousError(trimmed, substringMatches),
      candidates: substringMatches,
    };
  }

  return { ok: false, error: buildNotFoundError(trimmed, tasks) };
}

export function formatShortRoleLabel(role: TroopRole): string {
  switch (role) {
    case "troop-scout":
      return "scout";
    case "troop-worker":
      return "worker";
    case "troop-verifier":
      return "review";
  }
}

export function formatWorkerSpawnLabel(taskId: string, attempt: number): string {
  return attempt > 1 ? `${taskId} #${attempt}` : taskId;
}

export function formatVerifierSpawnLabel(
  taskId: string,
  attempt: number,
  retry?: number,
): string {
  return `review ${taskId}${attempt > 1 ? ` #${attempt}` : ""}${retry && retry > 0 ? ` (retry ${retry})` : ""}`;
}

export function formatFinalReviewSpawnLabel(retry?: number): string {
  return `review final${retry && retry > 0 ? ` (retry ${retry})` : ""}`;
}
