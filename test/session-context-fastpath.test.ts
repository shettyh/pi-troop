import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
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
  formatAuditLogs,
  formatContractReviewSummary,
  formatEffectiveConfig,
  formatTaskInspection,
  parseTroopCommand,
  type TroopStatusSnapshotLike,
} from "../src/cli-format.ts";
import { resolveRunConfig } from "../src/config.ts";
import { buildTroopOrchestratorContext } from "../src/extension/orchestrator-tools.ts";
import {
  TROOP_MILESTONE_ENTRY_TYPE,
  TROOP_WAKEUP_MESSAGE_TYPE,
  renderMilestoneLines,
  renderWakeupLines,
  type TroopMilestoneData,
  type TroopWakeupDetails,
} from "../src/extension/scrollback.ts";
import { extractSessionContextForScout } from "../src/extension/session-context.ts";
import {
  buildSingleAgentHandoffMessage,
  collapseDraftToSingleTask,
} from "../src/extension/single-agent.ts";
import { FakeRunnerAdapter } from "../src/runner/fake.ts";
import { FleetRunsPublisher } from "../src/runner/pi-subagents.ts";
import type {
  ScoutDraft,
  SwarmRun,
  TaskInspection,
  TaskNode,
  TroopEvent,
} from "../src/types.ts";
import { loadEffectiveConfig } from "../src/user-config.ts";

function makeRun(overrides?: Partial<SwarmRun>): SwarmRun {
  return {
    schemaVersion: 1,
    id: "20261213-100000-fp01",
    goal: "Add session context handoff",
    baseCommit: "1111111111111111111111111111111111111111",
    integrationBranch: "troop/20261213-100000-fp01/integration",
    expectedIntegrationSha: "2222222222222222222222222222222222222222",
    contractVersion: 1,
    contractSha256: "abc123",
    status: "contract_review",
    createdAt: "2026-12-13T10:00:00Z",
    updatedAt: "2026-12-13T10:01:00Z",
    config: resolveRunConfig(),
    budget: {
      spawnsUsed: 1,
      inputTokens: 1000,
      outputTokens: 500,
      estimatedCostUsd: 0.05,
    },
    ...overrides,
  };
}

function makeTask(overrides?: Partial<TaskNode>): TaskNode {
  return {
    id: "auth-api",
    title: "Implement auth API handler",
    description: "Auth route implementation",
    dependsOn: [],
    ownedPaths: ["src/auth/api.ts"],
    acceptanceCriteria: ["Auth tests pass"],
    leaseHeld: false,
    status: "running",
    attempts: [],
    ...overrides,
  };
}

function makeNotRecommendedDraft(overrides?: Partial<ScoutDraft>): ScoutDraft {
  return {
    swarmRecommendation: {
      recommended: false,
      rationale: "Single small module change; worktree overhead is unnecessary.",
    },
    contractsMarkdown:
      "# Contract\n\n## API\n- Keep `parseToken(raw: string): Token | null` pure.\n",
    tasks: [
      {
        id: "auth-token",
        title: "Update token parser",
        description: "Handle optional expiry field in token parser.",
        dependsOn: [],
        ownedPaths: ["src/auth/token.ts"],
        acceptanceCriteria: ["Parses optional expiry"],
        verifyCommands: ["node --test test/token.test.ts"],
        skipPerMergeVerify: true,
        skipVerifier: true,
        complexity: "low",
        risk: "medium",
      },
      {
        id: "auth-tests",
        title: "Add token parser tests",
        description: "Cover expiry edge cases.",
        dependsOn: ["auth-token"],
        ownedPaths: ["test/token.test.ts", "src/auth/token.ts"],
        acceptanceCriteria: ["Parses optional expiry", "Rejects expired token"],
        verifyCommands: ["node --test test/token.test.ts"],
        complexity: "high",
        risk: "high",
      },
    ],
    suggestedPerMergeVerifyCommands: ["npm run typecheck"],
    suggestedFinalVerifyCommands: ["npm run typecheck", "npm test"],
    assumptions: ["Node 24"],
    risks: ["Clock skew"],
    ...overrides,
  };
}

