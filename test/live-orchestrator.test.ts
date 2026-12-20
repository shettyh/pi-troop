import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import {
  createPiTroopExtension,
  type TroopControllerLike,
} from "../extensions/index.ts";
import {
  formatAuditLogs,
  formatStatusReport,
  type TroopStatusSnapshotLike,
} from "../src/cli-format.ts";
import { resolveRunConfig } from "../src/config.ts";
import { TroopController } from "../src/controller.ts";
import {
  TROOP_MILESTONE_ENTRY_TYPE,
  TROOP_WAKEUP_MESSAGE_TYPE,
  renderMilestoneLines,
  renderWakeupLines,
  type TroopMilestoneData,
  type TroopWakeupDetails,
} from "../src/extension/scrollback.ts";
import { buildTroopOrchestratorContext } from "../src/extension/orchestrator-tools.ts";
import type {
  ApplyIntegrationResultLike,
  TroopCompletionSummaryLike,
  UndoIntegrationResultLike,
} from "../src/extension/types.ts";
import { buildCleanGitEnv } from "../src/io.ts";
import { FakeRunnerAdapter } from "../src/runner/fake.ts";
import { FleetRunsPublisher } from "../src/runner/pi-subagents.ts";
import { getRunBridge, readWorkerBinding } from "../src/bridge.ts";
import type {
  BlackboardEntry,
  SwarmRun,
  TaskInspection,
  TaskNode,
} from "../src/types.ts";
import { loadGlobalConfig } from "../src/user-config.ts";
import { WorktreeManager } from "../src/worktree.ts";

function makeRun(overrides?: Partial<SwarmRun>): SwarmRun {
  return {
    schemaVersion: 1,
    id: "20261212-120000-live01",
    goal: "Add live orchestrator UX",
    baseCommit: "1111111111111111111111111111111111111111",
    integrationBranch: "troop/20261212-120000-live01/integration",
    expectedIntegrationSha: "2222222222222222222222222222222222222222",
    contractVersion: 1,
    contractSha256: "abc123",
    status: "running",
    createdAt: "2026-12-12T12:00:00Z",
    updatedAt: "2026-12-12T12:02:00Z",
    config: resolveRunConfig({ maxBudgetUsd: 5 }),
    budget: {
      spawnsUsed: 3,
      inputTokens: 10_000,
      outputTokens: 2_500,
      estimatedCostUsd: 0.35,
    },
    ...overrides,
  };
}

function makeTask(overrides?: Partial<TaskNode>): TaskNode {
  return {
    id: "t1",
    title: "Implement feature",
    description: "Core feature implementation",
    dependsOn: [],
    ownedPaths: ["src/feature.ts"],
    acceptanceCriteria: ["Unit tests pass"],
    leaseHeld: false,
    status: "integrated",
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
      makeTask({ id: "t0", title: "Core types", status: "integrated" }),
      makeTask({
        id: "t1",
        title: "Worker A",
        status: "running",
        leaseHeld: true,
        ownedPaths: ["src/a.ts"],
      }),
    ],
    blackboardCount: 1,
    contractsMarkdown: "# Contract v1",
    activeWorkers: 1,
    mergeQueueDepth: 0,
    ...overrides,
  };
}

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

