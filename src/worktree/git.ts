import { execFile, spawn } from "node:child_process";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { assertValidId } from "../config.ts";
import { buildCleanGitEnv } from "../io.ts";
import {
  DEFAULT_GIT_MAX_BUFFER,
  DEFAULT_VERIFY_MAX_OUTPUT_BYTES,
  DEPENDENCY_MANIFEST_NAMES,
  type ApplyIntegrationMode,
  type ApplyIntegrationResult,
  type GitExecOptions,
  type GitExecResult,
  type PorcelainEntry,
  type RawDiffEntry,
  type RunVerifyCommandsOptions,
  type VerifyCommandResult,
} from "./types.ts";

export const execFileAsync = promisify(execFile);

// ---------------------------------------------------------------------------
// Ref & Cache Root Helpers
// ---------------------------------------------------------------------------

export function integrationBranch(runId: string): string {
  assertValidId(runId, "runId");
  return `troop/${runId}/integration`;
}

export function integrationRef(runId: string): string {
  assertValidId(runId, "runId");
  return `refs/heads/troop/${runId}/integration`;
}

export function taskBranch(runId: string, taskId: string): string {
  assertValidId(runId, "runId");
  assertValidId(taskId, "taskId");
  return `troop/${runId}/tasks/${taskId}`;
}

export function taskRef(runId: string, taskId: string): string {
  assertValidId(runId, "runId");
  assertValidId(taskId, "taskId");
  return `refs/heads/troop/${runId}/tasks/${taskId}`;
}

export function attemptRef(
  runId: string,
  taskId: string,
  attempt: number,
): string {
  assertValidId(runId, "runId");
  assertValidId(taskId, "taskId");
  if (!Number.isInteger(attempt) || attempt < 1) {
    throw new Error(
      `Invalid attempt "${String(attempt)}": must be an integer >= 1`,
    );
  }
  return `refs/troop/${runId}/attempts/${taskId}/${attempt}`;
}

export function resolveWorktreeCacheRoot(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  homeDir: string = os.homedir(),
): string {
  const override = env.PI_TROOP_WORKTREE_ROOT?.trim();
  if (override) {
    return path.resolve(override);
  }
  if (platform === "darwin") {
    return path.join(homeDir, "Library", "Caches", "pi-troop", "worktrees");
  }
  const xdg = env.XDG_CACHE_HOME?.trim();
  const cacheBase = xdg ? path.resolve(xdg) : path.join(homeDir, ".cache");
  return path.join(cacheBase, "pi-troop", "worktrees");
}

// ---------------------------------------------------------------------------
// Low-level Git, FS & Shell Utilities
// ---------------------------------------------------------------------------

export async function gitExec(
  cwd: string,
  args: readonly string[],
  opts?: GitExecOptions,
): Promise<GitExecResult> {
  const env = buildCleanGitEnv(
    opts?.env ? { ...process.env, ...opts.env } : process.env,
  );
  try {
    const { stdout, stderr } = await execFileAsync("git", [...args], {
      cwd,
      encoding: "utf8",
      maxBuffer: opts?.maxBuffer ?? DEFAULT_GIT_MAX_BUFFER,
      signal: opts?.signal,
      env,
    });
    return { code: 0, stdout, stderr };
  } catch (err: unknown) {
    const execErr = err as NodeJS.ErrnoException & {
      code?: number | string;
      stdout?: string | Buffer;
      stderr?: string | Buffer;
    };
    const exitCode = typeof execErr.code === "number" ? execErr.code : 1;
    const stdout =
      typeof execErr.stdout === "string"
        ? execErr.stdout
        : execErr.stdout
          ? execErr.stdout.toString("utf8")
          : "";
    const stderr =
      typeof execErr.stderr === "string"
        ? execErr.stderr
        : execErr.stderr
          ? execErr.stderr.toString("utf8")
          : execErr.message ?? "";
    if (opts?.allowFailure) {
      return { code: exitCode, stdout, stderr };
    }
    throw new Error(
      `git ${args.join(" ")} failed (code ${exitCode}): ${stderr.trim() || stdout.trim() || execErr.message}`,
    );
  }
}