function makeRichFakePi() {
  const events = new Map<
    string,
    Array<(ev: unknown, ctx: ExtensionContext) => unknown>
  >();
  const busListeners = new Map<string, Set<(data: unknown) => void>>();
  const commands = new Map<
    string,
    {
      handler: (args: string, ctx: ExtensionCommandContext) => Promise<void>;
    }
  >();
  const tools = new Map<string, ToolDefinition<any, any, any>>();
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
    registerEntryRenderer() {},
    registerMessageRenderer() {},
    appendEntry(customType: string, data?: unknown) {
      appendedEntries.push({ customType, data });
    },
    sendMessage(message: any, options?: any) {
      sentMessages.push({ message, options });
    },
    events: {
      emit(channel: string, data?: unknown) {
        for (const h of [...(busListeners.get(channel) ?? [])]) h(data);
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

  return { pi, commands, tools, appendedEntries, sentMessages };
}

function makeFakeCtx(opts?: {
  hasUI?: boolean;
  selects?: Array<string | undefined>;
  branchEntries?: unknown[];
  entries?: unknown[];
  throwSessionManager?: boolean;
}) {
  const notifications: Array<{ message: string; type?: string }> = [];
  const selectCalls: Array<{ title: string; options: string[] }> = [];
  const selectQueue = [...(opts?.selects ?? [])];

  const sessionManager = opts?.throwSessionManager
    ? {
        getSessionId: () => "sess-throw",
        getBranch: () => {
          throw new Error("corrupt session");
        },
        getEntries: () => {
          throw new Error("corrupt session");
        },
      }
    : {
        getSessionId: () => "sess-fp-1",
        getSessionFile: () => "/tmp/sess-fp-1.jsonl",
        ...(opts?.branchEntries !== undefined
          ? { getBranch: () => opts.branchEntries }
          : {}),
        ...(opts?.entries !== undefined ? { getEntries: () => opts.entries } : {}),
      };

  const ctx = {
    cwd: "/tmp/fake-repo",
    hasUI: opts?.hasUI ?? true,
    sessionManager,
    ui: {
      notify(message: string, type?: string) {
        notifications.push({ message, type });
      },
      setWidget() {},
      setStatus() {},
      async select(title: string, options: string[]) {
        selectCalls.push({ title, options: [...options] });
        return selectQueue.shift();
      },
      async input() {
        return undefined;
      },
      async editor() {
        return undefined;
      },
      async confirm() {
        return true;
      },
    },
  } as unknown as ExtensionCommandContext;

  return { ctx, notifications, selectCalls };
}

function makeMockController(initialSnap: TroopStatusSnapshotLike) {
  let snap = initialSnap;
  const calls: Array<{ method: string; args: unknown[] }> = [];

  const ctrl: TroopControllerLike = {
    getDraft: () => makeNotRecommendedDraft(),
    async rescout() {
      return makeNotRecommendedDraft();
    },
    async approveAndFreeze(draft, overrides) {
      calls.push({ method: "approveAndFreeze", args: [draft, overrides] });
      snap = {
        ...snap,
        run: { ...snap.run, status: "running", contractVersion: 1 },
        tasks: draft.tasks.map((t) =>
          makeTask({
            id: t.id,
            title: t.title,
            description: t.description,
            dependsOn: t.dependsOn,
            ownedPaths: t.ownedPaths,
            acceptanceCriteria: t.acceptanceCriteria,
            status: "pending",
          }),
        ),
      };
      return snap.run;
    },
    async waitUntilSettled() {
      calls.push({ method: "waitUntilSettled", args: [] });
      snap = { ...snap, run: { ...snap.run, status: "completed" } };
      return snap.run;
    },
    async pause() {
      calls.push({ method: "pause", args: [] });
      return snap.run;
    },
    async resume() {
      calls.push({ method: "resume", args: [] });
      return snap.run;
    },
    async retryTask(taskId, opts) {
      calls.push({ method: "retryTask", args: [taskId, opts] });
    },
    async skipTask(taskId, opts) {
      calls.push({ method: "skipTask", args: [taskId, opts] });
    },
    async addTask(input) {
      return makeTask({ id: input.id ?? "added", title: input.title });
    },
    async diagnose() {
      return makeNotRecommendedDraft();
    },
    async applyDiagnosis() {
      return [];
    },
    listProposals: () => [],
    async approveProposal() {
      throw new Error("not used");
    },
    async rejectProposal() {
      throw new Error("not used");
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
      return { mode: "live", taskId, message };
    },
    async diff(taskId) {
      calls.push({ method: "diff", args: [taskId] });
      return {
        stat: ` ${taskId ?? "all"} | 3 +++`,
        patch: "+diff",
        truncated: false,
      };
    },
    async apply(mode) {
      calls.push({ method: "apply", args: [mode] });
      return { ok: true, mode, strategyUsed: "ff", headSha: "33333333" };
    },
    async failRun() {},
    async abort() {
      calls.push({ method: "abort", args: [] });
      snap = { ...snap, run: { ...snap.run, status: "aborted" } };
    },
    async clean(opts) {
      calls.push({ method: "clean", args: [opts] });
    },
    getSnapshot: () => snap,
    inspectTask(taskId): TaskInspection {
      calls.push({ method: "inspectTask", args: [taskId] });
      const task = snap.tasks.find((t) => t.id === taskId);
      if (!task) throw new Error(`Unknown task "${taskId}"`);
      return { runId: snap.run.id, task, blackboard: [], proposals: [] };
    },
    getRecentAuditEvents: () => [],
    getLastDiagnostic: () => undefined,
    async shutdown() {
      calls.push({ method: "shutdown", args: [] });
    },
  };

  return { ctrl, calls };
}

describe("Chat-to-Scout session context extraction", () => {
  it("extracts user & assistant turns, collects repo-relative paths, ignores tool dumps/internal entries/troop echoes, and sanitizes controls", () => {
    const { ctx } = makeFakeCtx({
      branchEntries: [
        {
          type: "custom",
          customType: TROOP_MILESTONE_ENTRY_TYPE,
          data: { title: "Internal milestone" },
        },
        {
          type: "custom_message",
          customType: TROOP_WAKEUP_MESSAGE_TYPE,
          content: "Internal wakeup",
          display: true,
        },
        {
          type: "message",
          message: {
            role: "user",
            content: "/troop status auth-api",
          },
        },
        {
          type: "message",
          message: {
            role: "user",
            content:
              "Please fix token parsing in ./src/auth/token.ts and add coverage in test/token.test.ts (see https://example.com/docs/spec.md and /Users/me/secret.ts).",
          },
        },
        {
          type: "message",
          message: {
            role: "toolResult",
            content: [{ type: "text", text: "RAW TOOL OUTPUT SHOULD BE IGNORED" }],
          },
        },
        {
          type: "message",
          message: {
            role: "assistant",
            content: [
              { type: "toolCall", name: "read", arguments: { path: "src/secret.ts" } },
              {
                type: "text",
                text: "I checked \x1b[31msrc/auth/token.ts\x1b[0m and package.json.\x07 We should preserve backward compatibility.\x00",
              },
            ],
          },
        },
      ],
    });

    const summary = extractSessionContextForScout(ctx);
    assert.ok(summary);
    const refFilesLine = summary.split("\n")[0] ?? "";
    assert.equal(
      refFilesLine,
      "Referenced files: src/auth/token.ts, test/token.test.ts, package.json",
    );
    assert.doesNotMatch(refFilesLine, /example\.com/);
    assert.doesNotMatch(refFilesLine, /Users\/me\/secret\.ts/);
    assert.doesNotMatch(summary, /RAW TOOL OUTPUT/);
    assert.doesNotMatch(summary, /Internal milestone/);
    assert.doesNotMatch(summary, /Internal wakeup/);
    assert.doesNotMatch(summary, /\/troop status/);
    assert.match(summary, /- User: Please fix token parsing/);
    assert.match(summary, /- Assistant: I checked src\/auth\/token\.ts and package\.json\. We should preserve backward compatibility\./);
    assert.equal(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/.test(summary), false);
  });

  it("falls back to getEntries, survives missing/throwing sessionManager, returns undefined when empty, and strictly enforces maxChars", () => {
    const emptyCtx = makeFakeCtx({ branchEntries: [] }).ctx;
    assert.equal(extractSessionContextForScout(emptyCtx), undefined);

    const throwingCtx = makeFakeCtx({ throwSessionManager: true }).ctx;
    assert.equal(extractSessionContextForScout(throwingCtx), undefined);

    const noSmCtx = {} as ExtensionContext;
    assert.equal(extractSessionContextForScout(noSmCtx), undefined);

    const entriesOnlyCtx = makeFakeCtx({
      entries: [
        { type: "message", message: { role: "user", content: "Old turn ".repeat(40) } },
        { type: "message", message: { role: "assistant", content: "Middle turn ".repeat(40) } },
        {
          type: "message",
          message: {
            role: "user",
            content: "Latest requirement in src/cli/parse.ts: support --force-swarm flag.",
          },
        },
      ],
    }).ctx;

    const bounded = extractSessionContextForScout(entriesOnlyCtx, { maxChars: 240 });
    assert.ok(bounded);
    assert.ok(
      bounded.length <= 240,
      `Expected length <= 240, got ${bounded.length}`,
    );
    assert.match(bounded, /--force-swarm/);
  });
});

describe("Single-agent helpers (collapseDraftToSingleTask & buildSingleAgentHandoffMessage)", () => {
  it("collapses multi-task drafts into 1 consolidated scoped task and leaves <=1 task drafts unchanged", () => {
    const draft = makeNotRecommendedDraft();
    const collapsed = collapseDraftToSingleTask(draft, "Support token expiry");

    assert.equal(collapsed.tasks.length, 1);
    const task = collapsed.tasks[0]!;
    assert.equal(task.id, "auth-token");
    assert.deepEqual(task.dependsOn, []);
    assert.deepEqual(task.ownedPaths, ["src/auth/token.ts", "test/token.test.ts"]);
    assert.deepEqual(task.acceptanceCriteria, [
      "Parses optional expiry",
      "Rejects expired token",
    ]);
    assert.deepEqual(task.verifyCommands, ["node --test test/token.test.ts"]);
    assert.equal(task.skipPerMergeVerify, false);
    assert.equal(task.skipVerifier, false);
    assert.equal(task.complexity, "high");
    assert.equal(task.risk, "high");
    assert.match(task.description, /auth-token/);
    assert.match(task.description, /auth-tests/);

    const singleTaskDraft = makeNotRecommendedDraft({ tasks: [draft.tasks[0]!] });
    assert.equal(collapseDraftToSingleTask(singleTaskDraft, "Goal"), singleTaskDraft);
  });

  it("builds a bounded handoff prompt with rationale, contracts excerpt <= 2500 chars, and verify commands", () => {
    const hugeContracts = `# Contracts\n\n${"Important interface line.\n".repeat(300)}`;
    const draft = makeNotRecommendedDraft({ contractsMarkdown: hugeContracts });
    const msg = buildSingleAgentHandoffMessage("Add expiry parsing", draft);

    assert.match(msg, /\[PI-TROOP SINGLE-AGENT HANDOFF\]/);
    assert.match(msg, /Goal: Add expiry parsing/);
    assert.match(msg, /Single small module change/);
    assert.match(msg, /src\/auth\/token\.ts/);
    assert.match(msg, /npm run typecheck/);
    assert.match(msg, /node --test test\/token\.test\.ts/);
    assert.match(msg, /\[truncated\]/);

    const contractSection = msg
      .split("Key contract & interface notes:\n")[1]!
      .split("\n\nSuggested verification commands:")[0]!;
    assert.ok(contractSection.length <= 2500);
  });
});

describe("Extension wiring: chat handoff, single-agent fast-path, --force-swarm, and slug alias lookup", () => {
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

  it("parses --force-swarm on default, plan, and run commands without affecting existing command shapes", () => {
    assert.deepEqual(parseTroopCommand('"Small tweak" --force-swarm'), {
      kind: "run",
      goal: "Small tweak",
      yes: true,
      forceSwarm: true,
      configOverrides: {},
    });
    assert.deepEqual(parseTroopCommand('plan --force-swarm "Small tweak"'), {
      kind: "plan",
      goal: "Small tweak",
      forceSwarm: true,
      configOverrides: {},
    });
    assert.deepEqual(parseTroopCommand('run --yes --force-swarm "Small tweak"'), {
      kind: "run",
      goal: "Small tweak",
      yes: true,
      explicitYes: true,
      forceSwarm: true,
      configOverrides: {},
    });
  });

  it("auto-routes interactive /troop to single-agent fast-path when not recommended, passes sessionContext, and honors --force-swarm", async () => {
    const rich = makeRichFakePi();
    const seenSessionContexts: Array<string | undefined> = [];
    let currentMock = makeMockController(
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
        seenSessionContexts.push(opts.sessionContext);
        return { controller: currentMock.ctrl, draft: makeNotRecommendedDraft() };
      },
    };

    createPiTroopExtension(deps)(rich.pi);
    const troopCmd = rich.commands.get("troop")!;

    // 1. Interactive default `/troop "<goal>"` with recommended: false -> automatic single-agent fast-path
    const ui1 = makeFakeCtx({
      hasUI: true,
      branchEntries: [
        {
          type: "message",
          message: {
            role: "user",
            content: "Let's update src/auth/token.ts to accept exp timestamps.",
          },
        },
      ],
    });
    await troopCmd.handler('"Update token expiry"', ui1.ctx);

    assert.equal(seenSessionContexts.length, 1);
    assert.match(seenSessionContexts[0] ?? "", /src\/auth\/token\.ts/);
    assert.ok(currentMock.calls.some((c) => c.method === "abort"));
    assert.ok(currentMock.calls.some((c) => c.method === "clean"));
    assert.equal(
      currentMock.calls.some((c) => c.method === "approveAndFreeze"),
      false,
    );

    const milestone = rich.appendedEntries.find(
      (e) =>
        e.customType === TROOP_MILESTONE_ENTRY_TYPE &&
        (e.data as TroopMilestoneData).kind === "single_agent_routed",
    );
    assert.ok(milestone, "Expected single_agent_routed milestone");
    const renderedMilestone = renderMilestoneLines(
      milestone.data as TroopMilestoneData,
      100,
      false,
    );
    assert.match(renderedMilestone[0]!, /◆ \[troop\]/);

    assert.equal(rich.sentMessages.length, 1);
    assert.equal(rich.sentMessages[0]!.message.customType, TROOP_WAKEUP_MESSAGE_TYPE);
    assert.deepEqual(rich.sentMessages[0]!.options, {
      triggerTurn: true,
      deliverAs: "followUp",
    });
    assert.match(
      rich.sentMessages[0]!.message.content,
      /\[PI-TROOP SINGLE-AGENT HANDOFF\]/,
    );
    const renderedWakeup = renderWakeupLines(
      rich.sentMessages[0]!.message.details as TroopWakeupDetails,
      100,
      false,
    );
    assert.match(renderedWakeup[0]!, /single-agent fast-path/);

    // 2. Interactive `/troop "<goal>" --force-swarm` overrides fast-path and freezes swarm
    currentMock = makeMockController(
      makeSnapshot({ run: makeRun({ status: "contract_review" }) }),
    );
    const ui2 = makeFakeCtx({ hasUI: true });
    await troopCmd.handler('"Update token expiry" --force-swarm', ui2.ctx);
    assert.equal(
      currentMock.calls.some((c) => c.method === "approveAndFreeze"),
      true,
    );
    assert.equal(rich.sentMessages.length, 1, "No extra single-agent wakeup");

    // 3. Headless (`!hasUI`) collapses multi-task draft to 1 task and NEVER calls sendMessage
    currentMock = makeMockController(
      makeSnapshot({ run: makeRun({ status: "contract_review" }) }),
    );
    const headlessUi = makeFakeCtx({ hasUI: false });
    await troopCmd.handler('"Update token expiry"', headlessUi.ctx);
    const freezeCall = currentMock.calls.find(
      (c) => c.method === "approveAndFreeze",
    );
    assert.ok(freezeCall);
    const frozenDraft = freezeCall.args[0] as ScoutDraft;
    assert.equal(frozenDraft.tasks.length, 1);
    assert.equal(frozenDraft.tasks[0]!.id, "auth-token");
    assert.equal(rich.sentMessages.length, 1, "Headless must never triggerTurn");
    assert.ok(
      headlessUi.notifications.some((n) =>
        /Collapsed 2 tasks into 1 scoped task/.test(n.message),
      ),
    );

    // 4. Headless `--force-swarm` keeps all tasks uncollapsed
    currentMock = makeMockController(
      makeSnapshot({ run: makeRun({ status: "contract_review" }) }),
    );
    const headlessForceUi = makeFakeCtx({ hasUI: false });
    await troopCmd.handler('"Update token expiry" --force-swarm', headlessForceUi.ctx);
    const forcedFreeze = currentMock.calls.find(
      (c) => c.method === "approveAndFreeze",
    );
    assert.ok(forcedFreeze);
    assert.equal((forcedFreeze.args[0] as ScoutDraft).tasks.length, 2);
  });

  it("resolves short task prefixes & title keywords in /troop status/diff and orchestrator tools, and passes context on followup", async () => {
    const rich = makeRichFakePi();
    const snap = makeSnapshot({
      run: makeRun({ status: "running" }),
      tasks: [
        makeTask({
          id: "auth-api",
          title: "Implement auth API handler",
          status: "running",
        }),
        makeTask({
          id: "billing-webhooks",
          title: "Stripe invoice webhook receiver",
          status: "failed",
        }),
      ],
    });
    const mock = makeMockController(snap);
    let followupSessionContext: string | undefined;

    createPiTroopExtension({
      resolveRepoRoot: () => "/tmp/fake-repo",
      registerRoles: () => ({ ok: true, dispose() {} }),
      createFleetPublisher: (sid) => new FleetRunsPublisher(sid),
      createRunner: () => new FakeRunnerAdapter(),
      openActive: async () => mock.ctrl,
      openLatestRun: async () => mock.ctrl,
      startScout: async (_goal, opts) => {
        followupSessionContext = opts.sessionContext;
        return {
          controller: makeMockController(
            makeSnapshot({ run: makeRun({ status: "contract_review" }) }),
          ).ctrl,
          draft: makeNotRecommendedDraft({
            swarmRecommendation: { recommended: true, rationale: "ok" },
          }),
        };
      },
    })(rich.pi);

    const troopCmd = rich.commands.get("troop")!;
    const inspectTool = rich.tools.get("troop_inspect")!;
    const steerTool = rich.tools.get("troop_steer")!;
    const controlTool = rich.tools.get("troop_control")!;
    const ui = makeFakeCtx({
      hasUI: true,
      branchEntries: [
        {
          type: "message",
          message: {
            role: "user",
            content: "Please also cover webhook retries in src/billing/hooks.ts",
          },
        },
      ],
    });

    // CLI /troop status & diff with prefix and title keyword
    await troopCmd.handler("status auth", ui.ctx);
    assert.ok(
      mock.calls.some(
        (c) => c.method === "inspectTask" && c.args[0] === "auth-api",
      ),
    );
    await troopCmd.handler("diff Stripe", ui.ctx);
    assert.ok(
      mock.calls.some(
        (c) => c.method === "diff" && c.args[0] === "billing-webhooks",
      ),
    );

    // Non-existent task reports clear error
    await troopCmd.handler("status nonexistent", ui.ctx);
    assert.ok(
      ui.notifications.some(
        (n) => n.type === "error" && /not found/.test(n.message),
      ),
    );

    // Orchestrator tools resolve prefixes & keywords
    const inspRes = await inspectTool.execute(
      "t1",
      { action: "task", taskId: "AUTH" },
      undefined,
      undefined,
      ui.ctx as any,
    );
    assert.equal((inspRes.details as any).taskId, "auth-api");

    const diffRes = await inspectTool.execute(
      "t2",
      { action: "diff", taskId: "invoice" },
      undefined,
      undefined,
      ui.ctx as any,
    );
    assert.equal((diffRes.details as any).taskId, "billing-webhooks");

    const steerRes = await steerTool.execute(
      "t3",
      { action: "steer_task", taskId: "auth", message: "Preserve cookie header" },
      undefined,
      undefined,
      ui.ctx as any,
    );
    assert.equal((steerRes.details as any).taskId, "auth-api");
    assert.ok(
      mock.calls.some(
        (c) => c.method === "steerTask" && c.args[0] === "auth-api",
      ),
    );

    const retryRes = await steerTool.execute(
      "t4",
      { action: "retry_task", taskId: "Stripe", message: "Verify signature" },
      undefined,
      undefined,
      ui.ctx as any,
    );
    assert.equal((retryRes.details as any).taskId, "billing-webhooks");
    assert.ok(
      mock.calls.some(
        (c) => c.method === "retryTask" && c.args[0] === "billing-webhooks",
      ),
    );

    const skipRes = await controlTool.execute(
      "t5",
      { action: "skip_task", taskId: "bill" },
      undefined,
      undefined,
      ui.ctx as any,
    );
    assert.equal((skipRes.details as any).taskId, "billing-webhooks");
    assert.ok(
      mock.calls.some(
        (c) => c.method === "skipTask" && c.args[0] === "billing-webhooks",
      ),
    );

    // Orchestrator context documents short slug/prefix addressing
    const ctxBlock = buildTroopOrchestratorContext(snap, null);
    assert.ok(ctxBlock);
    assert.match(ctxBlock, /semantic slugs|unique prefixes/i);

    // Follow-up run includes compact recent session context
    await mock.ctrl.waitUntilSettled();
    await steerTool.execute(
      "t6",
      { action: "followup", message: "Add retry jitter" },
      undefined,
      undefined,
      ui.ctx as any,
    );
    assert.ok(followupSessionContext);
    assert.match(followupSessionContext, /src\/billing\/hooks\.ts/);
  });

  it("formats verifier_skipped, final_verifier_verdict, lenses, complexity/risk badges, and complexityModels cleanly", () => {
    const draft = makeNotRecommendedDraft();
    const summary = formatContractReviewSummary(draft);
    assert.match(summary, /auth-token: Update token parser \[complexity=low, risk=medium, skipPerMergeVerify, skipVerifier\]/);
    assert.match(summary, /auth-tests: Add token parser tests \[complexity=high, risk=high\]/);

    const inspectionText = formatTaskInspection({
      runId: "r1",
      task: makeTask({ complexity: "high", risk: "medium" }),
      blackboard: [],
      proposals: [],
    });
    assert.match(inspectionText, /Flags: complexity=high, risk=medium/);

    const events: TroopEvent[] = [
      {
        schemaVersion: 1,
        timestamp: "2026-12-13T10:01:00Z",
        runId: "r1",
        type: "verifier_skipped",
        taskId: "auth-token",
        attempt: 1,
        policy: "adaptive",
        reasons: ["low risk", "small diff (12 lines)"],
      },
      {
        schemaVersion: 1,
        timestamp: "2026-12-13T10:02:00Z",
        runId: "r1",
        type: "verifier_verdict",
        taskId: "auth-tests",
        attempt: 1,
        lenses: ["security", "test_gaps"],
        verifierRetry: 0,
        verdict: { pass: true, blockers: [], nonBlockingNotes: [] },
      },
      {
        schemaVersion: 1,
        timestamp: "2026-12-13T10:03:00Z",
        runId: "r1",
        type: "final_verifier_verdict",
        lenses: ["contracts", "correctness"],
        verifierRetry: 0,
        verdict: {
          pass: false,
          blockers: [
            {
              category: "correctness_bug",
              path: "src/auth/token.ts",
              description: "Off-by-one expiry check",
              requiredFix: "Use <= instead of <",
            },
          ],
          nonBlockingNotes: [],
        },
      },
    ];
    const logs = formatAuditLogs(events, { runId: "r1" });
    assert.match(
      logs,
      /verifier_skipped \[auth-token\] — attempt #1 skipped \(policy=adaptive: low risk; small diff \(12 lines\)\)/,
    );
    assert.match(
      logs,
      /verifier_verdict \[auth-tests\] — attempt #1 PASS \[security,test_gaps\]/,
    );
    assert.match(
      logs,
      /final_verifier_verdict — REJECT \(1 blocker\(s\)\) \[contracts,correctness\]/,
    );

    const effective = loadEffectiveConfig(null, {
      homeDir: "/nonexistent",
      env: {},
    });
    effective.config.complexityModels = {
      low: { model: "anthropic/claude-haiku-4", thinking: "low" },
      high: { model: "anthropic/claude-opus-4", thinking: "high" },
    };
    const formattedCfg = formatEffectiveConfig(effective);
    assert.match(
      formattedCfg,
      /complexityModels: low=anthropic\/claude-haiku-4:low, high=anthropic\/claude-opus-4:high/,
    );
  });
});

function makeSnapshot(
  overrides?: Partial<TroopStatusSnapshotLike>,
): TroopStatusSnapshotLike {
  return {
    run: makeRun(),
    tasks: [makeTask()],
    blackboardCount: 0,
    contractsMarkdown: "# Contracts",
    activeWorkers: 0,
    mergeQueueDepth: 0,
    ...overrides,
  };
}