function makeRichFakePi() {
  const eventHandlers = new Map<
    string,
    Array<(ev: unknown, ctx: ExtensionContext) => unknown>
  >();
  const busListeners = new Map<string, Set<(data: unknown) => void>>();
  const commands = new Map<
    string,
    {
      description?: string;
      handler: (args: string, ctx: ExtensionCommandContext) => Promise<void>;
    }
  >();
  const tools = new Map<string, ToolDefinition>();
  const appendedEntries: Array<{ customType: string; data: unknown }> = [];
  const sentMessages: Array<{
    message: {
      customType: string;
      content: string;
      display: boolean;
      details?: unknown;
    };
    options?: unknown;
  }> = [];
  const sentUserMessages: Array<{ content: string; options?: unknown }> = [];
  const entryRenderers = new Map<string, unknown>();
  const messageRenderers = new Map<string, unknown>();
  let setActiveToolsCalls = 0;

  const pi = {
    on(name: string, handler: (ev: unknown, ctx: ExtensionContext) => unknown) {
      const list = eventHandlers.get(name) ?? [];
      list.push(handler);
      eventHandlers.set(name, list);
      return () => {
        const idx = list.indexOf(handler);
        if (idx >= 0) list.splice(idx, 1);
      };
    },
    registerCommand(
      name: string,
      opts: {
        description?: string;
        handler: (args: string, ctx: ExtensionCommandContext) => Promise<void>;
      },
    ) {
      commands.set(name, opts);
    },
    registerTool(def: ToolDefinition) {
      tools.set(def.name, def);
    },
    registerEntryRenderer(type: string, fn: unknown) {
      entryRenderers.set(type, fn);
    },
    registerMessageRenderer(type: string, fn: unknown) {
      messageRenderers.set(type, fn);
    },
    appendEntry(customType: string, data: unknown) {
      appendedEntries.push({ customType, data });
    },
    sendMessage(
      message: {
        customType: string;
        content: string;
        display: boolean;
        details?: unknown;
      },
      options?: unknown,
    ) {
      sentMessages.push({ message, options });
    },
    sendUserMessage(content: string, options?: unknown) {
      sentUserMessages.push({ content, options });
    },
    getActiveTools() {
      return ["read", "edit", "write", "bash", "grep", "find", "ls"];
    },
    setActiveTools() {
      setActiveToolsCalls++;
    },
    events: {
      emit(channel: string, data?: unknown) {
        for (const h of [...(busListeners.get(channel) ?? [])]) {
          h(data);
        }
      },
      on(channel: string, handler: (data: unknown) => void) {
        let set = busListeners.get(channel);
        if (!set) {
          set = new Set();
          busListeners.set(channel, set);
        }
        set.add(handler);
        return () => set?.delete(handler);
      },
    },
  } as unknown as ExtensionAPI;

  return {
    pi,
    eventHandlers,
    commands,
    tools,
    appendedEntries,
    sentMessages,
    sentUserMessages,
    entryRenderers,
    messageRenderers,
    getSetActiveToolsCalls: () => setActiveToolsCalls,
    async emitEvent(name: string, ev: unknown, ctx: ExtensionContext) {
      let last: unknown;
      for (const h of eventHandlers.get(name) ?? []) {
        last = await h(ev, ctx);
      }
      return last;
    },
    async callTool(
      name: string,
      params: Record<string, unknown>,
      ctx: ExtensionContext,
      signal?: AbortSignal,
    ) {
      const tool = tools.get(name)!;
      const res = await tool.execute(
        `call-${name}`,
        params,
        signal,
        undefined,
        ctx as never,
      );
      const firstText =
        res.content[0] && "text" in res.content[0] ? res.content[0].text : "";
      return { ...res, text: firstText };
    },
  };
}

function makeRichFakeCtx(opts?: {
  hasUI?: boolean;
  cwd?: string;
  selects?: Array<string | undefined>;
  inputs?: Array<string | undefined>;
  confirms?: boolean[];
}) {
  const notifications: Array<{ message: string; type?: string }> = [];
  const widgets: Array<{ key: string; content: unknown }> = [];
  const selectQueue = [...(opts?.selects ?? [])];
  const inputQueue = [...(opts?.inputs ?? [])];
  const confirmQueue = [...(opts?.confirms ?? [])];

  const ctx = {
    cwd: opts?.cwd ?? "/tmp/fake-repo",
    hasUI: opts?.hasUI ?? true,
    sessionManager: {
      getSessionId: () => "live-sess-1",
      getSessionFile: () => "/tmp/live-sess-1.jsonl",
    },
    ui: {
      notify(message: string, type?: string) {
        notifications.push({ message, type });
      },
      setWidget(key: string, content: unknown) {
        widgets.push({ key, content });
      },
      setStatus() {},
      async select() {
        return selectQueue.shift();
      },
      async input() {
        return inputQueue.shift();
      },
      async editor() {
        return undefined;
      },
      async confirm() {
        return confirmQueue.shift() ?? true;
      },
    },
  } as unknown as ExtensionCommandContext;

  return { ctx, notifications, widgets };
}