export async function resolveFallbackIdentityArgs(
  cwd: string,
): Promise<string[]> {
  const args: string[] = [];
  const hasNameEnv = Boolean(
    process.env.GIT_AUTHOR_NAME?.trim() &&
      process.env.GIT_COMMITTER_NAME?.trim(),
  );
  const hasEmailEnv = Boolean(
    process.env.GIT_AUTHOR_EMAIL?.trim() &&
      process.env.GIT_COMMITTER_EMAIL?.trim(),
  );

  if (!hasNameEnv) {
    const nameRes = await gitExec(cwd, ["config", "--get", "user.name"], {
      allowFailure: true,
    });
    if (nameRes.code !== 0 || !nameRes.stdout.trim()) {
      args.push("-c", "user.name=pi-troop");
    }
  }
  if (!hasEmailEnv) {
    const emailRes = await gitExec(cwd, ["config", "--get", "user.email"], {
      allowFailure: true,
    });
    if (emailRes.code !== 0 || !emailRes.stdout.trim()) {
      args.push("-c", "user.email=pi-troop@local");
    }
  }
  return args;
}

export async function commitWithHygiene(
  wtPath: string,
  message: string,
): Promise<void> {
  const identityArgs = await resolveFallbackIdentityArgs(wtPath);
  await gitExec(wtPath, [
    ...identityArgs,
    "-c",
    "commit.gpgsign=false",
    "commit",
    "--no-verify",
    "-m",
    message,
  ]);
}

export function canonicalKey(p: string): string {
  try {
    return fsSync.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

export function normalizePosixRelPath(p: string): string {
  return p.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
}

export async function pathExists(p: string): Promise<boolean> {
  try {
    await fs.lstat(p);
    return true;
  } catch {
    return false;
  }
}

export function truncateUtf8(
  text: string,
  maxBytes: number,
): { text: string; truncated: boolean } {
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) {
    return { text, truncated: false };
  }
  let end = maxBytes;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) {
    end--;
  }
  return { text: buf.subarray(0, end).toString("utf8"), truncated: true };
}

export function parseStatusPorcelainZ(output: string): PorcelainEntry[] {
  if (!output) return [];
  const tokens = output.split("\0");
  const entries: PorcelainEntry[] = [];
  let i = 0;
  while (i < tokens.length) {
    const token = tokens[i++];
    if (!token || token.length < 4 || token[2] !== " ") continue;
    const indexStatus = token[0];
    const worktreeStatus = token[1];
    const filePath = token.slice(3);
    let origPath: string | undefined;
    if (indexStatus === "R" || indexStatus === "C") {
      origPath = tokens[i++];
    }
    entries.push({
      indexStatus,
      worktreeStatus,
      path: normalizePosixRelPath(filePath),
      origPath:
        origPath !== undefined ? normalizePosixRelPath(origPath) : undefined,
    });
  }
  return entries;
}

export function parseRawDiffZ(output: string): RawDiffEntry[] {
  if (!output) return [];
  const tokens = output.split("\0");
  const entries: RawDiffEntry[] = [];
  let i = 0;
  while (i < tokens.length) {
    const meta = tokens[i++];
    if (!meta) continue;
    if (!meta.startsWith(":")) {
      throw new Error(`Unexpected git diff --raw -z record header: "${meta}"`);
    }
    const parts = meta.slice(1).split(" ");
    if (parts.length < 5) {
      throw new Error(`Malformed git diff --raw -z metadata: "${meta}"`);
    }
    const [oldMode, newMode, oldSha, newSha, status] = parts;
    const filePath = tokens[i++];
    if (filePath === undefined) {
      throw new Error(`Missing path for git diff --raw -z record: "${meta}"`);
    }
    if (status.startsWith("R") || status.startsWith("C")) {
      const destPath = tokens[i++];
      if (destPath === undefined) {
        throw new Error(
          `Missing destination path for git diff --raw -z rename: "${meta}"`,
        );
      }
      entries.push({
        oldMode,
        newMode,
        oldSha,
        newSha,
        status: "D",
        path: filePath,
      });
      entries.push({
        oldMode: "000000",
        newMode,
        oldSha: "0".repeat(oldSha.length),
        newSha,
        status: "A",
        path: destPath,
      });
      continue;
    }
    entries.push({
      oldMode,
      newMode,
      oldSha,
      newSha,
      status,
      path: filePath,
    });
  }
  return entries;
}

export function isDependencyManifestPath(
  repoRelPath: string,
  caseInsensitive = false,
): boolean {
  const normalized = normalizePosixRelPath(repoRelPath);
  if (!normalized) return false;
  const base = path.posix.basename(normalized);
  return DEPENDENCY_MANIFEST_NAMES.has(
    caseInsensitive ? base.toLowerCase() : base,
  );
}

