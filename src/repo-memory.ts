import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { buildCleanGitEnv, isPlainObject, writeFileAtomic } from "./io.ts";

export const REPO_MEMORY_SCHEMA_VERSION = 1 as const;
export const MAX_REPO_MEMORY_BYTES = 256 * 1024;
export const MAX_VERIFIED_COMMANDS = 8;
export const MAX_COMMAND_CHARS = 200;
export const MAX_HOT_WIRING_FILES = 15;
export const MAX_CONVENTIONS = 20;
export const MAX_RECENT_LESSONS = 10;
export const MAX_SUMMARY_CHARS = 240;
export const MAX_ENTRY_PATHS = 8;
export const MAX_PATH_CHARS = 512;
export const DEFAULT_SCOUT_MEMORY_MAX_CHARS = 3000;
export const SLOW_PER_MERGE_COMMAND_MS = 30_000;

export type RepoMemoryLessonKind =
  | "scope_violation"
  | "setup_required"
  | "remediation"
  | "contract_amendment";

export interface RepoMemoryConvention {
  summary: string;
  paths?: string[];
  updatedAt: string;
  count: number;
}

export interface RepoMemoryLesson {
  kind: RepoMemoryLessonKind;
  summary: string;
  paths?: string[];
  updatedAt: string;
}

export interface RepoMemoryVerifiedCommands {
  perMerge: string[];
  final: string[];
  worktreeSetup?: string;
  commandDurationsMs?: Record<string, number>;
  slowCommands?: string[];
}

export interface RepoMemory {
  schemaVersion: 1;
  updatedAt: string;
  runsRecorded: number;
  verifiedCommands: RepoMemoryVerifiedCommands;
  hotWiringFiles: string[];
  conventions: RepoMemoryConvention[];
  recentLessons: RepoMemoryLesson[];
}

export interface RepoMemoryRunInput {
  status: string;
  pauseReason?: string;
  config: {
    perMergeVerifyCommands: readonly string[];
    finalVerifyCommands: readonly string[];
    worktreeSetupCommand?: string;
  };
}

export interface RepoMemoryTaskAttemptInput {
  outcome: string;
  summary: string;
  endedAt?: string;
}

export interface RepoMemoryTaskInput {
  id: string;
  title: string;
  status: string;
  ownedPaths: readonly string[];
  dependsOn: readonly string[];
  attempts: readonly RepoMemoryTaskAttemptInput[];
}

export interface RepoMemoryBlackboardInput {
  status: string;
  kind: string;
  summary: string;
  paths?: readonly string[];
  createdAt?: string;
}

export interface RepoMemoryEventInput {
  type: string;
  timestamp?: string;
  pauseReason?: string;
  reason?: string;
  summary?: string;
  action?: string;
  taskId?: string;
  details?: string;
  phase?: string;
  command?: string;
  exitCode?: number;
  durationMs?: number;
}

export interface UpdateRepoMemoryInput {
  run: RepoMemoryRunInput;
  tasks: readonly RepoMemoryTaskInput[];
  blackboard: readonly RepoMemoryBlackboardInput[];
  events?: readonly RepoMemoryEventInput[];
  nowIso?: string;
}

const VALID_LESSON_KINDS: ReadonlySet<string> = new Set<RepoMemoryLessonKind>([
  "scope_violation",
  "setup_required",
  "remediation",
  "contract_amendment",
]);

const PROMOTABLE_BLACKBOARD_KINDS: ReadonlySet<string> = new Set([
  "decision",
  "warning",
  "interface_note",
]);

// eslint-disable-next-line no-control-regex
const ANSI_OSC_RE = /(?:\x1b\]|\x9d)[^\x07\x1b\x9c]*(?:\x07|\x1b\\|\x9c)?/g;
// eslint-disable-next-line no-control-regex
const ANSI_ST_STR_RE = /(?:\x1b[PX^_]|\x90|\x98|\x9e|\x9f)[^\x1b\x9c]*(?:\x1b\\|\x9c)?/g;
// eslint-disable-next-line no-control-regex
const ANSI_CSI_RE = /(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]/g;
// eslint-disable-next-line no-control-regex
const ANSI_ESC_OTHER_RE = /\x1b(?:[ -/]+[@-~]|[@-Z\\-_])/g;
// eslint-disable-next-line no-control-regex
const LINE_BREAK_OR_TAB_RE = /[\r\n\t\u0085\u2028\u2029]+/g;
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f-\x9f]/g;
// eslint-disable-next-line no-control-regex
const HAS_CONTROL_CHAR_RE = /[\x00-\x1f\x7f-\x9f\u2028\u2029]/;

const WINDOWS_DRIVE_RE = /^[a-zA-Z]:/;
const GLOB_META_RE = /[*?[\]{}!]/;
const REMEDIATION_ID_RE = /remediat/i;
const REMEDIATION_TITLE_RE = /\bremediat/i;

const REPO_MEMORY_REL_PATH = ".pi/troop/memory.json";

/**
 * Returns the canonical storage path for cross-run repository memory:
 * `<repoRoot>/.pi/troop/memory.json`.
 * Note that `.pi/**` is in `DEFAULT_PROTECTED_PATHS`, so worker subagents
 * cannot modify this file.
 */
