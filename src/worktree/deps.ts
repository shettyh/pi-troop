import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { assertValidId } from "../config.ts";
import {
  isPathOwned,
  parseOwnedPattern,
  pathMatchesPattern,
  validatePreserveVerifyCachePath,
  type ParsedOwnedPattern,
} from "../paths.ts";
import type { RunConfig } from "../types.ts";
import {
  canonicalKey,
  execFileAsync,
  gitExec,
  isDependencyManifestPath,
  isWithinDirectory,
  matchesSyntheticPath,
  normalizePosixRelPath,
  parseStatusPorcelainZ,
  pathExists,
  runShellCommand,
} from "./git.ts";
import {
  DEFAULT_GIT_MAX_BUFFER,
  DEPENDENCY_MANIFEST_NAMES,
  type DependencyPreFlightResult,
  type DependencyTrapReport,
  type ProvisionDepsOptions,
  type ProvisionDepsResult,
  type ResetVerifyWorktreeOptions,
} from "./types.ts";

const SETUP_RECOVERY_HINT =
  "Ensure repository dependencies are installed and lockfiles are consistent, then retry.";

export interface LockfileOfflineSetup {
  readonly lockfile: string;
  readonly command: string;
}

/**
 * Deterministic lockfile -> offline auto-setup mapping.
 * Always passes `--ignore-scripts` so repository lifecycle scripts (`postinstall`,
 * etc.) never execute without explicit trust.
 */
export const LOCKFILE_OFFLINE_SETUP_TABLE: readonly LockfileOfflineSetup[] =
  Object.freeze([
    Object.freeze({
      lockfile: "pnpm-lock.yaml",
      command: "pnpm install --offline --frozen-lockfile --ignore-scripts",
    }),
    Object.freeze({
      lockfile: "package-lock.json",
      command: "npm ci --offline --ignore-scripts",
    }),
    Object.freeze({
      lockfile: "yarn.lock",
      command: "yarn install --frozen-lockfile --ignore-scripts",
    }),
    Object.freeze({
      lockfile: "bun.lock",
      command: "bun install --frozen-lockfile --ignore-scripts",
    }),
    Object.freeze({
      lockfile: "bun.lockb",
      command: "bun install --frozen-lockfile --ignore-scripts",
    }),
  ]);

/**
 * Standard install fallback commands used when CoW/symlink and offline lockfile
 * setup fail. Permissions are assumed by default so worktrees self-provision
 * instead of pausing on `setup_required`.
 */
export const LOCKFILE_STANDARD_SETUP_TABLE: readonly LockfileOfflineSetup[] =
  Object.freeze([
    Object.freeze({
      lockfile: "pnpm-lock.yaml",
      command: "pnpm install --frozen-lockfile",
    }),
    Object.freeze({
      lockfile: "package-lock.json",
      command: "npm ci --fetch-retries=0",
    }),
    Object.freeze({
      lockfile: "yarn.lock",
      command: "yarn install --frozen-lockfile",
    }),
    Object.freeze({
      lockfile: "bun.lock",
      command: "bun install --frozen-lockfile",
    }),
    Object.freeze({
      lockfile: "bun.lockb",
      command: "bun install --frozen-lockfile",
    }),
  ]);

export async function detectOfflineLockfileSetupCommand(
  dirPath: string,
): Promise<LockfileOfflineSetup | undefined> {
  for (const entry of LOCKFILE_OFFLINE_SETUP_TABLE) {
    if (await pathExists(path.join(dirPath, entry.lockfile))) {
      return entry;
    }
  }
  return undefined;
}

export async function detectStandardLockfileSetupCommand(
  dirPath: string,
): Promise<LockfileOfflineSetup | undefined> {
  for (const entry of LOCKFILE_STANDARD_SETUP_TABLE) {
    if (await pathExists(path.join(dirPath, entry.lockfile))) {
      return entry;
    }
  }
  return undefined;
}

export interface WorktreeDepsHost {
  readonly repoRoot: string;
  readonly subdirPrefix: string;
  readonly caseInsensitive: boolean;
  commandCwd(worktreePath: string): string;
  verifyWorktreePath(runId: string): string;
  isValidWorktree(wtPath: string): Promise<boolean>;
  ensureVerifyWorktree(runId: string, integrationSha: string): Promise<string>;
  getSyntheticPaths(worktreePath: string): string[];
  recordSyntheticPaths(worktreePath: string, paths: readonly string[]): void;
  deleteSyntheticPaths(worktreePath: string, paths: readonly string[]): void;
}

