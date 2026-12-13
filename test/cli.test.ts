import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
  createPiTroopExtension,
  type TroopControllerLike,
  type PiTroopExtensionDeps,
} from "../extensions/index.ts";
import {
  formatContractReviewSummary,
  formatEffectiveConfig,
  formatHelpText,
  formatStatusReport,
  formatWidgetLines,
  formatContractsExcerpt,
  parseTroopCommand,
  REMOVED_SUBCOMMAND_HINTS,
  RETIRED_FLAG_HINTS,
  tokenizeArgs,
  type TroopStatusSnapshotLike,
} from "../src/cli-format.ts";
import { resolveRunConfig } from "../src/config.ts";
import { TroopLifecycleCoordinator } from "../src/extension/completion.ts";
import { resolveRunEffectiveOverridesWithTrust } from "../src/extension/configure-ui.ts";
import { FakeRunnerAdapter } from "../src/runner/fake.ts";
import {
  FleetRunsPublisher,
  SUBAGENT_RPC_READY_EVENT,
} from "../src/runner/pi-subagents.ts";
import {
  loadEffectiveConfig,
  loadGlobalConfig,
  loadProjectConfig,
  saveGlobalConfig,
  saveProjectConfig,
} from "../src/user-config.ts";
import type {
  BlackboardEntry,
  ScoutDraft,
  SwarmRun,
  TaskInspection,
  TaskNode,
  TroopEvent,
} from "../src/types.ts";

function makeRun(overrides?: Partial<SwarmRun>): SwarmRun {
  return {
    schemaVersion: 1,
    id: "20261210-150000-abc123",
    goal: "Refactor storage layer",
    baseCommit: "1111111111111111111111111111111111111111",
    integrationBranch: "troop/20261210-150000-abc123/integration",
    expectedIntegrationSha: "2222222222222222222222222222222222222222",
    contractVersion: 1,
    contractSha256: "abc",
    status: "running",
    createdAt: "2026-12-10T15:00:00Z",
    updatedAt: "2026-12-10T15:01:00Z",
    config: resolveRunConfig({ maxBudgetUsd: 5, maxTotalSpawns: 20 }),
    budget: {
      spawnsUsed: 4,
      inputTokens: 12_000,
      outputTokens: 3_400,
      estimatedCostUsd: 0.42,
    },
    ...overrides,
  };
}

function makeTask(overrides?: Partial<TaskNode>): TaskNode {
  return {
    id: "t1",
    title: "Implement store",
    description: "SQLite store",
    dependsOn: [],
    ownedPaths: ["src/store.ts"],
    acceptanceCriteria: ["Tests pass"],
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
      makeTask({ id: "t0", title: "Types", status: "integrated" }),
      makeTask({
        id: "t1",
        title: "Worker A",
        status: "running",
        leaseHeld: true,
        ownedPaths: ["src/a.ts"],
      }),
      makeTask({
        id: "t2",
        title: "Worker B",
        status: "queued_for_merge",
        leaseHeld: true,
        ownedPaths: ["src/b.ts"],
      }),
    ],
    blackboardCount: 2,
    contractsMarkdown: "# Contract v1",
    activeWorkers: 1,
    mergeQueueDepth: 1,
    ...overrides,
  };
}

function makeDraft(overrides?: Partial<ScoutDraft>): ScoutDraft {
  return {
    swarmRecommendation: {
      recommended: true,
      rationale: "4 independent modules with clean seams",
    },
    contractsMarkdown:
      "# Contract\n\n## Types\n```ts\nexport type Id = string;\n```",
    tasks: [
      {
        id: "t0",
        title: "Shared types",
        description: "Define shared types",
        dependsOn: [],
        ownedPaths: ["src/types.ts"],
        acceptanceCriteria: ["Compiles cleanly"],
        skipVerifier: true,
      },
      {
        id: "t1",
        title: "Core impl",
        description: "Implement core",
        dependsOn: ["t0"],
        ownedPaths: ["src/core.ts"],
        acceptanceCriteria: ["Unit tests pass"],
        skipPerMergeVerify: true,
      },
    ],
    suggestedPerMergeVerifyCommands: ["npm test"],
    suggestedFinalVerifyCommands: ["npm run check", "npm test"],
    suggestedWorktreeSetupCommand: "npm ci --offline",
    suggestedPreserveVerifyCachePaths: [".turbo"],
    assumptions: ["Node 24+"],
    risks: ["Migration edge case"],
    ...overrides,
  };
}

