import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { DEFAULT_PROTECTED_PATHS, resolveRunConfig } from "../src/config.ts";
import {
  classifyBlocksTargets,
  countFailedAttempts,
  countInterruptedAttempts,
  findConcurrentOwnedPathConflicts,
  isMergeEligible,
  isTaskSpliceable,
  recomputeTaskStates,
  selectNextDispatchTasks,
  selectNextMergeTask,
  validateDag,
} from "../src/dag.ts";
import {
  arbitrateAttemptProposalsOnIntegrate,
  arbitrateDeferredProposals,
} from "../src/proposals.ts";
import {
  TroopStore,
  MAX_BLACKBOARD_ENTRIES_PER_ATTEMPT,
  MAX_BLACKBOARD_SUMMARY_LENGTH,
  MAX_PROPOSALS_PER_ATTEMPT,
  findActiveRun,
  getTroopDir,
  getRunDir,
  listRuns,
} from "../src/store.ts";
import type { TaskAttempt, TaskNode } from "../src/types.ts";

const tempDirs: string[] = [];

function makeTempRepo(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "pi-troop-store-dag-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeTask(
  overrides: Partial<TaskNode> & Pick<TaskNode, "id" | "ownedPaths">,
): TaskNode {
  return {
    title: `Task ${overrides.id}`,
    description: `Description for ${overrides.id}`,
    dependsOn: [],
    acceptanceCriteria: ["Passes tests"],
    proposalDepth: 0,
    leaseHeld: false,
    status: "pending",
    attempts: [],
    ...overrides,
  };
}

function makeAttempt(
  attempt: number,
  outcome: TaskAttempt["outcome"],
): TaskAttempt {
  return {
    attempt,
    contractVersion: 1,
    baseIntegrationSha: "aaaa1111",
    attemptBaseSha: "aaaa1111",
    outcome,
    summary: `attempt ${attempt} ${outcome}`,
    startedAt: "2026-12-10T00:00:00.000Z",
    endedAt: "2026-12-10T00:01:00.000Z",
  };
}

