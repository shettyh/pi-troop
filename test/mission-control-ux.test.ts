import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import type {
  ExtensionAPI,
  ExtensionContext,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type { Component, TUI } from "@earendil-works/pi-tui";
import {
  extractTaskFailureReason,
  formatStatusReport,
  formatTaskInspection,
  resolveTaskRoutingInfo,
  type TroopStatusSnapshotLike,
} from "../src/cli/format.ts";
import { DEFAULT_RUN_CONFIG } from "../src/config.ts";
import { TroopController } from "../src/controller.ts";
import {
  AgentStreamOverlayComponent,
  resolveWorkerSteerCapability,
} from "../src/extension/agent-stream-overlay.ts";
import {
  AgentStreamStore,
  FINAL_VERIFIER_AGENT_NODE_ID,
  advisorAgentNodeId,
  scoutAgentNodeId,
  verifierAgentNodeId,
  workerAgentNodeId,
} from "../src/extension/agent-stream-store.ts";
import { registerTroopOrchestratorHooksAndTools } from "../src/extension/orchestrator-tools.ts";
import { TroopTreeController } from "../src/extension/tree-controller.ts";
import {
  TroopTreeWidget,
  measureVisibleWidth,
  renderTroopWidgetLines,
} from "../src/extension/widget.ts";
import { buildCleanGitEnv } from "../src/io.ts";
import { FakeRunnerAdapter } from "../src/runner/fake.ts";
import type {
  BlackboardEntry,
  SwarmRun,
  TaskInspection,
  TaskNode,
  TaskStatus,
} from "../src/types.ts";
import { WorktreeManager } from "../src/worktree.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup races.
    }
  }
});

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...buildCleanGitEnv(),
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
      GIT_TERMINAL_PROMPT: "0",
    },
  }).trim();
}

function initGitRepo(rootDir: string): string {
  git(rootDir, ["init", "-b", "main"]);
  fs.mkdirSync(path.join(rootDir, "src"), { recursive: true });
  fs.writeFileSync(path.join(rootDir, "src", "base.ts"), "export const base = 1;\n", "utf8");
  git(rootDir, ["add", "."]);
  git(rootDir, ["commit", "-m", "initial"]);
  return git(rootDir, ["rev-parse", "HEAD"]);
}

function stripAnsi(s: string): string {
  return s.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "");
}

function makeRun(overrides?: Partial<SwarmRun>): SwarmRun {
  return {
    schemaVersion: 1,
    id: "20261225-120000-mc001",
    goal: "Upgrade auth & API layer",
    baseCommit: "1111111111111111111111111111111111111111",
    integrationBranch: "troop/run-mc001/integration",
    expectedIntegrationSha: "2222222222222222222222222222222222222222",
    contractVersion: 1,
    contractSha256: "deadbeef",
    status: "running",
    createdAt: "2026-12-25T12:00:00Z",
    updatedAt: "2026-12-25T12:04:00Z",
    config: { ...DEFAULT_RUN_CONFIG },
    budget: {
      spawnsUsed: 3,
      inputTokens: 9000,
      outputTokens: 2100,
      estimatedCostUsd: 0.34,
    },
    ...overrides,
  };
}

function makeTask(overrides?: Partial<TaskNode>): TaskNode {
  return {
    id: "t1",
    title: "Auth middleware",
    description: "Implement JWT middleware",
    dependsOn: [],
    ownedPaths: ["src/auth/middleware.ts"],
    acceptanceCriteria: ["Rejects invalid JWTs"],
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
      makeTask({
        id: "auth-types",
        title: "Auth types",
        status: "integrated",
        difficulty: "easy",
        ownedPaths: ["src/auth/types.ts"],
      }),
      makeTask({
        id: "db-schema",
        title: "DB schema",
        status: "running",
        difficulty: "medium",
        ownedPaths: ["src/db/schema.ts"],
      }),
    ],
    blackboardCount: 0,
    contractsMarkdown: "# Contracts",
    activeWorkers: 1,
    mergeQueueDepth: 0,
    ...overrides,
  };
}

function makeFakeOverlayHarness() {
  let mountedWidget: Component | null = null;
  let lastOverlayComp: AgentStreamOverlayComponent | null = null;
  let overlayDone: (() => void) | null = null;
  const fakeTui = {
    terminal: { rows: 42 },
    requestRender() {},
    setFocus() {},
    getFocusedComponent: () => null,
    hasOverlay: () => false,
  } as unknown as TUI;

  const fakeCtx = {
    hasUI: true,
    mode: "tui",
    ui: {
      setWidget(
        _key: string,
        factory: ((tui: TUI, theme: unknown) => Component) | undefined,
      ) {
        mountedWidget = factory ? factory(fakeTui, undefined) : null;
      },
      setStatus() {},
      onTerminalInput: () => () => {},
      getEditorText: () => "",
      custom: async (
        factory: (
          tui: TUI,
          theme: unknown,
          kb: unknown,
          done: (v: void) => void,
        ) => Component,
      ) => {
        await new Promise<void>((resolve) => {
          overlayDone = resolve;
          lastOverlayComp = factory(
            fakeTui,
            undefined,
            {},
            () => resolve(),
          ) as AgentStreamOverlayComponent;
        });
      },
    },
  } as unknown as ExtensionContext;

  return {
    fakeTui,
    fakeCtx,
    getMountedWidget: () => mountedWidget,
    getOverlay: () => lastOverlayComp,
    closeOverlay: () => {
      lastOverlayComp?.requestClose();
      overlayDone?.();
    },
  };
}

