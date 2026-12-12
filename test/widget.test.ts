import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { TroopStatusSnapshotLike } from "../src/cli-format.ts";
import { DEFAULT_RUN_CONFIG } from "../src/config.ts";
import type { TroopLandingState } from "../src/extension/types.ts";
import {
  createTroopWidgetFactory,
  renderTroopWidgetLines,
  type MinimalWidgetThemeLike,
} from "../src/extension/widget.ts";
import type { SwarmRun, TaskNode } from "../src/types.ts";

function stripAnsi(s: string): string {
  return s.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "");
}

function makeRun(overrides?: Partial<SwarmRun>): SwarmRun {
  return {
    schemaVersion: 1,
    id: "20261212-083426-0265fd",
    goal: "Android offline sync",
    baseCommit: "1111111111111111111111111111111111111111",
    integrationBranch: "troop/run-20261212-083426-0265fd",
    expectedIntegrationSha: "2222222222222222222222222222222222222222",
    contractVersion: 1,
    contractSha256: "abc123",
    status: "running",
    targetBranch: "android",
    config: { ...DEFAULT_RUN_CONFIG },
    budget: {
      estimatedCostUsd: 0,
      inputTokens: 1000,
      outputTokens: 500,
      spawnsUsed: 40,
    },
    createdAt: "2026-12-12T10:00:00Z",
    updatedAt: "2026-12-12T10:05:00Z",
    ...overrides,
  };
}

function makeTask(overrides?: Partial<TaskNode>): TaskNode {
  return {
    id: "t1",
    title: "SyncRepo implementation",
    description: "Implement SyncRepo",
    dependsOn: [],
    ownedPaths: ["src/sync.kt"],
    acceptanceCriteria: ["passes"],
    leaseHeld: false,
    status: "pending",
    attempts: [],
    ...overrides,
  };
}

function makeSnapshot(
  overrides?: Partial<TroopStatusSnapshotLike>,
): TroopStatusSnapshotLike {
  return {
    run: makeRun(),
    tasks: [
      makeTask({ id: "t0", title: "Schema", status: "integrated" }),
      makeTask({
        id: "t1",
        title: "SyncRepo implementation",
        status: "running",
        leaseHeld: true,
      }),
      makeTask({ id: "t2", title: "Offline queue tests", status: "pending" }),
    ],
    blackboardCount: 11,
    contractsMarkdown: "# Contracts",
    activeWorkers: 1,
    mergeQueueDepth: 0,
    ...overrides,
  };
}

const mockTheme: MinimalWidgetThemeLike = {
  fg(token, text) {
    return `\x1b[38;5;1m<${token}>${text}\x1b[0m`;
  },
  bold(text) {
    return `\x1b[1m${text}\x1b[22m`;
  },
};

