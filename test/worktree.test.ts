import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { DEFAULT_PROTECTED_PATHS, resolveRunConfig } from "../src/config.ts";
import { buildCleanGitEnv } from "../src/io.ts";
import {
  LOCKFILE_OFFLINE_SETUP_TABLE,
  LOCKFILE_STANDARD_SETUP_TABLE,
  detectOfflineLockfileSetupCommand,
  detectStandardLockfileSetupCommand,
} from "../src/worktree/deps.ts";
import {
  WorktreeManager,
  applyIntegration,
  attemptRef,
  integrationBranch,
  integrationRef,
  parseRawDiffZ,
  resolveWorktreeCacheRoot,
  taskBranch,
  taskRef,
} from "../src/worktree.ts";
import { parseDiffNumstatZ } from "../src/worktree/manager.ts";

const execFileAsync = promisify(execFile);

async function git(
  cwd: string,
  args: string[],
  env?: NodeJS.ProcessEnv,
): Promise<string> {
  const cleanEnv: NodeJS.ProcessEnv = { ...process.env, ...env };
  delete cleanEnv.GIT_DIR;
  delete cleanEnv.GIT_WORK_TREE;
  delete cleanEnv.GIT_INDEX_FILE;
  delete cleanEnv.GIT_COMMON_DIR;
  cleanEnv.GIT_TERMINAL_PROMPT = "0";
  const { stdout } = await execFileAsync("git", args, {
    cwd,
    encoding: "utf8",
    env: cleanEnv,
  });
  return stdout;
}

interface TempRepo {
  root: string;
  cacheRoot: string;
  baseCommit: string;
  cleanup: () => Promise<void>;
}

async function createTempRepo(
  initialFiles: Record<string, string> = {
    "README.md": "# demo\n",
    "src/a.ts": "export const a = 1;\n",
    "src/b.ts": "export const b = 2;\n",
    "other/secret.ts": "export const secret = 42;\n",
  },
): Promise<TempRepo> {
  const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-troop-wt-test-"));
  const root = path.join(baseDir, "repo");
  const cacheRoot = path.join(baseDir, "cache");
  await fs.mkdir(root, { recursive: true });
  await fs.mkdir(cacheRoot, { recursive: true });

  await git(root, ["init", "-b", "main"]);
  await git(root, ["config", "user.name", "Test Author"]);
  await git(root, ["config", "user.email", "test@example.com"]);
  await git(root, ["config", "commit.gpgsign", "false"]);

  for (const [rel, content] of Object.entries(initialFiles)) {
    const full = path.join(root, rel);
    await fs.mkdir(path.dirname(full), { recursive: true });
    await fs.writeFile(full, content, "utf8");
  }
  await git(root, ["add", "-A"]);
  await git(root, ["commit", "-m", "initial commit"]);
  const baseCommit = (await git(root, ["rev-parse", "HEAD"])).trim();

  return {
    root: await fs.realpath(root),
    cacheRoot: await fs.realpath(cacheRoot),
    baseCommit,
    cleanup: async () => {
      await fs.rm(baseDir, { recursive: true, force: true });
    },
  };
}

describe("Worktree ref & cache root helpers", () => {
  it("formats canonical ref names and validates IDs", () => {
    assert.equal(integrationBranch("run-1"), "troop/run-1/integration");
    assert.equal(integrationRef("run-1"), "refs/heads/troop/run-1/integration");
    assert.equal(taskBranch("run-1", "t1"), "troop/run-1/tasks/t1");
    assert.equal(taskRef("run-1", "t1"), "refs/heads/troop/run-1/tasks/t1");
    assert.equal(
      attemptRef("run-1", "t1", 2),
      "refs/troop/run-1/attempts/t1/2",
    );

    assert.throws(() => integrationRef("BadUpper"));
    assert.throws(() => taskBranch("run-1", "bad/slash"));
    assert.throws(() => attemptRef("run-1", "t1", 0));
    assert.throws(() => attemptRef("run-1", "t1", 1.5));
  });

  it("resolves persistent cache root per env & platform", () => {
    assert.equal(
      resolveWorktreeCacheRoot(
        { PI_TROOP_WORKTREE_ROOT: "/custom/worktrees" },
        "darwin",
        "/Users/alice",
      ),
      path.resolve("/custom/worktrees"),
    );
    assert.equal(
      resolveWorktreeCacheRoot({}, "darwin", "/Users/alice"),
      path.join("/Users/alice", "Library", "Caches", "pi-troop", "worktrees"),
    );
    assert.equal(
      resolveWorktreeCacheRoot(
        { XDG_CACHE_HOME: "/var/cache/alice" },
        "linux",
        "/home/alice",
      ),
      path.join("/var/cache/alice", "pi-troop", "worktrees"),
    );
    assert.equal(
      resolveWorktreeCacheRoot({}, "linux", "/home/alice"),
      path.join("/home/alice", ".cache", "pi-troop", "worktrees"),
    );
  });

  it("parses git diff --raw -z output cleanly", () => {
    const sample =
      ":100644 100644 aaaaaaa bbbbbbb M\0src/a.ts\0" +
      ":000000 100644 0000000 ccccccc A\0src/dir with space/new.ts\0" +
      ":100644 000000 ddddddd 0000000 D\0other/old.ts\0";
    const parsed = parseRawDiffZ(sample);
    assert.deepEqual(parsed, [
      {
        oldMode: "100644",
        newMode: "100644",
        oldSha: "aaaaaaa",
        newSha: "bbbbbbb",
        status: "M",
        path: "src/a.ts",
      },
      {
        oldMode: "000000",
        newMode: "100644",
        oldSha: "0000000",
        newSha: "ccccccc",
        status: "A",
        path: "src/dir with space/new.ts",
      },
      {
        oldMode: "100644",
        newMode: "000000",
        oldSha: "ddddddd",
        newSha: "0000000",
        status: "D",
        path: "other/old.ts",
      },
    ]);
  });
});

describe("WorktreeManager repo setup, exclude, scout parity & lifecycle", () => {
  it("resolves monorepo subdirPrefix, idempotently updates .git/info/exclude, and isolates binding path", async () => {
    const repo = await createTempRepo({
      "README.md": "# monorepo\n",
      "packages/app/index.ts": "export const x = 1;\n",
    });
    try {
      const subCwd = path.join(repo.root, "packages", "app");
      const wm = await WorktreeManager.create(subCwd, {
        cacheRoot: repo.cacheRoot,
      });

      assert.equal(wm.repoRoot, repo.root);
      assert.equal(wm.subdirPrefix, "packages/app");
      assert.equal(wm.headCommit, repo.baseCommit);

      const excludePath = await wm.ensureGitExclude();
      await wm.ensureGitExclude(); // idempotent
      const excludeContent = await fs.readFile(excludePath, "utf8");
      const matches = excludeContent
        .split(/\r?\n/)
        .filter((line) => line.trim() === ".pi/troop/");
      assert.equal(matches.length, 1);

      // Files under .pi/troop/ are ignored by git status
      await fs.mkdir(path.join(repo.root, ".pi", "troop", "r1"), {
        recursive: true,
      });
      await fs.writeFile(
        path.join(repo.root, ".pi", "troop", "r1", "state.sqlite"),
        "dummy",
      );
      assert.equal((await git(repo.root, ["status", "--porcelain"])).trim(), "");

      // Binding path lives inside worktree gitdir, leaving working tree clean
      const wtPath = await wm.ensureWorkerWorktree("r1", "t1", repo.baseCommit);
      assert.equal(wm.commandCwd(wtPath), path.join(wtPath, "packages/app"));
      const bindingGitDir = await wm.getWorktreeGitDir(wtPath);
      const bindingPath = await wm.getWorktreeBindingPath(wtPath);
      assert.equal(bindingPath, path.join(bindingGitDir, "pi-troop-binding.json"));
      assert.ok(bindingPath.startsWith(wm.gitCommonDir));
      await fs.writeFile(bindingPath, JSON.stringify({ runId: "r1" }), "utf8");
      assert.equal((await git(wtPath, ["status", "--porcelain"])).trim(), "");

      await wm.cleanupRunWorktrees("r1", true);
    } finally {
      await repo.cleanup();
    }
  });

  it("maintains scout worktree parity at baseCommit despite dirty ctx.cwd", async () => {
    const repo = await createTempRepo();
    try {
      const wm = await WorktreeManager.create(repo.root, {
        cacheRoot: repo.cacheRoot,
      });

      // Dirty ctx.cwd heavily
      await fs.writeFile(path.join(repo.root, "src/a.ts"), "DIRTY LOCAL EDIT\n");
      await fs.writeFile(path.join(repo.root, "untracked-wip.txt"), "wip\n");

      await wm.initIntegrationBranch("r-scout", repo.baseCommit);
      assert.equal(
        await wm.resolveRef(integrationRef("r-scout")),
        repo.baseCommit,
      );
      // ctx.cwd stays on main and still has user WIP
      assert.equal(
        (await git(repo.root, ["symbolic-ref", "--short", "HEAD"])).trim(),
        "main",
      );

      await wm.cleanupRunWorktrees("r-scout", true);
    } finally {
      await repo.cleanup();
    }
  });

  it("rolls back worker worktrees cleanly and advances only zero-commit worktrees", async () => {
    const repo = await createTempRepo();
    try {
      const wm = await WorktreeManager.create(repo.root, {
        cacheRoot: repo.cacheRoot,
      });
      await wm.initIntegrationBranch("r-life", repo.baseCommit);

      const wt = await wm.ensureWorkerWorktree("r-life", "t1", repo.baseCommit);
      // Detach HEAD, add untracked + synthetic files, dirty tracked file
      await git(wt, ["checkout", "--detach", repo.baseCommit]);
      await fs.writeFile(path.join(wt, "src/a.ts"), "corrupted\n");
      await fs.writeFile(path.join(wt, "junk.tmp"), "junk\n");
      await fs.mkdir(path.join(wt, "synth"), { recursive: true });
      await fs.writeFile(path.join(wt, "synth/file.txt"), "s\n");
      wm.recordSyntheticPaths(wt, ["synth"]);

      await wm.rollbackWorkerWorktree("r-life", "t1", repo.baseCommit);
      assert.equal(
        (await git(wt, ["symbolic-ref", "-q", "HEAD"])).trim(),
        taskRef("r-life", "t1"),
      );
      assert.equal((await git(wt, ["status", "--porcelain"])).trim(), "");
      assert.deepEqual(wm.getSyntheticPaths(wt), []);
      await assert.rejects(fs.stat(path.join(wt, "synth")));
      await assert.rejects(fs.stat(path.join(wt, "junk.tmp")));

      // Advance integration by 1 commit on a temporary verify worktree
      const verifyWt = await wm.ensureVerifyWorktree("r-life", repo.baseCommit);
      await fs.writeFile(path.join(verifyWt, "README.md"), "# updated\n");
      await git(verifyWt, ["add", "README.md"]);
      await git(verifyWt, ["commit", "-m", "advance integration"]);
      const newIntSha = (await git(verifyWt, ["rev-parse", "HEAD"])).trim();
      const cas = await wm.advanceIntegrationRefCas(
        "r-life",
        newIntSha,
        repo.baseCommit,
      );
      assert.equal(cas.ok, true);

      // Clean zero-commit worker advances to newIntSha
      const adv1 = await wm.advanceCleanWorkerWorktree(
        "r-life",
        "t1",
        repo.baseCommit,
        newIntSha,
      );
      assert.equal(adv1.advanced, true);
      assert.equal(adv1.headSha, newIntSha);
      assert.equal((await git(wt, ["rev-parse", "HEAD"])).trim(), newIntSha);

      // Worker with an unmerged commit must NOT be advanced
      await fs.writeFile(path.join(wt, "src/a.ts"), "export const a = 99;\n");
      await git(wt, ["add", "src/a.ts"]);
      await git(wt, ["commit", "-m", "worker commit"]);
      const workerSha = (await git(wt, ["rev-parse", "HEAD"])).trim();

      // Advance integration again
      await fs.writeFile(path.join(verifyWt, "README.md"), "# updated 2\n");
      await git(verifyWt, ["add", "README.md"]);
      await git(verifyWt, ["commit", "-m", "advance integration 2"]);
      const newIntSha2 = (await git(verifyWt, ["rev-parse", "HEAD"])).trim();

      const adv2 = await wm.advanceCleanWorkerWorktree(
        "r-life",
        "t1",
        newIntSha,
        newIntSha2,
      );
      assert.equal(adv2.advanced, false);
      assert.equal(adv2.headSha, workerSha);

      // Simulate lingering conflicted merge inside worker worktree and verify unified rollback aborts it
      await git(wt, ["checkout", "-B", "side-conflict", newIntSha]);
      await fs.writeFile(path.join(wt, "src/a.ts"), "export const a = 500;\n");
      await git(wt, ["add", "src/a.ts"]);
      await git(wt, ["commit", "-m", "side commit"]);
      await git(wt, ["checkout", taskBranch("r-life", "t1")]);
      await assert.rejects(git(wt, ["merge", "side-conflict"]));
      await wm.rollbackWorkerWorktree("r-life", "t1", newIntSha2);
      assert.equal(
        (await git(wt, ["symbolic-ref", "-q", "HEAD"])).trim(),
        taskRef("r-life", "t1"),
      );
      assert.equal((await git(wt, ["rev-parse", "HEAD"])).trim(), newIntSha2);
      assert.equal((await git(wt, ["status", "--porcelain"])).trim(), "");

      await wm.cleanupRunWorktrees("r-life", true);
      assert.equal(await wm.resolveRef(integrationRef("r-life")), null);
      assert.equal(await wm.resolveRef(taskRef("r-life", "t1")), null);
    } finally {
      await repo.cleanup();
    }
  });
});

