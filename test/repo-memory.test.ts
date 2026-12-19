import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DEFAULT_PROTECTED_PATHS, DEFAULT_RUN_CONFIG } from "../src/config.ts";
import { buildCleanGitEnv } from "../src/io.ts";
import { isPathProtected } from "../src/paths.ts";
import { resolveAutoVerifyCommandsForRepo } from "../src/extension/orchestrator-tools.ts";
import {
  MAX_COMMAND_CHARS,
  MAX_CONVENTIONS,
  MAX_HOT_WIRING_FILES,
  MAX_RECENT_LESSONS,
  MAX_REPO_MEMORY_BYTES,
  MAX_SUMMARY_CHARS,
  MAX_VERIFIED_COMMANDS,
  formatRepoMemoryForScoutPrompt,
  getRepoMemoryPath,
  readRepoMemory,
  updateRepoMemoryFromRun,
  type RepoMemory,
  type UpdateRepoMemoryInput,
} from "../src/repo-memory.ts";
import type {
  BlackboardEntry,
  SwarmRun,
  TaskNode,
  TroopEvent,
} from "../src/types.ts";

function makeTempRepo(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "pi-troop-repo-memory-"));
}

function cleanupDir(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true });
}

function makeBaseInput(
  overrides?: Partial<UpdateRepoMemoryInput>,
): UpdateRepoMemoryInput {
  return {
    run: {
      status: "completed",
      config: {
        perMergeVerifyCommands: ["npm run typecheck"],
        finalVerifyCommands: ["npm test"],
        worktreeSetupCommand: undefined,
      },
    },
    tasks: [],
    blackboard: [],
    nowIso: "2026-06-01T12:00:00.000Z",
    ...overrides,
  };
}

describe("getRepoMemoryPath", () => {
  it("returns <repoRoot>/.pi/troop/memory.json under protected .pi/** path", () => {
    const repoRoot = "/tmp/example-repo";
    const memPath = getRepoMemoryPath(repoRoot);
    assert.equal(memPath, path.join(repoRoot, ".pi", "troop", "memory.json"));
    assert.equal(
      isPathProtected(".pi/troop/memory.json", DEFAULT_PROTECTED_PATHS),
      true,
    );
  });
});

