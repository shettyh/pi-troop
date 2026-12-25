import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Component, TUI } from "@earendil-works/pi-tui";
import type { TroopStatusSnapshotLike } from "../src/cli-format.ts";
import { DEFAULT_RUN_CONFIG } from "../src/config.ts";
import { AgentStreamOverlayComponent } from "../src/extension/agent-stream-overlay.ts";
import { AgentStreamStore } from "../src/extension/agent-stream-store.ts";
import {
  TroopTreeController,
  shouldEnterTreeOnDownArrow,
  shouldEnterTreeOnTerminalInput,
} from "../src/extension/tree-controller.ts";
import type { TroopLandingState } from "../src/extension/types.ts";
import {
  TroopTreeWidget,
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
      run: makeRun({ config: { ...DEFAULT_RUN_CONFIG, proposalPolicy: "human_gate" } }),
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
    assert.ok(lines.some((l) => /⚠ 1 contract blocker — ask Pi to review in chat/.test(l)));
    assert.ok(lines.some((l) => /└─ ⚠ 2 pending proposals — ask Pi to review in chat/.test(l)));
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
        expected: /2\/2 landed · ask Pi to undo/,
      },
      {
        landing: {
          runId: baseCompleted.run.id,
          status: "fallback_branch",
          strategyUsed: "branch",
          branchName: "troop/review-1",
        },
        expected: /2\/2 on troop\/review-1 · ask Pi for diff or apply/,
      },
      {
        landing: {
          runId: baseCompleted.run.id,
          status: "failed",
          error: "merge conflict",
        },
        expected: /2\/2 auto-apply failed · ask Pi for diff or apply/,
      },
      {
        landing: {
          runId: baseCompleted.run.id,
          status: "skipped",
          branchName: "troop/run-1",
        },
        expected: /2\/2 ready on troop\/run-1 · ask Pi for diff or apply/,
      },
      {
        landing: {
          runId: baseCompleted.run.id,
          status: "undone",
          targetBranch: "android",
        },
        expected: /reverted$/,
      },
      {
        landing: null,
        expected: /2\/2 done · ask Pi for diff/,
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

  it("shows single-line bar for verifying_final, and attention branches for paused/failed", () => {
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
    assert.match(paused[1], /^ ├─ ⚠ task failed — ask Pi to retry or fix/);
    assert.match(paused[2], /^ └─ ✗ t7 — gradle test exited 1$/);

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
    assert.match(failed[1], /^ └─ ✗ t7 · Tests — fatal merge error$/);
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
      run: makeRun({ config: { ...DEFAULT_RUN_CONFIG, proposalPolicy: "human_gate" } }),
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
    assert.match(drainLines[1], /^ ├─ ⚠ paused — ask Pi to resume or \/troop stop/);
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
      /^ ├─ ⚠ integration branch diverged externally — ask Pi to inspect diff$/,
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

  it("renders live verifier actions and tier badges only when tiered models are configured or escalated", () => {
    const nowMs = Date.parse("2026-12-12T10:06:00Z");

    // Without tiered models configured: no [easy]/[med]/[hard] badge
    const untieredSnap = makeSnapshot({
      tasks: [
        makeTask({
          id: "t1",
          title: "Core",
          status: "running",
          complexity: "high",
        }),
        makeTask({ id: "t2", title: "Review", status: "verifying" }),
      ],
      activeWorkers: 1,
      activeVerifyingTaskId: "t2",
      activeWorkerActivities: {
        t1: {
          taskId: "t1",
          attempt: 1,
          startedAt: "2026-12-12T10:05:00Z",
          lastActivityAt: "2026-12-12T10:05:50Z",
          currentAction: "editing src/core.ts",
          tier: "hard",
        },
      },
      activeVerifierActivities: {
        t2: {
          agentNodeId: "verifier:t2",
          taskId: "t2",
          startedAt: "2026-12-12T10:05:40Z",
          lastActivityAt: "2026-12-12T10:05:55Z",
          currentAction: "checking contract invariants",
        },
      },
    });
    const untieredLines = renderTroopWidgetLines(untieredSnap, {
      width: 110,
      nowMs,
    });
    assert.equal(untieredLines[1]!.includes("[hard]"), false);
    assert.match(
      untieredLines[2]!,
      /◆ review t2.*checking contract invariants.*20s$/,
    );

    // With complexityModels configured: shows [hard] badge
    const tieredSnap = makeSnapshot({
      run: makeRun({
        config: {
          ...DEFAULT_RUN_CONFIG,
          complexityModels: {
            low: { model: "anthropic/claude-haiku-4-5" },
            high: { model: "anthropic/claude-opus-4-6" },
          },
        },
      }),
      tasks: [
        makeTask({
          id: "t1",
          title: "Core",
          status: "running",
          complexity: "high",
        }),
      ],
      activeWorkers: 1,
      activeWorkerActivities: {
        t1: {
          taskId: "t1",
          attempt: 1,
          startedAt: "2026-12-12T10:05:00Z",
          lastActivityAt: "2026-12-12T10:05:50Z",
          currentAction: "editing src/core.ts",
          tier: "hard",
        },
      },
    });
    const tieredLines = renderTroopWidgetLines(tieredSnap, {
      width: 110,
      nowMs,
    });
    assert.match(tieredLines[1]!, /t1.*\[hard\].*editing src\/core\.ts/);

    // With PR 2's workerTierModels configured: non-escalated shows [easy]/[hard], escalated shows [↑hard]
    const pr2NonEscalatedSnap = makeSnapshot({
      run: makeRun({
        config: {
          ...DEFAULT_RUN_CONFIG,
          workerTierModels: {
            easy: { model: "anthropic/claude-haiku-4-5" },
            hard: { model: "anthropic/claude-opus-4-6", thinking: "high" },
          },
        },
      }),
      tasks: [
        makeTask({
          id: "t1",
          title: "Core",
          status: "running",
          difficulty: "easy",
        }),
      ],
      activeWorkers: 1,
      activeWorkerActivities: {
        t1: {
          taskId: "t1",
          attempt: 1,
          startedAt: "2026-12-12T10:05:00Z",
          lastActivityAt: "2026-12-12T10:05:50Z",
          currentAction: "editing src/core.ts",
          difficulty: "easy",
          model: "anthropic/claude-haiku-4-5",
        },
      },
    });
    const pr2NonEscalatedLines = renderTroopWidgetLines(pr2NonEscalatedSnap, {
      width: 110,
      nowMs,
    });
    assert.match(pr2NonEscalatedLines[1]!, /t1.*\[easy\].*editing src\/core\.ts/);

    const pr2TieredSnap = makeSnapshot({
      run: makeRun({
        config: {
          ...DEFAULT_RUN_CONFIG,
          workerTierModels: {
            easy: { model: "anthropic/claude-haiku-4-5" },
            hard: { model: "anthropic/claude-opus-4-6", thinking: "high" },
          },
        },
      }),
      tasks: [
        makeTask({
          id: "t1",
          title: "Core",
          status: "running",
          difficulty: "hard",
        }),
      ],
      activeWorkers: 1,
      activeWorkerActivities: {
        t1: {
          taskId: "t1",
          attempt: 2,
          startedAt: "2026-12-12T10:05:00Z",
          lastActivityAt: "2026-12-12T10:05:50Z",
          currentAction: "editing src/core.ts",
          difficulty: "hard",
          escalatedFrom: "easy",
          model: "anthropic/claude-opus-4-6",
          thinking: "high",
        },
      },
    });
    const pr2Lines = renderTroopWidgetLines(pr2TieredSnap, {
      width: 110,
      nowMs,
    });
    assert.match(pr2Lines[1]!, /t1.*\[↑hard\].*#2.*editing src\/core\.ts/);
  });
});

describe("Interactive Focusable TroopTreeWidget, AgentStreamOverlay, and 5-condition ↓ guard", () => {
  it("renders pre-dispatch scouts, auto-collapses scouts on dispatch, groups phases only when present, and navigates with ↑/↓/←/→/Enter/Esc/printable-passthrough", () => {
    const nowMs = Date.parse("2026-12-19T10:05:30Z");
    const selectedAgents: string[] = [];
    const returnedToEditor: Array<string | undefined> = [];

    const widget = new TroopTreeWidget({
      getNowMs: () => nowMs,
      onSelectAgent: (id) => selectedAgents.push(id),
      onReturnToEditor: (fwd) => returnedToEditor.push(fwd),
    });

    // 1. Pre-dispatch scouting mode (snapshot === null, scouts active)
    widget.update({
      snapshot: null,
      scouts: [
        {
          agentNodeId: "scout:auth",
          role: "scout",
          label: "Auth flow",
          scoutId: "auth",
          status: "running",
          startedAt: "2026-12-19T10:05:00Z",
          lastActivityAt: "2026-12-19T10:05:25Z",
          currentAction: "grep verifyToken src/",
        },
      ],
    });
    const preDispatchLines = widget.render(100);
    assert.match(preDispatchLines[0]!, /Troop\(Scouting codebase…\).*1 scouting.*Alt\+T tree/);
    assert.match(preDispatchLines[1]!, /⌕ scout Auth flow.*grep verifyToken src\/.*30s/);

    // Mouse click directly on the scout row opens its stream immediately
    const clickRes = widget.handleMouse({
      type: "click",
      button: "left",
      x: 4,
      y: 1,
      screenX: 4,
      screenY: 1,
      width: 100,
      height: preDispatchLines.length,
      shift: false,
      alt: false,
      ctrl: false,
    });
    assert.equal(clickRes?.handled, true);
    assert.deepEqual(selectedAgents, ["scout:auth"]);

    // 2. Post-dispatch wave with completed scouts + phases + worker/verifier/merge children
    const snap = makeSnapshot({
      tasks: [
        makeTask({
          id: "t1",
          title: "Schema",
          phase: "Phase 1: Core",
          status: "integrated",
        }),
        makeTask({
          id: "t2",
          title: "Queue",
          phase: "Phase 1: Core",
          status: "running",
        }),
        makeTask({
          id: "t3",
          title: "Resolver",
          phase: "Phase 2: Sync",
          status: "verifying",
        }),
      ],
      activeWorkers: 1,
      activeVerifyingTaskId: "t3",
      activeWorkerActivities: {
        t2: {
          taskId: "t2",
          attempt: 1,
          startedAt: "2026-12-19T10:05:00Z",
          lastActivityAt: "2026-12-19T10:05:28Z",
          currentAction: "editing queue.ts",
        },
      },
      activeVerifierActivities: {
        t3: {
          agentNodeId: "verifier:t3",
          taskId: "t3",
          startedAt: "2026-12-19T10:05:15Z",
          lastActivityAt: "2026-12-19T10:05:29Z",
          currentAction: "running security lens",
        },
      },
    });
    widget.update({
      snapshot: snap,
      scouts: [
        {
          agentNodeId: "scout:auth",
          role: "scout",
          label: "Auth flow",
          scoutId: "auth",
          status: "completed",
          startedAt: "2026-12-19T10:04:00Z",
          endedAt: "2026-12-19T10:04:30Z",
          lastActivityAt: "2026-12-19T10:04:30Z",
        },
      ],
    });

    // Unfocused compact mode shows collapsed ✓ scouts (1/1)
    const compactLines = widget.render(110);
    assert.ok(compactLines.some((l) => /✓ scouts \(1\/1\)/.test(l)));

    // Enter focus -> row 0 is collapsed scouts group
    widget.enterFocus(0);
    const expandedLines = widget.render(110);
    assert.match(expandedLines[0]!, /↑\/↓.*Enter.*Esc/);
    assert.match(expandedLines[1]!, /^▸├─ ▸ ✓ scouts \(1\/1\)/);

    // ↑ at row 0 returns focus to editor immediately
    widget.handleInput("\x1b[A");
    assert.equal(widget.focused, false);
    assert.deepEqual(returnedToEditor, [undefined]);

    // Re-enter focus: → unfolds scouts group, ↓ selects scout:auth, Enter opens scout stream
    widget.enterFocus(0);
    widget.handleInput("\x1b[C"); // right arrow unfolds scouts
    widget.handleInput("\x1b[B"); // down arrow moves to scout:auth
    widget.handleInput("\r"); // Enter selects scout:auth
    assert.deepEqual(selectedAgents, ["scout:auth", "scout:auth"]);

    // ← jumps back to parent scouts group, ← again collapses it
    widget.handleInput("\x1b[D");
    assert.equal(widget.getSelectedIndex(), 0);
    widget.handleInput("\x1b[D");
    assert.equal(widget.getSelectedNode()?.kind, "group");

    // Printable character passthrough ('a') returns focus & forwards keystroke to editor
    widget.handleInput("a");
    assert.equal(widget.focused, false);
    assert.equal(returnedToEditor[returnedToEditor.length - 1], "a");

    // Strict width clamp across widths in focused mode too
    widget.enterFocus(0);
    for (const width of [40, 80, 120]) {
      for (const line of widget.render(width)) {
        assert.ok(
          measureVisibleWidth(line) <= width,
          `Focused tree overflowed width=${width}: ${line}`,
        );
      }
    }
  });

  it("supports AgentStreamOverlay live tailing, scrolling, agent cycling, direct worker steer, and Esc / /back / /main exit", async () => {
    const store = new AgentStreamStore();
    store.applyTelemetryEvent({
      kind: "runner_event",
      agentNodeId: "worker:t1",
      role: "worker",
      label: "t1 · Queue",
      taskId: "t1",
      attempt: 1,
      model: "anthropic/claude-sonnet-4",
      tier: "medium",
      event: { type: "started", runId: "r1" },
      timestamp: "2026-12-19T10:00:00Z",
    });
    for (let i = 1; i <= 30; i++) {
      store.appendEntry("worker:t1", {
        kind: "output",
        text: `log line ${i}`,
        ts: "2026-12-19T10:00:01Z",
      });
    }
    store.applyTelemetryEvent({
      kind: "runner_event",
      agentNodeId: "verifier:t1",
      role: "verifier",
      label: "verifier t1",
      taskId: "t1",
      event: { type: "started", runId: "r2" },
      timestamp: "2026-12-19T10:00:05Z",
    });

    let closeCount = 0;
    const steered: Array<{ taskId: string; message: string }> = [];
    let renderRequests = 0;
    const fakeTui = {
      terminal: { rows: 20 },
      requestRender() {
        renderRequests++;
      },
    } as unknown as TUI;

    const overlay = new AgentStreamOverlayComponent({
      store,
      initialAgentNodeId: "worker:t1",
      getAgentIds: () => ["worker:t1", "verifier:t1"],
      tui: fakeTui,
      throttleMs: 0,
      onSteerWorker: async (taskId, message) => {
        steered.push({ taskId, message });
        return { ok: true, detail: "live" };
      },
      onClose: () => {
        closeCount++;
      },
    });

    const initialLines = overlay.render(100);
    assert.match(initialLines[0]!, /t1 · Queue.*worker \[med: anthropic\/claude-sonnet-4\].*1\/2/);
    assert.equal(measureVisibleWidth(initialLines[0]!), 100);
    assert.ok(initialLines[0]!.endsWith("┐"), `expected top border to end with ┐, got: ${initialLines[0]}`);
    assert.equal(overlay.isFollowingEnd(), true);
    assert.ok(initialLines.some((l) => l.includes("log line 30")));

    // Scroll up pauses follow; 'f' snaps back to end
    overlay.handleInput("\x1b[A");
    assert.equal(overlay.isFollowingEnd(), false);
    overlay.handleInput("f");
    assert.equal(overlay.isFollowingEnd(), true);

    // Cycle right -> verifier:t1, cycle left -> back to worker:t1
    overlay.handleInput("\x1b[C");
    assert.equal(overlay.getCurrentAgentNodeId(), "verifier:t1");
    overlay.handleInput("\x1b[D");
    assert.equal(overlay.getCurrentAgentNodeId(), "worker:t1");

    // Live store update triggers render notification
    const rendersBefore = renderRequests;
    store.appendEntry("worker:t1", { kind: "output", text: "live chunk 31" });
    assert.ok(renderRequests > rendersBefore);

    // Direct steering via non-command text in input bar
    for (const ch of "add edge test") {
      overlay.handleInput(ch);
    }
    overlay.handleInput("\r");
    await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(steered, [{ taskId: "t1", message: "add edge test" }]);
    assert.ok(
      store
        .getEntries("worker:t1")
        .some((e) => e.kind === "steer" && e.text.includes("add edge test")),
    );

    // Typing /back exits cleanly
    for (const ch of "/back") {
      overlay.handleInput(ch);
    }
    overlay.handleInput("\r");
    assert.equal(closeCount, 1);

    // Also verify /main and Esc exit cleanly on fresh overlays
    let closedMain = 0;
    const overlayMain = new AgentStreamOverlayComponent({
      store,
      initialAgentNodeId: "worker:t1",
      getAgentIds: () => ["worker:t1"],
      tui: fakeTui,
      onClose: () => closedMain++,
    });
    for (const ch of "/main") overlayMain.handleInput(ch);
    overlayMain.handleInput("\r");
    assert.equal(closedMain, 1);

    let closedEsc = 0;
    const overlayEsc = new AgentStreamOverlayComponent({
      store,
      initialAgentNodeId: "worker:t1",
      getAgentIds: () => ["worker:t1"],
      tui: fakeTui,
      onClose: () => closedEsc++,
    });
    overlayEsc.handleInput("\x1b");
    assert.equal(closedEsc, 1);
  });

  it("enforces all 5 conditions in shouldEnterTreeOnDownArrow and wires persistent widget + overlay in TroopTreeController", async () => {
    const fakeEditor = {
      text: "",
      showingAutocomplete: false,
      receivedInputs: [] as string[],
      getText() {
        return this.text;
      },
      setText(t: string) {
        this.text = t;
      },
      isShowingAutocomplete() {
        return this.showingAutocomplete;
      },
      render() {
        return [];
      },
      invalidate() {},
      handleInput(data: string) {
        this.receivedInputs.push(data);
      },
    };
    const fakeDialog = {
      render() {
        return [];
      },
      invalidate() {},
    };

    const base = {
      data: "\x1b[B", // down arrow
      widgetMounted: true,
      hasSelectableRows: true,
      hasOverlay: false,
      treeFocused: false,
      editorText: "",
      focusedComponent: fakeEditor as unknown as Component,
    };

    // Passes when all 5 conditions hold
    assert.equal(shouldEnterTreeOnDownArrow(base), true);
    // Rejects non-down key
    assert.equal(shouldEnterTreeOnDownArrow({ ...base, data: "\x1b[A" }), false);
    // Condition 1: widget not mounted or no selectable rows
    assert.equal(
      shouldEnterTreeOnDownArrow({ ...base, widgetMounted: false }),
      false,
    );
    assert.equal(
      shouldEnterTreeOnDownArrow({ ...base, hasSelectableRows: false }),
      false,
    );
    // Condition 2: overlay open
    assert.equal(
      shouldEnterTreeOnDownArrow({ ...base, hasOverlay: true }),
      false,
    );
    // Condition 3: tree already focused
    assert.equal(
      shouldEnterTreeOnDownArrow({ ...base, treeFocused: true }),
      false,
    );
    // Condition 4: editor has text (preserves multiline nav & history down)
    assert.equal(
      shouldEnterTreeOnDownArrow({ ...base, editorText: "draft" }),
      false,
    );
    // Condition 5: non-editor dialog focused OR autocomplete open
    assert.equal(
      shouldEnterTreeOnDownArrow({
        ...base,
        focusedComponent: fakeDialog as unknown as Component,
      }),
      false,
    );
    fakeEditor.showingAutocomplete = true;
    assert.equal(shouldEnterTreeOnDownArrow(base), false);
    fakeEditor.showingAutocomplete = false;

    // End-to-end TroopTreeController lifecycle test
    let focusedComp: Component | null = fakeEditor as unknown as Component;
    let setWidgetCalls = 0;
    let mountedWidget: Component | null = null;
    let terminalListener: ((data: string) => { consume?: boolean } | undefined) | null =
      null;
    let unsubscribedTerminal = false;
    let customOverlayCalled = false;

    const fakeTui = {
      terminal: { rows: 24 },
      getFocusedComponent: () => focusedComp,
      setFocus(c: Component | null) {
        if (focusedComp && "focused" in focusedComp) {
          (focusedComp as Component & { focused: boolean }).focused = false;
        }
        focusedComp = c;
        if (c && "focused" in c) {
          (c as Component & { focused: boolean }).focused = true;
        }
      },
      hasOverlay: () => false,
      requestRender() {},
    } as unknown as TUI;

    const fakeCtx = {
      hasUI: true,
      mode: "tui",
      ui: {
        setWidget(_key: string, content: unknown) {
          setWidgetCalls++;
          if (typeof content === "function") {
            mountedWidget = content(fakeTui, undefined);
          } else {
            mountedWidget = null;
          }
        },
        setStatus() {},
        getEditorText: () => fakeEditor.text,
        onTerminalInput(
          handler: (data: string) => { consume?: boolean } | undefined,
        ) {
          terminalListener = handler;
          return () => {
            unsubscribedTerminal = true;
            terminalListener = null;
          };
        },
        async custom(
          factory: (
            tui: TUI,
            theme: unknown,
            kb: unknown,
            done: (res: unknown) => void,
          ) => Component,
          opts?: { overlay?: boolean },
        ) {
          customOverlayCalled = Boolean(opts?.overlay);
          let resolved = false;
          const comp = factory(fakeTui, undefined, undefined, () => {
            resolved = true;
          });
          // Simulate user typing /back inside the stream overlay
          for (const ch of "/back") comp.handleInput?.(ch);
          comp.handleInput?.("\r");
          assert.equal(resolved, true);
          return undefined;
        },
      },
    } as unknown as ExtensionContext;

    const ctrl = new TroopTreeController({ widgetKey: "pi-troop" });
    const snap = makeSnapshot();

    // Multiple refresh calls mount the widget ONCE (persistent component)
    ctrl.refresh(fakeCtx, snap, null);
    ctrl.refresh(fakeCtx, snap, null);
    assert.equal(setWidgetCalls, 1);
    const widgetRef = mountedWidget as Component | null;
    const listenerRef = terminalListener as
      | ((data: string) => { consume?: boolean } | undefined)
      | null;
    assert.ok(widgetRef);
    assert.ok(listenerRef);

    // Pressing ↓ on empty editor focuses the tree widget and consumes the event
    const downRes = listenerRef("\x1b[B");
    assert.equal(downRes?.consume, true);
    assert.equal(focusedComp, widgetRef);

    // Pressing Enter opens the full-pane overlay and restores editor focus on /back
    widgetRef.handleInput?.("\r");
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(customOverlayCalled, true);
    assert.equal(focusedComp, fakeEditor as unknown as Component);

    // With draft text in editor, ↓ is NOT consumed, but Alt+T shortcut focuses tree
    fakeEditor.text = "steer message";
    assert.equal(listenerRef("\x1b[B"), undefined);
    assert.equal(focusedComp, fakeEditor as unknown as Component);
    ctrl.focusTreeFromShortcut(fakeCtx);
    assert.equal(focusedComp, widgetRef);

    // Typing a printable key 'x' restores editor focus and forwards 'x'
    widgetRef.handleInput?.("x");
    assert.equal(focusedComp, fakeEditor as unknown as Component);
    assert.deepEqual(fakeEditor.receivedInputs, ["x"]);

    // dispose() cleanly unsubscribes onTerminalInput and unmounts widget
    ctrl.dispose(fakeCtx);
    assert.equal(unsubscribedTerminal, true);
    assert.equal(mountedWidget, null);
  });

  it("handles mouse press+click without double-toggling, captures savedEditor on mouse focus, preserves leading 'f' while following, resolves overlay on dispose, and rebinds ctx on terminal input", async () => {
    // 1. Mouse press+click does not double-fire & captures savedEditor before focus
    const fakeEditor = {
      text: "",
      receivedInputs: [] as string[],
      getText() {
        return this.text;
      },
      setText(t: string) {
        this.text = t;
      },
      render() {
        return [];
      },
      invalidate() {},
      handleInput(d: string) {
        this.receivedInputs.push(d);
      },
    };
    let focusedComp: Component | null = fakeEditor as unknown as Component;
    let mountedWidget: Component | null = null;
    let ctx1Unsubscribed = false;
    let ctx2Listener: ((data: string) => { consume?: boolean } | undefined) | null =
      null;
    let overlayPromiseResolved = false;

    const fakeTui = {
      terminal: { rows: 24 },
      getFocusedComponent: () => focusedComp,
      setFocus(c: Component | null) {
        if (focusedComp && "focused" in focusedComp) {
          (focusedComp as Component & { focused: boolean }).focused = false;
        }
        focusedComp = c;
        if (c && "focused" in c) {
          (c as Component & { focused: boolean }).focused = true;
        }
      },
      hasOverlay: () => false,
      requestRender() {},
    } as unknown as TUI;

    const makeFakeCtx = (
      getText: () => string,
      onReg: (
        handler: (data: string) => { consume?: boolean } | undefined,
      ) => () => void,
    ) =>
      ({
        hasUI: true,
        mode: "tui",
        ui: {
          setWidget(_key: string, content: unknown) {
            if (typeof content === "function") {
              mountedWidget = content(fakeTui, undefined);
            } else {
              mountedWidget = null;
            }
          },
          setStatus() {},
          getEditorText: getText,
          onTerminalInput: onReg,
          custom(
            factory: (
              tui: TUI,
              theme: unknown,
              kb: unknown,
              done: (res: unknown) => void,
            ) => Component,
          ) {
            return new Promise<void>((resolve) => {
              factory(fakeTui, undefined, undefined, () => {
                overlayPromiseResolved = true;
                resolve();
              });
            });
          },
        },
      }) as unknown as ExtensionContext;

    const ctx1 = makeFakeCtx(
      () => "stale-non-empty",
      () => () => {
        ctx1Unsubscribed = true;
      },
    );
    const ctx2 = makeFakeCtx(
      () => fakeEditor.text,
      (handler) => {
        ctx2Listener = handler;
        return () => {
          ctx2Listener = null;
        };
      },
    );

    const ctrl = new TroopTreeController({ widgetKey: "pi-troop" });
    const snap = makeSnapshot();
    ctrl.refresh(ctx1, snap, null);
    // Switching ctx rebinds onTerminalInput cleanly (unsubscribing ctx1)
    ctrl.refresh(ctx2, snap, null);
    assert.equal(ctx1Unsubscribed, true);
    assert.ok(ctx2Listener);

    const widgetRef = mountedWidget as TroopTreeWidget | null;
    assert.ok(widgetRef);
    const lines = widgetRef.render(100);
    assert.ok(lines.length >= 2);

    // Simulate pi-tui's press + click sequence on root row (y=0) BEFORE any keyboard ↓
    const pressRes = widgetRef.handleMouse({
      type: "press",
      button: "left",
      x: 2,
      y: 0,
      screenX: 2,
      screenY: 0,
      width: 100,
      height: lines.length,
      shift: false,
      alt: false,
      ctrl: false,
    });
    assert.equal(pressRes?.handled, true);
    assert.equal(widgetRef.focused, false, "press must not toggle state early");

    const clickRes = widgetRef.handleMouse({
      type: "click",
      button: "left",
      x: 2,
      y: 0,
      screenX: 2,
      screenY: 0,
      width: 100,
      height: lines.length,
      shift: false,
      alt: false,
      ctrl: false,
    });
    assert.equal(clickRes?.handled, true);
    assert.equal(clickRes?.focus, true);
    fakeTui.setFocus(widgetRef);
    assert.equal(widgetRef.focused, true);

    // Pressing Esc now restores focus cleanly to fakeEditor (no focus trap!)
    widgetRef.handleInput("\x1b");
    assert.equal(focusedComp, fakeEditor as unknown as Component);

    // 2. Leading 'f' while already following end goes into commandInput (e.g. "fix ...")
    const store = new AgentStreamStore();
    store.upsertAgent("worker:t1", {
      role: "worker",
      label: "t1",
      taskId: "t1",
      status: "running",
    });
    const steerCalls: string[] = [];
    const overlay = new AgentStreamOverlayComponent({
      store,
      initialAgentNodeId: "worker:t1",
      getAgentIds: () => ["worker:t1"],
      tui: fakeTui,
      onSteerWorker: async (_taskId, message) => {
        steerCalls.push(message);
        // Simulate controller emitting worker_steered telemetry simultaneously
        store.recordSteer("worker:t1", message, "live");
        return { ok: true, detail: "live" };
      },
      onClose: () => {},
    });
    overlay.render(100);
    assert.equal(overlay.isFollowingEnd(), true);
    for (const ch of "fix bug") overlay.handleInput(ch);
    assert.equal(overlay.getInputValue(), "fix bug");
    overlay.handleInput("\r");
    await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(steerCalls, ["fix bug"]);
    assert.equal(
      store.getEntries("worker:t1").filter((e) => e.kind === "steer").length,
      1,
      "steer must not be double-recorded when controller telemetry also fires",
    );

    // 3. Disposing controller while overlay is open resolves ctx.ui.custom Promise via done()
    const openPromise = ctrl.openStreamForAgent(ctx2, "worker:t1");
    await new Promise((r) => setTimeout(r, 5));
    ctrl.dispose(ctx2);
    await openPromise;
    assert.equal(overlayPromiseResolved, true);
  });

  it("distinguishes autonomous triage pauses from human checkpoints and emits zero stale /troop status|diff|undo or troop_update strings", () => {
    const autoTriageSnap = makeSnapshot({
      run: makeRun({ status: "paused", pauseReason: "final_verify_failed" }),
      tasks: [makeTask({ id: "t1", status: "integrated" })],
      activeWorkers: 0,
      lastDiagnostic: "npm test failed (exit 1)",
      triageContext: {
        pauseReason: "final_verify_failed",
        remediationsUsed: 0,
        maxAutoRemediations: 5,
        remediationsRemaining: 5,
        amendmentsUsed: 0,
        maxAutoAmendments: 3,
        amendmentsRemaining: 3,
        stagnated: false,
        humanDecisionRequired: false,
        failedTasks: [],
        pendingContractBlockers: [],
      },
    });

    const autoThemed = renderTroopWidgetLines(autoTriageSnap, {
      width: 120,
      theme: mockTheme,
    });
    assert.ok(autoThemed[0]!.includes("<accent>●"));
    assert.ok(autoThemed[0]!.includes("<accent>auto-triaging: final verify failed"));
    assert.ok(autoThemed[1]!.includes("<accent>◆"));
    assert.ok(autoThemed[1]!.includes("auto-triaging final verify failed…"));
    assert.ok(autoThemed[2]!.includes("npm test failed (exit 1)"));

    const humanCheckpointSnap = makeSnapshot({
      run: makeRun({ status: "paused", pauseReason: "final_verify_failed" }),
      tasks: [makeTask({ id: "t1", status: "integrated" })],
      activeWorkers: 0,
      lastDiagnostic: "npm test failed (exit 1)",
      triageContext: {
        ...autoTriageSnap.triageContext!,
        humanDecisionRequired: true,
        stagnated: true,
      },
    });

    const humanThemed = renderTroopWidgetLines(humanCheckpointSnap, {
      width: 120,
      theme: mockTheme,
    });
    assert.ok(humanThemed[0]!.includes("<warning>●"));
    assert.ok(humanThemed[0]!.includes("<warning>paused: final verify failed"));
    assert.ok(humanThemed[1]!.includes("<warning>⚠"));
    assert.ok(humanThemed[1]!.includes("ask Pi to retry or fix"));

    // Verify ZERO stale removed command references across all pause reasons, failed states, and landing states
    const stalePattern = /\/troop (?:status|diff|undo)\b|troop_update/;
    const pauseReasons = [
      "budget_exceeded",
      "spawn_ceiling",
      "setup_required",
      "proposal_review",
      "contract_amendment",
      "task_failed",
      "verifier_error",
      "verifier_escalation",
      "final_verify_failed",
      "integrity_error",
      "recovered",
      "user",
    ] as const;

    for (const reason of pauseReasons) {
      const lines = renderTroopWidgetLines(
        makeSnapshot({
          run: makeRun({ status: "paused", pauseReason: reason }),
          tasks: [makeTask({ id: "t1", status: "failed" })],
          activeWorkers: 0,
          pendingProposalsCount: 1,
          pendingContractBlockersCount: 1,
          lastDiagnostic: "sample diag",
        }),
        { width: 120 },
      );
      assert.doesNotMatch(lines.join("\n"), stalePattern, `stale string in pauseReason=${reason}`);
    }

    for (const failedSnap of [
      makeSnapshot({
        run: makeRun({ status: "failed" }),
        tasks: [makeTask({ id: "t1", title: "Alpha", status: "failed" })],
        activeWorkers: 0,
        lastDiagnostic: "boom",
      }),
      makeSnapshot({
        run: makeRun({ status: "failed" }),
        tasks: [makeTask({ id: "t1", title: "Alpha", status: "failed" })],
        activeWorkers: 0,
      }),
      makeSnapshot({
        run: makeRun({ status: "failed" }),
        tasks: [],
        activeWorkers: 0,
      }),
    ]) {
      const lines = renderTroopWidgetLines(failedSnap, { width: 120 });
      assert.doesNotMatch(lines.join("\n"), stalePattern);
    }

    for (const landing of [
      null,
      { runId: "r", status: "applied" as const, strategyUsed: "ff" as const },
      { runId: "r", status: "fallback_branch" as const, branchName: "troop/x" },
      { runId: "r", status: "failed" as const, error: "conflict" },
      { runId: "r", status: "skipped" as const, branchName: "troop/x" },
      { runId: "r", status: "undone" as const },
    ]) {
      const lines = renderTroopWidgetLines(
        makeSnapshot({
          run: makeRun({ status: "completed" }),
          tasks: [makeTask({ id: "t1", status: "integrated" })],
          activeWorkers: 0,
        }),
        { width: 120, landing },
      );
      assert.doesNotMatch(lines.join("\n"), stalePattern);
    }
  });

  it("keeps ↓ visible alongside Alt+T when agents are live, renders compact hints on <60 cols, and supports attachTerminalInput + Alt+Down / Option+T entry", () => {
    const widget = new TroopTreeWidget({
      getNowMs: () => Date.parse("2026-12-19T10:05:30Z"),
    });

    // Active worker -> keeps ↓ visible alongside Alt+T (↓/Alt+T tree on wide terminals)
    widget.update({
      snapshot: makeSnapshot({
        tasks: [makeTask({ id: "t1", status: "running" })],
        activeWorkers: 1,
      }),
    });
    const activeRoot = widget.render(100)[0]!;
    assert.match(activeRoot, /↓\/Alt\+T tree$/);

    // Narrower <60 col terminal with active worker still renders a compact hint where space permits
    const narrowActive52 = widget.render(52)[0]!;
    assert.ok(measureVisibleWidth(narrowActive52) <= 52);
    assert.match(narrowActive52, /↓(\/Alt\+T)?$/);

    // Idle / completed run -> shows ↓ / Alt+T tree on wide terminals and compact ↓ hint on <60 cols
    widget.update({
      snapshot: makeSnapshot({
        run: makeRun({ status: "completed" }),
        tasks: [makeTask({ id: "t1", status: "integrated" })],
        activeWorkers: 0,
      }),
    });
    const idleRoot = widget.render(110)[0]!;
    assert.match(idleRoot, /↓ \/ Alt\+T tree$/);
    const narrowIdle48 = widget.render(48)[0]!;
    assert.ok(measureVisibleWidth(narrowIdle48) <= 48);
    assert.match(narrowIdle48, /↓(\/Alt\+T| tree)?$/);

    // shouldEnterTreeOnTerminalInput accepts ↓, Alt+Down (\x1b[1;3B), and macOS Option+T (†)
    const fakeEditorObj = {
      text: "",
      getText() {
        return fakeEditorObj.text;
      },
      setText(t: string) {
        fakeEditorObj.text = t;
      },
      render: () => [] as string[],
      invalidate: () => {},
    };
    const fakeEditor = fakeEditorObj as unknown as Component;
    const base = {
      data: "\x1b[B",
      widgetMounted: true,
      hasSelectableRows: true,
      hasOverlay: false,
      treeFocused: false,
      editorText: "",
      focusedComponent: fakeEditor,
    };
    assert.equal(shouldEnterTreeOnTerminalInput(base), true);
    assert.equal(
      shouldEnterTreeOnTerminalInput({ ...base, data: "\x1b[1;3B" }),
      true,
    );
    assert.equal(shouldEnterTreeOnTerminalInput({ ...base, data: "†" }), true);
    // Rejects Alt+Down and † when editor has text or overlay is open
    assert.equal(
      shouldEnterTreeOnTerminalInput({
        ...base,
        data: "\x1b[1;3B",
        editorText: "typing",
      }),
      false,
    );
    assert.equal(
      shouldEnterTreeOnTerminalInput({
        ...base,
        data: "†",
        hasOverlay: true,
      }),
      false,
    );

    // attachTerminalInput hooks eagerly before widget mount, and handles Alt+Down / † once mounted
    let listener: ((data: string) => { consume?: boolean } | undefined) | null =
      null;
    let hookRegistrations = 0;
    let focusedComp: Component | null = fakeEditor;
    let mountedWidget: Component | null = null;
    const fakeTui = {
      terminal: { rows: 24 },
      getFocusedComponent: () => focusedComp,
      setFocus(c: Component | null) {
        focusedComp = c;
      },
      hasOverlay: () => false,
      requestRender() {},
    } as unknown as TUI;
    const fakeCtx = {
      hasUI: true,
      mode: "tui",
      ui: {
        setWidget(_key: string, content: unknown) {
          mountedWidget =
            typeof content === "function" ? content(fakeTui, undefined) : null;
        },
        setStatus() {},
        getEditorText: () => "",
        onTerminalInput(
          handler: (data: string) => { consume?: boolean } | undefined,
        ) {
          hookRegistrations++;
          listener = handler;
          return () => {
            listener = null;
          };
        },
      },
    } as unknown as ExtensionContext;

    const ctrl = new TroopTreeController({ widgetKey: "pi-troop" });
    ctrl.attachTerminalInput(fakeCtx);
    assert.equal(hookRegistrations, 1);
    const activeListener = listener as
      | ((data: string) => { consume?: boolean } | undefined)
      | null;
    assert.ok(activeListener);
    // Before mount, listener is a safe no-op
    assert.equal(activeListener("\x1b[1;3B"), undefined);

    // Mounting widget reuses the eagerly registered hook without re-registering
    ctrl.refresh(fakeCtx, makeSnapshot(), null);
    assert.equal(hookRegistrations, 1);
    assert.ok(mountedWidget);

    // Alt+Down enters tree
    assert.equal(activeListener("\x1b[1;3B")?.consume, true);
    assert.equal(focusedComp, mountedWidget);

    // Return to editor, then macOS Option+T (†) enters tree
    (mountedWidget as TroopTreeWidget).handleInput("\x1b");
    assert.equal(focusedComp, fakeEditor);
    assert.equal(activeListener("†")?.consume, true);
    assert.equal(focusedComp, mountedWidget);

    ctrl.dispose(fakeCtx);
  });

  it("preserves explicit newlines, capped indentation, and ANSI sanitization in AgentStreamOverlayComponent", () => {
    const store = new AgentStreamStore();
    store.upsertAgent("worker:t1", {
      role: "worker",
      label: "t1 · Verify",
      taskId: "t1",
      status: "running",
    });
    store.appendEntry("worker:t1", {
      kind: "verify",
      ts: "2026-12-19T10:15:30Z",
      text: [
        "\x1b[31mFAIL test/sync.test.ts\x1b[0m",
        "  AssertionError: expected 1 to equal 2",
        "    at runCheck (src/sync.ts:42:7)",
        "                deeply indented line beyond 8 spaces",
      ].join("\n"),
    });

    const overlay = new AgentStreamOverlayComponent({
      store,
      initialAgentNodeId: "worker:t1",
      getAgentIds: () => ["worker:t1"],
      tui: { terminal: { rows: 24 }, requestRender() {} } as unknown as TUI,
      onClose: () => {},
    });

    const lines = overlay.render(90);
    const bodyLines = lines.slice(1, -4).map((l) => stripAnsi(l));
    const failIdx = bodyLines.findIndex((l) => l.includes("FAIL test/sync.test.ts"));
    assert.ok(failIdx >= 0, "expected FAIL header line");

    // First visual line carries timestamp + glyph
    assert.match(bodyLines[failIdx]!, /^│ 10:15:30 {2}✓ FAIL test\/sync\.test\.ts\s+│$/);
    // Subsequent logical lines stay on separate lines with "│ " + 12-space prefix alignment + preserved leading indentation
    assert.match(
      bodyLines[failIdx + 1]!,
      /^│ {13}  AssertionError: expected 1 to equal 2\s+│$/,
    );
    assert.match(
      bodyLines[failIdx + 2]!,
      /^│ {13}    at runCheck \(src\/sync\.ts:42:7\)\s+│$/,
    );
    // 16 leading spaces capped to 8 leading spaces (1 border pad + 12 alignment + 8 indent = 21 spaces)
    assert.match(
      bodyLines[failIdx + 3]!,
      /^│ {21}deeply indented line beyond 8 spaces\s+│$/,
    );

    // Ensure ANSI escapes were stripped from entry content
    for (const line of bodyLines) {
      assert.equal(line.includes("\x1b"), false);
    }
  });
});