export function getRepoMemoryPath(repoRoot: string): string {
  return path.join(repoRoot, ".pi", "troop", "memory.json");
}

function isWithinRoot(candidate: string, root: string): boolean {
  const rel = path.relative(root, candidate);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function resolveCanonicalRepoRoot(repoRoot: string): string | null {
  try {
    return fs.realpathSync(path.resolve(repoRoot));
  } catch {
    return null;
  }
}

function checkRepoMemoryPathSafety(
  repoRoot: string,
  mode: "read" | "write",
): { ok: true; canonicalRoot: string; filePath: string; fileStat?: fs.Stats } | { ok: false } {
  const canonicalRoot = resolveCanonicalRepoRoot(repoRoot);
  if (!canonicalRoot) return { ok: false };

  const piDir = path.join(canonicalRoot, ".pi");
  const troopDir = path.join(piDir, "troop");
  const filePath = path.join(troopDir, "memory.json");

  for (const dirPath of [piDir, troopDir]) {
    try {
      const st = fs.lstatSync(dirPath);
      if (st.isSymbolicLink() || !st.isDirectory()) {
        return { ok: false };
      }
      const realDir = fs.realpathSync(dirPath);
      if (!isWithinRoot(realDir, canonicalRoot)) {
        return { ok: false };
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
        if (mode === "read") return { ok: false };
        return { ok: true, canonicalRoot, filePath };
      }
      return { ok: false };
    }
  }

  try {
    const st = fs.lstatSync(filePath);
    if (st.isSymbolicLink() || !st.isFile()) {
      return { ok: false };
    }
    const realFile = fs.realpathSync(filePath);
    if (!isWithinRoot(realFile, canonicalRoot)) {
      return { ok: false };
    }
    return { ok: true, canonicalRoot, filePath, fileStat: st };
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      if (mode === "read") return { ok: false };
      return { ok: true, canonicalRoot, filePath };
    }
    return { ok: false };
  }
}

function isRepoMemoryGitTracked(repoRoot: string): boolean {
  try {
    execFileSync(
      "git",
      ["ls-files", "--error-unmatch", "--", REPO_MEMORY_REL_PATH],
      {
        cwd: repoRoot,
        env: buildCleanGitEnv(),
        stdio: ["ignore", "pipe", "ignore"],
      },
    );
    return true;
  } catch {
    return false;
  }
}

function sanitizeText(raw: string): string {
  return raw
    .replace(ANSI_OSC_RE, "")
    .replace(ANSI_ST_STR_RE, "")
    .replace(ANSI_CSI_RE, "")
    .replace(ANSI_ESC_OTHER_RE, "")
    .replace(LINE_BREAK_OR_TAB_RE, " ")
    .replace(CONTROL_CHARS_RE, "")
    .replace(/\s+/g, " ")
    .trim();
}

function sanitizeSummary(raw: unknown, maxChars = MAX_SUMMARY_CHARS): string | null {
  if (typeof raw !== "string") return null;
  const cleaned = sanitizeText(raw);
  if (cleaned.length === 0) return null;
  if (cleaned.length <= maxChars) return cleaned;
  if (maxChars <= 3) return cleaned.slice(0, maxChars);
  return `${cleaned.slice(0, maxChars - 3).trimEnd()}...`;
}

function sanitizeCommand(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const cleaned = sanitizeText(raw);
  if (cleaned.length === 0) return null;
  if (cleaned.length <= MAX_COMMAND_CHARS) return cleaned;
  return cleaned.slice(0, MAX_COMMAND_CHARS).trimEnd();
}

function sanitizeTimestamp(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const cleaned = sanitizeText(raw);
  if (cleaned.length === 0 || cleaned.length > 64) return null;
  return cleaned;
}

function normalizeDedupKey(text: string): string {
  return text.toLowerCase().replace(/\s+/g, " ").trim();
}

function validateRepoRelativePath(
  raw: unknown,
  opts: { allowWildcards: boolean },
): string | null {
  if (typeof raw !== "string") return null;
  if (HAS_CONTROL_CHAR_RE.test(raw)) return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_PATH_CHARS) return null;
  if (trimmed.startsWith("/") || trimmed.startsWith("~")) return null;
  if (WINDOWS_DRIVE_RE.test(trimmed)) return null;
  if (trimmed.includes("\\")) return null;
  if (trimmed.endsWith("/")) return null;
  if (!opts.allowWildcards && GLOB_META_RE.test(trimmed)) return null;

  const segments = trimmed.split("/");
  for (const seg of segments) {
    if (seg.length === 0 || seg === "." || seg === "..") {
      return null;
    }
  }
  return trimmed;
}

function sanitizeCommandList(raw: readonly unknown[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const cmd = sanitizeCommand(item);
    if (!cmd || seen.has(cmd)) continue;
    seen.add(cmd);
    out.push(cmd);
    if (out.length >= MAX_VERIFIED_COMMANDS) break;
  }
  return out;
}

function sanitizePathList(
  raw: readonly unknown[],
  opts: { allowWildcards: boolean; max: number },
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const valid = validateRepoRelativePath(item, {
      allowWildcards: opts.allowWildcards,
    });
    if (!valid || seen.has(valid)) continue;
    seen.add(valid);
    out.push(valid);
    if (out.length >= opts.max) break;
  }
  return out;
}