export function isWithinDirectory(
  candidatePath: string,
  parentDir: string,
): boolean {
  const rel = path.relative(parentDir, candidatePath);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

export function findAllMatchingSyntheticPaths(
  filePath: string,
  syntheticPaths: ReadonlySet<string>,
  caseInsensitive: boolean,
): string[] {
  const normFile = caseInsensitive
    ? normalizePosixRelPath(filePath).toLowerCase()
    : normalizePosixRelPath(filePath);
  const matches: string[] = [];
  for (const sp of syntheticPaths) {
    const rawNorm = normalizePosixRelPath(sp);
    if (!rawNorm) continue;
    const normSp = caseInsensitive ? rawNorm.toLowerCase() : rawNorm;
    if (normFile === normSp || normFile.startsWith(`${normSp}/`)) {
      matches.push(rawNorm);
    }
  }
  return matches;
}

export function matchesSyntheticPath(
  filePath: string,
  syntheticPaths: ReadonlySet<string>,
  caseInsensitive: boolean,
): boolean {
  return (
    findAllMatchingSyntheticPaths(filePath, syntheticPaths, caseInsensitive)
      .length > 0
  );
}

export async function runShellCommand(
  command: string,
  cwd: string,
  opts?: RunVerifyCommandsOptions,
): Promise<VerifyCommandResult> {
  const maxOutputBytes =
    opts?.maxOutputBytes ?? DEFAULT_VERIFY_MAX_OUTPUT_BYTES;
  const startMs = Date.now();

  if (opts?.signal?.aborted) {
    return {
      command,
      exitCode: -1,
      durationMs: 0,
      stdout: "",
      stderr: "Aborted before execution",
      truncated: false,
      aborted: true,
    };
  }

  return await new Promise<VerifyCommandResult>((resolve) => {
    const env = buildCleanGitEnv(
      opts?.env ? { ...process.env, ...opts.env } : process.env,
    );
    const child = spawn("sh", ["-c", command], {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
      env,
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let truncated = false;
    let aborted = false;
    let killTimer: NodeJS.Timeout | undefined;

    const onAbort = () => {
      aborted = true;
      child.kill("SIGTERM");
      killTimer = setTimeout(() => {
        child.kill("SIGKILL");
      }, 500);
      killTimer.unref();
    };

    if (opts?.signal) {
      opts.signal.addEventListener("abort", onAbort, { once: true });
    }

    const collect = (
      chunk: Buffer,
      chunks: Buffer[],
      current: number,
    ): number => {
      if (current >= maxOutputBytes) {
        truncated = true;
        return current;
      }
      const remaining = maxOutputBytes - current;
      if (chunk.length > remaining) {
        chunks.push(chunk.subarray(0, remaining));
        truncated = true;
        return maxOutputBytes;
      }
      chunks.push(chunk);
      return current + chunk.length;
    };

    child.stdout.on("data", (chunk: Buffer) => {
      stdoutBytes = collect(chunk, stdoutChunks, stdoutBytes);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderrBytes = collect(chunk, stderrChunks, stderrBytes);
    });

    const finish = (exitCode: number) => {
      if (killTimer) clearTimeout(killTimer);
      if (opts?.signal) {
        opts.signal.removeEventListener("abort", onAbort);
      }
      resolve({
        command,
        exitCode,
        durationMs: Date.now() - startMs,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
        truncated,
        aborted,
      });
    };

    child.on("error", (err) => {
      stderrChunks.push(Buffer.from(err.message, "utf8"));
      finish(1);
    });
    child.on("close", (code, signal) => {
      finish(code !== null ? code : signal ? 128 : 1);
    });
  });
}

// ---------------------------------------------------------------------------
// Operator Integration Landing & Branch Helpers
// ---------------------------------------------------------------------------

export async function getCurrentBranch(
  repoRoot: string,
): Promise<string | undefined> {
  const res = await gitExec(repoRoot, ["symbolic-ref", "--quiet", "--short", "HEAD"], {
    allowFailure: true,
  });
  if (res.code !== 0) return undefined;
  const name = res.stdout.trim();
  return name.length > 0 ? name : undefined;
}

export interface TrackedWorkingTreeState {
  stagedFiles: string[];
  unstagedFiles: string[];
  allDirtyFiles: string[];
}

export async function inspectTrackedWorkingTreeState(
  repoRoot: string,
): Promise<TrackedWorkingTreeState> {
  const res = await gitExec(repoRoot, ["status", "--porcelain=v1", "-z", "-uno"]);
  const entries = parseStatusPorcelainZ(res.stdout);
  const stagedSet = new Set<string>();
  const unstagedSet = new Set<string>();
  const allSet = new Set<string>();

  for (const entry of entries) {
    if (entry.indexStatus === "?" || entry.indexStatus === "!") continue;
    const paths = entry.origPath ? [entry.origPath, entry.path] : [entry.path];
    for (const p of paths) {
      if (!p) continue;
      allSet.add(p);
      if (entry.indexStatus !== " " || entry.worktreeStatus === "A") {
        stagedSet.add(p);
      }
      if (entry.worktreeStatus !== " ") {
        unstagedSet.add(p);
      }
    }
  }

  return {
    stagedFiles: [...stagedSet],
    unstagedFiles: [...unstagedSet],
    allDirtyFiles: [...allSet],
  };
}

export async function isWorkingTreeClean(repoRoot: string): Promise<boolean> {
  const state = await inspectTrackedWorkingTreeState(repoRoot);
  return state.allDirtyFiles.length === 0;
}

function formatFileListPreview(files: readonly string[]): string {
  return files.length <= 5
    ? files.join(", ")
    : `${files.slice(0, 5).join(", ")} (+${files.length - 5} more)`;
}

function pathsOverlap(a: string, b: string): boolean {
  const na = normalizePosixRelPath(a);
  const nb = normalizePosixRelPath(b);
  if (!na || !nb) return false;
  return na === nb || na.startsWith(`${nb}/`) || nb.startsWith(`${na}/`);
}

async function listChangedPathsBetween(
  repoRoot: string,
  fromRef: string,
  toRef: string,
): Promise<string[] | null> {
  const res = await gitExec(
    repoRoot,
    ["diff", "--name-only", "--no-renames", "-z", fromRef, toRef],
    { allowFailure: true },
  );
  if (res.code !== 0) return null;
  return res.stdout
    .split("\0")
    .map((p) => normalizePosixRelPath(p))
    .filter(Boolean);
}

function extractTabbedFileListAfter(
  combined: string,
  headerRe: RegExp,
  initialFiles: string[] = [],
): string[] {
  const files = [...initialFiles];
  let inList = false;
  for (const line of combined.split(/\r?\n/)) {
    if (headerRe.test(line)) {
      inList = true;
      continue;
    }
    if (inList) {
      if (/^\t/.test(line)) {
        const file = line.trim();
        if (file && !files.includes(file)) files.push(file);
      } else {
        inList = false;
      }
    }
  }
  return files;
}

const LOCAL_CHANGES_OVERWRITE_RE =
  /Your local changes to the following files would be overwritten by merge/i;

function detectLocalChangesOverwriteCollision(
  stderr: string,
  stdout: string,
): { colliding: boolean; files: string[] } {
  const combined = `${stderr}\n${stdout}`;
  if (!LOCAL_CHANGES_OVERWRITE_RE.test(combined)) {
    return { colliding: false, files: [] };
  }
  return {
    colliding: true,
    files: extractTabbedFileListAfter(combined, LOCAL_CHANGES_OVERWRITE_RE),
  };
}

function formatStagedDirtyFallbackReason(files: readonly string[]): string {
  if (files.length === 0) {
    return "Working tree has staged uncommitted changes; created review branch without modifying working files";
  }
  return `Working tree has staged uncommitted changes (${formatFileListPreview(files)}); created review branch without modifying working files`;
}

function formatOverlappingDirtyFallbackReason(files: readonly string[]): string {
  if (files.length === 0) {
    return "Working tree has uncommitted changes overlapping wave files; created review branch without modifying working files";
  }
  return `Uncommitted local changes overlap with wave changes (${formatFileListPreview(files)}); created review branch without modifying working files`;
}

function detectUntrackedOverwriteCollision(
  stderr: string,
  stdout: string,
): { colliding: boolean; files: string[] } {
  const combined = `${stderr}\n${stdout}`;
  if (
    !/untracked working tree files?.*would be overwritten|would lose untracked files in/i.test(
      combined,
    )
  ) {
    return { colliding: false, files: [] };
  }

  const singleMatch = /Untracked working tree file '([^']+)' would be overwritten/i.exec(
    combined,
  );
  const initialFiles = singleMatch?.[1] ? [singleMatch[1].trim()] : [];
  const files = extractTabbedFileListAfter(
    combined,
    /The following untracked working tree files would be overwritten|Updating the following directories would lose untracked files in them/i,
    initialFiles,
  );
  return { colliding: true, files };
}

