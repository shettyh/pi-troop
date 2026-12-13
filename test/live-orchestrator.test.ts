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
  type PiTroopExtensionDeps,
  type TroopControllerLike,
} from "../extensions/index.ts";
import {
  TROOP_SUBCOMMAND_SPECS,
  formatAuditLogs,
  formatHelpText,
  formatStatusReport,
  parseTroopCommand,
  type TroopStatusSnapshotLike,
} from "../src/cli-format.ts";
import { resolveRunConfig } from "../src/config.ts";
import { TroopController } from "../src/controller.ts";
import {
  TROOP_MILESTONE_ENTRY_TYPE,
  TROOP_WAKEUP_MESSAGE_TYPE,
  type TroopMilestoneData,
  type TroopWakeupDetails,
} from "../src/extension/scrollback.ts";
import {
  buildFollowupContext,
  buildTroopOrchestratorContext,
} from "../src/extension/orchestrator-tools.ts";
import type {
  ApplyIntegrationResultLike,
  SteerTaskResultLike,
  TroopCompletionSummaryLike,
  TroopFollowupContextLike,
  UndoIntegrationResultLike,
} from "../src/extension/types.ts";
import { buildCleanGitEnv } from "../src/io.ts";
import { FakeRunnerAdapter } from "../src/runner/fake.ts";
import { FleetRunsPublisher } from "../src/runner/pi-subagents.ts";
import { getRunBridge } from "../src/bridge.ts";
import { readWorkerBinding } from "../src/bridge.ts";
import type {
  ProposalSpliceDiagnostics,
  ScoutDraft,
  SwarmRun,
  TaskInspection,
  TaskNode,
  TroopEvent,
} from "../src/types.ts";
import {
  loadGlobalConfig,
  saveGlobalConfig,
  saveProjectConfig,
} from "../src/user-config.ts";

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
    config: resolveRunConfig({ maxBudgetUsd: 5, maxTotalSpawns: 20 }),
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
      makeTask({ id: "t0", title: "Define contracts", status: "integrated" }),
      makeTask({
        id: "t1",
        title: "Build worker module",
        status: "running",
        leaseHeld: true,
        ownedPaths: ["src/worker.ts"],
      }),
      makeTask({
        id: "t2",
        title: "Write tests",
        status: "pending",
        dependsOn: ["t1"],
        ownedPaths: ["test/worker.test.ts"],
      }),
    ],
    blackboardCount: 1,
    contractsMarkdown: "# Contracts v1\nexport interface Api { ok: boolean; }",
    activeWorkers: 1,
    mergeQueueDepth: 0,
    ...overrides,
  };
}

function makeDraft(): ScoutDraft {
  return {
    swarmRecommendation: {
      recommended: true,
      rationale: "Independent modules with clear boundaries",
    },
    contractsMarkdown: "# Contracts v1\nexport interface Api { ok: boolean; }",
    tasks: [
      {
        id: "t0",
        title: "Define contracts",
        description: "Types",
        dependsOn: [],
        ownedPaths: ["src/types.ts"],
        acceptanceCriteria: ["Typechecks"],
      },
      {
        id: "t1",
        title: "Build worker module",
        description: "Impl",
        dependsOn: ["t0"],
        ownedPaths: ["src/worker.ts"],
        acceptanceCriteria: ["Tests pass"],
      },
    ],
    suggestedPerMergeVerifyCommands: ["npm test"],
    suggestedFinalVerifyCommands: ["npm run typecheck", "npm test"],
    assumptions: [],
    risks: [],
  };
}