describe("Mission-Control UX 1: SQLite / Snapshot Hydration for Stream Viewer", () => {
  it("hydrates pending, blocked, failed, completed, and post-/reload tasks instead of showing blank stream output", async () => {
    const blackboard: BlackboardEntry[] = [
      {
        id: "bb-dep",
        taskId: "auth-types",
        attempt: 1,
        status: "committed",
        kind: "interface_note",
        summary: "Exported AuthContext with tenantId",
        paths: ["src/auth/types.ts"],
        createdAt: "2026-12-25T12:01:00Z",
      },
      {
        id: "bb-fail",
        taskId: "api-routes",
        attempt: 2,
        status: "provisional",
        kind: "contract_blocker",
        summary: "Missing RefreshTokenError in contract v1",
        paths: ["src/api/routes.ts"],
        createdAt: "2026-12-25T12:03:00Z",
      },
    ];

    const tasks: TaskNode[] = [
      makeTask({
        id: "auth-types",
        title: "Auth types",
        phase: "Phase 1: Core",
        status: "integrated",
        difficulty: "easy",
        ownedPaths: ["src/auth/types.ts"],
        acceptanceCriteria: ["Exports AuthContext", "Strict TS clean"],
        attempts: [
          {
            attempt: 1,
            contractVersion: 1,
            baseIntegrationSha: "11111111",
            attemptBaseSha: "11111111",
            outcome: "integrated",
            summary: "Added AuthContext and TokenPayload types",
            difficulty: "easy",
            modelUsed: "anthropic/claude-haiku-4-5",
            verdict: {
              pass: true,
              blockers: [],
              nonBlockingNotes: ["Clean type boundaries"],
            },
            startedAt: "2026-12-25T12:00:00Z",
            endedAt: "2026-12-25T12:00:45Z",
          },
        ],
      }),
      makeTask({
        id: "db-schema",
        title: "DB schema",
        phase: "Phase 1: Core",
        status: "running",
        difficulty: "medium",
        ownedPaths: ["src/db/schema.ts"],
        acceptanceCriteria: ["Creates users table"],
      }),
      makeTask({
        id: "pending-worker",
        title: "Session cache",
        phase: "Phase 2: API",
        status: "pending",
        difficulty: "medium",
        dependsOn: ["auth-types", "db-schema"],
        ownedPaths: ["src/cache/session.ts", "test/cache.test.ts"],
        acceptanceCriteria: ["Caches sessions with TTL", "Handles eviction"],
        steeringNotes: ["Use LRU cap of 500 entries"],
      }),
      makeTask({
        id: "api-routes",
        title: "API routes",
        phase: "Phase 2: API",
        status: "failed",
        difficulty: "easy",
        dependsOn: ["auth-types"],
        ownedPaths: ["src/api/routes.ts"],
        acceptanceCriteria: ["Validates bearer token", "Returns 401 on expiry"],
        steeringNotes: ["Check aud claim strictly"],
        attempts: [
          {
            attempt: 1,
            contractVersion: 1,
            baseIntegrationSha: "11111111",
            attemptBaseSha: "11111111",
            outcome: "verify_cmd_failed",
            summary: "Type error in routes.ts",
            difficulty: "easy",
            modelUsed: "anthropic/claude-haiku-4-5",
            startedAt: "2026-12-25T12:01:00Z",
            endedAt: "2026-12-25T12:01:40Z",
          },
          {
            attempt: 2,
            contractVersion: 1,
            baseIntegrationSha: "11111111",
            attemptBaseSha: "11111111",
            outcome: "verifier_rejected",
            summary: "Audience check missing on /v1/profile",
            difficulty: "hard",
            modelUsed: "anthropic/claude-opus-4-6",
            thinkingUsed: "high",
            verdict: {
              pass: false,
              blockers: [
                {
                  category: "security_or_regression",
                  path: "src/api/routes.ts",
                  line: 88,
                  description: "aud claim unchecked",
                  requiredFix: "Verify aud === config.audience",
                },
              ],
              escalation: {
                kind: "contract_gap",
                summary: "Contract omits audience header name",
              },
              nonBlockingNotes: ["Consider helper for auth headers"],
            },
            startedAt: "2026-12-25T12:02:00Z",
            endedAt: "2026-12-25T12:03:10Z",
          },
        ],
      }),
      makeTask({
        id: "e2e-suite",
        title: "E2E auth tests",
        phase: "Phase 3: Verify",
        status: "blocked",
        difficulty: "easy",
        dependsOn: ["api-routes"],
        ownedPaths: ["test/e2e-auth.test.ts"],
        acceptanceCriteria: ["Full login + refresh flow passes"],
        steeringNotes: ["Cover expired refresh token path"],
      }),
    ];

    const snap = makeSnapshot({
      run: makeRun({ status: "paused", pauseReason: "task_failed" }),
      tasks,
      blackboardCount: blackboard.length,
      recentBlackboard: blackboard,
      activeWorkerActivities: {
        "db-schema": {
          taskId: "db-schema",
          attempt: 1,
          startedAt: "2026-12-25T12:01:00Z",
          lastActivityAt: "2026-12-25T12:03:50Z",
          currentAction: "editing src/db/schema.ts",
          toolName: "edit",
          recentOutput: "Added users index migration",
          difficulty: "medium",
          model: "anthropic/claude-sonnet-4",
          thinking: "medium",
        },
      },
      lastDiagnostic: "api-routes failed verifier review",
    });

    // Simulate post-/reload: brand new TroopTreeController with empty in-memory AgentStreamStore!
    const harness = makeFakeOverlayHarness();
    const ctrl = new TroopTreeController({
      widgetKey: "pi-troop",
      getSnapshot: () => snap,
      getTaskInspection: (taskId): TaskInspection | null => {
        const task = tasks.find((t) => t.id === taskId);
        if (!task) return null;
        return {
          runId: snap.run.id,
          task,
          blackboard: blackboard.filter((b) => b.taskId === taskId),
          proposals: [],
          activeActivity: snap.activeWorkerActivities?.[taskId],
        };
      },
    });
    ctrl.refresh(harness.fakeCtx, snap, null);

    // 1) Pending task -> hydrated paths, deps with parent statuses, acceptance criteria, steering notes, upstream blackboard
    const openPending = ctrl.openStreamForAgent(harness.fakeCtx, "worker:pending-worker");
    await new Promise((r) => setTimeout(r, 5));
    const pendingOverlay = harness.getOverlay()!;
    const pendingText = stripAnsi(pendingOverlay.render(110).join("\n"));
    assert.doesNotMatch(pendingText, /Waiting for agent activity/);
    assert.match(pendingText, /Task Snapshot \[pending\]/);
    assert.match(pendingText, /difficulty=medium/);
    assert.match(pendingText, /Depends on: auth-types \(integrated\), db-schema \(running\)/);
    assert.match(pendingText, /Owned paths: src\/cache\/session\.ts, test\/cache\.test\.ts/);
    assert.match(pendingText, /Caches sessions with TTL/);
    assert.match(pendingText, /Use LRU cap of 500 entries/);
    assert.match(pendingText, /Exported AuthContext with tenantId/);

    // 2) Cycling right inside the overlay dynamically hydrates failed, blocked, and completed tasks!
    // Check agent list includes pending-worker, api-routes, e2e-suite, auth-types, db-schema
    // Cycle to api-routes directly by finding its steps or opening each:
    harness.closeOverlay();
    await openPending;

    // Failed task -> hydrated escalation, model/thinking, verdict blockers, escalation, steering notes, blackboard
    const openFailed = ctrl.openStreamForAgent(harness.fakeCtx, "worker:api-routes");
    await new Promise((r) => setTimeout(r, 5));
    const failedOverlay = harness.getOverlay()!;
    const failedText = stripAnsi(failedOverlay.render(110).join("\n"));
    assert.doesNotMatch(failedText, /Agent failed\./);
    assert.match(failedText, /difficulty=hard \(escalated from easy\)/);
    assert.match(failedText, /model=anthropic\/claude-opus-4-6:high/);
    assert.match(failedText, /Contract omits audience header name/);
    assert.match(failedText, /src\/api\/routes\.ts:88/);
    assert.match(failedText, /aud claim unchecked/);
    assert.match(failedText, /Check aud claim strictly/);
    assert.match(failedText, /Missing RefreshTokenError in contract v1/);

    // Cycle right -> verifier:api-routes hydrates on demand, then right again -> worker:e2e-suite (blocked) hydrates on demand!
    failedOverlay.handleInput("\x1b[C");
    assert.equal(failedOverlay.getCurrentAgentNodeId(), "verifier:api-routes");
    const cycledVerifierText = stripAnsi(failedOverlay.render(110).join("\n"));
    assert.match(cycledVerifierText, /Verifier Snapshot/);
    assert.match(cycledVerifierText, /aud claim unchecked/);

    failedOverlay.handleInput("\x1b[C");
    assert.equal(failedOverlay.getCurrentAgentNodeId(), "worker:e2e-suite");
    const blockedText = stripAnsi(failedOverlay.render(110).join("\n"));
    assert.doesNotMatch(blockedText, /Waiting for agent activity/);
    assert.match(blockedText, /Task Snapshot \[blocked\]/);
    assert.match(blockedText, /blocked by api-routes \(failed\)/);
    assert.match(blockedText, /Depends on: api-routes \(failed\)/);
    assert.match(blockedText, /Cover expired refresh token path/);
    harness.closeOverlay();
    await openFailed;

    // 3) Post-/reload completed task (no live entries) -> NO "Agent completed without buffered stream output."
    const openDone = ctrl.openStreamForAgent(harness.fakeCtx, "worker:auth-types");
    await new Promise((r) => setTimeout(r, 5));
    const doneText = stripAnsi(harness.getOverlay()!.render(110).join("\n"));
    assert.doesNotMatch(doneText, /Agent completed without buffered stream output/);
    assert.match(doneText, /Task Snapshot \[integrated\]/);
    assert.match(doneText, /model=anthropic\/claude-haiku-4-5/);
    assert.match(doneText, /Added AuthContext and TokenPayload types/);
    assert.match(doneText, /Verdict: PASS/);
    harness.closeOverlay();
    await openDone;

    // 4) Post-/reload running task (no live telemetry buffered yet) -> shows active action + recentOutput + model/tier
    const openReloadRunning = ctrl.openStreamForAgent(harness.fakeCtx, "worker:db-schema");
    await new Promise((r) => setTimeout(r, 5));
    const reloadRunningText = stripAnsi(harness.getOverlay()!.render(110).join("\n"));
    assert.doesNotMatch(reloadRunningText, /Waiting for agent activity/);
    assert.match(reloadRunningText, /Live activity: editing src\/db\/schema\.ts/);
    assert.match(reloadRunningText, /Added users index migration/);
    assert.match(reloadRunningText, /model=anthropic\/claude-sonnet-4:medium/);

    // 5) Once live telemetry arrives for db-schema, live stream entries take priority & stream smoothly
    ctrl.handleTelemetry(harness.fakeCtx, {
      kind: "runner_event",
      agentNodeId: "worker:db-schema",
      role: "worker",
      taskId: "db-schema",
      event: {
        type: "progress",
        runId: "r-db",
        currentAction: "bash: npm test",
        toolName: "bash",
        output: "PASS test/db.test.ts (4 assertions)",
      },
      timestamp: "2026-12-25T12:04:10Z",
    });
    const liveOverlay = harness.getOverlay()!;
    for (const width of [50, 60, 80, 110]) {
      const renderedLines = liveOverlay.render(width);
      for (const line of renderedLines) {
        assert.equal(
          measureVisibleWidth(line),
          width,
          `Overlay box width mismatch at ${width}: ${line}`,
        );
      }
    }
    const liveText = stripAnsi(liveOverlay.render(110).join("\n"));
    assert.match(liveText, /── Live stream ──/);
    assert.match(liveText, /bash: npm test/);
    assert.match(liveText, /PASS test\/db\.test\.ts \(4 assertions\)/);
    harness.closeOverlay();
    await openReloadRunning;

    // 6) Verifier and final_verifier hydrate cleanly without blank output
    const openVerifier = ctrl.openStreamForAgent(harness.fakeCtx, verifierAgentNodeId("api-routes"));
    await new Promise((r) => setTimeout(r, 5));
    const verifierText = stripAnsi(harness.getOverlay()!.render(110).join("\n"));
    assert.doesNotMatch(verifierText, /Agent completed without buffered stream output/);
    assert.match(verifierText, /Verifier Snapshot/);
    assert.match(verifierText, /aud claim unchecked/);
    harness.closeOverlay();
    await openVerifier;

    const openFinal = ctrl.openStreamForAgent(harness.fakeCtx, FINAL_VERIFIER_AGENT_NODE_ID);
    await new Promise((r) => setTimeout(r, 5));
    const finalText = stripAnsi(harness.getOverlay()!.render(110).join("\n"));
    assert.match(finalText, /Final Verification Snapshot/);
    assert.match(finalText, /api-routes failed verifier review/);
    harness.closeOverlay();
    await openFinal;

    ctrl.dispose(harness.fakeCtx);
  });
});