function formatUntrackedCollisionFallbackReason(files: readonly string[]): string {
  if (files.length === 0) {
    return "Untracked working tree file(s) would be overwritten; created review branch without modifying working files";
  }
  return `Untracked working tree file(s) would be overwritten (${formatFileListPreview(files)}); created review branch without modifying working files`;
}

const IN_PROGRESS_GIT_SENTINELS: ReadonlyArray<{
  gitPath: string;
  label: string;
}> = [
  { gitPath: "MERGE_HEAD", label: "merge" },
  { gitPath: "CHERRY_PICK_HEAD", label: "cherry-pick" },
  { gitPath: "REVERT_HEAD", label: "revert" },
  { gitPath: "REBASE_HEAD", label: "rebase" },
  { gitPath: "rebase-merge", label: "rebase" },
  { gitPath: "rebase-apply", label: "rebase" },
];

async function detectInProgressGitOperation(
  repoRoot: string,
): Promise<string | undefined> {
  const args: string[] = [];
  for (const sentinel of IN_PROGRESS_GIT_SENTINELS) {
    args.push("--git-path", sentinel.gitPath);
  }
  const res = await gitExec(repoRoot, ["rev-parse", ...args], {
    allowFailure: true,
  });
  if (res.code !== 0) return undefined;
  const lines = res.stdout.split(/\r?\n/).filter((line) => line.length > 0);
  for (
    let i = 0;
    i < IN_PROGRESS_GIT_SENTINELS.length && i < lines.length;
    i++
  ) {
    const resolved = path.resolve(repoRoot, lines[i]!);
    if (await pathExists(resolved)) {
      return IN_PROGRESS_GIT_SENTINELS[i]!.label;
    }
  }
  return undefined;
}