describe("TroopStore SQLite WAL persistence & transactions", () => {
  it("creates, reads, updates runs, tracks budget, and enforces single active run per repo", () => {
    const repo = makeTempRepo();
    assert.equal(getTroopDir(repo), path.join(repo, ".pi", "troop"));
    assert.equal(getRunDir(repo, "run-1"), path.join(repo, ".pi", "troop", "run-1"));
    assert.deepEqual(listRuns(repo), []);
    assert.equal(findActiveRun(repo), undefined);

    const store1 = new TroopStore(repo, "run-1");
    try {
      const created = store1.createRun({
        goal: "Refactor auth",
        baseCommit: "abc123",
        config: { maxConcurrency: 3 },
      });
      assert.equal(created.schemaVersion, 1);
      assert.equal(created.id, "run-1");
      assert.equal(created.integrationBranch, "troop/run-1/integration");
      assert.equal(created.expectedIntegrationSha, "abc123");
      assert.equal(created.status, "running");
      assert.equal(created.config.maxConcurrency, 3);
      assert.equal(created.config.maxQueuedForMerge, 3);

      // Active run discovery works while WAL connection is open
      const active = findActiveRun(repo);
      assert.equal(active?.id, "run-1");
      assert.equal(listRuns(repo).length, 1);

      // Second active run in same repo is rejected with current v0.14+ UX guidance (no stale deleted commands)
      const store2 = new TroopStore(repo, "run-2");
      try {
        assert.throws(
          () => store2.createRun({ goal: "Second run", baseCommit: "abc123" }),
          (err: unknown) => {
            assert.ok(err instanceof Error);
            assert.match(err.message, /Active pi-troop run "run-1"/);
            assert.match(err.message, /\/troop stop/);
            assert.doesNotMatch(
              err.message,
              /\/troop status|\/troop resume|\/troop abort/,
            );
            return true;
          },
        );
      } finally {
        store2.close();
      }

      // Pause & resume clear pauseReason cleanly
      const paused = store1.updateRun({
        status: "paused",
        pauseReason: "user",
      });
      assert.equal(paused.status, "paused");
      assert.equal(paused.pauseReason, "user");

      const resumed = store1.updateRun({
        status: "running",
        pauseReason: null,
        contractVersion: 1,
        contractSha256: "deadbeef",
      });
      assert.equal(resumed.status, "running");
      assert.equal(resumed.pauseReason, undefined);
      assert.equal(resumed.contractVersion, 1);

      // Budget accounting
      const b1 = store1.addBudgetUsage(
        { inputTokens: 1000, outputTokens: 250, costUsd: 0.05 },
        true,
      );
      const b2 = store1.addBudgetUsage(
        { inputTokens: 500, outputTokens: 100, costUsd: 0.02 },
        true,
      );
      assert.deepEqual(b1, {
        spawnsUsed: 1,
        inputTokens: 1000,
        outputTokens: 250,
        estimatedCostUsd: 0.05,
      });
      assert.equal(b2.spawnsUsed, 2);
      assert.equal(b2.inputTokens, 1500);
      assert.equal(b2.outputTokens, 350);
      assert.ok(Math.abs(b2.estimatedCostUsd - 0.07) < 1e-9);

      // Complete run-1 -> allows creating run-2
      store1.updateRun({ status: "completed" });
      assert.equal(findActiveRun(repo), undefined);

      const store2b = new TroopStore(repo, "run-2");
      try {
        const run2 = store2b.createRun({
          goal: "Second run",
          baseCommit: "def456",
          status: "running",
        });
        assert.equal(run2.id, "run-2");
        assert.equal(findActiveRun(repo)?.id, "run-2");
        assert.equal(listRuns(repo).length, 2);
      } finally {
        store2b.close();
      }
    } finally {
      store1.close();
    }
  });

  it("persists default scoutToolBudget/verifierToolBudget, preserves custom budgets, and honors explicit null unlimited opt-out across SQLite reload", () => {
    const repo = makeTempRepo();
    const storeLegacy = new TroopStore(repo, "legacy-budgets");
    try {
      storeLegacy.createRun({
        goal: "Legacy run",
        baseCommit: "abc123",
        status: "completed",
      });
    } finally {
      storeLegacy.close();
    }

    // Verify new runs persist sensible default tool budgets while keeping other optional caps omitted
    const dbPath = path.join(getRunDir(repo, "legacy-budgets"), "state.sqlite");
    const rawDb = new DatabaseSync(dbPath);
    try {
      const row = rawDb
        .prepare("SELECT config_json FROM runs WHERE id = ?")
        .get("legacy-budgets") as { config_json: string };
      const parsed = JSON.parse(row.config_json) as Record<string, unknown>;
      assert.deepEqual(parsed.scoutToolBudget, { soft: 20, hard: 25 });
      assert.deepEqual(parsed.verifierToolBudget, { soft: 20, hard: 25 });
      assert.equal("maxTotalSpawns" in parsed, false);
      assert.equal("maxBudgetUsd" in parsed, false);
      assert.equal("subagentTimeoutMs" in parsed, false);

      parsed.scoutToolBudget = { soft: 25, hard: 40 };
      parsed.verifierToolBudget = { soft: 12, hard: 20 };
      parsed.maxTotalSpawns = 32;
      parsed.maxBudgetUsd = 5.5;
      parsed.subagentTimeoutMs = 900_000;
      rawDb
        .prepare("UPDATE runs SET config_json = ? WHERE id = ?")
        .run(JSON.stringify(parsed), "legacy-budgets");
    } finally {
      rawDb.close();
    }

    const reopened = new TroopStore(repo, "legacy-budgets");
    try {
      const run = reopened.getRun()!;
      assert.deepEqual(run.config.scoutToolBudget, { soft: 25, hard: 40 });
      assert.deepEqual(run.config.verifierToolBudget, { soft: 12, hard: 20 });
      assert.equal(run.config.maxTotalSpawns, 32);
      assert.equal(run.config.maxBudgetUsd, 5.5);
      assert.equal(run.config.subagentTimeoutMs, 900_000);
    } finally {
      reopened.close();
    }

    // Verify explicit null opt-out resolves to unlimited while omitted legacy fields fall back to safe defaults
    const rawDb2 = new DatabaseSync(dbPath);
    try {
      const row = rawDb2
        .prepare("SELECT config_json FROM runs WHERE id = ?")
        .get("legacy-budgets") as { config_json: string };
      const parsed = JSON.parse(row.config_json) as Record<string, unknown>;
      parsed.scoutToolBudget = null;
      delete parsed.verifierToolBudget;
      parsed.maxTotalSpawns = null;
      parsed.maxBudgetUsd = null;
      parsed.subagentTimeoutMs = null;
      rawDb2
        .prepare("UPDATE runs SET config_json = ? WHERE id = ?")
        .run(JSON.stringify(parsed), "legacy-budgets");
    } finally {
      rawDb2.close();
    }

    const reopened2 = new TroopStore(repo, "legacy-budgets");
    try {
      const run = reopened2.getRun()!;
      assert.equal(run.config.scoutToolBudget, undefined);
      assert.equal("scoutToolBudget" in run.config, false);
      assert.deepEqual(run.config.verifierToolBudget, { soft: 20, hard: 25 });
      assert.equal(run.config.maxTotalSpawns, undefined);
      assert.equal(run.config.maxBudgetUsd, undefined);
      assert.equal(run.config.subagentTimeoutMs, undefined);
      assert.equal("maxTotalSpawns" in run.config, false);
      assert.equal("maxBudgetUsd" in run.config, false);
      assert.equal("subagentTimeoutMs" in run.config, false);
    } finally {
      reopened2.close();
    }

    // Verify explicit null unlimited opt-out passed to createRun survives full SQLite round-trip
    const storeUnlimited = new TroopStore(repo, "unlimited-budgets");
    try {
      const created = storeUnlimited.createRun({
        goal: "Explicit unlimited opt-out",
        baseCommit: "abc123",
        status: "completed",
        config: {
          scoutToolBudget: null,
          verifierToolBudget: null,
        },
      });
      assert.equal(created.config.scoutToolBudget, undefined);
      assert.equal(created.config.verifierToolBudget, undefined);
    } finally {
      storeUnlimited.close();
    }

    const reopenedUnlimited = new TroopStore(repo, "unlimited-budgets");
    try {
      const reloaded = reopenedUnlimited.getRun()!;
      assert.equal(reloaded.config.scoutToolBudget, undefined);
      assert.equal(reloaded.config.verifierToolBudget, undefined);
      assert.equal("scoutToolBudget" in reloaded.config, false);
      assert.equal("verifierToolBudget" in reloaded.config, false);
    } finally {
      reopenedUnlimited.close();
    }
  });

  it("rolls back failed transactions (top-level and nested savepoints)", () => {
    const repo = makeTempRepo();
    const store = new TroopStore(repo, "tx-test");
    try {
      store.createRun({ goal: "Tx test", baseCommit: "abc" });
      store.insertTasks([
        {
          id: "t1",
          title: "Task 1",
          description: "Desc",
          dependsOn: [],
          ownedPaths: ["src/a.ts"],
          acceptanceCriteria: ["ok"],
        },
      ]);

      // Top-level rollback
      assert.throws(() => {
        store.transaction(() => {
          store.updateTask("t1", { status: "running", leaseHeld: true });
          throw new Error("boom");
        });
      }, /boom/);

      const afterTopRollback = store.getTask("t1")!;
      assert.equal(afterTopRollback.status, "pending");
      assert.equal(afterTopRollback.leaseHeld, false);

      // Nested savepoint rollback preserves outer work
      store.transaction(() => {
        store.updateTask("t1", { status: "ready" });
        assert.throws(() => {
          store.transaction(() => {
            store.updateTask("t1", { status: "running", leaseHeld: true });
            throw new Error("inner boom");
          });
        }, /inner boom/);
      });

      const afterNested = store.getTask("t1")!;
      assert.equal(afterNested.status, "ready");
      assert.equal(afterNested.leaseHeld, false);
    } finally {
      store.close();
    }
  });

  it("persists tasks, attempts, contracts.md SHA-256 verification, and events.jsonl", () => {
    const repo = makeTempRepo();
    const store = new TroopStore(repo, "artifacts-1");
    try {
      store.createRun({ goal: "Persist artifacts", baseCommit: "1111" });
      store.insertTasks([
        {
          id: "t1",
          title: "Foundation",
          description: "Base types",
          dependsOn: [],
          ownedPaths: ["src/types.ts"],
          acceptanceCriteria: ["Compiles"],
          verifyCommands: ["npm test"],
          skipPerMergeVerify: true,
          skipVerifier: true,
        },
      ]);

      const attempt1: TaskAttempt = {
        ...makeAttempt(1, "verifier_rejected"),
        runId: "child-1",
        verifiedIntegrationSha: "1111",
        workerHeadSha: "2222",
        verdict: {
          pass: false,
          blockers: [
            {
              category: "correctness_bug",
              path: "src/types.ts",
              line: 10,
              description: "Missing field",
              requiredFix: "Add field",
            },
          ],
          nonBlockingNotes: ["Nice naming"],
        },
      };
      store.recordAttempt("t1", attempt1);

      const loaded = store.getTask("t1")!;
      assert.deepEqual(loaded.verifyCommands, ["npm test"]);
      assert.equal(loaded.skipPerMergeVerify, true);
      assert.equal(loaded.skipVerifier, true);
      assert.equal(loaded.attempts.length, 1);
      assert.deepEqual(loaded.attempts[0], attempt1);

      // contracts.md write, verify, and tamper detection
      const { sha256: hash } = store.writeContracts("# Frozen Contracts\n");
      const readOk = store.readContracts(hash);
      assert.equal(readOk.markdown, "# Frozen Contracts\n");
      assert.equal(readOk.sha256, hash);

      writeFileSync(store.contractsPath, "# Tampered\n", "utf8");
      assert.throws(() => store.readContracts(hash), /SHA-256 mismatch/);

      // events.jsonl append & read
      store.appendEvent({
        schemaVersion: 1,
        timestamp: "2026-12-10T00:00:00.000Z",
        runId: "artifacts-1",
        type: "run_created",
        goal: "Persist artifacts",
        baseCommit: "1111",
      });
      store.appendEvent({
        schemaVersion: 1,
        timestamp: "2026-12-10T00:01:00.000Z",
        runId: "artifacts-1",
        type: "lease_acquired",
        taskId: "t1",
        ownedPaths: ["src/types.ts"],
      });
      const events = store.readEvents();
      assert.equal(events.length, 2);
      assert.equal(events[0].type, "run_created");
      assert.equal(events[1].type, "lease_acquired");

      // readEvents({ limit }) edge cases: 0, negative, NaN, Infinity, and positive limits
      assert.deepEqual(store.readEvents({ limit: 0 }), []);
      assert.deepEqual(store.readEvents({ limit: -2 }), []);
      assert.deepEqual(store.readEvents({ limit: Number.NaN }), []);
      assert.deepEqual(store.readEvents({ limit: Number.POSITIVE_INFINITY }), []);
      const lastOne = store.readEvents({ limit: 1 });
      assert.equal(lastOne.length, 1);
      assert.equal(lastOne[0].type, "lease_acquired");
      const lastTwo = store.readEvents({ limit: 2 });
      assert.equal(lastTwo.length, 2);
      assert.equal(lastTwo[0].type, "run_created");
      const lastFractional = store.readEvents({ limit: 1.9 });
      assert.equal(lastFractional.length, 1);
      assert.equal(lastFractional[0].type, "lease_acquired");
      const lastMoreThanAll = store.readEvents({ limit: 10 });
      assert.equal(lastMoreThanAll.length, 2);
    } finally {
      store.close();
    }
  });

  it("issues, validates (only while task is running), and revokes attempt tokens", () => {
    const repo = makeTempRepo();
    const store = new TroopStore(repo, "tokens-1");
    try {
      store.createRun({ goal: "Tokens", baseCommit: "1111" });
      store.insertTasks([
        {
          id: "t1",
          title: "T1",
          description: "D1",
          dependsOn: [],
          ownedPaths: ["src/a.ts"],
          acceptanceCriteria: ["ok"],
          status: "ready",
        },
      ]);

      const tok1 = store.issueAttemptToken("t1", 1);
      // Task is still ready -> token must NOT validate
      assert.equal(store.validateAttemptToken(tok1), undefined);

      // Transition to running -> token validates
      store.updateTask("t1", { status: "running", leaseHeld: true });
      assert.deepEqual(store.validateAttemptToken(tok1), {
        runId: "tokens-1",
        taskId: "t1",
        attempt: 1,
      });

      // Unknown token fails
      assert.equal(store.validateAttemptToken("bogus"), undefined);

      // Transition away from running -> token stops validating
      store.updateTask("t1", { status: "queued_for_merge" });
      assert.equal(store.validateAttemptToken(tok1), undefined);

      // Back to running -> revoke specifically invalidates permanently
      store.updateTask("t1", { status: "running" });
      const tok2 = store.issueAttemptToken("t1", 2);
      assert.equal(store.revokeAttemptTokens("t1", 1), 1);
      assert.equal(store.validateAttemptToken(tok1), undefined);
      assert.deepEqual(store.validateAttemptToken(tok2), {
        runId: "tokens-1",
        taskId: "t1",
        attempt: 2,
      });

      assert.equal(store.revokeAttemptTokens("t1"), 1);
      assert.equal(store.validateAttemptToken(tok2), undefined);
    } finally {
      store.close();
    }
  });

  it("enforces blackboard visibility (provisional/committed/discarded), sinceId, and rate/size caps", () => {
    const repo = makeTempRepo();
    const store = new TroopStore(repo, "bb-1");
    try {
      store.createRun({ goal: "Blackboard", baseCommit: "1111" });

      const ctrlEntry = store.postBlackboardEntry({
        taskId: "controller",
        kind: "decision",
        summary: "Contract v1 frozen",
      });
      assert.equal(ctrlEntry.status, "committed");

      const t1a1 = store.postBlackboardEntry({
        taskId: "t1",
        attempt: 1,
        kind: "discovery",
        summary: "Found helper in src/util.ts",
        paths: ["src/util.ts"],
      });
      assert.equal(t1a1.status, "provisional");

      const t2a1 = store.postBlackboardEntry({
        taskId: "t2",
        attempt: 1,
        kind: "warning",
        summary: "Watch out for edge case",
      });

      // Default read by t1 sees committed + its own provisional, NOT t2's provisional
      const t1Read = store.readBlackboard({
        callerTaskId: "t1",
        callerAttempt: 1,
      });
      assert.deepEqual(
        t1Read.map((e) => e.id),
        [ctrlEntry.id, t1a1.id],
      );

      // Opt-in includeProvisional sees active sibling provisional too
      const allActive = store.readBlackboard({
        includeProvisional: true,
        callerTaskId: "t1",
        callerAttempt: 1,
      });
      assert.deepEqual(
        allActive.map((e) => e.id),
        [ctrlEntry.id, t1a1.id, t2a1.id],
      );

      // Kind and sinceId filters
      assert.deepEqual(
        store.readBlackboard({
          includeProvisional: true,
          sinceId: t1a1.id,
        }).map((e) => e.id),
        [t2a1.id],
      );
      assert.deepEqual(
        store.readBlackboard({
          includeProvisional: true,
          kind: "warning",
        }).map((e) => e.id),
        [t2a1.id],
      );

      // Commit t1 attempt 1 -> now visible to t2 by default
      assert.equal(store.commitAttemptBlackboard("t1", 1), 1);
      assert.deepEqual(
        store.readBlackboard({ callerTaskId: "t2", callerAttempt: 1 }).map((e) => e.id),
        [ctrlEntry.id, t1a1.id, t2a1.id],
      );

      // Discard with preserveContractBlockers
      const blocker = store.postBlackboardEntry({
        taskId: "t2",
        attempt: 1,
        kind: "contract_blocker",
        summary: "Missing interface method",
      });
      assert.equal(store.discardAttemptBlackboard("t2", 1, true), 1);
      // t2a1 discarded (never shown even with includeProvisional); blocker preserved
      assert.deepEqual(
        store.readBlackboard({ includeProvisional: true }).map((e) => e.id),
        [ctrlEntry.id, t1a1.id, blocker.id],
      );
      // Full discard clears contract_blocker too
      assert.equal(store.discardAttemptBlackboard("t2", 1, false), 1);
      assert.deepEqual(
        store.readBlackboard({ includeProvisional: true }).map((e) => e.id),
        [ctrlEntry.id, t1a1.id],
      );

      // Summary size limit (<= 2048)
      assert.throws(
        () =>
          store.postBlackboardEntry({
            taskId: "t3",
            attempt: 1,
            kind: "discovery",
            summary: "x".repeat(MAX_BLACKBOARD_SUMMARY_LENGTH + 1),
          }),
        /exceeds 2048/,
      );

      // Per-attempt entry cap (<= 32)
      for (let i = 0; i < MAX_BLACKBOARD_ENTRIES_PER_ATTEMPT; i++) {
        store.postBlackboardEntry({
          taskId: "t3",
          attempt: 1,
          kind: "discovery",
          summary: `note ${i}`,
        });
      }
      assert.throws(
        () =>
          store.postBlackboardEntry({
            taskId: "t3",
            attempt: 1,
            kind: "discovery",
            summary: "note 33",
          }),
        /rate limit exceeded/,
      );
    } finally {
      store.close();
    }
  });

  it("supports addTask({ beforeTaskId }) splicing, ready->pending demotion, and cycle rejection", () => {
    const repo = makeTempRepo();
    const store = new TroopStore(repo, "splice-1");
    try {
      store.createRun({ goal: "Splice", baseCommit: "1111" });
      store.insertTasks([
        {
          id: "t1",
          title: "T1",
          description: "D1",
          dependsOn: [],
          ownedPaths: ["src/a.ts"],
          acceptanceCriteria: ["ok"],
          status: "ready",
        },
        {
          id: "t2",
          title: "T2",
          description: "D2",
          dependsOn: ["t1"],
          ownedPaths: ["src/b.ts"],
          acceptanceCriteria: ["ok"],
          status: "queued_for_merge",
          leaseHeld: true,
        },
      ]);

      // Splice t_pre before ready t1 -> appends t_pre to t1.dependsOn and demotes t1 to pending
      store.addTask(
        {
          id: "t_pre",
          title: "Pre",
          description: "Prep",
          dependsOn: [],
          ownedPaths: ["src/pre.ts"],
          acceptanceCriteria: ["ok"],
          status: "ready",
        },
        { beforeTaskId: "t1" },
      );
      const t1 = store.getTask("t1")!;
      assert.deepEqual(t1.dependsOn, ["t_pre"]);
      assert.equal(t1.status, "pending");

      // Splice remediation task before queued_for_merge t2 -> t2 stays queued_for_merge with new dep
      store.addTask(
        {
          id: "t_fix",
          title: "Fix upstream",
          description: "Remediation",
          dependsOn: [],
          ownedPaths: ["src/fix.ts"],
          acceptanceCriteria: ["ok"],
          status: "ready",
        },
        { beforeTaskId: "t2" },
      );
      const t2 = store.getTask("t2")!;
      assert.equal(t2.status, "queued_for_merge");
      assert.deepEqual(t2.dependsOn, ["t1", "t_fix"]);

      // Cycle-inducing splice is rejected and rolled back cleanly
      assert.throws(
        () =>
          store.addTask(
            {
              id: "t_cycle",
              title: "Cycle",
              description: "Creates cycle",
              dependsOn: ["t1"],
              ownedPaths: ["src/cycle.ts"],
              acceptanceCriteria: ["ok"],
            },
            { beforeTaskId: "t_pre" },
          ),
        /cycle/i,
      );
      assert.equal(store.getTask("t_cycle"), undefined);
      assert.deepEqual(store.getTask("t_pre")!.dependsOn, []);

      // Protected path overlap is rejected
      assert.throws(
        () =>
          store.addTask({
            id: "t_bad",
            title: "Bad",
            description: "Touches .git",
            dependsOn: [],
            ownedPaths: [".git/config"],
            acceptanceCriteria: ["ok"],
          }),
        /protected/i,
      );
    } finally {
      store.close();
    }
  });

  it("persists task retry context and lastEscalatedTaskId in SQLite across reopens", () => {
    const repo = makeTempRepo();
    const store = new TroopStore(repo, "run-persist-meta");
    try {
      store.createRun({ goal: "persist meta", baseCommit: "abc123" });
      store.insertTasks([
        {
          id: "t1",
          title: "Task 1",
          description: "Do 1",
          dependsOn: [],
          ownedPaths: ["src/1.ts"],
          acceptanceCriteria: ["ok"],
        },
      ]);

      assert.equal(store.getTaskRetryContext("t1"), undefined);
      assert.equal(store.getLastEscalatedTaskId(), undefined);

      store.setTaskRetryContext("t1", {
        failedCommand: "npm test",
        exitCode: 1,
        commandOutput: "AssertionError: expected 2 to equal 1",
        dirtyPaths: ["tmp/out.log"],
      });
      store.setLastEscalatedTaskId("t1");
    } finally {
      store.close();
    }

    const reopened = new TroopStore(repo, "run-persist-meta");
    try {
      assert.deepEqual(reopened.getTaskRetryContext("t1"), {
        failedCommand: "npm test",
        exitCode: 1,
        commandOutput: "AssertionError: expected 2 to equal 1",
        dirtyPaths: ["tmp/out.log"],
      });
      assert.equal(reopened.getLastEscalatedTaskId(), "t1");

      reopened.setTaskRetryContext("t1", null);
      reopened.setLastEscalatedTaskId(null);
      assert.equal(reopened.getTaskRetryContext("t1"), undefined);
      assert.equal(reopened.getLastEscalatedTaskId(), undefined);
    } finally {
      reopened.close();
    }
  });

  it("persists proposals, enforces rate/field caps, manages proposal_holds, and resolves contract_blockers", () => {
    const repo = makeTempRepo();
    const store = new TroopStore(repo, "proposals-store");
    try {
      store.createRun({ goal: "Proposals", baseCommit: "abc123" });
      store.insertTasks([
        {
          id: "t1",
          title: "Worker 1",
          description: "Impl 1",
          dependsOn: [],
          ownedPaths: ["src/a.ts"],
          acceptanceCriteria: ["works"],
          status: "running",
          leaseHeld: true,
        },
        {
          id: "t2",
          title: "Downstream 2",
          description: "Wiring",
          dependsOn: ["t1"],
          ownedPaths: ["src/index.ts"],
          acceptanceCriteria: ["wires"],
          status: "pending",
        },
        {
          id: "t3",
          title: "Downstream 3",
          description: "Docs",
          dependsOn: [],
          ownedPaths: ["docs/a.md"],
          acceptanceCriteria: ["docs"],
          status: "ready",
        },
      ]);

      // Reject forbidden fields on proposals
      assert.throws(
        () =>
          store.createProposal({
            proposedByTaskId: "t1",
            proposedByAttempt: 1,
            title: "Bad prop",
            description: "Desc",
            dependsOn: ["t1"],
            ownedPaths: ["src/x.ts"],
            acceptanceCriteria: ["ok"],
            rationale: "why",
            verifyCommands: ["rm -rf /"],
          } as unknown as Parameters<TroopStore["createProposal"]>[0]),
        /verifyCommands/,
      );
      assert.throws(
        () =>
          store.createProposal({
            proposedByTaskId: "t1",
            proposedByAttempt: 1,
            title: "Bad prop 2",
            description: "Desc",
            dependsOn: ["t1"],
            ownedPaths: ["src/x.ts"],
            acceptanceCriteria: ["ok"],
            rationale: "why",
            skipVerifier: true,
          } as unknown as Parameters<TroopStore["createProposal"]>[0]),
        /skipVerifier/,
      );

      // Create up to MAX_PROPOSALS_PER_ATTEMPT (4) proposals
      const createdIds: string[] = [];
      for (let i = 1; i <= MAX_PROPOSALS_PER_ATTEMPT; i++) {
        const p = store.createProposal({
          proposedByTaskId: "t1",
          proposedByAttempt: 1,
          title: `Follow-up ${i}`,
          description: `Handle edge ${i}`,
          dependsOn: ["t1"],
          blocks: i <= 2 ? ["t2", "t3"] : undefined,
          ownedPaths: [`src/extra_${i}.ts`],
          acceptanceCriteria: [`Passes ${i}`],
          rationale: `Discovered call site ${i}`,
        });
        assert.equal(p.status, "pending");
        assert.equal(p.proposedByTaskId, "t1");
        assert.equal(p.proposedByAttempt, 1);
        createdIds.push(p.id);
      }

      // 5th proposal in same attempt fails rate cap
      assert.throws(
        () =>
          store.createProposal({
            proposedByTaskId: "t1",
            proposedByAttempt: 1,
            title: "Too many",
            description: "Overflow",
            dependsOn: ["t1"],
            ownedPaths: ["src/extra_5.ts"],
            acceptanceCriteria: ["ok"],
            rationale: "overflow",
          }),
        /rate limit exceeded/i,
      );

      // Place holds from two proposals onto overlapping targets
      assert.equal(store.placeProposalHolds(createdIds[0], ["t2", "t3"]), 2);
      assert.equal(store.placeProposalHolds(createdIds[1], ["t2"]), 1);
      assert.deepEqual([...store.listHeldTaskIds()].sort(), ["t2", "t3"]);
      assert.deepEqual(store.getProposalHoldTargets(createdIds[0]), ["t2", "t3"]);

      // Approving proposal 0 auto-clears its holds; t2 stays held by proposal 1, t3 is freed!
      const approved = store.updateProposalStatus(createdIds[0], {
        status: "approved",
        admittedTaskId: "t_prop_1",
      });
      assert.equal(approved.status, "approved");
      assert.equal(approved.admittedTaskId, "t_prop_1");
      assert.equal(store.countApprovedProposals(), 1);
      assert.deepEqual([...store.listHeldTaskIds()], ["t2"]);
      assert.deepEqual(store.getProposalHoldTargets(createdIds[0]), []);

      // Rejecting proposal 1 clears t2's hold too
      const rejected = store.updateProposalStatus(createdIds[1], {
        status: "rejected",
        rejectionReason: "Out of scope",
      });
      assert.equal(rejected.status, "rejected");
      assert.equal(rejected.rejectionReason, "Out of scope");
      assert.deepEqual([...store.listHeldTaskIds()], []);

      // Discard remaining pending proposals for attempt 1 (proposals 2 & 3)
      assert.equal(store.placeProposalHolds(createdIds[2], ["t3"]), 1);
      assert.deepEqual([...store.listHeldTaskIds()], ["t3"]);
      assert.equal(store.discardAttemptProposals("t1", 1, "attempt bounced"), 2);
      assert.deepEqual([...store.listHeldTaskIds()], []);
      assert.equal(store.listProposals({ status: "pending" }).length, 0);
      assert.equal(store.listProposals({ status: "discarded" }).length, 2);
      assert.equal(store.listProposals({ taskId: "t1", attempt: 1 }).length, 4);

      // Contract blocker listing & resolution
      store.postBlackboardEntry({
        taskId: "t1",
        attempt: 1,
        kind: "discovery",
        summary: "Regular discovery",
      });
      const cb = store.postBlackboardEntry({
        taskId: "t1",
        attempt: 1,
        kind: "contract_blocker",
        summary: "Interface mismatch on Foo",
      });
      assert.deepEqual(
        store.listPendingContractBlockers().map((e) => e.id),
        [cb.id],
      );
      assert.equal(store.resolveContractBlockers(), 1);
      assert.deepEqual(store.listPendingContractBlockers(), []);
      // Regular discovery remains untouched
      assert.equal(
        store.readBlackboard({ includeProvisional: true }).length,
        1,
      );
    } finally {
      store.close();
    }

    // Reopen verifies SQLite persistence
    const reopened = new TroopStore(repo, "proposals-store");
    try {
      assert.equal(reopened.listProposals().length, 4);
      assert.equal(reopened.countApprovedProposals(), 1);
      assert.equal(reopened.getRun()?.config.proposalPolicy, "auto_admit");
    } finally {
      reopened.close();
    }
  });
});