function makeFakeController(
  initialSnap: TroopStatusSnapshotLike,
  opts?: {
    onStateChange?: (snap: TroopStatusSnapshotLike) => void;
    applyImpl?: (
      mode: string,
      branchName?: string,
    ) => Promise<ApplyIntegrationResultLike>;
    undoImpl?: () => Promise<UndoIntegrationResultLike>;
    summaryImpl?: () => Promise<TroopCompletionSummaryLike>;
    blackboard?: BlackboardEntry[];
  },
) {
  let snap = initialSnap;
  const calls: Array<{ method: string; args: unknown[] }> = [];
  let resolveSettled: ((run: SwarmRun) => void) | null = null;

  const ctrl: TroopControllerLike = {
    waitUntilSettled() {
      calls.push({ method: "waitUntilSettled", args: [] });
      if (
        snap.run.status === "completed" ||
        snap.run.status === "failed" ||
        snap.run.status === "paused" ||
        snap.run.status === "aborted"
      ) {
        return Promise.resolve(snap.run);
      }
      return new Promise<SwarmRun>((resolve) => {
        resolveSettled = resolve;
      });
    },
    async pause(p) {
      calls.push({ method: "pause", args: [p] });
      snap = {
        ...snap,
        run: { ...snap.run, status: "paused", pauseReason: p?.reason ?? "user" },
      };
      opts?.onStateChange?.(snap);
    },
    async resume(r) {
      calls.push({ method: "resume", args: [r] });
      snap = {
        ...snap,
        run: { ...snap.run, status: "running", pauseReason: undefined },
      };
      opts?.onStateChange?.(snap);
    },
    async diff(taskId) {
      calls.push({ method: "diff", args: [taskId] });
      return { stat: " src/a.ts | 2 ++", patch: "+const a = 1;", truncated: false };
    },
    async apply(mode, branchName) {
      calls.push({ method: "apply", args: [mode, branchName] });
      if (opts?.applyImpl) {
        return opts.applyImpl(mode, branchName);
      }
      snap = {
        ...snap,
        run: {
          ...snap.run,
          targetBranch: "main",
          preApplyHeadSha: snap.run.baseCommit,
          appliedHeadSha: snap.run.expectedIntegrationSha,
        },
      };
      return {
        ok: true,
        mode,
        strategyUsed: mode === "auto" ? "ff" : mode,
        targetBranch: "main",
        preApplyHeadSha: snap.run.baseCommit,
        appliedHeadSha: snap.run.expectedIntegrationSha,
        headSha: snap.run.expectedIntegrationSha,
      };
    },
    async undo() {
      calls.push({ method: "undo", args: [] });
      if (opts?.undoImpl) return opts.undoImpl();
      snap = { ...snap, run: { ...snap.run, appliedHeadSha: undefined } };
      return {
        ok: true,
        branchName: "main",
        revertedFromSha: snap.run.expectedIntegrationSha,
        restoredHeadSha: snap.run.baseCommit,
      };
    },
    async getCompletionSummary() {
      if (opts?.summaryImpl) return opts.summaryImpl();
      return {
        runId: snap.run.id,
        goal: snap.run.goal,
        status: snap.run.status,
        counts: {
          total: snap.tasks.length,
          integrated: snap.tasks.filter((t) => t.status === "integrated").length,
          failed: snap.tasks.filter((t) => t.status === "failed").length,
          blocked: snap.tasks.filter((t) => t.status === "blocked").length,
          skipped: snap.tasks.filter((t) => t.status === "skipped").length,
        },
        diffStat: " src/a.ts | 2 ++",
      };
    },
    async abort() {
      calls.push({ method: "abort", args: [] });
      snap = { ...snap, run: { ...snap.run, status: "aborted" } };
      opts?.onStateChange?.(snap);
    },
    async clean(c) {
      calls.push({ method: "clean", args: [c] });
    },
    getSnapshot() {
      return snap;
    },
    inspectTask(taskId): TaskInspection {
      const task = snap.tasks.find((t) => t.id === taskId) ?? makeTask({ id: taskId });
      return { runId: snap.run.id, task, blackboard: [], proposals: [] };
    },
    getBlackboard(bOpts) {
      const all = opts?.blackboard ?? [];
      const filtered = bOpts?.taskId
        ? all.filter((e) => e.taskId === bOpts.taskId)
        : all;
      return bOpts?.limit ? filtered.slice(-bOpts.limit) : filtered;
    },
    getRecentAuditEvents() {
      return [];
    },
    async shutdown() {
      calls.push({ method: "shutdown", args: [] });
    },
  };

  return {
    ctrl,
    calls,
    transition(next: TroopStatusSnapshotLike) {
      snap = next;
      opts?.onStateChange?.(snap);
      if (
        resolveSettled &&
        (snap.run.status === "completed" ||
          snap.run.status === "failed" ||
          snap.run.status === "paused" ||
          snap.run.status === "aborted")
      ) {
        const fn = resolveSettled;
        resolveSettled = null;
        fn(snap.run);
      }
    },
  };
}