async function abortMergeIfInProgress(repoRoot: string): Promise<void> {
  const mergeHead = await gitExec(
    repoRoot,
    ["rev-parse", "--verify", "--quiet", "MERGE_HEAD"],
    { allowFailure: true },
  );
  if (mergeHead.code !== 0) return;
  const abortRes = await gitExec(repoRoot, ["merge", "--abort"], {
    allowFailure: true,
  });
  if (abortRes.code !== 0) {
    await gitExec(repoRoot, ["reset", "--merge"], { allowFailure: true });
  }
}

function inferAutoFallbackBranchName(
  integrationRefName: string,
  targetSha: string,
  explicitBranchName?: string,
): string {
  const explicit = explicitBranchName?.trim();
  if (explicit) return explicit;
  const match = /^(?:refs\/heads\/)?troop\/([^/]+)\/integration$/.exec(
    integrationRefName.trim(),
  );
  if (match?.[1]) {
    return `troop/result-${match[1]}`;
  }
  return `troop/result-${targetSha.slice(0, 8)}`;
}

async function createNonDestructiveFallbackBranch(
  repoRoot: string,
  targetSha: string,
  baseBranchName: string,
): Promise<{ ok: true; branchName: string } | { ok: false; error: string }> {
  const fmtCheck = await gitExec(
    repoRoot,
    ["check-ref-format", "--branch", baseBranchName],
    { allowFailure: true },
  );
  if (fmtCheck.code !== 0) {
    return { ok: false, error: `Invalid branch name "${baseBranchName}"` };
  }

  for (let suffix = 1; suffix <= 20; suffix++) {
    const candidate =
      suffix === 1 ? baseBranchName : `${baseBranchName}-${suffix}`;
    const fullRef = `refs/heads/${candidate}`;
    const existingRes = await gitExec(
      repoRoot,
      ["rev-parse", "--verify", "--quiet", fullRef],
      { allowFailure: true },
    );
    if (existingRes.code === 0) {
      if (existingRes.stdout.trim() === targetSha) {
        return { ok: true, branchName: candidate };
      }
      continue;
    }
    const createRes = await gitExec(
      repoRoot,
      ["update-ref", fullRef, targetSha, ""],
      { allowFailure: true },
    );
    if (createRes.code !== 0) {
      return {
        ok: false,
        error:
          createRes.stderr.trim() || `Failed to create branch "${candidate}"`,
      };
    }
    return { ok: true, branchName: candidate };
  }

  return {
    ok: false,
    error: `Unable to allocate free review branch name based on "${baseBranchName}"`,
  };
}