describe("DAG validation, state recomputation, and attempt accounting", () => {
  it("validates DAG structure, computes topological depths, and detects cycles/missing deps", () => {
    const validRes = validateDag([
      { id: "t0", dependsOn: [], ownedPaths: ["src/types.ts"] },
      { id: "t1", dependsOn: ["t0"], ownedPaths: ["src/a.ts"] },
      { id: "t2", dependsOn: ["t0"], ownedPaths: ["src/b.ts"] },
      { id: "t3", dependsOn: ["t1", "t2"], ownedPaths: ["src/index.ts"] },
    ]);
    assert.equal(validRes.valid, true);
    assert.equal(validRes.depths.get("t0"), 0);
    assert.equal(validRes.depths.get("t1"), 1);
    assert.equal(validRes.depths.get("t2"), 1);
    assert.equal(validRes.depths.get("t3"), 2);

    // Cycle detection
    const cycleRes = validateDag([
      { id: "a", dependsOn: ["b"], ownedPaths: ["src/a.ts"] },
      { id: "b", dependsOn: ["c"], ownedPaths: ["src/b.ts"] },
      { id: "c", dependsOn: ["a"], ownedPaths: ["src/c.ts"] },
    ]);
    assert.equal(cycleRes.valid, false);
    assert.ok(cycleRes.errors.some((e) => /cycle/i.test(e)));

    // Self-dependency, unknown dependency, invalid ID, protected path
    const badRes = validateDag(
      [
        { id: "BadID", dependsOn: ["missing"], ownedPaths: [".githooks/pre-commit"] },
        { id: "t1", dependsOn: ["t1"], ownedPaths: ["src/a.ts"] },
      ],
      DEFAULT_PROTECTED_PATHS,
    );
    assert.equal(badRes.valid, false);
    assert.ok(badRes.errors.length >= 4);
  });

  it("recomputes pending<->ready, transitive blocked, /troop retry unblocking, and skip flags", () => {
    // 1. Initial readiness & transitive blocking when t1 fails
    const failedGraph = [
      makeTask({ id: "t0", ownedPaths: ["src/0.ts"], status: "integrated" }),
      makeTask({ id: "t1", dependsOn: ["t0"], ownedPaths: ["src/1.ts"], status: "failed" }),
      makeTask({ id: "t2", dependsOn: ["t1"], ownedPaths: ["src/2.ts"], status: "pending" }),
      makeTask({ id: "t3", dependsOn: ["t2"], ownedPaths: ["src/3.ts"], status: "pending" }),
      makeTask({ id: "t4", dependsOn: ["t0"], ownedPaths: ["src/4.ts"], status: "pending" }),
      makeTask({ id: "t5", dependsOn: ["t1"], ownedPaths: ["src/5.ts"], status: "running", leaseHeld: true }),
    ];
    const tr1 = recomputeTaskStates(failedGraph);
    assert.deepEqual(tr1, [
      { taskId: "t2", from: "pending", to: "blocked" },
      { taskId: "t3", from: "pending", to: "blocked" },
      { taskId: "t4", from: "pending", to: "ready" },
    ]);
    // Running task t5 is untouched!

    // 2. /troop retry t1 -> t1 becomes ready, transitive dependents unblock to pending
    const retriedGraph = [
      makeTask({ id: "t0", ownedPaths: ["src/0.ts"], status: "integrated" }),
      makeTask({ id: "t1", dependsOn: ["t0"], ownedPaths: ["src/1.ts"], status: "ready" }),
      makeTask({ id: "t2", dependsOn: ["t1"], ownedPaths: ["src/2.ts"], status: "blocked" }),
      makeTask({ id: "t3", dependsOn: ["t2"], ownedPaths: ["src/3.ts"], status: "blocked" }),
    ];
    assert.deepEqual(recomputeTaskStates(retriedGraph), [
      { taskId: "t2", from: "blocked", to: "pending" },
      { taskId: "t3", from: "blocked", to: "pending" },
    ]);

    // 3. Skipped without unblock blocks downstream; skipped with unblock readies direct child
    const skippedNoUnblock = [
      makeTask({ id: "t1", ownedPaths: ["src/1.ts"], status: "skipped", unblockDependentsOnSkip: false }),
      makeTask({ id: "t2", dependsOn: ["t1"], ownedPaths: ["src/2.ts"], status: "pending" }),
    ];
    assert.deepEqual(recomputeTaskStates(skippedNoUnblock), [
      { taskId: "t2", from: "pending", to: "blocked" },
    ]);

    const skippedWithUnblock = [
      makeTask({ id: "t1", ownedPaths: ["src/1.ts"], status: "skipped", unblockDependentsOnSkip: true }),
      makeTask({ id: "t2", dependsOn: ["t1"], ownedPaths: ["src/2.ts"], status: "blocked" }),
      makeTask({ id: "t3", dependsOn: ["t2"], ownedPaths: ["src/3.ts"], status: "blocked" }),
    ];
    assert.deepEqual(recomputeTaskStates(skippedWithUnblock), [
      { taskId: "t2", from: "blocked", to: "ready" },
      { taskId: "t3", from: "blocked", to: "pending" },
    ]);
  });

  it("counts failed vs interrupted attempts accurately across retryResetAttempt", () => {
    const task = makeTask({
      id: "t1",
      ownedPaths: ["src/a.ts"],
      attempts: [
        makeAttempt(1, "scope_violation"),
        makeAttempt(2, "interrupted"),
        makeAttempt(3, "contract_blocked"),
        makeAttempt(4, "verify_cmd_failed"),
        makeAttempt(5, "interrupted"),
        makeAttempt(6, "verifier_rejected"),
      ],
    });

    assert.equal(countFailedAttempts(task), 3);
    assert.equal(countInterruptedAttempts(task), 2);

    // After manual /troop retry resetting budget at attempt 6:
    const resetTask: TaskNode = {
      ...task,
      retryResetAttempt: 6,
      attempts: [
        ...task.attempts,
        makeAttempt(7, "interrupted"),
        makeAttempt(8, "rebase_conflict"),
        makeAttempt(9, "contract_blocked"),
      ],
    };
    assert.equal(countFailedAttempts(resetTask), 1);
    assert.equal(countInterruptedAttempts(resetTask), 1);
  });
});