describe("below-editor Troop widget renderer", () => {
  it("returns empty lines for null or aborted snapshots", () => {
    assert.deepEqual(renderTroopWidgetLines(null), []);
    assert.deepEqual(
      renderTroopWidgetLines(
        makeSnapshot({ run: makeRun({ status: "aborted" }) }),
      ),
      [],
    );
  });

  it("renders running active workers & verifiers in a clean tree and suppresses zero/n/a clutter", () => {
    const nowMs = Date.parse("2026-12-12T10:05:42Z");
    const snap = makeSnapshot({
      run: makeRun({
        budget: {
          estimatedCostUsd: 0.48,
          inputTokens: 12000,
          outputTokens: 3000,
          spawnsUsed: 6,
        },
      }),
      tasks: [
        makeTask({ id: "t0", title: "Schema", status: "integrated" }),
        makeTask({ id: "t1", title: "SyncRepo implementation", status: "running" }),
        makeTask({ id: "t2", title: "Offline queue tests", status: "running" }),
        makeTask({ id: "t3", title: "Auth token refresh", status: "verifying" }),
        makeTask({ id: "t4", title: "Docs", status: "pending" }),
      ],
      activeWorkers: 2,
      activeVerifyingTaskId: "t3",
      activeWorkerActivities: {
        t1: {
          taskId: "t1",
          attempt: 1,
          startedAt: "2026-12-12T10:05:00Z",
          lastActivityAt: "2026-12-12T10:05:40Z",
          currentAction: "editing SyncRepo.kt",
        },
        t2: {
          taskId: "t2",
          attempt: 2,
          startedAt: "2026-12-12T10:05:24Z",
          lastActivityAt: "2026-12-12T10:05:41Z",
          currentAction: "running ./gradlew test",
        },
      },
    });

    const lines = renderTroopWidgetLines(snap, { width: 110, nowMs });
    // Root + 2 workers + 1 verifier + bottom divider = 5 lines
    assert.equal(lines.length, 5);
    assert.match(lines[0], /^ ● Troop\(Android offline sync\)/);
    assert.match(lines[0], /█+░+ 1\/5 · 2 active · 1 verifying · \$0\.48/);

    // Zero / internal clutter is omitted
    const joined = lines.join("\n");
    assert.doesNotMatch(joined, /20261212-083426-0265fd/);
    assert.doesNotMatch(joined, /\bv1\b/);
    assert.doesNotMatch(joined, /budget: n\/a/);
    assert.doesNotMatch(joined, /spawns/);
    assert.doesNotMatch(joined, /\bbb 11\b/);
    assert.doesNotMatch(joined, /0 failed|0 merge-q/);

    // Tree structure aligned under bullet
    assert.match(lines[1], /^ ├─ ● t1 · SyncRepo implementation.*editing SyncRepo\.kt.*42s$/);
    assert.match(lines[2], /^ ├─ ● t2 · Offline queue tests #2.*running \.\/gradlew test.*18s$/);
    assert.match(lines[3], /^ └─ ◆ t3 · Auth token refresh.*verifying…$/);
    assert.equal(lines[4], "─".repeat(110));
  });

  it("omits $cost when estimatedCostUsd is 0 and shows v2 only when contract was amended", () => {
    const snap = makeSnapshot({
      run: makeRun({
        contractVersion: 2,
        budget: {
          estimatedCostUsd: 0,
          inputTokens: 5000,
          outputTokens: 1000,
          spawnsUsed: 10,
        },
      }),
    });
    const lines = renderTroopWidgetLines(snap, { width: 100 });
    assert.match(lines[0], /\bv2\b/);
    assert.doesNotMatch(lines[0], /\$|n\/a/);
  });

  it("prioritizes attention rows (blockers/proposals) over worker overflow and flags stalled workers", () => {
    const nowMs = Date.parse("2026-12-12T10:10:00Z");
    const tasks = Array.from({ length: 6 }, (_, i) =>
      makeTask({ id: `t${i + 1}`, title: `Worker ${i + 1}`, status: "running" }),
    );
    const activeWorkerActivities = Object.fromEntries(
      tasks.map((t, i) => [
        t.id,
        {
          taskId: t.id,
          attempt: 1,
          startedAt: "2026-12-12T10:08:00Z",
          lastActivityAt: "2026-12-12T10:09:50Z",
          currentAction: `working on ${t.id}`,
          stalled: i === 0,
        },
      ]),
    );

    const snap = makeSnapshot({
      tasks,
      activeWorkers: 6,
      activeWorkerActivities,
      pendingContractBlockersCount: 1,
      pendingProposalsCount: 2,
    });

    const lines = renderTroopWidgetLines(snap, { width: 110, nowMs });
    // Root + max 5 tree rows + divider = 7 lines
    assert.equal(lines.length, 7);
    assert.match(lines[1], /^ ├─ ⚠ t1.*\[stalled\?\] 2m00s$/);
    assert.ok(lines.some((l) => /… \+4 more active/.test(l)));
    assert.ok(lines.some((l) => /⚠ 1 contract blocker — \/troop amend/.test(l)));
    assert.ok(lines.some((l) => /└─ ⚠ 2 pending proposals — \/troop proposals/.test(l)));
  });

  it("auto-collapses to 1 calm warm/ready line across all completed landing states", () => {
    const baseCompleted = makeSnapshot({
      run: makeRun({ status: "completed" }),
      tasks: [
        makeTask({ id: "t0", status: "integrated" }),
        makeTask({ id: "t1", status: "integrated" }),
      ],
      activeWorkers: 0,
    });

    const cases: Array<{ landing: TroopLandingState | null; expected: RegExp }> = [
      {
        landing: {
          runId: baseCompleted.run.id,
          status: "applied",
          strategyUsed: "ff",
          targetBranch: "android",
        },
        expected: /2\/2 landed · ready for follow-ups \(\/troop undo · \/troop stop\)/,
      },
      {
        landing: {
          runId: baseCompleted.run.id,
          status: "fallback_branch",
          strategyUsed: "branch",
          branchName: "troop/review-1",
        },
        expected: /2\/2 on troop\/review-1 · \/troop diff or ask in chat/,
      },
      {
        landing: {
          runId: baseCompleted.run.id,
          status: "failed",
          error: "merge conflict",
        },
        expected: /2\/2 auto-apply failed · \/troop diff or ask in chat/,
      },
      {
        landing: {
          runId: baseCompleted.run.id,
          status: "skipped",
          branchName: "troop/run-1",
        },
        expected: /2\/2 ready on troop\/run-1 · \/troop diff or ask in chat/,
      },
      {
        landing: {
          runId: baseCompleted.run.id,
          status: "undone",
          targetBranch: "android",
        },
        expected: /reverted · ready for follow-ups \(\/troop stop\)/,
      },
      {
        landing: null,
        expected: /2\/2 done · ready for follow-ups \(\/troop diff · \/troop stop\)/,
      },
    ];

    for (const c of cases) {
      const lines = renderTroopWidgetLines(baseCompleted, {
        width: 120,
        landing: c.landing,
      });
      // Always 1 root line + 1 divider (no tree rows when completed)
      assert.equal(lines.length, 2);
      assert.match(lines[0], c.expected);
    }
  });

  it("shows single-line bar for scouting, contract_review, and verifying_final, and attention branches for paused/failed", () => {
    const scouting = renderTroopWidgetLines(
      makeSnapshot({ run: makeRun({ status: "scouting" }), tasks: [], activeWorkers: 0 }),
      { width: 100 },
    );
    assert.equal(scouting.length, 2);
    assert.match(scouting[0], /scouting codebase…/);

    const review = renderTroopWidgetLines(
      makeSnapshot({
        run: makeRun({ status: "contract_review" }),
        draftTaskCount: 5,
        tasks: [],
        activeWorkers: 0,
      }),
      { width: 100 },
    );
    assert.equal(review.length, 2);
    assert.match(review[0], /plan ready \(5 tasks\) — \/troop to review/);

    const finalVerify = renderTroopWidgetLines(
      makeSnapshot({
        run: makeRun({ status: "verifying_final" }),
        tasks: [makeTask({ id: "t0", status: "integrated" })],
        activeWorkers: 0,
      }),
      { width: 100 },
    );
    assert.equal(finalVerify.length, 2);
    assert.match(finalVerify[0], /1\/1 · final verification…/);

    const paused = renderTroopWidgetLines(
      makeSnapshot({
        run: makeRun({ status: "paused", pauseReason: "task_failed" }),
        tasks: [makeTask({ id: "t7", title: "Tests", status: "failed" })],
        activeWorkers: 0,
        lastDiagnostic: "gradle test exited 1",
      }),
      { width: 110 },
    );
    assert.equal(paused.length, 4); // root + pause hint + diag + divider
    assert.match(paused[0], /paused: task failed/);
    assert.match(paused[1], /^ ├─ ⚠ task failed/);
    assert.match(paused[2], /^ └─ ✗ t7 — gradle test exited 1 \(\/troop status t7\)/);

    const failed = renderTroopWidgetLines(
      makeSnapshot({
        run: makeRun({ status: "failed" }),
        tasks: [makeTask({ id: "t7", title: "Tests", status: "failed" })],
        activeWorkers: 0,
        lastDiagnostic: "fatal merge error",
      }),
      { width: 110 },
    );
    assert.equal(failed.length, 3); // root + failure row + divider
    assert.match(failed[0], /failed · 0\/1 · 1 failed/);
    assert.match(failed[1], /^ └─ ✗ t7 · Tests — fatal merge error/);
  });

  it("strictly clamps visible width across narrow and wide terminals and applies theme tokens safely", () => {
    const snap = makeSnapshot({
      run: makeRun({
        goal: "A very long goal description that should clip cleanly without ever overflowing narrow terminal panes",
      }),
      tasks: [
        makeTask({
          id: "t1-long-task",
          title: "Very long worker task title for responsive width check",
          status: "running",
        }),
      ],
      activeWorkers: 1,
      activeWorkerActivities: {
        "t1-long-task": {
          taskId: "t1-long-task",
          attempt: 2,
          startedAt: "2026-12-12T10:05:00Z",
          lastActivityAt: "2026-12-12T10:05:40Z",
          currentAction:
            "running very long shell command ./gradlew :app:connectedDebugAndroidTest --info",
        },
      },
    });

    for (const width of [40, 60, 80, 100, 140]) {
      const plainLines = renderTroopWidgetLines(snap, {
        width,
        nowMs: Date.parse("2026-12-12T10:05:42Z"),
      });
      for (const line of plainLines) {
        assert.ok(
          line.length <= width,
          `Expected line length <= ${width}, got ${line.length}: ${JSON.stringify(line)}`,
        );
      }
    }

    // Factory invokes theme.fg/bold and tolerates borderMuted fallback to dim
    const fallbackTheme: MinimalWidgetThemeLike = {
      fg(token, text) {
        if (token === "borderMuted") throw new Error("unsupported token");
        return mockTheme.fg!(token, text);
      },
      bold: mockTheme.bold,
    };
    const factory = createTroopWidgetFactory(snap, {
      nowMs: Date.parse("2026-12-12T10:05:42Z"),
    });
    const comp = factory(undefined, fallbackTheme);
    const themedLines = comp.render(100);
    assert.ok(themedLines[0].includes("<accent>●"));
    assert.ok(themedLines[themedLines.length - 1].includes("<dim>─"));
    for (const line of themedLines) {
      assert.ok(stripAnsi(line).length > 0);
    }
  });
});