export async function applyIntegration(
  repoRoot: string,
  integrationRefName: string,
  mode: ApplyIntegrationMode,
  branchName?: string,
): Promise<ApplyIntegrationResult> {
  const targetRes = await gitExec(
    repoRoot,
    ["rev-parse", "--verify", `${integrationRefName}^{commit}`],
    { allowFailure: true },
  );
  if (targetRes.code !== 0) {
    return {
      ok: false,
      mode,
      error: `Integration ref "${integrationRefName}" could not be resolved: ${targetRes.stderr.trim()}`,
    };
  }
  const targetSha = targetRes.stdout.trim();
  const currentBranch = await getCurrentBranch(repoRoot);
  const headRes = await gitExec(repoRoot, ["rev-parse", "HEAD"], {
    allowFailure: true,
  });
  const preApplyHeadSha =
    headRes.code === 0 && headRes.stdout.trim().length > 0
      ? headRes.stdout.trim()
      : undefined;

  if (mode === "branch") {
    const cleanName = branchName?.trim();
    if (!cleanName) {
      return {
        ok: false,
        mode,
        error: "branchName is required for mode 'branch'",
      };
    }
    const fmtCheck = await gitExec(
      repoRoot,
      ["check-ref-format", "--branch", cleanName],
      { allowFailure: true },
    );
    if (fmtCheck.code !== 0) {
      return { ok: false, mode, error: `Invalid branch name "${cleanName}"` };
    }
    const fullRef = `refs/heads/${cleanName}`;
    const existsRes = await gitExec(
      repoRoot,
      ["rev-parse", "--verify", "--quiet", fullRef],
      { allowFailure: true },
    );
    if (existsRes.code === 0) {
      return { ok: false, mode, error: `Branch "${cleanName}" already exists` };
    }
    const createRes = await gitExec(
      repoRoot,
      ["update-ref", fullRef, targetSha, ""],
      { allowFailure: true },
    );
    if (createRes.code !== 0) {
      return {
        ok: false,
        mode,
        error:
          createRes.stderr.trim() || `Failed to create branch "${cleanName}"`,
      };
    }
    return {
      ok: true,
      mode,
      strategyUsed: "branch",
      branchName: cleanName,
      headSha: targetSha,
      ...(currentBranch ? { targetBranch: currentBranch } : {}),
    };
  }

  const dirtyState = await inspectTrackedWorkingTreeState(repoRoot);
  const isClean = dirtyState.allDirtyFiles.length === 0;

  if (mode === "auto") {
    const fallbackName = inferAutoFallbackBranchName(
      integrationRefName,
      targetSha,
      branchName,
    );

    const createFallback = async (
      fallbackReason: string,
    ): Promise<ApplyIntegrationResult> => {
      const created = await createNonDestructiveFallbackBranch(
        repoRoot,
        targetSha,
        fallbackName,
      );
      if (!created.ok) {
        return { ok: false, mode: "auto", error: created.error };
      }
      return {
        ok: true,
        mode: "auto",
        strategyUsed: "branch",
        branchName: created.branchName,
        headSha: targetSha,
        ...(currentBranch ? { targetBranch: currentBranch } : {}),
        fallbackReason,
      };
    };

    // Guard 0: Never mutate or abort a pre-existing in-progress Git operation.
    const inProgressOp = await detectInProgressGitOperation(repoRoot);
    if (inProgressOp) {
      return createFallback(
        `Git ${inProgressOp} is already in progress; created review branch without modifying working files`,
      );
    }

    // Guard 1: Never land underneath staged/unmerged index changes.
    if (dirtyState.stagedFiles.length > 0) {
      return createFallback(
        formatStagedDirtyFallbackReason(dirtyState.stagedFiles),
      );
    }

    // Determine whether fast-forward is possible and check overlap with any unstaged edits.
    let canFastForward = false;
    if (preApplyHeadSha) {
      const ancRes = await gitExec(
        repoRoot,
        ["merge-base", "--is-ancestor", "HEAD", targetSha],
        { allowFailure: true },
      );
      canFastForward = ancRes.code === 0;
    }

    if (dirtyState.unstagedFiles.length > 0) {
      let touchedPaths: string[] | null = null;
      if (canFastForward) {
        touchedPaths = await listChangedPathsBetween(repoRoot, "HEAD", targetSha);
      } else if (preApplyHeadSha) {
        const mbRes = await gitExec(
          repoRoot,
          ["merge-base", "HEAD", targetSha],
          { allowFailure: true },
        );
        const mergeBase = mbRes.code === 0 ? mbRes.stdout.trim() : "";
        if (mergeBase) {
          const incomingPaths = await listChangedPathsBetween(
            repoRoot,
            mergeBase,
            targetSha,
          );
          const localBranchPaths = await listChangedPathsBetween(
            repoRoot,
            mergeBase,
            "HEAD",
          );
          if (incomingPaths !== null && localBranchPaths !== null) {
            touchedPaths = [...incomingPaths, ...localBranchPaths];
          }
        }
      }

      const overlappingDirty =
        touchedPaths === null
          ? dirtyState.unstagedFiles
          : dirtyState.unstagedFiles.filter((dirtyFile) =>
              touchedPaths.some((touched) => pathsOverlap(dirtyFile, touched)),
            );
      if (overlappingDirty.length > 0) {
        return createFallback(
          formatOverlappingDirtyFallbackReason(overlappingDirty),
        );
      }
    }

    const identityArgs = await resolveFallbackIdentityArgs(repoRoot);

    // Step 1: Try fast-forward (works cleanly even with unrelated unstaged edits).
    const ffRes = await gitExec(
      repoRoot,
      [...identityArgs, "merge", "--ff-only", targetSha],
      { allowFailure: true },
    );
    if (ffRes.code === 0) {
      const appliedHeadSha = (
        await gitExec(repoRoot, ["rev-parse", "HEAD"])
      ).stdout.trim();
      return {
        ok: true,
        mode: "auto",
        strategyUsed: "ff",
        headSha: appliedHeadSha,
        ...(preApplyHeadSha ? { preApplyHeadSha } : {}),
        appliedHeadSha,
        ...(currentBranch ? { targetBranch: currentBranch } : {}),
      };
    }

    const ffLocalCollision = detectLocalChangesOverwriteCollision(
      ffRes.stderr,
      ffRes.stdout,
    );
    if (ffLocalCollision.colliding) {
      return createFallback(
        formatOverlappingDirtyFallbackReason(
          ffLocalCollision.files.length > 0
            ? ffLocalCollision.files
            : dirtyState.unstagedFiles,
        ),
      );
    }

    const ffUntrackedCollision = detectUntrackedOverwriteCollision(
      ffRes.stderr,
      ffRes.stdout,
    );
    if (ffUntrackedCollision.colliding) {
      await abortMergeIfInProgress(repoRoot);
      return createFallback(
        formatUntrackedCollisionFallbackReason(ffUntrackedCollision.files),
      );
    }

    // Step 2: Cannot fast-forward -> try clean 3-way merge --no-edit
    // (safe because index has no staged changes and unstaged edits do not overlap either side).
    const mergeRes = await gitExec(
      repoRoot,
      [
        ...identityArgs,
        "-c",
        "commit.gpgsign=false",
        "merge",
        "--no-edit",
        targetSha,
      ],
      { allowFailure: true },
    );
    if (mergeRes.code === 0) {
      const appliedHeadSha = (
        await gitExec(repoRoot, ["rev-parse", "HEAD"])
      ).stdout.trim();
      return {
        ok: true,
        mode: "auto",
        strategyUsed: "merge",
        headSha: appliedHeadSha,
        ...(preApplyHeadSha ? { preApplyHeadSha } : {}),
        appliedHeadSha,
        ...(currentBranch ? { targetBranch: currentBranch } : {}),
      };
    }

    const mergeLocalCollision = detectLocalChangesOverwriteCollision(
      mergeRes.stderr,
      mergeRes.stdout,
    );
    const mergeUntrackedCollision = detectUntrackedOverwriteCollision(
      mergeRes.stderr,
      mergeRes.stdout,
    );

    // Cleanly abort failed merge before Step 3 fallback (preserving unrelated unstaged edits).
    await abortMergeIfInProgress(repoRoot);

    if (mergeLocalCollision.colliding) {
      return createFallback(
        formatOverlappingDirtyFallbackReason(
          mergeLocalCollision.files.length > 0
            ? mergeLocalCollision.files
            : dirtyState.unstagedFiles,
        ),
      );
    }

    if (mergeUntrackedCollision.colliding) {
      return createFallback(
        formatUntrackedCollisionFallbackReason(mergeUntrackedCollision.files),
      );
    }

    const firstErrLine = (mergeRes.stderr.trim() || mergeRes.stdout.trim())
      .split(/\r?\n/)
      .find((line) => line.trim().length > 0);
    return createFallback(
      firstErrLine
        ? `Merge conflicts (${firstErrLine}); aborted merge and created review branch`
        : "Merge conflicts detected; aborted merge and created review branch",
    );
  }

  // Working-tree-mutating explicit modes refuse a dirty working tree.
  if (!isClean) {
    return {
      ok: false,
      mode,
      error: `Working tree is dirty (${formatFileListPreview(dirtyState.allDirtyFiles)}); commit or stash changes before applying integration, or use mode 'branch' to create an unchecked-out review branch.`,
    };
  }

  if (mode === "ff") {
    const identityArgs = await resolveFallbackIdentityArgs(repoRoot);
    const res = await gitExec(
      repoRoot,
      [...identityArgs, "merge", "--ff-only", targetSha],
      { allowFailure: true },
    );
    if (res.code !== 0) {
      return {
        ok: false,
        mode,
        error:
          res.stderr.trim() || res.stdout.trim() || "Fast-forward merge failed",
      };
    }
    const headSha = (await gitExec(repoRoot, ["rev-parse", "HEAD"])).stdout.trim();
    return {
      ok: true,
      mode,
      strategyUsed: "ff",
      headSha,
      ...(preApplyHeadSha ? { preApplyHeadSha } : {}),
      appliedHeadSha: headSha,
      ...(currentBranch ? { targetBranch: currentBranch } : {}),
    };
  }

  if (mode === "merge") {
    const identityArgs = await resolveFallbackIdentityArgs(repoRoot);
    const res = await gitExec(
      repoRoot,
      [
        ...identityArgs,
        "-c",
        "commit.gpgsign=false",
        "merge",
        "--no-edit",
        targetSha,
      ],
      { allowFailure: true },
    );
    if (res.code !== 0) {
      await gitExec(repoRoot, ["merge", "--abort"], { allowFailure: true });
      await gitExec(repoRoot, ["reset", "--merge"], { allowFailure: true });
      return {
        ok: false,
        mode,
        error: res.stderr.trim() || res.stdout.trim() || "Merge failed",
      };
    }
    const headSha = (await gitExec(repoRoot, ["rev-parse", "HEAD"])).stdout.trim();
    return {
      ok: true,
      mode,
      strategyUsed: "merge",
      headSha,
      ...(preApplyHeadSha ? { preApplyHeadSha } : {}),
      appliedHeadSha: headSha,
      ...(currentBranch ? { targetBranch: currentBranch } : {}),
    };
  }

  // mode === "cherry-pick"
  const revList = await gitExec(repoRoot, [
    "rev-list",
    "--reverse",
    `HEAD..${targetSha}`,
  ]);
  const commits = revList.stdout
    .split("\n")
    .map((s) => s.trim())
    .filter(Boolean);
  if (commits.length === 0) {
    const headSha = (await gitExec(repoRoot, ["rev-parse", "HEAD"])).stdout.trim();
    return {
      ok: true,
      mode,
      strategyUsed: "cherry-pick",
      headSha,
      ...(preApplyHeadSha ? { preApplyHeadSha } : {}),
      appliedHeadSha: headSha,
      ...(currentBranch ? { targetBranch: currentBranch } : {}),
    };
  }
  const identityArgs = await resolveFallbackIdentityArgs(repoRoot);
  const cpRes = await gitExec(
    repoRoot,
    [...identityArgs, "-c", "commit.gpgsign=false", "cherry-pick", ...commits],
    { allowFailure: true },
  );
  if (cpRes.code !== 0) {
    await gitExec(repoRoot, ["cherry-pick", "--abort"], { allowFailure: true });
    return {
      ok: false,
      mode,
      error: cpRes.stderr.trim() || cpRes.stdout.trim() || "Cherry-pick failed",
    };
  }
  const headSha = (await gitExec(repoRoot, ["rev-parse", "HEAD"])).stdout.trim();
  return {
    ok: true,
    mode,
    strategyUsed: "cherry-pick",
    headSha,
    ...(preApplyHeadSha ? { preApplyHeadSha } : {}),
    appliedHeadSha: headSha,
    ...(currentBranch ? { targetBranch: currentBranch } : {}),
  };
}