describe("Mission-Control UX 2: Full-State Inline Steering in Stream Overlay", () => {
  it("allows inline steering for pending, queued, running, queued_for_merge, verifying, blocked, and failed workers with contextual hints, while keeping read-only roles and completed/skipped tasks disabled", async () => {
    const store = new AgentStreamStore();
    const steerableCases: Array<{
      nodeId: string;
      taskId: string;
      taskStatus: TaskStatus;
      expectedDelivery: "live" | "queued" | "retry_with_note";
      expectedHintPattern: RegExp;
      modeReturned: string;
    }> = [
      {
        nodeId: workerAgentNodeId("t-pending"),
        taskId: "t-pending",
        taskStatus: "pending",
        expectedDelivery: "queued",
        expectedHintPattern: /queue steer/i,
        modeReturned: "queued_note",
      },
      {
        nodeId: workerAgentNodeId("t-ready"),
        taskId: "t-ready",
        taskStatus: "ready",
        expectedDelivery: "queued",
        expectedHintPattern: /queue steer/i,
        modeReturned: "queued_note",
      },
      {
        nodeId: workerAgentNodeId("t-running"),
        taskId: "t-running",
        taskStatus: "running",
        expectedDelivery: "live",
        expectedHintPattern: /steer worker \(live\)/i,
        modeReturned: "live",
      },
      {
        nodeId: workerAgentNodeId("t-merge"),
        taskId: "t-merge",
        taskStatus: "queued_for_merge",
        expectedDelivery: "retry_with_note",
        expectedHintPattern: /steer & re-queue/i,
        modeReturned: "retry_with_note",
      },
      {
        nodeId: workerAgentNodeId("t-verify"),
        taskId: "t-verify",
        taskStatus: "verifying",
        expectedDelivery: "queued",
        expectedHintPattern: /queue steer/i,
        modeReturned: "queued_note",
      },
      {
        nodeId: workerAgentNodeId("t-blocked"),
        taskId: "t-blocked",
        taskStatus: "blocked",
        expectedDelivery: "queued",
        expectedHintPattern: /queue steer/i,
        modeReturned: "queued_note",
      },
      {
        nodeId: workerAgentNodeId("t-failed"),
        taskId: "t-failed",
        taskStatus: "failed",
        expectedDelivery: "retry_with_note",
        expectedHintPattern: /queue steer & retry/i,
        modeReturned: "retry_with_note",
      },
    ];

    const snap = makeSnapshot({
      tasks: [
        ...steerableCases.map((c) =>
          makeTask({
            id: c.taskId,
            title: `Task ${c.taskStatus}`,
            status: c.taskStatus,
            ownedPaths: [`src/${c.taskId}.ts`],
          }),
        ),
        makeTask({ id: "t-done", title: "Done task", status: "integrated" }),
        makeTask({ id: "t-skip", title: "Skipped task", status: "skipped" }),
      ],
    });

    for (const t of snap.tasks) {
      store.hydrateFromSnapshot(workerAgentNodeId(t.id), snap);
    }
    store.upsertAgent(scoutAgentNodeId("s1"), {
      role: "scout",
      label: "Scout s1",
      status: "running",
    });
    store.upsertAgent(verifierAgentNodeId("t-verify"), {
      role: "verifier",
      label: "verifier t-verify",
      taskId: "t-verify",
      status: "running",
    });
    store.upsertAgent(advisorAgentNodeId("adv-1"), {
      role: "advisor",
      label: "advisor (triage)",
      advisorMode: "triage_counsel",
      status: "running",
    });

    const steered: Array<{ taskId: string; message: string }> = [];
    const fakeTui = {
      terminal: { rows: 30 },
      requestRender() {},
    } as unknown as TUI;

    // 1. All 7 non-terminal worker states accept inline steering and keep hydrated snapshot visible after steer!
    for (const tc of steerableCases) {
      const cap = resolveWorkerSteerCapability(store.getMeta(tc.nodeId), true);
      assert.equal(cap.canSteer, true, `${tc.taskStatus} must be steerable`);
      assert.equal(cap.delivery, tc.expectedDelivery);

      const overlay = new AgentStreamOverlayComponent({
        store,
        initialAgentNodeId: tc.nodeId,
        getAgentIds: () => [tc.nodeId],
        tui: fakeTui,
        throttleMs: 0,
        onSteerWorker: async (taskId, message) => {
          steered.push({ taskId, message });
          return { ok: true, detail: tc.modeReturned };
        },
        onClose: () => {},
      });

      const beforeText = stripAnsi(overlay.render(120).join("\n"));
      assert.match(
        beforeText,
        tc.expectedHintPattern,
        `Missing contextual steer hint for ${tc.taskStatus}: ${beforeText}`,
      );

      const msg = `Steer note for ${tc.taskStatus}`;
      for (const ch of msg) overlay.handleInput(ch);
      overlay.handleInput("\r");
      await new Promise((r) => setTimeout(r, 5));

      const afterText = stripAnsi(overlay.render(120).join("\n"));
      assert.match(afterText, new RegExp(msg));
      // Hydrated task snapshot must remain visible after steering a non-running task!
      assert.match(afterText, new RegExp(`src/${tc.taskId}\\.ts`));
    }

    assert.equal(steered.length, steerableCases.length);
    assert.deepEqual(
      steered.map((s) => s.taskId),
      steerableCases.map((c) => c.taskId),
    );

    // 2. Non-steerable roles & terminal worker tasks strictly reject steering
    const readonlyNodes = [
      workerAgentNodeId("t-done"),
      workerAgentNodeId("t-skip"),
      scoutAgentNodeId("s1"),
      verifierAgentNodeId("t-verify"),
      advisorAgentNodeId("adv-1"),
    ];
    const steeredBeforeReadonly = steered.length;

    for (const nodeId of readonlyNodes) {
      const cap = resolveWorkerSteerCapability(store.getMeta(nodeId), true);
      assert.equal(cap.canSteer, false, `${nodeId} must NOT be steerable`);

      const overlay = new AgentStreamOverlayComponent({
        store,
        initialAgentNodeId: nodeId,
        getAgentIds: () => [nodeId],
        tui: fakeTui,
        throttleMs: 0,
        onSteerWorker: async (taskId, message) => {
          steered.push({ taskId, message });
          return { ok: true, detail: "live" };
        },
        onClose: () => {},
      });

      const beforeText = stripAnsi(overlay.render(120).join("\n"));
      assert.doesNotMatch(beforeText, /\[Enter\] (?:steer|queue steer)/i);

      for (const ch of "should not steer") overlay.handleInput(ch);
      overlay.handleInput("\r");
      await new Promise((r) => setTimeout(r, 5));

      const afterText = stripAnsi(overlay.render(120).join("\n"));
      assert.match(afterText, /type \/back or press Esc to return to main/i);
    }

    assert.equal(
      steered.length,
      steeredBeforeReadonly,
      "Read-only roles and completed/skipped tasks must never call onSteerWorker",
    );
  });

  it("integrates end-to-end with real SQLite TroopController.steerTask + inspectTask for pending tasks", async () => {
    const repoRoot = makeTempDir("pi-troop-mc-e2e-");
    const wtCache = makeTempDir("pi-troop-mc-wt-");
    initGitRepo(repoRoot);

    const runner = new FakeRunnerAdapter({
      onSpawn: () => {
        // Leave t1 running so t2 remains pending in SQLite!
      },
    });
    const wm = await WorktreeManager.create(repoRoot, { cacheRoot: wtCache });
    const controller = await TroopController.createFromPlan(
      {
        goal: "Test SQLite hydration + inline pending steer",
        contractsMarkdown: "# Contracts\n",
        tasks: [
          {
            id: "t1",
            title: "Base module",
            description: "Build base module",
            ownedPaths: ["src/a.ts"],
            acceptanceCriteria: ["Exports foo"],
            difficulty: "easy",
          },
          {
            id: "t2",
            title: "Consumer module",
            description: "Use base module",
            dependsOn: ["t1"],
            ownedPaths: ["src/b.ts"],
            acceptanceCriteria: ["Calls foo cleanly"],
            difficulty: "medium",
          },
        ],
      },
      {
        repoRoot,
        runner,
        worktreeManager: wm,
        config: { requireFreshVerifier: false },
      },
    );

    const harness = makeFakeOverlayHarness();
    const treeCtrl = new TroopTreeController({
      widgetKey: "pi-troop",
      getSnapshot: () => controller.getSnapshot(),
      getTaskInspection: (taskId) => controller.inspectTask(taskId),
      onSteerWorker: async (taskId, message) => {
        const res = await controller.steerTask(taskId, message);
        treeCtrl.refresh(harness.fakeCtx, controller.getSnapshot(), null);
        return { ok: true, detail: res.mode };
      },
    });

    try {
      treeCtrl.refresh(harness.fakeCtx, controller.getSnapshot(), null);

      const openP = treeCtrl.openStreamForAgent(harness.fakeCtx, "worker:t2");
      await new Promise((r) => setTimeout(r, 10));
      const overlay = harness.getOverlay()!;
      const initialText = stripAnsi(overlay.render(110).join("\n"));
      assert.match(initialText, /Task Snapshot \[pending\]/);
      assert.match(initialText, /Depends on: t1 \(running\)/);
      assert.match(initialText, /Owned paths: src\/b\.ts/);
      assert.match(initialText, /Calls foo cleanly/);

      for (const ch of "Remember to handle null input") overlay.handleInput(ch);
      overlay.handleInput("\r");
      await new Promise((r) => setTimeout(r, 20));

      // Verify steering note persisted in SQLite AND re-hydrated in the overlay!
      const persistedTask = controller.inspectTask("t2").task;
      assert.deepEqual(persistedTask.steeringNotes, [
        "Remember to handle null input",
      ]);
      const afterText = stripAnsi(overlay.render(110).join("\n"));
      assert.match(afterText, /Remember to handle null input/);
      assert.match(afterText, /queued_note/);

      harness.closeOverlay();
      await openP;
    } finally {
      treeCtrl.dispose(harness.fakeCtx);
      await controller.abort();
      await controller.clean({ deleteBranches: true });
      await controller.shutdown();
    }
  });
});

