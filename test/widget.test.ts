import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { TroopStatusSnapshotLike } from "../src/cli-format.ts";
import { DEFAULT_RUN_CONFIG } from "../src/config.ts";
import type { TroopLandingState } from "../src/extension/types.ts";
import {
  createTroopWidgetFactory,
  measureVisibleWidth,
  renderTroopWidgetLines,
  sliceActiveAgentsForBudget,
  stripTerminalEscapes,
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
    assert.match(lines[3], /^ └─ ◆ review t3 · Auth token refresh.*verifying…$/);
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
    assert.ok(lines.some((l) => /⚠ 1 contract blocker — \/troop or ask in chat/.test(l)));
    assert.ok(lines.some((l) => /└─ ⚠ 2 pending proposals — \/troop or ask in chat/.test(l)));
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
          measureVisibleWidth(line) <= width,
          `Expected line visibleWidth <= ${width}, got ${measureVisibleWidth(line)}: ${JSON.stringify(line)}`,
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

  it("handles narrow, zero, and non-finite widths without ever exceeding target width", () => {
    const snap = makeSnapshot({
      tasks: [
        makeTask({ id: "t0", status: "integrated" }),
        makeTask({ id: "t1", title: "Worker task", status: "running" }),
      ],
      activeWorkers: 1,
      activeWorkerActivities: {
        t1: {
          taskId: "t1",
          attempt: 1,
          startedAt: "2026-12-12T10:05:00Z",
          lastActivityAt: "2026-12-12T10:05:40Z",
          currentAction: "editing src/extension/widget.ts",
          stalled: true,
        },
      },
    });

    assert.deepEqual(renderTroopWidgetLines(snap, { width: 0 }), []);
    assert.deepEqual(renderTroopWidgetLines(snap, { width: -10 }), []);
    assert.deepEqual(renderTroopWidgetLines(snap, { width: Number.NaN }), []);
    assert.deepEqual(
      renderTroopWidgetLines(snap, { width: Number.POSITIVE_INFINITY }),
      [],
    );

    const widths = [1, 2, 5, 10, 20, 23, 24, 26, 30, 37, 40, 60, 80, 100, 120, 160];
    const nowMs = Date.parse("2026-12-12T10:08:00Z");
    for (const width of widths) {
      const lines = renderTroopWidgetLines(snap, { width, nowMs });
      assert.ok(lines.length >= 2, `Expected lines at width=${width}`);
      for (const line of lines) {
        const vw = measureVisibleWidth(line);
        assert.ok(
          vw <= width,
          `Width overflow at width=${width}: visibleWidth=${vw} line=${JSON.stringify(line)}`,
        );
      }
      // Bottom divider matches exact width
      assert.equal(measureVisibleWidth(lines[lines.length - 1]), width);
    }
  });

  it("strictly clamps CJK, BMP/ZWJ emoji, flags, and combining marks without splitting surrogate pairs", () => {
    const nowMs = Date.parse("2026-12-12T10:08:00Z");
    const unicodeRunning = makeSnapshot({
      run: makeRun({
        goal: "🚀 离线同步引擎 👨‍👩‍👧‍👦 🇺🇸 café\u0301 ✅ ⚡ 日本語テスト",
      }),
      tasks: [
        makeTask({ id: "t0", status: "integrated" }),
        makeTask({
          id: "t1-中文",
          title: "实现离线队列同步模块 👨‍👩‍👧‍👦 ✅",
          status: "running",
        }),
      ],
      activeWorkers: 1,
      activeWorkerActivities: {
        "t1-中文": {
          taskId: "t1-中文",
          attempt: 2,
          startedAt: "2026-12-12T10:05:00Z",
          lastActivityAt: "2026-12-12T10:05:10Z",
          currentAction: "⚡ 正在运行完整测试套件 👨‍👩‍👧‍👦 🚀 検証中",
          stalled: true,
        },
      },
    });

    const unicodePaused = makeSnapshot({
      run: makeRun({
        status: "paused",
        pauseReason: "task_failed",
        goal: "日本語ゴール 🚀",
      }),
      tasks: [makeTask({ id: "t1", title: "テスト", status: "failed" })],
      activeWorkers: 0,
      lastDiagnostic: "错误：验证失败，请检查数据库连接设置与权限配置 ✅ 👨‍👩‍👧‍👦",
    });

    const unicodeBranch = makeSnapshot({
      run: makeRun({
        status: "completed",
        goal: "機能追加テスト 🚀",
        integrationBranch: "troop/日本語ブランチ名-🚀-テスト",
      }),
      tasks: [makeTask({ id: "t1", status: "integrated" })],
      activeWorkers: 0,
    });

    const widths = [1, 10, 20, 24, 26, 30, 37, 40, 60, 80, 100, 120, 160];
    const hasLoneSurrogate = (s: string): boolean => {
      for (let i = 0; i < s.length; i++) {
        const code = s.charCodeAt(i);
        if (code >= 0xd800 && code <= 0xdbff) {
          const next = s.charCodeAt(i + 1);
          if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
          i++;
        } else if (code >= 0xdc00 && code <= 0xdfff) {
          return true;
        }
      }
      return false;
    };

    const scenarios: Array<{
      name: string;
      snap: TroopStatusSnapshotLike;
      landing?: TroopLandingState | null;
    }> = [
      { name: "unicode-running", snap: unicodeRunning },
      { name: "unicode-paused", snap: unicodePaused },
      {
        name: "unicode-fallback-branch",
        snap: unicodeBranch,
        landing: {
          runId: unicodeBranch.run.id,
          status: "fallback_branch",
          strategyUsed: "branch",
          branchName: "troop/日本語ブランチ名-🚀-テスト",
        },
      },
    ];

    for (const sc of scenarios) {
      for (const width of widths) {
        const lines = renderTroopWidgetLines(sc.snap, {
          width,
          nowMs,
          landing: sc.landing,
        });
        for (const line of lines) {
          const vw = measureVisibleWidth(line);
          assert.ok(
            vw <= width,
            `${sc.name} overflowed width=${width}: visibleWidth=${vw} line=${JSON.stringify(line)}`,
          );
          assert.equal(
            hasLoneSurrogate(line),
            false,
            `${sc.name} split a surrogate pair at width=${width}: ${JSON.stringify(line)}`,
          );
        }
      }
    }
  });

  it("strips CSI, OSC (BEL & ST), DCS, APC, PM, SOS, 2-byte ESC, and C0/C1 controls from all untrusted fields", () => {
    const hostile = [
      "\x1b[31mRED\x1b[0m",
      "\x1b]0;HIJACK\x07",
      "\x1b]8;;https://evil.example\x07link\x1b]8;;\x07",
      "\x1b]8;;https://evil.example\x1b\\stlink\x1b]8;;\x1b\\",
      "\x1b_pi:cursor\x07",
      "\x1bP+q544e\x1b\\",
      "\x1b^pm\x1b\\",
      "\x1bXsos\x1b\\",
      "\x1bc",
      "a\nb\rc\td\x00\x07\x7f\x9b31mclean",
    ].join(" ");

    const runningSnap = makeSnapshot({
      run: makeRun({ goal: hostile }),
      tasks: [
        makeTask({
          id: "t1\x1b]0;ID\x07\n",
          title: `Title ${hostile}`,
          status: "running",
        }),
      ],
      activeWorkers: 1,
      activeWorkerActivities: {
        "t1\x1b]0;ID\x07\n": {
          taskId: "t1\x1b]0;ID\x07\n",
          attempt: 1,
          startedAt: "2026-12-12T10:05:00Z",
          lastActivityAt: "2026-12-12T10:05:30Z",
          currentAction: hostile,
        },
      },
    });

    const branchSnap = makeSnapshot({
      run: makeRun({
        status: "completed",
        goal: "Safe goal",
        integrationBranch: "troop/\x1b[31mbad\x07\nbranch",
      }),
      tasks: [makeTask({ id: "t1", status: "integrated" })],
      activeWorkers: 0,
    });

    const diagSnap = makeSnapshot({
      run: makeRun({ status: "paused", pauseReason: "task_failed" }),
      tasks: [makeTask({ id: "t1\x1b[31m\n", status: "failed" })],
      activeWorkers: 0,
      lastDiagnostic: hostile,
    });

    const allLines = [
      ...renderTroopWidgetLines(runningSnap, { width: 100 }),
      ...renderTroopWidgetLines(runningSnap, { width: 25 }),
      ...renderTroopWidgetLines(branchSnap, {
        width: 100,
        landing: {
          runId: branchSnap.run.id,
          status: "fallback_branch",
          strategyUsed: "branch",
          branchName: "troop/\x1b]8;;https://evil\x07evil\x1b]8;;\x07\n",
        },
      }),
      ...renderTroopWidgetLines(diagSnap, { width: 100 }),
    ];

    for (const line of allLines) {
      assert.equal(
        /[\x00-\x1f\x7f-\x9f]/.test(line),
        false,
        `Control or escape sequence leaked: ${JSON.stringify(line)}`,
      );
      assert.equal(line.includes("HIJACK"), false);
      assert.equal(line.includes("pi:cursor"), false);
      assert.equal(line.includes("+q544e"), false);
    }
    assert.equal(stripTerminalEscapes("\x1b[38;5;208mhi\x1b[0m"), "hi");
  });

  it("evaluates fresh Date.now() on each redraw when nowMs is not pinned in createTroopWidgetFactory", () => {
    const snap = makeSnapshot({
      tasks: [makeTask({ id: "t1", title: "Worker", status: "running" })],
      activeWorkers: 1,
      activeWorkerActivities: {
        t1: {
          taskId: "t1",
          attempt: 1,
          startedAt: "2026-12-12T10:05:00Z",
          lastActivityAt: "2026-12-12T10:05:05Z",
          currentAction: "compiling",
        },
      },
    });

    const origNow = Date.now;
    try {
      let fakeNow = Date.parse("2026-12-12T10:05:10Z");
      Date.now = () => fakeNow;

      const factory = createTroopWidgetFactory(snap);
      const comp = factory(undefined, undefined);

      const first = comp.render(100);
      assert.match(first[1], /\b10s$/);

      fakeNow = Date.parse("2026-12-12T10:05:45Z");
      const second = comp.render(100);
      assert.match(second[1], /\b45s$/);
    } finally {
      Date.now = origNow;
    }
  });

  it("deduplicates verifying tasks from activeWorkerActivities, ignores stale activities, and supports fallbacks", () => {
    const nowMs = Date.parse("2026-12-12T10:05:30Z");
    const snap = makeSnapshot({
      tasks: [
        makeTask({ id: "t0", title: "Done task", status: "integrated" }),
        makeTask({ id: "t1", title: "Verifying task", status: "verifying" }),
        makeTask({
          id: "t2",
          title: "Fallback recentOutput",
          status: "running",
        }),
        makeTask({
          id: "t3",
          title: "Starting without heartbeat",
          status: "running",
          attempts: [
            {
              attempt: 1,
              startedAt: "2026-12-12T10:05:20Z",
              outcome: "running",
            } as unknown as TaskNode["attempts"][number],
          ],
        }),
      ],
      activeWorkers: 2,
      activeVerifyingTaskId: "t1",
      activeWorkerActivities: {
        // Stale integrated task -> must be ignored
        t0: {
          taskId: "t0",
          attempt: 1,
          startedAt: "2026-12-12T10:00:00Z",
          lastActivityAt: "2026-12-12T10:01:00Z",
          currentAction: "stale action",
        },
        // Same task as activeVerifyingTaskId -> must appear ONLY as verifier
        t1: {
          taskId: "t1",
          attempt: 1,
          startedAt: "2026-12-12T10:04:00Z",
          lastActivityAt: "2026-12-12T10:05:20Z",
          currentAction: "running tests",
        },
        // Empty currentAction falls back to recentOutput
        t2: {
          taskId: "t2",
          attempt: 1,
          startedAt: "2026-12-12T10:05:00Z",
          lastActivityAt: "2026-12-12T10:05:25Z",
          currentAction: "  \x1b[32m  \x1b[0m ",
          recentOutput: "wrote migration 002.sql",
        },
      },
    });

    const lines = renderTroopWidgetLines(snap, {
      width: 110,
      nowMs,
      includeDivider: false,
    });
    // Root + t2 (worker) + t3 (starting worker) + t1 (verifier) = 4 lines (no divider)
    assert.equal(lines.length, 4);
    assert.equal(
      lines.filter((l) => l.includes("t1")).length,
      1,
      "t1 should appear only once (as verifier)",
    );
    assert.equal(
      lines.some((l) => l.includes("t0") || l.includes("stale action")),
      false,
      "stale integrated task activity must be ignored",
    );
    assert.ok(lines.some((l) => /● t2.*wrote migration 002\.sql/.test(l)));
    assert.ok(lines.some((l) => /● t3.*starting….*10s$/.test(l)));
    assert.ok(lines.some((l) => /◆ review t1.*verifying…/.test(l)));

    // mergeQueueDepth fallback when 0 active and 0 verifying
    const queuedSnap = makeSnapshot({
      tasks: [
        makeTask({ id: "t0", status: "integrated" }),
        makeTask({ id: "t1", status: "queued_for_merge" }),
      ],
      activeWorkers: 0,
      mergeQueueDepth: 1,
    });
    const queuedLines = renderTroopWidgetLines(queuedSnap, {
      width: 100,
      includeDivider: false,
    });
    assert.equal(queuedLines.length, 1);
    assert.match(queuedLines[0], /1\/2 · 1 queued/);
  });

  it("never leaves dangling dot separators or trailing whitespace when clamping", () => {
    const snap = makeSnapshot({
      run: makeRun({
        goal: "Android offline sync",
        budget: {
          estimatedCostUsd: 0.48,
          inputTokens: 1000,
          outputTokens: 500,
          spawnsUsed: 4,
        },
      }),
      tasks: [
        makeTask({ id: "t0", status: "integrated" }),
        makeTask({ id: "t1", status: "running" }),
      ],
      activeWorkers: 1,
    });

    for (let width = 1; width <= 65; width++) {
      const lines = renderTroopWidgetLines(snap, {
        width,
        includeDivider: false,
      });
      for (const line of lines) {
        assert.ok(
          measureVisibleWidth(line) <= width,
          `Overflow at width=${width}: ${JSON.stringify(line)}`,
        );
        assert.equal(
          /(?:·|\s)\s*$|·\s*…$/.test(line),
          false,
          `Dangling separator/whitespace at width=${width}: ${JSON.stringify(line)}`,
        );
      }
    }
  });

  it("prioritizes stalled workers and verifiers ahead of healthy workers on overflow", () => {
    const nowMs = Date.parse("2026-12-12T10:10:00Z");
    const tasks = [
      makeTask({ id: "t1", title: "Healthy 1", status: "running" }),
      makeTask({ id: "t2", title: "Healthy 2", status: "running" }),
      makeTask({ id: "t3", title: "Healthy 3", status: "running" }),
      makeTask({ id: "t4", title: "Healthy 4", status: "running" }),
      makeTask({ id: "t5", title: "Stalled Late", status: "running" }),
      makeTask({ id: "t6", title: "Verifier Late", status: "verifying" }),
    ];
    const activeWorkerActivities = Object.fromEntries(
      tasks.slice(0, 5).map((t) => [
        t.id,
        {
          taskId: t.id,
          attempt: 1,
          startedAt: "2026-12-12T10:05:00Z",
          lastActivityAt: "2026-12-12T10:09:50Z",
          currentAction: `working ${t.id}`,
          stalled: t.id === "t5",
        },
      ]),
    );

    const snap = makeSnapshot({
      tasks,
      activeWorkers: 5,
      activeVerifyingTaskId: "t6",
      activeWorkerActivities,
      pendingContractBlockersCount: 1,
      pendingProposalsCount: 1,
    });

    const lines = renderTroopWidgetLines(snap, { width: 110, nowMs });
    // Root + 2 prioritized agents (t5 stalled, t6 verifier) + overflow (+4 more) + 2 attention + divider = 7
    assert.equal(lines.length, 7);
    assert.match(lines[1], /^ ├─ ⚠ t5.*\[stalled\?\]/);
    assert.match(lines[2], /^ ├─ ◆ review t6.*verifying…/);
    assert.match(lines[3], /^ ├─ … \+4 more active$/);
    assert.match(lines[4], /^ ├─ ⚠ 1 contract blocker/);
    assert.match(lines[5], /^ └─ ⚠ 1 pending proposal/);

    // Explicit agentBudget === 0 and agentBudget === 1 edge cases
    const sampleAgents = [
      { kind: "worker" as const, taskId: "t1", action: "a" },
      { kind: "worker" as const, taskId: "t2", action: "b", stalled: true },
      { kind: "verifier" as const, taskId: "t3", action: "verifying…" },
    ];
    assert.deepEqual(sliceActiveAgentsForBudget(sampleAgents, 0), []);
    assert.deepEqual(sliceActiveAgentsForBudget(sampleAgents, 1), [
      { kind: "overflow", count: 3, shown: 0 },
    ]);
  });

  it("shows draining workers during graceful pause and scopes diagnostic task-ID prefix to task-scoped reasons", () => {
    const nowMs = Date.parse("2026-12-12T10:06:00Z");
    const drainingPaused = makeSnapshot({
      run: makeRun({ status: "paused", pauseReason: "user" }),
      tasks: [
        makeTask({ id: "t0", status: "integrated" }),
        makeTask({ id: "t1", title: "Draining worker", status: "running" }),
        makeTask({ id: "t2", title: "Unrelated failure", status: "failed" }),
      ],
      activeWorkers: 1,
      activeWorkerActivities: {
        t1: {
          taskId: "t1",
          attempt: 1,
          startedAt: "2026-12-12T10:05:00Z",
          lastActivityAt: "2026-12-12T10:05:50Z",
          currentAction: "finishing current test run",
        },
      },
      lastDiagnostic: "Paused by user request",
    });

    const drainLines = renderTroopWidgetLines(drainingPaused, {
      width: 110,
      nowMs,
    });
    assert.match(drainLines[0], /paused · 1\/3 · 1 draining · 1 failed/);
    assert.match(drainLines[1], /^ ├─ ⚠ paused — \/troop resume/);
    // pauseReason="user" is NOT task-scoped -> must not prefix t2
    assert.match(drainLines[2], /^ ├─ ✗ Paused by user request$/);
    assert.match(drainLines[3], /^ └─ ● t1 · Draining worker.*finishing current test run.*1m00s$/);

    // Run-level pauseReason (final_verify_failed) also does not prefix unrelated failed task ID
    const runLevelPaused = makeSnapshot({
      run: makeRun({ status: "paused", pauseReason: "final_verify_failed" }),
      tasks: [makeTask({ id: "t9", title: "Old failure", status: "failed" })],
      activeWorkers: 0,
      lastDiagnostic: "integration suite exited 1",
    });
    const runLevelLines = renderTroopWidgetLines(runLevelPaused, { width: 110 });
    assert.match(runLevelLines[2], /^ └─ ✗ integration suite exited 1$/);
    assert.equal(runLevelLines[2].includes("t9"), false);
  });

  it("renders integrity_error pause reason clearly as a run-level divergence alert", () => {
    const snap = makeSnapshot({
      run: makeRun({ status: "paused", pauseReason: "integrity_error" }),
      tasks: [
        makeTask({ id: "t0", status: "integrated" }),
        makeTask({ id: "t1", title: "Unrelated failure", status: "failed" }),
      ],
      activeWorkers: 0,
      lastDiagnostic:
        "Integration branch moved externally (expected 22222222, found 33333333)",
    });

    const lines = renderTroopWidgetLines(snap, { width: 120 });
    assert.equal(lines.length, 4); // root + pause attention + diagnostic + divider
    assert.match(lines[0], /paused: integrity error/);
    assert.match(
      lines[1],
      /^ ├─ ⚠ integration branch diverged externally — \/troop status or \/troop diff to inspect$/,
    );
    // Run-level pauseReason -> must not prefix unrelated failed task ID
    assert.match(
      lines[2],
      /^ └─ ✗ Integration branch moved externally \(expected 22222222, found 33333333\)$/,
    );
    assert.equal(lines[2].includes("t1"), false);
  });

  it("handles line separators, non-SGR CSI, and unterminated sequences in stripTerminalEscapes and sanitization", () => {
    assert.equal(
      stripTerminalEscapes("\x1b[?25lhello message\x1b[0m"),
      "hello message",
    );
    assert.equal(stripTerminalEscapes("ok\x1b]0;unterminated title"), "ok");
    assert.equal(stripTerminalEscapes("ok\x1bPunterminated dcs"), "ok");
    assert.equal(measureVisibleWidth("\x1b[32m日本語 🚀\x1b[0m"), 9);

    const sepSnap = makeSnapshot({
      run: makeRun({ goal: "line1\u2028line2\u2029line3" }),
      tasks: [makeTask({ id: "t0", status: "integrated" })],
      activeWorkers: 0,
    });
    const lines = renderTroopWidgetLines(sepSnap, { width: 100 });
    assert.match(lines[0], /Troop\(line1 line2 line3\)/);
    assert.equal(/[\u2028\u2029]/.test(lines[0]), false);
  });
});