describe("tokenizeArgs & parseTroopCommand", () => {
  it("tokenizes quoted strings and escapes cleanly", () => {
    const res = tokenizeArgs(
      'configure set worktreeSetupCommand "npm ci \\"--offline\\"" \'--project\'',
    );
    assert.deepEqual(res, {
      ok: true,
      tokens: [
        "configure",
        "set",
        "worktreeSetupCommand",
        'npm ci "--offline"',
        "--project",
      ],
    });

    const bad = tokenizeArgs('"unterminated goal');
    assert.equal(bad.ok, false);
  });

  it("parses all minimal RFC-0004 slash commands accurately", () => {
    assert.deepEqual(parseTroopCommand(""), { kind: "help" });
    assert.deepEqual(parseTroopCommand("help"), { kind: "help" });
    assert.deepEqual(parseTroopCommand("--help"), { kind: "help" });
    assert.deepEqual(parseTroopCommand("-h"), { kind: "help" });
    assert.equal(parseTroopCommand("help --all").kind, "error");

    assert.deepEqual(parseTroopCommand("status"), { kind: "status" });
    assert.deepEqual(parseTroopCommand("status t1"), {
      kind: "status",
      taskId: "t1",
    });
    assert.deepEqual(parseTroopCommand("status --logs"), {
      kind: "status",
      logs: true,
    });
    assert.deepEqual(parseTroopCommand("status --logs 50"), {
      kind: "status",
      logs: true,
      limit: 50,
    });
    assert.deepEqual(parseTroopCommand("status --logs=999"), {
      kind: "status",
      logs: true,
      limit: 200,
    });
    assert.equal(parseTroopCommand("status t1 --logs").kind, "error");

    assert.deepEqual(parseTroopCommand("diff"), { kind: "diff" });
    assert.deepEqual(parseTroopCommand("diff t1"), {
      kind: "diff",
      taskId: "t1",
    });
    assert.equal(parseTroopCommand("diff t1 t2").kind, "error");

    assert.deepEqual(parseTroopCommand("undo"), { kind: "undo" });
    assert.equal(parseTroopCommand("undo extra").kind, "error");

    assert.deepEqual(parseTroopCommand("stop"), { kind: "stop", force: false });
    assert.deepEqual(parseTroopCommand("exit"), { kind: "stop", force: false });
    assert.deepEqual(parseTroopCommand("stop --force"), {
      kind: "stop",
      force: true,
    });
    assert.deepEqual(parseTroopCommand("exit -f"), {
      kind: "stop",
      force: true,
    });
    assert.equal(parseTroopCommand("stop extra").kind, "error");
  });

  it("parses /troop [--plan] goal shortcut and single-word typo guard", () => {
    assert.deepEqual(parseTroopCommand('"Add OAuth login"'), {
      kind: "goal",
      goal: "Add OAuth login",
      plan: false,
    });
    assert.deepEqual(parseTroopCommand('--plan "Add OAuth login"'), {
      kind: "goal",
      goal: "Add OAuth login",
      plan: true,
    });
    assert.deepEqual(parseTroopCommand('"Add OAuth login" --plan'), {
      kind: "goal",
      goal: "Add OAuth login",
      plan: true,
    });
    assert.deepEqual(parseTroopCommand("Add OAuth login"), {
      kind: "goal",
      goal: "Add OAuth login",
      plan: false,
    });
    assert.deepEqual(parseTroopCommand("--plan Add OAuth login"), {
      kind: "goal",
      goal: "Add OAuth login",
      plan: true,
    });
    assert.equal(parseTroopCommand("--plan").kind, "error");

    const typo = parseTroopCommand("stauts");
    assert.equal(typo.kind, "error");
    if (typo.kind === "error") {
      assert.match(typo.message, /Unknown \/troop subcommand "stauts"/);
    }

    // Prototype-chain goal words do not crash or mis-dispatch
    for (const word of ["constructor", "toString", "valueOf", "__proto__"]) {
      const quoted = parseTroopCommand(`"${word}"`);
      assert.deepEqual(quoted, { kind: "goal", goal: word, plan: false });
      const unquoted = parseTroopCommand(word);
      assert.equal(unquoted.kind, "error");
    }
  });

  it("rejects every removed/legacy subcommand and retired flag with actionable hints", () => {
    for (const sub of Object.keys(REMOVED_SUBCOMMAND_HINTS)) {
      const res = parseTroopCommand(sub);
      assert.equal(res.kind, "error", sub);
      if (res.kind === "error") {
        assert.match(res.message, new RegExp(`/troop ${sub} was removed`));
      }
    }

    for (const flag of Object.keys(RETIRED_FLAG_HINTS)) {
      const res = parseTroopCommand(`"Refactor auth" ${flag}`);
      assert.equal(res.kind, "error", flag);
      if (res.kind === "error") {
        assert.match(res.message, /was retired/);
      }
    }
  });

  it("parses /troop configure subcommands accurately", () => {
    assert.deepEqual(parseTroopCommand("configure"), {
      kind: "configure",
      action: "wizard",
    });
    assert.deepEqual(parseTroopCommand("configure show"), {
      kind: "configure",
      action: "show",
    });
    assert.deepEqual(
      parseTroopCommand(
        "configure set worker.model anthropic/claude-sonnet-4:high",
      ),
      {
        kind: "configure",
        action: "set",
        key: "worker.model",
        value: "anthropic/claude-sonnet-4:high",
        scope: "global",
      },
    );
    assert.deepEqual(
      parseTroopCommand(
        'configure set worktreeSetupCommand "npm ci" --project',
      ),
      {
        kind: "configure",
        action: "set",
        key: "worktreeSetupCommand",
        value: "npm ci",
        scope: "project",
      },
    );
    assert.deepEqual(
      parseTroopCommand("configure unset maxBudgetUsd --project"),
      {
        kind: "configure",
        action: "unset",
        key: "maxBudgetUsd",
        scope: "project",
      },
    );
    assert.deepEqual(parseTroopCommand("configure reset --project"), {
      kind: "configure",
      action: "reset",
      scope: "project",
    });
    assert.equal(parseTroopCommand("configure bogus").kind, "error");
  });
});