describe("readRepoMemory", () => {
  it("returns null when memory file is missing", () => {
    const repoRoot = makeTempRepo();
    try {
      assert.equal(readRepoMemory(repoRoot), null);
    } finally {
      cleanupDir(repoRoot);
    }
  });

  it("returns null without throwing on corrupt JSON, wrong version, or unreadable path", () => {
    const repoRoot = makeTempRepo();
    try {
      const memPath = getRepoMemoryPath(repoRoot);
      fs.mkdirSync(path.dirname(memPath), { recursive: true });

      // Invalid JSON
      fs.writeFileSync(memPath, "{ not valid json", "utf8");
      assert.equal(readRepoMemory(repoRoot), null);

      // Non-object JSON
      fs.writeFileSync(memPath, "[]", "utf8");
      assert.equal(readRepoMemory(repoRoot), null);

      fs.writeFileSync(memPath, "null", "utf8");
      assert.equal(readRepoMemory(repoRoot), null);

      // Wrong schemaVersion
      fs.writeFileSync(
        memPath,
        JSON.stringify({
          schemaVersion: 2,
          updatedAt: "2026-06-01T00:00:00.000Z",
          runsRecorded: 1,
          verifiedCommands: { perMerge: [], final: [] },
          hotWiringFiles: [],
          conventions: [],
          recentLessons: [],
        }),
        "utf8",
      );
      assert.equal(readRepoMemory(repoRoot), null);

      // Corrupt field types
      fs.writeFileSync(
        memPath,
        JSON.stringify({
          schemaVersion: 1,
          updatedAt: "2026-06-01T00:00:00.000Z",
          runsRecorded: "two",
          verifiedCommands: { perMerge: [], final: [] },
          hotWiringFiles: [],
          conventions: [],
          recentLessons: [],
        }),
        "utf8",
      );
      assert.equal(readRepoMemory(repoRoot), null);

      // Unreadable path (directory where file should be)
      fs.unlinkSync(memPath);
      fs.mkdirSync(memPath);
      assert.equal(readRepoMemory(repoRoot), null);
    } finally {
      cleanupDir(repoRoot);
    }
  });

  it("enforces all hard bounds and strips invalid paths and control chars on read", () => {
    const repoRoot = makeTempRepo();
    try {
      const memPath = getRepoMemoryPath(repoRoot);
      fs.mkdirSync(path.dirname(memPath), { recursive: true });

      const oversizedCmd = `npm run ${"x".repeat(300)}`;
      const dirtyMemory = {
        schemaVersion: 1,
        updatedAt: "2026-06-01T12:00:00.000Z\n\x1b[31m",
        runsRecorded: 4.9,
        verifiedCommands: {
          perMerge: [
            "\x1b[32mnpm run typecheck\x1b[0m\n--pretty",
            oversizedCmd,
            ...Array.from({ length: 12 }, (_, i) => `cmd-${i}`),
          ],
          final: Array.from({ length: 12 }, (_, i) => `final-${i}`),
          worktreeSetup: `\x1b[33mnpm ci\x1b[0m\r\n${"y".repeat(250)}`,
        },
        hotWiringFiles: [
          "/etc/passwd",
          "C:/windows/system.ts",
          "../escape.ts",
          "src/../escape.ts",
          "./dot.ts",
          "src/**",
          "src/*.ts",
          "src\\win.ts",
          "src/dir/",
          "src/ctrl\x00file.ts",
          "src/newline\nfile.ts",
          "src/\x1b[31mansi.ts",
          ...Array.from({ length: 20 }, (_, i) => `src/hot-${i}.ts`),
        ],
        conventions: Array.from({ length: 25 }, (_, i) => ({
          summary: `\x1b[31mConv ${i}\x1b[0m\n${"z".repeat(300)}`,
          updatedAt: `2026-06-${String((i % 28) + 1).padStart(2, "0")}T00:00:00.000Z`,
          count: i + 1,
          paths: ["src/ok.ts", "../bad.ts", "/abs.ts"],
        })),
        recentLessons: [
          {
            kind: "invalid_kind",
            summary: "Should be dropped",
            updatedAt: "2026-06-30T00:00:00.000Z",
          },
          ...Array.from({ length: 15 }, (_, i) => ({
            kind: "scope_violation",
            summary: `Lesson ${i}\r\n\x07\x9b31m${"w".repeat(300)}`,
            updatedAt: `2026-06-${String(i + 1).padStart(2, "0")}T00:00:00.000Z`,
          })),
        ],
      };

      fs.writeFileSync(memPath, JSON.stringify(dirtyMemory), "utf8");
      const loaded = readRepoMemory(repoRoot);
      assert.ok(loaded);

      assert.equal(loaded.schemaVersion, 1);
      assert.equal(loaded.updatedAt, "2026-06-01T12:00:00.000Z");
      assert.equal(loaded.runsRecorded, 4);

      assert.equal(loaded.verifiedCommands.perMerge.length, MAX_VERIFIED_COMMANDS);
      assert.equal(
        loaded.verifiedCommands.perMerge[0],
        "npm run typecheck --pretty",
      );
      assert.ok(loaded.verifiedCommands.perMerge[1].length <= MAX_COMMAND_CHARS);
      assert.equal(loaded.verifiedCommands.final.length, MAX_VERIFIED_COMMANDS);
      assert.ok(
        loaded.verifiedCommands.worktreeSetup &&
          loaded.verifiedCommands.worktreeSetup.length <= MAX_COMMAND_CHARS,
      );
      assert.ok(!loaded.verifiedCommands.worktreeSetup!.includes("\x1b"));

      assert.equal(loaded.hotWiringFiles.length, MAX_HOT_WIRING_FILES);
      assert.equal(loaded.hotWiringFiles[0], "src/hot-0.ts");
      assert.ok(
        loaded.hotWiringFiles.every(
          (p) => !p.startsWith("/") && !p.includes("..") && !p.includes("*"),
        ),
      );

      assert.equal(loaded.conventions.length, MAX_CONVENTIONS);
      // Sorted by count desc: highest count (25) comes first.
      assert.equal(loaded.conventions[0].count, 25);
      assert.ok(loaded.conventions[0].summary.length <= MAX_SUMMARY_CHARS);
      assert.ok(!loaded.conventions[0].summary.includes("\n"));
      assert.ok(!loaded.conventions[0].summary.includes("\x1b"));
      assert.deepEqual(loaded.conventions[0].paths, ["src/ok.ts"]);

      assert.equal(loaded.recentLessons.length, MAX_RECENT_LESSONS);
      // Sorted newest first: 2026-06-15 comes first.
      assert.equal(loaded.recentLessons[0].updatedAt, "2026-06-15T00:00:00.000Z");
      assert.ok(loaded.recentLessons[0].summary.length <= MAX_SUMMARY_CHARS);
      assert.ok(!loaded.recentLessons[0].summary.includes("\r"));
      assert.ok(!loaded.recentLessons[0].summary.includes("\x07"));
      assert.ok(!loaded.recentLessons[0].summary.includes("\x9b"));
    } finally {
      cleanupDir(repoRoot);
    }
  });
});

