import { describe, it, afterEach } from "node:test";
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
import { visibleWidth } from "@earendil-works/pi-tui";
import { createPiTroopExtension } from "../extensions/index.ts";
import { resolveRunConfig } from "../src/config.ts";
import { TroopController } from "../src/controller.ts";
import type { AgentStreamMeta } from "../src/extension/agent-stream-store.ts";
import {
  MODELS_OVERLAY_SLOTS,
  TroopModelsOverlayComponent,
  formatOverlaySlotValue,
} from "../src/extension/configure-ui.ts";
import {
  isPromptRelatedToRecentScout,
  isPromptRelatedToRecentWave,
} from "../src/extension/orchestrator-tools.ts";
import {
  TroopTreeWidget,
  measureVisibleWidth,
} from "../src/extension/widget.ts";
import { buildCleanGitEnv } from "../src/io.ts";
import { FakeRunnerAdapter, type FakeRunHandle } from "../src/runner/fake.ts";
import { FleetRunsPublisher } from "../src/runner/pi-subagents.ts";
import type {
  SwarmRun,
  TaskNode,
  TroopStatusSnapshot,
} from "../src/types.ts";
import {
  loadGlobalConfig,
  resolveGlobalConfigPath,
  saveGlobalConfig,
  type UserConfigOptions,
} from "../src/user-config.ts";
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
  fs.writeFileSync(
    path.join(rootDir, "src", "base.ts"),
    "export const base = 1;\n",
    "utf8",
  );
  git(rootDir, ["add", "."]);
  git(rootDir, ["commit", "-m", "initial"]);
  return git(rootDir, ["rev-parse", "HEAD"]);
}

function makeFakePi() {
  const eventHandlers = new Map<
    string,
    Array<(ev: unknown, ctx: ExtensionContext) => unknown>
  >();
  const tools = new Map<string, ToolDefinition>();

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
    registerCommand() {},
    registerShortcut() {},
    registerTool(def: ToolDefinition) {
      tools.set(def.name, def);
    },
    registerEntryRenderer() {},
    registerMessageRenderer() {},
    appendEntry() {},
    sendMessage() {},
    sendUserMessage() {},
    getActiveTools() {
      return ["read", "edit", "write", "bash", "grep", "find", "ls"];
    },
    setActiveTools() {},
    events: {
      emit() {},
      on() {
        return () => {};
      },
    },
  } as unknown as ExtensionAPI;

  return {
    pi,
    tools,
    async emitEvent(name: string, event: unknown, ctx: ExtensionContext) {
      const handlers = eventHandlers.get(name) ?? [];
      let last: unknown;
      for (const h of handlers) {
        last = await h(event, ctx);
      }
      return last;
    },
    async callTool(
      name: string,
      params: Record<string, unknown>,
      ctx: ExtensionContext,
      signal?: AbortSignal,
    ) {
      const tool = tools.get(name);
      if (!tool) throw new Error(`Missing tool ${name}`);
      return await tool.execute(
        "tc-1",
        params as never,
        signal,
        undefined,
        ctx as never,
      );
    },
  };
}

function makeFakeCtx(opts: { cwd: string; hasUI?: boolean }) {
  const widgetHistory: Array<unknown> = [];
  const notifications: Array<{ message: string; level?: string }> = [];
  const ctx = {
    cwd: opts.cwd,
    hasUI: opts.hasUI ?? true,
    mode: "tui",
    ui: {
      notify(message: string, level?: string) {
        notifications.push({ message, level });
      },
      setStatus() {},
      setWidget(_key: string, factory: unknown) {
        widgetHistory.push(factory);
      },
      onTerminalInput: () => () => {},
      getEditorText: () => "",
    },
    sessionManager: {
      getBranch: () => [],
      getSessionId: () => "test-session",
    },
  } as unknown as ExtensionCommandContext;
  return { ctx, widgetHistory, notifications };
}