describe("Step 0: snapshotWorkerWorktree", () => {
  it("enforces HEAD branch attachment and attemptBaseSha ancestor check", async () => {
    const repo = await createTempRepo();
    try {
      const wm = await WorktreeManager.create(repo.root, {
        cacheRoot: repo.cacheRoot,
      });
      await wm.initIntegrationBranch("r-s0", repo.baseCommit);
      const wt = await wm.ensureWorkerWorktree("r-s0", "t1", repo.baseCommit);

      // Detached HEAD -> wrong_branch
      await git(wt, ["checkout", "--detach", repo.baseCommit]);
      const detachedRes = await wm.snapshotWorkerWorktree({
        runId: "r-s0",
        taskId: "t1",
        attemptBaseSha: repo.baseCommit,
        expectedIntegrationSha: repo.baseCommit,
      });
      assert.equal(detachedRes.ok, false);
      if (!detachedRes.ok) {
        assert.equal(detachedRes.outcome, "worker_error");
        assert.equal(detachedRes.reason, "wrong_branch");
      }

      // Wrong branch -> wrong_branch
      await git(wt, ["checkout", "-b", "rogue-branch", repo.baseCommit]);
      const wrongBranchRes = await wm.snapshotWorkerWorktree({
        runId: "r-s0",
        taskId: "t1",
        attemptBaseSha: repo.baseCommit,
        expectedIntegrationSha: repo.baseCommit,
      });
      assert.equal(wrongBranchRes.ok, false);
      if (!wrongBranchRes.ok) {
        assert.equal(wrongBranchRes.reason, "wrong_branch");
      }

      // Restore correct branch, commit, then amend/rewrite pre-attemptBaseSha history -> history_rewritten
      await wm.rollbackWorkerWorktree("r-s0", "t1", repo.baseCommit);
      await fs.writeFile(path.join(wt, "src/a.ts"), "export const a = 2;\n");
      await git(wt, ["add", "src/a.ts"]);
      await git(wt, ["commit", "-m", "base attempt commit"]);
      const attemptBaseSha = (await git(wt, ["rev-parse", "HEAD"])).trim();

      // Worker rewrites history by resetting back to repo.baseCommit
      await git(wt, ["reset", "--hard", repo.baseCommit]);
      const rewrittenRes = await wm.snapshotWorkerWorktree({
        runId: "r-s0",
        taskId: "t1",
        attemptBaseSha,
        expectedIntegrationSha: repo.baseCommit,
      });
      assert.equal(rewrittenRes.ok, false);
      if (!rewrittenRes.ok) {
        assert.equal(rewrittenRes.outcome, "worker_error");
        assert.equal(rewrittenRes.reason, "history_rewritten");
      }

      await wm.cleanupRunWorktrees("r-s0", true);
    } finally {
      await repo.cleanup();
    }
  });

  it("auto-commits dirty changes bypassing hooks/gpg with fallback identity and excludes syntheticPaths", async () => {
    const repo = await createTempRepo();
    const prevGlobal = process.env.GIT_CONFIG_GLOBAL;
    const prevNoSys = process.env.GIT_CONFIG_NOSYSTEM;
    try {
      // Remove local identity, enable gpgsign, and install failing pre-commit hook
      await git(repo.root, ["config", "--unset", "user.name"]);
      await git(repo.root, ["config", "--unset", "user.email"]);
      await git(repo.root, ["config", "commit.gpgsign", "true"]);
      const hookPath = path.join(repo.root, ".git", "hooks", "pre-commit");
      await fs.mkdir(path.dirname(hookPath), { recursive: true });
      await fs.writeFile(hookPath, "#!/bin/sh\nexit 1\n", { mode: 0o755 });

      process.env.GIT_CONFIG_GLOBAL = "/dev/null";
      process.env.GIT_CONFIG_NOSYSTEM = "1";

      const wm = await WorktreeManager.create(repo.root, {
        cacheRoot: repo.cacheRoot,
      });
      await wm.initIntegrationBranch("r-snap", repo.baseCommit);
      const wt = await wm.ensureWorkerWorktree("r-snap", "t1", repo.baseCommit);

      // Add untracked non-ignored synthetic node_modules directory
      await fs.mkdir(path.join(wt, "node_modules", "pkg"), { recursive: true });
      await fs.writeFile(
        path.join(wt, "node_modules", "pkg", "index.js"),
        "module.exports = 1;\n",
      );
      wm.recordSyntheticPaths(wt, ["node_modules"]);

      // Only synthetic path exists -> not dirty, hasDiff === false
      const cleanSnap = await wm.snapshotWorkerWorktree({
        runId: "r-snap",
        taskId: "t1",
        attemptBaseSha: repo.baseCommit,
        expectedIntegrationSha: repo.baseCommit,
      });
      assert.equal(cleanSnap.ok, true);
      if (cleanSnap.ok) {
        assert.equal(cleanSnap.autoCommitted, false);
        assert.equal(cleanSnap.hasDiff, false);
        assert.equal(cleanSnap.workerHeadSha, repo.baseCommit);
      }

      // Now edit real file; snapshot should auto-commit with fallback identity without staging node_modules
      await fs.writeFile(path.join(wt, "src/a.ts"), "export const a = 42;\n");
      const dirtySnap = await wm.snapshotWorkerWorktree({
        runId: "r-snap",
        taskId: "t1",
        attemptBaseSha: repo.baseCommit,
        expectedIntegrationSha: repo.baseCommit,
      });
      assert.equal(dirtySnap.ok, true);
      if (dirtySnap.ok) {
        assert.equal(dirtySnap.autoCommitted, true);
        assert.equal(dirtySnap.hasDiff, true);
        assert.equal(dirtySnap.mergeBaseSha, repo.baseCommit);
        assert.notEqual(dirtySnap.workerHeadSha, repo.baseCommit);

        const author = (
          await git(wt, ["log", "-1", "--format=%an <%ae>", dirtySnap.workerHeadSha])
        ).trim();
        assert.equal(author, "pi-troop <pi-troop@local>");

        const filesInCommit = (
          await git(wt, [
            "diff-tree",
            "--no-commit-id",
            "--name-only",
            "-r",
            dirtySnap.workerHeadSha,
          ])
        )
          .trim()
          .split("\n");
        assert.deepEqual(filesInCommit, ["src/a.ts"]);
      }

      // Synthetic node_modules still preserved on disk
      assert.ok(await fs.stat(path.join(wt, "node_modules/pkg/index.js")));

      // No-op retry guard triggers if unchanged against same integration + contractVersion
      const noop = await wm.snapshotWorkerWorktree({
        runId: "r-snap",
        taskId: "t1",
        attemptBaseSha: dirtySnap.ok ? dirtySnap.workerHeadSha : repo.baseCommit,
        expectedIntegrationSha: repo.baseCommit,
        contractVersion: 1,
        lastFailedAttempt: {
          verifiedIntegrationSha: repo.baseCommit,
          contractVersion: 1,
        },
      });
      assert.equal(noop.ok, false);
      if (!noop.ok) {
        assert.equal(noop.reason, "noop_retry");
      }

      await wm.cleanupRunWorktrees("r-snap", true);
    } finally {
      if (prevGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
      else process.env.GIT_CONFIG_GLOBAL = prevGlobal;
      if (prevNoSys === undefined) delete process.env.GIT_CONFIG_NOSYSTEM;
      else process.env.GIT_CONFIG_NOSYSTEM = prevNoSys;
      await repo.cleanup();
    }
  });
});

describe("Step 1: checkScope, attempt ref pinning & in-scope pre-restoration", () => {
  it("catches rename decomposition, protected paths, symlink escapes, and submodules while allowing valid in-repo symlinks", async () => {
    const repo = await createTempRepo();
    try {
      const wm = await WorktreeManager.create(repo.root, {
        cacheRoot: repo.cacheRoot,
      });
      await wm.initIntegrationBranch("r-s1", repo.baseCommit);
      const wt = await wm.ensureWorkerWorktree("r-s1", "t1", repo.baseCommit);

      // 1. Rename decomposition: git mv other/secret.ts src/moved.ts
      await git(wt, ["mv", "other/secret.ts", "src/moved.ts"]);
      await git(wt, ["commit", "-m", "sneaky rename"]);
      const renameSha = (await git(wt, ["rev-parse", "HEAD"])).trim();
      const renameScope = await wm.checkScope(
        repo.baseCommit,
        renameSha,
        ["src/**"],
        DEFAULT_PROTECTED_PATHS,
      );
      assert.equal(renameScope.ok, false);
      assert.ok(
        renameScope.violations.some(
          (v) => v.path === "other/secret.ts" && v.reason === "out_of_scope",
        ),
      );
      assert.ok(
        renameScope.inScopeEntries.some(
          (e) => e.path === "src/moved.ts" && e.status === "A",
        ),
      );

      // 2. Symlink escapes & protected targets vs valid in-repo symlink
      await wm.rollbackWorkerWorktree("r-s1", "t1", repo.baseCommit);
      await fs.symlink("/etc/passwd", path.join(wt, "src/abs-escape"));
      await fs.symlink("../../outside", path.join(wt, "src/rel-escape"));
      await fs.symlink("../.git/config", path.join(wt, "src/prot-target"));
      await fs.symlink("./a.ts", path.join(wt, "src/good-link"));
      await git(wt, ["add", "-A"]);
      await git(wt, ["commit", "-m", "symlinks"]);
      const symSha = (await git(wt, ["rev-parse", "HEAD"])).trim();
      const symScope = await wm.checkScope(
        repo.baseCommit,
        symSha,
        ["src/**"],
        DEFAULT_PROTECTED_PATHS,
      );
      assert.equal(symScope.ok, false);
      assert.ok(
        symScope.violations.some(
          (v) => v.path === "src/abs-escape" && v.reason === "symlink_escape",
        ),
      );
      assert.ok(
        symScope.violations.some(
          (v) => v.path === "src/rel-escape" && v.reason === "symlink_escape",
        ),
      );
      assert.ok(
        symScope.violations.some(
          (v) =>
            v.path === "src/prot-target" && v.reason === "symlink_protected",
        ),
      );
      assert.ok(
        symScope.inScopeEntries.some(
          (e) => e.path === "src/good-link" && e.status === "A",
        ),
      );

      // 3. Submodule (mode 160000) rejection even inside ownedPaths
      await wm.rollbackWorkerWorktree("r-s1", "t1", repo.baseCommit);
      await git(wt, [
        "update-index",
        "--add",
        "--cacheinfo",
        `160000,${repo.baseCommit},src/submod`,
      ]);
      await git(wt, ["commit", "-m", "add submodule gitlink"]);
      const subSha = (await git(wt, ["rev-parse", "HEAD"])).trim();
      const subScope = await wm.checkScope(
        repo.baseCommit,
        subSha,
        ["src/**"],
        DEFAULT_PROTECTED_PATHS,
      );
      assert.equal(subScope.ok, false);
      assert.equal(subScope.violations.length, 1);
      assert.equal(subScope.violations[0].reason, "submodule");
      assert.equal(subScope.violations[0].path, "src/submod");

      // 4. Protected path rejection even if ownedPaths hypothetically included it
      //    (.githooks/**, .husky/**, .pi/**, .git/** stay protected; .github/workflows/** & .gitignore are editable by default)
      await wm.rollbackWorkerWorktree("r-s1", "t1", repo.baseCommit);
      await fs.mkdir(path.join(wt, ".githooks"), { recursive: true });
      await fs.writeFile(path.join(wt, ".githooks/pre-commit"), "#!/bin/sh\n");
      await git(wt, ["add", ".githooks/pre-commit"]);
      await git(wt, ["commit", "-m", "edit githooks"]);
      const protSha = (await git(wt, ["rev-parse", "HEAD"])).trim();
      const protScope = await wm.checkScope(
        repo.baseCommit,
        protSha,
        [".githooks/pre-commit"],
        DEFAULT_PROTECTED_PATHS,
      );
      assert.equal(protScope.ok, false);
      assert.equal(protScope.violations[0].reason, "protected_path");

      await wm.rollbackWorkerWorktree("r-s1", "t1", repo.baseCommit);
      await fs.mkdir(path.join(wt, ".github/workflows"), { recursive: true });
      await fs.writeFile(path.join(wt, ".github/workflows/ci.yml"), "name: CI\n");
      await fs.writeFile(path.join(wt, ".gitignore"), "*.log\n");
      await git(wt, ["add", ".github/workflows/ci.yml", ".gitignore"]);
      await git(wt, ["commit", "-m", "edit workflow and gitignore"]);
      const editableSha = (await git(wt, ["rev-parse", "HEAD"])).trim();
      const editableScope = await wm.checkScope(
        repo.baseCommit,
        editableSha,
        [".github/workflows/ci.yml", ".gitignore"],
        DEFAULT_PROTECTED_PATHS,
      );
      assert.equal(editableScope.ok, true);
      assert.equal(editableScope.violations.length, 0);
      assert.equal(editableScope.inScopeEntries.length, 2);

      await wm.cleanupRunWorktrees("r-s1", true);
    } finally {
      await repo.cleanup();
    }
  });

  it("pins attempt ref on scope_violation and pre-restores validated in-scope A/M/D edits uncommitted", async () => {
    const repo = await createTempRepo();
    try {
      const wm = await WorktreeManager.create(repo.root, {
        cacheRoot: repo.cacheRoot,
      });
      await wm.initIntegrationBranch("r-restore", repo.baseCommit);
      const wt = await wm.ensureWorkerWorktree(
        "r-restore",
        "t1",
        repo.baseCommit,
      );

      // Worker makes in-scope A, M, D edits AND an out-of-scope edit
      await fs.writeFile(path.join(wt, "src/new.ts"), "export const n = 3;\n");
      await fs.writeFile(path.join(wt, "src/a.ts"), "export const a = 100;\n");
      await fs.rm(path.join(wt, "src/b.ts"));
      await fs.writeFile(
        path.join(wt, "other/secret.ts"),
        "export const secret = 999;\n",
      );
      await git(wt, ["add", "-A"]);
      await git(wt, ["commit", "-m", "mixed in-scope and out-of-scope"]);
      const badSha = (await git(wt, ["rev-parse", "HEAD"])).trim();

      const scope = await wm.checkScope(
        repo.baseCommit,
        badSha,
        ["src/**"],
        DEFAULT_PROTECTED_PATHS,
      );
      assert.equal(scope.ok, false);
      assert.equal(scope.violations.length, 1);
      assert.equal(scope.violations[0].path, "other/secret.ts");
      assert.equal(scope.inScopeEntries.length, 3);

      // Pin attempt ref and rollback worker worktree
      const pinnedRef = await wm.pinAttemptRef("r-restore", "t1", 1, badSha);
      assert.equal(pinnedRef, attemptRef("r-restore", "t1", 1));
      assert.equal(await wm.resolveRef(pinnedRef), badSha);

      await wm.rollbackWorkerWorktree("r-restore", "t1", repo.baseCommit);

      // Pre-restore validated in-scope A/M/D edits
      const restoreRes = await wm.restoreInScopeEdits(
        wt,
        repo.baseCommit,
        pinnedRef,
        scope.inScopeEntries,
      );
      assert.equal(restoreRes.restored, true);
      assert.equal(restoreRes.restoredPaths.length, 3);

      // HEAD & index remain cleanly at attemptBaseSha
      assert.equal((await git(wt, ["rev-parse", "HEAD"])).trim(), repo.baseCommit);
      const stagedDiff = (await git(wt, ["diff", "--cached"])).trim();
      assert.equal(stagedDiff, "");

      // In-scope A/M/D edits are restored in working tree
      assert.equal(
        await fs.readFile(path.join(wt, "src/new.ts"), "utf8"),
        "export const n = 3;\n",
      );
      assert.equal(
        await fs.readFile(path.join(wt, "src/a.ts"), "utf8"),
        "export const a = 100;\n",
      );
      await assert.rejects(fs.stat(path.join(wt, "src/b.ts")));
      // Out-of-scope edit was NOT restored
      assert.equal(
        await fs.readFile(path.join(wt, "other/secret.ts"), "utf8"),
        "export const secret = 42;\n",
      );

      // Clean fallback on invalid ref leaves working tree clean at attemptBaseSha
      await wm.rollbackWorkerWorktree("r-restore", "t1", repo.baseCommit);
      const fallbackRes = await wm.restoreInScopeEdits(
        wt,
        repo.baseCommit,
        "refs/troop/r-restore/attempts/t1/999",
        scope.inScopeEntries,
      );
      assert.equal(fallbackRes.restored, false);
      assert.equal((await git(wt, ["status", "--porcelain"])).trim(), "");

      const prunedCount = await wm.pruneTaskAttemptRefs("r-restore", "t1");
      assert.equal(prunedCount, 1);
      assert.equal(await wm.resolveRef(pinnedRef), null);

      await wm.cleanupRunWorktrees("r-restore", true);
    } finally {
      await repo.cleanup();
    }
  });
});

describe("Step 2, Step 3, <verifyWt> cache preservation & Step 5 CAS", () => {
  it("runs clean squash merge, captures 3-way conflict, detects empty squash, and enforces CAS update-ref", async () => {
    const repo = await createTempRepo();
    try {
      const wm = await WorktreeManager.create(repo.root, {
        cacheRoot: repo.cacheRoot,
      });
      const config = resolveRunConfig();
      await wm.initIntegrationBranch("r-s2", repo.baseCommit);

      // Task 1: clean squash merge
      const wt1 = await wm.ensureWorkerWorktree("r-s2", "t1", repo.baseCommit);
      await fs.writeFile(path.join(wt1, "src/a.ts"), "export const a = 10;\n");
      await git(wt1, ["add", "src/a.ts"]);
      await git(wt1, ["commit", "-m", "t1 step 1"]);
      await fs.writeFile(path.join(wt1, "src/a.ts"), "export const a = 11;\n");
      await git(wt1, ["add", "src/a.ts"]);
      await git(wt1, ["commit", "-m", "t1 step 2"]);
      const t1Head = (await git(wt1, ["rev-parse", "HEAD"])).trim();

      const cand1 = await wm.createCandidateCommit({
        runId: "r-s2",
        taskId: "t1",
        workerHeadSha: t1Head,
        expectedIntegrationSha: repo.baseCommit,
        ownedPaths: ["src/a.ts"],
        protectedPaths: config.protectedPaths,
        config,
        baseCommit: repo.baseCommit,
      });
      assert.equal(cand1.status, "ok");
      if (cand1.status !== "ok") throw new Error("expected ok");
      assert.ok(cand1.diffText.includes("export const a = 11;"));

      // Step 5 CAS fails with stale expected SHA
      const badCas = await wm.advanceIntegrationRefCas(
        "r-s2",
        cand1.candidateCommitSha,
        "0".repeat(40),
      );
      assert.equal(badCas.ok, false);

      // Step 5 CAS succeeds with matching expected SHA
      const goodCas = await wm.advanceIntegrationRefCas(
        "r-s2",
        cand1.candidateCommitSha,
        repo.baseCommit,
      );
      assert.equal(goodCas.ok, true);
      assert.equal(
        await wm.resolveRef(integrationRef("r-s2")),
        cand1.candidateCommitSha,
      );

      // Task 2: empty squash (makes identical change already in integration)
      const wt2 = await wm.ensureWorkerWorktree("r-s2", "t2", repo.baseCommit);
      await fs.writeFile(path.join(wt2, "src/a.ts"), "export const a = 11;\n");
      await git(wt2, ["add", "src/a.ts"]);
      await git(wt2, ["commit", "-m", "duplicate change"]);
      const t2Head = (await git(wt2, ["rev-parse", "HEAD"])).trim();

      const candEmpty = await wm.createCandidateCommit({
        runId: "r-s2",
        taskId: "t2",
        workerHeadSha: t2Head,
        expectedIntegrationSha: cand1.candidateCommitSha,
        ownedPaths: ["src/a.ts"],
        protectedPaths: config.protectedPaths,
        config,
        baseCommit: repo.baseCommit,
      });
      assert.equal(candEmpty.status, "empty");

      // Task 3: 3-way conflict on src/a.ts
      const wt3 = await wm.ensureWorkerWorktree("r-s2", "t3", repo.baseCommit);
      await fs.writeFile(path.join(wt3, "src/a.ts"), "export const a = 999;\n");
      await git(wt3, ["add", "src/a.ts"]);
      await git(wt3, ["commit", "-m", "conflicting edit"]);
      const t3Head = (await git(wt3, ["rev-parse", "HEAD"])).trim();

      const candConflict = await wm.createCandidateCommit({
        runId: "r-s2",
        taskId: "t3",
        workerHeadSha: t3Head,
        expectedIntegrationSha: cand1.candidateCommitSha,
        ownedPaths: ["src/a.ts"],
        protectedPaths: config.protectedPaths,
        config,
        baseCommit: repo.baseCommit,
      });
      assert.equal(candConflict.status, "conflict");
      if (candConflict.status === "conflict") {
        assert.deepEqual(candConflict.conflictingPaths, ["src/a.ts"]);
        assert.ok(candConflict.summary.includes("src/a.ts"));
      }
      // Verify <verifyWt> was reset clean after conflict
      const verifyWt = wm.verifyWorktreePath("r-s2");
      assert.equal((await git(verifyWt, ["status", "--porcelain"])).trim(), "");

      await wm.cleanupRunWorktrees("r-s2", true);
    } finally {
      await repo.cleanup();
    }
  });

  it("performs a clean 3-way squash merge without configured git identity (user.useConfigOnly=true)", async () => {
    const repo = await createTempRepo();
    const prevGlobal = process.env.GIT_CONFIG_GLOBAL;
    const prevNoSys = process.env.GIT_CONFIG_NOSYSTEM;
    const prevAuthorName = process.env.GIT_AUTHOR_NAME;
    const prevAuthorEmail = process.env.GIT_AUTHOR_EMAIL;
    const prevCommitterName = process.env.GIT_COMMITTER_NAME;
    const prevCommitterEmail = process.env.GIT_COMMITTER_EMAIL;
    try {
      // Remove local identity and disable GECOS auto-detection (mirrors Linux CI runners with empty GECOS)
      await git(repo.root, ["config", "--unset", "user.name"]);
      await git(repo.root, ["config", "--unset", "user.email"]);
      await git(repo.root, ["config", "user.useConfigOnly", "true"]);

      process.env.GIT_CONFIG_GLOBAL = "/dev/null";
      process.env.GIT_CONFIG_NOSYSTEM = "1";
      delete process.env.GIT_AUTHOR_NAME;
      delete process.env.GIT_AUTHOR_EMAIL;
      delete process.env.GIT_COMMITTER_NAME;
      delete process.env.GIT_COMMITTER_EMAIL;

      const wm = await WorktreeManager.create(repo.root, {
        cacheRoot: repo.cacheRoot,
      });
      const config = resolveRunConfig();
      await wm.initIntegrationBranch("r-s2-ident", repo.baseCommit);

      // Advance integration with t1 (fast-forward)
      const wt1 = await wm.ensureWorkerWorktree("r-s2-ident", "t1", repo.baseCommit);
      await fs.writeFile(path.join(wt1, "src/a.ts"), "export const a = 100;\n");
      const snap1 = await wm.snapshotWorkerWorktree({
        runId: "r-s2-ident",
        taskId: "t1",
        attemptBaseSha: repo.baseCommit,
        expectedIntegrationSha: repo.baseCommit,
      });
      assert.ok(snap1.ok, snap1.ok ? "" : snap1.summary);

      const cand1 = await wm.createCandidateCommit({
        runId: "r-s2-ident",
        taskId: "t1",
        workerHeadSha: snap1.workerHeadSha,
        expectedIntegrationSha: repo.baseCommit,
        ownedPaths: ["src/a.ts"],
        protectedPaths: config.protectedPaths,
        config,
        baseCommit: repo.baseCommit,
      });
      assert.equal(cand1.status, "ok");
      if (cand1.status !== "ok") throw new Error("expected t1 candidate ok");
      await wm.advanceIntegrationRefCas(
        "r-s2-ident",
        cand1.candidateCommitSha,
        repo.baseCommit,
      );

      // Now merge t2 branched from baseCommit onto cand1 -> forces a real 3-way squash merge!
      const wt2 = await wm.ensureWorkerWorktree("r-s2-ident", "t2", repo.baseCommit);
      await fs.writeFile(path.join(wt2, "src/b.ts"), "export const b = 200;\n");
      const snap2 = await wm.snapshotWorkerWorktree({
        runId: "r-s2-ident",
        taskId: "t2",
        attemptBaseSha: repo.baseCommit,
        expectedIntegrationSha: cand1.candidateCommitSha,
      });
      assert.ok(snap2.ok, snap2.ok ? "" : snap2.summary);

      const cand2 = await wm.createCandidateCommit({
        runId: "r-s2-ident",
        taskId: "t2",
        workerHeadSha: snap2.workerHeadSha,
        expectedIntegrationSha: cand1.candidateCommitSha,
        ownedPaths: ["src/b.ts"],
        protectedPaths: config.protectedPaths,
        config,
        baseCommit: repo.baseCommit,
      });
      assert.equal(cand2.status, "ok");
      if (cand2.status === "ok") {
        assert.ok(cand2.diffText.includes("export const b = 200;"));
      }

      await wm.cleanupRunWorktrees("r-s2-ident", true);
    } finally {
      const restore = (k: string, v: string | undefined) => {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      };
      restore("GIT_CONFIG_GLOBAL", prevGlobal);
      restore("GIT_CONFIG_NOSYSTEM", prevNoSys);
      restore("GIT_AUTHOR_NAME", prevAuthorName);
      restore("GIT_AUTHOR_EMAIL", prevAuthorEmail);
      restore("GIT_COMMITTER_NAME", prevCommitterName);
      restore("GIT_COMMITTER_EMAIL", prevCommitterEmail);
      await repo.cleanup();
    }
  });

  it("preserves root-anchored preserveVerifyCachePaths & node_modules while wiping nested/non-preserved files", async () => {
    const repo = await createTempRepo({
      ".gitignore": "target/\npackages/app/.turbo/\ndist/\nnode_modules/\n",
      "package.json": JSON.stringify({ name: "demo", version: "1.0.0" }),
      "packages/app/index.ts": "export const app = 1;\n",
      "src/a.ts": "export const a = 1;\n",
    });
    try {
      const wm = await WorktreeManager.create(repo.root, {
        cacheRoot: repo.cacheRoot,
      });
      const config = resolveRunConfig({
        preserveVerifyCachePaths: [
          "target",
          "packages/app/.turbo",
          "src/a.ts", // tracked -> must be ignored by preservation validator
          "unignored-cache", // not in .gitignore -> must be wiped
        ],
      });

      const verifyWt = await wm.ensureVerifyWorktree("r-clean", repo.baseCommit);

      // Populate root preserved caches, nested same-basename dir, non-preserved ignored dist, and node_modules
      await fs.mkdir(path.join(verifyWt, "target/debug"), { recursive: true });
      await fs.writeFile(path.join(verifyWt, "target/debug/bin"), "warm");

      await fs.mkdir(path.join(verifyWt, "packages/app/.turbo"), {
        recursive: true,
      });
      await fs.writeFile(
        path.join(verifyWt, "packages/app/.turbo/cache.json"),
        "{}",
      );

      await fs.mkdir(path.join(verifyWt, "nested/target"), { recursive: true });
      await fs.writeFile(path.join(verifyWt, "nested/target/stale.txt"), "x");

      await fs.mkdir(path.join(verifyWt, "dist"), { recursive: true });
      await fs.writeFile(path.join(verifyWt, "dist/bundle.js"), "stale");

      await fs.mkdir(path.join(verifyWt, "unignored-cache"), {
        recursive: true,
      });
      await fs.writeFile(path.join(verifyWt, "unignored-cache/f.txt"), "wipe");

      await fs.mkdir(path.join(verifyWt, "node_modules/pkg"), {
        recursive: true,
      });
      await fs.writeFile(path.join(verifyWt, "node_modules/pkg/i.js"), "nm");

      await wm.resetVerifyWorktree("r-clean", repo.baseCommit, config, {
        baseCommit: repo.baseCommit,
      });

      // Root-anchored preserved caches & clean node_modules survive
      assert.equal(
        await fs.readFile(path.join(verifyWt, "target/debug/bin"), "utf8"),
        "warm",
      );
      assert.equal(
        await fs.readFile(
          path.join(verifyWt, "packages/app/.turbo/cache.json"),
          "utf8",
        ),
        "{}",
      );
      assert.equal(
        await fs.readFile(path.join(verifyWt, "node_modules/pkg/i.js"), "utf8"),
        "nm",
      );

      // Nested same-basename dir, dist/, and non-ignored cache are wiped
      await assert.rejects(fs.stat(path.join(verifyWt, "nested/target")));
      await assert.rejects(fs.stat(path.join(verifyWt, "dist")));
      await assert.rejects(fs.stat(path.join(verifyWt, "unignored-cache")));

      // When manifestsChanged is true, node_modules is also wiped while target remains preserved
      await wm.resetVerifyWorktree("r-clean", repo.baseCommit, config, {
        manifestsChanged: true,
      });
      await assert.rejects(fs.stat(path.join(verifyWt, "node_modules")));
      assert.equal(
        await fs.readFile(path.join(verifyWt, "target/debug/bin"), "utf8"),
        "warm",
      );

      await wm.cleanupRunWorktrees("r-clean", true);
    } finally {
      await repo.cleanup();
    }
  });

  it("executes Step 3 runVerifyCommands with AbortSignal, bounded output, and syntheticPaths-aware dirty check", async () => {
    const repo = await createTempRepo();
    try {
      const wm = await WorktreeManager.create(repo.root, {
        cacheRoot: repo.cacheRoot,
      });
      const verifyWt = await wm.ensureVerifyWorktree("r-s3", repo.baseCommit);

      // Add an untracked non-ignored synthetic path; verify clean pass excludes it
      await fs.mkdir(path.join(verifyWt, "node_modules/pkg"), {
        recursive: true,
      });
      await fs.writeFile(path.join(verifyWt, "node_modules/pkg/a.js"), "1");
      wm.recordSyntheticPaths(verifyWt, ["node_modules"]);

      const okRes = await wm.runVerifyCommands(
        verifyWt,
        ["echo hello-world", "node -e 'console.log(\"a\".repeat(500))'"],
        { maxOutputBytes: 64 },
      );
      assert.equal(okRes.ok, true);
      assert.deepEqual(okRes.dirtyPaths, []);
      assert.equal(okRes.results.length, 2);
      assert.equal(okRes.results[1].truncated, true);

      // Command leaving unexpected dirty file fails dirty check
      const dirtyRes = await wm.runVerifyCommands(verifyWt, [
        "echo oops > leaked.txt",
      ]);
      assert.equal(dirtyRes.ok, false);
      assert.deepEqual(dirtyRes.dirtyPaths, ["leaked.txt"]);

      // AbortSignal terminates long-running command
      const ac = new AbortController();
      setTimeout(() => ac.abort(), 80);
      const abortRes = await wm.runVerifyCommands(verifyWt, ["sleep 10"], {
        signal: ac.signal,
      });
      assert.equal(abortRes.ok, false);
      assert.equal(abortRes.failedCommand?.aborted, true);

      await wm.cleanupRunWorktrees("r-s3", true);
    } finally {
      await repo.cleanup();
    }
  });
});

describe("Dependency provisioning, traps & applyIntegration", () => {
  it("detects workspace/manifest traps and isolates CoW/setup_command/symlink provisioning", async () => {
    const repo = await createTempRepo({
      "package.json": JSON.stringify({ name: "plain", version: "1.0.0" }),
      "src/a.ts": "export const a = 1;\n",
    });
    try {
      // Seed repoRoot/node_modules
      await fs.mkdir(path.join(repo.root, "node_modules/foo"), {
        recursive: true,
      });
      await fs.writeFile(
        path.join(repo.root, "node_modules/foo/index.js"),
        "original",
      );

      const wm = await WorktreeManager.create(repo.root, {
        cacheRoot: repo.cacheRoot,
      });
      const wt = await wm.ensureWorkerWorktree("r-deps", "t1", repo.baseCommit);

      // 1. Auto mode uses CoW clone on macOS APFS (or falls back cleanly)
      const cowRes = await wm.provisionWorktreeDeps(wt, {
        worktreeNodeModulesMode: "auto",
      });
      if (process.platform === "darwin") {
        assert.equal(cowRes.strategy, "cow_clone");
        assert.ok(cowRes.syntheticPaths.includes("node_modules"));
        // Mutating worker node_modules does NOT mutate repoRoot/node_modules
        await fs.writeFile(
          path.join(wt, "node_modules/foo/index.js"),
          "mutated-in-worker",
        );
        assert.equal(
          await fs.readFile(
            path.join(repo.root, "node_modules/foo/index.js"),
            "utf8",
          ),
          "original",
        );
      }

      // 2. Manifest ownership trap blocks auto/symlink when worktreeSetupCommand is unset
      const manifestBlocked = await wm.provisionWorktreeDeps(
        wt,
        { worktreeNodeModulesMode: "auto" },
        { taskOwnedPaths: ["package.json"] },
      );
      assert.equal(manifestBlocked.strategy, "blocked");
      assert.equal(manifestBlocked.traps.hasManifestTrap, true);

      // 3. Workspace symlink trap blocks auto/symlink
      await fs.mkdir(path.join(repo.root, "packages/local-pkg"), {
        recursive: true,
      });
      await fs.symlink(
        path.join(repo.root, "packages/local-pkg"),
        path.join(repo.root, "node_modules/local-pkg"),
      );
      const wsBlocked = await wm.provisionWorktreeDeps(wt, {
        worktreeNodeModulesMode: "symlink",
      });
      assert.equal(wsBlocked.strategy, "blocked");
      assert.equal(wsBlocked.traps.hasWorkspaceTrap, true);

      // 4. worktreeSetupCommand succeeds even when workspace trap is present
      await wm.rollbackWorkerWorktree("r-deps", "t1", repo.baseCommit);
      const setupRes = await wm.provisionWorktreeDeps(wt, {
        worktreeNodeModulesMode: "auto",
        worktreeSetupCommand: "mkdir -p .setup-stamp && echo ok > .setup-stamp/done",
      });
      assert.equal(setupRes.strategy, "setup_command");
      assert.ok(
        setupRes.syntheticPaths.some((p) => p.startsWith(".setup-stamp")),
      );

      // 5. package.json#workspaces, pnpm-workspace.yaml, and manifest divergence traps
      await fs.rm(path.join(repo.root, "node_modules/local-pkg"));
      await fs.writeFile(
        path.join(repo.root, "package.json"),
        JSON.stringify({ name: "ws", workspaces: ["packages/*"] }),
      );
      const pkgWsTraps = await wm.detectDependencyTraps();
      assert.equal(pkgWsTraps.hasWorkspaceTrap, true);

      await fs.writeFile(
        path.join(repo.root, "package.json"),
        JSON.stringify({ name: "plain", version: "1.0.0" }),
      );
      await fs.writeFile(
        path.join(repo.root, "pnpm-workspace.yaml"),
        "packages:\n  - packages/*\n",
      );
      const pnpmWsTraps = await wm.detectDependencyTraps();
      assert.equal(pnpmWsTraps.hasWorkspaceTrap, true);

      // Manifest divergence between baseCommit and worker commit
      await fs.writeFile(
        path.join(wt, "pnpm-lock.yaml"),
        "lockfileVersion: 9.0\n",
      );
      await git(wt, ["add", "pnpm-lock.yaml"]);
      await git(wt, ["commit", "-m", "update lockfile"]);
      const divergedSha = (await git(wt, ["rev-parse", "HEAD"])).trim();
      const divTraps = await wm.detectDependencyTraps({
        baseCommit: repo.baseCommit,
        targetSha: divergedSha,
      });
      assert.equal(divTraps.hasManifestTrap, true);

      await wm.cleanupRunWorktrees("r-deps", true);
    } finally {
      await repo.cleanup();
    }
  });

  it("discovers nested sub-package node_modules, scopes polyglot manifest traps, and supports pre-flight checks", async () => {
    const repo = await createTempRepo({
      ".gitignore": "node_modules/\nsync-server/node_modules/\n",
      "rust-core/Cargo.toml": '[package]\nname = "core"\nversion = "0.1.0"\n',
      "android/build.gradle": "plugins {}\n",
      "sync-server/package.json": JSON.stringify({
        name: "sync-server",
        version: "1.0.0",
      }),
      "sync-server/package-lock.json": JSON.stringify({
        name: "sync-server",
        lockfileVersion: 3,
      }),
      "sync-server/src/index.ts": "export const sync = 1;\n",
      "other-pkg/package.json": JSON.stringify({
        name: "other-pkg",
        version: "1.0.0",
      }),
    });
    try {
      // Seed ONLY sync-server/node_modules (no root node_modules, no other-pkg/node_modules)
      await fs.mkdir(path.join(repo.root, "sync-server/node_modules/ws"), {
        recursive: true,
      });
      await fs.writeFile(
        path.join(repo.root, "sync-server/node_modules/ws/index.js"),
        "module.exports = 'orig';\n",
      );

      const wm = await WorktreeManager.create(repo.root, {
        cacheRoot: repo.cacheRoot,
      });
      const wt = await wm.ensureWorkerWorktree("r-subpkg", "t1", repo.baseCommit);

      // 1. Safe sub-package task (does not own manifest): discovers & CoW-clones sync-server/node_modules
      const safePreFlight = await wm.checkDependencyProvisioningPreFlight(
        { worktreeNodeModulesMode: "auto" },
        { taskOwnedPaths: ["sync-server/src/**", "android/*", "rust-core/**"] },
      );
      assert.equal(safePreFlight.blocked, false);
      assert.deepEqual(safePreFlight.existingNodeModules, [
        "sync-server/node_modules",
      ]);
      assert.equal(safePreFlight.traps.hasManifestTrap, false);
      assert.equal(safePreFlight.traps.hasWorkspaceTrap, false);

      // Unrelated package with no node_modules and no root node_modules does NOT trigger manifest trap
      const unrelatedPreFlight = await wm.checkDependencyProvisioningPreFlight(
        { worktreeNodeModulesMode: "auto" },
        { taskOwnedPaths: ["other-pkg/**"] },
      );
      assert.equal(unrelatedPreFlight.blocked, false);
      assert.equal(unrelatedPreFlight.traps.hasManifestTrap, false);

      const cowRes = await wm.provisionWorktreeDeps(
        wt,
        { worktreeNodeModulesMode: "auto" },
        { taskOwnedPaths: ["sync-server/src/**", "android/*"] },
      );
      if (process.platform === "darwin") {
        assert.equal(cowRes.strategy, "cow_clone");
      }
      if (cowRes.strategy === "cow_clone") {
        assert.ok(cowRes.syntheticPaths.includes("sync-server/node_modules"));
        await fs.writeFile(
          path.join(wt, "sync-server/node_modules/ws/index.js"),
          "mutated-in-worker",
        );
        assert.equal(
          await fs.readFile(
            path.join(repo.root, "sync-server/node_modules/ws/index.js"),
            "utf8",
          ),
          "module.exports = 'orig';\n",
        );
      } else {
        // Non-CoW filesystems (e.g., Linux ext4) fall back seamlessly to symlink in auto mode
        assert.equal(cowRes.strategy, "symlink");
        assert.ok(cowRes.syntheticPaths.includes("sync-server/node_modules"));
        assert.match(cowRes.warning ?? "", /Copy-on-Write unavailable/);
      }

      // Unconditionally verify sub-package discovery + provisioning via symlink mode across all OSes/filesystems
      await wm.rollbackWorkerWorktree("r-subpkg", "t1", repo.baseCommit);
      const symRes = await wm.provisionWorktreeDeps(
        wt,
        { worktreeNodeModulesMode: "symlink" },
        { taskOwnedPaths: ["sync-server/src/**", "android/*"] },
      );
      assert.equal(symRes.strategy, "symlink");
      assert.ok(symRes.syntheticPaths.includes("sync-server/node_modules"));
      assert.equal(
        (await fs.lstat(path.join(wt, "sync-server/node_modules"))).isSymbolicLink(),
        true,
      );
      assert.equal(
        await fs.readFile(
          path.join(wt, "sync-server/node_modules/ws/index.js"),
          "utf8",
        ),
        "module.exports = 'orig';\n",
      );

      // 2. Task owning sync-server/** owns tracked sync-server/package.json -> blocked in pre-flight & runtime
      const blockedPreFlight = await wm.checkDependencyProvisioningPreFlight(
        { worktreeNodeModulesMode: "auto" },
        { taskOwnedPaths: ["sync-server/**"] },
      );
      assert.equal(blockedPreFlight.blocked, true);
      assert.equal(blockedPreFlight.traps.hasManifestTrap, true);
      assert.match(blockedPreFlight.reason ?? "", /sync-server\/package/);

      const blockedRuntime = await wm.provisionWorktreeDeps(
        wt,
        { worktreeNodeModulesMode: "auto" },
        { taskOwnedPaths: ["sync-server/**"] },
      );
      assert.equal(blockedRuntime.strategy, "blocked");
      assert.match(
        blockedRuntime.error ?? "",
        /Ensure repository dependencies are installed/,
      );
      assert.doesNotMatch(
        blockedRuntime.error ?? "",
        /worktreeSetupCommand|TroopController/,
      );

      // 3. setup_command mode without worktreeSetupCommand blocks in pre-flight & runtime
      const setupModePreFlight = await wm.checkDependencyProvisioningPreFlight(
        { worktreeNodeModulesMode: "setup_command" },
        { taskOwnedPaths: ["sync-server/src/**"] },
      );
      assert.equal(setupModePreFlight.blocked, true);
      assert.match(setupModePreFlight.reason ?? "", /setup_command/);

      // Providing worktreeSetupCommand unblocks pre-flight and tracks gitignored sync-server/node_modules
      const unblockedPreFlight = await wm.checkDependencyProvisioningPreFlight(
        {
          worktreeNodeModulesMode: "setup_command",
          worktreeSetupCommand: "mkdir -p sync-server/node_modules/ws",
        },
        { taskOwnedPaths: ["sync-server/**"] },
      );
      assert.equal(unblockedPreFlight.blocked, false);

      await wm.rollbackWorkerWorktree("r-subpkg", "t1", repo.baseCommit);
      const setupRes = await wm.provisionWorktreeDeps(
        wt,
        {
          worktreeNodeModulesMode: "auto",
          worktreeSetupCommand:
            "mkdir -p sync-server/node_modules/ws && echo ok > sync-server/node_modules/ws/index.js",
        },
        { taskOwnedPaths: ["sync-server/**"] },
      );
      assert.equal(setupRes.strategy, "setup_command");
      assert.ok(setupRes.syntheticPaths.includes("sync-server/node_modules"));

      // 4. resetVerifyWorktree preserves sub-package node_modules unless manifestsChanged is true
      const config = resolveRunConfig();
      const verifyWt = await wm.ensureVerifyWorktree("r-subpkg", repo.baseCommit);
      await fs.mkdir(path.join(verifyWt, "sync-server/node_modules/ws"), {
        recursive: true,
      });
      await fs.writeFile(
        path.join(verifyWt, "sync-server/node_modules/ws/index.js"),
        "cached",
      );
      await wm.resetVerifyWorktree("r-subpkg", repo.baseCommit, config, {
        baseCommit: repo.baseCommit,
      });
      assert.equal(
        await fs.readFile(
          path.join(verifyWt, "sync-server/node_modules/ws/index.js"),
          "utf8",
        ),
        "cached",
      );
      await wm.resetVerifyWorktree("r-subpkg", repo.baseCommit, config, {
        manifestsChanged: true,
      });
      await assert.rejects(
        fs.stat(path.join(verifyWt, "sync-server/node_modules")),
      );

      // 5. Workspace symlink inside sub-package node_modules & sub-package workspaces trigger workspace trap
      await fs.mkdir(path.join(repo.root, "shared-lib"), { recursive: true });
      await fs.symlink(
        path.join(repo.root, "shared-lib"),
        path.join(repo.root, "sync-server/node_modules/shared-lib"),
      );
      const subSymTrap = await wm.detectDependencyTraps();
      assert.equal(subSymTrap.hasWorkspaceTrap, true);
      assert.ok(
        subSymTrap.reasons.some((r) => r.includes("sync-server/node_modules")),
      );
      await fs.rm(path.join(repo.root, "sync-server/node_modules/shared-lib"));

      await fs.writeFile(
        path.join(repo.root, "sync-server/package.json"),
        JSON.stringify({ name: "sync-server", workspaces: ["packages/*"] }),
      );
      const subWsTrap = await wm.detectDependencyTraps();
      assert.equal(subWsTrap.hasWorkspaceTrap, true);
      assert.ok(
        subWsTrap.reasons.some((r) =>
          r.includes("sync-server/package.json#workspaces"),
        ),
      );

      await wm.cleanupRunWorktrees("r-subpkg", true);
    } finally {
      await repo.cleanup();
    }
  });

  it("preserves pre-existing worktree node_modules when a later CoW candidate fails and rolls back only newly cloned dirs", async () => {
    const repo = await createTempRepo({
      "package.json": JSON.stringify({ name: "root", version: "1.0.0" }),
      "pkg-a/package.json": JSON.stringify({ name: "pkg-a", version: "1.0.0" }),
      "pkg-b/package.json": JSON.stringify({ name: "pkg-b", version: "1.0.0" }),
    });
    const lockedDir = path.join(repo.root, "pkg-b/node_modules/locked");
    try {
      await fs.mkdir(path.join(repo.root, "node_modules/root-dep"), {
        recursive: true,
      });
      await fs.writeFile(
        path.join(repo.root, "node_modules/root-dep/index.js"),
        "root",
      );
      await fs.mkdir(path.join(repo.root, "pkg-a/node_modules/a-dep"), {
        recursive: true,
      });
      await fs.writeFile(
        path.join(repo.root, "pkg-a/node_modules/a-dep/index.js"),
        "a",
      );
      await fs.mkdir(lockedDir, { recursive: true });
      await fs.writeFile(path.join(lockedDir, "secret.js"), "b");

      const wm = await WorktreeManager.create(repo.root, {
        cacheRoot: repo.cacheRoot,
      });
      const wt = await wm.ensureWorkerWorktree("r-cow-rb", "t1", repo.baseCommit);

      // Seed a pre-existing root node_modules in wt before provisioning
      await fs.mkdir(path.join(wt, "node_modules/preexisting"), {
        recursive: true,
      });
      await fs.writeFile(
        path.join(wt, "node_modules/preexisting/keep.txt"),
        "keep-me",
      );

      // Skip permission-based failure test only if running as root (uid 0 ignores 0o000)
      if (process.getuid?.() !== 0) {
        await fs.chmod(lockedDir, 0o000);
        const res = await wm.provisionWorktreeDeps(wt, {
          worktreeNodeModulesMode: "cow_clone",
        });
        assert.equal(res.strategy, "blocked");
        // Pre-existing root node_modules MUST still be intact
        assert.equal(
          await fs.readFile(
            path.join(wt, "node_modules/preexisting/keep.txt"),
            "utf8",
          ),
          "keep-me",
        );
        // Newly cloned pkg-a/node_modules MUST have been rolled back
        await assert.rejects(fs.stat(path.join(wt, "pkg-a/node_modules")));
      }

      await wm.cleanupRunWorktrees("r-cow-rb", true);
    } finally {
      await fs.chmod(lockedDir, 0o755).catch(() => undefined);
      await repo.cleanup();
    }
  });

  it("enforces applyIntegration dirty-tree guard and supports branch/ff/merge/cherry-pick", async () => {
    const repo = await createTempRepo();
    try {
      const wm = await WorktreeManager.create(repo.root, {
        cacheRoot: repo.cacheRoot,
      });
      const config = resolveRunConfig();
      await wm.initIntegrationBranch("r-apply", repo.baseCommit);

      // Integrate 1 commit onto troop/r-apply/integration
      const wt = await wm.ensureWorkerWorktree("r-apply", "t1", repo.baseCommit);
      await fs.writeFile(path.join(wt, "src/a.ts"), "export const a = 777;\n");
      await git(wt, ["add", "src/a.ts"]);
      await git(wt, ["commit", "-m", "feat: a=777"]);
      const cand = await wm.createCandidateCommit({
        runId: "r-apply",
        taskId: "t1",
        workerHeadSha: (await git(wt, ["rev-parse", "HEAD"])).trim(),
        expectedIntegrationSha: repo.baseCommit,
        ownedPaths: ["src/a.ts"],
        protectedPaths: config.protectedPaths,
        config,
      });
      assert.equal(cand.status, "ok");
      if (cand.status !== "ok") throw new Error("expected ok");
      await wm.advanceIntegrationRefCas(
        "r-apply",
        cand.candidateCommitSha,
        repo.baseCommit,
      );

      // diffStatAndPatch reports diff, untruncated changedFiles/numstat, and supports truncation
      const diffInfo = await wm.diffStatAndPatch(
        repo.baseCommit,
        cand.candidateCommitSha,
        24,
      );
      assert.ok(diffInfo.stat.includes("src/a.ts"));
      assert.equal(diffInfo.truncated, true);
      assert.deepEqual(diffInfo.changedFiles, ["src/a.ts"]);
      assert.equal(diffInfo.numstat.length, 1);
      assert.equal(diffInfo.numstat[0]?.path, "src/a.ts");
      assert.equal(diffInfo.numstat[0]?.addedLines, 1);
      assert.equal(diffInfo.numstat[0]?.deletedLines, 1);

      // parseDiffNumstatZ handles normal, binary, rename, and spaces cleanly
      const parsedNumstat = parseDiffNumstatZ(
        "12\t3\tsrc/a.ts\x00-\t-\tassets/logo.png\x000\t0\t\x00src/old name.ts\x00src/new name.ts\x00",
      );
      assert.deepEqual(parsedNumstat, [
        { path: "src/a.ts", addedLines: 12, deletedLines: 3, isBinary: false },
        { path: "assets/logo.png", addedLines: 0, deletedLines: 0, isBinary: true },
        {
          path: "src/new name.ts",
          previousPath: "src/old name.ts",
          addedLines: 0,
          deletedLines: 0,
          isBinary: false,
        },
      ]);

      // Dirty ctx.cwd (tracked modification): ff / merge / cherry-pick MUST refuse, while branch MUST succeed
      const origB = await fs.readFile(path.join(repo.root, "src/b.ts"), "utf8");
      await fs.writeFile(path.join(repo.root, "src/b.ts"), "export const b = 999; // user wip\n");
      const intRefName = integrationRef("r-apply");

      for (const mode of ["ff", "merge", "cherry-pick"] as const) {
        const res = await applyIntegration(repo.root, intRefName, mode);
        assert.equal(res.ok, false, `expected ${mode} to refuse dirty tree`);
        assert.match(res.error ?? "", /dirty/i);
      }

      const branchRes = await applyIntegration(
        repo.root,
        intRefName,
        "branch",
        "review/troop-r-apply",
      );
      assert.equal(branchRes.ok, true);
      assert.equal(branchRes.headSha, cand.candidateCommitSha);
      assert.equal(
        await wm.resolveRef("refs/heads/review/troop-r-apply"),
        cand.candidateCommitSha,
      );
      // HEAD stayed on main at baseCommit
      assert.equal((await git(repo.root, ["rev-parse", "HEAD"])).trim(), repo.baseCommit);

      // Clean tree: ff succeeds
      await fs.writeFile(path.join(repo.root, "src/b.ts"), origB);
      const ffRes = await wm.applyIntegration(intRefName, "ff");
      assert.equal(ffRes.ok, true);
      assert.equal(ffRes.headSha, cand.candidateCommitSha);
      assert.equal(
        await fs.readFile(path.join(repo.root, "src/a.ts"), "utf8"),
        "export const a = 777;\n",
      );

      // Test merge on diverged branch
      await git(repo.root, ["checkout", "-b", "diverged-merge", repo.baseCommit]);
      await fs.writeFile(path.join(repo.root, "README.md"), "# merge base\n");
      await git(repo.root, ["add", "README.md"]);
      await git(repo.root, ["commit", "-m", "diverged merge commit"]);
      const mergeRes = await applyIntegration(repo.root, intRefName, "merge");
      assert.equal(mergeRes.ok, true);
      assert.equal(
        await fs.readFile(path.join(repo.root, "src/a.ts"), "utf8"),
        "export const a = 777;\n",
      );

      // Test cherry-pick on diverged branch
      await git(repo.root, ["checkout", "-b", "diverged", repo.baseCommit]);
      await fs.writeFile(path.join(repo.root, "README.md"), "# diverged\n");
      await git(repo.root, ["add", "README.md"]);
      await git(repo.root, ["commit", "-m", "diverged main commit"]);
      const cpRes = await applyIntegration(repo.root, intRefName, "cherry-pick");
      assert.equal(cpRes.ok, true);
      assert.equal(
        await fs.readFile(path.join(repo.root, "src/a.ts"), "utf8"),
        "export const a = 777;\n",
      );

      await wm.cleanupRunWorktrees("r-apply", true);
    } finally {
      await repo.cleanup();
    }
  });

  it("allows apply('auto') with unrelated untracked files, falls back cleanly on colliding untracked files, and still guards tracked/staged edits", async () => {
    const repo = await createTempRepo();
    try {
      const wm = await WorktreeManager.create(repo.root, {
        cacheRoot: repo.cacheRoot,
      });
      const config = resolveRunConfig();

      // Build an integration branch that modifies src/a.ts AND adds src/added-by-troop.ts
      await wm.initIntegrationBranch("r-untracked", repo.baseCommit);
      const wt = await wm.ensureWorkerWorktree("r-untracked", "t1", repo.baseCommit);
      await fs.writeFile(path.join(wt, "src/a.ts"), "export const a = 505;\n");
      await fs.writeFile(
        path.join(wt, "src/added-by-troop.ts"),
        "export const added = 'from-troop';\n",
      );
      await git(wt, ["add", "src/a.ts", "src/added-by-troop.ts"]);
      await git(wt, ["commit", "-m", "feat: update a and add file"]);
      const cand = await wm.createCandidateCommit({
        runId: "r-untracked",
        taskId: "t1",
        workerHeadSha: (await git(wt, ["rev-parse", "HEAD"])).trim(),
        expectedIntegrationSha: repo.baseCommit,
        ownedPaths: ["src/**"],
        protectedPaths: config.protectedPaths,
        config,
      });
      assert.equal(cand.status, "ok");
      if (cand.status !== "ok") throw new Error("expected ok");
      await wm.advanceIntegrationRefCas(
        "r-untracked",
        cand.candidateCommitSha,
        repo.baseCommit,
      );
      const intRefName = integrationRef("r-untracked");

      // 1. Unrelated untracked files (e.g. android/local.properties, scratch.txt) MUST NOT block ff or merge
      await fs.mkdir(path.join(repo.root, "android"), { recursive: true });
      await fs.writeFile(
        path.join(repo.root, "android/local.properties"),
        "sdk.dir=/Users/dev/Android/sdk\n",
      );
      await fs.writeFile(path.join(repo.root, "scratch.txt"), "local notes\n");
      assert.equal(await wm.isWorkingTreeClean(), true);

      const ffRes = await wm.applyIntegration(intRefName, "auto");
      assert.equal(ffRes.ok, true);
      assert.equal(ffRes.strategyUsed, "ff");
      assert.equal(ffRes.appliedHeadSha, cand.candidateCommitSha);
      assert.equal(
        await fs.readFile(path.join(repo.root, "src/a.ts"), "utf8"),
        "export const a = 505;\n",
      );
      assert.equal(
        await fs.readFile(path.join(repo.root, "android/local.properties"), "utf8"),
        "sdk.dir=/Users/dev/Android/sdk\n",
      );
      assert.equal(
        await fs.readFile(path.join(repo.root, "scratch.txt"), "utf8"),
        "local notes\n",
      );

      // Diverged branch with unrelated untracked files -> apply("auto") succeeds via merge and preserves untracked files
      await git(repo.root, ["checkout", "-b", "diverged-untracked", repo.baseCommit]);
      await fs.writeFile(path.join(repo.root, "README.md"), "# User diverged commit\n");
      await git(repo.root, ["add", "README.md"]);
      await git(repo.root, ["commit", "-m", "diverged readme"]);
      assert.equal(await wm.isWorkingTreeClean(), true);

      const mergeRes = await wm.applyIntegration(intRefName, "auto");
      assert.equal(mergeRes.ok, true);
      assert.equal(mergeRes.strategyUsed, "merge");
      assert.equal(
        await fs.readFile(path.join(repo.root, "src/added-by-troop.ts"), "utf8"),
        "export const added = 'from-troop';\n",
      );
      assert.equal(
        await fs.readFile(path.join(repo.root, "android/local.properties"), "utf8"),
        "sdk.dir=/Users/dev/Android/sdk\n",
      );
      assert.equal(
        await fs.readFile(path.join(repo.root, "scratch.txt"), "utf8"),
        "local notes\n",
      );

      // 2. Colliding untracked file (same path as added file on integration branch):
      //    2a. Fast-forwardable branch: apply("auto") MUST NOT overwrite and MUST fall back to troop/result-...
      await git(repo.root, ["checkout", "-b", "collide-ff", repo.baseCommit]);
      await fs.writeFile(
        path.join(repo.root, "src/added-by-troop.ts"),
        "user precious untracked content\n",
      );
      const collideFfAuto = await wm.applyIntegration(intRefName, "auto");
      assert.equal(collideFfAuto.ok, true);
      assert.equal(collideFfAuto.strategyUsed, "branch");
      assert.equal(collideFfAuto.branchName, "troop/result-r-untracked");
      assert.match(
        collideFfAuto.fallbackReason ?? "",
        /untracked.*overwritten.*src\/added-by-troop\.ts/i,
      );
      assert.equal(
        await fs.readFile(path.join(repo.root, "src/added-by-troop.ts"), "utf8"),
        "user precious untracked content\n",
      );
      assert.equal(
        (await git(repo.root, ["rev-parse", "HEAD"])).trim(),
        repo.baseCommit,
      );

      // Explicit ff / merge / cherry-pick return { ok: false, error } without data loss
      for (const mode of ["ff", "merge", "cherry-pick"] as const) {
        const res = await wm.applyIntegration(intRefName, mode);
        assert.equal(res.ok, false, `expected explicit ${mode} to fail on colliding untracked file`);
        assert.match(res.error ?? "", /untracked|overwritten/i);
        assert.equal(
          await fs.readFile(path.join(repo.root, "src/added-by-troop.ts"), "utf8"),
          "user precious untracked content\n",
        );
        assert.equal(
          (await git(repo.root, ["rev-parse", "HEAD"])).trim(),
          repo.baseCommit,
        );
      }

      //    2b. Diverged branch (3-way merge path) with colliding untracked file: falls back cleanly without MERGE_HEAD
      await git(repo.root, ["checkout", "-b", "collide-merge", repo.baseCommit]);
      await fs.writeFile(path.join(repo.root, "README.md"), "# Diverged collide\n");
      await git(repo.root, ["add", "README.md"]);
      await git(repo.root, ["commit", "-m", "diverged before collide"]);
      const collideHead = (await git(repo.root, ["rev-parse", "HEAD"])).trim();
      const collideMergeAuto = await wm.applyIntegration(intRefName, "auto");
      assert.equal(collideMergeAuto.ok, true);
      assert.equal(collideMergeAuto.strategyUsed, "branch");
      assert.equal(collideMergeAuto.branchName, "troop/result-r-untracked");
      assert.match(
        collideMergeAuto.fallbackReason ?? "",
        /untracked.*overwritten.*src\/added-by-troop\.ts/i,
      );
      assert.equal(
        await fs.readFile(path.join(repo.root, "src/added-by-troop.ts"), "utf8"),
        "user precious untracked content\n",
      );
      assert.equal((await git(repo.root, ["rev-parse", "HEAD"])).trim(), collideHead);
      await assert.rejects(fs.stat(path.join(repo.root, ".git", "MERGE_HEAD")));
      await fs.rm(path.join(repo.root, "src/added-by-troop.ts"));

      //    2c. Directory-vs-file untracked collision (untracked foo/bar.txt exists, branch adds file foo)
      await wm.initIntegrationBranch("r-dir-collide", repo.baseCommit);
      const wtDir = await wm.ensureWorkerWorktree("r-dir-collide", "t1", repo.baseCommit);
      await fs.writeFile(path.join(wtDir, "foo"), "file named foo\n");
      await git(wtDir, ["add", "foo"]);
      await git(wtDir, ["commit", "-m", "feat: add file foo"]);
      const dirCand = await wm.createCandidateCommit({
        runId: "r-dir-collide",
        taskId: "t1",
        workerHeadSha: (await git(wtDir, ["rev-parse", "HEAD"])).trim(),
        expectedIntegrationSha: repo.baseCommit,
        ownedPaths: ["foo"],
        protectedPaths: config.protectedPaths,
        config,
      });
      assert.equal(dirCand.status, "ok");
      if (dirCand.status !== "ok") throw new Error("expected ok");
      await wm.advanceIntegrationRefCas(
        "r-dir-collide",
        dirCand.candidateCommitSha,
        repo.baseCommit,
      );
      await git(repo.root, ["checkout", "-b", "collide-dir", repo.baseCommit]);
      await fs.mkdir(path.join(repo.root, "foo"), { recursive: true });
      await fs.writeFile(path.join(repo.root, "foo/bar.txt"), "precious untracked nested\n");
      const dirCollideRes = await wm.applyIntegration(
        integrationRef("r-dir-collide"),
        "auto",
      );
      assert.equal(dirCollideRes.ok, true);
      assert.equal(dirCollideRes.strategyUsed, "branch");
      assert.equal(dirCollideRes.branchName, "troop/result-r-dir-collide");
      assert.match(dirCollideRes.fallbackReason ?? "", /untracked.*overwritten.*foo/i);
      assert.equal(
        await fs.readFile(path.join(repo.root, "foo/bar.txt"), "utf8"),
        "precious untracked nested\n",
      );
      assert.equal((await git(repo.root, ["rev-parse", "HEAD"])).trim(), repo.baseCommit);
      await fs.rm(path.join(repo.root, "foo"), { recursive: true, force: true });
      await wm.cleanupRunWorktrees("r-dir-collide", true);

      // 3. Non-overlapping unstaged tracked edits land cleanly (ff + merge) and preserve local edits
      await git(repo.root, ["checkout", "-b", "dirty-unrelated-ff", repo.baseCommit]);
      await fs.writeFile(path.join(repo.root, "src/b.ts"), "export const b = 1234;\n");
      assert.equal(await wm.isWorkingTreeClean(), false);
      const unrelatedFf = await wm.applyIntegration(intRefName, "auto");
      assert.equal(unrelatedFf.ok, true);
      assert.equal(unrelatedFf.strategyUsed, "ff");
      assert.equal(unrelatedFf.appliedHeadSha, cand.candidateCommitSha);
      assert.equal(
        await fs.readFile(path.join(repo.root, "src/a.ts"), "utf8"),
        "export const a = 505;\n",
      );
      assert.equal(
        await fs.readFile(path.join(repo.root, "src/b.ts"), "utf8"),
        "export const b = 1234;\n",
      );
      await git(repo.root, ["checkout", "--", "src/b.ts"]);

      // Diverged branch with unrelated unstaged edit -> clean 3-way merge preserves local edit
      await git(repo.root, ["checkout", "-b", "dirty-unrelated-merge", repo.baseCommit]);
      await fs.writeFile(path.join(repo.root, "README.md"), "# Diverged unrelated\n");
      await git(repo.root, ["add", "README.md"]);
      await git(repo.root, ["commit", "-m", "diverged readme for unrelated dirty merge"]);
      await fs.writeFile(path.join(repo.root, "src/b.ts"), "export const b = 5678;\n");
      const unrelatedMerge = await wm.applyIntegration(intRefName, "auto");
      assert.equal(unrelatedMerge.ok, true);
      assert.equal(unrelatedMerge.strategyUsed, "merge");
      assert.equal(
        await fs.readFile(path.join(repo.root, "src/a.ts"), "utf8"),
        "export const a = 505;\n",
      );
      assert.equal(
        await fs.readFile(path.join(repo.root, "src/b.ts"), "utf8"),
        "export const b = 5678;\n",
      );
      await git(repo.root, ["checkout", "--", "src/b.ts"]);

      // Diverged branch with merge conflict on src/a.ts AND unrelated unstaged edit on src/b.ts:
      // aborts merge cleanly, falls back to review branch, and preserves src/b.ts untouched
      await git(repo.root, ["checkout", "-b", "dirty-unrelated-conflict", repo.baseCommit]);
      await fs.writeFile(path.join(repo.root, "src/a.ts"), "export const a = 9999;\n");
      await git(repo.root, ["add", "src/a.ts"]);
      await git(repo.root, ["commit", "-m", "conflicting edit on a.ts"]);
      const conflictUnrelatedHead = (await git(repo.root, ["rev-parse", "HEAD"])).trim();
      await fs.writeFile(path.join(repo.root, "src/b.ts"), "export const b = 4321;\n");
      const conflictWithUnrelated = await wm.applyIntegration(intRefName, "auto");
      assert.equal(conflictWithUnrelated.ok, true);
      assert.equal(conflictWithUnrelated.strategyUsed, "branch");
      assert.match(conflictWithUnrelated.fallbackReason ?? "", /conflict/i);
      assert.equal(
        await fs.readFile(path.join(repo.root, "src/a.ts"), "utf8"),
        "export const a = 9999;\n",
      );
      assert.equal(
        await fs.readFile(path.join(repo.root, "src/b.ts"), "utf8"),
        "export const b = 4321;\n",
      );
      assert.equal(
        (await git(repo.root, ["rev-parse", "HEAD"])).trim(),
        conflictUnrelatedHead,
      );
      await assert.rejects(fs.stat(path.join(repo.root, ".git", "MERGE_HEAD")));
      await git(repo.root, ["checkout", "--", "src/b.ts"]);

      // 4. Overlapping tracked modified files and staged files still refuse direct mutation and list exact files
      await git(repo.root, ["checkout", "-b", "dirty-overlapping", repo.baseCommit]);
      await fs.writeFile(path.join(repo.root, "src/a.ts"), "export const a = 1234;\n");
      assert.equal(await wm.isWorkingTreeClean(), false);
      const dirtyAuto = await wm.applyIntegration(intRefName, "auto");
      assert.equal(dirtyAuto.ok, true);
      assert.equal(dirtyAuto.strategyUsed, "branch");
      assert.match(dirtyAuto.fallbackReason ?? "", /uncommitted.*src\/a\.ts/i);
      assert.equal(
        await fs.readFile(path.join(repo.root, "src/a.ts"), "utf8"),
        "export const a = 1234;\n",
      );
      assert.equal((await git(repo.root, ["rev-parse", "HEAD"])).trim(), repo.baseCommit);

      // Staged new file is also treated as dirty and listed in fallbackReason
      await git(repo.root, ["checkout", "--", "src/a.ts"]);
      await fs.writeFile(path.join(repo.root, "staged-new.ts"), "export const s = 1;\n");
      await git(repo.root, ["add", "staged-new.ts"]);
      assert.equal(await wm.isWorkingTreeClean(), false);
      const stagedAuto = await wm.applyIntegration(intRefName, "auto");
      assert.equal(stagedAuto.ok, true);
      assert.equal(stagedAuto.strategyUsed, "branch");
      assert.match(stagedAuto.fallbackReason ?? "", /staged.*staged-new\.ts/i);
      assert.equal(
        await fs.readFile(path.join(repo.root, "staged-new.ts"), "utf8"),
        "export const s = 1;\n",
      );

      await wm.cleanupRunWorktrees("r-untracked", true);
    } finally {
      await repo.cleanup();
    }
  });

  it("applyIntegration('auto') guards wave renames, pre-existing MERGE_HEAD, intent-to-add, untracked+unstaged, diverged overlap, and dir-vs-file overlap", async () => {
    const repo = await createTempRepo();
    try {
      const wm = await WorktreeManager.create(repo.root, {
        cacheRoot: repo.cacheRoot,
      });

      // Helper to build a single-commit integration branch atop a base commit.
      const createIntegrationCommit = async (
        runId: string,
        baseSha: string,
        mutate: (wt: string) => Promise<void>,
      ): Promise<string> => {
        await wm.initIntegrationBranch(runId, baseSha);
        const wt = await wm.ensureWorkerWorktree(runId, "t1", baseSha);
        await mutate(wt);
        await git(wt, ["add", "-A"]);
        await git(wt, ["commit", "-m", `wave ${runId}`]);
        const headSha = (await git(wt, ["rev-parse", "HEAD"])).trim();
        await wm.advanceIntegrationRefCas(runId, headSha, baseSha);
        return integrationRef(runId);
      };

      // 1. Wave rename (old.txt -> new.txt) + local unstaged deletion ( D old.txt):
      //    must fall back to review branch and preserve the local deletion (both FF and diverged).
      await fs.writeFile(
        path.join(repo.root, "old.txt"),
        "line 1\nline 2\nline 3\n",
      );
      await git(repo.root, ["add", "old.txt"]);
      await git(repo.root, ["commit", "-m", "add old.txt"]);
      const renameBase = (await git(repo.root, ["rev-parse", "HEAD"])).trim();
      const renameRef = await createIntegrationCommit(
        "r-rename",
        renameBase,
        async (wt) => {
          await git(wt, ["mv", "old.txt", "new.txt"]);
        },
      );

      // 1a. Fast-forwardable branch with unstaged deletion of old.txt
      await git(repo.root, ["checkout", "-b", "rename-ff", renameBase]);
      await fs.rm(path.join(repo.root, "old.txt"));
      const renameFf = await wm.applyIntegration(renameRef, "auto");
      assert.equal(renameFf.ok, true);
      assert.equal(renameFf.strategyUsed, "branch");
      assert.match(renameFf.fallbackReason ?? "", /overlap.*old\.txt/i);
      assert.equal(
        (await git(repo.root, ["rev-parse", "HEAD"])).trim(),
        renameBase,
      );
      await assert.rejects(fs.stat(path.join(repo.root, "old.txt")));
      await assert.rejects(fs.stat(path.join(repo.root, "new.txt")));
      await git(repo.root, ["checkout", "--", "old.txt"]);

      // 1b. Diverged branch with unstaged deletion of old.txt
      await git(repo.root, ["checkout", "-b", "rename-merge", renameBase]);
      await fs.writeFile(path.join(repo.root, "README.md"), "# Diverged\n");
      await git(repo.root, ["add", "README.md"]);
      await git(repo.root, ["commit", "-m", "diverge for rename"]);
      const renameMergeHead = (
        await git(repo.root, ["rev-parse", "HEAD"])
      ).trim();
      await fs.rm(path.join(repo.root, "old.txt"));
      const renameMerge = await wm.applyIntegration(renameRef, "auto");
      assert.equal(renameMerge.ok, true);
      assert.equal(renameMerge.strategyUsed, "branch");
      assert.match(renameMerge.fallbackReason ?? "", /overlap.*old\.txt/i);
      assert.equal(
        (await git(repo.root, ["rev-parse", "HEAD"])).trim(),
        renameMergeHead,
      );
      await assert.rejects(fs.stat(path.join(repo.root, "old.txt")));
      await assert.rejects(fs.stat(path.join(repo.root, "new.txt")));
      await git(repo.root, ["checkout", "--", "old.txt"]);

      // 2. Pre-existing MERGE_HEAD with nothing staged must fall back cleanly
      //    and preserve MERGE_HEAD / MERGE_MSG without calling merge --abort.
      const waveBRef = await createIntegrationCommit(
        "r-wave-b",
        renameBase,
        async (wt) => {
          await fs.writeFile(
            path.join(wt, "src/b.ts"),
            "export const b = 777;\n",
          );
        },
      );

      // 2a. git merge --no-commit --no-ff + git restore --staged .
      await git(repo.root, ["checkout", "-b", "other-merge-src", renameBase]);
      await fs.writeFile(
        path.join(repo.root, "src/a.ts"),
        "export const a = 888;\n",
      );
      await git(repo.root, ["add", "src/a.ts"]);
      await git(repo.root, ["commit", "-m", "other branch edit"]);

      await git(repo.root, ["checkout", "-b", "preexisting-merge", renameBase]);
      await git(repo.root, ["merge", "--no-commit", "--no-ff", "other-merge-src"]);
      await git(repo.root, ["restore", "--staged", "."]);
      const mergeHeadBefore = await fs.readFile(
        path.join(repo.root, ".git", "MERGE_HEAD"),
        "utf8",
      );
      const mergeMsgBefore = await fs.readFile(
        path.join(repo.root, ".git", "MERGE_MSG"),
        "utf8",
      );
      const preMergeRes = await wm.applyIntegration(waveBRef, "auto");
      assert.equal(preMergeRes.ok, true);
      assert.equal(preMergeRes.strategyUsed, "branch");
      assert.match(preMergeRes.fallbackReason ?? "", /merge.*in progress/i);
      assert.equal(
        await fs.readFile(path.join(repo.root, ".git", "MERGE_HEAD"), "utf8"),
        mergeHeadBefore,
      );
      assert.equal(
        await fs.readFile(path.join(repo.root, ".git", "MERGE_MSG"), "utf8"),
        mergeMsgBefore,
      );
      assert.equal(
        await fs.readFile(path.join(repo.root, "src/a.ts"), "utf8"),
        "export const a = 888;\n",
      );
      await git(repo.root, ["merge", "--abort"]);
      await git(repo.root, ["checkout", "--", "src/a.ts"]);

      // 2b. Pre-existing MERGE_HEAD from identical-tree/empty merge (completely clean status)
      await git(repo.root, ["checkout", "-b", "empty-merge-src", renameBase]);
      await git(repo.root, ["commit", "--allow-empty", "-m", "empty commit"]);
      await git(repo.root, ["checkout", "-b", "preexisting-empty-merge", renameBase]);
      await git(repo.root, ["merge", "--no-commit", "--no-ff", "empty-merge-src"]);
      assert.equal(await wm.isWorkingTreeClean(), true);
      const emptyMergeHeadBefore = await fs.readFile(
        path.join(repo.root, ".git", "MERGE_HEAD"),
        "utf8",
      );
      const emptyMergeMsgBefore = await fs.readFile(
        path.join(repo.root, ".git", "MERGE_MSG"),
        "utf8",
      );
      const emptyMergeRes = await wm.applyIntegration(waveBRef, "auto");
      assert.equal(emptyMergeRes.ok, true);
      assert.equal(emptyMergeRes.strategyUsed, "branch");
      assert.match(emptyMergeRes.fallbackReason ?? "", /merge.*in progress/i);
      assert.equal(
        await fs.readFile(path.join(repo.root, ".git", "MERGE_HEAD"), "utf8"),
        emptyMergeHeadBefore,
      );
      assert.equal(
        await fs.readFile(path.join(repo.root, ".git", "MERGE_MSG"), "utf8"),
        emptyMergeMsgBefore,
      );
      await git(repo.root, ["merge", "--abort"]);

      // 3. git add -N (intent-to-add) triggers staged-changes Guard 1 fallback cleanly.
      await git(repo.root, ["checkout", "-b", "intent-to-add-branch", renameBase]);
      await fs.writeFile(path.join(repo.root, "README.md"), "# Diverged for add -N\n");
      await git(repo.root, ["add", "README.md"]);
      await git(repo.root, ["commit", "-m", "diverge for add -N"]);
      await fs.writeFile(path.join(repo.root, "intent.txt"), "wip intent\n");
      await git(repo.root, ["add", "-N", "intent.txt"]);
      const intentRes = await wm.applyIntegration(waveBRef, "auto");
      assert.equal(intentRes.ok, true);
      assert.equal(intentRes.strategyUsed, "branch");
      assert.match(intentRes.fallbackReason ?? "", /staged.*intent\.txt/i);
      assert.equal(
        await fs.readFile(path.join(repo.root, "intent.txt"), "utf8"),
        "wip intent\n",
      );
      await git(repo.root, ["rm", "-f", "intent.txt"]);

      // 4. Unrelated unstaged edit + colliding untracked file falls back and preserves both.
      const addUntrackedRef = await createIntegrationCommit(
        "r-untracked-plus-dirty",
        renameBase,
        async (wt) => {
          await fs.writeFile(
            path.join(wt, "wave-new.ts"),
            "export const w = 1;\n",
          );
        },
      );
      await git(repo.root, ["checkout", "-b", "untracked-plus-dirty", renameBase]);
      await fs.writeFile(
        path.join(repo.root, "src/a.ts"),
        "export const a = 4242;\n",
      );
      await fs.writeFile(
        path.join(repo.root, "wave-new.ts"),
        "// user precious untracked file\n",
      );
      const untrackedPlusDirty = await wm.applyIntegration(
        addUntrackedRef,
        "auto",
      );
      assert.equal(untrackedPlusDirty.ok, true);
      assert.equal(untrackedPlusDirty.strategyUsed, "branch");
      assert.match(
        untrackedPlusDirty.fallbackReason ?? "",
        /untracked.*wave-new\.ts/i,
      );
      assert.equal(
        await fs.readFile(path.join(repo.root, "src/a.ts"), "utf8"),
        "export const a = 4242;\n",
      );
      assert.equal(
        await fs.readFile(path.join(repo.root, "wave-new.ts"), "utf8"),
        "// user precious untracked file\n",
      );
      await fs.rm(path.join(repo.root, "wave-new.ts"));
      await git(repo.root, ["checkout", "--", "src/a.ts"]);

      // 5. Diverged-branch overlap: both incomingPaths and localBranchPaths trigger fallback.
      await git(repo.root, ["checkout", "-b", "diverged-overlap", renameBase]);
      await fs.writeFile(
        path.join(repo.root, "src/a.ts"),
        "export const a = 9001;\n",
      );
      await git(repo.root, ["add", "src/a.ts"]);
      await git(repo.root, ["commit", "-m", "main edits src/a.ts"]);
      const divergedHead = (
        await git(repo.root, ["rev-parse", "HEAD"])
      ).trim();

      // 5a. incomingPaths overlap: wave edits src/b.ts, user has unstaged edit on src/b.ts
      await fs.writeFile(
        path.join(repo.root, "src/b.ts"),
        "export const b = 1111;\n",
      );
      const incomingOverlap = await wm.applyIntegration(waveBRef, "auto");
      assert.equal(incomingOverlap.ok, true);
      assert.equal(incomingOverlap.strategyUsed, "branch");
      assert.match(incomingOverlap.fallbackReason ?? "", /overlap.*src\/b\.ts/i);
      assert.equal(
        (await git(repo.root, ["rev-parse", "HEAD"])).trim(),
        divergedHead,
      );
      assert.equal(
        await fs.readFile(path.join(repo.root, "src/b.ts"), "utf8"),
        "export const b = 1111;\n",
      );
      await git(repo.root, ["checkout", "--", "src/b.ts"]);

      // 5b. localBranchPaths overlap: main edited src/a.ts since merge-base, user has unstaged edit on src/a.ts
      await fs.writeFile(
        path.join(repo.root, "src/a.ts"),
        "export const a = 2222;\n",
      );
      const localOverlap = await wm.applyIntegration(waveBRef, "auto");
      assert.equal(localOverlap.ok, true);
      assert.equal(localOverlap.strategyUsed, "branch");
      assert.match(localOverlap.fallbackReason ?? "", /overlap.*src\/a\.ts/i);
      assert.equal(
        (await git(repo.root, ["rev-parse", "HEAD"])).trim(),
        divergedHead,
      );
      assert.equal(
        await fs.readFile(path.join(repo.root, "src/a.ts"), "utf8"),
        "export const a = 2222;\n",
      );
      await git(repo.root, ["checkout", "--", "src/a.ts"]);

      // 6. Directory-vs-file overlap (pathsOverlap):
      //    wave replaces tracked directory `pkg/sub.ts` with regular file `pkg`
      //    while user has unstaged edit in `pkg/sub.ts`.
      await git(repo.root, ["checkout", "-b", "dir-file-overlap", renameBase]);
      await fs.mkdir(path.join(repo.root, "pkg"), { recursive: true });
      await fs.writeFile(
        path.join(repo.root, "pkg/sub.ts"),
        "export const sub = 1;\n",
      );
      await git(repo.root, ["add", "pkg/sub.ts"]);
      await git(repo.root, ["commit", "-m", "add pkg/sub.ts"]);
      const dirBase = (await git(repo.root, ["rev-parse", "HEAD"])).trim();
      const dirToFileRef = await createIntegrationCommit(
        "r-dir-to-file",
        dirBase,
        async (wt) => {
          await git(wt, ["rm", "-r", "pkg"]);
          await fs.writeFile(path.join(wt, "pkg"), "now a regular file\n");
        },
      );
      await fs.writeFile(
        path.join(repo.root, "pkg/sub.ts"),
        "export const sub = 99;\n",
      );
      const dirFileRes = await wm.applyIntegration(dirToFileRef, "auto");
      assert.equal(dirFileRes.ok, true);
      assert.equal(dirFileRes.strategyUsed, "branch");
      assert.match(dirFileRes.fallbackReason ?? "", /overlap.*pkg\/sub\.ts/i);
      assert.equal(
        (await git(repo.root, ["rev-parse", "HEAD"])).trim(),
        dirBase,
      );
      assert.equal(
        await fs.readFile(path.join(repo.root, "pkg/sub.ts"), "utf8"),
        "export const sub = 99;\n",
      );
      await git(repo.root, ["checkout", "--", "pkg/sub.ts"]);

      for (const id of [
        "r-rename",
        "r-wave-b",
        "r-untracked-plus-dirty",
        "r-dir-to-file",
      ]) {
        await wm.cleanupRunWorktrees(id, true);
      }
    } finally {
      await repo.cleanup();
    }
  });

  it("advanceCleanWorkerWorktree returns actual worker headSha when worker has unmerged commits and integration has not moved", async () => {
    const repo = await createTempRepo();
    try {
      const wm = await WorktreeManager.create(repo.root, {
        cacheRoot: repo.cacheRoot,
      });
      await wm.initIntegrationBranch("r-adv", repo.baseCommit);

      const wt = await wm.ensureWorkerWorktree("r-adv", "t1", repo.baseCommit);
      await fs.writeFile(path.join(wt, "src/a.ts"), "export const a = 42;\n");
      await git(wt, ["add", "src/a.ts"]);
      await git(wt, ["commit", "-m", "worker commit"]);
      const workerHead = (await git(wt, ["rev-parse", "HEAD"])).trim();
      assert.notEqual(workerHead, repo.baseCommit);

      const res = await wm.advanceCleanWorkerWorktree(
        "r-adv",
        "t1",
        repo.baseCommit,
        repo.baseCommit,
      );
      assert.equal(res.advanced, false);
      assert.equal(res.headSha, workerHead);

      // deleteSyntheticPaths normalizes relative paths consistently with recordSyntheticPaths
      wm.recordSyntheticPaths(wt, ["node_modules"]);
      assert.deepEqual(wm.getSyntheticPaths(wt), ["node_modules"]);
      wm.deleteSyntheticPaths(wt, ["./node_modules/"]);
      assert.deepEqual(wm.getSyntheticPaths(wt), []);

      // buildCleanGitEnv strips extended git override variables
      const cleaned = buildCleanGitEnv({
        PATH: "/usr/bin",
        GIT_DIR: "/x",
        GIT_WORK_TREE: "/x",
        GIT_INDEX_FILE: "/x",
        GIT_COMMON_DIR: "/x",
        GIT_OBJECT_DIRECTORY: "/x",
        GIT_ALTERNATE_OBJECT_DIRECTORIES: "/x",
        GIT_PREFIX: "sub/",
        GIT_SUPER_PREFIX: "super/",
        GIT_NAMESPACE: "ns",
        GIT_QUARANTINE_PATH: "/q",
      });
      assert.equal(cleaned.PATH, "/usr/bin");
      assert.equal(cleaned.GIT_TERMINAL_PROMPT, "0");
      for (const k of [
        "GIT_DIR",
        "GIT_WORK_TREE",
        "GIT_INDEX_FILE",
        "GIT_COMMON_DIR",
        "GIT_OBJECT_DIRECTORY",
        "GIT_ALTERNATE_OBJECT_DIRECTORIES",
        "GIT_PREFIX",
        "GIT_SUPER_PREFIX",
        "GIT_NAMESPACE",
        "GIT_QUARANTINE_PATH",
      ]) {
        assert.equal(k in cleaned, false, `Expected ${k} to be stripped`);
      }

      await wm.cleanupRunWorktrees("r-adv", true);
    } finally {
      await repo.cleanup();
    }
  });

  it("detects deterministic offline lockfile setup commands with --ignore-scripts and falls back cleanly on failure", async () => {
    // 1. Every entry in LOCKFILE_OFFLINE_SETUP_TABLE enforces --ignore-scripts
    assert.ok(LOCKFILE_OFFLINE_SETUP_TABLE.length >= 5);
    for (const entry of LOCKFILE_OFFLINE_SETUP_TABLE) {
      assert.match(
        entry.command,
        /--ignore-scripts/,
        `${entry.lockfile} command must pass --ignore-scripts`,
      );
    }

    // 2. Deterministic mapping per lockfile
    const cases: Array<[string, string]> = [
      ["pnpm-lock.yaml", "pnpm install --offline --frozen-lockfile --ignore-scripts"],
      ["package-lock.json", "npm ci --offline --ignore-scripts"],
      ["yarn.lock", "yarn install --frozen-lockfile --ignore-scripts"],
      ["bun.lock", "bun install --frozen-lockfile --ignore-scripts"],
      ["bun.lockb", "bun install --frozen-lockfile --ignore-scripts"],
    ];
    for (const [lockfile, expectedCmd] of cases) {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-troop-lock-"));
      try {
        assert.equal(await detectOfflineLockfileSetupCommand(dir), undefined);
        await fs.writeFile(path.join(dir, lockfile), "# lock\n");
        const detected = await detectOfflineLockfileSetupCommand(dir);
        assert.deepEqual(detected, { lockfile, command: expectedCmd });
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    }

    // 3. Auto-detected offline setup succeeds with --ignore-scripts (postinstall must NOT execute)
    //    and falls back cleanly to strategy="blocked" (never throws unhandled error) when offline install fails.
    const okRepo = await createTempRepo({
      ".gitignore": "node_modules/\npostinstall-ran.txt\n",
      "package.json": JSON.stringify({
        name: "lock-ok-test",
        version: "1.0.0",
        scripts: {
          postinstall: "node -e \"require('fs').writeFileSync('postinstall-ran.txt', 'ran')\"",
        },
      }),
      "package-lock.json": JSON.stringify({
        name: "lock-ok-test",
        version: "1.0.0",
        lockfileVersion: 3,
        requires: true,
        packages: { "": { name: "lock-ok-test", version: "1.0.0" } },
      }),
    });
    try {
      await fs.mkdir(path.join(okRepo.root, "node_modules/fake"), { recursive: true });
      await fs.writeFile(path.join(okRepo.root, "node_modules/fake/index.js"), "module.exports = 1;\n");
      const wmOk = await WorktreeManager.create(okRepo.root, { cacheRoot: okRepo.cacheRoot });
      const wtOk = await wmOk.ensureWorkerWorktree("r-lock-ok", "t1", okRepo.baseCommit);

      // Pre-flight allows root lockfile in auto mode so runtime offline auto-setup can attempt first
      const preFlightAuto = await wmOk.checkDependencyProvisioningPreFlight(
        { worktreeNodeModulesMode: "auto" },
        { taskOwnedPaths: ["package.json"] },
      );
      assert.equal(preFlightAuto.blocked, false);

      // Explicit setup_command mode still blocks pre-flight without worktreeSetupCommand
      const preFlightStrict = await wmOk.checkDependencyProvisioningPreFlight(
        { worktreeNodeModulesMode: "setup_command" },
        { taskOwnedPaths: ["package.json"] },
      );
      assert.equal(preFlightStrict.blocked, true);

      const okRes = await wmOk.provisionWorktreeDeps(
        wtOk,
        { worktreeNodeModulesMode: "auto" },
        { taskOwnedPaths: ["package.json"] },
      );
      assert.equal(okRes.strategy, "setup_command");
      // --ignore-scripts MUST prevent repo postinstall hook from running
      await assert.rejects(fs.stat(path.join(wtOk, "postinstall-ran.txt")));

      await wmOk.cleanupRunWorktrees("r-lock-ok", true);
    } finally {
      await okRepo.cleanup();
    }

    // 4. When offline install fails (missing uncached package), falls back cleanly to strategy="blocked"
    const failRepo = await createTempRepo({
      ".gitignore": "node_modules/\n",
      "package.json": JSON.stringify({
        name: "lock-fail-test",
        version: "1.0.0",
        dependencies: { "nonexistent-pkg-xyz-99999": "1.0.0" },
      }),
      "package-lock.json": JSON.stringify({
        name: "lock-fail-test",
        version: "1.0.0",
        lockfileVersion: 3,
        requires: true,
        packages: {
          "": {
            name: "lock-fail-test",
            version: "1.0.0",
            dependencies: { "nonexistent-pkg-xyz-99999": "1.0.0" },
          },
          "node_modules/nonexistent-pkg-xyz-99999": {
            version: "1.0.0",
            resolved: "https://registry.invalid/nonexistent-pkg-xyz-99999-1.0.0.tgz",
            integrity: "sha512-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==",
          },
        },
      }),
    });
    try {
      await fs.mkdir(path.join(failRepo.root, "node_modules/fake"), { recursive: true });
      await fs.writeFile(path.join(failRepo.root, "node_modules/fake/index.js"), "module.exports = 1;\n");
      const wmFail = await WorktreeManager.create(failRepo.root, { cacheRoot: failRepo.cacheRoot });
      const wtFail = await wmFail.ensureWorkerWorktree("r-lock-fail", "t1", failRepo.baseCommit);

      const res = await wmFail.provisionWorktreeDeps(
        wtFail,
        { worktreeNodeModulesMode: "auto" },
        { taskOwnedPaths: ["package.json"] },
      );
      assert.equal(res.strategy, "blocked");
      assert.match(res.error ?? "", /npm ci --offline --ignore-scripts/);
      assert.match(res.error ?? "", /Ensure repository dependencies are installed/);
      assert.doesNotMatch(res.error ?? "", /worktreeSetupCommand|TroopController/);

      await wmFail.cleanupRunWorktrees("r-lock-fail", true);
    } finally {
      await failRepo.cleanup();
    }
  });

  it("auto-falls back from offline lockfile to standard install and CoW to symlink in auto mode", async () => {
    // 1. Standard install fallback table covers all lockfiles
    assert.ok(LOCKFILE_STANDARD_SETUP_TABLE.length >= 5);
    const stdDir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-troop-std-lock-"));
    try {
      assert.equal(await detectStandardLockfileSetupCommand(stdDir), undefined);
      await fs.writeFile(path.join(stdDir, "package-lock.json"), "{}");
      const detected = await detectStandardLockfileSetupCommand(stdDir);
      assert.equal(detected?.lockfile, "package-lock.json");
      assert.match(detected?.command ?? "", /^npm ci/);
    } finally {
      await fs.rm(stdDir, { recursive: true, force: true });
    }

    // 2. In auto mode with no traps, if CoW clone fails on a locked/non-CoW path,
    //    auto-fallback switches seamlessly to symlink instead of blocking on setup_required!
    const repo = await createTempRepo({
      ".gitignore": "node_modules/\n",
      "package.json": JSON.stringify({ name: "cow-sym-fallback", version: "1.0.0" }),
    });
    const lockedDir = path.join(repo.root, "node_modules/locked-dir");
    try {
      await fs.mkdir(lockedDir, { recursive: true });
      await fs.writeFile(path.join(lockedDir, "file.js"), "module.exports = 1;\n");
      const wm = await WorktreeManager.create(repo.root, { cacheRoot: repo.cacheRoot });
      const wt = await wm.ensureWorkerWorktree("r-sym-fb", "t1", repo.baseCommit);

      if (process.getuid?.() !== 0) {
        await fs.chmod(lockedDir, 0o000);
        const res = await wm.provisionWorktreeDeps(wt, {
          worktreeNodeModulesMode: "auto",
        });
        assert.equal(res.strategy, "symlink");
        assert.equal(
          (await fs.lstat(path.join(wt, "node_modules"))).isSymbolicLink(),
          true,
        );
      }

      await wm.cleanupRunWorktrees("r-sym-fb", true);
    } finally {
      await fs.chmod(lockedDir, 0o755).catch(() => undefined);
      await repo.cleanup();
    }
  });
});