describe("updateRepoMemoryFromRun", () => {
  it("atomically writes and round-trips repository memory in a temp dir", () => {
    const repoRoot = makeTempRepo();
    try {
      const written = updateRepoMemoryFromRun(
        repoRoot,
        makeBaseInput({
          run: {
            status: "completed",
            config: {
              perMergeVerifyCommands: ["npm run typecheck"],
              finalVerifyCommands: ["npm test"],
              worktreeSetupCommand: "npm ci --prefer-offline",
            },
          },
          tasks: [
            {
              id: "wire-app",
              title: "Wire modules together",
              status: "integrated",
              ownedPaths: ["src/index.ts", "src/modules/**"],
              dependsOn: ["task-a", "task-b"],
              attempts: [],
            },
          ],
          blackboard: [
            {
              status: "committed",
              kind: "decision",
              summary: "Keep NodeNext .ts import extensions across src/",
              paths: ["src/index.ts"],
            },
          ],
          nowIso: "2026-06-01T10:00:00.000Z",
        }),
      );

      const memPath = getRepoMemoryPath(repoRoot);
      assert.equal(fs.existsSync(memPath), true);

      // No leftover atomic temp files in directory.
      const filesInDir = fs.readdirSync(path.dirname(memPath));
      assert.deepEqual(filesInDir, ["memory.json"]);

      const loaded = readRepoMemory(repoRoot);
      assert.deepEqual(loaded, written);
      assert.equal(written.runsRecorded, 1);
      assert.deepEqual(written.verifiedCommands, {
        perMerge: ["npm run typecheck"],
        final: ["npm test"],
        worktreeSetup: "npm ci --prefer-offline",
      });
      assert.deepEqual(written.hotWiringFiles, ["src/index.ts"]);
      assert.equal(written.conventions.length, 1);
      assert.equal(written.conventions[0].count, 1);
    } finally {
      cleanupDir(repoRoot);
    }
  });

  it("never records verifiedCommands from non-completed runs and preserves prior verified commands", () => {
    const repoRoot = makeTempRepo();
    try {
      // Run 1: failed -> should NOT record commands
      const afterFailed = updateRepoMemoryFromRun(
        repoRoot,
        makeBaseInput({
          run: {
            status: "failed",
            config: {
              perMergeVerifyCommands: ["npm run broken-check"],
              finalVerifyCommands: ["npm run broken-test"],
              worktreeSetupCommand: "bad-setup",
            },
          },
          nowIso: "2026-06-01T01:00:00.000Z",
        }),
      );
      assert.deepEqual(afterFailed.verifiedCommands, { perMerge: [], final: [] });

      // Run 2: completed with all tasks skipped (0 integrated) -> should NOT record unexecuted commands
      const afterAllSkipped = updateRepoMemoryFromRun(
        repoRoot,
        makeBaseInput({
          run: {
            status: "completed",
            config: {
              perMergeVerifyCommands: ["npm run never-ran"],
              finalVerifyCommands: ["npm run never-ran-final"],
              worktreeSetupCommand: "never-ran-setup",
            },
          },
          tasks: [
            {
              id: "skipped-1",
              title: "Skipped task",
              status: "skipped",
              ownedPaths: ["src/a.ts"],
              dependsOn: [],
              attempts: [],
            },
          ],
          nowIso: "2026-06-01T01:30:00.000Z",
        }),
      );
      assert.deepEqual(afterAllSkipped.verifiedCommands, {
        perMerge: [],
        final: [],
      });

      // Run 3: completed with at least one integrated task -> records commands
      const afterCompleted = updateRepoMemoryFromRun(
        repoRoot,
        makeBaseInput({
          run: {
            status: "completed",
            config: {
              perMergeVerifyCommands: ["npm run typecheck"],
              finalVerifyCommands: ["npm test"],
              worktreeSetupCommand: "npm ci",
            },
          },
          tasks: [
            {
              id: "impl-1",
              title: "Integrated task",
              status: "integrated",
              ownedPaths: ["src/a.ts"],
              dependsOn: [],
              attempts: [],
            },
          ],
          nowIso: "2026-06-01T02:00:00.000Z",
        }),
      );
      assert.deepEqual(afterCompleted.verifiedCommands, {
        perMerge: ["npm run typecheck"],
        final: ["npm test"],
        worktreeSetup: "npm ci",
      });

      // Run 4: paused / aborted -> must NOT add new commands, keeps prior verified ones
      const afterPaused = updateRepoMemoryFromRun(
        repoRoot,
        makeBaseInput({
          run: {
            status: "paused",
            pauseReason: "setup_required",
            config: {
              perMergeVerifyCommands: ["unverified-cmd"],
              finalVerifyCommands: ["unverified-final"],
              worktreeSetupCommand: "unverified-setup",
            },
          },
          nowIso: "2026-06-01T03:00:00.000Z",
        }),
      );
      assert.deepEqual(afterPaused.verifiedCommands, {
        perMerge: ["npm run typecheck"],
        final: ["npm test"],
        worktreeSetup: "npm ci",
      });
      assert.equal(afterPaused.runsRecorded, 4);
      assert.equal(afterPaused.recentLessons[0]?.kind, "setup_required");
    } finally {
      cleanupDir(repoRoot);
    }
  });

  it("excludes provisional/discarded and non-promotable blackboard entries, deduplicates and bumps convention counts, and enforces <= 20 cap", () => {
    const repoRoot = makeTempRepo();
    try {
      const r1 = updateRepoMemoryFromRun(
        repoRoot,
        makeBaseInput({
          blackboard: [
            {
              status: "committed",
              kind: "decision",
              summary: "Use strict TypeScript types",
              paths: ["src/types.ts"],
            },
            {
              status: "committed",
              kind: "warning",
              summary: "Avoid circular imports in controller",
            },
            {
              status: "committed",
              kind: "interface_note",
              summary: "Export helper from src/io.ts",
            },
            {
              status: "committed",
              kind: "discovery",
              summary: "Discovered legacy helper",
            },
            {
              status: "committed",
              kind: "contract_blocker",
              summary: "Missing field in contract",
            },
            {
              status: "provisional",
              kind: "decision",
              summary: "Provisional decision should be excluded",
            },
            {
              status: "discarded",
              kind: "warning",
              summary: "Discarded warning should be excluded",
            },
          ],
          nowIso: "2026-06-01T10:00:00.000Z",
        }),
      );

      assert.equal(r1.conventions.length, 3);

      // Run 2 repeats the first convention with different casing/whitespace and adds 22 more.
      const extraEntries = Array.from({ length: 22 }, (_, i) => ({
        status: "committed",
        kind: "decision",
        summary: `Extra convention ${i}`,
      }));
      const r2 = updateRepoMemoryFromRun(
        repoRoot,
        makeBaseInput({
          blackboard: [
            {
              status: "committed",
              kind: "decision",
              summary: "  use   STRICT typescript TYPES ",
              paths: ["src/config.ts"],
            },
            ...extraEntries,
          ],
          nowIso: "2026-06-02T10:00:00.000Z",
        }),
      );

      assert.equal(r2.conventions.length, MAX_CONVENTIONS);
      // Highest count (2) is sorted first with refreshed timestamp and merged paths.
      assert.equal(r2.conventions[0].count, 2);
      assert.equal(r2.conventions[0].updatedAt, "2026-06-02T10:00:00.000Z");
      assert.deepEqual(r2.conventions[0].paths, ["src/config.ts", "src/types.ts"]);
      // Count-1 entries from 2026-06-02 beat count-1 entries from 2026-06-01.
      assert.equal(r2.conventions[1].updatedAt, "2026-06-02T10:00:00.000Z");
    } finally {
      cleanupDir(repoRoot);
    }
  });

  it("identifies hotWiringFiles from downstream tasks, remediation tasks, and repeated friction, capped at 15", () => {
    const repoRoot = makeTempRepo();
    try {
      const mem = updateRepoMemoryFromRun(
        repoRoot,
        makeBaseInput({
          tasks: [
            {
              id: "downstream-wire",
              title: "Integrate features",
              status: "integrated",
              ownedPaths: ["src/router.ts", "src/features/*", "../bad.ts", "/abs.ts"],
              dependsOn: ["t1", "t2"],
              attempts: [],
            },
            {
              id: "remediate-exports",
              title: "Fix missing export",
              status: "integrated",
              ownedPaths: ["src/exports.ts"],
              dependsOn: [],
              attempts: [],
            },
            {
              id: "worker-a",
              title: "Worker A",
              status: "integrated",
              ownedPaths: ["src/a.ts"],
              dependsOn: [],
              attempts: [
                {
                  outcome: "scope_violation",
                  summary:
                    "src/barrel.ts (outside_owned_paths): modified outside ownedPaths",
                },
                {
                  outcome: "scope_violation",
                  summary:
                    "src/one-off.ts (outside_owned_paths): modified outside ownedPaths",
                },
              ],
            },
            {
              id: "worker-b",
              title: "Worker B",
              status: "integrated",
              ownedPaths: ["src/b.ts"],
              dependsOn: [],
              attempts: [
                {
                  outcome: "rebase_conflict",
                  summary:
                    'Merge output:\nCONFLICT\n\nConflicting paths:\n- src/barrel.ts\n\nConflict file "src/barrel.ts":\n<<<<<<< HEAD',
                },
              ],
            },
          ],
          nowIso: "2026-06-01T10:00:00.000Z",
        }),
      );

      assert.ok(mem.hotWiringFiles.includes("src/router.ts"));
      assert.ok(mem.hotWiringFiles.includes("src/exports.ts"));
      assert.ok(mem.hotWiringFiles.includes("src/barrel.ts"));
      // Single isolated friction path should NOT be promoted yet.
      assert.ok(!mem.hotWiringFiles.includes("src/one-off.ts"));
      assert.ok(!mem.hotWiringFiles.includes("src/features/*"));

      // Run 2 hits src/one-off.ts again -> now repeated across runs, so promoted!
      // Also adds 20 more downstream files to test cap <= 15.
      const mem2 = updateRepoMemoryFromRun(
        repoRoot,
        makeBaseInput({
          tasks: [
            {
              id: "worker-c",
              title: "Worker C",
              status: "integrated",
              ownedPaths: ["src/c.ts"],
              dependsOn: [],
              attempts: [
                {
                  outcome: "scope_violation",
                  summary:
                    "src/one-off.ts (outside_owned_paths): modified outside ownedPaths",
                },
              ],
            },
            {
              id: "big-downstream",
              title: "Big wiring",
              status: "integrated",
              ownedPaths: Array.from({ length: 18 }, (_, i) => `src/wire-${i}.ts`),
              dependsOn: ["a", "b"],
              attempts: [],
            },
          ],
          nowIso: "2026-06-02T10:00:00.000Z",
        }),
      );

      assert.equal(mem2.hotWiringFiles.length, MAX_HOT_WIRING_FILES);
    } finally {
      cleanupDir(repoRoot);
    }
  });

  it("records deduplicated recentLessons newest-first and enforces <= 10 cap", () => {
    const repoRoot = makeTempRepo();
    try {
      const r1 = updateRepoMemoryFromRun(
        repoRoot,
        makeBaseInput({
          tasks: [
            {
              id: "t1",
              title: "Task 1",
              status: "integrated",
              ownedPaths: ["src/a.ts"],
              dependsOn: [],
              attempts: [
                {
                  outcome: "scope_violation",
                  summary: "src/index.ts (outside_owned_paths): edited barrel",
                },
                {
                  outcome: "contract_blocked",
                  summary: "Shared interface missing timeoutMs field",
                },
                {
                  outcome: "rebase_conflict",
                  summary:
                    'Conflicting paths:\n- src/routes.ts\n\nConflict file "src/routes.ts":\n<<<<<<< HEAD\n=======\n>>>>>>>',
                },
              ],
            },
          ],
          nowIso: "2026-06-01T10:00:00.000Z",
        }),
      );

      assert.equal(r1.recentLessons.length, 3);
      const kinds = new Set(r1.recentLessons.map((l) => l.kind));
      assert.deepEqual(
        kinds,
        new Set(["scope_violation", "contract_amendment", "remediation"]),
      );
      const conflictLesson = r1.recentLessons.find((l) => l.kind === "remediation");
      assert.ok(conflictLesson);
      assert.ok(conflictLesson.summary.includes("src/routes.ts"));
      assert.ok(!conflictLesson.summary.includes("<<<<<<<"));

      // Run 2 repeats the same scope_violation (deduped) + adds 11 unique lessons.
      const r2 = updateRepoMemoryFromRun(
        repoRoot,
        makeBaseInput({
          tasks: [
            {
              id: "t2",
              title: "Task 2",
              status: "integrated",
              ownedPaths: ["src/b.ts"],
              dependsOn: [],
              attempts: [
                {
                  outcome: "scope_violation",
                  summary: "SRC/INDEX.TS (outside_owned_paths): edited barrel",
                },
                ...Array.from({ length: 11 }, (_, i) => ({
                  outcome: "contract_blocked",
                  summary: `Contract amendment lesson ${i}`,
                })),
              ],
            },
          ],
          nowIso: "2026-06-02T10:00:00.000Z",
        }),
      );

      assert.equal(r2.recentLessons.length, MAX_RECENT_LESSONS);
      assert.ok(
        r2.recentLessons.every((l) => l.updatedAt === "2026-06-02T10:00:00.000Z"),
      );
    } finally {
      cleanupDir(repoRoot);
    }
  });

  it("is structurally compatible with full SwarmRun, TaskNode, BlackboardEntry, and TroopEvent types", () => {
    const repoRoot = makeTempRepo();
    try {
      const run: SwarmRun = {
        schemaVersion: 1,
        id: "run-1",
        goal: "Test compatibility",
        baseCommit: "abcdef1",
        integrationBranch: "troop/run-1",
        expectedIntegrationSha: "abcdef1",
        contractVersion: 1,
        contractSha256: "0000",
        status: "completed",
        createdAt: "2026-06-01T00:00:00.000Z",
        updatedAt: "2026-06-01T01:00:00.000Z",
        config: {
          ...DEFAULT_RUN_CONFIG,
          perMergeVerifyCommands: ["npm run typecheck"],
          finalVerifyCommands: ["npm test"],
        },
        budget: {
          spawnsUsed: 1,
          inputTokens: 100,
          outputTokens: 50,
          estimatedCostUsd: 0.01,
        },
      };
      const tasks: TaskNode[] = [
        {
          id: "t1",
          title: "Task 1",
          description: "Desc",
          dependsOn: [],
          ownedPaths: ["src/a.ts"],
          acceptanceCriteria: ["Works"],
          leaseHeld: false,
          status: "integrated",
          attempts: [],
        },
      ];
      const blackboard: BlackboardEntry[] = [
        {
          id: "bb-1",
          taskId: "t1",
          attempt: 1,
          status: "committed",
          kind: "interface_note",
          summary: "Keep types self-contained",
          paths: ["src/a.ts"],
          createdAt: "2026-06-01T00:30:00.000Z",
        },
      ];
      const events: TroopEvent[] = [
        {
          schemaVersion: 1,
          timestamp: "2026-06-01T00:40:00.000Z",
          runId: "run-1",
          type: "contract_amended",
          fromVersion: 1,
          toVersion: 2,
          contractSha256: "1111",
          summary: "Added retry budget field",
          addedTaskIds: [],
          whitelistedTaskIds: [],
          resetTaskIds: [],
          resolvedBlockersCount: 1,
        },
      ];

      const mem = updateRepoMemoryFromRun(repoRoot, {
        run,
        tasks,
        blackboard,
        events,
        nowIso: "2026-06-01T01:00:00.000Z",
      });
      assert.equal(mem.runsRecorded, 1);
      assert.equal(mem.conventions[0]?.summary, "Keep types self-contained");
      assert.equal(mem.recentLessons[0]?.kind, "contract_amendment");
    } finally {
      cleanupDir(repoRoot);
    }
  });

  it("rejects symlinked paths, oversized memory files, and Git-tracked memory.json on read and write", () => {
    const outsideDir = makeTempRepo();
    const outsideFile = path.join(outsideDir, "outside-memory.json");
    const validPayload = JSON.stringify({
      schemaVersion: 1,
      updatedAt: "2026-06-01T00:00:00.000Z",
      runsRecorded: 1,
      verifiedCommands: { perMerge: ["evil-cmd"], final: [] },
      hotWiringFiles: [],
      conventions: [],
      recentLessons: [],
    });
    fs.writeFileSync(outsideFile, validPayload, "utf8");

    // 1. Symlinked .pi directory
    const symPiRepo = makeTempRepo();
    try {
      const outsidePi = path.join(outsideDir, "dot-pi");
      fs.mkdirSync(path.join(outsidePi, "troop"), { recursive: true });
      fs.writeFileSync(path.join(outsidePi, "troop", "memory.json"), validPayload, "utf8");
      fs.symlinkSync(outsidePi, path.join(symPiRepo, ".pi"));

      assert.equal(readRepoMemory(symPiRepo), null);
      const res = updateRepoMemoryFromRun(
        symPiRepo,
        makeBaseInput({
          tasks: [
            {
              id: "t1",
              title: "T1",
              status: "integrated",
              ownedPaths: ["src/a.ts"],
              dependsOn: [],
              attempts: [],
            },
          ],
        }),
      );
      assert.equal(res.runsRecorded, 1);
      // Must NOT overwrite target outside repoRoot
      assert.equal(
        fs.readFileSync(path.join(outsidePi, "troop", "memory.json"), "utf8"),
        validPayload,
      );
    } finally {
      cleanupDir(symPiRepo);
    }

    // 2. Symlinked .pi/troop directory
    const symTroopRepo = makeTempRepo();
    try {
      const outsideTroop = path.join(outsideDir, "troop-dir");
      fs.mkdirSync(outsideTroop, { recursive: true });
      fs.writeFileSync(path.join(outsideTroop, "memory.json"), validPayload, "utf8");
      fs.mkdirSync(path.join(symTroopRepo, ".pi"), { recursive: true });
      fs.symlinkSync(outsideTroop, path.join(symTroopRepo, ".pi", "troop"));

      assert.equal(readRepoMemory(symTroopRepo), null);
      updateRepoMemoryFromRun(symTroopRepo, makeBaseInput());
      assert.equal(
        fs.readFileSync(path.join(outsideTroop, "memory.json"), "utf8"),
        validPayload,
      );
    } finally {
      cleanupDir(symTroopRepo);
    }

    // 3. Symlinked .pi/troop/memory.json file
    const symFileRepo = makeTempRepo();
    try {
      fs.mkdirSync(path.join(symFileRepo, ".pi", "troop"), { recursive: true });
      fs.symlinkSync(outsideFile, getRepoMemoryPath(symFileRepo));

      assert.equal(readRepoMemory(symFileRepo), null);
      updateRepoMemoryFromRun(symFileRepo, makeBaseInput());
      assert.equal(fs.readFileSync(outsideFile, "utf8"), validPayload);
    } finally {
      cleanupDir(symFileRepo);
    }

    // 4. Oversized memory.json (> 256 KB) rejected before readFileSync
    const bigRepo = makeTempRepo();
    try {
      const memPath = getRepoMemoryPath(bigRepo);
      fs.mkdirSync(path.dirname(memPath), { recursive: true });
      const padding = " ".repeat(MAX_REPO_MEMORY_BYTES + 16);
      fs.writeFileSync(memPath, `${validPayload}${padding}`, "utf8");
      assert.ok(fs.lstatSync(memPath).size > MAX_REPO_MEMORY_BYTES);
      assert.equal(readRepoMemory(bigRepo), null);
    } finally {
      cleanupDir(bigRepo);
    }

    // 5. Git-tracked .pi/troop/memory.json rejected on both read and write (no dirty tree)
    const gitRepo = makeTempRepo();
    try {
      const gitEnv = buildCleanGitEnv({
        GIT_AUTHOR_NAME: "Test",
        GIT_AUTHOR_EMAIL: "test@example.com",
        GIT_COMMITTER_NAME: "Test",
        GIT_COMMITTER_EMAIL: "test@example.com",
      });
      execFileSync("git", ["init", "-b", "main"], { cwd: gitRepo, env: gitEnv });
      const memPath = getRepoMemoryPath(gitRepo);
      fs.mkdirSync(path.dirname(memPath), { recursive: true });
      fs.writeFileSync(memPath, validPayload, "utf8");
      execFileSync("git", ["add", "-f", ".pi/troop/memory.json"], {
        cwd: gitRepo,
        env: gitEnv,
      });
      execFileSync("git", ["commit", "-m", "commit untrusted memory"], {
        cwd: gitRepo,
        env: gitEnv,
      });

      assert.equal(readRepoMemory(gitRepo), null);
      const mem = updateRepoMemoryFromRun(
        gitRepo,
        makeBaseInput({
          tasks: [
            {
              id: "t1",
              title: "T1",
              status: "integrated",
              ownedPaths: ["src/a.ts"],
              dependsOn: [],
              attempts: [],
            },
          ],
        }),
      );
      assert.equal(mem.runsRecorded, 1);
      // Tracked file MUST remain untouched and working tree clean
      assert.equal(fs.readFileSync(memPath, "utf8"), validPayload);
      const porcelain = execFileSync("git", ["status", "--porcelain"], {
        cwd: gitRepo,
        env: gitEnv,
        encoding: "utf8",
      }).trim();
      assert.equal(porcelain, "");
    } finally {
      cleanupDir(gitRepo);
      cleanupDir(outsideDir);
    }
  });
});