describe("Status, widget & contract review formatters", () => {
  it("formats status report with pause hints, tasks, and budget", () => {
    const running = formatStatusReport(makeSnapshot());
    assert.match(running, /pi-troop run 20261210-150000-abc123/);
    assert.match(running, /Status: running \| Contract: v1/);
    assert.match(running, /Budget: \$0\.42 \/ \$5\.00/);
    assert.match(running, /t1 \[running\] Worker A/);
    assert.match(running, /Next: \/troop diff  \|  \/troop stop/);

    const pausedBudget = formatStatusReport(
      makeSnapshot({
        run: makeRun({ status: "paused", pauseReason: "budget_exceeded" }),
      }),
    );
    assert.match(pausedBudget, /paused \(budget_exceeded\)/);
    assert.match(pausedBudget, /maxBudgetUsd/);

    const completedApplied = formatStatusReport(
      makeSnapshot({
        run: makeRun({
          status: "completed",
          appliedHeadSha: "3333333333333333333333333333333333333333",
        }),
      }),
    );
    assert.match(completedApplied, /Next: \/troop diff  \|  \/troop undo/);
  });

  it("formats effective config with source badges and untrusted project shell commands notice", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-troop-fmt-cfg-"));
    try {
      const homeDir = path.join(tmp, "home");
      const repoRoot = path.join(tmp, "repo");
      fs.mkdirSync(repoRoot, { recursive: true });
      saveGlobalConfig({ maxConcurrency: 6 }, { homeDir, env: {} });
      saveProjectConfig(repoRoot, {
        finalVerifyCommands: ["npm test"],
        worktreeSetupCommand: "npm ci",
      });
      const effective = loadEffectiveConfig(repoRoot, { homeDir, env: {} });
      const text = formatEffectiveConfig(effective);
      assert.match(text, /maxConcurrency/);
      assert.match(text, /\[global\]/);
      assert.match(text, /Untrusted project shell commands/i);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("formats compact widget lines and returns empty array for null snapshot", () => {
    assert.deepEqual(formatWidgetLines(null), []);
    const lines = formatWidgetLines(makeSnapshot());
    assert.ok(lines.length >= 3);
    assert.match(lines[0], /pi-troop \[20261210-150000-abc123\] running/);
    assert.match(lines[1], /tasks: 1\/3 done/);
  });

  it("formats contract review summary and contracts excerpt cleanly", () => {
    const out = formatContractReviewSummary(makeDraft());
    assert.match(out, /Swarm recommended:/);
    assert.match(out, /Wave 0:/);
    assert.match(out, /Wave 1:/);
    assert.match(out, /t0: Shared types/);
    assert.match(out, /t1: Core impl/);

    const notRec = formatContractReviewSummary(
      makeDraft({
        swarmRecommendation: {
          recommended: false,
          rationale: "Single small file",
        },
      }),
    );
    assert.match(notRec, /\[WARNING\] Swarm NOT recommended/);

    const longMd = Array.from(
      { length: 60 },
      (_, i) => (i % 10 === 0 ? `## Section ${i}` : `Line ${i}`),
    ).join("\n");
    const excerpt = formatContractsExcerpt(longMd, { maxLines: 20 });
    assert.equal(excerpt.abridged, true);
    assert.match(excerpt.text, /## Section 0/);
  });
});

describe("extensions/index.ts Pi wiring & lifecycle", () => {
  const prevChildEnv = process.env.PI_SUBAGENT_CHILD;
  const prevGlobalCfgEnv = process.env.PI_TROOP_GLOBAL_CONFIG;
  let isolatedTmpDir: string | null = null;

  beforeEach(() => {
    isolatedTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-troop-ext-"));
    process.env.PI_TROOP_GLOBAL_CONFIG = path.join(
      isolatedTmpDir,
      "global-troop.json",
    );
  });

  afterEach(() => {
    if (prevChildEnv === undefined) {
      delete process.env.PI_SUBAGENT_CHILD;
    } else {
      process.env.PI_SUBAGENT_CHILD = prevChildEnv;
    }
    if (prevGlobalCfgEnv === undefined) {
      delete process.env.PI_TROOP_GLOBAL_CONFIG;
    } else {
      process.env.PI_TROOP_GLOBAL_CONFIG = prevGlobalCfgEnv;
    }
    if (isolatedTmpDir) {
      fs.rmSync(isolatedTmpDir, { recursive: true, force: true });
      isolatedTmpDir = null;
    }
  });

  function makeFakePi() {
    const events = new Map<
      string,
      (ev: unknown, ctx: ExtensionContext) => unknown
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
    const tools = new Map<
      string,
      {
        name: string;
        execute: (
          toolCallId: string,
          params: Record<string, unknown>,
          signal: AbortSignal | undefined,
          onUpdate: unknown,
          ctx: ExtensionContext,
        ) => Promise<{
          content: Array<{ type: string; text: string }>;
          details?: unknown;
        }>;
      }
    >();
    const sentMessages: Array<{ message: unknown; options?: unknown }> = [];
    const sentUserMessages: Array<{ content: string; options?: unknown }> = [];
    const appendedEntries: Array<{ customType: string; data: unknown }> = [];

    const pi = {
      on(name: string, handler: (ev: unknown, ctx: ExtensionContext) => unknown) {
        events.set(name, handler);
        return () => events.delete(name);
      },
      registerCommand(
        name: string,
        opts: {
          description?: string;
          getArgumentCompletions?: (prefix: string) => unknown;
          handler: (args: string, ctx: ExtensionCommandContext) => Promise<void>;
        },
      ) {
        commands.set(name, opts);
      },
      registerTool(def: {
        name: string;
        execute: (
          toolCallId: string,
          params: Record<string, unknown>,
          signal: AbortSignal | undefined,
          onUpdate: unknown,
          ctx: ExtensionContext,
        ) => Promise<{
          content: Array<{ type: string; text: string }>;
          details?: unknown;
        }>;
      }) {
        tools.set(def.name, def);
      },
      sendMessage(message: unknown, options?: unknown) {
        sentMessages.push({ message, options });
      },
      sendUserMessage(content: string, options?: unknown) {
        sentUserMessages.push({ content, options });
      },
      appendEntry(customType: string, data: unknown) {
        appendedEntries.push({ customType, data });
      },
      events: {
        emit(channel: string, data?: unknown) {
          const handlers = busListeners.get(channel);
          if (!handlers) return;
          for (const handler of [...handlers]) {
            handler(data);
          }
        },
        on(channel: string, handler: (data: unknown) => void) {
          let set = busListeners.get(channel);
          if (!set) {
            set = new Set();
            busListeners.set(channel, set);
          }
          set.add(handler);
          return () => {
            set?.delete(handler);
          };
        },
      },
    } as unknown as ExtensionAPI;

    return {
      pi,
      events,
      commands,
      tools,
      sentMessages,
      sentUserMessages,
      appendedEntries,
      busListeners,
    };
  }

  function makeFakeCtx(opts?: {
    hasUI?: boolean;
    cwd?: string;
    selects?: Array<string | undefined>;
    inputs?: Array<string | undefined>;
    editors?: Array<string | undefined>;
    confirms?: boolean[];
    availableModels?: Array<{ provider?: string; id: string } | string>;
  }) {
    const notifications: Array<{ message: string; type?: string }> = [];
    const widgets: Array<{
      key: string;
      content: unknown;
      options?: { placement?: string };
    }> = [];
    const statuses: Array<{ key: string; text: string | undefined }> = [];
    const selectCalls: Array<{ title: string; options: string[] }> = [];
    const inputCalls: Array<{ title: string; prefill?: string }> = [];
    const editorCalls: Array<{ title: string; prefill?: string }> = [];
    const confirmCalls: Array<{ title: string; message?: string }> = [];
    const selectQueue = [...(opts?.selects ?? [])];
    const inputQueue = [...(opts?.inputs ?? [])];
    const editorQueue = [...(opts?.editors ?? [])];
    const confirmQueue = [...(opts?.confirms ?? [])];

    const ctx = {
      cwd: opts?.cwd ?? "/tmp/fake-repo",
      hasUI: opts?.hasUI ?? true,
      ...(opts?.availableModels !== undefined
        ? {
            modelRegistry: {
              getAvailable: () => opts.availableModels,
            },
          }
        : {}),
      sessionManager: {
        getSessionId: () => "sess-1",
        getSessionFile: () => "/tmp/sess-1.jsonl",
      },
      ui: {
        notify(message: string, type?: string) {
          notifications.push({ message, type });
        },
        setWidget(
          key: string,
          content: unknown,
          options?: { placement?: string },
        ) {
          widgets.push({ key, content, options });
        },
        setStatus(key: string, text: string | undefined) {
          statuses.push({ key, text });
        },
        async select(title: string, options: string[]) {
          selectCalls.push({ title, options: [...options] });
          return selectQueue.shift();
        },
        async input(title: string, prefill?: string) {
          inputCalls.push({ title, prefill });
          return inputQueue.shift();
        },
        async editor(title: string, prefill?: string) {
          editorCalls.push({ title, prefill });
          return editorQueue.shift();
        },
        async confirm(title: string, message?: string) {
          confirmCalls.push({ title, message });
          return confirmQueue.shift() ?? true;
        },
      },
    } as unknown as ExtensionCommandContext;

    function renderWidgetEntry(
      entry: { content: unknown } | undefined,
      width = 120,
      theme?: unknown,
    ): string[] {
      if (!entry?.content) return [];
      if (Array.isArray(entry.content)) return entry.content as string[];
      if (typeof entry.content === "function") {
        const comp = (
          entry.content as (
            tui: unknown,
            theme: unknown,
          ) => { render(w: number): string[] }
        )(undefined, theme);
        return comp.render(width);
      }
      return [];
    }

    return {
      ctx,
      notifications,
      widgets,
      statuses,
      selectCalls,
      inputCalls,
      editorCalls,
      confirmCalls,
      renderWidgetEntry,
    };
  }

  function makeFakeController(
    initialSnap = makeSnapshot(),
    fakeOpts?: {
      blackboard?: BlackboardEntry[];
      auditEvents?: TroopEvent[];
    },
  ) {
    let snap = initialSnap;
    const calls: Array<{ method: string; args: unknown[] }> = [];

    const ctrl: TroopControllerLike = {
      async waitUntilSettled() {
        calls.push({ method: "waitUntilSettled", args: [] });
        return snap.run;
      },
      async pause(opts) {
        calls.push({ method: "pause", args: [opts] });
        snap = {
          ...snap,
          run: {
            ...snap.run,
            status: "paused",
            pauseReason: opts?.reason ?? "user",
          },
        };
      },
      async resume(opts) {
        calls.push({ method: "resume", args: [opts] });
        snap = {
          ...snap,
          run: { ...snap.run, status: "running", pauseReason: undefined },
        };
      },
      async diff(taskId) {
        calls.push({ method: "diff", args: [taskId] });
        return {
          stat: " src/a.ts | 3 +++",
          patch: "+export const a = 1;",
          truncated: false,
        };
      },
      async apply(mode, branchName) {
        calls.push({ method: "apply", args: [mode, branchName] });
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
        snap = {
          ...snap,
          run: { ...snap.run, appliedHeadSha: undefined },
        };
        return {
          ok: true,
          branchName: "main",
          revertedFromSha: snap.run.expectedIntegrationSha,
          restoredHeadSha: snap.run.baseCommit,
        };
      },
      async abort() {
        calls.push({ method: "abort", args: [] });
        snap = { ...snap, run: { ...snap.run, status: "aborted" } };
      },
      async clean(opts) {
        calls.push({ method: "clean", args: [opts] });
      },
      getSnapshot() {
        return snap;
      },
      inspectTask(taskId): TaskInspection {
        calls.push({ method: "inspectTask", args: [taskId] });
        const task =
          snap.tasks.find((t) => t.id === taskId) ??
          makeTask({ id: taskId, title: `Task ${taskId}` });
        return {
          runId: snap.run.id,
          task,
          blackboard: (fakeOpts?.blackboard ?? []).filter(
            (b) => b.taskId === taskId,
          ),
          proposals: [],
          activeActivity: snap.activeWorkerActivities?.[taskId],
        };
      },
      getBlackboard(opts) {
        calls.push({ method: "getBlackboard", args: [opts] });
        const all = fakeOpts?.blackboard ?? [];
        const filtered = opts?.taskId
          ? all.filter((b) => b.taskId === opts.taskId)
          : all;
        return opts?.limit ? filtered.slice(-opts.limit) : filtered;
      },
      getRecentAuditEvents(limit = 20) {
        calls.push({ method: "getRecentAuditEvents", args: [limit] });
        const evs = fakeOpts?.auditEvents ?? [];
        return evs.slice(-limit);
      },
      getLastDiagnostic() {
        return snap.lastDiagnostic;
      },
      async shutdown() {
        calls.push({ method: "shutdown", args: [] });
      },
    };

    return {
      ctrl,
      calls,
      setSnapshot(next: TroopStatusSnapshotLike) {
        snap = next;
      },
    };
  }

  function makeBaseDeps(
    overrides?: Partial<PiTroopExtensionDeps>,
  ): PiTroopExtensionDeps {
    return {
      resolveRepoRoot: () => "/tmp/fake-repo",
      registerRoles: () => ({ ok: true, dispose() {} }),
      createFleetPublisher: (id) => new FleetRunsPublisher(id),
      createRunner: () => new FakeRunnerAdapter(),
      createFromPlan: async () => makeFakeController().ctrl,
      openActive: async () => null,
      openLatestRun: async () => null,
      ...overrides,
    };
  }

  it("exits immediately when PI_SUBAGENT_CHILD=1 without registering commands, tools, or hooks", () => {
    process.env.PI_SUBAGENT_CHILD = "1";
    const fakePi = makeFakePi();
    const ext = createPiTroopExtension(makeBaseDeps());
    ext(fakePi.pi);
    assert.equal(fakePi.commands.size, 0);
    assert.equal(fakePi.tools.size, 0);
    assert.equal(fakePi.events.size, 0);
  });

  it("handles session_start reconciliation, widget updates, zero-LLM commands (status/diff/undo/stop), bare /troop, and session_shutdown", async () => {
    const fakeCtrl = makeFakeController(
      makeSnapshot({
        run: makeRun({ status: "paused", pauseReason: "recovered" }),
      }),
      {
        auditEvents: [
          {
            schemaVersion: 1,
            timestamp: "2026-12-10T15:00:05Z",
            runId: "20261210-150000-abc123",
            type: "run_created",
            goal: "Refactor storage layer",
            baseCommit: "11111111",
          },
        ],
      },
    );
    let disposedRoles = false;
    let disposedRunner = false;
    const fakePi = makeFakePi();
    const ext = createPiTroopExtension(
      makeBaseDeps({
        registerRoles: () => ({
          ok: true,
          dispose() {
            disposedRoles = true;
          },
        }),
        createRunner: () =>
          Object.assign(new FakeRunnerAdapter(), {
            dispose() {
              disposedRunner = true;
            },
          }),
        openActive: async () =>
          fakeCtrl.ctrl.getSnapshot().run.status === "aborted"
            ? null
            : fakeCtrl.ctrl,
      }),
    );
    ext(fakePi.pi);

    // Verify 5 RFC-0004 tools registered and NO tool_call lock hook
    assert.deepEqual(
      [...fakePi.tools.keys()].sort(),
      [
        "troop_control",
        "troop_dispatch",
        "troop_inspect",
        "troop_scout",
        "troop_update",
      ],
    );
    assert.equal(fakePi.events.has("tool_call"), false);

    const fakeCtx = makeFakeCtx();
    await fakePi.events.get("session_start")!({}, fakeCtx.ctx);
    assert.ok(
      fakeCtx.notifications.some((n) =>
        /Recovered pi-troop wave .* \(paused\)/.test(n.message),
      ),
    );
    assert.ok(fakeCtx.widgets.length >= 1);

    const cmd = fakePi.commands.get("troop")!;
    // Bare /troop shows status when active (no modal select!)
    await cmd.handler("", fakeCtx.ctx);
    assert.equal(fakeCtx.selectCalls.length, 0);
    assert.ok(
      fakeCtx.notifications.some((n) =>
        /pi-troop run 20261210-150000-abc123/.test(n.message),
      ),
    );

    // /troop status <taskId> and --logs
    await cmd.handler("status t1", fakeCtx.ctx);
    assert.ok(fakeCtrl.calls.some((c) => c.method === "inspectTask"));
    await cmd.handler("status --logs 10", fakeCtx.ctx);
    assert.ok(fakeCtrl.calls.some((c) => c.method === "getRecentAuditEvents"));

    // /troop diff
    await cmd.handler("diff t1", fakeCtx.ctx);
    assert.ok(fakeCtrl.calls.some((c) => c.method === "diff"));

    // /troop undo
    await cmd.handler("undo", fakeCtx.ctx);
    assert.ok(fakeCtrl.calls.some((c) => c.method === "undo"));

    // /troop stop --force
    await cmd.handler("stop --force", fakeCtx.ctx);
    assert.ok(fakeCtrl.calls.some((c) => c.method === "abort"));
    assert.ok(fakeCtrl.calls.some((c) => c.method === "clean"));

    // Bare /troop when idle shows help
    const idleCtx = makeFakeCtx();
    await cmd.handler("", idleCtx.ctx);
    assert.ok(
      idleCtx.notifications.some((n) => /troop_dispatch/.test(n.message)),
    );

    // session_shutdown tears down services cleanly
    await fakePi.events.get("session_shutdown")!({}, fakeCtx.ctx);
    assert.equal(disposedRoles, true);
    assert.equal(disposedRunner, true);
  });

  it("handles /troop [--plan] '<goal>' via pi.sendUserMessage in UI and fails cleanly in headless", async () => {
    const fakePi = makeFakePi();
    const ext = createPiTroopExtension(makeBaseDeps());
    ext(fakePi.pi);
    const cmd = fakePi.commands.get("troop")!;

    const uiCtx = makeFakeCtx({ hasUI: true });
    await cmd.handler('"Build auth service"', uiCtx.ctx);
    assert.equal(fakePi.sentUserMessages.length, 1);
    assert.match(fakePi.sentUserMessages[0]!.content, /Build auth service/);
    assert.match(fakePi.sentUserMessages[0]!.content, /troop_scout/);
    assert.match(fakePi.sentUserMessages[0]!.content, /troop_dispatch/);
    assert.deepEqual(fakePi.sentUserMessages[0]!.options, {
      deliverAs: "followUp",
    });

    await cmd.handler('--plan "Build billing module"', uiCtx.ctx);
    assert.equal(fakePi.sentUserMessages.length, 2);
    assert.match(
      fakePi.sentUserMessages[1]!.content,
      /wait for my confirmation before calling `troop_dispatch`/,
    );

    // Headless refusal
    const headlessCtx = makeFakeCtx({ hasUI: false });
    await cmd.handler('"Build auth service"', headlessCtx.ctx);
    assert.equal(fakePi.sentUserMessages.length, 2);
    assert.ok(
      headlessCtx.notifications.some(
        (n) => n.type === "error" && /pi -p/.test(n.message),
      ),
    );
  });

  it("handles /troop status cleanly when no active run exists", async () => {
    const fakePi = makeFakePi();
    const ext = createPiTroopExtension(makeBaseDeps());
    ext(fakePi.pi);
    const fakeCtx = makeFakeCtx();
    await fakePi.commands.get("troop")!.handler("status", fakeCtx.ctx);
    assert.ok(
      fakeCtx.notifications.some(
        (n) =>
          n.type === "warning" && /No pi-troop waves found/.test(n.message),
      ),
    );
  });

  it("retries registerRoles on subagents:rpc:v1:ready and unsubscribes on session_shutdown", async () => {
    let attempts = 0;
    const fakePi = makeFakePi();
    const ext = createPiTroopExtension(
      makeBaseDeps({
        registerRoles: () => {
          attempts++;
          if (attempts === 1) {
            return {
              ok: false,
              error: new Error("pi-subagents not loaded yet"),
              dispose() {},
            };
          }
          return { ok: true, dispose() {} };
        },
      }),
    );
    ext(fakePi.pi);

    const fakeCtx = makeFakeCtx();
    await fakePi.events.get("session_start")!({}, fakeCtx.ctx);
    assert.equal(attempts, 1);

    fakePi.pi.events.emit(SUBAGENT_RPC_READY_EVENT, {});
    assert.equal(attempts, 2);

    await fakePi.events.get("session_shutdown")!({}, fakeCtx.ctx);
    assert.equal(
      fakePi.busListeners.get(SUBAGENT_RPC_READY_EVENT)?.size ?? 0,
      0,
    );
  });

  it("retries session_start reconciliation cleanly on transient no_active_session RPC errors", async () => {
    let openCalls = 0;
    const fakeCtrl = makeFakeController(makeSnapshot());
    const fakePi = makeFakePi();
    const ext = createPiTroopExtension(
      makeBaseDeps({
        sessionStartRetryDelaysMs: [10, 20],
        openActive: async () => {
          openCalls++;
          if (openCalls === 1) {
            const err = new Error("no active extension context for subagent rpc");
            (err as { code?: string }).code = "no_active_session";
            throw err;
          }
          return fakeCtrl.ctrl;
        },
      }),
    );
    ext(fakePi.pi);

    const fakeCtx = makeFakeCtx();
    await fakePi.events.get("session_start")!({}, fakeCtx.ctx);
    assert.equal(openCalls, 1);
    assert.equal(
      fakeCtx.notifications.some((n) => n.type === "error"),
      false,
    );

    await new Promise((r) => setTimeout(r, 40));
    assert.equal(openCalls, 2);
    assert.ok(fakeCtx.widgets.length >= 1);
  });

  it("supports direct /troop configure commands and interactive TUI wizard (modelRegistry, editor validation, reset)", async () => {
    const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pi-troop-cfg-repo-"));
    try {
      const userConfigOpts = {
        env: { PI_TROOP_GLOBAL_CONFIG: process.env.PI_TROOP_GLOBAL_CONFIG },
      };
      const fakePi = makeFakePi();
      const ext = createPiTroopExtension(
        makeBaseDeps({
          resolveRepoRoot: () => repoRoot,
          userConfigOpts,
        }),
      );
      ext(fakePi.pi);
      const cmd = fakePi.commands.get("troop")!;

      const cliCtx = makeFakeCtx({ cwd: repoRoot });
      await cmd.handler("configure set maxConcurrency 6", cliCtx.ctx);
      assert.equal(loadGlobalConfig(userConfigOpts).maxConcurrency, 6);

      await cmd.handler(
        'configure set finalVerifyCommands "npm test" --project',
        cliCtx.ctx,
      );
      assert.deepEqual(loadProjectConfig(repoRoot).finalVerifyCommands, [
        "npm test",
      ]);

      await cmd.handler("configure show", cliCtx.ctx);
      assert.ok(
        cliCtx.notifications.some((n) => /maxConcurrency/.test(n.message)),
      );

      // Interactive wizard: pick model from modelRegistry, open JSON editor, reset
      const wizardCtx = makeFakeCtx({
        cwd: repoRoot,
        availableModels: [{ provider: "anthropic", id: "claude-sonnet-4" }],
        selects: [
          "Model: inherit",
          "anthropic/claude-sonnet-4",
          "Open JSON in editor (advanced Tier-2 keys)",
          "Reset global config",
          "Done",
        ],
        editors: [JSON.stringify({ maxConcurrency: 5 })],
        confirms: [true],
      });
      await cmd.handler("configure", wizardCtx.ctx);
      assert.deepEqual(loadGlobalConfig(userConfigOpts), {});
    } finally {
      fs.rmSync(repoRoot, { recursive: true, force: true });
    }
  });

  it("enforces two-tier shell command trust and supports PI_TROOP_TRUST_PROJECT_COMMANDS=1 in headless", async () => {
    const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pi-troop-trust-"));
    try {
      const globalPath = process.env.PI_TROOP_GLOBAL_CONFIG!;
      saveProjectConfig(repoRoot, {
        finalVerifyCommands: ["npm run verify"],
        worktreeSetupCommand: "npm ci",
      });

      // Headless without env var -> refuses loudly
      const headlessCtx = makeFakeCtx({ hasUI: false, cwd: repoRoot });
      await assert.rejects(
        () =>
          resolveRunEffectiveOverridesWithTrust(headlessCtx.ctx, repoRoot, {}, {
            env: { PI_TROOP_GLOBAL_CONFIG: globalPath },
          }),
        /PI_TROOP_TRUST_PROJECT_COMMANDS=1/,
      );

      // Headless WITH PI_TROOP_TRUST_PROJECT_COMMANDS=1 -> honors without persisting trust
      const trustedRes = await resolveRunEffectiveOverridesWithTrust(
        headlessCtx.ctx,
        repoRoot,
        {},
        {
          env: {
            PI_TROOP_GLOBAL_CONFIG: globalPath,
            PI_TROOP_TRUST_PROJECT_COMMANDS: "1",
          },
        },
      );
      assert.deepEqual(trustedRes.overrides.finalVerifyCommands, [
        "npm run verify",
      ]);
      assert.equal(trustedRes.overrides.worktreeSetupCommand, "npm ci");
      assert.equal(trustedRes.projectCommandsDeclined, false);

      // Interactive confirm=false -> declines cleanly
      const declineCtx = makeFakeCtx({
        hasUI: true,
        cwd: repoRoot,
        confirms: [false],
      });
      const declined = await resolveRunEffectiveOverridesWithTrust(
        declineCtx.ctx,
        repoRoot,
        {},
        { env: { PI_TROOP_GLOBAL_CONFIG: globalPath } },
      );
      assert.equal(declined.projectCommandsDeclined, true);
      assert.equal(declined.overrides.finalVerifyCommands, undefined);

      // Interactive confirm=true -> persists trust
      const approveCtx = makeFakeCtx({
        hasUI: true,
        cwd: repoRoot,
        confirms: [true],
      });
      const approved = await resolveRunEffectiveOverridesWithTrust(
        approveCtx.ctx,
        repoRoot,
        {},
        { env: { PI_TROOP_GLOBAL_CONFIG: globalPath } },
      );
      assert.equal(approved.projectCommandsDeclined, false);
      assert.deepEqual(approved.overrides.finalVerifyCommands, [
        "npm run verify",
      ]);
    } finally {
      fs.rmSync(repoRoot, { recursive: true, force: true });
    }
  });

  it("lifecycle & widget regressions: cherry-pick/branch/failed apply, undo warm bar, and in-flight terminal cancellation", async () => {
    const fakePi = makeFakePi();
    const fakeCtx = makeFakeCtx();
    const refreshed: Array<TroopStatusSnapshotLike | null> = [];
    const coord = new TroopLifecycleCoordinator({
      pi: fakePi.pi,
      refreshWidget: (_ctx, snap) => refreshed.push(snap),
    });

    // Cherry-pick landing
    const cpSnap = makeSnapshot({ run: makeRun({ status: "completed" }) });
    const cpCtrl = makeFakeController(cpSnap).ctrl;
    cpCtrl.apply = async () => ({
      ok: true,
      mode: "auto",
      strategyUsed: "cherry-pick",
      targetBranch: "main",
      preApplyHeadSha: "11111111",
      appliedHeadSha: "33333333",
    });
    const cpLanding = await coord.handleTerminal(cpCtrl, cpSnap, fakeCtx.ctx);
    assert.equal(cpLanding?.status, "applied");
    assert.equal(cpLanding?.strategyUsed, "cherry-pick");

    // In-flight terminal cancelled by beginNewRun
    coord.beginNewRun("run-next");
    let resolveApply!: (val: {
      ok: boolean;
      mode: "auto";
      strategyUsed: "ff";
      targetBranch: string;
    }) => void;
    const slowSnap = makeSnapshot({
      run: makeRun({ id: "run-slow", status: "completed" }),
    });
    const slowCtrl = makeFakeController(slowSnap).ctrl;
    slowCtrl.apply = () =>
      new Promise((resolve) => {
        resolveApply = resolve;
      });

    const slowPromise = coord.handleTerminal(slowCtrl, slowSnap, fakeCtx.ctx);
    coord.clearWarmState(); // bumps generation
    resolveApply({
      ok: true,
      mode: "auto",
      strategyUsed: "ff",
      targetBranch: "main",
    });
    const staleResult = await slowPromise;
    assert.equal(staleResult, undefined);
  });
});