describe("Mission-Control UX 3: DAG Topology, Blocker Reasons, Focused Pause Banners & Tier Tags in TroopTreeWidget", () => {
  it("renders waiting-on dependencies, concrete blocked-by/contract-blocker reasons, focused pause/diagnostic banners, and responsive tier/escalation tags", () => {
    const nowMs = Date.parse("2026-12-25T12:05:00Z");
    const snap = makeSnapshot({
      run: makeRun({
        status: "paused",
        pauseReason: "task_failed",
        config: {
          ...DEFAULT_RUN_CONFIG,
          workerTierModels: {
            easy: { model: "anthropic/claude-haiku-4-5" },
            medium: { model: "anthropic/claude-sonnet-4" },
            hard: { model: "anthropic/claude-opus-4-6", thinking: "high" },
          },
        },
      }),
      tasks: [
        makeTask({
          id: "auth-types",
          title: "Auth types",
          status: "failed",
          difficulty: "easy",
          attempts: [
            {
              attempt: 1,
              contractVersion: 1,
              baseIntegrationSha: "11111111",
              attemptBaseSha: "11111111",
              outcome: "verifier_rejected",
              summary: "Missing TenantId export",
              difficulty: "easy",
              startedAt: "2026-12-25T12:00:00Z",
              endedAt: "2026-12-25T12:01:00Z",
            },
            {
              attempt: 2,
              contractVersion: 1,
              baseIntegrationSha: "11111111",
              attemptBaseSha: "11111111",
              outcome: "verifier_rejected",
              summary: "Still missing TenantId",
              difficulty: "hard",
              verdict: {
                pass: false,
                blockers: [
                  {
                    category: "contract_violation",
                    path: "src/auth/types.ts",
                    description: "TenantId type not exported",
                    requiredFix: "Export TenantId interface",
                  },
                ],
                nonBlockingNotes: [],
              },
              startedAt: "2026-12-25T12:02:00Z",
              endedAt: "2026-12-25T12:03:00Z",
            },
          ],
        }),
        makeTask({
          id: "db-schema",
          title: "DB schema",
          status: "integrated",
          difficulty: "easy",
        }),
        makeTask({
          id: "api-routes",
          title: "API routes",
          status: "blocked",
          difficulty: "medium",
          dependsOn: ["auth-types", "db-schema"],
        }),
        makeTask({
          id: "billing",
          title: "Billing sync",
          status: "blocked",
          difficulty: "hard",
          attempts: [
            {
              attempt: 1,
              contractVersion: 1,
              baseIntegrationSha: "11111111",
              attemptBaseSha: "11111111",
              outcome: "contract_blocked",
              summary: "InvoiceCurrency enum missing from contract",
              startedAt: "2026-12-25T12:01:00Z",
              endedAt: "2026-12-25T12:02:00Z",
            },
          ],
        }),
        makeTask({
          id: "docs-guide",
          title: "API docs",
          status: "pending",
          difficulty: "easy",
          dependsOn: ["db-schema", "api-routes", "billing"],
        }),
      ],
      activeWorkers: 0,
      lastDiagnostic: "auth-types failed verifier review (TenantId)",
    });

    const selected: string[] = [];
    const widget = new TroopTreeWidget({
      getNowMs: () => nowMs,
      onSelectAgent: (id) => selected.push(id),
    });
    widget.update({ snapshot: snap });

    // Enter focused mode
    widget.enterFocus(0);
    const focused120 = widget.render(120);
    const focusedText = focused120.join("\n");

    // 1. Pause & diagnostic banners MUST stay visible while focused!
    assert.match(focusedText, /⚠ task failed — ask Pi to retry or fix/);
    assert.match(focusedText, /✗ auth-types — auth-types failed verifier review \(TenantId\)/);

    // 2. Concrete blocker reasons replace bare "blocked"
    assert.match(focusedText, /api-routes.*\[med\].*blocked by auth-types \(failed\)/);
    assert.match(focusedText, /billing.*\[hard\].*contract blocker: InvoiceCurrency enum missing/);

    // 3. Pending task shows waiting-on unmet dependencies (excluding already-integrated db-schema!)
    assert.match(focusedText, /docs-guide.*\[easy\].*waiting on api-routes, billing/);
    assert.doesNotMatch(
      focused120.find((l) => l.includes("docs-guide")) ?? "",
      /waiting on .*db-schema/,
    );

    // 4. Escalated task shows [↑hard] badge and concrete verifier blocker reason
    assert.match(focusedText, /auth-types.*\[↑hard\].*TenantId type not exported/);

    // 5. Mouse click hit-testing stays aligned with rows BELOW the 2 focused attention banners!
    // Line 0: root, Line 1: pause banner, Line 2: diagnostic banner, Line 3: auth-types (node 0)
    const bannerClick = widget.handleMouse({
      type: "click",
      button: "left",
      x: 4,
      y: 1,
      screenX: 4,
      screenY: 1,
      width: 120,
      height: focused120.length,
      shift: false,
      alt: false,
      ctrl: false,
    });
    assert.equal(bannerClick, undefined, "clicking non-selectable banner should be ignored");

    const authRowIdx = focused120.findIndex((l) => l.includes("auth-types · Auth types"));
    assert.ok(authRowIdx >= 3, `expected auth-types row after banners, got idx=${authRowIdx}`);
    const rowClick = widget.handleMouse({
      type: "click",
      button: "left",
      x: 6,
      y: authRowIdx,
      screenX: 6,
      screenY: authRowIdx,
      width: 120,
      height: focused120.length,
      shift: false,
      alt: false,
      ctrl: false,
    });
    assert.equal(rowClick?.handled, true);
    assert.deepEqual(selected, ["worker:auth-types"]);

    // 6. Narrow widths (<60 cols): worker tier badges drop cleanly and NO line ever overflows!
    for (const width of [24, 40, 52, 59, 60, 80, 100, 120]) {
      const lines = widget.render(width);
      for (const line of lines) {
        assert.ok(
          measureVisibleWidth(line) <= width,
          `Focused tree overflow at width=${width}: (${measureVisibleWidth(line)}) ${line}`,
        );
      }
      if (width < 60) {
        const taskLines = lines.slice(1, -1).join("\n");
        assert.doesNotMatch(
          taskLines,
          /\[(?:easy|med|hard|↑med|↑hard)\]/,
          `Worker tier badge should omit cleanly below 60 cols (width=${width})`,
        );
      }
    }

    // Also verify stateless renderer respects <60 col width clamping cleanly for escalated running worker
    const runningEscSnap = makeSnapshot({
      run: makeRun({
        config: {
          ...DEFAULT_RUN_CONFIG,
          workerTierModels: {
            easy: { model: "anthropic/claude-haiku-4-5" },
            hard: { model: "anthropic/claude-opus-4-6" },
          },
        },
      }),
      tasks: [
        makeTask({
          id: "t-esc",
          title: "Escalated worker",
          status: "running",
          difficulty: "hard",
        }),
      ],
      activeWorkers: 1,
      activeWorkerActivities: {
        "t-esc": {
          taskId: "t-esc",
          attempt: 2,
          startedAt: "2026-12-25T12:04:00Z",
          lastActivityAt: "2026-12-25T12:04:50Z",
          currentAction: "fixing type errors",
          difficulty: "hard",
          escalatedFrom: "easy",
        },
      },
    });
    assert.match(
      renderTroopWidgetLines(runningEscSnap, { width: 100, nowMs }).join("\n"),
      /\[↑hard\]/,
    );
    const narrowStateless = renderTroopWidgetLines(runningEscSnap, {
      width: 50,
      nowMs,
    });
    assert.doesNotMatch(narrowStateless.join("\n"), /\[↑hard\]/);
    for (const line of narrowStateless) {
      assert.ok(measureVisibleWidth(line) <= 50);
    }
  });
});