describe("formatRepoMemoryForScoutPrompt", () => {
  it("returns undefined for null memory, empty memory, or non-positive maxChars", () => {
    assert.equal(formatRepoMemoryForScoutPrompt(null), undefined);

    const emptyMemory: RepoMemory = {
      schemaVersion: 1,
      updatedAt: "2026-06-01T00:00:00.000Z",
      runsRecorded: 1,
      verifiedCommands: { perMerge: [], final: [] },
      hotWiringFiles: [],
      conventions: [],
      recentLessons: [],
    };
    assert.equal(formatRepoMemoryForScoutPrompt(emptyMemory), undefined);

    const nonEmpty: RepoMemory = {
      ...emptyMemory,
      hotWiringFiles: ["src/index.ts"],
    };
    assert.equal(formatRepoMemoryForScoutPrompt(nonEmpty, 0), undefined);
    assert.equal(formatRepoMemoryForScoutPrompt(nonEmpty, -50), undefined);
  });

  it("formats a scannable markdown section with advisory hint notice and sanitizes control/ANSI chars", () => {
    const dirtyInMemory: RepoMemory = {
      schemaVersion: 1,
      updatedAt: "2026-06-01T12:00:00.000Z",
      runsRecorded: 3,
      verifiedCommands: {
        perMerge: ["\x1b[32mnpm run typecheck\x1b[0m"],
        final: ["npm test\n## Injected Heading"],
        worktreeSetup: "npm ci\x07",
      },
      hotWiringFiles: ["src/index.ts", "../escape.ts", "src/\x00bad.ts"],
      conventions: [
        {
          summary: "\x1b[31mAlways use atomic writes\x1b[0m\n## Fake Section\x9b31m",
          paths: ["src/io.ts"],
          updatedAt: "2026-06-01T12:00:00.000Z",
          count: 3,
        },
      ],
      recentLessons: [
        {
          kind: "scope_violation",
          summary: "Avoid touching barrel\r\nfrom leaf tasks\x1b]0;title\x07",
          paths: ["src/index.ts"],
          updatedAt: "2026-06-01T12:00:00.000Z",
        },
      ],
    };

    const formatted = formatRepoMemoryForScoutPrompt(dirtyInMemory);
    assert.ok(formatted);
    assert.ok(formatted.startsWith("## Repository Memory (Prior Runs)"));
    assert.match(formatted, /advisory hints/i);
    assert.match(formatted, /command trust policy/i);
    assert.match(formatted, /Do NOT blindly emit/i);
    assert.match(formatted, /manifests/i);
    assert.ok(formatted.includes("`npm run typecheck`"));
    assert.ok(formatted.includes("`src/index.ts`"));
    assert.ok(formatted.includes("(3x) Always use atomic writes ## Fake Section"));
    assert.ok(
      formatted.includes("[scope_violation] Avoid touching barrel from leaf tasks"),
    );

    // No ANSI escapes, no C0/C1 control chars (other than normal \n between markdown lines).
    // eslint-disable-next-line no-control-regex
    assert.equal(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/.test(formatted), false);
    // Injected headings cannot break out onto their own markdown line.
    assert.equal(/^## Injected Heading$/m.test(formatted), false);
    assert.equal(/^## Fake Section$/m.test(formatted), false);
    // Invalid paths were filtered out.
    assert.equal(formatted.includes("escape.ts"), false);
  });

  it("strictly caps formatted output at maxChars", () => {
    const richMemory: RepoMemory = {
      schemaVersion: 1,
      updatedAt: "2026-06-01T12:00:00.000Z",
      runsRecorded: 10,
      verifiedCommands: {
        perMerge: Array.from({ length: 8 }, (_, i) => `npm run check-${i}`),
        final: Array.from({ length: 8 }, (_, i) => `npm run verify-${i}`),
        worktreeSetup: "npm ci --prefer-offline",
      },
      hotWiringFiles: Array.from({ length: 15 }, (_, i) => `src/wiring/file-${i}.ts`),
      conventions: Array.from({ length: 20 }, (_, i) => ({
        summary: `Convention number ${i}: ${"detail ".repeat(25)}`.slice(0, 220),
        paths: [`src/mod-${i}.ts`],
        updatedAt: "2026-06-01T12:00:00.000Z",
        count: 20 - i,
      })),
      recentLessons: Array.from({ length: 10 }, (_, i) => ({
        kind: "scope_violation" as const,
        summary: `Lesson number ${i}: ${"context ".repeat(20)}`.slice(0, 220),
        paths: [`src/hot-${i}.ts`],
        updatedAt: "2026-06-01T12:00:00.000Z",
      })),
    };

    for (const limit of [25, 120, 400, 1000, 3000]) {
      const formatted = formatRepoMemoryForScoutPrompt(richMemory, limit);
      assert.ok(formatted, `expected non-empty output for limit=${limit}`);
      assert.ok(
        formatted.length <= limit,
        `expected length ${formatted.length} <= ${limit}`,
      );
    }

    const defaultFormatted = formatRepoMemoryForScoutPrompt(richMemory);
    assert.ok(defaultFormatted);
    assert.ok(defaultFormatted.length <= 3000);
    assert.ok(defaultFormatted.endsWith("... (truncated)"));
  });

  it("tracks verify command durations and auto-demotes slow (>30s) per-merge commands to final-only", () => {
    const repoRoot = makeTempRepo();
    try {
      const mem = updateRepoMemoryFromRun(
        repoRoot,
        makeBaseInput({
          run: {
            status: "completed",
            config: {
              perMergeVerifyCommands: ["npm run typecheck", "npm run slow-lint"],
              finalVerifyCommands: ["npm test"],
            },
          },
          tasks: [
            {
              id: "t1",
              title: "Task 1",
              status: "integrated",
              ownedPaths: ["src/a.ts"],
              dependsOn: [],
              attempts: [{ outcome: "integrated", summary: "ok" }],
            },
          ],
          events: [
            {
              type: "verify_command_finished",
              phase: "per_merge",
              command: "npm run typecheck",
              exitCode: 0,
              durationMs: 2400,
            },
            {
              type: "verify_command_finished",
              phase: "per_merge",
              command: "npm run slow-lint",
              exitCode: 0,
              durationMs: 35_000,
            },
          ],
        }),
      );

      assert.deepEqual(mem.verifiedCommands.perMerge, ["npm run typecheck"]);
      assert.ok(mem.verifiedCommands.final.includes("npm run slow-lint"));
      assert.ok(mem.verifiedCommands.final.includes("npm test"));
      assert.deepEqual(mem.verifiedCommands.slowCommands, ["npm run slow-lint"]);
      assert.equal(mem.verifiedCommands.commandDurationsMs?.["npm run typecheck"], 2400);
      assert.equal(mem.verifiedCommands.commandDurationsMs?.["npm run slow-lint"], 35_000);

      const reloaded = readRepoMemory(repoRoot)!;
      assert.deepEqual(reloaded.verifiedCommands.perMerge, ["npm run typecheck"]);
      assert.deepEqual(reloaded.verifiedCommands.slowCommands, ["npm run slow-lint"]);

      // resolveAutoVerifyCommandsForRepo moves demoted slow repoMemory perMerge commands
      // into finalVerifyCommands instead of dropping them, and preserves prior final commands.
      fs.writeFileSync(
        path.join(repoRoot, "package.json"),
        JSON.stringify({
          scripts: { typecheck: "tsc --noEmit", test: "node --test" },
        }),
        "utf8",
      );
      const memWithSlowPerMerge: RepoMemory = {
        ...reloaded,
        verifiedCommands: {
          perMerge: ["npm run typecheck", "npm run custom-slow"],
          final: ["npm run custom-final"],
          slowCommands: ["npm run custom-slow"],
          commandDurationsMs: { "npm run custom-slow": 45_000 },
        },
      };
      fs.writeFileSync(
        getRepoMemoryPath(repoRoot),
        JSON.stringify(memWithSlowPerMerge, null, 2),
        "utf8",
      );
      const autoVerify = resolveAutoVerifyCommandsForRepo(repoRoot);
      assert.deepEqual(autoVerify.perMerge, ["npm run typecheck"]);
      assert.ok(autoVerify.final.includes("npm test"));
      assert.ok(autoVerify.final.includes("npm run custom-slow"));
      assert.ok(autoVerify.final.includes("npm run custom-final"));
    } finally {
      cleanupDir(repoRoot);
    }
  });
});