describe("Lease scheduler, anti-starvation, and merge-queue backpressure", () => {
  it("prioritizes retries with leaseHeld ahead of fresh ready tasks", () => {
    const tasks = [
      makeTask({ id: "t_fresh", ownedPaths: ["src/a.ts"], status: "ready", leaseHeld: false }),
      makeTask({ id: "t_retry", ownedPaths: ["src/b.ts"], status: "ready", leaseHeld: true }),
    ];
    const selected = selectNextDispatchTasks(
      tasks,
      resolveRunConfig({ maxConcurrency: 1 }),
    );
    assert.deepEqual(
      selected.map((t) => t.id),
      ["t_retry"],
    );
  });

  it("prevents starvation of wide-subtree waiters by younger overlapping tasks while allowing disjoint work", () => {
    const tasks = [
      makeTask({ id: "t1", ownedPaths: ["src/core/a.ts"], status: "running", leaseHeld: true }),
      makeTask({ id: "t2_wide", ownedPaths: ["src/core/**"], status: "ready", leaseHeld: false }),
      makeTask({ id: "t3_narrow", ownedPaths: ["src/core/b.ts"], status: "ready", leaseHeld: false }),
      makeTask({ id: "t4_billing", ownedPaths: ["src/billing/**"], status: "ready", leaseHeld: false }),
    ];

    const selected = selectNextDispatchTasks(
      tasks,
      resolveRunConfig({ maxConcurrency: 4 }),
    );
    // t2_wide waits for t1; t3_narrow overlaps t2_wide so it yields; t4_billing dispatches!
    assert.deepEqual(
      selected.map((t) => t.id),
      ["t4_billing"],
    );
  });

  it("holds continuous leases across queued_for_merge, verifying, and retrying ready tasks", () => {
    const tasks = [
      makeTask({ id: "t1", ownedPaths: ["src/auth/**"], status: "queued_for_merge", leaseHeld: true }),
      makeTask({ id: "t2", ownedPaths: ["src/auth/login.ts"], status: "ready", leaseHeld: false }),
      makeTask({ id: "t3", ownedPaths: ["src/db/**"], status: "verifying", leaseHeld: true }),
      makeTask({ id: "t4", ownedPaths: ["src/db/pool.ts"], status: "ready", leaseHeld: false }),
      makeTask({ id: "t5", ownedPaths: ["src/api/**"], status: "ready", leaseHeld: false }),
    ];

    const selected = selectNextDispatchTasks(
      tasks,
      resolveRunConfig({ maxConcurrency: 4, maxQueuedForMerge: 4 }),
    );
    assert.deepEqual(
      selected.map((t) => t.id),
      ["t5"],
    );
  });

  it("applies maxQueuedForMerge backpressure ONLY to merge-eligible tasks (never deadlocking remediation tasks)", () => {
    // 1. Merge-eligible queued task hits backpressure cap (1) -> blocks new dispatches
    const backpressured = [
      makeTask({ id: "t1", ownedPaths: ["src/a.ts"], status: "queued_for_merge", leaseHeld: true }),
      makeTask({ id: "t2", ownedPaths: ["src/b.ts"], status: "ready", leaseHeld: false }),
    ];
    assert.deepEqual(
      selectNextDispatchTasks(
        backpressured,
        resolveRunConfig({ maxConcurrency: 2, maxQueuedForMerge: 1 }),
      ),
      [],
    );

    // 2. t1 is held on remediation task t_fix (via --before t1) -> t1 is NOT merge-eligible,
    //    so t_fix is NOT blocked by backpressure!
    const remediation = [
      makeTask({
        id: "t1",
        dependsOn: ["t_fix"],
        ownedPaths: ["src/a.ts"],
        status: "queued_for_merge",
        leaseHeld: true,
      }),
      makeTask({
        id: "t_fix",
        dependsOn: [],
        ownedPaths: ["src/upstream.ts"],
        status: "ready",
        leaseHeld: false,
      }),
    ];
    const map = new Map(remediation.map((t) => [t.id, t]));
    assert.equal(isMergeEligible(remediation[0], map), false);

    const dispatched = selectNextDispatchTasks(
      remediation,
      resolveRunConfig({ maxConcurrency: 2, maxQueuedForMerge: 1 }),
    );
    assert.deepEqual(
      dispatched.map((t) => t.id),
      ["t_fix"],
    );
  });

  it("selects next merge-eligible task in FIFO order and pauses while another task is verifying", () => {
    const tasks = [
      makeTask({ id: "t0", ownedPaths: ["src/0.ts"], status: "integrated" }),
      makeTask({ id: "t1_held", dependsOn: ["t_fix"], ownedPaths: ["src/1.ts"], status: "queued_for_merge", leaseHeld: true }),
      makeTask({ id: "t2_ok", dependsOn: ["t0"], ownedPaths: ["src/2.ts"], status: "queued_for_merge", leaseHeld: true }),
      makeTask({ id: "t3_ok", dependsOn: [], ownedPaths: ["src/3.ts"], status: "queued_for_merge", leaseHeld: true }),
      makeTask({ id: "t_fix", ownedPaths: ["src/fix.ts"], status: "ready" }),
    ];

    assert.equal(selectNextMergeTask(tasks)?.id, "t2_ok");

    // When any task is verifying, merge lane returns undefined
    const verifyingTasks = tasks.map((t) =>
      t.id === "t2_ok" ? { ...t, status: "verifying" as const } : t,
    );
    assert.equal(selectNextMergeTask(verifyingTasks), undefined);
  });

  it("skips proposal-held fresh ready tasks without starving overlapping unheld siblings", () => {
    const tasks = [
      makeTask({ id: "t_held", ownedPaths: ["src/core/**"], status: "ready", leaseHeld: false }),
      makeTask({ id: "t_overlap", ownedPaths: ["src/core/util.ts"], status: "ready", leaseHeld: false }),
      makeTask({ id: "t_other", ownedPaths: ["src/api/**"], status: "ready", leaseHeld: false }),
    ];

    const selected = selectNextDispatchTasks(
      tasks,
      resolveRunConfig({ maxConcurrency: 4 }),
      { heldTaskIds: new Set(["t_held"]) },
    );
    // t_held is skipped before anti-starvation reservation, so both t_overlap and t_other dispatch
    assert.deepEqual(
      selected.map((t) => t.id),
      ["t_overlap", "t_other"],
    );
  });

  it("classifies proposal blocks targets into spliceable, nonSpliceable, and missing", () => {
    const tasks = [
      makeTask({ id: "t_pending", ownedPaths: ["src/1.ts"], status: "pending", leaseHeld: false }),
      makeTask({ id: "t_ready_free", ownedPaths: ["src/2.ts"], status: "ready", leaseHeld: false }),
      makeTask({ id: "t_ready_leased", ownedPaths: ["src/3.ts"], status: "ready", leaseHeld: true }),
      makeTask({ id: "t_running", ownedPaths: ["src/4.ts"], status: "running", leaseHeld: true }),
      makeTask({ id: "t_queued", ownedPaths: ["src/5.ts"], status: "queued_for_merge", leaseHeld: true }),
      makeTask({ id: "t_integrated", ownedPaths: ["src/6.ts"], status: "integrated", leaseHeld: false }),
      makeTask({ id: "t_failed", ownedPaths: ["src/7.ts"], status: "failed", leaseHeld: false }),
    ];
    const map = new Map(tasks.map((t) => [t.id, t]));

    assert.equal(isTaskSpliceable(tasks[0]), true);
    assert.equal(isTaskSpliceable(tasks[1]), true);
    assert.equal(isTaskSpliceable(tasks[2]), false);
    assert.equal(isTaskSpliceable(tasks[3]), false);

    const res = classifyBlocksTargets(
      [
        "t_pending",
        "t_ready_free",
        "t_pending", // duplicate deduplicated
        "t_ready_leased",
        "t_running",
        "t_queued",
        "t_integrated",
        "t_failed",
        "t_missing",
      ],
      map,
    );
    assert.deepEqual(res.spliceable, ["t_pending", "t_ready_free"]);
    assert.deepEqual(res.nonSpliceable, [
      { taskId: "t_ready_leased", status: "ready", leaseHeld: true },
      { taskId: "t_running", status: "running", leaseHeld: true },
      { taskId: "t_queued", status: "queued_for_merge", leaseHeld: true },
      { taskId: "t_integrated", status: "integrated", leaseHeld: false },
      { taskId: "t_failed", status: "failed", leaseHeld: false },
    ]);
    assert.deepEqual(res.missing, ["t_missing"]);
  });

  it("persists additive autonomy columns (autoRemediationsUsed, autoAmendmentsUsed, lastFailureSignature) and migrates legacy DBs", () => {
    const repo = makeTempRepo();
    const store = new TroopStore(repo, "auto-cols");
    try {
      const created = store.createRun({
        goal: "Autonomy state test",
        baseCommit: "abc123",
      });
      assert.equal(created.autoRemediationsUsed, 0);
      assert.equal(created.autoAmendmentsUsed, 0);
      assert.equal(created.lastFailureSignature, undefined);

      const updated = store.updateRun({
        autoRemediationsUsed: 2,
        autoAmendmentsUsed: 1,
        lastFailureSignature: "sig-deadbeef",
      });
      assert.equal(updated.autoRemediationsUsed, 2);
      assert.equal(updated.autoAmendmentsUsed, 1);
      assert.equal(updated.lastFailureSignature, "sig-deadbeef");
    } finally {
      store.close();
    }

    // Survives reopen and clears lastFailureSignature cleanly
    const reopened = new TroopStore(repo, "auto-cols");
    try {
      const loaded = reopened.getRun()!;
      assert.equal(loaded.autoRemediationsUsed, 2);
      assert.equal(loaded.autoAmendmentsUsed, 1);
      assert.equal(loaded.lastFailureSignature, "sig-deadbeef");

      const cleared = reopened.updateRun({ lastFailureSignature: null });
      assert.equal(cleared.lastFailureSignature, undefined);
      assert.equal(reopened.getRun()!.lastFailureSignature, undefined);
    } finally {
      reopened.close();
    }

    // Legacy DB without the 3 additive columns migrates cleanly via ensureAdditiveColumns
    const legacyRepo = makeTempRepo();
    const legacyDir = getRunDir(legacyRepo, "legacy-auto");
    const initStore = new TroopStore(legacyRepo, "legacy-auto");
    initStore.close();
    const dbPath = path.join(legacyDir, "state.sqlite");
    const raw = new DatabaseSync(dbPath);
    try {
      raw.exec("DROP TABLE runs;");
      raw.exec(`
        CREATE TABLE runs (
          id TEXT PRIMARY KEY,
          schema_version INTEGER NOT NULL,
          goal TEXT NOT NULL,
          base_commit TEXT NOT NULL,
          integration_branch TEXT NOT NULL,
          expected_integration_sha TEXT NOT NULL,
          contract_version INTEGER NOT NULL,
          contract_sha256 TEXT NOT NULL,
          status TEXT NOT NULL,
          pause_reason TEXT,
          config_json TEXT NOT NULL,
          budget_json TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
      `);
      raw
        .prepare(
          `INSERT INTO runs (
            id, schema_version, goal, base_commit, integration_branch,
            expected_integration_sha, contract_version, contract_sha256,
            status, pause_reason, config_json, budget_json, created_at, updated_at
          ) VALUES (?, 1, 'Legacy', 'abc', 'troop/legacy-auto/integration', 'abc', 1, 'h', 'paused', 'user', ?, ?, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`,
        )
        .run(
          "legacy-auto",
          JSON.stringify(resolveRunConfig()),
          JSON.stringify({ spawnsUsed: 0, inputTokens: 0, outputTokens: 0, estimatedCostUsd: 0 }),
        );
    } finally {
      raw.close();
    }

    const migrated = new TroopStore(legacyRepo, "legacy-auto");
    try {
      const r = migrated.getRun()!;
      assert.equal(r.autoRemediationsUsed, 0);
      assert.equal(r.autoAmendmentsUsed, 0);
      assert.equal(r.lastFailureSignature, undefined);
      const patched = migrated.updateRun({
        autoRemediationsUsed: 1,
        lastFailureSignature: "sig-1",
      });
      assert.equal(patched.autoRemediationsUsed, 1);
      assert.equal(patched.lastFailureSignature, "sig-1");
    } finally {
      migrated.close();
    }
  });

  it("accumulates cacheReadTokens, cacheWriteTokens, and turns in BudgetState and migrates legacy DBs + attempts.usage_json safely", () => {
    const repo = makeTempRepo();
    const store = new TroopStore(repo, "budget-cache-turns");
    try {
      store.createRun({ goal: "Cache and turn accounting", baseCommit: "abc123" });
      store.insertTasks([
        {
          id: "t1",
          title: "Task 1",
          description: "Desc",
          dependsOn: [],
          ownedPaths: ["src/a.ts"],
          acceptanceCriteria: ["ok"],
        },
      ]);

      // 1. Legacy caller without cache/turns keeps BudgetState minimal
      const b0 = store.addBudgetUsage(
        { inputTokens: 100, outputTokens: 25, costUsd: 0 },
        true,
      );
      assert.deepEqual(b0, {
        spawnsUsed: 1,
        inputTokens: 100,
        outputTokens: 25,
        estimatedCostUsd: 0,
      });

      // 2. Caller reporting cacheReadTokens, cacheWriteTokens, and turns accumulates them
      const b1 = store.addBudgetUsage(
        {
          inputTokens: 400,
          outputTokens: 120,
          cacheReadTokens: 8500,
          cacheWriteTokens: 600,
          turns: 4,
          costUsd: 0.015,
        },
        true,
      );
      assert.deepEqual(b1, {
        spawnsUsed: 2,
        inputTokens: 500,
        outputTokens: 145,
        cacheReadTokens: 8500,
        cacheWriteTokens: 600,
        turns: 4,
        estimatedCostUsd: 0.015,
      });

      // 3. Subsequent call omitting cache/turns preserves existing totals and sanitizes bad numbers
      const b2 = store.addBudgetUsage(
        {
          inputTokens: 250,
          outputTokens: 55,
          cacheReadTokens: Number.NaN,
          turns: -3,
          costUsd: 0.005,
        },
        false,
      );
      assert.equal(b2.spawnsUsed, 2);
      assert.equal(b2.inputTokens, 750);
      assert.equal(b2.outputTokens, 200);
      assert.equal(b2.cacheReadTokens, 8500);
      assert.equal(b2.cacheWriteTokens, 600);
      assert.equal(b2.turns, 4);
      assert.ok(Math.abs(b2.estimatedCostUsd - 0.02) < 1e-9);

      // 4. Subsequent call adds more cache/turns
      const b3 = store.addBudgetUsage(
        {
          inputTokens: 100,
          outputTokens: 50,
          cacheReadTokens: 1500,
          cacheWriteTokens: 400,
          turns: 2,
          costUsd: 0,
        },
        true,
      );
      assert.equal(b3.cacheReadTokens, 10000);
      assert.equal(b3.cacheWriteTokens, 1000);
      assert.equal(b3.turns, 6);

      // 5. Per-attempt usage persists in attempts.usage_json and survives reopen
      store.recordAttempt("t1", {
        ...makeAttempt(1, "integrated"),
        usage: {
          inputTokens: 500,
          outputTokens: 170,
          cacheReadTokens: 10000,
          cacheWriteTokens: 1000,
          turns: 6,
          costUsd: 0.02,
        },
      });
    } finally {
      store.close();
    }

    const reopened = new TroopStore(repo, "budget-cache-turns");
    try {
      const run = reopened.getRun()!;
      assert.equal(run.budget.cacheReadTokens, 10000);
      assert.equal(run.budget.cacheWriteTokens, 1000);
      assert.equal(run.budget.turns, 6);
      const task = reopened.getTask("t1")!;
      assert.deepEqual(task.attempts[0]?.usage, {
        inputTokens: 500,
        outputTokens: 170,
        cacheReadTokens: 10000,
        cacheWriteTokens: 1000,
        turns: 6,
        costUsd: 0.02,
      });
    } finally {
      reopened.close();
    }

    // 6. Legacy SQLite DB missing attempts.usage_json & cache fields in budget_json migrates cleanly
    const legacyRepo = makeTempRepo();
    const initLegacy = new TroopStore(legacyRepo, "legacy-usage-mig");
    const legacyDbPath = initLegacy.dbPath;
    initLegacy.createRun({ goal: "Legacy usage DB", baseCommit: "abc" });
    initLegacy.insertTasks([
      {
        id: "t1",
        title: "T1",
        description: "Desc",
        dependsOn: [],
        ownedPaths: ["src/a.ts"],
        acceptanceCriteria: ["ok"],
      },
    ]);
    initLegacy.close();

    const raw = new DatabaseSync(legacyDbPath);
    try {
      raw.exec("DROP TABLE attempts;");
      raw.exec(`
        CREATE TABLE attempts (
          task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
          attempt INTEGER NOT NULL,
          run_id TEXT,
          contract_version INTEGER NOT NULL,
          base_integration_sha TEXT NOT NULL,
          attempt_base_sha TEXT NOT NULL,
          verified_integration_sha TEXT,
          worker_head_sha TEXT,
          outcome TEXT NOT NULL,
          summary TEXT NOT NULL,
          verdict_json TEXT,
          started_at TEXT NOT NULL,
          ended_at TEXT NOT NULL,
          PRIMARY KEY (task_id, attempt)
        );
      `);
      raw
        .prepare(
          `INSERT INTO attempts (
            task_id, attempt, contract_version, base_integration_sha,
            attempt_base_sha, outcome, summary, started_at, ended_at
          ) VALUES ('t1', 1, 1, 'aaa', 'aaa', 'worker_error', 'old attempt', '2026-01-01T00:00:00Z', '2026-01-01T00:00:10Z')`,
        )
        .run();
      raw
        .prepare("UPDATE runs SET budget_json = ? WHERE id = ?")
        .run(
          JSON.stringify({
            spawnsUsed: 1,
            inputTokens: 200,
            outputTokens: 50,
            estimatedCostUsd: 0.01,
          }),
          "legacy-usage-mig",
        );
    } finally {
      raw.close();
    }

    const migrated = new TroopStore(legacyRepo, "legacy-usage-mig");
    try {
      const task = migrated.getTask("t1")!;
      assert.equal(task.attempts.length, 1);
      assert.equal(task.attempts[0]!.usage, undefined);

      // Adding new cache/turn usage on top of legacy budget row works seamlessly
      const updated = migrated.addBudgetUsage(
        {
          inputTokens: 300,
          outputTokens: 80,
          cacheReadTokens: 4200,
          cacheWriteTokens: 150,
          turns: 3,
          costUsd: 0,
        },
        true,
      );
      assert.equal(updated.spawnsUsed, 2);
      assert.equal(updated.inputTokens, 500);
      assert.equal(updated.outputTokens, 130);
      assert.equal(updated.cacheReadTokens, 4200);
      assert.equal(updated.cacheWriteTokens, 150);
      assert.equal(updated.turns, 3);

      // Recording a new attempt with usage works after additive column migration
      migrated.recordAttempt("t1", {
        ...makeAttempt(2, "integrated"),
        usage: {
          inputTokens: 300,
          outputTokens: 80,
          cacheReadTokens: 4200,
          cacheWriteTokens: 150,
          turns: 3,
          costUsd: 0,
        },
      });
      assert.equal(migrated.getTask("t1")!.attempts[1]!.usage?.cacheReadTokens, 4200);
    } finally {
      migrated.close();
    }
  });

  it("handles non-spliceable proposal blocks safely: defers running/leased targets and converts integrated targets to dependsOn", () => {
    const repo = makeTempRepo();
    const store = new TroopStore(repo, "prop-blocks");
    try {
      store.createRun({
        goal: "Safe proposal blocks",
        baseCommit: "abc",
        config: { proposalPolicy: "auto_admit" },
      });
      store.insertTasks([
        {
          id: "t1",
          title: "Proposer",
          description: "Proposes followups",
          dependsOn: [],
          ownedPaths: ["src/t1.ts"],
          acceptanceCriteria: ["ok"],
          status: "integrated",
        },
        {
          id: "t_int",
          title: "Already integrated",
          description: "Integrated",
          dependsOn: [],
          ownedPaths: ["src/int.ts"],
          acceptanceCriteria: ["ok"],
          status: "integrated",
        },
        {
          id: "t_run",
          title: "Running target",
          description: "Still running",
          dependsOn: [],
          ownedPaths: ["src/run.ts"],
          acceptanceCriteria: ["ok"],
          status: "running",
          leaseHeld: true,
        },
        {
          id: "t_retry",
          title: "Verifying target that will retry",
          description: "In verifying",
          dependsOn: [],
          ownedPaths: ["src/retry.ts"],
          acceptanceCriteria: ["ok"],
          status: "verifying",
          leaseHeld: true,
        },
      ]);

      // 1) Proposal blocking already-integrated target -> converts blocks: ["t_int"] to dependsOn: ["t1", "t_int"]
      store.createProposal({
        id: "prop-int",
        proposedByTaskId: "t1",
        proposedByAttempt: 1,
        title: "Followup on integrated",
        description: "Clean follow-up",
        dependsOn: ["t1"],
        blocks: ["t_int"],
        ownedPaths: ["src/int_followup.ts"],
        acceptanceCriteria: ["ok"],
        rationale: "t_int already integrated",
      });

      // 2) Proposal blocking running target -> MUST defer (never invert while running)
      store.createProposal({
        id: "prop-run",
        proposedByTaskId: "t1",
        proposedByAttempt: 1,
        title: "Wait for running",
        description: "Must wait until t_run settles",
        dependsOn: ["t1"],
        blocks: ["t_run"],
        ownedPaths: ["src/run_followup.ts"],
        acceptanceCriteria: ["ok"],
        rationale: "t_run is running",
      });

      // 3) Proposal blocking verifying target -> MUST defer, then splice if t_retry becomes spliceable
      store.createProposal({
        id: "prop-splice",
        proposedByTaskId: "t1",
        proposedByAttempt: 1,
        title: "Prerequisite before retry",
        description: "Splice if t_retry resets",
        dependsOn: ["t1"],
        blocks: ["t_retry"],
        ownedPaths: ["src/prereq.ts"],
        acceptanceCriteria: ["ok"],
        rationale: "t_retry is verifying",
      });

      const cfg = {
        proposalPolicy: "auto_admit" as const,
        maxProposalDepth: 2,
        maxProposedTasksPerRun: 8,
        protectedPaths: [...DEFAULT_PROTECTED_PATHS],
      };

      const arb1 = store.transaction(() =>
        arbitrateAttemptProposalsOnIntegrate(store, "prop-blocks", "t1", 1, cfg),
      );
      assert.equal(arb1.autoAdmitted.length, 1);
      assert.equal(arb1.autoAdmitted[0]!.proposal.id, "prop-int");
      assert.deepEqual(arb1.autoAdmitted[0]!.task.dependsOn, ["t1", "t_int"]);
      assert.deepEqual(arb1.autoAdmitted[0]!.convertedBlocksToDeps, ["t_int"]);
      assert.equal(arb1.deferred?.length, 2);
      assert.equal(arb1.pendingReview.length, 0);
      assert.equal(store.getProposal("prop-run")?.status, "pending");
      assert.equal(store.getProposal("prop-splice")?.status, "pending");

      // Once t_run integrates -> prop-run converts to dependsOn: ["t1", "t_run"] and auto-admits!
      store.updateTask("t_run", { status: "integrated", leaseHeld: false });
      // Once t_retry becomes spliceable (ready, unleased) -> prop-splice splices BEFORE t_retry!
      store.updateTask("t_retry", { status: "ready", leaseHeld: false });

      const arb2 = store.transaction(() =>
        arbitrateDeferredProposals(store, "prop-blocks", cfg),
      );
      assert.equal(arb2.autoAdmitted.length, 2);
      const runAdmitted = arb2.autoAdmitted.find((a) => a.proposal.id === "prop-run")!;
      assert.deepEqual(runAdmitted.task.dependsOn, ["t1", "t_run"]);
      assert.deepEqual(runAdmitted.convertedBlocksToDeps, ["t_run"]);

      const spliceAdmitted = arb2.autoAdmitted.find(
        (a) => a.proposal.id === "prop-splice",
      )!;
      assert.deepEqual(spliceAdmitted.task.dependsOn, ["t1"]);
      const tRetryAfter = store.getTask("t_retry")!;
      assert.ok(tRetryAfter.dependsOn.includes(spliceAdmitted.task.id));
      assert.equal(tRetryAfter.status, "pending");
    } finally {
      store.close();
    }
  });

  it("persists task complexity and risk columns, migrates legacy task tables, and records new verifier events", () => {
    const repo = makeTempRepo();
    const store = new TroopStore(repo, "task-meta");
    try {
      store.createRun({ goal: "Task complexity & risk", baseCommit: "abc123" });
      const inserted = store.insertTasks([
        {
          id: "t-low",
          title: "Low complexity task",
          description: "Simple change",
          dependsOn: [],
          ownedPaths: ["src/a.ts"],
          acceptanceCriteria: ["ok"],
          complexity: "low",
          risk: "low",
        },
        {
          id: "t-unset",
          title: "Unset metadata task",
          description: "No metadata",
          dependsOn: [],
          ownedPaths: ["src/b.ts"],
          acceptanceCriteria: ["ok"],
        },
      ]);

      assert.equal(inserted[0]!.complexity, "low");
      assert.equal(inserted[0]!.risk, "low");
      assert.equal(inserted[1]!.complexity, undefined);
      assert.equal(inserted[1]!.risk, undefined);
      assert.equal("complexity" in inserted[1]!, false);
      assert.equal("risk" in inserted[1]!, false);

      const added = store.addTask({
        id: "t-high",
        title: "High risk task",
        description: "Auth flow",
        dependsOn: [],
        ownedPaths: ["src/auth.ts"],
        acceptanceCriteria: ["secure"],
        complexity: "high",
        risk: "high",
      });
      assert.equal(added.complexity, "high");
      assert.equal(added.risk, "high");

      const updated = store.updateTask("t-unset", {
        complexity: "medium",
        risk: "high",
      });
      assert.equal(updated.complexity, "medium");
      assert.equal(updated.risk, "high");

      const cleared = store.updateTask("t-unset", {
        complexity: null,
        risk: null,
      });
      assert.equal("complexity" in cleared, false);
      assert.equal("risk" in cleared, false);

      // Invalid values are rejected
      assert.throws(
        () =>
          store.addTask({
            id: "t-bad",
            title: "Bad",
            description: "Bad",
            dependsOn: [],
            ownedPaths: ["src/bad.ts"],
            acceptanceCriteria: ["ok"],
            complexity: "extreme" as never,
          }),
        /Invalid task complexity/,
      );
      assert.throws(
        () => store.updateTask("t-low", { risk: "critical" as never }),
        /Invalid task risk/,
      );

      // New event types round-trip cleanly
      store.appendEvent({
        schemaVersion: 1,
        timestamp: "2026-12-13T00:00:00.000Z",
        runId: "task-meta",
        type: "verifier_skipped",
        taskId: "t-low",
        attempt: 1,
        policy: "adaptive",
        reasons: ["low risk", "small diff"],
      });
      store.appendEvent({
        schemaVersion: 1,
        timestamp: "2026-12-13T00:01:00.000Z",
        runId: "task-meta",
        type: "verifier_verdict",
        taskId: "t-high",
        attempt: 1,
        verdict: { pass: true, blockers: [], nonBlockingNotes: [] },
        lenses: ["security", "contracts"],
        verifierRetry: 0,
      });
      store.appendEvent({
        schemaVersion: 1,
        timestamp: "2026-12-13T00:02:00.000Z",
        runId: "task-meta",
        type: "final_verifier_verdict",
        verdict: { pass: true, blockers: [], nonBlockingNotes: ["clean"] },
        lenses: ["correctness", "test_gaps"],
        verifierRetry: 0,
      });

      const events = store.readEvents();
      assert.equal(events.length, 3);
      assert.equal(events[0]!.type, "verifier_skipped");
      assert.equal(events[1]!.type, "verifier_verdict");
      assert.equal(events[2]!.type, "final_verifier_verdict");
    } finally {
      store.close();
    }

    // Legacy DB whose tasks table lacks complexity & risk columns migrates cleanly
    const legacyRepo = makeTempRepo();
    const initStore = new TroopStore(legacyRepo, "legacy-tasks");
    initStore.close();
    const dbPath = path.join(getRunDir(legacyRepo, "legacy-tasks"), "state.sqlite");
    const raw = new DatabaseSync(dbPath);
    try {
      raw.exec("PRAGMA foreign_keys = OFF;");
      raw.exec("DROP TABLE tasks;");
      raw.exec(`
        CREATE TABLE tasks (
          id TEXT PRIMARY KEY,
          ord INTEGER NOT NULL,
          title TEXT NOT NULL,
          description TEXT NOT NULL,
          depends_on_json TEXT NOT NULL,
          owned_paths_json TEXT NOT NULL,
          acceptance_criteria_json TEXT NOT NULL,
          verify_commands_json TEXT,
          skip_per_merge_verify INTEGER NOT NULL DEFAULT 0,
          skip_verifier INTEGER NOT NULL DEFAULT 0,
          proposal_depth INTEGER NOT NULL DEFAULT 0,
          lease_held INTEGER NOT NULL DEFAULT 0,
          unblock_dependents_on_skip INTEGER NOT NULL DEFAULT 0,
          status TEXT NOT NULL,
          active_contract_version INTEGER,
          integrated_contract_version INTEGER,
          retry_reset_attempt INTEGER,
          pending_spawn_request_id TEXT,
          active_run_id TEXT,
          attempt_base_sha TEXT,
          worktree_path TEXT,
          worktree_branch TEXT,
          candidate_commit_sha TEXT
        );
      `);
      raw
        .prepare(
          `INSERT INTO tasks (
            id, ord, title, description, depends_on_json, owned_paths_json,
            acceptance_criteria_json, status
          ) VALUES ('old-t1', 0, 'Old Task', 'Legacy row', '[]', '["src/x.ts"]', '["ok"]', 'pending')`,
        )
        .run();
    } finally {
      raw.close();
    }

    const migrated = new TroopStore(legacyRepo, "legacy-tasks");
    try {
      const oldTask = migrated.getTask("old-t1")!;
      assert.equal(oldTask.id, "old-t1");
      assert.equal("complexity" in oldTask, false);
      assert.equal("risk" in oldTask, false);

      const patched = migrated.updateTask("old-t1", {
        complexity: "high",
        risk: "medium",
        phase: "Phase 1: Core",
      });
      assert.equal(patched.complexity, "high");
      assert.equal(patched.risk, "medium");
      assert.equal(patched.phase, "Phase 1: Core");

      const cleared = migrated.updateTask("old-t1", { phase: null });
      assert.equal("phase" in cleared, false);
    } finally {
      migrated.close();
    }
  });

  it("persists tasks.phase, supports readBlackboard(taskId, limit), and detects concurrent ownedPaths conflicts across transitive DAG reachability", () => {
    const repo = makeTempRepo();
    const store = new TroopStore(repo, "phase-and-bb");
    try {
      store.createRun({ goal: "Phase test", baseCommit: "abc123" });
      store.insertTasks([
        {
          id: "t1",
          title: "Interfaces",
          phase: "Phase 1: Interfaces",
          description: "Define interfaces",
          dependsOn: [],
          ownedPaths: ["src/types.ts"],
          acceptanceCriteria: ["ok"],
        },
        {
          id: "t2",
          title: "Impl",
          description: "Implement",
          dependsOn: ["t1"],
          ownedPaths: ["src/impl.ts"],
          acceptanceCriteria: ["ok"],
        },
      ]);
      assert.equal(store.getTask("t1")?.phase, "Phase 1: Interfaces");
      assert.equal(store.getTask("t2")?.phase, undefined);

      // Blackboard filtering by taskId and bounded limit (most recent in chronological order)
      store.postBlackboardEntry({
        taskId: "t1",
        attempt: 1,
        kind: "discovery",
        summary: "first t1",
      });
      store.postBlackboardEntry({
        taskId: "t2",
        attempt: 1,
        kind: "decision",
        summary: "first t2",
      });
      store.postBlackboardEntry({
        taskId: "t1",
        attempt: 1,
        kind: "warning",
        summary: "second t1",
      });
      store.postBlackboardEntry({
        taskId: "t1",
        attempt: 1,
        kind: "interface_note",
        summary: "third t1",
      });

      const t1Latest2 = store.readBlackboard({
        includeProvisional: true,
        taskId: "t1",
        limit: 2,
      });
      assert.deepEqual(
        t1Latest2.map((e) => e.summary),
        ["second t1", "third t1"],
      );
    } finally {
      store.close();
    }

    // Concurrent ownedPaths conflict detection:
    // 1. Transitive dependency edge A -> M -> B prevents conflict
    assert.deepEqual(
      findConcurrentOwnedPathConflicts([
        { id: "a", dependsOn: [], ownedPaths: ["src/shared.ts"], status: "pending" },
        { id: "m", dependsOn: ["a"], ownedPaths: ["src/mid.ts"], status: "pending" },
        { id: "b", dependsOn: ["m"], ownedPaths: ["src/**"], status: "pending" },
      ]),
      [],
    );

    // 2. Unordered non-terminal tasks with overlapping paths are flagged
    const conflicts = findConcurrentOwnedPathConflicts([
      { id: "a", dependsOn: [], ownedPaths: ["src/foo.ts"], status: "ready" },
      { id: "b", dependsOn: [], ownedPaths: ["src/**"], status: "pending" },
      { id: "c", dependsOn: [], ownedPaths: ["docs/readme.md"], status: "pending" },
    ]);
    assert.equal(conflicts.length, 1);
    assert.equal(conflicts[0]!.taskA, "a");
    assert.equal(conflicts[0]!.taskB, "b");
    assert.deepEqual(conflicts[0]!.overlappingPatterns, [
      { patternA: "src/foo.ts", patternB: "src/**" },
    ]);

    // 3. Already-integrated and skipped tasks are ignored
    assert.deepEqual(
      findConcurrentOwnedPathConflicts([
        { id: "done", dependsOn: [], ownedPaths: ["src/a.ts"], status: "integrated" },
        { id: "skip", dependsOn: [], ownedPaths: ["src/a.ts"], status: "skipped" },
        { id: "fix", dependsOn: [], ownedPaths: ["src/a.ts"], status: "pending" },
      ]),
      [],
    );

    // 4. Case-insensitive APFS overlap detection
    const ciConflicts = findConcurrentOwnedPathConflicts(
      [
        { id: "a", dependsOn: [], ownedPaths: ["src/Foo.ts"], status: "pending" },
        { id: "b", dependsOn: [], ownedPaths: ["src/foo.ts"], status: "pending" },
      ],
      { caseInsensitive: true },
    );
    assert.equal(ciConflicts.length, 1);
  });
});