describe("Mission-Control UX 4: Model & Tier Visibility in formatStatusReport & formatTaskInspection", () => {
  it("surfaces difficulty, escalatedFrom, modelUsed, thinkingUsed, legacy complexity, dependsOn parent statuses, and blocker reasons", () => {
    const nowMs = Date.parse("2026-12-25T12:05:00Z");
    const tasks: TaskNode[] = [
      makeTask({
        id: "auth-types",
        title: "Auth types",
        status: "integrated",
        difficulty: "easy",
        ownedPaths: ["src/auth/types.ts"],
        attempts: [
          {
            attempt: 1,
            contractVersion: 1,
            baseIntegrationSha: "11111111",
            attemptBaseSha: "11111111",
            outcome: "integrated",
            summary: "Done",
            difficulty: "easy",
            modelUsed: "anthropic/claude-haiku-4-5",
            startedAt: "2026-12-25T12:00:00Z",
            endedAt: "2026-12-25T12:00:30Z",
          },
        ],
      }),
      makeTask({
        id: "auth-mw",
        title: "Auth middleware",
        status: "running",
        difficulty: "easy",
        complexity: "high",
        dependsOn: ["auth-types"],
        ownedPaths: ["src/auth/mw.ts"],
        steeringNotes: ["Check clock skew tolerance"],
        attempts: [
          {
            attempt: 1,
            contractVersion: 1,
            baseIntegrationSha: "11111111",
            attemptBaseSha: "11111111",
            outcome: "verifier_rejected",
            summary: "Missing exp check",
            difficulty: "easy",
            modelUsed: "anthropic/claude-haiku-4-5",
            startedAt: "2026-12-25T12:01:00Z",
            endedAt: "2026-12-25T12:02:00Z",
          },
        ],
      }),
      makeTask({
        id: "legacy-task",
        title: "Legacy complexity only",
        status: "pending",
        complexity: "medium",
        dependsOn: ["auth-types", "auth-mw"],
        ownedPaths: ["src/legacy.ts"],
      }),
      makeTask({
        id: "blocked-contract",
        title: "Blocked on contract",
        status: "blocked",
        difficulty: "medium",
        ownedPaths: ["src/billing.ts"],
        attempts: [
          {
            attempt: 1,
            contractVersion: 1,
            baseIntegrationSha: "11111111",
            attemptBaseSha: "11111111",
            outcome: "contract_blocked",
            summary: "Needs BillingPlan union",
            startedAt: "2026-12-25T12:01:00Z",
            endedAt: "2026-12-25T12:01:20Z",
          },
        ],
      }),
    ];

    const activeActivity = {
      taskId: "auth-mw",
      attempt: 2,
      startedAt: "2026-12-25T12:03:00Z",
      lastActivityAt: "2026-12-25T12:04:50Z",
      currentAction: "editing src/auth/mw.ts",
      difficulty: "hard" as const,
      escalatedFrom: "easy" as const,
      model: "anthropic/claude-opus-4-6",
      thinking: "high",
    };

    const snap = makeSnapshot({
      tasks,
      activeWorkers: 1,
      activeWorkerActivities: { "auth-mw": activeActivity },
    });

    // 1. formatStatusReport
    const report = formatStatusReport(snap, nowMs);
    assert.match(report, /auth-types \[integrated\].*easy \[anthropic\/claude-haiku-4-5\]/);
    assert.match(
      report,
      /auth-mw \[running\].*hard \(escalated from easy\) \[anthropic\/claude-opus-4-6:high\].*deps: auth-types \(integrated\)/,
    );
    assert.match(
      report,
      /legacy-task \[pending\].*complexity: medium.*deps: auth-types \(integrated\), auth-mw \(running\)/,
    );
    assert.match(
      report,
      /blocked-contract \[blocked\].*tier: medium.*reason: contract blocker: Needs BillingPlan union/,
    );

    // 2. formatTaskInspection (with and without allTasks)
    const inspection: TaskInspection = {
      runId: snap.run.id,
      task: tasks[1]!,
      blackboard: [],
      proposals: [],
      activeActivity,
    };
    const inspectOut = formatTaskInspection(inspection, nowMs, {
      allTasks: tasks,
    });
    assert.match(inspectOut, /Dependencies: auth-types \(integrated\)/);
    assert.match(
      inspectOut,
      /Routing: difficulty=hard \(escalated from easy\), model=anthropic\/claude-opus-4-6, thinking=high/,
    );
    assert.match(
      inspectOut,
      /Flags: difficulty=hard, escalatedFrom=easy, complexity=high/,
    );
    assert.match(inspectOut, /Steering notes \(1\):/);
    assert.match(inspectOut, /Check clock skew tolerance/);
    assert.match(inspectOut, /Tier: hard \(escalated from easy\)/);
    assert.match(inspectOut, /Model: anthropic\/claude-opus-4-6:high/);
    assert.match(
      inspectOut,
      /#1 \[verifier_rejected\] \(1m00s, contract v1\) \| difficulty=easy \| model=anthropic\/claude-haiku-4-5/,
    );

    // 3. formatTaskInspection on blocked task shows concrete blocker Reason
    const blockedInspection: TaskInspection = {
      runId: snap.run.id,
      task: tasks[3]!,
      blackboard: [],
      proposals: [],
    };
    const blockedOut = formatTaskInspection(blockedInspection, nowMs, {
      allTasks: tasks,
    });
    assert.match(blockedOut, /Reason: contract blocker: Needs BillingPlan union/);

    // 4. Direct helper checks
    assert.equal(
      extractTaskFailureReason(tasks[3]!, tasks),
      "contract blocker: Needs BillingPlan union",
    );
    const resolved = resolveTaskRoutingInfo(tasks[1]!, activeActivity);
    assert.deepEqual(resolved, {
      difficulty: "hard",
      escalatedFrom: "easy",
      modelUsed: "anthropic/claude-opus-4-6",
      thinkingUsed: "high",
    });
  });

  it("troop_inspect(action='task') passes allTasks to formatTaskInspection so dependency statuses and blocked-upstream reasons render", async () => {
    const parentFailed = makeTask({
      id: "auth-types",
      title: "Define auth types",
      status: "failed",
      attempts: [
        {
          attempt: 1,
          contractVersion: 1,
          baseIntegrationSha: "11111111",
          attemptBaseSha: "11111111",
          outcome: "verify_cmd_failed",
          summary: "tsc failed on UserToken",
          startedAt: "2026-12-25T12:00:00Z",
          endedAt: "2026-12-25T12:00:30Z",
        },
      ],
    });
    const childBlocked = makeTask({
      id: "auth-mw",
      title: "Build auth middleware",
      status: "blocked",
      dependsOn: ["auth-types"],
      difficulty: "medium",
    });
    const snap = makeSnapshot({ tasks: [parentFailed, childBlocked] });
    const inspection: TaskInspection = {
      runId: snap.run.id,
      task: childBlocked,
      blackboard: [],
      proposals: [],
    };

    const tools = new Map<string, ToolDefinition>();
    const fakePi = {
      on() {},
      registerTool(def: ToolDefinition) {
        tools.set(def.name, def);
      },
    } as unknown as ExtensionAPI;

    const fakeCtrl = {
      getSnapshot: () => snap,
      inspectTask: (id: string) => {
        assert.equal(id, "auth-mw");
        return inspection;
      },
    };

    registerTroopOrchestratorHooksAndTools(fakePi, {
      resolveRepoRoot: () => process.cwd(),
      getUserConfigOpts: () => ({}),
      ensureRunner: () => ({ runner: null }),
      getActiveOrWarmSnapshot: () => snap,
      getLandingState: () => null,
      recordLandingState: () => {},
      getController: async () => fakeCtrl as never,
      dispatchFromPlan: async () => fakeCtrl as never,
      recordScoutUsage: () => {},
      suppressWakeupForRunId: () => () => {},
      handleTerminal: async () => undefined,
      clearHandledPauseKey: () => {},
      emitPlanUpdatedMilestone: () => {},
      recordTurnOrigin: () => {},
      resetTurnOrigin: () => {},
      isAutonomousTurn: () => false,
      refreshWidget: () => {},
      syncAndRefresh: () => {},
      clearController: () => {},
      emitUndoMilestone: () => {},
    });

    const inspectTool = tools.get("troop_inspect");
    assert.ok(inspectTool, "troop_inspect tool should be registered");
    const res = await inspectTool.execute(
      "call-inspect-task",
      { action: "task", taskId: "auth-mw" },
      undefined,
      undefined,
      { cwd: process.cwd(), hasUI: false } as never,
    );
    const text =
      res.content[0] && "text" in res.content[0] ? res.content[0].text : "";
    assert.match(text, /Dependencies: auth-types \(failed\)/);
    assert.match(
      text,
      /Reason: blocked by auth-types \(failed\)/,
    );
  });
});