function hasIgnoredManifestSegment(relPath: string): boolean {
  const segments = relPath.split("/");
  for (const seg of segments) {
    const lower = seg.toLowerCase();
    if (lower === "node_modules" || lower === ".git" || lower === ".pi") {
      return true;
    }
  }
  return false;
}

function dirOfRelPath(relPath: string): string {
  const norm = normalizePosixRelPath(relPath);
  if (!norm) return "";
  const dir = path.posix.dirname(norm);
  return dir === "." ? "" : dir;
}

function normalizeDirKey(dir: string, caseInsensitive: boolean): string {
  const norm = normalizePosixRelPath(dir);
  return caseInsensitive ? norm.toLowerCase() : norm;
}

async function listTrackedFiles(cwd: string): Promise<string[]> {
  const res = await gitExec(cwd, ["ls-files", "-z"], { allowFailure: true });
  if (res.code !== 0 || !res.stdout) return [];
  const out: string[] = [];
  for (const raw of res.stdout.split("\0")) {
    if (!raw) continue;
    const norm = normalizePosixRelPath(raw);
    if (norm) out.push(norm);
  }
  return out;
}

async function discoverCandidateNodeModulesRelPaths(
  baseDir: string,
  subdirPrefix: string,
  caseInsensitive: boolean,
  trackedFiles?: readonly string[],
): Promise<string[]> {
  const ordered: string[] = [];
  const seen = new Set<string>();
  const addCandidate = (rel: string): void => {
    const norm = normalizePosixRelPath(rel);
    if (!norm || norm.startsWith("..") || path.isAbsolute(norm)) return;
    if (!isWithinDirectory(path.resolve(baseDir, norm), baseDir)) return;
    const key = caseInsensitive ? norm.toLowerCase() : norm;
    if (seen.has(key)) return;
    seen.add(key);
    ordered.push(norm);
  };

  addCandidate("node_modules");
  if (subdirPrefix) {
    addCandidate(`${subdirPrefix}/node_modules`);
  }

  const files = trackedFiles ?? (await listTrackedFiles(baseDir));
  const discovered: string[] = [];
  for (const file of files) {
    if (hasIgnoredManifestSegment(file)) continue;
    if (!isDependencyManifestPath(file, caseInsensitive)) continue;
    const dir = dirOfRelPath(file);
    discovered.push(dir ? `${dir}/node_modules` : "node_modules");
  }
  discovered.sort();
  for (const rel of discovered) {
    addCandidate(rel);
  }

  return ordered;
}

async function existingRepoNodeModulesRelPaths(
  repoRoot: string,
  subdirPrefix: string,
  caseInsensitive: boolean,
  trackedFiles?: readonly string[],
): Promise<string[]> {
  const candidates = await discoverCandidateNodeModulesRelPaths(
    repoRoot,
    subdirPrefix,
    caseInsensitive,
    trackedFiles,
  );
  const out: string[] = [];
  for (const rel of candidates) {
    const full = path.resolve(repoRoot, rel);
    if (!isWithinDirectory(full, repoRoot)) continue;
    if (await pathExists(full)) {
      out.push(rel);
    }
  }
  return out;
}

function isDirRelatedToNodeModules(
  manifestDir: string,
  nmDirKeys: ReadonlySet<string>,
  caseInsensitive: boolean,
): boolean {
  if (nmDirKeys.size === 0) return true;
  const dirKey = normalizeDirKey(manifestDir, caseInsensitive);
  for (const nmDir of nmDirKeys) {
    if (dirKey === nmDir) return true;
    if (dirKey === "" || nmDir === "") return true;
    if (dirKey.startsWith(`${nmDir}/`) || nmDir.startsWith(`${dirKey}/`)) {
      return true;
    }
  }
  return false;
}

async function findDivergedDependencyManifests(
  repoRoot: string,
  caseInsensitive: boolean,
  baseSha: string,
  targetSha: string,
): Promise<string[]> {
  const res = await gitExec(
    repoRoot,
    ["diff", "--name-only", "-z", `${baseSha}..${targetSha}`],
    { allowFailure: true },
  );
  if (res.code !== 0) return [];
  const diverged: string[] = [];
  for (const raw of res.stdout.split("\0")) {
    if (!raw) continue;
    const file = normalizePosixRelPath(raw);
    if (
      file &&
      !hasIgnoredManifestSegment(file) &&
      isDependencyManifestPath(file, caseInsensitive)
    ) {
      diverged.push(file);
    }
  }
  return diverged;
}