function makeSnapshot(overrides?: Partial<TroopStatusSnapshot>): TroopStatusSnapshot {
  const run: SwarmRun = {
    schemaVersion: 1,
    id: "run-hygiene",
    goal: "Refactor auth & billing",
    baseCommit: "11111111",
    integrationBranch: "troop/run-hygiene/integration",
    expectedIntegrationSha: "22222222",
    contractVersion: 1,
    contractSha256: "abc",
    status: "completed",
    createdAt: "2026-12-19T10:00:00Z",
    updatedAt: "2026-12-19T10:05:00Z",
    config: resolveRunConfig(),
    budget: {
      spawnsUsed: 2,
      inputTokens: 1000,
      outputTokens: 200,
      estimatedCostUsd: 0.05,
    },
    ...(overrides?.run ?? {}),
  };
  const tasks: TaskNode[] = overrides?.tasks ?? [
    {
      id: "auth-types",
      title: "Auth types",
      description: "Define auth types",
      dependsOn: [],
      ownedPaths: ["src/auth/middleware.ts", "src/auth/**"],
      acceptanceCriteria: ["compiles"],
      leaseHeld: false,
      status: "integrated",
      attempts: [],
    },
    {
      id: "core",
      title: "Core",
      description: "Core utils",
      dependsOn: [],
      ownedPaths: ["src/session.ts"],
      acceptanceCriteria: ["compiles"],
      leaseHeld: false,
      status: "failed",
      attempts: [
        {
          attempt: 1,
          contractVersion: 1,
          baseIntegrationSha: "11111111",
          attemptBaseSha: "11111111",
          outcome: "verifier_rejected",
          summary: "missing null guard",
          verdict: {
            pass: false,
            blockers: [
              {
                category: "correctness_bug",
                path: "src/token-validator.ts",
                line: 42,
                description: "Unhandled null token",
                requiredFix: "Add null check",
              },
            ],
            nonBlockingNotes: [],
          },
          startedAt: "2026-12-19T10:00:00Z",
          endedAt: "2026-12-19T10:02:00Z",
        },
      ],
    },
  ];
  return {
    blackboardCount: 1,
    recentBlackboard: overrides?.recentBlackboard ?? [
      {
        id: "bb-1",
        taskId: "auth-types",
        status: "committed",
        kind: "discovery",
        summary: "Found legacy shim",
        paths: ["src/legacy-adapter.ts"],
        createdAt: "2026-12-19T10:01:00Z",
      },
    ],
    contractsMarkdown: "# Contracts",
    activeWorkers: overrides?.activeWorkers ?? 0,
    mergeQueueDepth: overrides?.mergeQueueDepth ?? 0,
    ...overrides,
    run,
    tasks,
  };
}