function mergePathLists(
  primary: readonly string[] | undefined,
  secondary: readonly string[] | undefined,
  opts: { allowWildcards: boolean; max: number },
): string[] | undefined {
  const combined = sanitizePathList(
    [...(primary ?? []), ...(secondary ?? [])],
    opts,
  );
  return combined.length > 0 ? combined : undefined;
}

function sortAndBoundConventions(
  conventions: readonly RepoMemoryConvention[],
): RepoMemoryConvention[] {
  const byKey = new Map<string, RepoMemoryConvention>();
  for (const entry of conventions) {
    const summary = sanitizeSummary(entry.summary, MAX_SUMMARY_CHARS);
    const updatedAt = sanitizeTimestamp(entry.updatedAt);
    if (!summary || !updatedAt) continue;
    const count =
      typeof entry.count === "number" && Number.isFinite(entry.count) && entry.count >= 1
        ? Math.floor(entry.count)
        : 1;
    const paths = entry.paths
      ? mergePathLists(entry.paths, undefined, {
          allowWildcards: true,
          max: MAX_ENTRY_PATHS,
        })
      : undefined;

    const key = normalizeDedupKey(summary);
    const existing = byKey.get(key);
    if (existing) {
      const newerSummary = updatedAt >= existing.updatedAt ? summary : existing.summary;
      const newerUpdatedAt =
        updatedAt >= existing.updatedAt ? updatedAt : existing.updatedAt;
      const mergedPaths = mergePathLists(paths, existing.paths, {
        allowWildcards: true,
        max: MAX_ENTRY_PATHS,
      });
      byKey.set(key, {
        summary: newerSummary,
        ...(mergedPaths ? { paths: mergedPaths } : {}),
        updatedAt: newerUpdatedAt,
        count: existing.count + count,
      });
    } else {
      byKey.set(key, {
        summary,
        ...(paths ? { paths } : {}),
        updatedAt,
        count,
      });
    }
  }

  return [...byKey.values()]
    .sort((a, b) => {
      if (b.count !== a.count) return b.count - a.count;
      if (b.updatedAt !== a.updatedAt) {
        return b.updatedAt.localeCompare(a.updatedAt);
      }
      return a.summary.localeCompare(b.summary);
    })
    .slice(0, MAX_CONVENTIONS);
}

interface IndexedLesson {
  lesson: RepoMemoryLesson;
  order: number;
}

function sortAndBoundLessons(lessons: readonly RepoMemoryLesson[]): RepoMemoryLesson[] {
  const byKey = new Map<string, IndexedLesson>();
  let order = 0;

  for (const entry of lessons) {
    if (!VALID_LESSON_KINDS.has(entry.kind)) continue;
    const summary = sanitizeSummary(entry.summary, MAX_SUMMARY_CHARS);
    const updatedAt = sanitizeTimestamp(entry.updatedAt);
    if (!summary || !updatedAt) continue;
    const paths = entry.paths
      ? mergePathLists(entry.paths, undefined, {
          allowWildcards: true,
          max: MAX_ENTRY_PATHS,
        })
      : undefined;

    const key = `${entry.kind}::${normalizeDedupKey(summary)}`;
    const existing = byKey.get(key);
    if (existing) {
      const incomingIsNewer = updatedAt >= existing.lesson.updatedAt;
      const mergedPaths = mergePathLists(
        incomingIsNewer ? paths : existing.lesson.paths,
        incomingIsNewer ? existing.lesson.paths : paths,
        { allowWildcards: true, max: MAX_ENTRY_PATHS },
      );
      byKey.set(key, {
        lesson: {
          kind: entry.kind,
          summary: incomingIsNewer ? summary : existing.lesson.summary,
          ...(mergedPaths ? { paths: mergedPaths } : {}),
          updatedAt: incomingIsNewer ? updatedAt : existing.lesson.updatedAt,
        },
        order: incomingIsNewer ? order : existing.order,
      });
    } else {
      byKey.set(key, {
        lesson: {
          kind: entry.kind,
          summary,
          ...(paths ? { paths } : {}),
          updatedAt,
        },
        order,
      });
    }
    order += 1;
  }

  return [...byKey.values()]
    .sort((a, b) => {
      if (b.lesson.updatedAt !== a.lesson.updatedAt) {
        return b.lesson.updatedAt.localeCompare(a.lesson.updatedAt);
      }
      return b.order - a.order;
    })
    .slice(0, MAX_RECENT_LESSONS)
    .map((x) => x.lesson);
}