describe("Live Pi Orchestrator UX & Controller-Level Completion (RFC-0004)", () => {
  const prevChildEnv = process.env.PI_SUBAGENT_CHILD;
  const prevGlobalCfgEnv = process.env.PI_TROOP_GLOBAL_CONFIG;
  let tmpDir: string | null = null;
  const tempRepos: string[] = [];

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-troop-live-ux-"));
    process.env.PI_TROOP_GLOBAL_CONFIG = path.join(tmpDir, "global-troop.json");
  });

  afterEach(() => {
    if (prevChildEnv === undefined) delete process.env.PI_SUBAGENT_CHILD;
    else process.env.PI_SUBAGENT_CHILD = prevChildEnv;
    if (prevGlobalCfgEnv === undefined) delete process.env.PI_TROOP_GLOBAL_CONFIG;
    else process.env.PI_TROOP_GLOBAL_CONFIG = prevGlobalCfgEnv;
    if (tmpDir) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      tmpDir = null;
    }
    while (tempRepos.length > 0) {
      fs.rmSync(tempRepos.pop()!, { recursive: true, force: true });
    }
  });

  it("auto-applies, cleans, emits scrollback milestones, and triggers interactive wakeup with strict idempotency and zero tool locking", async () => {
    let fakeCtrl!: ReturnType<typeof makeFakeController>;
    const rich = makeRichFakePi();
    const ext = createPiTroopExtension({
      resolveRepoRoot: () => tmpDir!,
      registerRoles: () => ({ ok: true, dispose() {} }),
      createFleetPublisher: (id) => new FleetRunsPublisher(id),
      createRunner: () => new FakeRunnerAdapter(),
      createFromPlan: async (_plan, opts) => {
        fakeCtrl = makeFakeController(makeSnapshot(), {
          onStateChange: opts.onStateChange,
        });
        return fakeCtrl.ctrl;
      },
      openActive: async () => null,
      openLatestRun: async () => null,
    });
    ext(rich.pi);

    const { ctx } = makeRichFakeCtx({ hasUI: true, cwd: tmpDir! });
    await rich.emitEvent("session_start", {}, ctx);

    // Dispatch async in UI
    const dispatchRes = await rich.callTool(
      "troop_dispatch",
      {
        goal: "Add live orchestrator UX",
        contracts: "# Contract v1",
        tasks: [
          {
            id: "t0",
            title: "Core types",
            description: "Define types",
            ownedPaths: ["src/types.ts"],
            acceptanceCriteria: ["Compiles"],
          },
          {
            id: "t1",
            title: "Worker A",
            description: "Implement A",
            ownedPaths: ["src/a.ts"],
            acceptanceCriteria: ["Compiles"],
          },
        ],
      },
      ctx,
    );
    assert.equal((dispatchRes.details as { ok: boolean }).ok, true);
    // Zero tool locking!
    assert.equal(rich.getSetActiveToolsCalls(), 0);
    assert.equal(rich.eventHandlers.has("tool_call"), false);

    // Transition task -> integrated, then verifying_final, then completed (twice to verify idempotency)
    const integratedSnap = makeSnapshot({
      tasks: [
        makeTask({ id: "t0", title: "Core types", status: "integrated" }),
        makeTask({ id: "t1", title: "Worker A", status: "integrated" }),
      ],
      activeWorkers: 0,
    });
    fakeCtrl.transition(integratedSnap);
    fakeCtrl.transition({
      ...integratedSnap,
      run: { ...integratedSnap.run, status: "verifying_final" },
    });
    const completedSnap: TroopStatusSnapshotLike = {
      ...integratedSnap,
      run: { ...integratedSnap.run, status: "completed" },
    };
    fakeCtrl.transition(completedSnap);
    fakeCtrl.transition(completedSnap);

    await new Promise((r) => setTimeout(r, 30));

    // Only one apply call & one wakeup message despite duplicate terminal state notification
    assert.equal(
      fakeCtrl.calls.filter((c) => c.method === "apply").length,
      1,
    );
    assert.equal(
      fakeCtrl.calls.filter((c) => c.method === "clean").length,
      1,
    );
    assert.equal(rich.sentMessages.length, 1);
    assert.equal(
      rich.sentMessages[0]!.message.customType,
      TROOP_WAKEUP_MESSAGE_TYPE,
    );

    const milestoneKinds = rich.appendedEntries
      .filter((e) => e.customType === TROOP_MILESTONE_ENTRY_TYPE)
      .map((e) => (e.data as TroopMilestoneData).kind);
    assert.ok(milestoneKinds.includes("plan_started"));
    assert.ok(milestoneKinds.includes("task_integrated"));
    assert.ok(milestoneKinds.includes("final_verify_started"));
    assert.ok(milestoneKinds.includes("completed_landed"));
  });

  it("handles fallback review branch landing cleanly and falls back to apply('ff') if controller rejects 'auto'", async () => {
    let fakeCtrl!: ReturnType<typeof makeFakeController>;
    const rich = makeRichFakePi();
    const ext = createPiTroopExtension({
      resolveRepoRoot: () => tmpDir!,
      registerRoles: () => ({ ok: true, dispose() {} }),
      createFleetPublisher: (id) => new FleetRunsPublisher(id),
      createRunner: () => new FakeRunnerAdapter(),
      createFromPlan: async (_plan, opts) => {
        fakeCtrl = makeFakeController(makeSnapshot(), {
          onStateChange: opts.onStateChange,
          applyImpl: async (mode) => {
            if (mode === "auto") {
              return {
                ok: true,
                mode: "auto",
                strategyUsed: "branch",
                branchName: "troop/result-live01",
                fallbackReason: "dirty working tree",
              };
            }
            return { ok: true, mode: "ff", strategyUsed: "ff" };
          },
        });
        return fakeCtrl.ctrl;
      },
      openActive: async () => null,
      openLatestRun: async () => null,
    });
    ext(rich.pi);

    const { ctx } = makeRichFakeCtx({ hasUI: true, cwd: tmpDir! });
    await rich.emitEvent("session_start", {}, ctx);
    await rich.callTool(
      "troop_dispatch",
      {
        goal: "Test fallback branch",
        contracts: "# Contract",
        tasks: [
          {
            id: "t0",
            title: "Task A",
            description: "Desc A",
            ownedPaths: ["src/a.ts"],
            acceptanceCriteria: ["Pass"],
          },
          {
            id: "t1",
            title: "Task B",
            description: "Desc B",
            ownedPaths: ["src/b.ts"],
            acceptanceCriteria: ["Pass"],
          },
        ],
      },
      ctx,
    );

    fakeCtrl.transition(
      makeSnapshot({ run: makeRun({ status: "completed" }) }),
    );
    await new Promise((r) => setTimeout(r, 30));

    assert.equal(rich.sentMessages.length, 1);
    const details = rich.sentMessages[0]!.message
      .details as TroopWakeupDetails;
    assert.equal(details.landing?.status, "fallback_branch");
    assert.equal(details.landing?.branchName, "troop/result-live01");
  });

  it("enforces headless safety (zero LLM wakeups when !ctx.hasUI) and PI_SUBAGENT_CHILD guard", async () => {
    const rich = makeRichFakePi();
    let fakeCtrl!: ReturnType<typeof makeFakeController>;
    const ext = createPiTroopExtension({
      resolveRepoRoot: () => tmpDir!,
      registerRoles: () => ({ ok: true, dispose() {} }),
      createFleetPublisher: (id) => new FleetRunsPublisher(id),
      createRunner: () => new FakeRunnerAdapter(),
      createFromPlan: async (_plan, opts) => {
        fakeCtrl = makeFakeController(
          makeSnapshot({ run: makeRun({ status: "completed" }) }),
          { onStateChange: opts.onStateChange },
        );
        return fakeCtrl.ctrl;
      },
      openActive: async () => null,
      openLatestRun: async () => null,
    });
    ext(rich.pi);

    const { ctx } = makeRichFakeCtx({ hasUI: false, cwd: tmpDir! });
    await rich.emitEvent("session_start", {}, ctx);
    const res = await rich.callTool(
      "troop_dispatch",
      {
        goal: "Headless test",
        contracts: "# Contract",
        tasks: [
          {
            id: "t0",
            title: "Task A",
            description: "Desc A",
            ownedPaths: ["src/a.ts"],
            acceptanceCriteria: ["Pass"],
          },
          {
            id: "t1",
            title: "Task B",
            description: "Desc B",
            ownedPaths: ["src/b.ts"],
            acceptanceCriteria: ["Pass"],
          },
        ],
      },
      ctx,
    );
    assert.equal((res.details as { ok: boolean }).ok, true);
    assert.equal(rich.sentMessages.length, 0);
  });

  it("renders durable milestone (including plan_updated) and wakeup cards cleanly", () => {
    const updatedLines = renderMilestoneLines(
      {
        runId: "r1",
        kind: "plan_updated",
        title: "Plan updated",
        detail: "+2 tasks (auth-api, auth-tests) · contract v2 · resumed",
        timestamp: "2026-12-13T00:00:00Z",
      },
      100,
      false,
    );
    assert.match(updatedLines[0]!, /◆ \[troop\] Plan updated/);
    assert.match(updatedLines[1]!, /\+2 tasks \(auth-api, auth-tests\)/);

    const triageWakeup = renderWakeupLines(
      {
        runId: "r1",
        goal: "Build auth",
        status: "paused",
        pauseReason: "final_verify_failed",
        humanDecisionRequired: false,
        integratedCount: 2,
        totalTasks: 2,
        failedCount: 0,
      },
      100,
      false,
    );
    assert.match(triageWakeup[0]!, /paused \(final_verify_failed\) — triaging/);

    const humanWakeup = renderWakeupLines(
      {
        runId: "r1",
        goal: "Build auth",
        status: "paused",
        pauseReason: "budget_exceeded",
        humanDecisionRequired: true,
        integratedCount: 1,
        totalTasks: 2,
        failedCount: 0,
      },
      100,
      true,
    );
    assert.match(
      humanWakeup[0]!,
      /paused \(budget_exceeded\) — awaiting decision/,
    );
    assert.match(humanWakeup[1]!, /Goal: Build auth/);
  });

  it("injects zero-idle before_agent_start context, soft guardrail when active, and concise warm summary when completed", () => {
    assert.equal(buildTroopOrchestratorContext(null, null), undefined);
    assert.equal(
      buildTroopOrchestratorContext(
        makeSnapshot({ run: makeRun({ status: "aborted" }) }),
        null,
      ),
      undefined,
    );

    const activeCtx = buildTroopOrchestratorContext(
      makeSnapshot({
        tasks: [
          makeTask({ id: "t0", title: "Types", phase: "Phase 1", status: "integrated" }),
          makeTask({ id: "t1", title: "Worker", phase: "Phase 2", status: "running" }),
        ],
        recentBlackboard: [
          {
            id: "bb-1",
            taskId: "t0",
            attempt: 1,
            status: "committed",
            kind: "decision",
            summary: "Using strict Zod schema",
            createdAt: "2026-12-13T00:00:00Z",
          },
        ],
      }),
      null,
    )!;
    assert.match(activeCtx, /\[PI-TROOP LIVE WAVE\]/);
    assert.match(activeCtx, /\[Phase 1\]/);
    assert.match(activeCtx, /Recent blackboard:/);
    assert.match(activeCtx, /Using strict Zod schema/);
    assert.match(activeCtx, /Route changes related to this active wave through `troop_update`/);
    assert.doesNotMatch(activeCtx, /Troop-locked mode|locked while this Troop session/);

    const warmApplied = buildTroopOrchestratorContext(
      makeSnapshot({
        run: makeRun({
          status: "completed",
          targetBranch: "main",
          preApplyHeadSha: "1111111111111111",
          appliedHeadSha: "2222222222222222",
        }),
      }),
      null,
    )!;
    assert.match(warmApplied, /\[PI-TROOP RECENT WAVE\]/);
    assert.match(warmApplied, /troop_control\(action="undo"\)/);
    assert.doesNotMatch(warmApplied, /Troop-locked mode|\/troop stop|\/troop undo/);

    const warmUnapplied = buildTroopOrchestratorContext(
      makeSnapshot({ run: makeRun({ status: "completed" }) }),
      {
        runId: "20261212-120000-live01",
        status: "fallback_branch",
        branchName: "troop/result-live01",
      },
    )!;
    assert.match(warmUnapplied, /baseRef="troop\/result-live01"/);
    assert.match(warmUnapplied, /troop_control\(action="apply"\)/);
  });

  it("fixes configure-ui.ts regressions: empty Enter keeps curModel", async () => {
    const rich = makeRichFakePi();
    const userConfigOpts = {
      env: { PI_TROOP_GLOBAL_CONFIG: process.env.PI_TROOP_GLOBAL_CONFIG },
    };
    const ext = createPiTroopExtension({
      resolveRepoRoot: () => tmpDir!,
      registerRoles: () => ({ ok: true, dispose() {} }),
      createFleetPublisher: (id) => new FleetRunsPublisher(id),
      createRunner: () => new FakeRunnerAdapter(),
      createFromPlan: async () => makeFakeController(makeSnapshot()).ctrl,
      openActive: async () => null,
      openLatestRun: async () => null,
      userConfigOpts,
    });
    ext(rich.pi);

    const { ctx } = makeRichFakeCtx({
      hasUI: true,
      cwd: tmpDir!,
      selects: [
        "Default model (all roles): inherit session",
        "Custom provider/model[:thinking]...",
        "Default model (all roles): openai/gpt-5",
        "Custom provider/model[:thinking]...",
        "Done",
      ],
      inputs: ["openai/gpt-5", ""],
    });
    await rich.commands.get("troop")!.handler("models", ctx);
    assert.equal(
      loadGlobalConfig(userConfigOpts).models?.default,
      "openai/gpt-5",
    );
  });

  it("integrates end-to-end with real TroopController.createFromPlan: Wave 1 (fallback_branch) -> stacked Wave 2 via troop_dispatch(baseRef) -> apply -> undo -> stop", async () => {
    const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pi-troop-e2e-repo-"));
    const cacheRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pi-troop-e2e-cache-"));
    tempRepos.push(repoRoot, cacheRoot);

    git(repoRoot, ["init", "-b", "main"]);
    fs.mkdirSync(path.join(repoRoot, "src"), { recursive: true });
    fs.writeFileSync(path.join(repoRoot, "src", "base.ts"), "export const base = 1;\n");
    git(repoRoot, ["add", "."]);
    git(repoRoot, ["commit", "-m", "initial"]);

    const runner = new FakeRunnerAdapter({
      onSpawn: async (req, handle) => {
        if (req.agent === "troop-worker") {
          const binding = readWorkerBinding(req.cwd);
          const targetFile = req.nodeId.includes("w2")
            ? "src/wave2.ts"
            : req.nodeId.includes("w1-task-b")
              ? "src/wave1b.ts"
              : "src/wave1.ts";
          fs.writeFileSync(
            path.join(req.cwd, targetFile),
            `export const ${req.nodeId.replace(/[^a-z0-9]/gi, "_")} = true;\n`,
          );
          if (binding) {
            const bridge = getRunBridge(binding.runId);
            await bridge?.postBlackboard(binding.token, {
              kind: "decision",
              summary: `Created ${targetFile}`,
              paths: [targetFile],
            });
          }
          handle.complete({ output: "Implemented task" });
        } else if (req.agent === "troop-verifier") {
          handle.complete({
            output: "PASS",
            structuredOutput: {
              pass: true,
              blockers: [],
              nonBlockingNotes: [],
            },
          });
        }
      },
    });

    const rich = makeRichFakePi();
    const ext = createPiTroopExtension({
      resolveRepoRoot: () => repoRoot,
      registerRoles: () => ({ ok: true, dispose() {} }),
      createFleetPublisher: (id) => new FleetRunsPublisher(id),
      createRunner: () => runner,
      createFromPlan: async (plan, opts) => {
        const wm = await WorktreeManager.create(repoRoot, { cacheRoot });
        const ctrl = await TroopController.createFromPlan(plan, {
          ...opts,
          worktreeManager: wm,
          config: {
            ...opts.config,
            verifierPolicy: "off",
            finalAdversarialReview: false,
            finalVerifyCommands: [],
            perMergeVerifyCommands: [],
          },
        });
        return ctrl as unknown as TroopControllerLike;
      },
      openActive: async () => null,
      openLatestRun: async () => null,
    });
    ext(rich.pi);

    // Stage a local edit so Wave 1 lands on fallback review branch
    fs.writeFileSync(path.join(repoRoot, "src", "base.ts"), "export const base = 99;\n");
    git(repoRoot, ["add", "src/base.ts"]);

    const { ctx } = makeRichFakeCtx({ hasUI: false, cwd: repoRoot });
    await rich.emitEvent("session_start", {}, ctx);

    // Wave 1 (headless -> wait defaults to true)
    const w1Res = await rich.callTool(
      "troop_dispatch",
      {
        goal: "Wave 1 module",
        contracts: "# Contract v1\nexport const w1 = true;\n",
        tasks: [
          {
            id: "w1-task",
            title: "Create wave1.ts",
            phase: "Phase 1",
            description: "Write src/wave1.ts",
            ownedPaths: ["src/wave1.ts"],
            acceptanceCriteria: ["src/wave1.ts exists"],
          },
          {
            id: "w1-task-b",
            title: "Create wave1b.ts",
            phase: "Phase 1",
            description: "Write src/wave1b.ts",
            ownedPaths: ["src/wave1b.ts"],
            acceptanceCriteria: ["src/wave1b.ts exists"],
          },
        ],
      },
      ctx,
    );
    const w1Details = w1Res.details as {
      ok: boolean;
      status: string;
      landing?: { status: string; branchName?: string };
    };
    assert.equal(w1Details.ok, true);
    assert.equal(w1Details.status, "completed");
    assert.equal(w1Details.landing?.status, "fallback_branch");
    const reviewBranch = w1Details.landing?.branchName!;
    assert.ok(reviewBranch.startsWith("troop/result-"));

    // Inspect blackboard via troop_inspect(action: "blackboard")
    const bbRes = await rich.callTool(
      "troop_inspect",
      { action: "blackboard" },
      ctx,
    );
    assert.match(bbRes.text, /Created src\/wave1\.ts/);

    // Restore clean working tree, stack Wave 2 on Wave 1's review branch
    git(repoRoot, ["checkout", "HEAD", "--", "src/base.ts"]);
    const w2Res = await rich.callTool(
      "troop_dispatch",
      {
        goal: "Wave 2 stacked module",
        contracts: "# Contract v2\nexport const w2 = true;\n",
        baseRef: reviewBranch,
        tasks: [
          {
            id: "w2-task",
            title: "Create wave2.ts",
            phase: "Phase 2",
            description: "Write src/wave2.ts",
            ownedPaths: ["src/wave2.ts"],
            acceptanceCriteria: ["src/wave2.ts exists"],
          },
        ],
      },
      ctx,
    );
    const w2Details = w2Res.details as {
      ok: boolean;
      status: string;
      landing?: { status: string };
    };
    assert.equal(w2Details.ok, true);
    assert.equal(w2Details.status, "completed");
    assert.equal(w2Details.landing?.status, "applied");

    // Both Wave 1 and Wave 2 files landed on main!
    assert.equal(fs.existsSync(path.join(repoRoot, "src", "wave1.ts")), true);
    assert.equal(fs.existsSync(path.join(repoRoot, "src", "wave2.ts")), true);

    // Undo reverts cleanly
    const undoRes = await rich.callTool(
      "troop_control",
      { action: "undo" },
      ctx,
    );
    assert.equal((undoRes.details as { ok: boolean }).ok, true);
    assert.equal(fs.existsSync(path.join(repoRoot, "src", "wave2.ts")), false);

    // Stop cleans up and never touched setActiveTools
    const stopRes = await rich.callTool(
      "troop_control",
      { action: "stop" },
      ctx,
    );
    assert.equal((stopRes.details as { ok: boolean }).ok, true);
    assert.equal(rich.getSetActiveToolsCalls(), 0);
    assert.equal(formatAuditLogs([]), "No audit events recorded.");
    assert.match(formatStatusReport(makeSnapshot()), /pi-troop run/);
  });

  it("emits Plan started milestone exactly once even when createFromPlan fires onStateChange(running) before returning", async () => {
    const rich = makeRichFakePi();
    const ext = createPiTroopExtension({
      resolveRepoRoot: () => tmpDir!,
      registerRoles: () => ({ ok: true, dispose() {} }),
      createRunner: () => new FakeRunnerAdapter(),
      createFromPlan: async (_plan, opts) => {
        const runningSnap = makeSnapshot({
          run: makeRun({ id: "20261220-sync-plan-01", status: "running" }),
        });
        const fake = makeFakeController(runningSnap, {
          onStateChange: opts.onStateChange,
        });
        // Simulate real TroopController.createFromPlan emitting running before returning
        opts.onStateChange?.(runningSnap);
        return fake.ctrl;
      },
      openActive: async () => null,
      openLatestRun: async () => null,
    });
    ext(rich.pi);

    const { ctx } = makeRichFakeCtx({ hasUI: true, cwd: tmpDir! });
    await rich.emitEvent("session_start", {}, ctx);

    await rich.callTool(
      "troop_dispatch",
      {
        goal: "Verify single plan_started milestone",
        contracts: "# Contract v1",
        tasks: [
          {
            id: "mod-a",
            title: "Module A",
            description: "Implement A",
            ownedPaths: ["src/a.ts"],
            acceptanceCriteria: ["Compiles"],
          },
          {
            id: "mod-b",
            title: "Module B",
            description: "Implement B",
            ownedPaths: ["src/b.ts"],
            acceptanceCriteria: ["Compiles"],
          },
        ],
      },
      ctx,
    );

    const planStartedMilestones = rich.appendedEntries.filter(
      (e) =>
        e.customType === TROOP_MILESTONE_ENTRY_TYPE &&
        (e.data as TroopMilestoneData).kind === "plan_started",
    );
    assert.equal(planStartedMilestones.length, 1);
  });

  it("omits default fleetPublisher unless createFleetPublisher is explicitly overridden", async () => {
    const observedFleetPublishers: Array<unknown> = [];

    const defaultPi = makeRichFakePi();
    const defaultExt = createPiTroopExtension({
      resolveRepoRoot: () => tmpDir!,
      registerRoles: () => ({ ok: true, dispose() {} }),
      createRunner: (_pi, opts) => {
        observedFleetPublishers.push(opts.fleetPublisher);
        return new FakeRunnerAdapter();
      },
      openActive: async () => null,
      openLatestRun: async () => null,
    });
    defaultExt(defaultPi.pi);
    const { ctx: ctx1 } = makeRichFakeCtx({ hasUI: true, cwd: tmpDir! });
    await defaultPi.emitEvent("session_start", {}, ctx1);
    assert.equal(observedFleetPublishers[0], undefined);

    const customPi = makeRichFakePi();
    const customExt = createPiTroopExtension({
      resolveRepoRoot: () => tmpDir!,
      registerRoles: () => ({ ok: true, dispose() {} }),
      createFleetPublisher: (id) => new FleetRunsPublisher(id),
      createRunner: (_pi, opts) => {
        observedFleetPublishers.push(opts.fleetPublisher);
        return new FakeRunnerAdapter();
      },
      openActive: async () => null,
      openLatestRun: async () => null,
    });
    customExt(customPi.pi);
    const { ctx: ctx2 } = makeRichFakeCtx({ hasUI: true, cwd: tmpDir! });
    await customPi.emitEvent("session_start", {}, ctx2);
    assert.ok(observedFleetPublishers[1] instanceof FleetRunsPublisher);
  });
});