describe("UX hygiene: stale command hints, scout widget lifecycle, warm follow-ups, /troop models & root hint", () => {
  it("1. replaces stale deleted-command hints in TroopController active-run errors", async () => {
    const repoRoot = makeTempDir("pi-troop-active-err-");
    const wtCache = makeTempDir("pi-troop-active-wt-");
    initGitRepo(repoRoot);

    const runner = new FakeRunnerAdapter({
      onSpawn: () => {
        // Keep worker running so the run remains active.
      },
    });
    const wm = await WorktreeManager.create(repoRoot, { cacheRoot: wtCache });
    const ctrl = await TroopController.createFromPlan(
      {
        goal: "First wave",
        contractsMarkdown: "# C\n",
        tasks: [
          {
            id: "t1",
            title: "Task 1",
            description: "Do work",
            ownedPaths: ["src/a.ts"],
            acceptanceCriteria: ["done"],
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

    try {
      await assert.rejects(
        () =>
          TroopController.createFromPlan(
            {
              goal: "Second wave",
              contractsMarkdown: "# C\n",
              tasks: [
                {
                  id: "t2",
                  title: "Task 2",
                  description: "Do work",
                  ownedPaths: ["src/b.ts"],
                  acceptanceCriteria: ["done"],
                },
              ],
            },
            { repoRoot, runner, worktreeManager: wm },
          ),
        (err: unknown) => {
          const msg = err instanceof Error ? err.message : String(err);
          assert.match(msg, /Active pi-troop run/);
          assert.match(msg, /tree widget/i);
          assert.match(msg, /\/troop stop/);
          assert.doesNotMatch(
            msg,
            /\/troop (status|pause|resume|abort)/,
          );
          return true;
        },
      );
    } finally {
      await ctrl.abort();
      await ctrl.clean({ deleteBranches: true });
      await ctrl.shutdown();
    }
  });

  it("2. clears completed scout-only widget on unrelated user turn without breaking live scouts or dry-run eval", async () => {
    const repoRoot = makeTempDir("pi-troop-scout-sticky-");
    initGitRepo(repoRoot);

    const pendingHandles: FakeRunHandle[] = [];
    let deferSpawn = false;
    const runner = new FakeRunnerAdapter({
      onSpawn: (_req, handle) => {
        if (deferSpawn) {
          pendingHandles.push(handle);
          return;
        }
        handle.complete({
          output: "Auth lives in src/auth.ts",
          usage: { inputTokens: 100, outputTokens: 50, costUsd: 0.01 },
        });
      },
    });

    const fakePi = makeFakePi();
    const ext = createPiTroopExtension({
      resolveRepoRoot: () => repoRoot,
      registerRoles: () => ({ ok: true, dispose() {} }),
      createFleetPublisher: (id) => new FleetRunsPublisher(id),
      createRunner: () => runner,
      openActive: async () => null,
      openLatestRun: async () => null,
    });
    ext(fakePi.pi);

    const { ctx, widgetHistory } = makeFakeCtx({ cwd: repoRoot, hasUI: true });
    await fakePi.emitEvent("session_start", {}, ctx);

    // 2a. Complete a pre-dispatch scout without calling troop_dispatch (fast path -> snap === null).
    await fakePi.callTool(
      "troop_scout",
      {
        queries: [
          {
            id: "auth-flow",
            topic: "Auth middleware",
            question: "Where is auth handled?",
            focusPaths: ["src/base.ts"],
          },
        ],
      },
      ctx,
    );
    // Widget was mounted for scouting.
    assert.ok(widgetHistory.length > 0);
    assert.equal(typeof widgetHistory[widgetHistory.length - 1], "function");

    // Scout-related follow-up preserves the scout widget.
    const countBeforeRelated = widgetHistory.length;
    await fakePi.emitEvent(
      "before_agent_start",
      {
        systemPrompt: "BASE",
        messageType: "user",
        prompt: "what did the scout find in auth-flow?",
      },
      ctx,
    );
    assert.equal(widgetHistory.length, countBeforeRelated);

    // Unrelated user turn clears completed scouts and unmounts widget!
    await fakePi.emitEvent(
      "before_agent_start",
      {
        systemPrompt: "BASE",
        messageType: "user",
        prompt: "explain how JavaScript closures work",
      },
      ctx,
    );
    assert.equal(widgetHistory[widgetHistory.length - 1], undefined);

    // 2b. Live scouting in progress MUST NOT be cleared if before_agent_start fires mid-flight.
    deferSpawn = true;
    const liveScoutPromise = fakePi.callTool(
      "troop_scout",
      {
        queries: [{ id: "live-q", topic: "Live scan", question: "Scan repo" }],
      },
      ctx,
    );
    // Wait until runner spawn is active and widget mounted.
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(pendingHandles.length, 1, "expected in-flight scout handle");
    assert.equal(typeof widgetHistory[widgetHistory.length - 1], "function");

    const countDuringLive = widgetHistory.length;
    await fakePi.emitEvent(
      "before_agent_start",
      {
        systemPrompt: "BASE",
        messageType: "user",
        prompt: "completely unrelated question while scout runs",
      },
      ctx,
    );
    assert.equal(
      widgetHistory.length,
      countDuringLive,
      "must not unmount widget while scout is actively running",
    );

    pendingHandles.pop()!.complete({ output: "Live findings" });
    await liveScoutPromise;
    deferSpawn = false;

    // 2c. PI_TROOP_DRY_RUN_DISPATCH=1 (bench/scout-eval) must NOT clear scouts on before_agent_start.
    const prevDryRun = process.env.PI_TROOP_DRY_RUN_DISPATCH;
    process.env.PI_TROOP_DRY_RUN_DISPATCH = "1";
    try {
      const countBeforeDryRun = widgetHistory.length;
      await fakePi.emitEvent(
        "before_agent_start",
        {
          systemPrompt: "BASE",
          messageType: "user",
          prompt: "explain closures",
        },
        ctx,
      );
      assert.equal(
        widgetHistory.length,
        countBeforeDryRun,
        "dry-run eval mode must not interfere with scout state",
      );
    } finally {
      if (prevDryRun === undefined) delete process.env.PI_TROOP_DRY_RUN_DISPATCH;
      else process.env.PI_TROOP_DRY_RUN_DISPATCH = prevDryRun;
    }

    // Once dry-run flag is off, unrelated prompt clears the completed live-q scout cleanly.
    await fakePi.emitEvent(
      "before_agent_start",
      {
        systemPrompt: "BASE",
        messageType: "user",
        prompt: "explain closures",
      },
      ctx,
    );
    assert.equal(widgetHistory[widgetHistory.length - 1], undefined);

    // 2d. Scout followed by anti-swarm fast-path troop_dispatch rejection (still snap === null) clears on unrelated turn.
    await fakePi.callTool(
      "troop_scout",
      {
        queries: [{ id: "small-fix", topic: "Tiny fix", question: "Inspect file" }],
      },
      ctx,
    );
    assert.equal(typeof widgetHistory[widgetHistory.length - 1], "function");
    const fastPathRes = await fakePi.callTool(
      "troop_dispatch",
      {
        goal: "Tiny one-file fix",
        contracts: "# C",
        tasks: [
          {
            id: "only-task",
            title: "Fix base",
            description: "Fix src/base.ts",
            ownedPaths: ["src/base.ts"],
            acceptanceCriteria: ["works"],
          },
        ],
      },
      ctx,
    );
    assert.equal(
      (fastPathRes.details as { fastPathRecommended?: boolean }).fastPathRecommended,
      true,
    );
    await fakePi.emitEvent(
      "before_agent_start",
      {
        systemPrompt: "BASE",
        messageType: "user",
        prompt: "what is a monad?",
      },
      ctx,
    );
    assert.equal(widgetHistory[widgetHistory.length - 1], undefined);

    // 2e. Aborted scout still clears cleanly on the next unrelated user turn.
    const abortCtrl = new AbortController();
    deferSpawn = true;
    const abortedScoutPromise = fakePi.callTool(
      "troop_scout",
      {
        queries: [{ id: "aborted-q", topic: "Aborted scan", question: "Scan" }],
      },
      ctx,
      abortCtrl.signal,
    );
    await new Promise((r) => setTimeout(r, 20));
    abortCtrl.abort();
    await abortedScoutPromise;
    pendingHandles.length = 0;
    deferSpawn = false;
    assert.equal(typeof widgetHistory[widgetHistory.length - 1], "function");
    await fakePi.emitEvent(
      "before_agent_start",
      {
        systemPrompt: "BASE",
        messageType: "user",
        prompt: "tell me about TCP congestion control",
      },
      ctx,
    );
    assert.equal(widgetHistory[widgetHistory.length - 1], undefined);

    // Direct helper check for isPromptRelatedToRecentScout
    const scoutCtx = {
      topics: ["Auth"],
      queryIds: ["auth-flow", "q1"],
      focusPaths: ["src/auth.ts"],
    };
    assert.equal(
      isPromptRelatedToRecentScout("what did the scout find?", scoutCtx),
      true,
    );
    assert.equal(
      isPromptRelatedToRecentScout("go ahead and dispatch the plan", scoutCtx),
      true,
    );
    assert.equal(
      isPromptRelatedToRecentScout("show me auth-flow again", scoutCtx),
      true,
    );
    assert.equal(
      isPromptRelatedToRecentScout("explain how Promise.race works", scoutCtx),
      false,
    );
  });

  it("3. broadens isPromptRelatedToRecentWave for verifier/review feedback, task failures, task IDs, and touched paths without false positives", () => {
    const snap = makeSnapshot();

    // Positive: verifier & review feedback
    for (const prompt of [
      "what did the verifier say?",
      "show me the review feedback",
      "any non-blocking notes from review?",
      "why did final verify fail?",
      "were there any blockers?",
      "check the blackboard notes",
      "what did the workers change?",
    ]) {
      assert.equal(
        isPromptRelatedToRecentWave(prompt, snap, null),
        true,
        `expected related: ${prompt}`,
      );
    }

    // Positive: task failures, retries & distinctive task IDs
    for (const prompt of [
      "why did that task fail?",
      "what failed?",
      "show the failed tasks",
      "retry the failed task",
      "inspect auth-types",
    ]) {
      assert.equal(
        isPromptRelatedToRecentWave(prompt, snap, null),
        true,
        `expected related: ${prompt}`,
      );
    }

    // Positive: basenames & paths from ownedPaths, glob prefixes, verdict blockers, and blackboard
    for (const prompt of [
      "fix the typo in middleware.ts.",
      "can you update `session.ts`?",
      "check src/auth/middleware.ts:15",
      "what changed in src/auth?",
      "fix the null guard in token-validator.ts",
      "inspect legacy-adapter.ts",
    ]) {
      assert.equal(
        isPromptRelatedToRecentWave(prompt, snap, null),
        true,
        `expected related: ${prompt}`,
      );
    }

    // Negative: unrelated prompts and near-miss filenames/terms MUST NOT match
    for (const prompt of [
      "explain how Promise.race works",
      "explain how JavaScript closures work",
      "fix the typo in billing.ts",
      "update oauth.ts",
      "rename middleware.tsx",
      "delete session.ts.bak",
      "how do web workers communicate with postMessage?",
      "how do service workers cache responses?",
      "how do I verify a JWT signature in Node?",
      "how do I implement exponential retry in Go?",
      "what is the core idea behind Raft consensus?", // "core" is a generic stopword task ID
    ]) {
      assert.equal(
        isPromptRelatedToRecentWave(prompt, snap, null),
        false,
        `expected unrelated: ${prompt}`,
      );
    }
  });

  it("4a. exposes models.default in /troop models overlay for viewing, editing, inheriting, and clearing", () => {
    const fakeHome = makeTempDir("models-default-");
    const opts: UserConfigOptions = { homeDir: fakeHome, env: {} };

    assert.equal(MODELS_OVERLAY_SLOTS[0]?.id, "model");
    assert.equal(
      formatOverlaySlotValue(
        { models: { default: "anthropic/claude-opus-4:high" } },
        MODELS_OVERLAY_SLOTS[0]!,
        "anthropic/claude-sonnet-4",
      ),
      "anthropic/claude-opus-4:high",
    );
    assert.equal(
      formatOverlaySlotValue(
        { models: { default: "anthropic/claude-opus-4:high" } },
        MODELS_OVERLAY_SLOTS[1]!, // Scout
        "anthropic/claude-sonnet-4",
      ),
      "inherit (anthropic/claude-opus-4:high)",
    );

    const overlay = new TroopModelsOverlayComponent({
      availableModels: [
        { id: "anthropic/claude-haiku-4", reasoning: false },
        { id: "anthropic/claude-opus-4", reasoning: true },
      ],
      sessionModel: "anthropic/claude-sonnet-4",
      userConfigOpts: opts,
      onClose: () => {},
    });

    // Row 0 is Default (all roles)
    assert.equal(overlay.getSelectedSlot().id, "model");
    overlay.handleInput("\r"); // open picker
    overlay.handleInput("\x1b[B"); // Custom
    overlay.handleInput("\x1b[B"); // haiku
    overlay.handleInput("\x1b[B"); // opus
    overlay.handleInput("\r"); // reasoning picker
    overlay.handleInput("h"); // high

    assert.equal(
      loadGlobalConfig(opts).models?.default,
      "anthropic/claude-opus-4:high",
    );
    const afterSet = overlay.render(100).join("\n");
    assert.match(afterSet, /Default \(all roles\)/);
    assert.match(afterSet, /inherit \(anthropic\/claude-opus-4:high\)/);
    assert.equal(overlay.canEditReasoningForSelectedSlot(), true);

    // Backspace clears models.default back to session inherit
    overlay.handleInput("\x7f");
    assert.equal(loadGlobalConfig(opts).models?.default, undefined);
    assert.match(
      overlay.render(100).join("\n"),
      /inherit \(anthropic\/claude-sonnet-4\)/,
    );
  });

  it("4b. loads and displays effective.warnings in /troop models overlay and clears them after saving clean config", () => {
    const fakeHome = makeTempDir("models-warnings-");
    const opts: UserConfigOptions = { homeDir: fakeHome, env: {} };
    const cfgPath = resolveGlobalConfigPath(opts);
    fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        profile: "fast",
        maxConcurrency: 8,
        roleModels: {
          "troop-scout": { model: "anthropic/claude-haiku-4" },
        },
      }),
      "utf8",
    );

    const overlay = new TroopModelsOverlayComponent({
      availableModels: [
        { id: "anthropic/claude-haiku-4", reasoning: false },
        { id: "anthropic/claude-opus-4", reasoning: true },
      ],
      sessionModel: "anthropic/claude-sonnet-4",
      userConfigOpts: opts,
      onClose: () => {},
    });

    assert.equal(overlay.getConfigWarnings().length, 3);
    for (const width of [48, 80, 100]) {
      const lines = overlay.render(width);
      for (const line of lines) {
        assert.equal(visibleWidth(line), width);
      }
      const joined = lines.join("\n");
      assert.match(joined, /Config warnings \(3\)/);
      assert.match(joined, /profile/);
      assert.match(joined, /maxConcurrency/);
      assert.match(joined, /roleModels/);
    }

    // Saving any slot rewrites troop.json cleanly and drops warnings
    overlay.handleInput("\r"); // Default (all roles)
    overlay.handleInput("\x1b[B"); // Custom
    overlay.handleInput("\x1b[B"); // haiku
    overlay.handleInput("\r");
    assert.equal(overlay.getConfigWarnings().length, 0);
    assert.doesNotMatch(overlay.render(90).join("\n"), /Config warning/);
  });

  it("4c. supports type-to-filter search in model_picker with arrows, Enter, Backspace, Ctrl+U, two-stage Esc, zero-match, Kitty keys, and mouse click", () => {
    const fakeHome = makeTempDir("models-filter-");
    const opts: UserConfigOptions = { homeDir: fakeHome, env: {} };
    saveGlobalConfig({}, opts);

    const overlay = new TroopModelsOverlayComponent({
      availableModels: [
        { id: "anthropic/claude-haiku-4", reasoning: false },
        { id: "anthropic/claude-sonnet-4", reasoning: true },
        { id: "anthropic/claude-opus-4", reasoning: true },
        { id: "openai/gpt-5-mini", reasoning: false },
        { id: "google/gemini-2.5-pro", reasoning: true },
      ],
      sessionModel: "anthropic/claude-sonnet-4",
      userConfigOpts: opts,
      onClose: () => {},
    });

    // Move to Scout (row 1) and open model_picker
    overlay.handleInput("\x1b[B");
    overlay.handleInput("\r");
    assert.match(overlay.render(90).join("\n"), /Filter: type to search models/);

    // Type "gemini" via individual chars + Kitty CSI-u 'i' (105) + ignored key release
    overlay.handleInput("g");
    overlay.handleInput("e");
    overlay.handleInput("m");
    overlay.handleInput("\x1b[105u"); // Kitty CSI-u 'i'
    overlay.handleInput("\x1b[105;1:3u"); // Kitty key release (must be ignored!)
    overlay.handleInput("n");
    overlay.handleInput("i");
    const filteredRender = overlay.render(90);
    for (const line of filteredRender) {
      assert.equal(visibleWidth(line), 90);
    }
    const filteredText = filteredRender.join("\n");
    assert.match(filteredText, /Filter: gemini/);
    assert.match(filteredText, /\(1\/7\)/);
    assert.match(filteredText, /google\/gemini-2\.5-pro/);
    assert.doesNotMatch(filteredText, /openai\/gpt-5-mini/);
    assert.match(filteredText, /\[Esc clear filter\]/);

    // Backspace deletes characters one at a time
    overlay.handleInput("\x7f");
    overlay.handleInput("\x7f");
    assert.match(overlay.render(90).join("\n"), /Filter: gemi/);

    // First Esc clears the filter while remaining inside model_picker!
    overlay.handleInput("\x1b");
    const clearedText = overlay.render(90).join("\n");
    assert.match(clearedText, /Select model for Scout/);
    assert.match(clearedText, /Filter: type to search models/);
    assert.match(clearedText, /openai\/gpt-5-mini/);

    // Multi-token filter + arrow navigation + Enter selects the navigated model
    overlay.handleInput("anth ");
    overlay.handleInput("4");
    // Matches haiku-4, sonnet-4, opus-4 -> arrow down to sonnet-4 -> Enter -> reasoning 'm'
    overlay.handleInput("\x1b[B"); // sonnet-4
    overlay.handleInput("\r");
    assert.match(overlay.render(90).join("\n"), /Reasoning for Scout.*claude-sonnet-4/);
    overlay.handleInput("m");
    assert.equal(
      loadGlobalConfig(opts).models?.scout,
      "anthropic/claude-sonnet-4:medium",
    );

    // Zero-match filter shows clean message (never "No matching commands"), Enter is safe no-op, Ctrl+U clears
    overlay.handleInput("\r"); // re-open picker for Scout
    overlay.handleInput("zzzz-no-match");
    const noMatchText = overlay.render(90).join("\n");
    assert.match(noMatchText, /No matching models for "zzzz-no-match"/);
    assert.doesNotMatch(noMatchText, /No matching commands/);
    overlay.handleInput("\r"); // no-op
    assert.equal(
      overlay.handleMouse({ type: "click", button: "left", x: 5, y: 5 } as never),
      undefined,
    );
    overlay.handleInput("\x15"); // Ctrl+U clears filter
    assert.match(overlay.render(90).join("\n"), /Filter: type to search models/);

    // Mouse click on filtered item (y=5 is row 0 of filtered list) selects openai/gpt-5-mini
    overlay.handleInput("gpt-5");
    overlay.handleMouse({ type: "press", button: "left", x: 5, y: 5 } as never);
    overlay.handleMouse({ type: "click", button: "left", x: 5, y: 5 } as never);
    assert.equal(loadGlobalConfig(opts).models?.scout, "openai/gpt-5-mini");

    // Open picker with empty filter -> Esc goes straight back to main SettingsList
    overlay.handleInput("\r");
    assert.match(overlay.render(90).join("\n"), /Select model for Scout/);
    overlay.handleInput("\x1b");
    assert.doesNotMatch(overlay.render(90).join("\n"), /Select model for Scout/);
  });

  it("5. keeps ↓ visible in unfocused root hint with live agents and shows ultra-compact hints on <60 cols", () => {
    const widget = new TroopTreeWidget({
      getNowMs: () => Date.parse("2026-12-19T10:05:30Z"),
    });

    // Live scouts (pre-dispatch)
    const liveScout: AgentStreamMeta = {
      agentNodeId: "scout:auth",
      role: "scout",
      label: "Auth",
      scoutId: "auth",
      status: "running",
      startedAt: "2026-12-19T10:05:00Z",
      lastActivityAt: "2026-12-19T10:05:25Z",
      currentAction: "grep auth",
    };
    widget.update({ snapshot: null, scouts: [liveScout] });
    const scoutWide = widget.render(90)[0]!;
    assert.match(scoutWide, /↓\/Alt\+T tree$/);
    const scoutNarrow50 = widget.render(50)[0]!;
    assert.ok(measureVisibleWidth(scoutNarrow50) <= 50);
    assert.match(scoutNarrow50, /↓\/Alt\+T$/);
    const scoutNarrow44 = widget.render(44)[0]!;
    assert.ok(measureVisibleWidth(scoutNarrow44) <= 44);
    assert.match(scoutNarrow44, /↓$/);

    // Live worker across widths from wide -> narrow -> tiny
    widget.update({
      snapshot: makeSnapshot({
        run: {
          ...makeSnapshot().run,
          status: "running",
          goal: "Auth",
        },
        tasks: [
          {
            id: "t1",
            title: "Auth",
            description: "Auth",
            dependsOn: [],
            ownedPaths: ["src/auth.ts"],
            acceptanceCriteria: ["ok"],
            leaseHeld: true,
            status: "running",
            attempts: [],
          },
        ],
        activeWorkers: 1,
      }),
      scouts: [],
    });

    assert.match(widget.render(100)[0]!, /↓\/Alt\+T tree$/);
    for (const width of [56, 48, 40]) {
      const root = widget.render(width)[0]!;
      assert.ok(
        measureVisibleWidth(root) <= width,
        `width ${width} exceeded: ${measureVisibleWidth(root)}`,
      );
      assert.match(
        root,
        /↓(\/Alt\+T( tree)?)?$/,
        `expected compact ↓ hint at width=${width}, got: ${root}`,
      );
    }

    // Ultra-tiny width where space does not permit never overflows
    const tiny = widget.render(24)[0]!;
    assert.ok(measureVisibleWidth(tiny) <= 24);
  });
});
