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
  const wordRegex = new RegExp(
    `(?<![a-z0-9])${escapeRegExp(lower)}(?![a-z0-9])`,
    "i",
  );
  const matchers: Array<(t: T) => boolean> = [
    (t) => t.id.toLowerCase() === lower,
    (t) => t.id.toLowerCase().startsWith(lower),
    (t) => wordRegex.test(t.title),
    (t) => t.title.toLowerCase().includes(lower),
  ];

  for (const pred of matchers) {
    const matches = tasks.filter(pred);
    if (matches.length === 1) {
      return { ok: true, task: matches[0]! };
    }
    if (matches.length > 1) {
      return {
        ok: false,
        error: buildAmbiguousError(trimmed, matches),
        candidates: matches,
      };
    }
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
    case "troop-advisor":
      return "advisor";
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