function sanitizeRepoMemoryObject(raw: unknown): RepoMemory | null {
  if (!isPlainObject(raw)) return null;
  if (raw.schemaVersion !== REPO_MEMORY_SCHEMA_VERSION) return null;

  const updatedAt = sanitizeTimestamp(raw.updatedAt);
  if (!updatedAt) return null;

  if (
    typeof raw.runsRecorded !== "number" ||
    !Number.isFinite(raw.runsRecorded) ||
    raw.runsRecorded < 0
  ) {
    return null;
  }
  const runsRecorded = Math.floor(raw.runsRecorded);

  if (raw.verifiedCommands !== undefined && !isPlainObject(raw.verifiedCommands)) {
    return null;
  }
  const rawCmds = isPlainObject(raw.verifiedCommands) ? raw.verifiedCommands : {};
  const perMerge = Array.isArray(rawCmds.perMerge)
    ? sanitizeCommandList(rawCmds.perMerge)
    : [];
  const finalCmds = Array.isArray(rawCmds.final)
    ? sanitizeCommandList(rawCmds.final)
    : [];
  const worktreeSetup = sanitizeCommand(rawCmds.worktreeSetup);
  const commandDurationsMs: Record<string, number> = {};
  if (isPlainObject(rawCmds.commandDurationsMs)) {
    let entries = 0;
    for (const [rawCmd, rawDur] of Object.entries(rawCmds.commandDurationsMs)) {
      if (entries >= MAX_VERIFIED_COMMANDS * 2) break;
      const cleanCmd = sanitizeCommand(rawCmd);
      if (
        cleanCmd &&
        typeof rawDur === "number" &&
        Number.isFinite(rawDur) &&
        rawDur >= 0
      ) {
        commandDurationsMs[cleanCmd] = Math.round(rawDur);
        entries += 1;
      }
    }
  }
  const slowCommands = Array.isArray(rawCmds.slowCommands)
    ? sanitizeCommandList(rawCmds.slowCommands)
    : [];
  const verifiedCommands: RepoMemoryVerifiedCommands = {
    perMerge,
    final: finalCmds,
    ...(worktreeSetup ? { worktreeSetup } : {}),
    ...(Object.keys(commandDurationsMs).length > 0
      ? { commandDurationsMs }
      : {}),
    ...(slowCommands.length > 0 ? { slowCommands } : {}),
  };

  if (raw.hotWiringFiles !== undefined && !Array.isArray(raw.hotWiringFiles)) {
    return null;
  }
  const hotWiringFiles = Array.isArray(raw.hotWiringFiles)
    ? sanitizePathList(raw.hotWiringFiles, {
        allowWildcards: false,
        max: MAX_HOT_WIRING_FILES,
      })
    : [];

  if (raw.conventions !== undefined && !Array.isArray(raw.conventions)) {
    return null;
  }
  const rawConventions: RepoMemoryConvention[] = [];
  if (Array.isArray(raw.conventions)) {
    for (const item of raw.conventions) {
      if (!isPlainObject(item)) continue;
      const summary = sanitizeSummary(item.summary, MAX_SUMMARY_CHARS);
      const itemUpdatedAt = sanitizeTimestamp(item.updatedAt);
      if (!summary || !itemUpdatedAt) continue;
      if (
        typeof item.count !== "number" ||
        !Number.isFinite(item.count) ||
        item.count < 1
      ) {
        continue;
      }
      const paths = Array.isArray(item.paths)
        ? sanitizePathList(item.paths, {
            allowWildcards: true,
            max: MAX_ENTRY_PATHS,
          })
        : [];
      rawConventions.push({
        summary,
        ...(paths.length > 0 ? { paths } : {}),
        updatedAt: itemUpdatedAt,
        count: Math.floor(item.count),
      });
    }
  }
  const conventions = sortAndBoundConventions(rawConventions);

  if (raw.recentLessons !== undefined && !Array.isArray(raw.recentLessons)) {
    return null;
  }
  const rawLessons: RepoMemoryLesson[] = [];
  if (Array.isArray(raw.recentLessons)) {
    for (const item of raw.recentLessons) {
      if (!isPlainObject(item)) continue;
      if (typeof item.kind !== "string" || !VALID_LESSON_KINDS.has(item.kind)) {
        continue;
      }
      const summary = sanitizeSummary(item.summary, MAX_SUMMARY_CHARS);
      const itemUpdatedAt = sanitizeTimestamp(item.updatedAt);
      if (!summary || !itemUpdatedAt) continue;
      const paths = Array.isArray(item.paths)
        ? sanitizePathList(item.paths, {
            allowWildcards: true,
            max: MAX_ENTRY_PATHS,
          })
        : [];
      rawLessons.push({
        kind: item.kind as RepoMemoryLessonKind,
        summary,
        ...(paths.length > 0 ? { paths } : {}),
        updatedAt: itemUpdatedAt,
      });
    }
  }
  // Preserve stored order as newest-first before re-sorting/deduping.
  const recentLessons = sortAndBoundLessons([...rawLessons].reverse());

  return {
    schemaVersion: REPO_MEMORY_SCHEMA_VERSION,
    updatedAt,
    runsRecorded,
    verifiedCommands,
    hotWiringFiles,
    conventions,
    recentLessons,
  };
}

/**
 * Safely reads, validates, and sanitizes `<repoRoot>/.pi/troop/memory.json`.
 * Returns `null` if the file is missing, unreadable, oversized, symlinked,
 * Git-tracked, corrupt, or has an unsupported `schemaVersion`.
 * Never throws on corrupt or untrusted files.
 */