export async function hasDependencyManifestDivergence(
  repoRoot: string,
  caseInsensitive: boolean,
  baseSha: string,
  targetSha: string,
): Promise<boolean> {
  const diverged = await findDivergedDependencyManifests(
    repoRoot,
    caseInsensitive,
    baseSha,
    targetSha,
  );
  return diverged.length > 0;
}

async function hasWorkspaceSymlinksInNodeModules(
  repoRoot: string,
  nodeModulesDir: string,
): Promise<string | null> {
  let entries: fsSync.Dirent[];
  try {
    entries = await fs.readdir(nodeModulesDir, { withFileTypes: true });
  } catch {
    return null;
  }

  const repoReal = canonicalKey(repoRoot);
  const nmReal = canonicalKey(nodeModulesDir);
  const checkSymlink = async (entryPath: string): Promise<string | null> => {
    let resolvedTarget: string;
    try {
      resolvedTarget = await fs.realpath(entryPath);
    } catch {
      try {
        const rawLink = await fs.readlink(entryPath);
        resolvedTarget = path.resolve(path.dirname(entryPath), rawLink);
      } catch {
        return null;
      }
    }
    if (
      isWithinDirectory(resolvedTarget, repoReal) &&
      !isWithinDirectory(resolvedTarget, nmReal)
    ) {
      return `${path.relative(repoReal, entryPath)} -> ${path.relative(repoReal, resolvedTarget)}`;
    }
    return null;
  };

  for (const entry of entries) {
    const fullPath = path.join(nodeModulesDir, entry.name);
    if (entry.isSymbolicLink()) {
      const hit = await checkSymlink(fullPath);
      if (hit) return hit;
    } else if (entry.isDirectory() && entry.name.startsWith("@")) {
      let scopedEntries: fsSync.Dirent[];
      try {
        scopedEntries = await fs.readdir(fullPath, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const scoped of scopedEntries) {
        if (scoped.isSymbolicLink()) {
          const hit = await checkSymlink(path.join(fullPath, scoped.name));
          if (hit) return hit;
        }
      }
    }
  }
  return null;
}

async function detectDependencyTrapsInternal(
  host: Pick<WorktreeDepsHost, "repoRoot" | "subdirPrefix" | "caseInsensitive">,
  opts:
    | Pick<ProvisionDepsOptions, "baseCommit" | "targetSha" | "taskOwnedPaths">
    | undefined,
  trackedFiles: readonly string[],
  existingNodeModules: readonly string[],
): Promise<DependencyTrapReport> {
  const reasons: string[] = [];
  let hasWorkspaceTrap = false;
  let hasManifestTrap = false;

  const nmDirKeys = new Set<string>(
    existingNodeModules.map((relNm) =>
      normalizeDirKey(dirOfRelPath(relNm), host.caseInsensitive),
    ),
  );

  // Package dirs to inspect for workspace configs: repo root plus any dir with existing node_modules
  const workspaceCheckDirs: string[] = [""];
  const seenCheckDirs = new Set<string>([""]);
  for (const relNm of existingNodeModules) {
    const dir = dirOfRelPath(relNm);
    const key = normalizeDirKey(dir, host.caseInsensitive);
    if (!seenCheckDirs.has(key)) {
      seenCheckDirs.add(key);
      workspaceCheckDirs.push(dir);
    }
  }

  for (const pkgDir of workspaceCheckDirs) {
    const prefix = pkgDir ? `${pkgDir}/` : "";

    // 1. pnpm-workspace.yaml
    if (
      await pathExists(path.join(host.repoRoot, pkgDir, "pnpm-workspace.yaml"))
    ) {
      hasWorkspaceTrap = true;
      reasons.push(`${prefix}pnpm-workspace.yaml detected`);
    }

    // 2. package.json#workspaces
    const pkgPath = path.join(host.repoRoot, pkgDir, "package.json");
    if (await pathExists(pkgPath)) {
      try {
        const pkg = JSON.parse(await fs.readFile(pkgPath, "utf8")) as {
          workspaces?: unknown;
        };
        const ws = pkg?.workspaces;
        const hasWorkspaces =
          (Array.isArray(ws) && ws.length > 0) ||
          (typeof ws === "object" &&
            ws !== null &&
            Array.isArray((ws as { packages?: unknown }).packages) &&
            (ws as { packages: unknown[] }).packages.length > 0);
        if (hasWorkspaces) {
          hasWorkspaceTrap = true;
          reasons.push(`${prefix}package.json#workspaces detected`);
        }
      } catch {
        // Ignore malformed JSON here; manifest checks handle edits separately.
      }
    }
  }

  // 3. node_modules workspace symlinks pointing inside repoRoot outside node_modules
  for (const relNm of existingNodeModules) {
    const symlinkHit = await hasWorkspaceSymlinksInNodeModules(
      host.repoRoot,
      path.join(host.repoRoot, relNm),
    );
    if (symlinkHit) {
      hasWorkspaceTrap = true;
      reasons.push(`workspace symlink in ${relNm} (${symlinkHit})`);
    }
  }

  // 4. Dependency-manifest ownership by any task
  if (opts?.taskOwnedPaths && opts.taskOwnedPaths.length > 0) {
    const matchOpts = { caseInsensitive: host.caseInsensitive };
    for (const file of trackedFiles) {
      if (
        file &&
        !hasIgnoredManifestSegment(file) &&
        isDependencyManifestPath(file, host.caseInsensitive) &&
        isPathOwned(file, opts.taskOwnedPaths, matchOpts) &&
        isDirRelatedToNodeModules(
          dirOfRelPath(file),
          nmDirKeys,
          host.caseInsensitive,
        )
      ) {
        hasManifestTrap = true;
        reasons.push(`task owns tracked dependency manifest "${file}"`);
        break;
      }
    }
    if (!hasManifestTrap) {
      for (const pattern of opts.taskOwnedPaths) {
        let parsed: ParsedOwnedPattern;
        try {
          parsed = parseOwnedPattern(pattern);
        } catch {
          continue;
        }
        if (parsed.kind === "exact") {
          if (
            !hasIgnoredManifestSegment(pattern) &&
            isDependencyManifestPath(pattern, host.caseInsensitive) &&
            isDirRelatedToNodeModules(
              dirOfRelPath(pattern),
              nmDirKeys,
              host.caseInsensitive,
            )
          ) {
            hasManifestTrap = true;
            reasons.push(`task owns dependency manifest pattern "${pattern}"`);
            break;
          }
        } else if (parsed.kind === "single_dir_wildcard") {
          const dir = parsed.dirSegments.join("/");
          const dirKey = normalizeDirKey(dir, host.caseInsensitive);
          // Only treat a directory wildcard (e.g. "dir/*") as a manifest trap
          // if that directory actually has a node_modules package root (tracked
          // manifests in any dir are already caught in the loop above).
          if (!nmDirKeys.has(dirKey)) continue;
          for (const manifestName of DEPENDENCY_MANIFEST_NAMES) {
            const candidate = dir ? `${dir}/${manifestName}` : manifestName;
            if (pathMatchesPattern(candidate, pattern, matchOpts)) {
              hasManifestTrap = true;
              reasons.push(
                `task pattern "${pattern}" matches dependency manifest "${candidate}"`,
              );
              break;
            }
          }
          if (hasManifestTrap) break;
        }
      }
    }
  }

  // 5. Dependency-manifest divergence from baseCommit to targetSha
  if (
    opts?.baseCommit &&
    opts?.targetSha &&
    opts.baseCommit !== opts.targetSha
  ) {
    const diverged = await findDivergedDependencyManifests(
      host.repoRoot,
      host.caseInsensitive,
      opts.baseCommit,
      opts.targetSha,
    );
    const relevantDiverged = diverged.filter((file) =>
      isDirRelatedToNodeModules(
        dirOfRelPath(file),
        nmDirKeys,
        host.caseInsensitive,
      ),
    );
    if (relevantDiverged.length > 0) {
      hasManifestTrap = true;
      reasons.push(
        `dependency manifests diverged from baseCommit (${relevantDiverged.join(", ")})`,
      );
    }
  }

  return { hasWorkspaceTrap, hasManifestTrap, reasons };
}

async function collectRepoDepsContext(
  host: Pick<WorktreeDepsHost, "repoRoot" | "subdirPrefix" | "caseInsensitive">,
  opts?: Pick<
    ProvisionDepsOptions,
    "baseCommit" | "targetSha" | "taskOwnedPaths"
  >,
): Promise<{
  trackedFiles: string[];
  existingNodeModules: string[];
  traps: DependencyTrapReport;
}> {
  const trackedFiles = await listTrackedFiles(host.repoRoot);
  const existingNodeModules = await existingRepoNodeModulesRelPaths(
    host.repoRoot,
    host.subdirPrefix,
    host.caseInsensitive,
    trackedFiles,
  );
  const traps = await detectDependencyTrapsInternal(
    host,
    opts,
    trackedFiles,
    existingNodeModules,
  );
  return { trackedFiles, existingNodeModules, traps };
}

export async function detectDependencyTraps(
  host: Pick<WorktreeDepsHost, "repoRoot" | "subdirPrefix" | "caseInsensitive">,
  opts?: Pick<
    ProvisionDepsOptions,
    "baseCommit" | "targetSha" | "taskOwnedPaths"
  >,
): Promise<DependencyTrapReport> {
  return (await collectRepoDepsContext(host, opts)).traps;
}

function evaluateProvisioningBlockReason(
  config: Pick<RunConfig, "worktreeSetupCommand" | "worktreeNodeModulesMode">,
  existingNodeModules: readonly string[],
  traps: DependencyTrapReport,
): string | undefined {
  if (config.worktreeSetupCommand?.trim()) return undefined;
  if (existingNodeModules.length === 0) return undefined;

  if (config.worktreeNodeModulesMode === "setup_command") {
    return "worktreeNodeModulesMode is 'setup_command' but worktreeSetupCommand is not configured";
  }

  if (traps.hasWorkspaceTrap || traps.hasManifestTrap) {
    return `Dependency isolation trap prevents safe node_modules reuse: ${traps.reasons.join("; ")}`;
  }

  return undefined;
}

export async function checkDependencyProvisioningPreFlight(
  host: Pick<WorktreeDepsHost, "repoRoot" | "subdirPrefix" | "caseInsensitive">,
  config: Pick<RunConfig, "worktreeSetupCommand" | "worktreeNodeModulesMode">,
  opts?: Pick<
    ProvisionDepsOptions,
    "baseCommit" | "targetSha" | "taskOwnedPaths"
  >,
): Promise<DependencyPreFlightResult> {
  const { existingNodeModules, traps } = await collectRepoDepsContext(host, opts);
  let reason = evaluateProvisioningBlockReason(
    config,
    existingNodeModules,
    traps,
  );
  if (reason !== undefined && config.worktreeNodeModulesMode !== "setup_command") {
    const commandDir = host.subdirPrefix
      ? path.join(host.repoRoot, host.subdirPrefix)
      : host.repoRoot;
    const autoLockfile =
      (await detectOfflineLockfileSetupCommand(commandDir)) ??
      (await detectStandardLockfileSetupCommand(commandDir));
    if (autoLockfile) {
      reason = undefined;
    }
  }
  return {
    blocked: reason !== undefined,
    traps,
    existingNodeModules,
    ...(reason !== undefined ? { reason } : {}),
  };
}

async function tryCowClone(src: string, dst: string): Promise<boolean> {
  await fs.mkdir(path.dirname(dst), { recursive: true });
  let args: string[] | null = null;
  if (process.platform === "darwin") {
    args = ["-c", "-R", src, dst];
  } else if (process.platform === "linux") {
    args = ["--reflink=always", "-a", src, dst];
  }
  if (!args) return false;
  try {
    await execFileAsync("cp", args, { maxBuffer: DEFAULT_GIT_MAX_BUFFER });
    return true;
  } catch {
    await fs.rm(dst, { recursive: true, force: true });
    return false;
  }
}

async function executeSetupCommandInWorktree(
  host: WorktreeDepsHost,
  wtPath: string,
  setupCmd: string,
  signal?: AbortSignal,
): Promise<{ ok: true } | { ok: false; aborted: boolean; exitCode: number; output: string }> {
  const beforeStatus = parseStatusPorcelainZ(
    (
      await gitExec(wtPath, ["status", "--porcelain=v1", "-z", "-uall"], {
        allowFailure: true,
      })
    ).stdout,
  );
  const beforeUntracked = new Set(
    beforeStatus
      .filter((e) => e.indexStatus === "?" && e.worktreeStatus === "?")
      .map((e) => e.path),
  );

  const cmdRes = await runShellCommand(setupCmd, host.commandCwd(wtPath), {
    signal,
  });
  if (cmdRes.exitCode !== 0 || cmdRes.aborted) {
    return {
      ok: false,
      aborted: cmdRes.aborted,
      exitCode: cmdRes.exitCode,
      output: cmdRes.stderr.trim() || cmdRes.stdout.trim(),
    };
  }

  const afterStatus = parseStatusPorcelainZ(
    (
      await gitExec(wtPath, ["status", "--porcelain=v1", "-z", "-uall"], {
        allowFailure: true,
      })
    ).stdout,
  );
  const addedSynthetic: string[] = [];
  for (const entry of afterStatus) {
    if (
      entry.indexStatus === "?" &&
      entry.worktreeStatus === "?" &&
      !beforeUntracked.has(entry.path)
    ) {
      addedSynthetic.push(entry.path);
    }
  }
  const wtCandidateNms = await discoverCandidateNodeModulesRelPaths(
    wtPath,
    host.subdirPrefix,
    host.caseInsensitive,
  );
  for (const relNm of wtCandidateNms) {
    if (await pathExists(path.join(wtPath, relNm))) {
      addedSynthetic.push(relNm);
    }
  }
  host.recordSyntheticPaths(wtPath, addedSynthetic);
  return { ok: true };
}

export async function provisionWorktreeDeps(
  host: WorktreeDepsHost,
  wtPath: string,
  config: Pick<RunConfig, "worktreeSetupCommand" | "worktreeNodeModulesMode">,
  opts?: ProvisionDepsOptions,
): Promise<ProvisionDepsResult> {
  const { existingNodeModules: candidates, traps } =
    await collectRepoDepsContext(host, {
      baseCommit: opts?.baseCommit,
      targetSha: opts?.targetSha,
      taskOwnedPaths: opts?.taskOwnedPaths,
    });

  const setupCmd = config.worktreeSetupCommand?.trim();
  if (setupCmd) {
    const execRes = await executeSetupCommandInWorktree(
      host,
      wtPath,
      setupCmd,
      opts?.signal,
    );
    if (!execRes.ok) {
      throw new Error(
        `worktreeSetupCommand failed (exit ${execRes.exitCode}): ${execRes.output}`,
      );
    }
    return {
      strategy: "setup_command",
      syntheticPaths: host.getSyntheticPaths(wtPath),
      traps,
    };
  }

  const tryAutoLockfileSetup = async (): Promise<
    | { attempted: false }
    | { attempted: true; ok: true; command: string }
    | {
        attempted: true;
        ok: false;
        command: string;
        exitCode: number;
        output: string;
        attempts: Array<{ command: string; exitCode: number; output: string }>;
      }
  > => {
    if (config.worktreeNodeModulesMode === "setup_command") {
      return { attempted: false };
    }
    const cmdDir = host.commandCwd(wtPath);
    const candidatesToTry: LockfileOfflineSetup[] = [];
    const offline = await detectOfflineLockfileSetupCommand(cmdDir);
    if (offline) candidatesToTry.push(offline);
    if (config.worktreeNodeModulesMode === "auto") {
      const standard = await detectStandardLockfileSetupCommand(cmdDir);
      if (standard && standard.command !== offline?.command) {
        candidatesToTry.push(standard);
      }
    }
    if (candidatesToTry.length === 0) {
      return { attempted: false };
    }

    const attempts: Array<{ command: string; exitCode: number; output: string }> =
      [];
    for (const candidate of candidatesToTry) {
      const execRes = await executeSetupCommandInWorktree(
        host,
        wtPath,
        candidate.command,
        opts?.signal,
      );
      if (execRes.ok) {
        return { attempted: true, ok: true, command: candidate.command };
      }
      if (execRes.aborted) {
        throw new Error(
          `Auto-detected lockfile setup "${candidate.command}" aborted`,
        );
      }
      attempts.push({
        command: candidate.command,
        exitCode: execRes.exitCode,
        output: execRes.output,
      });
    }

    const first = attempts[0]!;
    return {
      attempted: true,
      ok: false,
      command: first.command,
      exitCode: first.exitCode,
      output: first.output,
      attempts,
    };
  };

  const trySymlinkCandidates = async (): Promise<ProvisionDepsResult | null> => {
    const linked: string[] = [];
    const newlyLinked: string[] = [];
    try {
      for (const relNm of candidates) {
        const src = path.join(host.repoRoot, relNm);
        const dst = path.join(wtPath, relNm);
        if ((await pathExists(dst)) && !opts?.forceSetup) {
          linked.push(relNm);
          continue;
        }
        if (opts?.forceSetup) {
          await fs.rm(dst, { recursive: true, force: true });
        }
        await fs.mkdir(path.dirname(dst), { recursive: true });
        await fs.symlink(src, dst, "dir");
        linked.push(relNm);
        newlyLinked.push(relNm);
      }
      host.recordSyntheticPaths(wtPath, linked);
      return {
        strategy: "symlink",
        syntheticPaths: host.getSyntheticPaths(wtPath),
        traps,
        warning:
          "Fell back to symlinking node_modules (Copy-on-Write unavailable); .cache is shared across worktrees.",
      };
    } catch {
      for (const prev of newlyLinked) {
        await fs.rm(path.join(wtPath, prev), { recursive: true, force: true });
      }
      return null;
    }
  };

  const resolveAutoSetupFallback = async (
    onFailure: (autoSuffix: string) => ProvisionDepsResult,
  ): Promise<ProvisionDepsResult> => {
    const autoRes = await tryAutoLockfileSetup();
    if (autoRes.attempted && autoRes.ok) {
      return {
        strategy: "setup_command",
        syntheticPaths: host.getSyntheticPaths(wtPath),
        traps,
      };
    }
    const autoSuffix =
      autoRes.attempted && !autoRes.ok
        ? ` ${autoRes.attempts
            .map(
              (a) =>
                `Auto-setup "${a.command}" failed (exit ${a.exitCode}): ${a.output || "no output"}.`,
            )
            .join(" ")}`
        : "";
    return onFailure(autoSuffix);
  };

  if (candidates.length === 0) {
    const wtNodeModulesPath = path.join(host.commandCwd(wtPath), "node_modules");
    if (!(await pathExists(wtNodeModulesPath))) {
      const autoRes = await tryAutoLockfileSetup();
      if (autoRes.attempted && autoRes.ok) {
        return {
          strategy: "setup_command",
          syntheticPaths: host.getSyntheticPaths(wtPath),
          traps,
        };
      }
      if (autoRes.attempted && !autoRes.ok) {
        return {
          strategy: "none",
          syntheticPaths: host.getSyntheticPaths(wtPath),
          traps,
          warning: `Auto-detected offline setup (${autoRes.command}) failed (exit ${autoRes.exitCode}): ${autoRes.output || "no output"}`,
        };
      }
    }
    return {
      strategy: "none",
      syntheticPaths: host.getSyntheticPaths(wtPath),
      traps,
    };
  }

  const blockReason = evaluateProvisioningBlockReason(
    config,
    candidates,
    traps,
  );
  if (blockReason) {
    return resolveAutoSetupFallback((autoSuffix) => ({
      strategy: "blocked",
      syntheticPaths: host.getSyntheticPaths(wtPath),
      traps,
      error: `${blockReason}.${autoSuffix} ${SETUP_RECOVERY_HINT}`,
    }));
  }

  if (
    config.worktreeNodeModulesMode === "auto" ||
    config.worktreeNodeModulesMode === "cow_clone"
  ) {
    const cloned: string[] = [];
    const newlyCloned: string[] = [];
    for (const relNm of candidates) {
      const src = path.join(host.repoRoot, relNm);
      const dst = path.join(wtPath, relNm);
      if ((await pathExists(dst)) && !opts?.forceSetup) {
        cloned.push(relNm);
        continue;
      }
      if (opts?.forceSetup) {
        await fs.rm(dst, { recursive: true, force: true });
      }
      const ok = await tryCowClone(src, dst);
      if (!ok) {
        for (const prev of newlyCloned) {
          await fs.rm(path.join(wtPath, prev), {
            recursive: true,
            force: true,
          });
        }
        // In auto mode (with no workspace/manifest trap), fall back seamlessly:
        // CoW -> symlink -> offline lockfile -> standard install.
        if (config.worktreeNodeModulesMode === "auto") {
          const symlinkRes = await trySymlinkCandidates();
          if (symlinkRes) {
            return symlinkRes;
          }
        }
        return resolveAutoSetupFallback((autoSuffix) => ({
          strategy: "blocked",
          syntheticPaths: host.getSyntheticPaths(wtPath),
          traps,
          error: `Copy-on-Write clone unavailable;${autoSuffix} ${SETUP_RECOVERY_HINT}`,
        }));
      }
      cloned.push(relNm);
      newlyCloned.push(relNm);
    }
    host.recordSyntheticPaths(wtPath, cloned);
    return {
      strategy: "cow_clone",
      syntheticPaths: host.getSyntheticPaths(wtPath),
      traps,
    };
  }

  // Explicit opt-in "symlink" mode
  const linked: string[] = [];
  for (const relNm of candidates) {
    const src = path.join(host.repoRoot, relNm);
    const dst = path.join(wtPath, relNm);
    if ((await pathExists(dst)) && !opts?.forceSetup) {
      linked.push(relNm);
      continue;
    }
    if (opts?.forceSetup) {
      await fs.rm(dst, { recursive: true, force: true });
    }
    await fs.mkdir(path.dirname(dst), { recursive: true });
    await fs.symlink(src, dst, "dir");
    linked.push(relNm);
  }
  host.recordSyntheticPaths(wtPath, linked);
  return {
    strategy: "symlink",
    syntheticPaths: host.getSyntheticPaths(wtPath),
    traps,
    warning:
      "Symlinking node_modules shares .cache across concurrent worktrees and risks mutating repoRoot/node_modules.",
  };
}

export async function isPreservableVerifyCachePath(
  caseInsensitive: boolean,
  wtPath: string,
  candidatePath: string,
  protectedPaths: readonly string[],
): Promise<{ valid: boolean; error?: string }> {
  const grammar = validatePreserveVerifyCachePath(
    candidatePath,
    protectedPaths,
    { caseInsensitive },
  );
  if (!grammar.valid) {
    return grammar;
  }

  const trackedRes = await gitExec(wtPath, ["ls-files", "--", candidatePath], {
    allowFailure: true,
  });
  if (trackedRes.code !== 0 || trackedRes.stdout.trim().length > 0) {
    return {
      valid: false,
      error: `preserveVerifyCachePath "${candidatePath}" is tracked by Git`,
    };
  }

  const ignFile = await gitExec(
    wtPath,
    ["check-ignore", "-q", "--", candidatePath],
    { allowFailure: true },
  );
  if (ignFile.code === 0) {
    return { valid: true };
  }
  const ignDir = await gitExec(
    wtPath,
    ["check-ignore", "-q", "--", `${candidatePath}/`],
    { allowFailure: true },
  );
  if (ignDir.code === 0) {
    return { valid: true };
  }
  return {
    valid: false,
    error: `preserveVerifyCachePath "${candidatePath}" is not ignored by Git (.gitignore)`,
  };
}

export async function resetVerifyWorktree(
  host: WorktreeDepsHost,
  runId: string,
  targetSha: string,
  config: Pick<RunConfig, "preserveVerifyCachePaths" | "protectedPaths">,
  opts?: ResetVerifyWorktreeOptions,
): Promise<string> {
  assertValidId(runId, "runId");
  const verifyPath = host.verifyWorktreePath(runId);

  let prevHead: string | null = null;
  if (await host.isValidWorktree(verifyPath)) {
    const headRes = await gitExec(verifyPath, ["rev-parse", "HEAD"], {
      allowFailure: true,
    });
    if (headRes.code === 0) {
      prevHead = headRes.stdout.trim();
    }
  }

  await host.ensureVerifyWorktree(runId, targetSha);
  const resolvedTarget = (
    await gitExec(verifyPath, ["rev-parse", "HEAD"])
  ).stdout.trim();

  let manifestsChanged = opts?.manifestsChanged === true;
  if (!manifestsChanged && prevHead && prevHead !== resolvedTarget) {
    manifestsChanged = await hasDependencyManifestDivergence(
      host.repoRoot,
      host.caseInsensitive,
      prevHead,
      resolvedTarget,
    );
  }
  if (
    !manifestsChanged &&
    opts?.baseCommit &&
    opts.baseCommit !== resolvedTarget
  ) {
    manifestsChanged = await hasDependencyManifestDivergence(
      host.repoRoot,
      host.caseInsensitive,
      opts.baseCommit,
      resolvedTarget,
    );
  }

  const excludeSet = new Set<string>();
  const nmRelPaths = await discoverCandidateNodeModulesRelPaths(
    verifyPath,
    host.subdirPrefix,
    host.caseInsensitive,
  );

  if (!manifestsChanged) {
    const syntheticSet = new Set(host.getSyntheticPaths(verifyPath));
    for (const relNm of nmRelPaths) {
      if (await pathExists(path.join(verifyPath, relNm))) {
        const tracked = await gitExec(verifyPath, ["ls-files", "--", relNm], {
          allowFailure: true,
        });
        if (tracked.code === 0 && tracked.stdout.trim().length === 0) {
          const isSynthetic = matchesSyntheticPath(
            relNm,
            syntheticSet,
            host.caseInsensitive,
          );
          let isIgnored = false;
          if (!isSynthetic) {
            const ign = await gitExec(
              verifyPath,
              ["check-ignore", "-q", "--", relNm],
              { allowFailure: true },
            );
            isIgnored = ign.code === 0;
          }
          if (isSynthetic || isIgnored) {
            excludeSet.add(relNm);
          }
        }
      }
    }
  } else {
    host.deleteSyntheticPaths(verifyPath, nmRelPaths);
  }

  for (const cachePath of config.preserveVerifyCachePaths ?? []) {
    const check = await isPreservableVerifyCachePath(
      host.caseInsensitive,
      verifyPath,
      cachePath,
      config.protectedPaths,
    );
    if (check.valid) {
      excludeSet.add(normalizePosixRelPath(cachePath));
    }
  }

  const cleanArgs = ["clean", "-fdx"];
  for (const excl of excludeSet) {
    cleanArgs.push("-e", `/${excl}`);
  }
  await gitExec(verifyPath, cleanArgs);

  return verifyPath;
}