function makeRichFakePi(opts?: {
  initialActiveTools?: string[];
  throwOnSetActiveTools?: boolean;
}) {
  const events = new Map<
    string,
    Array<(ev: unknown, ctx: ExtensionContext) => unknown>
  >();
  const busListeners = new Map<string, Set<(data: unknown) => void>>();
  const commands = new Map<
    string,
    {
      description?: string;
      getArgumentCompletions?: (prefix: string) => unknown;
      handler: (args: string, ctx: ExtensionCommandContext) => Promise<void>;
    }
  >();
  const tools = new Map<string, ToolDefinition<any, any, any>>();
  const entryRenderers = new Map<
    string,
    (entry: any, options: any, theme: any) => any
  >();
  const messageRenderers = new Map<
    string,
    (message: any, options: any, theme: any) => any
  >();
  const appendedEntries: Array<{ customType: string; data: unknown }> = [];
  const sentMessages: Array<{
    message: {
      customType: string;
      content: string;
      display: boolean;
      details?: unknown;
    };
    options?: { triggerTurn?: boolean; deliverAs?: string };
  }> = [];
  let activeTools: string[] = [
    ...(opts?.initialActiveTools ?? [
      "read",
      "bash",
      "powershell",
      "edit",
      "write",
      "grep",
      "find",
      "ls",
      "troop_inspect",
      "troop_steer",
      "troop_control",
    ]),
  ];
  const setActiveToolsCalls: string[][] = [];
  let getActiveToolsCount = 0;

  const pi = {
    on(name: string, handler: (ev: unknown, ctx: ExtensionContext) => unknown) {
      const list = events.get(name) ?? [];
      list.push(handler);
      events.set(name, list);
      return () => {
        const idx = list.indexOf(handler);
        if (idx >= 0) list.splice(idx, 1);
      };
    },
    registerCommand(name: string, opts: any) {
      commands.set(name, opts);
    },
    registerTool(tool: ToolDefinition<any, any, any>) {
      tools.set(tool.name, tool);
    },
    registerEntryRenderer(customType: string, renderer: any) {
      entryRenderers.set(customType, renderer);
    },
    registerMessageRenderer(customType: string, renderer: any) {
      messageRenderers.set(customType, renderer);
    },
    appendEntry(customType: string, data?: unknown) {
      appendedEntries.push({ customType, data });
    },
    sendMessage(message: any, options?: any) {
      sentMessages.push({ message, options });
    },
    getActiveTools() {
      getActiveToolsCount++;
      return [...activeTools];
    },
    setActiveTools(toolNames: string[]) {
      setActiveToolsCalls.push([...toolNames]);
      if (opts?.throwOnSetActiveTools) {
        throw new Error("setActiveTools failed");
      }
      activeTools = [...toolNames];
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

  async function fireEvent(name: string, ev: unknown, ctx: ExtensionContext) {
    let lastResult: unknown;
    for (const h of events.get(name) ?? []) {
      lastResult = await h(ev, ctx);
    }
    return lastResult;
  }

  return {
    pi,
    events,
    commands,
    tools,
    entryRenderers,
    messageRenderers,
    appendedEntries,
    sentMessages,
    getActiveTools: () => [...activeTools],
    getActiveToolsCount: () => getActiveToolsCount,
    setActiveToolsCalls,
    fireEvent,
  };
}

function makeFakeCtx(opts?: {
  hasUI?: boolean;
  cwd?: string;
  selects?: Array<string | undefined>;
  inputs?: Array<string | undefined>;
  confirms?: boolean[];
  availableModels?: Array<{ provider?: string; id: string } | string>;
}) {
  const notifications: Array<{ message: string; type?: string }> = [];
  const widgets: Array<{ key: string; content: unknown }> = [];
  const statuses: Array<{ key: string; text: string | undefined }> = [];
  const selectCalls: Array<{ title: string; options: string[] }> = [];
  const selectQueue = [...(opts?.selects ?? [])];
  const inputQueue = [...(opts?.inputs ?? [])];
  const confirmQueue = [...(opts?.confirms ?? [])];

  const ctx = {
    cwd: opts?.cwd ?? "/tmp/fake-repo",
    hasUI: opts?.hasUI ?? true,
    ...(opts?.availableModels !== undefined
      ? { modelRegistry: { getAvailable: () => opts.availableModels } }
      : {}),
    sessionManager: {
      getSessionId: () => "sess-live-1",
      getSessionFile: () => "/tmp/sess-live-1.jsonl",
    },
    ui: {
      notify(message: string, type?: string) {
        notifications.push({ message, type });
      },
      setWidget(key: string, content: unknown) {
        widgets.push({ key, content });
      },
      setStatus(key: string, text: string | undefined) {
        statuses.push({ key, text });
      },
      async select(title: string, options: string[]) {
        selectCalls.push({ title, options: [...options] });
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

  return { ctx, notifications, widgets, statuses, selectCalls };
}

function makeLiveController(
  initialSnap = makeSnapshot(),
  opts?: {
    applyImpl?: (
      mode: string,
      branchName?: string,
    ) => Promise<ApplyIntegrationResultLike>;
    undoImpl?: () => Promise<UndoIntegrationResultLike>;
    steerImpl?: (
      taskId: string,
      message: string,
    ) => Promise<SteerTaskResultLike>;
    completionSummary?: TroopCompletionSummaryLike;
    proposals?: ProposalSpliceDiagnostics[];
  },
) {
  let snap = initialSnap;
  const calls: Array<{ method: string; args: unknown[] }> = [];
  let onStateChange: ((s: TroopStatusSnapshotLike) => void) | undefined;

  const setState = (next: TroopStatusSnapshotLike, emit = true) => {
    snap = next;
    if (emit) {
      onStateChange?.(snap);
    }
  };

  const ctrl: TroopControllerLike = {
    getDraft: () => makeDraft(),
    async rescout(feedback) {
      calls.push({ method: "rescout", args: [feedback] });
      return makeDraft();
    },
    async approveAndFreeze(draft, overrides) {
      calls.push({ method: "approveAndFreeze", args: [draft, overrides] });
      snap = {
        ...snap,
        run: { ...snap.run, status: "running", contractVersion: 1 },
        contractsMarkdown: draft.contractsMarkdown,
      };
      return snap.run;
    },
    async waitUntilSettled() {
      calls.push({ method: "waitUntilSettled", args: [] });
      snap = { ...snap, run: { ...snap.run, status: "completed" } };
      onStateChange?.(snap);
      return snap.run;
    },
    async pause(pauseOpts) {
      calls.push({ method: "pause", args: [pauseOpts] });
      snap = {
        ...snap,
        run: {
          ...snap.run,
          status: "paused",
          pauseReason: pauseOpts?.reason ?? "user",
        },
      };
      return snap.run;
    },
    async resume(resumeOpts) {
      calls.push({ method: "resume", args: [resumeOpts] });
      snap = {
        ...snap,
        run: { ...snap.run, status: "running", pauseReason: undefined },
      };
      return snap.run;
    },
    async retryTask(taskId, retryOpts) {
      calls.push({ method: "retryTask", args: [taskId, retryOpts] });
    },
    async skipTask(taskId, skipOpts) {
      calls.push({ method: "skipTask", args: [taskId, skipOpts] });
    },
    async addTask(input) {
      calls.push({ method: "addTask", args: [input] });
      return makeTask({ id: input.id ?? "t99", title: input.title, status: "pending" });
    },
    async diagnose() {
      calls.push({ method: "diagnose", args: [] });
      return makeDraft();
    },
    async applyDiagnosis(draft) {
      calls.push({ method: "applyDiagnosis", args: [draft] });
      return [];
    },
    listProposals() {
      return opts?.proposals ?? [];
    },
    async approveProposal(proposalId, approveOpts) {
      calls.push({ method: "approveProposal", args: [proposalId, approveOpts] });
      const prop = opts?.proposals?.find((p) => p.proposal.id === proposalId)?.proposal ?? {
        id: proposalId,
        proposedByTaskId: "t1",
        proposedByAttempt: 1,
        title: "Follow-up task",
        description: "Desc",
        dependsOn: ["t1"],
        ownedPaths: ["src/extra.ts"],
        acceptanceCriteria: ["Passes"],
        rationale: "Needed",
        status: "approved" as const,
      };
      return {
        proposal: { ...prop, status: "approved" },
        task: makeTask({ id: "t-prop-1", title: prop.title, status: "pending" }),
      };
    },
    async rejectProposal(proposalId, reason) {
      calls.push({ method: "rejectProposal", args: [proposalId, reason] });
      return {
        id: proposalId,
        proposedByTaskId: "t1",
        proposedByAttempt: 1,
        title: "Follow-up task",
        description: "Desc",
        dependsOn: ["t1"],
        ownedPaths: ["src/extra.ts"],
        acceptanceCriteria: ["Passes"],
        rationale: "Needed",
        status: "rejected",
        rejectionReason: reason,
      };
    },
    listStaleTasksForAmendment: () => [],
    async draftAmendment() {
      throw new Error("not used");
    },
    async applyAmendment() {
      throw new Error("not used");
    },
    async steerTask(taskId, message) {
      calls.push({ method: "steerTask", args: [taskId, message] });
      if (opts?.steerImpl) return opts.steerImpl(taskId, message);
      return { mode: "live", taskId, message };
    },
    async diff(taskId) {
      calls.push({ method: "diff", args: [taskId] });
      return {
        stat: " src/worker.ts | 12 ++++++++++++\n 1 file changed, 12 insertions(+)",
        patch: "+export const live = true;",
        truncated: false,
      };
    },
    async apply(mode, branchName) {
      calls.push({ method: "apply", args: [mode, branchName] });
      if (opts?.applyImpl) return opts.applyImpl(mode, branchName);
      return {
        ok: true,
        mode,
        strategyUsed: mode === "auto" ? "ff" : mode,
        targetBranch: "main",
        preApplyHeadSha: "1111111111111111111111111111111111111111",
        appliedHeadSha: "abcdef1234567890abcdef1234567890abcdef12",
        headSha: "abcdef1234567890abcdef1234567890abcdef12",
        branchName: branchName ?? "main",
      };
    },
    async undo() {
      calls.push({ method: "undo", args: [] });
      if (opts?.undoImpl) return opts.undoImpl();
      return {
        ok: true,
        revertedFromSha: "abcdef1234567890abcdef1234567890abcdef12",
        restoredHeadSha: "1111111111111111111111111111111111111111",
        branchName: "main",
      };
    },
    async getCompletionSummary() {
      calls.push({ method: "getCompletionSummary", args: [] });
      if (opts?.completionSummary) return opts.completionSummary;
      return {
        runId: snap.run.id,
        goal: snap.run.goal,
        status: snap.run.status,
        pauseReason: snap.run.pauseReason,
        durationMs: 42_000,
        budget: snap.run.budget,
        counts: {
          total: snap.tasks.length,
          integrated: snap.tasks.filter((t) => t.status === "integrated").length,
          failed: snap.tasks.filter((t) => t.status === "failed").length,
          blocked: snap.tasks.filter((t) => t.status === "blocked").length,
          skipped: snap.tasks.filter((t) => t.status === "skipped").length,
        },
        tasks: snap.tasks.map((t) => ({
          id: t.id,
          title: t.title,
          status: t.status,
          ownedPaths: t.ownedPaths,
        })),
        diffStat: " src/worker.ts | 12 ++++++++++++",
        blackboardHighlights: [
          {
            kind: "decision",
            taskId: "t1",
            summary: "Used event-driven followUp wakeup",
          },
        ],
      };
    },
    async failRun(reason) {
      calls.push({ method: "failRun", args: [reason] });
      snap = { ...snap, run: { ...snap.run, status: "failed" } };
    },
    async abort() {
      calls.push({ method: "abort", args: [] });
      snap = { ...snap, run: { ...snap.run, status: "aborted" } };
    },
    async clean(cleanOpts) {
      calls.push({ method: "clean", args: [cleanOpts] });
    },
    getSnapshot: () => snap,
    inspectTask(taskId): TaskInspection {
      const task = snap.tasks.find((t) => t.id === taskId);
      if (!task) throw new Error(`Unknown task "${taskId}"`);
      return {
        runId: snap.run.id,
        task,
        blackboard: [],
        proposals: [],
      };
    },
    getRecentAuditEvents: () => [
      {
        schemaVersion: 1,
        timestamp: "2026-12-12T12:00:00Z",
        runId: snap.run.id,
        type: "run_created",
        goal: snap.run.goal,
        baseCommit: snap.run.baseCommit,
      },
    ],
    getLastDiagnostic: () => snap.lastDiagnostic,
    async shutdown() {
      calls.push({ method: "shutdown", args: [] });
    },
  };

  return {
    ctrl,
    calls,
    bindCallbacks(cb?: (s: TroopStatusSnapshotLike) => void) {
      onStateChange = cb;
    },
    setState,
  };
}

describe("Live Pi Orchestrator UX & Controller-Level Completion", () => {
  let savedSubagentChild: string | undefined;

  beforeEach(() => {
    savedSubagentChild = process.env.PI_SUBAGENT_CHILD;
    delete process.env.PI_SUBAGENT_CHILD;
  });

  afterEach(() => {
    if (savedSubagentChild !== undefined) {
      process.env.PI_SUBAGENT_CHILD = savedSubagentChild;
    } else {
      delete process.env.PI_SUBAGENT_CHILD;
    }
  });

  it("auto-applies, cleans, emits scrollback milestones, and triggers interactive wakeup on --plan and paused-then-resumed runs with strict idempotency", async () => {
    const rich = makeRichFakePi();
    const fake = makeLiveController(
      makeSnapshot({ run: makeRun({ status: "contract_review" }) }),
    );

    const deps: Partial<PiTroopExtensionDeps> = {
      resolveRepoRoot: () => "/tmp/fake-repo",
      registerRoles: () => ({ ok: true, dispose() {} }),
      createFleetPublisher: (sid) => new FleetRunsPublisher(sid),
      createRunner: () => new FakeRunnerAdapter(),
      openActive: async () => null,
      openLatestRun: async () => null,
      startScout: async (_goal, opts) => {
        fake.bindCallbacks(opts.onStateChange);
        return { controller: fake.ctrl, draft: makeDraft() };
      },
    };

    createPiTroopExtension(deps)(rich.pi);

    // 1. Start via `/troop "<goal>" --plan` and approve in review gate (returns immediately without blocking)
    const ui = makeFakeCtx({
      hasUI: true,
      selects: ["Approve & run"],
    });
    await rich.commands
      .get("troop")!
      .handler('"Add live orchestrator UX" --plan', ui.ctx);

    assert.equal(
      fake.calls.some((c) => c.method === "waitUntilSettled"),
      false,
    );
    assert.ok(
      rich.appendedEntries.some(
        (e) =>
          e.customType === TROOP_MILESTONE_ENTRY_TYPE &&
          (e.data as TroopMilestoneData).kind === "plan_started",
      ),
    );

    // 2. Task integrates -> durable scrollback milestone emitted, NO toast spam!
    fake.setState(
      makeSnapshot({
        run: makeRun({ status: "running" }),
        tasks: [
          makeTask({ id: "t0", title: "Define contracts", status: "integrated" }),
          makeTask({ id: "t1", title: "Build worker module", status: "integrated" }),
          makeTask({ id: "t2", title: "Write tests", status: "running" }),
        ],
      }),
    );
    assert.ok(
      rich.appendedEntries.some(
        (e) =>
          e.customType === TROOP_MILESTONE_ENTRY_TYPE &&
          (e.data as TroopMilestoneData).kind === "task_integrated" &&
          (e.data as TroopMilestoneData).taskId === "t1" &&
          /(2\/3)/.test((e.data as TroopMilestoneData).title),
      ),
    );
    assert.equal(
      ui.notifications.some((n) => /Integrated task/.test(n.message)),
      false,
    );

    // 3. Pause checkpoint (budget_exceeded) -> emits pause milestone & interactive followUp wakeup (NO auto-apply yet!)
    fake.setState(
      makeSnapshot({
        run: makeRun({ status: "paused", pauseReason: "budget_exceeded" }),
      }),
    );
    // Repeat identical paused snapshot -> must NOT duplicate milestone or wakeup
    fake.setState(
      makeSnapshot({
        run: makeRun({ status: "paused", pauseReason: "budget_exceeded" }),
      }),
    );
    await new Promise((r) => setTimeout(r, 15));

    assert.equal(
      fake.calls.some((c) => c.method === "apply"),
      false,
    );
    const pauseMilestones = rich.appendedEntries.filter(
      (e) => (e.data as TroopMilestoneData).kind === "pause_checkpoint",
    );
    assert.equal(pauseMilestones.length, 1);
    const pauseWakeups = rich.sentMessages.filter(
      (m) =>
        m.message.customType === TROOP_WAKEUP_MESSAGE_TYPE &&
        (m.message.details as TroopWakeupDetails).status === "paused",
    );
    assert.equal(pauseWakeups.length, 1);
    assert.deepEqual(pauseWakeups[0].options, {
      triggerTurn: true,
      deliverAs: "followUp",
    });

    // 4. Resume, enter verifying_final, then complete (fire completed TWICE to verify idempotency!)
    await rich.commands.get("troop")!.handler("resume --max-budget 15", ui.ctx);
    fake.setState(
      makeSnapshot({
        run: makeRun({ status: "verifying_final" }),
        tasks: [
          makeTask({ id: "t0", status: "integrated" }),
          makeTask({ id: "t1", status: "integrated" }),
          makeTask({ id: "t2", status: "integrated" }),
        ],
      }),
    );
    assert.ok(
      rich.appendedEntries.some(
        (e) => (e.data as TroopMilestoneData).kind === "final_verify_started",
      ),
    );

    const completedSnap = makeSnapshot({
      run: makeRun({ status: "completed" }),
      tasks: [
        makeTask({ id: "t0", status: "integrated" }),
        makeTask({ id: "t1", status: "integrated" }),
        makeTask({ id: "t2", status: "integrated" }),
      ],
    });
    fake.setState(completedSnap);
    fake.setState(completedSnap);
    await new Promise((r) => setTimeout(r, 20));

    // Exactly ONE apply("auto") + ONE clean({ deleteBranches: true }) + ONE completed wakeup!
    const applyCalls = fake.calls.filter((c) => c.method === "apply");
    const cleanCalls = fake.calls.filter((c) => c.method === "clean");
    assert.equal(applyCalls.length, 1);
    assert.deepEqual(applyCalls[0].args, ["auto", undefined]);
    assert.equal(cleanCalls.length, 1);
    assert.deepEqual(cleanCalls[0].args, [{ deleteBranches: true }]);

    const completedWakeups = rich.sentMessages.filter(
      (m) =>
        m.message.customType === TROOP_WAKEUP_MESSAGE_TYPE &&
        (m.message.details as TroopWakeupDetails).status === "completed",
    );
    assert.equal(completedWakeups.length, 1);
    assert.equal(completedWakeups[0].options?.triggerTurn, true);
    assert.equal(completedWakeups[0].options?.deliverAs, "followUp");
    assert.match(completedWakeups[0].message.content, /\/troop undo/);
    assert.match(completedWakeups[0].message.content, /src\/worker\.ts/);
    assert.match(completedWakeups[0].message.content, /INSTRUCTION:/);
  });

  it("handles fallback review branch landing cleanly and falls back to apply('ff') if controller rejects 'auto'", async () => {
    // 1. Fallback review branch (dirty tree / merge conflict): does NOT call clean
    const rich1 = makeRichFakePi();
    const fake1 = makeLiveController(
      makeSnapshot({ run: makeRun({ status: "contract_review" }) }),
      {
        applyImpl: async () => ({
          ok: true,
          mode: "auto",
          strategyUsed: "branch",
          branchName: "troop/result-20261212-120000-live01",
          fallbackReason: "working tree has uncommitted changes",
          appliedHeadSha: "9999999999999999999999999999999999999999",
        }),
      },
    );
    createPiTroopExtension({
      resolveRepoRoot: () => "/tmp/fake-repo",
      registerRoles: () => ({ ok: true, dispose() {} }),
      createFleetPublisher: (sid) => new FleetRunsPublisher(sid),
      createRunner: () => new FakeRunnerAdapter(),
      openActive: async () => null,
      openLatestRun: async () => null,
      startScout: async (_g, opts) => {
        fake1.bindCallbacks(opts.onStateChange);
        return { controller: fake1.ctrl, draft: makeDraft() };
      },
    })(rich1.pi);

    const ui1 = makeFakeCtx({ hasUI: true });
    await rich1.commands.get("troop")!.handler('"Ship feature"', ui1.ctx);
    await new Promise((r) => setImmediate(r));
    assert.equal(
      fake1.calls.some((c) => c.method === "clean"),
      false,
    );
    assert.ok(
      rich1.appendedEntries.some(
        (e) =>
          (e.data as TroopMilestoneData).kind === "completed_branch" &&
          /troop\/result-/.test((e.data as TroopMilestoneData).title),
      ),
    );
    assert.match(
      rich1.sentMessages[0].message.content,
      /SAVED ON REVIEW BRANCH troop\/result-/,
    );

    // 2. Mock controller rejecting "auto" falls back cleanly to "ff"
    const rich2 = makeRichFakePi();
    const fake2 = makeLiveController(
      makeSnapshot({ run: makeRun({ status: "contract_review" }) }),
      {
        applyImpl: async (mode) => {
          if (mode === "auto") {
            return {
              ok: false,
              mode: "auto",
              error: 'Unsupported apply mode "auto"',
            };
          }
          return {
            ok: true,
            mode: "ff",
            headSha: "5555555555555555555555555555555555555555",
          };
        },
      },
    );
    createPiTroopExtension({
      resolveRepoRoot: () => "/tmp/fake-repo",
      registerRoles: () => ({ ok: true, dispose() {} }),
      createFleetPublisher: (sid) => new FleetRunsPublisher(sid),
      createRunner: () => new FakeRunnerAdapter(),
      openActive: async () => null,
      openLatestRun: async () => null,
      startScout: async (_g, opts) => {
        fake2.bindCallbacks(opts.onStateChange);
        return { controller: fake2.ctrl, draft: makeDraft() };
      },
    })(rich2.pi);

    const ui2 = makeFakeCtx({ hasUI: true });
    await rich2.commands.get("troop")!.handler('"Legacy controller"', ui2.ctx);
    await new Promise((r) => setImmediate(r));
    const modes = fake2.calls
      .filter((c) => c.method === "apply")
      .map((c) => c.args[0]);
    assert.deepEqual(modes, ["auto", "ff"]);
    assert.equal(
      fake2.calls.some((c) => c.method === "clean"),
      true,
    );
  });

  it("enforces headless safety (never triggers LLM wakeup when !ctx.hasUI) and PI_SUBAGENT_CHILD guard", async () => {
    // 1. Headless mode: auto-applies cleanly, emits milestones, NEVER calls pi.sendMessage
    const rich = makeRichFakePi();
    const fake = makeLiveController(
      makeSnapshot({ run: makeRun({ status: "contract_review" }) }),
    );
    createPiTroopExtension({
      resolveRepoRoot: () => "/tmp/fake-repo",
      registerRoles: () => ({ ok: true, dispose() {} }),
      createFleetPublisher: (sid) => new FleetRunsPublisher(sid),
      createRunner: () => new FakeRunnerAdapter(),
      openActive: async () => null,
      openLatestRun: async () => null,
      startScout: async (_g, opts) => {
        fake.bindCallbacks(opts.onStateChange);
        return { controller: fake.ctrl, draft: makeDraft() };
      },
    })(rich.pi);

    const headless = makeFakeCtx({ hasUI: false });
    await rich.commands.get("troop")!.handler('"Headless wave"', headless.ctx);
    assert.equal(
      fake.calls.filter((c) => c.method === "apply").length,
      1,
    );
    assert.equal(rich.sentMessages.length, 0);

    // Pause checkpoint in headless mode also NEVER triggers sendMessage
    fake.setState(
      makeSnapshot({
        run: makeRun({
          id: "20261212-120100-headless2",
          status: "paused",
          pauseReason: "task_failed",
        }),
      }),
    );
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(rich.sentMessages.length, 0);

    // 2. PI_SUBAGENT_CHILD === "1" registers ZERO tools, hooks, renderers, or commands
    process.env.PI_SUBAGENT_CHILD = "1";
    const childPi = makeRichFakePi();
    createPiTroopExtension()(childPi.pi);
    assert.equal(childPi.tools.size, 0);
    assert.equal(childPi.commands.size, 0);
    assert.equal(childPi.entryRenderers.size, 0);
    assert.equal(childPi.messageRenderers.size, 0);
    assert.equal(childPi.events.size, 0);
  });

  it("renders durable milestone and wakeup cards cleanly without external pi-tui runtime deps", () => {
    const rich = makeRichFakePi();
    createPiTroopExtension()(rich.pi);

    const entryRenderer = rich.entryRenderers.get(TROOP_MILESTONE_ENTRY_TYPE);
    const msgRenderer = rich.messageRenderers.get(TROOP_WAKEUP_MESSAGE_TYPE);
    assert.ok(entryRenderer);
    assert.ok(msgRenderer);

    const fakeTheme = {
      fg: (_token: string, text: string) => text,
      bold: (text: string) => text,
    };

    const milestoneComp = entryRenderer(
      {
        data: {
          runId: "r1",
          kind: "completed_landed",
          title: "Completed & landed on main (11111111..22222222)",
          detail: "Strategy: ff · run /troop undo to revert",
          timestamp: "2026-12-12T12:00:00Z",
        } satisfies TroopMilestoneData,
      },
      { expanded: false },
      fakeTheme,
    );
    assert.ok(milestoneComp);
    const mLines = milestoneComp.render(80);
    assert.ok(mLines.length >= 1);
    assert.match(mLines[0], /\[troop\].*Completed & landed/);

    const wakeupComp = msgRenderer(
      {
        customType: TROOP_WAKEUP_MESSAGE_TYPE,
        content: "RAW PROMPT THAT MUST NOT DUMP",
        display: true,
        details: {
          runId: "r1",
          goal: "Ship feature",
          status: "completed",
          integratedCount: 3,
          totalTasks: 3,
          failedCount: 0,
          landing: {
            runId: "r1",
            status: "applied",
            targetBranch: "main",
          },
        } satisfies TroopWakeupDetails,
      },
      { expanded: false },
      fakeTheme,
    );
    assert.ok(wakeupComp);
    const wLines = wakeupComp.render(80);
    assert.equal(wLines.length, 1);
    assert.match(wLines[0], /Run r1 completed \(3\/3\)/);
    assert.doesNotMatch(wLines[0], /RAW PROMPT/);
  });

  it("injects ephemeral live context + workspace guardrail in before_agent_start and returns undefined when idle", async () => {
    const rich = makeRichFakePi();
    const fake = makeLiveController(
      makeSnapshot({ run: makeRun({ status: "running" }) }),
    );
    let currentCtrl: TroopControllerLike | null = null;

    createPiTroopExtension({
      resolveRepoRoot: () => "/tmp/fake-repo",
      registerRoles: () => ({ ok: true, dispose() {} }),
      createFleetPublisher: (sid) => new FleetRunsPublisher(sid),
      createRunner: () => new FakeRunnerAdapter(),
      openActive: async (opts) => {
        if (!currentCtrl) return null;
        fake.bindCallbacks(opts.onStateChange);
        return currentCtrl;
      },
      openLatestRun: async () => null,
    })(rich.pi);

    const ui = makeFakeCtx({ hasUI: true });

    // 1. Idle -> returns undefined (zero overhead)
    const idleResult = await rich.fireEvent(
      "before_agent_start",
      {
        type: "before_agent_start",
        messageType: "user",
        prompt: "hello",
        systemPrompt: "BASE_SYSTEM_PROMPT",
      },
      ui.ctx,
    );
    assert.equal(idleResult, undefined);

    // 2. Active running swarm -> appends context + workspace edit guardrail to existing systemPrompt
    currentCtrl = fake.ctrl;
    await rich.fireEvent(
      "session_start",
      { type: "session_start", reason: "startup" },
      ui.ctx,
    );
    const activeResult = (await rich.fireEvent(
      "before_agent_start",
      {
        type: "before_agent_start",
        messageType: "user",
        prompt: "how is it going?",
        systemPrompt: "BASE_SYSTEM_PROMPT",
      },
      ui.ctx,
    )) as { systemPrompt?: string } | undefined;

    assert.ok(activeResult?.systemPrompt);
    assert.ok(activeResult.systemPrompt.startsWith("BASE_SYSTEM_PROMPT\n\n"));
    assert.match(
      activeResult.systemPrompt,
      /\[PI-TROOP LIVE ORCHESTRATOR CONTEXT\]/,
    );
    assert.match(
      activeResult.systemPrompt,
      /WORKSPACE SAFETY GUARDRAIL.*Do NOT directly edit/i,
    );

    // 3. After /troop stop -> returns undefined again
    await rich.commands.get("troop")!.handler("stop", ui.ctx);
    const stoppedResult = await rich.fireEvent(
      "before_agent_start",
      {
        type: "before_agent_start",
        messageType: "user",
        prompt: "normal chat",
        systemPrompt: "BASE_SYSTEM_PROMPT",
      },
      ui.ctx,
    );
    assert.equal(stoppedResult, undefined);
  });

  it("executes troop_inspect, troop_steer (live, delegation retry_with_note, retry_task auto-resume, followup), and troop_control end-to-end", async () => {
    const rich = makeRichFakePi();
    const fake = makeLiveController(
      makeSnapshot({
        run: makeRun({ status: "paused", pauseReason: "task_failed" }),
        tasks: [
          makeTask({ id: "t0", status: "integrated" }),
          makeTask({
            id: "t1",
            title: "Build worker module",
            status: "failed",
            attempts: [
              {
                attempt: 1,
                startedAt: "2026-12-12T12:00:00Z",
                endedAt: "2026-12-12T12:00:30Z",
                outcome: "verify_cmd_failed",
                baseIntegrationSha: "1111111111111111111111111111111111111111",
                attemptBaseSha: "1111111111111111111111111111111111111111",
                summary: "Type error in src/worker.ts:42",
                contractVersion: 1,
              },
            ],
          }),
        ],
      }),
      {
        steerImpl: async (taskId, message) => ({
          mode: "retry_with_note",
          taskId,
          message,
        }),
      },
    );

    let followupGoal = "";
    const followupFake = makeLiveController(
      makeSnapshot({
        run: makeRun({
          id: "20261212-121000-follow2",
          status: "contract_review",
        }),
      }),
    );

    createPiTroopExtension({
      resolveRepoRoot: () => "/tmp/fake-repo",
      registerRoles: () => ({ ok: true, dispose() {} }),
      createFleetPublisher: (sid) => new FleetRunsPublisher(sid),
      createRunner: () => new FakeRunnerAdapter(),
      openActive: async (opts) => {
        fake.bindCallbacks(opts.onStateChange);
        return fake.ctrl;
      },
      openLatestRun: async () => fake.ctrl,
      startScout: async (goal, opts) => {
        followupGoal = goal;
        followupFake.bindCallbacks(opts.onStateChange);
        return { controller: followupFake.ctrl, draft: makeDraft() };
      },
    })(rich.pi);

    const inspectTool = rich.tools.get("troop_inspect")!;
    const steerTool = rich.tools.get("troop_steer")!;
    const controlTool = rich.tools.get("troop_control")!;
    assert.ok(inspectTool && steerTool && controlTool);
    assert.ok(inspectTool.promptSnippet);
    assert.ok(steerTool.promptSnippet);
    assert.ok(controlTool.promptSnippet);

    const ui = makeFakeCtx({ hasUI: true });
    const toolCtx = ui.ctx as any;

    // 1. troop_inspect: status, task, diff, logs, contracts
    const stRes = await inspectTool.execute("c1", { action: "status" }, undefined, undefined, toolCtx);
    assert.match((stRes.content[0] as any).text, /Type error in src\/worker\.ts:42/);

    const tkRes = await inspectTool.execute("c2", { action: "task", taskId: "t1" }, undefined, undefined, toolCtx);
    assert.match((tkRes.content[0] as any).text, /Task t1 \[failed\]/);

    const dfRes = await inspectTool.execute("c3", { action: "diff" }, undefined, undefined, toolCtx);
    assert.match((dfRes.content[0] as any).text, /src\/worker\.ts/);

    const lgRes = await inspectTool.execute("c4", { action: "logs", limit: 5 }, undefined, undefined, toolCtx);
    assert.match((lgRes.content[0] as any).text, /run_created/);

    const ctRes = await inspectTool.execute("c5", { action: "contracts" }, undefined, undefined, toolCtx);
    assert.match((ctRes.content[0] as any).text, /export interface Api/);

    // 2. troop_steer: retry_task passes hint AND auto-resumes paused(task_failed) run!
    const retryRes = await steerTool.execute(
      "c6",
      {
        action: "retry_task",
        taskId: "t1",
        message: "Use strict null check on line 42",
      },
      undefined,
      undefined,
      toolCtx,
    );
    assert.match((retryRes.content[0] as any).text, /auto-resumed/);
    assert.deepEqual(
      fake.calls.find((c) => c.method === "retryTask")?.args,
      ["t1", { hint: "Use strict null check on line 42" }],
    );
    assert.ok(fake.calls.some((c) => c.method === "resume"));

    // 3. troop_steer: steer_task reports delegation fallback mode clearly
    const steerRes = await steerTool.execute(
      "c7",
      {
        action: "steer_task",
        taskId: "t1",
        message: "Also export helper",
      },
      undefined,
      undefined,
      toolCtx,
    );
    assert.match(
      (steerRes.content[0] as any).text,
      /retry with steering note \(delegation fallback\)/,
    );

    // 4. troop_control: pause, resume with raised budget, skip_task, approve/reject proposal, apply, undo
    await controlTool.execute("c8", { action: "pause", stopActive: true }, undefined, undefined, toolCtx);
    await controlTool.execute("c9", { action: "resume", maxBudgetUsd: 15 }, undefined, undefined, toolCtx);
    assert.deepEqual(
      fake.calls.filter((c) => c.method === "resume").pop()?.args,
      [{ maxBudgetUsd: 15 }],
    );

    await controlTool.execute(
      "c10",
      { action: "skip_task", taskId: "t1", unblockDependents: true },
      undefined,
      undefined,
      toolCtx,
    );
    assert.deepEqual(
      fake.calls.find((c) => c.method === "skipTask")?.args,
      ["t1", { unblockDependents: true }],
    );

    await controlTool.execute(
      "c11",
      { action: "approve_proposal", proposalId: "prop-1" },
      undefined,
      undefined,
      toolCtx,
    );
    await controlTool.execute(
      "c12",
      { action: "reject_proposal", proposalId: "prop-2", reason: "out of scope" },
      undefined,
      undefined,
      toolCtx,
    );

    const applyRes = await controlTool.execute("c13", { action: "apply" }, undefined, undefined, toolCtx);
    assert.match((applyRes.content[0] as any).text, /Applied swarm changes via ff/);

    const undoRes = await controlTool.execute("c14", { action: "undo" }, undefined, undefined, toolCtx);
    assert.match((undoRes.content[0] as any).text, /Reverted swarm wave/);
    assert.ok(
      rich.appendedEntries.some(
        (e) => (e.data as TroopMilestoneData).kind === "run_undone",
      ),
    );

    // 5. troop_steer: followup after run completes carries forward prior goal context
    fake.setState(makeSnapshot({ run: makeRun({ status: "completed" }) }), false);
    const fupRes = await steerTool.execute(
      "c15",
      { action: "followup", message: "Add integration tests for undo" },
      undefined,
      undefined,
      toolCtx,
    );
    assert.match(followupGoal, /Follow-up to "Add live orchestrator UX": Add integration tests for undo/);
    assert.match((fupRes.content[0] as any).text, /Started follow-up swarm run/);

    // 6. troop_control: stop --force aborts & cleans
    await controlTool.execute("c16", { action: "stop", force: true }, undefined, undefined, toolCtx);
    assert.ok(followupFake.calls.some((c) => c.method === "abort"));
    assert.ok(followupFake.calls.some((c) => c.method === "clean"));
  });

  it("parses slimmed primary CLI commands, --plan, --flag=value, undo, stop/exit, bare /troop hub, and formats inline failure reasons + undo/apply audit logs", async () => {
    // 1. Primary specs + help vs help --all
    assert.deepEqual(
      TROOP_SUBCOMMAND_SPECS.map((s) => s.name).sort(),
      ["configure", "diff", "help", "status", "stop", "undo"],
    );
    assert.match(formatHelpText(), /\/troop undo/);
    assert.match(formatHelpText(), /\/troop stop/);
    assert.match(formatHelpText(), /\/troop help --all/);
    assert.match(formatHelpText({ all: true }), /\/troop approve/);
    assert.match(formatHelpText({ all: true }), /Removed:.*proposals/);

    // 2. Parser additions
    assert.deepEqual(parseTroopCommand("undo"), { kind: "undo" });
    assert.equal(parseTroopCommand("undo extra").kind, "error");
    assert.deepEqual(parseTroopCommand("stop"), { kind: "stop", force: false });
    assert.deepEqual(parseTroopCommand("stop --force"), { kind: "stop", force: true });
    assert.deepEqual(parseTroopCommand("exit -f"), { kind: "stop", force: true });
    assert.equal(parseTroopCommand("stop --bogus").kind, "error");
    assert.deepEqual(parseTroopCommand("help --all"), { kind: "help", all: true });
    assert.deepEqual(
      parseTroopCommand('"Build API" --plan --concurrency=4 --max-budget=12.5 --profile=thorough'),
      {
        kind: "plan",
        goal: "Build API",
        configOverrides: {
          maxConcurrency: 4,
          maxBudgetUsd: 12.5,
          profile: "thorough",
        },
      },
    );
    assert.deepEqual(
      parseTroopCommand('run --plan "Careful refactor" --no-apply'),
      {
        kind: "plan",
        goal: "Careful refactor",
        configOverrides: { autoApply: false },
      },
    );

    // 3. Inline failure reasons in formatStatusReport() for failed & blocked tasks
    const statusText = formatStatusReport(
      makeSnapshot({
        run: makeRun({ status: "paused", pauseReason: "task_failed" }),
        tasks: [
          makeTask({
            id: "t1",
            title: "Compile module",
            status: "failed",
            attempts: [
              {
                attempt: 1,
                startedAt: "2026-12-12T12:00:00Z",
                endedAt: "2026-12-12T12:00:10Z",
                outcome: "verify_cmd_failed",
                baseIntegrationSha: "1111111111111111111111111111111111111111",
                attemptBaseSha: "1111111111111111111111111111111111111111",
                summary: "tsc exited 2: TS2322 type mismatch",
                contractVersion: 1,
              },
            ],
          }),
          makeTask({
            id: "t2",
            title: "Downstream tests",
            status: "blocked",
            dependsOn: ["t1"],
          }),
        ],
      }),
    );
    assert.match(statusText, /t1 \[failed\].*\| reason: tsc exited 2: TS2322 type mismatch/);
    assert.match(statusText, /t2 \[blocked\].*\| reason: blocked by t1 \(failed\)/);

    // 4. Audit logs format run_applied and run_undone cleanly
    const auditLogs = formatAuditLogs([
      {
        schemaVersion: 1,
        timestamp: "2026-12-12T12:05:00Z",
        runId: "r1",
        type: "run_applied",
        mode: "auto",
        strategyUsed: "merge",
        targetBranch: "main",
        preApplyHeadSha: "1111111111111111",
        appliedHeadSha: "2222222222222222",
      } as unknown as TroopEvent,
      {
        schemaVersion: 1,
        timestamp: "2026-12-12T12:06:00Z",
        runId: "r1",
        type: "run_undone",
        revertedFromSha: "2222222222222222",
        restoredHeadSha: "1111111111111111",
        branchName: "main",
      } as unknown as TroopEvent,
    ]);
    assert.match(auditLogs, /run_applied.*merge -> main \(11111111\.\.22222222\)/);
    assert.match(auditLogs, /run_undone.*22222222 -> 11111111 on main/);

    // 5. Bare /troop opens contextual TUI hub when a run exists, and shows help when idle or headless
    const rich = makeRichFakePi();
    const fake = makeLiveController(
      makeSnapshot({ run: makeRun({ status: "running" }) }),
    );
    let hasRun = false;
    createPiTroopExtension({
      resolveRepoRoot: () => "/tmp/fake-repo",
      registerRoles: () => ({ ok: true, dispose() {} }),
      createFleetPublisher: (sid) => new FleetRunsPublisher(sid),
      createRunner: () => new FakeRunnerAdapter(),
      openActive: async () => (hasRun ? fake.ctrl : null),
      openLatestRun: async () => null,
    })(rich.pi);

    const idleCtx = makeFakeCtx({ hasUI: true });
    await rich.commands.get("troop")!.handler("", idleCtx.ctx);
    assert.equal(idleCtx.selectCalls.length, 0);
    assert.ok(idleCtx.notifications.some((n) => /Primary commands:/.test(n.message)));

    hasRun = true;
    const hubCtx = makeFakeCtx({ hasUI: true, selects: ["Status"] });
    await rich.commands.get("troop")!.handler("", hubCtx.ctx);
    assert.equal(hubCtx.selectCalls.length, 1);
    assert.ok(hubCtx.selectCalls[0].options.includes("Status"));
    assert.ok(hubCtx.selectCalls[0].options.includes("Pause"));
    assert.ok(hubCtx.selectCalls[0].options.includes("Stop"));
    assert.ok(
      hubCtx.notifications.some((n) => /Add live orchestrator UX/.test(n.message)),
    );

    // /troop undo failure shows manualCommand clearly
    const undoFailPi = makeRichFakePi();
    const undoFailCtrl = makeLiveController(
      makeSnapshot({ run: makeRun({ status: "completed" }) }),
      {
        undoImpl: async () => ({
          ok: false,
          error: "HEAD moved since apply",
          manualCommand: "git revert 11111111..22222222",
        }),
      },
    );
    createPiTroopExtension({
      resolveRepoRoot: () => "/tmp/fake-repo",
      registerRoles: () => ({ ok: true, dispose() {} }),
      createFleetPublisher: (sid) => new FleetRunsPublisher(sid),
      createRunner: () => new FakeRunnerAdapter(),
      openActive: async () => null,
      openLatestRun: async () => undoFailCtrl.ctrl,
    })(undoFailPi.pi);
    const undoCtx = makeFakeCtx({ hasUI: true });
    await undoFailPi.commands.get("troop")!.handler("undo", undoCtx.ctx);
    assert.ok(
      undoCtx.notifications.some(
        (n) =>
          n.type === "warning" &&
          /HEAD moved since apply/.test(n.message) &&
          /git revert 11111111\.\.22222222/.test(n.message),
      ),
    );
  });

  it("fixes configure-ui.ts regressions: empty Enter keeps curModel and canceling thinking picker still saves chosen model", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-troop-cfgfix-"));
    try {
      const homeDir = path.join(tmp, "home");
      const repoRoot = path.join(tmp, "repo");
      fs.mkdirSync(repoRoot, { recursive: true });
      const userConfigOpts = { homeDir, env: {} };

      // Seed an existing worker model
      saveGlobalConfig(
        {
          roleModels: {
            "troop-worker": {
              model: "anthropic/claude-sonnet-4",
              thinking: "medium",
            },
          },
        },
        userConfigOpts,
      );
      // Also ensure project config exists so trust check is exercised in followup separately
      saveProjectConfig(repoRoot, {});

      const rich = makeRichFakePi();
      createPiTroopExtension({
        resolveRepoRoot: () => repoRoot,
        registerRoles: () => ({ ok: false, dispose() {} }),
        createFleetPublisher: (sid) => new FleetRunsPublisher(sid),
        createRunner: () => new FakeRunnerAdapter(),
        userConfigOpts,
      })(rich.pi);

      // Bug (a): Custom model string with empty Enter ("") keeps existing model
      const ctxEmptyEnter = makeFakeCtx({
        hasUI: true,
        cwd: repoRoot,
        selects: [
          "Model: scout=inherit, worker=anthropic/claude-sonnet-4:medium, verifier=inherit",
          "[Customize scout / worker / verifier roles]",
          "worker: anthropic/claude-sonnet-4:medium",
          "Custom model string...",
          "Back",
          "Done",
        ],
        inputs: [""],
      });
      await rich.commands.get("troop")!.handler("configure", ctxEmptyEnter.ctx);
      assert.deepEqual(
        loadGlobalConfig(userConfigOpts).roleModels?.["troop-worker"],
        { model: "anthropic/claude-sonnet-4", thinking: "medium" },
      );

      // Bug (b): Picking a new model saves immediately (no separate thinking picker to cancel)
      const ctxPickModel = makeFakeCtx({
        hasUI: true,
        cwd: repoRoot,
        availableModels: [{ provider: "openai", id: "gpt-5" }],
        selects: [
          "Model: scout=inherit, worker=anthropic/claude-sonnet-4:medium, verifier=inherit",
          "[Customize scout / worker / verifier roles]",
          "worker: anthropic/claude-sonnet-4:medium",
          "openai/gpt-5",
          "Back",
          "Done",
        ],
      });
      await rich.commands
        .get("troop")!
        .handler("configure", ctxPickModel.ctx);
      assert.deepEqual(
        loadGlobalConfig(userConfigOpts).roleModels?.["troop-worker"],
        { model: "openai/gpt-5" },
      );
      assert.ok(
        ctxPickModel.notifications.some((n) =>
          /Updated worker model = openai\/gpt-5/.test(n.message),
        ),
      );
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("keeps interactive /troop \"<goal>\" non-blocking while swarm runs, blocks in headless mode, and hydrates persisted appliedHeadSha across /reload", async () => {
    // 1. Interactive mode returns IMMEDIATELY even while waitUntilSettled() is pending
    let releaseSettled!: () => void;
    const settledGate = new Promise<void>((r) => {
      releaseSettled = r;
    });
    const rich = makeRichFakePi();
    const fake = makeLiveController(
      makeSnapshot({ run: makeRun({ status: "contract_review" }) }),
    );
    fake.ctrl.waitUntilSettled = async () => {
      fake.calls.push({ method: "waitUntilSettled", args: [] });
      await settledGate;
      const doneSnap = makeSnapshot({ run: makeRun({ status: "completed" }) });
      fake.setState(doneSnap);
      return doneSnap.run;
    };

    createPiTroopExtension({
      resolveRepoRoot: () => "/tmp/fake-repo",
      registerRoles: () => ({ ok: true, dispose() {} }),
      createFleetPublisher: (sid) => new FleetRunsPublisher(sid),
      createRunner: () => new FakeRunnerAdapter(),
      openActive: async () => null,
      openLatestRun: async () => null,
      startScout: async (_g, opts) => {
        fake.bindCallbacks(opts.onStateChange);
        return { controller: fake.ctrl, draft: makeDraft() };
      },
    })(rich.pi);

    const ui = makeFakeCtx({ hasUI: true });
    // This MUST resolve immediately without waiting for settledGate!
    await rich.commands.get("troop")!.handler('"Non-blocking wave"', ui.ctx);
    assert.equal(fake.ctrl.getSnapshot().run.status, "running");

    // While running, user can steer or inspect immediately!
    const steerTool = rich.tools.get("troop_steer")!;
    const steerRes = await steerTool.execute(
      "live-steer-1",
      { action: "steer_task", taskId: "t1", message: "Keep function pure" },
      undefined,
      undefined,
      ui.ctx as any,
    );
    assert.match((steerRes.content[0] as any).text, /Task t1/);

    // Release swarm completion -> auto-apply + wakeup fire automatically
    releaseSettled();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(fake.calls.filter((c) => c.method === "apply").length, 1);
    assert.equal(rich.sentMessages.length, 1);

    // 2. Hydrating persisted appliedHeadSha across /reload shows "Undo" in bare /troop and landing in before_agent_start
    const reloadPi = makeRichFakePi();
    const persistedAppliedSnap = makeSnapshot({
      run: makeRun({
        status: "completed",
        targetBranch: "main",
        preApplyHeadSha: "1111111111111111111111111111111111111111",
        appliedHeadSha: "abcdef1234567890abcdef1234567890abcdef12",
      }),
    });
    const reloadCtrl = makeLiveController(persistedAppliedSnap);
    createPiTroopExtension({
      resolveRepoRoot: () => "/tmp/fake-repo",
      registerRoles: () => ({ ok: true, dispose() {} }),
      createFleetPublisher: (sid) => new FleetRunsPublisher(sid),
      createRunner: () => new FakeRunnerAdapter(),
      openActive: async () => null,
      openLatestRun: async () => reloadCtrl.ctrl,
    })(reloadPi.pi);

    const reloadCtx = makeFakeCtx({ hasUI: true, selects: ["Undo"] });
    await reloadPi.commands.get("troop")!.handler("", reloadCtx.ctx);
    assert.ok(reloadCtx.selectCalls[0].options.includes("Undo"));
    assert.ok(!reloadCtx.selectCalls[0].options.includes("Apply"));
    assert.ok(reloadCtrl.calls.some((c) => c.method === "undo"));

    // Also verify before_agent_start includes hydrated landing state before undo
    const ctxPi = makeRichFakePi();
    const ctxCtrl = makeLiveController(persistedAppliedSnap);
    createPiTroopExtension({
      resolveRepoRoot: () => "/tmp/fake-repo",
      registerRoles: () => ({ ok: true, dispose() {} }),
      createFleetPublisher: (sid) => new FleetRunsPublisher(sid),
      createRunner: () => new FakeRunnerAdapter(),
      openActive: async () => null,
      openLatestRun: async () => ctxCtrl.ctrl,
    })(ctxPi.pi);
    const statusCtx = makeFakeCtx({ hasUI: true });
    await ctxPi.commands.get("troop")!.handler("status", statusCtx.ctx);
    const promptRes = (await ctxPi.fireEvent(
      "before_agent_start",
      {
        type: "before_agent_start",
        messageType: "user",
        prompt: "what landed?",
        systemPrompt: "BASE",
      },
      statusCtx.ctx,
    )) as { systemPrompt?: string } | undefined;
    assert.ok(promptRes?.systemPrompt);
    assert.match(promptRes.systemPrompt, /Landing: applied on main.*11111111\.\.abcdef12/);
  });

  it("integrates end-to-end with real TroopController.getCompletionSummary() containing blackboard decision highlights and guards async hook rejections", async () => {
    const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), "pi-troop-e2e-live-"));
    try {
      const gitEnv = {
        ...buildCleanGitEnv(),
        GIT_AUTHOR_NAME: "Test",
        GIT_AUTHOR_EMAIL: "test@example.com",
        GIT_COMMITTER_NAME: "Test",
        GIT_COMMITTER_EMAIL: "test@example.com",
      };
      const git = (...args: string[]) =>
        execFileSync("git", args, {
          cwd: tmpRepo,
          env: gitEnv,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
        }).trim();

      git("init", "-b", "main");
      fs.writeFileSync(path.join(tmpRepo, "README.md"), "# Demo\n", "utf8");
      git("add", ".");
      git("commit", "-m", "initial commit");

      const fakeRunner = new FakeRunnerAdapter();
      const draft: ScoutDraft = {
        swarmRecommendation: {
          recommended: true,
          rationale: "Single clean feature file",
        },
        contractsMarkdown: "# Contract\nExport greet(name: string): string",
        tasks: [
          {
            id: "t1",
            title: "Add greet helper",
            description: "Create src/greet.ts",
            dependsOn: [],
            ownedPaths: ["src/greet.ts"],
            acceptanceCriteria: ["Exports greet"],
            skipPerMergeVerify: true,
            skipVerifier: true,
          },
        ],
        suggestedPerMergeVerifyCommands: [],
        suggestedFinalVerifyCommands: [],
        assumptions: [],
        risks: [],
      };
      fakeRunner.enqueueScript(
        { kind: "complete", structuredOutput: draft },
        "troop-scout",
      );
      fakeRunner.enqueueScript(
        {
          kind: "custom",
          run: async (req, handle) => {
            handle.emitStarted();
            // Worker posts a real blackboard decision entry via the in-process controller bridge!
            const binding = readWorkerBinding(req.cwd);
            const bridge = getRunBridge(binding.runId);
            assert.ok(bridge, "in-process controller bridge should be active");
            await bridge.postBlackboard(binding.token, {
              kind: "decision",
              summary: "Used pure template literal for greet() with zero deps",
              paths: ["src/greet.ts"],
            });

            fs.mkdirSync(path.join(req.cwd, "src"), { recursive: true });
            fs.writeFileSync(
              path.join(req.cwd, "src/greet.ts"),
              'export function greet(name: string): string {\n  return `Hello, ${name}!`;\n}\n',
              "utf8",
            );
            handle.complete({ output: "Implemented src/greet.ts" });
          },
        },
        "troop-worker",
      );

      const rich = makeRichFakePi();
      let realCtrl: TroopController | null = null;
      createPiTroopExtension({
        resolveRepoRoot: () => tmpRepo,
        registerRoles: () => ({ ok: true, dispose() {} }),
        createFleetPublisher: (sid) => new FleetRunsPublisher(sid),
        createRunner: () => fakeRunner,
        startScout: async (goal, opts) => {
          const res = await TroopController.startScout(goal, {
            ...opts,
            config: {
              ...(opts.config ?? {}),
              workerExecutionMode: "delegation",
              verifierPolicy: "off",
              finalAdversarialReview: false,
              requireFreshVerifier: false,
            },
          });
          realCtrl = res.controller;
          return {
            controller: res.controller as unknown as TroopControllerLike,
            draft: res.draft,
          };
        },
        openActive: async () => null,
        openLatestRun: async () => null,
      })(rich.pi);

      const ui = makeFakeCtx({ hasUI: true, cwd: tmpRepo });
      await rich.commands.get("troop")!.handler('"Add greet helper"', ui.ctx);

      // Wait for real TroopController to finish, auto-apply, clean, and fire wakeup
      assert.ok(realCtrl);
      await (realCtrl as TroopController).waitUntilSettled();
      const deadline = Date.now() + 3000;
      while (
        Date.now() < deadline &&
        !rich.sentMessages.some(
          (m) => m.message.customType === TROOP_WAKEUP_MESSAGE_TYPE,
        )
      ) {
        await new Promise((r) => setTimeout(r, 25));
      }

      // Verify real auto-apply landed src/greet.ts on main and wakeup did NOT crash on blackboardHighlights!
      assert.ok(fs.existsSync(path.join(tmpRepo, "src/greet.ts")));
      const wakeups = rich.sentMessages.filter(
        (m) => m.message.customType === TROOP_WAKEUP_MESSAGE_TYPE,
      );
      assert.equal(wakeups.length, 1);
      assert.match(
        wakeups[0].message.content,
        /Used pure template literal for greet\(\)/,
      );
      assert.match(wakeups[0].message.content, /\/troop undo/);

      // Verify /troop undo actually reverts the landed wave on main!
      await rich.commands.get("troop")!.handler("undo", ui.ctx);
      assert.equal(fs.existsSync(path.join(tmpRepo, "src/greet.ts")), false);

      await (realCtrl as TroopController).shutdown();
    } finally {
      fs.rmSync(tmpRepo, { recursive: true, force: true });
    }

    // Verify async rejection safety when a hook/summary fails unexpectedly
    const errPi = makeRichFakePi();
    const errFake = makeLiveController(
      makeSnapshot({ run: makeRun({ status: "running" }) }),
    );
    errFake.ctrl.apply = async () => {
      throw new Error("boom inside apply");
    };
    createPiTroopExtension({
      resolveRepoRoot: () => "/tmp/fake-repo",
      registerRoles: () => ({ ok: true, dispose() {} }),
      createFleetPublisher: (sid) => new FleetRunsPublisher(sid),
      createRunner: () => new FakeRunnerAdapter(),
      openActive: async (opts) => {
        errFake.bindCallbacks(opts.onStateChange);
        return errFake.ctrl;
      },
      openLatestRun: async () => null,
    })(errPi.pi);
    const errCtx = makeFakeCtx({ hasUI: true });
    await errPi.fireEvent(
      "session_start",
      { type: "session_start", reason: "startup" },
      errCtx.ctx,
    );
    errFake.setState(makeSnapshot({ run: makeRun({ status: "completed" }) }));
    await new Promise((r) => setTimeout(r, 20));
    assert.ok(
      errCtx.notifications.some(
        (n) => n.type === "warning" && /boom inside apply/.test(n.message),
      ),
    );
  });

  it("locks active mutating tools via setActiveTools + tool_call guardrail across start, warm completion, follow-up waves, and session_start recovery, and restores cleanly on stop/abort/clean/shutdown", async () => {
    const initialTools = [
      "read",
      "bash",
      "powershell",
      "edit",
      "write",
      "multi_edit",
      "notebook_edit",
      "apply_patch",
      "grep",
      "find",
      "ls",
      "custom_read_mcp",
      "troop_inspect",
      "troop_steer",
      "troop_control",
    ];
    const expectedLocked = [
      "read",
      "grep",
      "find",
      "ls",
      "custom_read_mcp",
      "troop_inspect",
      "troop_steer",
      "troop_control",
    ];

    // 1. Start wave 1 -> stays locked through completion -> nested wave 2 doesn't clobber snapshot -> /troop stop restores exact original list
    const rich = makeRichFakePi({ initialActiveTools: initialTools });
    const wave1 = makeLiveController(
      makeSnapshot({ run: makeRun({ id: "wave-1", status: "contract_review" }) }),
    );
    const wave2 = makeLiveController(
      makeSnapshot({ run: makeRun({ id: "wave-2", status: "contract_review" }) }),
    );
    let scoutCall = 0;
    createPiTroopExtension({
      resolveRepoRoot: () => "/tmp/fake-repo",
      registerRoles: () => ({ ok: true, dispose() {} }),
      createFleetPublisher: (sid) => new FleetRunsPublisher(sid),
      createRunner: () => new FakeRunnerAdapter(),
      openActive: async () => null,
      openLatestRun: async () => null,
      startScout: async (_goal, opts) => {
        scoutCall++;
        const target = scoutCall === 1 ? wave1 : wave2;
        target.bindCallbacks(opts.onStateChange);
        return { controller: target.ctrl, draft: makeDraft() };
      },
    })(rich.pi);

    const ui = makeFakeCtx({ hasUI: true });
    // Idle: never mutates tools or blocks tool_call
    assert.equal(rich.setActiveToolsCalls.length, 0);
    assert.equal(
      await rich.fireEvent(
        "tool_call",
        { type: "tool_call", toolCallId: "tc0", toolName: "bash", input: { command: "ls" } },
        ui.ctx,
      ),
      undefined,
    );

    // Start wave 1
    await rich.commands.get("troop")!.handler('"Ship feature"', ui.ctx);
    assert.deepEqual(rich.getActiveTools(), expectedLocked);
    assert.equal(rich.setActiveToolsCalls.length, 1);

    // Complete wave 1 -> lock MUST remain engaged in warm completed state!
    wave1.setState(makeSnapshot({ run: makeRun({ id: "wave-1", status: "completed" }) }));
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(rich.getActiveTools(), expectedLocked);
    assert.equal(rich.setActiveToolsCalls.length, 1);

    // Defense-in-depth tool_call guardrail blocks all mutating tools while allowing read-only & troop tools
    for (const blocked of [
      "edit",
      "write",
      "bash",
      "powershell",
      "multi_edit",
      "notebook_edit",
      "apply_patch",
    ]) {
      const res = (await rich.fireEvent(
        "tool_call",
        { type: "tool_call", toolCallId: `tc-${blocked}`, toolName: blocked, input: {} },
        ui.ctx,
      )) as { block?: boolean; reason?: string } | undefined;
      assert.equal(res?.block, true, `expected ${blocked} to be blocked`);
      assert.match(res?.reason ?? "", /troop_control/);
      assert.match(res?.reason ?? "", /troop_steer/);
      assert.match(res?.reason ?? "", /troop_inspect/);
      assert.match(res?.reason ?? "", /\/troop stop/);
    }
    for (const allowed of [
      "read",
      "grep",
      "find",
      "ls",
      "troop_inspect",
      "troop_steer",
      "troop_control",
    ]) {
      const res = await rich.fireEvent(
        "tool_call",
        { type: "tool_call", toolCallId: `tc-${allowed}`, toolName: allowed, input: {} },
        ui.ctx,
      );
      assert.equal(res, undefined, `expected ${allowed} to be allowed`);
    }

    // Launch nested follow-up wave 2 -> must NOT overwrite saved original tool list
    const steerTool = rich.tools.get("troop_steer")!;
    await steerTool.execute(
      "fup-1",
      { action: "followup", message: "Refine edge cases" },
      undefined,
      undefined,
      ui.ctx as any,
    );
    assert.deepEqual(rich.getActiveTools(), expectedLocked);
    assert.equal(rich.setActiveToolsCalls.length, 1);

    // /troop stop -> restores exact original pre-wave-1 tools & stops blocking
    await rich.commands.get("troop")!.handler("stop", ui.ctx);
    assert.deepEqual(rich.getActiveTools(), initialTools);
    assert.equal(
      await rich.fireEvent(
        "tool_call",
        { type: "tool_call", toolCallId: "tc-after-stop", toolName: "edit", input: {} },
        ui.ctx,
      ),
      undefined,
    );

    // 2. Verify exact restoration across troop_control(stop), /troop abort, contract-review single-agent exit, /troop clean, and session_shutdown
    const exitPaths: Array<{
      name: string;
      exit: (
        r: ReturnType<typeof makeRichFakePi>,
        c: ReturnType<typeof makeFakeCtx>,
      ) => Promise<void>;
    }> = [
      {
        name: "troop_control(stop)",
        exit: async (r, c) => {
          await r.tools
            .get("troop_control")!
            .execute("stop-1", { action: "stop" }, undefined, undefined, c.ctx as any);
        },
      },
      {
        name: "/troop abort",
        exit: async (r, c) => {
          await r.commands.get("troop")!.handler("abort", c.ctx);
        },
      },
      {
        name: "/troop clean",
        exit: async (r, c) => {
          await r.commands.get("troop")!.handler("clean", c.ctx);
        },
      },
      {
        name: "session_shutdown",
        exit: async (r, c) => {
          await r.fireEvent(
            "session_shutdown",
            { type: "session_shutdown", reason: "quit" },
            c.ctx,
          );
        },
      },
    ];

    for (const pathCase of exitPaths) {
      const r = makeRichFakePi({ initialActiveTools: initialTools });
      const ctrl = makeLiveController(
        makeSnapshot({ run: makeRun({ status: "running" }) }),
      );
      createPiTroopExtension({
        resolveRepoRoot: () => "/tmp/fake-repo",
        registerRoles: () => ({ ok: true, dispose() {} }),
        createFleetPublisher: (sid) => new FleetRunsPublisher(sid),
        createRunner: () => new FakeRunnerAdapter(),
        openActive: async (opts) => {
          ctrl.bindCallbacks(opts.onStateChange);
          return ctrl.ctrl;
        },
        openLatestRun: async () => ctrl.ctrl,
      })(r.pi);
      const c = makeFakeCtx({ hasUI: true, confirms: [true] });

      // Recover active run on session_start -> engages lock immediately
      await r.fireEvent(
        "session_start",
        { type: "session_start", reason: "reload" },
        c.ctx,
      );
      assert.deepEqual(
        r.getActiveTools(),
        expectedLocked,
        `${pathCase.name}: expected lock engaged on session_start recovery`,
      );
      await pathCase.exit(r, c);
      assert.deepEqual(
        r.getActiveTools(),
        initialTools,
        `${pathCase.name}: expected exact original tools restored`,
      );
      assert.equal(
        await r.fireEvent(
          "tool_call",
          { type: "tool_call", toolCallId: "tc-post", toolName: "bash", input: {} },
          c.ctx,
        ),
        undefined,
        `${pathCase.name}: expected tool_call unblocked after exit`,
      );
    }

    // 3. Contract review exit-to-single-agent restores exact original tools
    const crPi = makeRichFakePi({ initialActiveTools: initialTools });
    const crCtrl = makeLiveController(
      makeSnapshot({ run: makeRun({ status: "contract_review" }) }),
    );
    const nonRecDraft: ScoutDraft = {
      ...makeDraft(),
      swarmRecommendation: {
        recommended: false,
        rationale: "Single small change",
      },
    };
    createPiTroopExtension({
      resolveRepoRoot: () => "/tmp/fake-repo",
      registerRoles: () => ({ ok: true, dispose() {} }),
      createFleetPublisher: (sid) => new FleetRunsPublisher(sid),
      createRunner: () => new FakeRunnerAdapter(),
      openActive: async () => null,
      openLatestRun: async () => null,
      startScout: async (_g, opts) => {
        crCtrl.bindCallbacks(opts.onStateChange);
        return { controller: crCtrl.ctrl, draft: nonRecDraft };
      },
    })(crPi.pi);
    const crCtx = makeFakeCtx({
      hasUI: true,
      selects: ["Run single-agent instead (Recommended)"],
    });
    await crPi.commands.get("troop")!.handler('"Small fix" --plan', crCtx.ctx);
    assert.deepEqual(crPi.getActiveTools(), initialTools);

    // 4. Failed startScout after warm run (and during fresh in-flight startScout) locks during scouting and unlocks on rejection
    const failStartPi = makeRichFakePi({ initialActiveTools: initialTools });
    const warmCtrl = makeLiveController(
      makeSnapshot({ run: makeRun({ status: "contract_review" }) }),
    );
    let failScoutAttempt = 0;
    let lockedDuringInFlightScout = false;
    let blockedToolDuringInFlightScout = false;
    createPiTroopExtension({
      resolveRepoRoot: () => "/tmp/fake-repo",
      registerRoles: () => ({ ok: true, dispose() {} }),
      createFleetPublisher: (sid) => new FleetRunsPublisher(sid),
      createRunner: () => new FakeRunnerAdapter(),
      openActive: async () => null,
      openLatestRun: async () => null,
      startScout: async (_goal, opts) => {
        failScoutAttempt++;
        if (failScoutAttempt === 1) {
          lockedDuringInFlightScout =
            !failStartPi.getActiveTools().includes("edit") &&
            !failStartPi.getActiveTools().includes("bash");
          const guardRes = (await failStartPi.fireEvent(
            "tool_call",
            { type: "tool_call", toolCallId: "tc-scout", toolName: "bash", input: {} },
            failCtx.ctx,
          )) as { block?: boolean } | undefined;
          blockedToolDuringInFlightScout = guardRes?.block === true;
          warmCtrl.bindCallbacks(opts.onStateChange);
          return { controller: warmCtrl.ctrl, draft: makeDraft() };
        }
        throw new Error("scout failed to launch");
      },
    })(failStartPi.pi);
    const failCtx = makeFakeCtx({ hasUI: true });
    await failStartPi.commands.get("troop")!.handler('"Warm Wave 1"', failCtx.ctx);
    assert.equal(lockedDuringInFlightScout, true);
    assert.equal(blockedToolDuringInFlightScout, true);
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(failStartPi.getActiveTools(), expectedLocked);
    await assert.rejects(
      () =>
        failStartPi.tools
          .get("troop_steer")!
          .execute(
            "fup-fail",
            { action: "followup", message: "Try wave 2" },
            undefined,
            undefined,
            failCtx.ctx as any,
          ),
      /scout failed to launch/,
    );
    assert.deepEqual(failStartPi.getActiveTools(), initialTools);

    // 4b. Fresh /troop "<goal>" locks during in-flight startScout and restores tools if startScout rejects
    const freshRejectPi = makeRichFakePi({ initialActiveTools: initialTools });
    let lockedDuringFreshReject = false;
    createPiTroopExtension({
      resolveRepoRoot: () => "/tmp/fake-repo",
      registerRoles: () => ({ ok: true, dispose() {} }),
      createFleetPublisher: (sid) => new FleetRunsPublisher(sid),
      createRunner: () => new FakeRunnerAdapter(),
      openActive: async () => null,
      openLatestRun: async () => null,
      startScout: async () => {
        lockedDuringFreshReject =
          !freshRejectPi.getActiveTools().includes("edit") &&
          !freshRejectPi.getActiveTools().includes("bash");
        throw new Error("initial scout boom");
      },
    })(freshRejectPi.pi);
    const freshRejectCtx = makeFakeCtx({ hasUI: true });
    await freshRejectPi.commands
      .get("troop")!
      .handler('"Rejecting scout"', freshRejectCtx.ctx);
    assert.equal(lockedDuringFreshReject, true);
    assert.deepEqual(freshRejectPi.getActiveTools(), initialTools);
    assert.equal(
      await freshRejectPi.fireEvent(
        "tool_call",
        { type: "tool_call", toolCallId: "tc-post-reject", toolName: "edit", input: {} },
        freshRejectCtx.ctx,
      ),
      undefined,
    );

    // 4c. Post-/troop stop inspection (/troop diff, /troop status, troop_inspect) & cold failed-run status NEVER re-lock tools
    const postStopPi = makeRichFakePi({ initialActiveTools: initialTools });
    const postStopCtrl = makeLiveController(
      makeSnapshot({ run: makeRun({ id: "post-stop-1", status: "contract_review" }) }),
    );
    createPiTroopExtension({
      resolveRepoRoot: () => "/tmp/fake-repo",
      registerRoles: () => ({ ok: true, dispose() {} }),
      createFleetPublisher: (sid) => new FleetRunsPublisher(sid),
      createRunner: () => new FakeRunnerAdapter(),
      openActive: async () => null,
      openLatestRun: async () => postStopCtrl.ctrl,
      startScout: async (_g, opts) => {
        postStopCtrl.bindCallbacks(opts.onStateChange);
        return { controller: postStopCtrl.ctrl, draft: makeDraft() };
      },
    })(postStopPi.pi);
    const postStopCtx = makeFakeCtx({ hasUI: true });
    await postStopPi.commands.get("troop")!.handler('"Wave then stop"', postStopCtx.ctx);
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(postStopPi.getActiveTools(), expectedLocked);
    await postStopPi.commands.get("troop")!.handler("stop", postStopCtx.ctx);
    assert.deepEqual(postStopPi.getActiveTools(), initialTools);
    assert.ok(
      postStopCtrl.calls.some((c) => c.method === "shutdown"),
      "terminal /troop stop should call ctrl.shutdown()",
    );

    // Now inspect via /troop diff, /troop status, and troop_inspect -> MUST stay unlocked!
    await postStopPi.commands.get("troop")!.handler("diff", postStopCtx.ctx);
    await postStopPi.commands.get("troop")!.handler("status", postStopCtx.ctx);
    await postStopPi.tools
      .get("troop_inspect")!
      .execute("insp-post", { action: "status" }, undefined, undefined, postStopCtx.ctx as any);
    assert.deepEqual(postStopPi.getActiveTools(), initialTools);
    assert.equal(
      await postStopPi.fireEvent(
        "tool_call",
        { type: "tool_call", toolCallId: "tc-post-inspect", toolName: "bash", input: {} },
        postStopCtx.ctx,
      ),
      undefined,
    );
    const postStopPrompt = (await postStopPi.fireEvent(
      "before_agent_start",
      {
        type: "before_agent_start",
        messageType: "user",
        prompt: "explain diff",
        systemPrompt: "BASE",
      },
      postStopCtx.ctx,
    )) as { systemPrompt?: string } | undefined;
    assert.ok(postStopPrompt?.systemPrompt);
    assert.match(postStopPrompt.systemPrompt, /Troop mode is not locked/i);
    assert.doesNotMatch(postStopPrompt.systemPrompt, /Direct file edits and shell execution.*are locked/i);

    // Cold session inspecting a historical failed run via /troop status stays unlocked
    const coldFailPi = makeRichFakePi({ initialActiveTools: initialTools });
    const coldFailCtrl = makeLiveController(
      makeSnapshot({ run: makeRun({ id: "cold-fail", status: "failed" }) }),
    );
    createPiTroopExtension({
      resolveRepoRoot: () => "/tmp/fake-repo",
      registerRoles: () => ({ ok: true, dispose() {} }),
      createFleetPublisher: (sid) => new FleetRunsPublisher(sid),
      createRunner: () => new FakeRunnerAdapter(),
      openActive: async () => null,
      openLatestRun: async () => coldFailCtrl.ctrl,
    })(coldFailPi.pi);
    const coldFailCtx = makeFakeCtx({ hasUI: true });
    await coldFailPi.commands.get("troop")!.handler("status", coldFailCtx.ctx);
    assert.deepEqual(coldFailPi.getActiveTools(), initialTools);
    assert.equal(coldFailPi.setActiveToolsCalls.length, 0);

    // 5. If setActiveTools throws, defense-in-depth tool_call guardrail still blocks
    const throwingPi = makeRichFakePi({
      initialActiveTools: initialTools,
      throwOnSetActiveTools: true,
    });
    const throwingCtrl = makeLiveController(
      makeSnapshot({ run: makeRun({ status: "running" }) }),
    );
    createPiTroopExtension({
      resolveRepoRoot: () => "/tmp/fake-repo",
      registerRoles: () => ({ ok: true, dispose() {} }),
      createFleetPublisher: (sid) => new FleetRunsPublisher(sid),
      createRunner: () => new FakeRunnerAdapter(),
      openActive: async () => throwingCtrl.ctrl,
      openLatestRun: async () => null,
    })(throwingPi.pi);
    const throwCtx = makeFakeCtx({ hasUI: true });
    await throwingPi.fireEvent(
      "session_start",
      { type: "session_start", reason: "startup" },
      throwCtx.ctx,
    );
    const blockedRes = (await throwingPi.fireEvent(
      "tool_call",
      { type: "tool_call", toolCallId: "tc-throw", toolName: "write", input: {} },
      throwCtx.ctx,
    )) as { block?: boolean; reason?: string } | undefined;
    assert.equal(blockedRes?.block, true);

    // 6. PI_SUBAGENT_CHILD=1 never registers tool_call and never touches getActiveTools/setActiveTools
    process.env.PI_SUBAGENT_CHILD = "1";
    const childPi = makeRichFakePi({ initialActiveTools: initialTools });
    createPiTroopExtension()(childPi.pi);
    assert.equal(childPi.events.has("tool_call"), false);
    assert.equal(childPi.getActiveToolsCount(), 0);
    assert.equal(childPi.setActiveToolsCalls.length, 0);
    assert.deepEqual(childPi.getActiveTools(), initialTools);
  });

  it("builds Troop-first orchestrator instructions for applied and unapplied (fallback_branch/skipped/failed) completed runs", () => {
    const appliedSnap = makeSnapshot({
      run: makeRun({
        status: "completed",
        targetBranch: "main",
        preApplyHeadSha: "1111111111111111111111111111111111111111",
        appliedHeadSha: "2222222222222222222222222222222222222222",
      }),
    });
    const appliedPrompt = buildTroopOrchestratorContext(appliedSnap, {
      runId: appliedSnap.run.id,
      status: "applied",
      strategyUsed: "ff",
      targetBranch: "main",
      preApplyHeadSha: "1111111111111111111111111111111111111111",
      appliedHeadSha: "2222222222222222222222222222222222222222",
    });
    assert.ok(appliedPrompt);
    assert.match(appliedPrompt, /Troop-locked mode/i);
    assert.match(appliedPrompt, /Direct file edits and shell execution.*locked/i);
    assert.match(appliedPrompt, /troop_steer\(action: "followup"\)/);
    assert.match(appliedPrompt, /troop_control\(action: "undo"\)/);
    assert.match(appliedPrompt, /troop_control\(action: "stop"\)/);
    assert.doesNotMatch(appliedPrompt, /handle small single-file tweaks directly/i);

    const unappliedSnap = makeSnapshot({
      run: makeRun({ status: "completed" }),
    });
    for (const status of ["fallback_branch", "skipped", "failed"] as const) {
      const prompt = buildTroopOrchestratorContext(unappliedSnap, {
        runId: unappliedSnap.run.id,
        status,
        branchName:
          status === "fallback_branch"
            ? "troop/result-20261212-120000-live01"
            : unappliedSnap.run.integrationBranch,
        ...(status === "failed" ? { error: "merge conflict" } : {}),
      });
      assert.ok(prompt, `expected prompt for ${status}`);
      assert.match(prompt, /troop_control\(action: "apply"\)/);
      assert.match(prompt, /NEVER run raw `git merge`/);
      assert.match(prompt, /troop_steer\(action: "followup"\)/);
      assert.match(prompt, /stack directly on top/i);
    }
  });

  it("passes bounded warm followupContext and stacks baseRef on unapplied completed runs (and omits baseRef when applied or undone)", async () => {
    const longContracts = `# Contracts v1\n${"x".repeat(6000)}`;
    const capturedOpts: Array<{
      goal: string;
      baseRef?: string;
      followupContext?: TroopFollowupContextLike;
    }> = [];

    // 1. Unapplied fallback_branch -> passes baseRef + followupContext.stackedOnUnappliedBranch, does NOT delete branch before startScout
    const rich1 = makeRichFakePi();
    const wave1Calls: string[] = [];
    const wave1 = makeLiveController(
      makeSnapshot({
        run: makeRun({ id: "run-w1", status: "contract_review" }),
        contractsMarkdown: longContracts,
      }),
      {
        applyImpl: async () => ({
          ok: true,
          mode: "auto",
          strategyUsed: "branch",
          branchName: "troop/result-run-w1",
          fallbackReason: "tracked edits in working tree",
          appliedHeadSha: "9999999999999999999999999999999999999999",
        }),
      },
    );
    const wave2 = makeLiveController(
      makeSnapshot({ run: makeRun({ id: "run-w2", status: "contract_review" }) }),
    );

    let scoutIdx = 0;
    createPiTroopExtension({
      resolveRepoRoot: () => "/tmp/fake-repo",
      registerRoles: () => ({ ok: true, dispose() {} }),
      createFleetPublisher: (sid) => new FleetRunsPublisher(sid),
      createRunner: () => new FakeRunnerAdapter(),
      openActive: async () => null,
      openLatestRun: async () => null,
      startScout: async (goal, opts) => {
        scoutIdx++;
        if (scoutIdx === 1) {
          wave1.bindCallbacks(opts.onStateChange);
          return {
            controller: wave1.ctrl,
            draft: { ...makeDraft(), contractsMarkdown: longContracts },
          };
        }
        wave1Calls.push(
          ...wave1.calls.map((c) => c.method),
        );
        capturedOpts.push({
          goal,
          baseRef: opts.baseRef,
          followupContext: opts.followupContext,
        });
        wave2.bindCallbacks(opts.onStateChange);
        return { controller: wave2.ctrl, draft: makeDraft() };
      },
    })(rich1.pi);

    const ui1 = makeFakeCtx({ hasUI: true });
    await rich1.commands.get("troop")!.handler('"Build Wave 1"', ui1.ctx);
    await new Promise((r) => setTimeout(r, 20));

    // tool_call guardrail while on fallback_branch explicitly mentions troop_control(action: "apply")
    const blockedBash = (await rich1.fireEvent(
      "tool_call",
      { type: "tool_call", toolCallId: "tc-git", toolName: "bash", input: { command: "git merge troop/result-run-w1" } },
      ui1.ctx,
    )) as { block?: boolean; reason?: string } | undefined;
    assert.equal(blockedBash?.block, true);
    assert.match(blockedBash?.reason ?? "", /troop_control\(action: "apply"\)/);

    const fupRes = await rich1.tools
      .get("troop_steer")!
      .execute(
        "fup-stack",
        { action: "followup", message: "Add dark mode toggle" },
        undefined,
        undefined,
        ui1.ctx as any,
      );

    assert.equal(capturedOpts.length, 1);
    assert.equal(capturedOpts[0].baseRef, "troop/result-run-w1");
    assert.ok(capturedOpts[0].followupContext);
    assert.equal(capturedOpts[0].followupContext.previousRunId, "run-w1");
    assert.equal(
      capturedOpts[0].followupContext.stackedOnUnappliedBranch,
      "troop/result-run-w1",
    );
    assert.ok(capturedOpts[0].followupContext.previousContractsExcerpt);
    assert.ok(
      capturedOpts[0].followupContext.previousContractsExcerpt.length <= 4000,
    );
    assert.match(
      capturedOpts[0].followupContext.previousContractsExcerpt,
      /\.\.\. \[truncated\]$/,
    );
    assert.match(
      capturedOpts[0].followupContext.previousDiffStat ?? "",
      /src\/worker\.ts/,
    );
    assert.equal(
      capturedOpts[0].followupContext.previousBlackboardHighlights?.length,
      1,
    );
    assert.equal(
      capturedOpts[0].followupContext.previousTaskSummaries?.length,
      3,
    );
    assert.equal(
      wave1Calls.includes("clean"),
      false,
      "must not clean/delete fallback branch before Wave 2 resolves baseRef",
    );
    assert.match(
      (fupRes.content[0] as any).text,
      /Stacked on top of unapplied branch `troop\/result-run-w1`/,
    );

    // 2. Already applied run -> passes followupContext WITHOUT baseRef or stackedOnUnappliedBranch
    const rich2 = makeRichFakePi();
    const appliedWave1 = makeLiveController(
      makeSnapshot({ run: makeRun({ id: "run-app1", status: "contract_review" }) }),
    );
    const appliedWave2 = makeLiveController(
      makeSnapshot({ run: makeRun({ id: "run-app2", status: "contract_review" }) }),
    );
    let capturedApplied: {
      baseRef?: string;
      followupContext?: TroopFollowupContextLike;
    } | null = null;
    let idx2 = 0;
    createPiTroopExtension({
      resolveRepoRoot: () => "/tmp/fake-repo",
      registerRoles: () => ({ ok: true, dispose() {} }),
      createFleetPublisher: (sid) => new FleetRunsPublisher(sid),
      createRunner: () => new FakeRunnerAdapter(),
      openActive: async () => null,
      openLatestRun: async () => null,
      startScout: async (_goal, opts) => {
        idx2++;
        if (idx2 === 1) {
          appliedWave1.bindCallbacks(opts.onStateChange);
          return { controller: appliedWave1.ctrl, draft: makeDraft() };
        }
        capturedApplied = {
          baseRef: opts.baseRef,
          followupContext: opts.followupContext,
        };
        appliedWave2.bindCallbacks(opts.onStateChange);
        return { controller: appliedWave2.ctrl, draft: makeDraft() };
      },
    })(rich2.pi);

    const ui2 = makeFakeCtx({ hasUI: true });
    await rich2.commands.get("troop")!.handler('"Build Applied Wave"', ui2.ctx);
    await new Promise((r) => setTimeout(r, 20));
    const fupApplied = await rich2.tools
      .get("troop_steer")!
      .execute(
        "fup-applied",
        { action: "followup", message: "Follow up on applied wave" },
        undefined,
        undefined,
        ui2.ctx as any,
      );
    assert.ok(capturedApplied);
    assert.equal((capturedApplied as any).baseRef, undefined);
    assert.equal(
      (capturedApplied as any).followupContext?.previousRunId,
      "run-app1",
    );
    assert.equal(
      (capturedApplied as any).followupContext?.stackedOnUnappliedBranch,
      undefined,
    );
    assert.doesNotMatch(
      (fupApplied.content[0] as any).text,
      /Stacked on top of unapplied branch/,
    );

    // 3. Undone run -> does NOT pass baseRef
    const rich3 = makeRichFakePi();
    const undoneWave1 = makeLiveController(
      makeSnapshot({ run: makeRun({ id: "run-undo1", status: "contract_review" }) }),
    );
    const undoneWave2 = makeLiveController(
      makeSnapshot({ run: makeRun({ id: "run-undo2", status: "contract_review" }) }),
    );
    let capturedUndone: {
      baseRef?: string;
      followupContext?: TroopFollowupContextLike;
    } | null = null;
    let idx3 = 0;
    createPiTroopExtension({
      resolveRepoRoot: () => "/tmp/fake-repo",
      registerRoles: () => ({ ok: true, dispose() {} }),
      createFleetPublisher: (sid) => new FleetRunsPublisher(sid),
      createRunner: () => new FakeRunnerAdapter(),
      openActive: async () => null,
      openLatestRun: async () => null,
      startScout: async (_goal, opts) => {
        idx3++;
        if (idx3 === 1) {
          undoneWave1.bindCallbacks(opts.onStateChange);
          return { controller: undoneWave1.ctrl, draft: makeDraft() };
        }
        capturedUndone = {
          baseRef: opts.baseRef,
          followupContext: opts.followupContext,
        };
        undoneWave2.bindCallbacks(opts.onStateChange);
        return { controller: undoneWave2.ctrl, draft: makeDraft() };
      },
    })(rich3.pi);

    const ui3 = makeFakeCtx({ hasUI: true });
    await rich3.commands.get("troop")!.handler('"Build Then Undo"', ui3.ctx);
    await new Promise((r) => setTimeout(r, 20));
    await rich3.commands.get("troop")!.handler("undo", ui3.ctx);
    await rich3.tools
      .get("troop_steer")!
      .execute(
        "fup-undone",
        { action: "followup", message: "Retry differently" },
        undefined,
        undefined,
        ui3.ctx as any,
      );
    assert.ok(capturedUndone);
    assert.equal((capturedUndone as any).baseRef, undefined);
    assert.equal(
      (capturedUndone as any).followupContext?.stackedOnUnappliedBranch,
      undefined,
    );

    // 4. Persisted undone run after /reload (!appliedHeadSha && preApplyHeadSha) hydrates as undone:
    //    prompt does NOT tell LLM to apply/stack, and followup does NOT pass baseRef.
    const reloadedUndoneSnap = makeSnapshot({
      run: makeRun({
        id: "run-reloaded-undone",
        status: "completed",
        targetBranch: "main",
        preApplyHeadSha: "1111111111111111111111111111111111111111",
        appliedHeadSha: undefined,
      }),
    });
    const reloadedUndonePrompt = buildTroopOrchestratorContext(
      reloadedUndoneSnap,
      null,
    );
    assert.ok(reloadedUndonePrompt);
    assert.match(reloadedUndonePrompt, /Landing: undone on main/);
    assert.doesNotMatch(reloadedUndonePrompt, /Completed run is NOT yet applied/);

    const richReloadUndone = makeRichFakePi();
    const reloadUndoneCtrl = makeLiveController(reloadedUndoneSnap);
    const reloadUndoneW2 = makeLiveController(
      makeSnapshot({ run: makeRun({ id: "run-reloaded-undone-w2", status: "contract_review" }) }),
    );
    let capturedReloadUndoneBaseRef: string | undefined = "sentinel";
    createPiTroopExtension({
      resolveRepoRoot: () => "/tmp/fake-repo",
      registerRoles: () => ({ ok: true, dispose() {} }),
      createFleetPublisher: (sid) => new FleetRunsPublisher(sid),
      createRunner: () => new FakeRunnerAdapter(),
      openActive: async () => null,
      openLatestRun: async () => reloadUndoneCtrl.ctrl,
      startScout: async (_goal, opts) => {
        capturedReloadUndoneBaseRef = opts.baseRef;
        reloadUndoneW2.bindCallbacks(opts.onStateChange);
        return { controller: reloadUndoneW2.ctrl, draft: makeDraft() };
      },
    })(richReloadUndone.pi);
    const uiReloadUndone = makeFakeCtx({ hasUI: true });
    await richReloadUndone.commands.get("troop")!.handler("status", uiReloadUndone.ctx);
    await richReloadUndone.tools
      .get("troop_steer")!
      .execute(
        "fup-reload-undone",
        { action: "followup", message: "Fresh follow-up after reload" },
        undefined,
        undefined,
        uiReloadUndone.ctx as any,
      );
    assert.equal(capturedReloadUndoneBaseRef, undefined);

    // 5. Genuinely unapplied completed run after /reload (!appliedHeadSha && !preApplyHeadSha, landing=null):
    //    prompt and startFollowupRun BOTH consistently treat run.integrationBranch as unapplied & stackable!
    const reloadedUnappliedSnap = makeSnapshot({
      run: makeRun({
        id: "run-reloaded-unapplied",
        status: "completed",
        integrationBranch: "troop/run-reloaded-unapplied/integration",
        preApplyHeadSha: undefined,
        appliedHeadSha: undefined,
      }),
    });
    const reloadedUnappliedPrompt = buildTroopOrchestratorContext(
      reloadedUnappliedSnap,
      null,
    );
    assert.ok(reloadedUnappliedPrompt);
    assert.match(
      reloadedUnappliedPrompt,
      /troop\/run-reloaded-unapplied\/integration/,
    );
    const richReloadUnapplied = makeRichFakePi();
    const reloadUnappliedCtrl = makeLiveController(reloadedUnappliedSnap);
    const reloadUnappliedW2 = makeLiveController(
      makeSnapshot({ run: makeRun({ id: "run-reloaded-unapplied-w2", status: "contract_review" }) }),
    );
    let capturedReloadUnappliedBaseRef: string | undefined;
    createPiTroopExtension({
      resolveRepoRoot: () => "/tmp/fake-repo",
      registerRoles: () => ({ ok: true, dispose() {} }),
      createFleetPublisher: (sid) => new FleetRunsPublisher(sid),
      createRunner: () => new FakeRunnerAdapter(),
      openActive: async () => null,
      openLatestRun: async () => reloadUnappliedCtrl.ctrl,
      startScout: async (_goal, opts) => {
        capturedReloadUnappliedBaseRef = opts.baseRef;
        reloadUnappliedW2.bindCallbacks(opts.onStateChange);
        return { controller: reloadUnappliedW2.ctrl, draft: makeDraft() };
      },
    })(richReloadUnapplied.pi);
    const uiReloadUnapplied = makeFakeCtx({ hasUI: true });
    await richReloadUnapplied.commands
      .get("troop")!
      .handler("status", uiReloadUnapplied.ctx);
    await richReloadUnapplied.tools
      .get("troop_steer")!
      .execute(
        "fup-reload-unapplied",
        { action: "followup", message: "Stack after reload" },
        undefined,
        undefined,
        uiReloadUnapplied.ctx as any,
      );
    assert.equal(
      capturedReloadUnappliedBaseRef,
      "troop/run-reloaded-unapplied/integration",
    );

    // 6. Direct unit check on buildFollowupContext bounds and latest-N highlight slicing
    const manyHighlights = Array.from({ length: 15 }, (_, i) => ({
      authorTaskId: `t${i}`,
      category: "decision",
      title: `Decision ${i}`,
      body: `Detail ${i}`,
    }));
    const ctxBounded = buildFollowupContext(
      makeSnapshot({ contractsMarkdown: longContracts }),
      {
        runId: "r-many",
        goal: "Many highlights",
        status: "completed",
        blackboardHighlights: manyHighlights,
      },
      "troop/result-x",
    );
    assert.equal(ctxBounded.stackedOnUnappliedBranch, "troop/result-x");
    assert.ok((ctxBounded.previousContractsExcerpt?.length ?? 0) <= 4000);
    assert.equal(ctxBounded.previousBlackboardHighlights?.length, 10);
    assert.equal(
      ctxBounded.previousBlackboardHighlights?.[0]?.title,
      "Decision 5",
    );
    assert.equal(
      ctxBounded.previousBlackboardHighlights?.[9]?.title,
      "Decision 14",
    );
  });

  it("integrates end-to-end with real TroopController: fallback_branch Wave 1 -> stacked Wave 2 with followupContext -> apply with unrelated untracked file -> undo -> stop restores tools", async () => {
    const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), "pi-troop-e2e-stack-"));
    try {
      const gitEnv = {
        ...buildCleanGitEnv(),
        GIT_AUTHOR_NAME: "Test",
        GIT_AUTHOR_EMAIL: "test@example.com",
        GIT_COMMITTER_NAME: "Test",
        GIT_COMMITTER_EMAIL: "test@example.com",
      };
      const git = (...args: string[]) =>
        execFileSync("git", args, {
          cwd: tmpRepo,
          env: gitEnv,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
        }).trim();

      git("init", "-b", "main");
      fs.writeFileSync(path.join(tmpRepo, "README.md"), "# Demo\n", "utf8");
      git("add", ".");
      git("commit", "-m", "initial commit");
      const initialHead = git("rev-parse", "HEAD");

      // Tracked dirty edit forces Wave 1 auto-apply onto a non-destructive fallback branch
      fs.writeFileSync(path.join(tmpRepo, "README.md"), "# Demo (dirty)\n", "utf8");

      const fakeRunner = new FakeRunnerAdapter();
      const wave1Draft: ScoutDraft = {
        swarmRecommendation: { recommended: true, rationale: "Wave 1" },
        contractsMarkdown: "# Wave 1 Contract\nExport wave1(): string",
        tasks: [
          {
            id: "t1",
            title: "Add wave1 helper",
            description: "Create src/wave1.ts",
            dependsOn: [],
            ownedPaths: ["src/wave1.ts"],
            acceptanceCriteria: ["Exports wave1"],
            skipPerMergeVerify: true,
            skipVerifier: true,
          },
        ],
        suggestedPerMergeVerifyCommands: [],
        suggestedFinalVerifyCommands: [],
        assumptions: [],
        risks: [],
      };
      const wave2Draft: ScoutDraft = {
        swarmRecommendation: { recommended: true, rationale: "Wave 2 follow-up" },
        contractsMarkdown: "# Wave 2 Contract\nExport wave2(): string using wave1",
        tasks: [
          {
            id: "t1",
            title: "Add wave2 helper",
            description: "Create src/wave2.ts using src/wave1.ts",
            dependsOn: [],
            ownedPaths: ["src/wave2.ts"],
            acceptanceCriteria: ["Exports wave2"],
            skipPerMergeVerify: true,
            skipVerifier: true,
          },
        ],
        suggestedPerMergeVerifyCommands: [],
        suggestedFinalVerifyCommands: [],
        assumptions: [],
        risks: [],
      };

      let wave2ScoutPrompt = "";
      let wave2WorkerSawWave1 = false;

      // Wave 1 scout & worker
      fakeRunner.enqueueScript(
        { kind: "complete", structuredOutput: wave1Draft },
        "troop-scout",
      );
      fakeRunner.enqueueScript(
        {
          kind: "custom",
          run: async (req, handle) => {
            handle.emitStarted();
            fs.mkdirSync(path.join(req.cwd, "src"), { recursive: true });
            fs.writeFileSync(
              path.join(req.cwd, "src/wave1.ts"),
              'export const wave1 = () => "w1";\n',
              "utf8",
            );
            handle.complete({ output: "Implemented src/wave1.ts" });
          },
        },
        "troop-worker",
      );

      // Wave 2 scout & worker
      fakeRunner.enqueueScript(
        {
          kind: "custom",
          run: async (req, handle) => {
            handle.emitStarted();
            wave2ScoutPrompt = req.task;
            handle.complete({
              output: "Scouted wave 2",
              structuredOutput: wave2Draft,
            });
          },
        },
        "troop-scout",
      );
      fakeRunner.enqueueScript(
        {
          kind: "custom",
          run: async (req, handle) => {
            handle.emitStarted();
            wave2WorkerSawWave1 = fs.existsSync(
              path.join(req.cwd, "src/wave1.ts"),
            );
            fs.mkdirSync(path.join(req.cwd, "src"), { recursive: true });
            fs.writeFileSync(
              path.join(req.cwd, "src/wave2.ts"),
              'import { wave1 } from "./wave1.ts";\nexport const wave2 = () => `${wave1()}+w2`;\n',
              "utf8",
            );
            handle.complete({ output: "Implemented src/wave2.ts" });
          },
        },
        "troop-worker",
      );

      const initialTools = [
        "read",
        "bash",
        "edit",
        "write",
        "grep",
        "troop_inspect",
        "troop_steer",
        "troop_control",
      ];
      const rich = makeRichFakePi({ initialActiveTools: initialTools });
      const controllers: TroopController[] = [];

      createPiTroopExtension({
        resolveRepoRoot: () => tmpRepo,
        registerRoles: () => ({ ok: true, dispose() {} }),
        createFleetPublisher: (sid) => new FleetRunsPublisher(sid),
        createRunner: () => fakeRunner,
        startScout: async (goal, opts) => {
          const res = await TroopController.startScout(goal, {
            ...opts,
            config: {
              ...(opts.config ?? {}),
              workerExecutionMode: "delegation",
              requireFreshVerifier: false,
            },
          });
          controllers.push(res.controller);
          return {
            controller: res.controller as unknown as TroopControllerLike,
            draft: res.draft,
          };
        },
        openActive: async () => null,
        openLatestRun: async () => null,
      })(rich.pi);

      const ui = makeFakeCtx({ hasUI: true, cwd: tmpRepo });
      await rich.commands.get("troop")!.handler('"Build Wave 1"', ui.ctx);
      assert.equal(controllers.length, 1);
      await controllers[0].waitUntilSettled();
      const deadline1 = Date.now() + 3000;
      while (Date.now() < deadline1 && rich.sentMessages.length < 1) {
        await new Promise((r) => setTimeout(r, 25));
      }

      // Wave 1 landed on fallback branch because README.md had tracked dirty edits; tools remain locked
      assert.equal(fs.existsSync(path.join(tmpRepo, "src/wave1.ts")), false);
      assert.match(rich.sentMessages[0].message.content, /SAVED ON REVIEW BRANCH/);
      assert.equal(rich.getActiveTools().includes("edit"), false);
      assert.equal(rich.getActiveTools().includes("bash"), false);

      // Revert tracked dirty edit and create an unrelated untracked file
      git("checkout", "--", "README.md");
      const untrackedPath = path.join(tmpRepo, "local.properties");
      fs.writeFileSync(untrackedPath, "sdk.dir=/tmp/sdk\n", "utf8");

      // Launch Wave 2 via troop_steer(followup) -> stacks on Wave 1's fallback branch
      const fupRes = await rich.tools
        .get("troop_steer")!
        .execute(
          "e2e-fup",
          { action: "followup", message: "Build Wave 2 on top of Wave 1" },
          undefined,
          undefined,
          ui.ctx as any,
        );
      assert.match(
        (fupRes.content[0] as any).text,
        /Stacked on top of unapplied branch `troop\/result-/,
      );
      assert.equal(controllers.length, 2);
      await controllers[1].waitUntilSettled();
      const deadline2 = Date.now() + 3000;
      while (Date.now() < deadline2 && rich.sentMessages.length < 2) {
        await new Promise((r) => setTimeout(r, 25));
      }

      // Verify Wave 2 scout received prior wave context and Wave 2 worker saw Wave 1's file!
      assert.match(wave2ScoutPrompt, /\[PRIOR WAVE CONTEXT\]/);
      assert.match(wave2ScoutPrompt, /Wave 1 Contract/);
      assert.equal(wave2WorkerSawWave1, true);

      // Both Wave 1 + Wave 2 auto-applied cleanly onto main despite unrelated untracked file!
      assert.equal(fs.existsSync(path.join(tmpRepo, "src/wave1.ts")), true);
      assert.equal(fs.existsSync(path.join(tmpRepo, "src/wave2.ts")), true);
      assert.equal(fs.readFileSync(untrackedPath, "utf8"), "sdk.dir=/tmp/sdk\n");

      // /troop undo reverts cleanly back to initialHead while preserving unrelated untracked file!
      await rich.commands.get("troop")!.handler("undo", ui.ctx);
      assert.equal(git("rev-parse", "HEAD"), initialHead);
      assert.equal(fs.existsSync(path.join(tmpRepo, "src/wave1.ts")), false);
      assert.equal(fs.existsSync(path.join(tmpRepo, "src/wave2.ts")), false);
      assert.equal(fs.readFileSync(untrackedPath, "utf8"), "sdk.dir=/tmp/sdk\n");

      // /troop stop exits Troop mode and restores exact original tools
      await rich.commands.get("troop")!.handler("stop", ui.ctx);
      assert.deepEqual(rich.getActiveTools(), initialTools);

      for (const c of controllers) {
        await c.shutdown();
      }
    } finally {
      fs.rmSync(tmpRepo, { recursive: true, force: true });
    }
  });
});