export function readRepoMemory(repoRoot: string): RepoMemory | null {
  const safety = checkRepoMemoryPathSafety(repoRoot, "read");
  if (!safety.ok || !safety.fileStat) {
    return null;
  }
  if (safety.fileStat.size > MAX_REPO_MEMORY_BYTES) {
    return null;
  }
  if (isRepoMemoryGitTracked(safety.canonicalRoot)) {
    return null;
  }

  let rawText: string;
  try {
    rawText = fs.readFileSync(safety.filePath, "utf8");
  } catch {
    return null;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return null;
  }

  return sanitizeRepoMemoryObject(parsed);
}

function stripSurroundingPunctuation(token: string): string {
  return token
    .replace(/^["'`([{<]+/, "")
    .replace(/["'`)\]}>.,;:]+$/, "");
}

function isLikelyRootFileName(candidate: string): boolean {
  if (candidate.includes("/")) return false;
  if (!/^[A-Za-z0-9._-]+\.[A-Za-z][A-Za-z0-9]{0,7}$/.test(candidate)) {
    return false;
  }
  const lower = candidate.toLowerCase();
  if (lower === "e.g" || lower === "i.e") return false;
  return true;
}

function extractExactPathsFromSummary(summary: string): string[] {
  const candidates: string[] = [];
  const seen = new Set<string>();

  const pushCandidate = (rawToken: string, allowRootFile: boolean): void => {
    const stripped = stripSurroundingPunctuation(rawToken);
    if (!stripped || stripped.includes("://")) return;
    if (!stripped.includes("/") && !(allowRootFile && isLikelyRootFileName(stripped))) {
      return;
    }
    const valid = validateRepoRelativePath(stripped, { allowWildcards: false });
    if (!valid || seen.has(valid)) return;
    // Skip purely numeric date-like strings such as 2026/12/13.
    if (/^\d+(?:\/\d+)+$/.test(valid)) return;
    seen.add(valid);
    candidates.push(valid);
  };

  const lines = summary.split(/\r?\n/);
  let inConflictPathsBlock = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (/^conflicting paths:?$/i.test(trimmed)) {
      inConflictPathsBlock = true;
      continue;
    }
    if (inConflictPathsBlock) {
      const bulletMatch = /^-\s+(.+)$/.exec(trimmed);
      if (bulletMatch) {
        pushCandidate(bulletMatch[1].trim(), true);
        continue;
      }
      if (trimmed.length === 0) {
        inConflictPathsBlock = false;
      }
    }

    // Scope violation format: `<path> (<reason>): <detail>`
    const scopeLineMatch = /^([^\s()]+)\s+\([^)]+\):/.exec(trimmed);
    if (scopeLineMatch) {
      pushCandidate(scopeLineMatch[1], true);
    }

    // Quoted or backticked paths: `Conflict file "src/index.ts":`, `` `package.json` ``
    const quotedRe = /["'`]([^"'`\s]+)["'`]/g;
    let qm: RegExpExecArray | null;
    while ((qm = quotedRe.exec(trimmed)) !== null) {
      pushCandidate(qm[1], true);
    }

    // General slash-delimited repo-relative paths in free text.
    const slashTokenRe = /(?:^|[\s([{"'`])([A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)+)/g;
    let sm: RegExpExecArray | null;
    while ((sm = slashTokenRe.exec(trimmed)) !== null) {
      pushCandidate(sm[1], false);
    }
  }

  return candidates;
}

function isRemediationTask(
  task: RepoMemoryTaskInput,
  addedTaskIds: ReadonlySet<string>,
): boolean {
  return (
    addedTaskIds.has(task.id) ||
    REMEDIATION_ID_RE.test(task.id) ||
    REMEDIATION_TITLE_RE.test(task.title)
  );
}

function buildRebaseConflictLessonSummary(
  task: RepoMemoryTaskInput,
  rawSummary: string,
  extractedPaths: readonly string[],
): string {
  const isVerboseDump =
    rawSummary.includes('Conflict file "') ||
    rawSummary.includes("Incoming worker diff:") ||
    rawSummary.includes("Conflicting paths:");

  if (isVerboseDump && extractedPaths.length > 0) {
    const shown = extractedPaths.slice(0, 4).join(", ");
    const extra =
      extractedPaths.length > 4 ? ` (+${extractedPaths.length - 4} more)` : "";
    return (
      sanitizeSummary(`Rebase conflict on ${shown}${extra}`, MAX_SUMMARY_CHARS) ??
      `Rebase conflict in ${sanitizeText(task.id) || "task"}`
    );
  }

  return (
    sanitizeSummary(rawSummary, MAX_SUMMARY_CHARS) ??
    `Rebase conflict in ${sanitizeText(task.title) || sanitizeText(task.id) || "task"}`
  );
}

/**
 * Updates `<repoRoot>/.pi/troop/memory.json` from a completed or ended swarm run.
 * Writes atomically via `writeFileAtomic` and returns the sanitized `RepoMemory`.
 */
export function updateRepoMemoryFromRun(
  repoRoot: string,
  input: UpdateRepoMemoryInput,
): RepoMemory {
  const existing = readRepoMemory(repoRoot);
  const now = sanitizeTimestamp(input.nowIso) ?? new Date().toISOString();
  const runsRecorded = (existing?.runsRecorded ?? 0) + 1;

  // 1. Verified commands & duration-based auto-demotion (> 30s per-merge -> final-only).
  const observedDurations: Record<string, number> = {
    ...(existing?.verifiedCommands.commandDurationsMs ?? {}),
  };
  const slowSet = new Set<string>(existing?.verifiedCommands.slowCommands ?? []);

  if (input.events) {
    for (const ev of input.events) {
      if (
        ev.type === "verify_command_finished" &&
        typeof ev.command === "string" &&
        ev.exitCode === 0 &&
        typeof ev.durationMs === "number" &&
        Number.isFinite(ev.durationMs) &&
        ev.durationMs >= 0
      ) {
        const cleanCmd = sanitizeCommand(ev.command);
        if (cleanCmd) {
          const rounded = Math.round(ev.durationMs);
          observedDurations[cleanCmd] = rounded;
          if (rounded > SLOW_PER_MERGE_COMMAND_MS) {
            slowSet.add(cleanCmd);
          } else {
            slowSet.delete(cleanCmd);
          }
        }
      }
    }
  }

  let verifiedCommands: RepoMemoryVerifiedCommands;
  const hasIntegratedTask = input.tasks.some((t) => t.status === "integrated");
  if (input.run.status === "completed" && hasIntegratedTask) {
    const rawPerMerge = sanitizeCommandList([
      ...input.run.config.perMergeVerifyCommands,
      ...(existing?.verifiedCommands.perMerge ?? []),
    ]);
    const demotedToFinal: string[] = [];
    const perMerge: string[] = [];
    for (const cmd of rawPerMerge) {
      if (slowSet.has(cmd)) {
        demotedToFinal.push(cmd);
      } else {
        perMerge.push(cmd);
      }
    }
    const finalCmds = sanitizeCommandList([
      ...input.run.config.finalVerifyCommands,
      ...demotedToFinal,
      ...(existing?.verifiedCommands.final ?? []),
    ]);
    const worktreeSetup =
      sanitizeCommand(input.run.config.worktreeSetupCommand) ??
      existing?.verifiedCommands.worktreeSetup;
    const boundedDurations: Record<string, number> = {};
    for (const [cmd, dur] of Object.entries(observedDurations).slice(
      0,
      MAX_VERIFIED_COMMANDS * 2,
    )) {
      boundedDurations[cmd] = dur;
    }
    const slowCommands = sanitizeCommandList([...slowSet]);
    verifiedCommands = {
      perMerge,
      final: finalCmds,
      ...(worktreeSetup ? { worktreeSetup } : {}),
      ...(Object.keys(boundedDurations).length > 0
        ? { commandDurationsMs: boundedDurations }
        : {}),
      ...(slowCommands.length > 0 ? { slowCommands } : {}),
    };
  } else {
    verifiedCommands = existing
      ? {
          perMerge: [...existing.verifiedCommands.perMerge],
          final: [...existing.verifiedCommands.final],
          ...(existing.verifiedCommands.worktreeSetup
            ? { worktreeSetup: existing.verifiedCommands.worktreeSetup }
            : {}),
          ...(existing.verifiedCommands.commandDurationsMs
            ? { commandDurationsMs: { ...existing.verifiedCommands.commandDurationsMs } }
            : {}),
          ...(existing.verifiedCommands.slowCommands
            ? { slowCommands: [...existing.verifiedCommands.slowCommands] }
            : {}),
        }
      : { perMerge: [], final: [] };
  }

  // Track tasks added post-freeze / remediation events if events were supplied.
  const addedTaskIds = new Set<string>();
  const newLessons: RepoMemoryLesson[] = [];
  let sawSetupRequiredEvent = false;

  if (input.events) {
    for (const ev of input.events) {
      if (ev.type === "task_added" && typeof ev.taskId === "string" && ev.taskId) {
        addedTaskIds.add(ev.taskId);
      } else if (
        ev.type === "run_status_changed" &&
        ev.pauseReason === "setup_required"
      ) {
        sawSetupRequiredEvent = true;
        const summary =
          sanitizeSummary(ev.reason, MAX_SUMMARY_CHARS) ??
          "Worktree setup command required before verification";
        newLessons.push({
          kind: "setup_required",
          summary,
          updatedAt: now,
        });
      } else if (ev.type === "contract_amended" && ev.summary) {
        const summary = sanitizeSummary(ev.summary, MAX_SUMMARY_CHARS);
        if (summary) {
          newLessons.push({
            kind: "contract_amendment",
            summary,
            updatedAt: now,
          });
        }
      }
    }
  }

  if (input.run.pauseReason === "setup_required" && !sawSetupRequiredEvent) {
    newLessons.push({
      kind: "setup_required",
      summary: "Worktree setup command required before verification",
      updatedAt: now,
    });
  }

  // 2. Identify hot wiring files and collect attempt-derived lessons.
  const newlyHotFiles: string[] = [];
  const frictionPathCounts = new Map<string, number>();

  // Seed friction counts from prior scope_violation / remediation lessons so
  // files that repeatedly cause friction across runs also graduate to hotWiringFiles.
  if (existing) {
    for (const lesson of existing.recentLessons) {
      if (
        (lesson.kind === "scope_violation" || lesson.kind === "remediation") &&
        lesson.paths
      ) {
        for (const p of lesson.paths) {
          const exact = validateRepoRelativePath(p, { allowWildcards: false });
          if (exact) {
            frictionPathCounts.set(exact, (frictionPathCounts.get(exact) ?? 0) + 1);
          }
        }
      }
    }
  }

  for (const task of input.tasks) {
    const isDownstream = task.dependsOn.length >= 2;
    const isRemediation = isRemediationTask(task, addedTaskIds);
    if (isDownstream || isRemediation) {
      for (const owned of task.ownedPaths) {
        const exact = validateRepoRelativePath(owned, { allowWildcards: false });
        if (exact) newlyHotFiles.push(exact);
      }
    }

    for (const attempt of task.attempts) {
      if (attempt.outcome === "scope_violation") {
        const extractedPaths = extractExactPathsFromSummary(attempt.summary);
        for (const p of extractedPaths) {
          frictionPathCounts.set(p, (frictionPathCounts.get(p) ?? 0) + 1);
        }
        const summary =
          sanitizeSummary(attempt.summary, MAX_SUMMARY_CHARS) ??
          `Scope violation in ${sanitizeText(task.title) || sanitizeText(task.id) || "task"}`;
        const boundedPaths = sanitizePathList(extractedPaths, {
          allowWildcards: false,
          max: MAX_ENTRY_PATHS,
        });
        newLessons.push({
          kind: "scope_violation",
          summary,
          ...(boundedPaths.length > 0 ? { paths: boundedPaths } : {}),
          updatedAt: now,
        });
      } else if (attempt.outcome === "rebase_conflict") {
        const extractedPaths = extractExactPathsFromSummary(attempt.summary);
        const fallbackPaths =
          extractedPaths.length > 0
            ? extractedPaths
            : sanitizePathList(task.ownedPaths, {
                allowWildcards: false,
                max: MAX_ENTRY_PATHS,
              });
        for (const p of fallbackPaths) {
          frictionPathCounts.set(p, (frictionPathCounts.get(p) ?? 0) + 1);
        }
        const summary = buildRebaseConflictLessonSummary(
          task,
          attempt.summary,
          fallbackPaths,
        );
        const boundedPaths = fallbackPaths.slice(0, MAX_ENTRY_PATHS);
        newLessons.push({
          kind: "remediation",
          summary,
          ...(boundedPaths.length > 0 ? { paths: boundedPaths } : {}),
          updatedAt: now,
        });
      } else if (attempt.outcome === "contract_blocked") {
        const extractedPaths = extractExactPathsFromSummary(attempt.summary);
        const summary =
          sanitizeSummary(attempt.summary, MAX_SUMMARY_CHARS) ??
          `Contract blocked in ${sanitizeText(task.title) || sanitizeText(task.id) || "task"}`;
        const boundedPaths = sanitizePathList(extractedPaths, {
          allowWildcards: false,
          max: MAX_ENTRY_PATHS,
        });
        newLessons.push({
          kind: "contract_amendment",
          summary,
          ...(boundedPaths.length > 0 ? { paths: boundedPaths } : {}),
          updatedAt: now,
        });
      }
    }
  }

  for (const [filePath, count] of frictionPathCounts.entries()) {
    if (count >= 2) {
      newlyHotFiles.push(filePath);
    }
  }

  const hotWiringFiles = sanitizePathList(
    [...newlyHotFiles, ...(existing?.hotWiringFiles ?? [])],
    { allowWildcards: false, max: MAX_HOT_WIRING_FILES },
  );

  // 3. Promote committed blackboard decisions/warnings/interface_notes into conventions.
  const promotedConventions: RepoMemoryConvention[] = [];
  for (const entry of input.blackboard) {
    if (entry.status !== "committed") continue;
    if (!PROMOTABLE_BLACKBOARD_KINDS.has(entry.kind)) continue;
    const summary = sanitizeSummary(entry.summary, MAX_SUMMARY_CHARS);
    if (!summary) continue;
    const paths = entry.paths
      ? sanitizePathList(entry.paths, {
          allowWildcards: true,
          max: MAX_ENTRY_PATHS,
        })
      : [];
    promotedConventions.push({
      summary,
      ...(paths.length > 0 ? { paths } : {}),
      updatedAt: now,
      count: 1,
    });
  }

  const conventions = sortAndBoundConventions([
    ...(existing?.conventions ?? []),
    ...promotedConventions,
  ]);

  // 4. Merge recent lessons (oldest existing first so newest additions win ties).
  const recentLessons = sortAndBoundLessons([
    ...(existing?.recentLessons ? [...existing.recentLessons].reverse() : []),
    ...newLessons,
  ]);

  const memory: RepoMemory = {
    schemaVersion: REPO_MEMORY_SCHEMA_VERSION,
    updatedAt: now,
    runsRecorded,
    verifiedCommands,
    hotWiringFiles,
    conventions,
    recentLessons,
  };

  const writeSafety = checkRepoMemoryPathSafety(repoRoot, "write");
  if (writeSafety.ok && !isRepoMemoryGitTracked(writeSafety.canonicalRoot)) {
    writeFileAtomic(
      writeSafety.filePath,
      `${JSON.stringify(memory, null, 2)}\n`,
    );
  }

  return memory;
}

function formatCodeSpan(text: string): string {
  if (!text.includes("`")) return `\`${text}\``;
  return JSON.stringify(text);
}

function hasUsefulData(memory: RepoMemory): boolean {
  return (
    memory.verifiedCommands.perMerge.length > 0 ||
    memory.verifiedCommands.final.length > 0 ||
    Boolean(memory.verifiedCommands.worktreeSetup) ||
    memory.hotWiringFiles.length > 0 ||
    memory.conventions.length > 0 ||
    memory.recentLessons.length > 0
  );
}

function truncateFormattedMemory(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const suffix = "\n... (truncated)";
  if (maxChars <= suffix.length) {
    if (maxChars <= 3) return text.slice(0, maxChars);
    return `${text.slice(0, maxChars - 3).trimEnd()}...`;
  }

  const budget = maxChars - suffix.length;
  const lines = text.split("\n");
  const kept: string[] = [];
  let used = 0;

  for (const line of lines) {
    const addition = kept.length === 0 ? line.length : line.length + 1;
    if (used + addition > budget) break;
    kept.push(line);
    used += addition;
  }

  if (kept.length > 0) {
    const candidate = `${kept.join("\n").trimEnd()}${suffix}`;
    if (candidate.length <= maxChars) {
      return candidate;
    }
  }

  return `${text.slice(0, budget).trimEnd()}${suffix}`;
}

/**
 * Formats repository memory as a compact, scannable markdown section for the
 * `troop-scout` prompt, capped strictly at `maxChars`. Returns `undefined` if
 * `memory` is null or contains no useful data.
 */
export function formatRepoMemoryForScoutPrompt(
  memory: RepoMemory | null,
  maxChars = DEFAULT_SCOUT_MEMORY_MAX_CHARS,
): string | undefined {
  if (!memory) return undefined;
  if (!Number.isFinite(maxChars) || maxChars <= 0) return undefined;

  const limit = Math.floor(maxChars);
  const sanitized = sanitizeRepoMemoryObject(memory);
  if (!sanitized || !hasUsefulData(sanitized)) return undefined;

  const sections: string[] = [];
  sections.push(
    `## Repository Memory (Prior Runs)\nObserved across ${sanitized.runsRecorded} prior run(s) (updated ${sanitized.updatedAt}).`,
  );

  const hasCommands =
    sanitized.verifiedCommands.perMerge.length > 0 ||
    sanitized.verifiedCommands.final.length > 0 ||
    Boolean(sanitized.verifiedCommands.worktreeSetup);

  if (hasCommands) {
    const cmdLines: string[] = [
      "### Previously Verified Commands (Advisory Hints Only)",
      "Note: Commands below are advisory hints from prior completed runs only; they are NOT auto-trusted and remain subject to the repository command trust policy. Do NOT blindly emit or copy these commands into suggested verify/setup fields without independently verifying them against the repository's current manifests (e.g., package.json, Cargo.toml, pyproject.toml, Makefile).",
    ];
    if (sanitized.verifiedCommands.perMerge.length > 0) {
      cmdLines.push(
        `- Per-merge: ${sanitized.verifiedCommands.perMerge.map(formatCodeSpan).join(", ")}`,
      );
    }
    if (sanitized.verifiedCommands.final.length > 0) {
      cmdLines.push(
        `- Final: ${sanitized.verifiedCommands.final.map(formatCodeSpan).join(", ")}`,
      );
    }
    if (sanitized.verifiedCommands.worktreeSetup) {
      cmdLines.push(
        `- Worktree setup: ${formatCodeSpan(sanitized.verifiedCommands.worktreeSetup)}`,
      );
    }
    sections.push(cmdLines.join("\n"));
  }

  if (sanitized.hotWiringFiles.length > 0) {
    const hotLines = [
      "### Hot Wiring Files (Prefer Dedicated Downstream Ownership)",
      ...sanitized.hotWiringFiles.map((f) => `- ${formatCodeSpan(f)}`),
    ];
    sections.push(hotLines.join("\n"));
  }

  if (sanitized.conventions.length > 0) {
    const convLines = [
      "### Established Conventions",
      ...sanitized.conventions.map((c) => {
        const pathsSuffix =
          c.paths && c.paths.length > 0
            ? ` [${c.paths.map(formatCodeSpan).join(", ")}]`
            : "";
        return `- (${c.count}x) ${c.summary}${pathsSuffix}`;
      }),
    ];
    sections.push(convLines.join("\n"));
  }

  if (sanitized.recentLessons.length > 0) {
    const lessonLines = [
      "### Recent Lessons",
      ...sanitized.recentLessons.map((l) => {
        const pathsSuffix =
          l.paths && l.paths.length > 0
            ? ` [${l.paths.map(formatCodeSpan).join(", ")}]`
            : "";
        return `- [${l.kind}] ${l.summary}${pathsSuffix}`;
      }),
    ];
    sections.push(lessonLines.join("\n"));
  }

  return truncateFormattedMemory(sections.join("\n\n"), limit);
}
