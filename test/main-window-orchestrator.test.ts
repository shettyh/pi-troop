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
import { formatStatusReport } from "../src/cli-format.ts";
import { resolveRunConfig } from "../src/config.ts";
import { TroopController } from "../src/controller.ts";
import { evaluateSwarmWorthiness } from "../src/dag.ts";
import { buildWakeupContent } from "../src/extension/completion.ts";
import {
  buildTroopOrchestratorContext,
  isPromptRelatedToRecentWave,
  resolveAutoVerifyCommandsForRepo,
} from "../src/extension/orchestrator-tools.ts";
import {
  TROOP_MILESTONE_ENTRY_TYPE,
  TROOP_WAKEUP_MESSAGE_TYPE,
  type TroopMilestoneData,
} from "../src/extension/scrollback.ts";
import {
  buildTroopRepoContextFooter,
  executeTroopScout,
  type TroopScoutProgressUpdate,
} from "../src/extension/scout-tool.ts";
import {
  measureVisibleWidth,
  renderTroopWidgetLines,
} from "../src/extension/widget.ts";
import { buildCleanGitEnv } from "../src/io.ts";
import { updateRepoMemoryFromRun } from "../src/repo-memory.ts";
import { FakeRunnerAdapter } from "../src/runner/fake.ts";
import {
  FleetRunsPublisher,
  buildTroopRuntimeRoleDefinitions,
} from "../src/runner/pi-subagents.ts";
import type {
  BudgetState,
  SpawnRequest,
  SwarmRun,
  TaskNode,
  TroopStatusSnapshot,
} from "../src/types.ts";
import { loadEffectiveConfig, saveGlobalConfig } from "../src/user-config.ts";
import { WorktreeManager } from "../src/worktree.ts";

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
  const commands = new Map<
    string,
    { handler: (args: string, ctx: ExtensionCommandContext) => Promise<void> }
  >();
  const tools = new Map<string, ToolDefinition>();
  const appendedEntries: Array<{ customType: string; data: unknown }> = [];
  const sentMessages: Array<{ message: unknown; options?: unknown }> = [];
  const sentUserMessages: Array<{ content: string; options?: unknown }> = [];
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
        handler: (args: string, ctx: ExtensionCommandContext) => Promise<void>;
      },
    ) {
      commands.set(name, opts);
    },
    registerTool(def: ToolDefinition) {
      tools.set(def.name, def);
    },
    registerEntryRenderer() {},
    registerMessageRenderer() {},
    appendEntry(customType: string, data: unknown) {
      appendedEntries.push({ customType, data });
    },
    sendMessage(message: unknown, options?: unknown) {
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
      emit() {},
      on() {
        return () => {};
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
      const text =
        res.content[0] && "text" in res.content[0] ? res.content[0].text : "";
      return { ...res, text };
    },
  };
}

function makeFakeCtx(opts: {
  cwd: string;
  hasUI?: boolean;
  confirms?: boolean[];
}) {
  const notifications: Array<{ message: string; type?: string }> = [];
  const confirmQueue = [...(opts.confirms ?? [])];
  const ctx = {
    cwd: opts.cwd,
    hasUI: opts.hasUI ?? true,
    sessionManager: {
      getSessionId: () => "mw-sess-1",
      getSessionFile: () => "/tmp/mw-sess-1.jsonl",
    },
    ui: {
      notify(message: string, type?: string) {
        notifications.push({ message, type });
      },
      setWidget() {},
      setStatus() {},
      async select() {
        return undefined;
      },
      async input() {
        return undefined;
      },
      async editor() {
        return undefined;
      },
      async confirm() {
        return confirmQueue.shift() ?? true;
      },
    },
  } as unknown as ExtensionCommandContext;
  return { ctx, notifications };
}

describe("RFC-0004 Main-Window Orchestrator (5-tool surface, scout, triage & cleanup)", () => {
  const tempDirs: string[] = [];
  const controllersToClose: TroopController[] = [];
  const prevDryRun = process.env.PI_TROOP_DRY_RUN_DISPATCH;
  const prevTrustEnv = process.env.PI_TROOP_TRUST_PROJECT_COMMANDS;
  const prevGlobalCfg = process.env.PI_TROOP_GLOBAL_CONFIG;

  function makeTempDir(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  beforeEach(() => {
    delete process.env.PI_TROOP_DRY_RUN_DISPATCH;
    delete process.env.PI_TROOP_TRUST_PROJECT_COMMANDS;
    const cfgDir = makeTempDir("pi-troop-mw-cfg-");
    process.env.PI_TROOP_GLOBAL_CONFIG = path.join(cfgDir, "global.json");
  });

  afterEach(async () => {
    while (controllersToClose.length > 0) {
      await controllersToClose.pop()!.shutdown().catch(() => {});
    }
    if (prevDryRun === undefined) delete process.env.PI_TROOP_DRY_RUN_DISPATCH;
    else process.env.PI_TROOP_DRY_RUN_DISPATCH = prevDryRun;
    if (prevTrustEnv === undefined) {
      delete process.env.PI_TROOP_TRUST_PROJECT_COMMANDS;
    } else {
      process.env.PI_TROOP_TRUST_PROJECT_COMMANDS = prevTrustEnv;
    }
    if (prevGlobalCfg === undefined) {
      delete process.env.PI_TROOP_GLOBAL_CONFIG;
    } else {
      process.env.PI_TROOP_GLOBAL_CONFIG = prevGlobalCfg;
    }
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it("enforces read-only troop-scout role definition and executes parallel unbounded queries with bounded concurrency, partial resilience, AbortSignal cleanup, and [TROOP REPO CONTEXT]", async () => {
    const defs = buildTroopRuntimeRoleDefinitions();
    assert.deepEqual(defs["troop-scout"].tools, ["read", "grep", "find", "ls"]);
    assert.equal(defs["troop-scout"].acceptanceRole, "read-only");
    assert.equal(defs["troop-scout"].allowNestedSubagents, false);

    const repoRoot = makeTempDir("pi-troop-scout-repo-");
    initGitRepo(repoRoot);
    fs.writeFileSync(
      path.join(repoRoot, "package.json"),
      JSON.stringify({ name: "demo", scripts: { test: "node --test" } }),
    );
    // Leave package.json untracked so git status --porcelain reports dirty tree
    const globalCfgPath = process.env.PI_TROOP_GLOBAL_CONFIG!;
    saveGlobalConfig(
      { models: { scout: "anthropic/claude-haiku-4:low" } },
      { env: { PI_TROOP_GLOBAL_CONFIG: globalCfgPath } },
    );
    updateRepoMemoryFromRun(repoRoot, {
      run: {
        status: "completed",
        config: { perMergeVerifyCommands: [], finalVerifyCommands: ["npm test"] },
      },
      tasks: [
        {
          id: "t0",
          title: "Core",
          status: "integrated",
          ownedPaths: ["src/base.ts"],
          dependsOn: [],
          attempts: [{ outcome: "integrated", summary: "ok" }],
        },
      ],
      blackboard: [
        {
          status: "committed",
          kind: "decision",
          summary: "Always use explicit .ts extensions in imports",
        },
      ],
    });

    // 1. Unavailable runner fails cleanly
    const unavailableRunner = new FakeRunnerAdapter();
    unavailableRunner.setAvailable(false);
    await assert.rejects(
      () =>
        executeTroopScout(
          { queries: [{ topic: "Layout", question: "Map repo" }] },
          {
            repoRoot,
            runner: unavailableRunner,
            userConfigOpts: { env: { PI_TROOP_GLOBAL_CONFIG: globalCfgPath } },
          },
        ),
      /pi-subagents runtime roles are unavailable/,
    );

    // 2. 6 queries (> any old cap), maxConcurrency=2, partial failure resilience, NO outputSchema/toolBudget
    let inFlight = 0;
    let peakConcurrency = 0;
    const spawnedReqs: SpawnRequest[] = [];
    const updates: TroopScoutProgressUpdate[] = [];

    const runner = new FakeRunnerAdapter({
      onSpawn: async (req, handle) => {
        spawnedReqs.push(req);
        inFlight++;
        peakConcurrency = Math.max(peakConcurrency, inFlight);
        handle.emitProgress({ currentAction: `reading ${req.nodeId}` });
        await new Promise((r) => setTimeout(r, 15));
        inFlight--;
        if (req.nodeId === "scout:q3") {
          handle.fail("Transient read error", {
            inputTokens: 100,
            outputTokens: 20,
            costUsd: 0.01,
          });
        } else {
          handle.complete({
            output: `Findings for ${req.nodeId}`,
            usage: { inputTokens: 200, outputTokens: 50, costUsd: 0.02 },
          });
        }
      },
    });

    const queries = Array.from({ length: 6 }, (_, i) => ({
      id: `q${i + 1}`,
      topic: `Topic ${i + 1}`,
      question: `Question ${i + 1}`,
      focusPaths: [`src/mod${i + 1}.ts`],
    }));

    const res = await executeTroopScout(
      { queries, includeRepoContext: true },
      {
        repoRoot,
        runner,
        userConfigOpts: { env: { PI_TROOP_GLOBAL_CONFIG: globalCfgPath } },
        onUpdate: (u) => updates.push(u),
      },
    );

    assert.equal(res.ok, true);
    assert.equal(res.aborted, false);
    assert.equal(res.results.length, 6);
    assert.equal(res.results.filter((r) => r.ok).length, 5);
    assert.equal(res.results[2]!.ok, false);
    assert.match(res.results[2]!.error ?? "", /Transient read error/);
    assert.ok(peakConcurrency <= 4, `peak concurrency ${peakConcurrency} exceeded 4`);
    assert.ok(updates.length > 0);
    assert.equal(res.usageDelta.spawnsUsed, 6);
    assert.equal(res.usageDelta.inputTokens, 1100);
    assert.equal(res.usageDelta.outputTokens, 270);
    assert.ok(Math.abs(res.usageDelta.estimatedCostUsd - 0.11) < 1e-6);

    for (const req of spawnedReqs) {
      assert.equal(req.agent, "troop-scout");
      assert.equal(req.model, "anthropic/claude-haiku-4");
      assert.equal(req.thinking, "low");
      assert.equal(req.outputSchema, undefined);
      assert.deepEqual(req.toolBudget, {
        soft: 20,
        hard: 25,
        block: ["read", "grep", "find", "ls"],
      });
      assert.equal(req.workerExecutionMode, undefined);
    }

    // Verify [TROOP REPO CONTEXT] footer
    assert.match(res.text, /\[TROOP REPO CONTEXT\]/);
    assert.match(res.text, /Defaults: maxConcurrency=4 \| autoApply=true/);
    assert.match(res.text, /npm test \(auto-detected\)/);
    assert.match(res.text, /Working tree: DIRTY/);
    assert.match(res.text, /Always use explicit \.ts extensions/);

    // 3. AbortSignal stops active scout runs and unsubscribes listener
    const ac = new AbortController();
    const abortRunner = new FakeRunnerAdapter({
      onSpawn: () => {
        // Never completes on its own; abort shortly after spawn
        setTimeout(() => ac.abort(), 15);
      },
    });
    const stoppedRunIds: string[] = [];
    const origStop = abortRunner.stop.bind(abortRunner);
    abortRunner.stop = async (runId: string) => {
      stoppedRunIds.push(runId);
      await origStop(runId);
    };

    const abortedRes = await executeTroopScout(
      { queries: [{ id: "slow", topic: "Slow", question: "Wait" }] },
      {
        repoRoot,
        runner: abortRunner,
        signal: ac.signal,
        userConfigOpts: { env: { PI_TROOP_GLOBAL_CONFIG: globalCfgPath } },
      },
    );
    assert.equal(abortedRes.aborted, true);
    assert.equal(abortedRes.ok, false);
    assert.equal(stoppedRunIds.length, 1);
  });

  it("accumulates pre-dispatch troop_scout budget into TroopController.createFromPlan initialBudget and restores on dispatch failure", async () => {
    const repoRoot = makeTempDir("pi-troop-budget-seed-");
    initGitRepo(repoRoot);

    const runner = new FakeRunnerAdapter({
      onSpawn: (_req, handle) => {
        handle.complete({
          output: "Research complete",
          usage: { inputTokens: 500, outputTokens: 120, costUsd: 0.08 },
        });
      },
    });

    let capturedInitialBudget: Partial<BudgetState> | undefined;
    let failFirstDispatch = true;
    const fakePi = makeFakePi();
    const ext = createPiTroopExtension({
      resolveRepoRoot: () => repoRoot,
      registerRoles: () => ({ ok: true, dispose() {} }),
      createFleetPublisher: (id) => new FleetRunsPublisher(id),
      createRunner: () => runner,
      createFromPlan: async (_plan, opts) => {
        if (failFirstDispatch) {
          failFirstDispatch = false;
          throw new Error("Simulated pre-flight failure");
        }
        capturedInitialBudget = opts.initialBudget;
        const fakeRun: SwarmRun = {
          schemaVersion: 1,
          id: "run-seeded",
          goal: "Seeded wave",
          baseCommit: "11111111",
          integrationBranch: "troop/run-seeded/integration",
          expectedIntegrationSha: "11111111",
          contractVersion: 1,
          contractSha256: "abc",
          status: "running",
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          config: resolveRunConfig(),
          budget: {
            spawnsUsed: opts.initialBudget?.spawnsUsed ?? 0,
            inputTokens: opts.initialBudget?.inputTokens ?? 0,
            outputTokens: opts.initialBudget?.outputTokens ?? 0,
            estimatedCostUsd: opts.initialBudget?.estimatedCostUsd ?? 0,
          },
        };
        const snap: TroopStatusSnapshot = {
          run: fakeRun,
          tasks: [],
          blackboardCount: 0,
          contractsMarkdown: "# Contract",
          activeWorkers: 0,
          mergeQueueDepth: 0,
        };
        return {
          waitUntilSettled: async () => fakeRun,
          pause: async () => {},
          resume: async () => {},
          diff: async () => ({ stat: "", patch: "", truncated: false }),
          apply: async () => ({ ok: true, mode: "auto" }),
          abort: async () => {},
          clean: async () => {},
          getSnapshot: () => snap,
          inspectTask: () => {
            throw new Error("none");
          },
          getRecentAuditEvents: () => [],
          shutdown: async () => {},
        } as TroopControllerLike;
      },
      openActive: async () => null,
      openLatestRun: async () => null,
    });
    ext(fakePi.pi);

    const { ctx } = makeFakeCtx({ cwd: repoRoot, hasUI: true });
    await fakePi.emitEvent("session_start", {}, ctx);

    await fakePi.callTool(
      "troop_scout",
      { queries: [{ topic: "A", question: "Q" }] },
      ctx,
    );

    const dispatchArgs = {
      goal: "Seeded wave",
      contracts: "# Contract",
      tasks: [
        {
          id: "t0",
          title: "Task A",
          description: "Do work A",
          ownedPaths: ["src/a.ts"],
          acceptanceCriteria: ["Done"],
        },
        {
          id: "t1",
          title: "Task B",
          description: "Do work B",
          ownedPaths: ["src/b.ts"],
          acceptanceCriteria: ["Done"],
        },
      ],
    };

    // First dispatch fails -> scout budget must be restored
    await assert.rejects(
      () => fakePi.callTool("troop_dispatch", dispatchArgs, ctx),
      /Simulated pre-flight failure/,
    );

    // Second dispatch succeeds and receives the preserved scout budget!
    await fakePi.callTool("troop_dispatch", dispatchArgs, ctx);

    assert.deepEqual(capturedInitialBudget, {
      spawnsUsed: 1,
      inputTokens: 500,
      outputTokens: 120,
      estimatedCostUsd: 0.08,
    });
  });

  it("enforces troop_dispatch security invariants, budget tightening, auto-detected verify commands, and dry-run eval hook", async () => {
    const repoRoot = makeTempDir("pi-troop-dispatch-sec-");
    initGitRepo(repoRoot);
    fs.writeFileSync(
      path.join(repoRoot, "package.json"),
      JSON.stringify({ name: "sec-demo", scripts: { test: "node --test" } }),
    );
    git(repoRoot, ["add", "."]);
    git(repoRoot, ["commit", "-m", "add package.json"]);

    const globalCfgPath = process.env.PI_TROOP_GLOBAL_CONFIG!;
    saveGlobalConfig(
      { models: { default: "anthropic/claude-sonnet-4:medium" } },
      { env: { PI_TROOP_GLOBAL_CONFIG: globalCfgPath } },
    );

    let capturedConfig: Record<string, unknown> | undefined;
    const fakePi = makeFakePi();
    const ext = createPiTroopExtension({
      resolveRepoRoot: () => repoRoot,
      registerRoles: () => ({ ok: true, dispose() {} }),
      createFleetPublisher: (id) => new FleetRunsPublisher(id),
      createRunner: () => new FakeRunnerAdapter(),
      createFromPlan: async (_plan, opts) => {
        capturedConfig = opts.config as Record<string, unknown>;
        const fakeRun: SwarmRun = {
          schemaVersion: 1,
          id: "run-sec",
          goal: "Security test",
          baseCommit: "11111111",
          integrationBranch: "troop/run-sec/integration",
          expectedIntegrationSha: "11111111",
          contractVersion: 1,
          contractSha256: "abc",
          status: "running",
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          config: resolveRunConfig(opts.config),
          budget: { spawnsUsed: 0, inputTokens: 0, outputTokens: 0, estimatedCostUsd: 0 },
        };
        return {
          waitUntilSettled: async () => fakeRun,
          pause: async () => {},
          resume: async () => {},
          diff: async () => ({ stat: "", patch: "", truncated: false }),
          apply: async () => ({ ok: true, mode: "auto" }),
          abort: async () => {},
          clean: async () => {},
          getSnapshot: () => ({
            run: fakeRun,
            tasks: [],
            blackboardCount: 0,
            contractsMarkdown: "# C",
            activeWorkers: 0,
            mergeQueueDepth: 0,
          }),
          inspectTask: () => {
            throw new Error("none");
          },
          getRecentAuditEvents: () => [],
          shutdown: async () => {},
        } as TroopControllerLike;
      },
      openActive: async () => null,
      openLatestRun: async () => null,
      userConfigOpts: { env: { PI_TROOP_GLOBAL_CONFIG: globalCfgPath } },
    });
    ext(fakePi.pi);

    const { ctx } = makeFakeCtx({ cwd: repoRoot, hasUI: true });
    await fakePi.emitEvent("session_start", {}, ctx);

    const basePlan = {
      goal: "Security test",
      contracts: "# Contract v1",
      tasks: [
        {
          id: "core",
          title: "Core",
          description: "Implement core",
          ownedPaths: ["src/core.ts"],
          acceptanceCriteria: ["Passes"],
        },
        {
          id: "adapter",
          title: "Adapter",
          description: "Implement adapter",
          ownedPaths: ["src/adapter.ts"],
          acceptanceCriteria: ["Passes"],
        },
      ],
    };

    // 1. Rejects forbidden parameters (profile, verifyCommands, skipVerifier, trustProjectCommands)
    for (const forbidden of [
      { profile: "fast" },
      { verifyCommands: ["true"] },
      { skipVerifier: true },
      { trustProjectCommands: true },
    ]) {
      await assert.rejects(
        () => fakePi.callTool("troop_dispatch", { ...basePlan, ...forbidden }, ctx),
        /Forbidden parameter/,
      );
    }

    // 2. Rejects non-positive maxBudgetUsd
    await assert.rejects(
      () => fakePi.callTool("troop_dispatch", { ...basePlan, maxBudgetUsd: 0 }, ctx),
      /maxBudgetUsd must be a positive number/,
    );

    // 3. Dry-run eval hook (PI_TROOP_DRY_RUN_DISPATCH=1)
    const dryRunPi = makeFakePi();
    const dryRunExt = createPiTroopExtension({
      resolveRepoRoot: () => repoRoot,
      registerRoles: () => ({ ok: true, dispose() {} }),
      createFleetPublisher: (id) => new FleetRunsPublisher(id),
      createRunner: () => new FakeRunnerAdapter(),
      createFromPlan: async () => {
        throw new Error("createFromPlan must NOT be called in dry-run mode");
      },
      openActive: async () => null,
      openLatestRun: async () => null,
      userConfigOpts: {
        env: {
          PI_TROOP_GLOBAL_CONFIG: globalCfgPath,
          PI_TROOP_DRY_RUN_DISPATCH: "1",
        },
      },
    });
    dryRunExt(dryRunPi.pi);

    // Dry-run still rejects concurrent ownedPaths overlap!
    await assert.rejects(
      () =>
        dryRunPi.callTool(
          "troop_dispatch",
          {
            goal: "Bad overlap",
            contracts: "# C",
            tasks: [
              {
                id: "a",
                title: "A",
                description: "A",
                ownedPaths: ["src/shared.ts"],
                acceptanceCriteria: ["A"],
              },
              {
                id: "b",
                title: "B",
                description: "B",
                ownedPaths: ["src/shared.ts"],
                acceptanceCriteria: ["B"],
              },
            ],
          },
          ctx,
        ),
      /Concurrent ownedPaths overlap/,
    );

    // Valid dry-run writes .pi/troop/dry-run-plan.json without git branches or workers
    const drRes = await dryRunPi.callTool("troop_dispatch", basePlan, ctx);
    const drDetails = drRes.details as {
      ok: boolean;
      dryRun: boolean;
      planPath: string;
      taskCount: number;
    };
    assert.equal(drDetails.ok, true);
    assert.equal(drDetails.dryRun, true);
    assert.equal(drDetails.taskCount, 2);
    const written = JSON.parse(fs.readFileSync(drDetails.planPath, "utf8"));
    assert.equal(written.goal, "Security test");
    assert.equal(written.contractsMarkdown, "# Contract v1");
    assert.equal(written.swarmRecommendation.recommended, true);
    assert.equal(git(repoRoot, ["branch", "--list", "troop/*"]), "");

    // 4. Normal dispatch with maxBudgetUsd + auto-detected finalVerifyCommands + global model overrides
    await fakePi.callTool("troop_dispatch", { ...basePlan, maxBudgetUsd: 3 }, ctx);
    assert.equal(capturedConfig?.maxBudgetUsd, 3);
    assert.deepEqual(capturedConfig?.finalVerifyCommands, ["npm test"]);
    assert.deepEqual(capturedConfig?.roleModels, {
      "troop-scout": { model: "anthropic/claude-sonnet-4", thinking: "medium" },
      "troop-worker": { model: "anthropic/claude-sonnet-4", thinking: "medium" },
      "troop-verifier": { model: "anthropic/claude-sonnet-4", thinking: "medium" },
    });
  });

  it("detaches cleanly on AbortSignal during interactive troop_dispatch(wait: true) without aborting workers", async () => {
    const repoRoot = makeTempDir("pi-troop-detach-");
    initGitRepo(repoRoot);
    let abortedWorker = false;
    const fakeRun: SwarmRun = {
      schemaVersion: 1,
      id: "run-wait",
      goal: "Long wave",
      baseCommit: "11111111",
      integrationBranch: "troop/run-wait/integration",
      expectedIntegrationSha: "11111111",
      contractVersion: 1,
      contractSha256: "abc",
      status: "running",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      config: resolveRunConfig(),
      budget: { spawnsUsed: 0, inputTokens: 0, outputTokens: 0, estimatedCostUsd: 0 },
    };

    const fakePi = makeFakePi();
    const ext = createPiTroopExtension({
      resolveRepoRoot: () => repoRoot,
      registerRoles: () => ({ ok: true, dispose() {} }),
      createFleetPublisher: (id) => new FleetRunsPublisher(id),
      createRunner: () => new FakeRunnerAdapter(),
      createFromPlan: async () => ({
        waitUntilSettled: () => new Promise<SwarmRun>(() => {}),
        pause: async () => {},
        resume: async () => {},
        diff: async () => ({ stat: "", patch: "", truncated: false }),
        apply: async () => ({ ok: true, mode: "auto" }),
        abort: async () => {
          abortedWorker = true;
        },
        clean: async () => {},
        getSnapshot: () => ({
          run: fakeRun,
          tasks: [],
          blackboardCount: 0,
          contractsMarkdown: "# C",
          activeWorkers: 1,
          mergeQueueDepth: 0,
        }),
        inspectTask: () => {
          throw new Error("none");
        },
        getRecentAuditEvents: () => [],
        shutdown: async () => {},
      }),
      openActive: async () => null,
      openLatestRun: async () => null,
    });
    ext(fakePi.pi);

    const { ctx } = makeFakeCtx({ cwd: repoRoot, hasUI: true });
    await fakePi.emitEvent("session_start", {}, ctx);

    const ac = new AbortController();
    setTimeout(() => ac.abort(), 20);
    const res = await fakePi.callTool(
      "troop_dispatch",
      {
        goal: "Long wave",
        contracts: "# C",
        wait: true,
        tasks: [
          {
            id: "t0",
            title: "Long A",
            description: "Long work A",
            ownedPaths: ["src/a.ts"],
            acceptanceCriteria: ["Done"],
          },
          {
            id: "t1",
            title: "Long B",
            description: "Long work B",
            ownedPaths: ["src/b.ts"],
            acceptanceCriteria: ["Done"],
          },
        ],
      },
      ctx,
      ac.signal,
    );
    assert.equal((res.details as { detached: boolean }).detached, true);
    assert.equal(abortedWorker, false);
  });

  it("separates autonomous triage vs operator recovery via before_agent_start messageType and emits plan_updated milestones", async () => {
    const repoRoot = makeTempDir("pi-troop-triage-repo-");
    const cacheRoot = makeTempDir("pi-troop-triage-cache-");
    initGitRepo(repoRoot);

    const runner = new FakeRunnerAdapter({
      onSpawn: async (req, handle) => {
        if (req.agent === "troop-worker") {
          if (req.nodeId.startsWith("t1:")) {
            fs.writeFileSync(path.join(req.cwd, "src", "a.ts"), "export const a = 1;\n");
            handle.complete({ output: "Implemented a.ts" });
          } else if (req.nodeId.startsWith("t2:")) {
            fs.writeFileSync(path.join(req.cwd, "src", "b.ts"), "export const b = 2;\n");
            handle.complete({ output: "Implemented b.ts" });
          } else if (req.nodeId.startsWith("remedy-wrong:")) {
            fs.writeFileSync(path.join(req.cwd, "src", "other.ts"), "export const x = 1;\n");
            handle.complete({ output: "Tried wrong file" });
          } else if (req.nodeId.startsWith("remedy-right:")) {
            fs.writeFileSync(path.join(req.cwd, "src", "fix.ts"), "export const fixed = true;\n");
            handle.complete({ output: "Created fix.ts" });
          }
        }
      },
    });

    const fakePi = makeFakePi();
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
            perMergeVerifyCommands: [],
            finalVerifyCommands: [
              'node -e "process.exit(require(\'fs\').existsSync(\'src/fix.ts\') ? 0 : 1)"',
            ],
            maxAutoRemediations: 1,
          },
        });
        controllersToClose.push(ctrl);
        return ctrl as unknown as TroopControllerLike;
      },
      openActive: async () => null,
      openLatestRun: async () => null,
    });
    ext(fakePi.pi);

    const { ctx } = makeFakeCtx({ cwd: repoRoot, hasUI: true });
    await fakePi.emitEvent("session_start", {}, ctx);

    // Idle before_agent_start returns undefined (zero overhead)
    const idlePrompt = await fakePi.emitEvent(
      "before_agent_start",
      { systemPrompt: "BASE", messageType: "user" },
      ctx,
    );
    assert.equal(idlePrompt, undefined);

    // Dispatch wave (wait: true so it pauses on final_verify_failed)
    const dispRes = await fakePi.callTool(
      "troop_dispatch",
      {
        goal: "Triage test",
        contracts: "# Contract v1",
        wait: true,
        tasks: [
          {
            id: "t1",
            title: "Initial task A",
            phase: "Phase 1",
            description: "Write src/a.ts",
            ownedPaths: ["src/a.ts"],
            acceptanceCriteria: ["a.ts exists"],
          },
          {
            id: "t2",
            title: "Initial task B",
            phase: "Phase 1",
            description: "Write src/b.ts",
            ownedPaths: ["src/b.ts"],
            acceptanceCriteria: ["b.ts exists"],
          },
        ],
      },
      ctx,
    );
    const dispDetails = dispRes.details as {
      status: string;
      pauseReason?: string;
      triageContext?: { humanDecisionRequired: boolean; remediationsRemaining: number };
    };
    assert.equal(dispDetails.status, "paused");
    assert.equal(dispDetails.pauseReason, "final_verify_failed");
    assert.equal(dispDetails.triageContext?.humanDecisionRequired, false);
    assert.equal(dispDetails.triageContext?.remediationsRemaining, 1);

    // 1. Simulate autonomous wakeup turn (messageType: "custom"): first remediation consumes the 1 allowed auto-remediation
    //    but doesn't create src/fix.ts so final verify fails again -> now remediationsRemaining=0!
    await fakePi.emitEvent(
      "before_agent_start",
      { systemPrompt: "BASE", messageType: "custom" },
      ctx,
    );

    const autoRemedy1 = await fakePi.callTool(
      "troop_update",
      {
        addTasks: [
          {
            id: "remedy-wrong",
            title: "First remediation",
            description: "Write other.ts",
            ownedPaths: ["src/other.ts"],
            acceptanceCriteria: ["other.ts exists"],
          },
        ],
        wait: true,
      },
      ctx,
    );
    assert.equal((autoRemedy1.details as { status: string }).status, "paused");
    assert.ok(
      fakePi.appendedEntries.some(
        (e) =>
          e.customType === TROOP_MILESTONE_ENTRY_TYPE &&
          (e.data as TroopMilestoneData).kind === "plan_updated",
      ),
    );

    // 2. Second autonomous turn (messageType: "custom") is now blocked by maxAutoRemediations / stagnation!
    await fakePi.emitEvent(
      "before_agent_start",
      { systemPrompt: "BASE", messageType: "custom" },
      ctx,
    );
    const autoBlocked = await fakePi.callTool(
      "troop_update",
      {
        addTasks: [
          {
            id: "remedy-right",
            title: "Real fix",
            description: "Write fix.ts",
            ownedPaths: ["src/fix.ts"],
            acceptanceCriteria: ["fix.ts exists"],
          },
        ],
      },
      ctx,
    );
    assert.equal((autoBlocked.details as { ok: boolean }).ok, false);
    assert.equal(
      (autoBlocked.details as { humanDecisionRequired?: boolean })
        .humanDecisionRequired,
      true,
    );

    // 3. Operator turn (messageType: "user") bypasses autonomous lockout and completes cleanly!
    await fakePi.emitEvent(
      "before_agent_start",
      { systemPrompt: "BASE", messageType: "user" },
      ctx,
    );
    const operatorFix = await fakePi.callTool(
      "troop_update",
      {
        addTasks: [
          {
            id: "remedy-right",
            title: "Real fix",
            description: "Write fix.ts",
            ownedPaths: ["src/fix.ts"],
            acceptanceCriteria: ["fix.ts exists"],
          },
        ],
        wait: true,
      },
      ctx,
    );
    assert.equal((operatorFix.details as { status: string }).status, "completed");
    assert.equal(fs.existsSync(path.join(repoRoot, "src", "fix.ts")), true);
  });

  it("resumes cleanly via troop_control(action: 'resume') after setup_required", async () => {
    const repoRoot = makeTempDir("pi-troop-setup-recover-");
    initGitRepo(repoRoot);
    const globalCfgPath = process.env.PI_TROOP_GLOBAL_CONFIG!;
    const userConfigOpts = { env: { PI_TROOP_GLOBAL_CONFIG: globalCfgPath } };

    let resumedCount = 0;
    const pausedRun: SwarmRun = {
      schemaVersion: 1,
      id: "run-setup",
      goal: "Setup recovery",
      baseCommit: "11111111",
      integrationBranch: "troop/run-setup/integration",
      expectedIntegrationSha: "11111111",
      contractVersion: 1,
      contractSha256: "abc",
      status: "paused",
      pauseReason: "setup_required",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      config: resolveRunConfig(),
      budget: { spawnsUsed: 1, inputTokens: 0, outputTokens: 0, estimatedCostUsd: 0 },
    };

    const fakePi = makeFakePi();
    const ext = createPiTroopExtension({
      resolveRepoRoot: () => repoRoot,
      registerRoles: () => ({ ok: true, dispose() {} }),
      createFleetPublisher: (id) => new FleetRunsPublisher(id),
      createRunner: () => new FakeRunnerAdapter(),
      createFromPlan: async () => {
        throw new Error("unused");
      },
      openActive: async () => ({
        waitUntilSettled: async () => pausedRun,
        pause: async () => {},
        resume: async () => {
          resumedCount++;
          pausedRun.status = "running";
          pausedRun.pauseReason = undefined;
        },
        diff: async () => ({ stat: "", patch: "", truncated: false }),
        apply: async () => ({ ok: true, mode: "auto" }),
        abort: async () => {},
        clean: async () => {},
        getSnapshot: () => ({
          run: pausedRun,
          tasks: [],
          blackboardCount: 0,
          contractsMarkdown: "# C",
          activeWorkers: 0,
          mergeQueueDepth: 0,
        }),
        inspectTask: () => {
          throw new Error("none");
        },
        getRecentAuditEvents: () => [],
        shutdown: async () => {},
      }),
      openLatestRun: async () => null,
      userConfigOpts,
    });
    ext(fakePi.pi);

    const { ctx } = makeFakeCtx({ cwd: repoRoot, hasUI: true });
    await fakePi.emitEvent("session_start", {}, ctx);
    const res = await fakePi.callTool("troop_control", { action: "resume" }, ctx);
    assert.equal((res.details as { ok: boolean }).ok, true);
    assert.equal(resumedCount, 1);
  });

  it("formats autonomous triage vs humanDecisionRequired wakeups and phase-grouped widget/status lines cleanly", () => {
    const baseRun: SwarmRun = {
      schemaVersion: 1,
      id: "run-wake",
      goal: "Multi-phase refactor",
      baseCommit: "11111111",
      integrationBranch: "troop/run-wake/integration",
      expectedIntegrationSha: "22222222",
      contractVersion: 1,
      contractSha256: "abc",
      status: "paused",
      pauseReason: "final_verify_failed",
      createdAt: "2026-12-13T10:00:00Z",
      updatedAt: "2026-12-13T10:02:00Z",
      config: resolveRunConfig(),
      budget: { spawnsUsed: 2, inputTokens: 1000, outputTokens: 200, estimatedCostUsd: 0.05 },
    };
    const tasks: TaskNode[] = [
      {
        id: "types",
        title: "Define types",
        phase: "Phase 1: Core",
        description: "Types",
        dependsOn: [],
        ownedPaths: ["src/types.ts"],
        acceptanceCriteria: ["Compiles"],
        leaseHeld: false,
        status: "integrated",
        attempts: [],
      },
      {
        id: "adapter",
        title: "Build adapter",
        phase: "Phase 2: Adapters",
        description: "Adapter",
        dependsOn: ["types"],
        ownedPaths: ["src/adapter.ts"],
        acceptanceCriteria: ["Tests pass"],
        leaseHeld: true,
        status: "running",
        attempts: [],
      },
    ];

    const autoTriageWakeup = buildWakeupContent(
      {
        run: baseRun,
        tasks,
        blackboardCount: 0,
        contractsMarkdown: "# C",
        activeWorkers: 0,
        mergeQueueDepth: 0,
        triageContext: {
          pauseReason: "final_verify_failed",
          remediationsUsed: 0,
          maxAutoRemediations: 2,
          remediationsRemaining: 2,
          amendmentsUsed: 0,
          maxAutoAmendments: 1,
          amendmentsRemaining: 1,
          stagnated: false,
          humanDecisionRequired: false,
          failedTasks: [],
          pendingContractBlockers: [],
          diagnostic: "npm test failed",
        },
      },
      { runId: "run-wake", goal: baseRun.goal, status: "paused" },
    );
    assert.match(autoTriageWakeup, /AUTONOMOUS TRIAGE/);
    assert.match(autoTriageWakeup, /troop_update/);
    assert.match(autoTriageWakeup, /brief 1–2 line plain-English chat note/);

    const humanWakeup = buildWakeupContent(
      {
        run: { ...baseRun, pauseReason: "budget_exceeded" },
        tasks,
        blackboardCount: 0,
        contractsMarkdown: "# C",
        activeWorkers: 0,
        mergeQueueDepth: 0,
        triageContext: {
          pauseReason: "budget_exceeded",
          remediationsUsed: 2,
          maxAutoRemediations: 2,
          remediationsRemaining: 0,
          amendmentsUsed: 0,
          maxAutoAmendments: 1,
          amendmentsRemaining: 1,
          stagnated: false,
          humanDecisionRequired: true,
          failedTasks: [],
          pendingContractBlockers: [],
        },
      },
      { runId: "run-wake", goal: baseRun.goal, status: "paused" },
    );
    assert.match(humanWakeup, /HUMAN DECISION REQUIRED/);
    assert.match(humanWakeup, /wait for their reply/);

    // Phase-grouped status and width-clamped widget
    const runningSnap: TroopStatusSnapshot = {
      run: { ...baseRun, status: "running", pauseReason: undefined },
      tasks,
      blackboardCount: 0,
      contractsMarkdown: "# C",
      activeWorkers: 1,
      mergeQueueDepth: 0,
      activeWorkerActivities: {
        adapter: {
          taskId: "adapter",
          attempt: 1,
          startedAt: "2026-12-13T10:01:00Z",
          lastActivityAt: "2026-12-13T10:01:30Z",
          currentAction: "editing src/adapter.ts",
        },
      },
    };
    const statusText = formatStatusReport(runningSnap);
    assert.match(statusText, /Phase: Phase 1: Core \(1\/1\)/);
    assert.match(statusText, /Phase: Phase 2: Adapters \(0\/1\)/);

    for (const width of [60, 100, 120]) {
      const lines = renderTroopWidgetLines(runningSnap, {
        width,
        nowMs: Date.parse("2026-12-13T10:02:00Z"),
      });
      assert.ok(lines.length >= 2);
      for (const line of lines) {
        assert.ok(
          measureVisibleWidth(line) <= width,
          `Line exceeded width ${width}: ${line}`,
        );
      }
      if (width >= 100) {
        assert.match(lines[0]!, /\[Phase 2: Adapters\]/);
      }
    }
  });

  it("enforces autonomous guardrails on troop_control(action: 'resume') and supports operator maxTotalSpawns recovery", async () => {
    const repoRoot = makeTempDir("pi-troop-resume-guard-");
    initGitRepo(repoRoot);

    const run: SwarmRun = {
      schemaVersion: 1,
      id: "run-guard",
      goal: "Guardrail test",
      baseCommit: "11111111",
      integrationBranch: "troop/run-guard/integration",
      expectedIntegrationSha: "11111111",
      contractVersion: 1,
      contractSha256: "abc",
      status: "paused",
      pauseReason: "budget_exceeded",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      config: resolveRunConfig({ maxBudgetUsd: 5, maxTotalSpawns: 4 }),
      budget: { spawnsUsed: 4, inputTokens: 100, outputTokens: 50, estimatedCostUsd: 5.1 },
    };

    let triageContext: TroopStatusSnapshot["triageContext"];
    const resumeCalls: Array<Record<string, unknown> | undefined> = [];

    const fakePi = makeFakePi();
    const ext = createPiTroopExtension({
      resolveRepoRoot: () => repoRoot,
      registerRoles: () => ({ ok: true, dispose() {} }),
      createFleetPublisher: (id) => new FleetRunsPublisher(id),
      createRunner: () => new FakeRunnerAdapter(),
      createFromPlan: async () => {
        throw new Error("unused");
      },
      openActive: async () => ({
        waitUntilSettled: async () => run,
        pause: async () => {},
        resume: async (opts) => {
          resumeCalls.push(opts as Record<string, unknown> | undefined);
          run.status = "running";
          run.pauseReason = undefined;
        },
        diff: async () => ({ stat: "", patch: "", truncated: false }),
        apply: async () => ({ ok: true, mode: "auto" }),
        abort: async () => {},
        clean: async () => {},
        getSnapshot: () => ({
          run,
          tasks: [],
          blackboardCount: 0,
          contractsMarkdown: "# C",
          activeWorkers: 0,
          mergeQueueDepth: 0,
          ...(triageContext ? { triageContext } : {}),
        }),
        inspectTask: () => {
          throw new Error("none");
        },
        getRecentAuditEvents: () => [],
        shutdown: async () => {},
      }),
      openLatestRun: async () => null,
    });
    ext(fakePi.pi);

    const { ctx } = makeFakeCtx({ cwd: repoRoot, hasUI: true });
    await fakePi.emitEvent("session_start", {}, ctx);

    // Put extension in autonomous mode via wakeup turn
    await fakePi.emitEvent(
      "before_agent_start",
      {
        systemPrompt: "BASE",
        messageType: "custom",
        message: { role: "custom", customType: TROOP_WAKEUP_MESSAGE_TYPE },
      },
      ctx,
    );

    // 1. Autonomous turn cannot raise maxBudgetUsd
    const budgetRaiseRes = await fakePi.callTool(
      "troop_control",
      { action: "resume", maxBudgetUsd: 20 },
      ctx,
    );
    assert.deepEqual(budgetRaiseRes.details, {
      ok: false,
      humanDecisionRequired: true,
      action: "resume",
      pauseReason: "budget_exceeded",
    });
    assert.equal(resumeCalls.length, 0);

    // 2. Autonomous turn cannot raise/uncap maxTotalSpawns
    run.pauseReason = "spawn_ceiling";
    const spawnRaiseRes = await fakePi.callTool(
      "troop_control",
      { action: "resume", maxTotalSpawns: null },
      ctx,
    );
    assert.deepEqual(spawnRaiseRes.details, {
      ok: false,
      humanDecisionRequired: true,
      action: "resume",
      pauseReason: "spawn_ceiling",
    });
    assert.equal(resumeCalls.length, 0);

    // 3. Autonomous turn cannot resume any human checkpoint pause reason
    for (const reason of [
      "budget_exceeded",
      "spawn_ceiling",
      "setup_required",
      "proposal_review",
      "integrity_error",
    ] as const) {
      run.status = "paused";
      run.pauseReason = reason;
      triageContext = undefined;
      const refused = await fakePi.callTool(
        "troop_control",
        { action: "resume" },
        ctx,
      );
      assert.deepEqual(refused.details, {
        ok: false,
        humanDecisionRequired: true,
        action: "resume",
        pauseReason: reason,
      });
    }
    assert.equal(resumeCalls.length, 0);

    // 4. Autonomous turn can resume triageable pause only when humanDecisionRequired === false
    run.status = "paused";
    run.pauseReason = "task_failed";
    triageContext = {
      pauseReason: "task_failed",
      remediationsUsed: 0,
      maxAutoRemediations: 2,
      remediationsRemaining: 2,
      amendmentsUsed: 0,
      maxAutoAmendments: 1,
      amendmentsRemaining: 1,
      stagnated: false,
      humanDecisionRequired: false,
      failedTasks: [],
      pendingContractBlockers: [],
    };
    const autoAllowed = await fakePi.callTool(
      "troop_control",
      { action: "resume" },
      ctx,
    );
    assert.equal((autoAllowed.details as { ok: boolean }).ok, true);
    assert.equal(resumeCalls.length, 1);
    assert.equal(resumeCalls[0]?.isAutonomousTurn, true);

    // 5. Operator turn can raise or uncap maxTotalSpawns to recover from spawn_ceiling
    await fakePi.emitEvent(
      "before_agent_start",
      { systemPrompt: "BASE", messageType: "user" },
      ctx,
    );
    run.status = "paused";
    run.pauseReason = "spawn_ceiling";
    triageContext = undefined;
    const opRaise = await fakePi.callTool(
      "troop_control",
      { action: "resume", maxTotalSpawns: 12 },
      ctx,
    );
    assert.equal((opRaise.details as { ok: boolean }).ok, true);
    assert.equal(resumeCalls.length, 2);
    assert.equal(resumeCalls[1]?.maxTotalSpawns, 12);
    assert.equal(resumeCalls[1]?.isAutonomousTurn, false);

    run.status = "paused";
    run.pauseReason = "spawn_ceiling";
    const opUncap = await fakePi.callTool(
      "troop_control",
      { action: "resume", maxTotalSpawns: null },
      ctx,
    );
    assert.equal((opUncap.details as { ok: boolean }).ok, true);
    assert.equal(resumeCalls.length, 3);
    assert.equal(resumeCalls[2]?.maxTotalSpawns, null);
    assert.equal(resumeCalls[2]?.isAutonomousTurn, false);
  });

  it("tracks turn origin across queued followUp/steer message_start events without flipping on unrelated custom messages", async () => {
    const repoRoot = makeTempDir("pi-troop-msg-start-");
    initGitRepo(repoRoot);

    const run: SwarmRun = {
      schemaVersion: 1,
      id: "run-origin",
      goal: "Turn origin tracking",
      baseCommit: "11111111",
      integrationBranch: "troop/run-origin/integration",
      expectedIntegrationSha: "11111111",
      contractVersion: 1,
      contractSha256: "abc",
      status: "paused",
      pauseReason: "budget_exceeded",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      config: resolveRunConfig({ maxBudgetUsd: 5 }),
      budget: { spawnsUsed: 1, inputTokens: 0, outputTokens: 0, estimatedCostUsd: 5.5 },
    };

    const resumeCalls: Array<Record<string, unknown> | undefined> = [];
    const fakePi = makeFakePi();
    const ext = createPiTroopExtension({
      resolveRepoRoot: () => repoRoot,
      registerRoles: () => ({ ok: true, dispose() {} }),
      createFleetPublisher: (id) => new FleetRunsPublisher(id),
      createRunner: () => new FakeRunnerAdapter(),
      createFromPlan: async () => {
        throw new Error("unused");
      },
      openActive: async () => ({
        waitUntilSettled: async () => run,
        pause: async () => {},
        resume: async (opts) => {
          resumeCalls.push(opts as Record<string, unknown> | undefined);
          run.status = "running";
          run.pauseReason = undefined;
        },
        diff: async () => ({ stat: "", patch: "", truncated: false }),
        apply: async () => ({ ok: true, mode: "auto" }),
        abort: async () => {},
        clean: async () => {},
        getSnapshot: () => ({
          run,
          tasks: [],
          blackboardCount: 0,
          contractsMarkdown: "# C",
          activeWorkers: 0,
          mergeQueueDepth: 0,
        }),
        inspectTask: () => {
          throw new Error("none");
        },
        getRecentAuditEvents: () => [],
        shutdown: async () => {},
      }),
      openLatestRun: async () => null,
    });
    ext(fakePi.pi);

    const { ctx } = makeFakeCtx({ cwd: repoRoot, hasUI: true });
    await fakePi.emitEvent("session_start", {}, ctx);

    // 1. Start in a user turn via before_agent_start
    await fakePi.emitEvent(
      "before_agent_start",
      { systemPrompt: "BASE", messageType: "user" },
      ctx,
    );

    // 2. Unrelated custom message via message_start must NOT flip origin to autonomous
    await fakePi.emitEvent(
      "message_start",
      {
        type: "message_start",
        message: { role: "custom", customType: "unrelated-extension-banner" },
      },
      ctx,
    );
    const stillOperator = await fakePi.callTool(
      "troop_control",
      { action: "resume", maxBudgetUsd: 10 },
      ctx,
    );
    assert.equal((stillOperator.details as { ok: boolean }).ok, true);
    assert.equal(resumeCalls.length, 1);
    assert.equal(resumeCalls[0]?.isAutonomousTurn, false);

    // 3. Queued followUp pi-troop-wakeup arrives mid-stream (no before_agent_start!) -> flips to autonomous
    run.status = "paused";
    run.pauseReason = "budget_exceeded";
    await fakePi.emitEvent(
      "message_start",
      {
        type: "message_start",
        message: { role: "custom", customType: TROOP_WAKEUP_MESSAGE_TYPE },
      },
      ctx,
    );
    const blockedOnWakeup = await fakePi.callTool(
      "troop_control",
      { action: "resume", maxBudgetUsd: 25 },
      ctx,
    );
    assert.equal((blockedOnWakeup.details as { ok: boolean }).ok, false);
    assert.equal(
      (blockedOnWakeup.details as { humanDecisionRequired?: boolean })
        .humanDecisionRequired,
      true,
    );
    assert.equal(resumeCalls.length, 1);

    // 4. Queued user steer/followUp arrives mid-stream (no before_agent_start!) -> flips back to operator
    await fakePi.emitEvent(
      "message_start",
      {
        type: "message_start",
        message: { role: "user", content: "Raise budget to $25 and resume" },
      },
      ctx,
    );
    const operatorRecovered = await fakePi.callTool(
      "troop_control",
      { action: "resume", maxBudgetUsd: 25 },
      ctx,
    );
    assert.equal((operatorRecovered.details as { ok: boolean }).ok, true);
    assert.equal(resumeCalls.length, 2);
    assert.equal(resumeCalls[1]?.maxBudgetUsd, 25);
    assert.equal(resumeCalls[1]?.isAutonomousTurn, false);
  });

  it("stops runaway scout subagent if AbortSignal fires while runner.spawn() is in flight", async () => {
    const repoRoot = makeTempDir("pi-troop-scout-abort-race-");
    initGitRepo(repoRoot);

    const stoppedRunIds: string[] = [];
    let resolveSpawn!: (res: { runId: string }) => void;
    let spawnStarted!: () => void;
    const spawnStartedPromise = new Promise<void>((resolve) => {
      spawnStarted = resolve;
    });

    const raceRunner = {
      name: "race-runner",
      supportsSteer: false,
      async isAvailable() {
        return true;
      },
      async spawn() {
        spawnStarted();
        return await new Promise<{ runId: string }>((resolve) => {
          resolveSpawn = resolve;
        });
      },
      async status(runId: string) {
        return { runId, state: "stopped" as const };
      },
      async steer() {},
      async stop(runId: string) {
        stoppedRunIds.push(runId);
      },
      onEvent() {
        return () => {};
      },
    };

    const abortController = new AbortController();
    const scoutPromise = executeTroopScout(
      {
        queries: [{ id: "q-race", topic: "Race", question: "Test abort race" }],
        includeRepoContext: false,
      },
      {
        repoRoot,
        cwd: repoRoot,
        runner: raceRunner,
        signal: abortController.signal,
      },
    );

    // Wait until runner.spawn() is in flight, then abort BEFORE spawn() resolves
    await spawnStartedPromise;
    abortController.abort();
    // Now resolve spawn() after onAbort already settled the waiter
    resolveSpawn({ runId: "scout-run-in-flight-1" });

    const res = await scoutPromise;
    assert.equal(res.aborted, true);
    assert.equal(res.ok, false);
    assert.deepEqual(stoppedRunIds, ["scout-run-in-flight-1"]);
  });

  it("short-circuits remaining troop_scout queries on maxBudgetUsd and meters mid-wave scout spend via recordExternalBudget", async () => {
    const repoRoot = makeTempDir("pi-troop-scout-budget-");
    initGitRepo(repoRoot);
    const globalCfgPath = process.env.PI_TROOP_GLOBAL_CONFIG!;
    const userConfigOpts = { env: { PI_TROOP_GLOBAL_CONFIG: globalCfgPath } };

    const spawnedTopics: string[] = [];
    const runner = new FakeRunnerAdapter({
      onSpawn: async (req, handle) => {
        spawnedTopics.push(req.label ?? req.nodeId);
        handle.complete({
          output: `Findings for ${req.nodeId}`,
          usage: { inputTokens: 100, outputTokens: 50, costUsd: 0.5 },
        });
      },
    });

    // Direct executeTroopScout short-circuit with currentRunCostUsd = 0.6 and maxBudgetUsd = 1.0
    const scoutRes = await executeTroopScout(
      {
        queries: [
          { id: "q1", topic: "Area 1", question: "Inspect 1" },
          { id: "q2", topic: "Area 2", question: "Inspect 2" },
          { id: "q3", topic: "Area 3", question: "Inspect 3" },
        ],
        includeRepoContext: false,
      },
      {
        repoRoot,
        cwd: repoRoot,
        runner,
        currentRunCostUsd: 0.6,
        maxBudgetUsd: 1.0,
        userConfigOpts,
      },
    );

    // Query 1 launches (0.6 -> 1.1 >= 1.0), queries 2 and 3 are skipped without spawning!
    assert.equal(spawnedTopics.length, 1);
    assert.equal(scoutRes.ok, true);
    assert.equal(scoutRes.results[0]?.ok, true);
    assert.equal(scoutRes.results[1]?.ok, false);
    assert.equal(scoutRes.results[1]?.skippedReason, "maxBudgetUsd");
    assert.equal(scoutRes.results[2]?.ok, false);
    assert.equal(scoutRes.results[2]?.skippedReason, "maxBudgetUsd");
    assert.match(scoutRes.text, /SKIPPED — maxBudgetUsd/);

    // Mid-wave scout usage is metered directly into controller.recordExternalBudget("troop-scout", delta)
    const metered: Array<{ role: string; delta: BudgetState }> = [];
    const activeRun: SwarmRun = {
      schemaVersion: 1,
      id: "run-midwave-scout",
      goal: "Mid-wave scout",
      baseCommit: "11111111",
      integrationBranch: "troop/run-midwave-scout/integration",
      expectedIntegrationSha: "11111111",
      contractVersion: 1,
      contractSha256: "abc",
      status: "running",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      config: resolveRunConfig({ maxBudgetUsd: 10 }),
      budget: { spawnsUsed: 1, inputTokens: 0, outputTokens: 0, estimatedCostUsd: 0.2 },
    };

    const fakePi = makeFakePi();
    const ext = createPiTroopExtension({
      resolveRepoRoot: () => repoRoot,
      registerRoles: () => ({ ok: true, dispose() {} }),
      createFleetPublisher: (id) => new FleetRunsPublisher(id),
      createRunner: () => runner,
      createFromPlan: async () => {
        throw new Error("unused");
      },
      openActive: async () => ({
        waitUntilSettled: async () => activeRun,
        pause: async () => {},
        resume: async () => {},
        recordExternalBudget: (role, delta) => {
          metered.push({ role, delta });
        },
        diff: async () => ({ stat: "", patch: "", truncated: false }),
        apply: async () => ({ ok: true, mode: "auto" }),
        abort: async () => {},
        clean: async () => {},
        getSnapshot: () => ({
          run: activeRun,
          tasks: [],
          blackboardCount: 0,
          contractsMarkdown: "# C",
          activeWorkers: 1,
          mergeQueueDepth: 0,
        }),
        inspectTask: () => {
          throw new Error("none");
        },
        getRecentAuditEvents: () => [],
        shutdown: async () => {},
      }),
      openLatestRun: async () => null,
      userConfigOpts,
    });
    ext(fakePi.pi);

    const { ctx } = makeFakeCtx({ cwd: repoRoot, hasUI: true });
    await fakePi.emitEvent("session_start", {}, ctx);
    await fakePi.callTool(
      "troop_scout",
      { queries: [{ id: "mw", topic: "Mid-wave", question: "Check callers" }] },
      ctx,
    );
    assert.equal(metered.length, 1);
    assert.equal(metered[0]?.role, "troop-scout");
    assert.equal(metered[0]?.delta.spawnsUsed, 1);
    assert.equal(metered[0]?.delta.estimatedCostUsd, 0.5);
  });

  it("forwards models.default and role overrides in troop_scout in both UI and headless sessions", async () => {
    const repoRoot = makeTempDir("pi-troop-scout-models-");
    initGitRepo(repoRoot);
    const globalCfgPath = process.env.PI_TROOP_GLOBAL_CONFIG!;
    const userConfigOpts = { env: { PI_TROOP_GLOBAL_CONFIG: globalCfgPath } };
    saveGlobalConfig(
      { models: { default: "openai/gpt-5:medium" } },
      userConfigOpts,
    );

    const seenModels: Array<{ model?: string; thinking?: string }> = [];
    const runner = new FakeRunnerAdapter({
      onSpawn: async (req, handle) => {
        seenModels.push({ model: req.model, thinking: req.thinking });
        handle.complete({ output: "ok" });
      },
    });

    const fakePi = makeFakePi();
    const ext = createPiTroopExtension({
      resolveRepoRoot: () => repoRoot,
      registerRoles: () => ({ ok: true, dispose() {} }),
      createFleetPublisher: (id) => new FleetRunsPublisher(id),
      createRunner: () => runner,
      createFromPlan: async () => {
        throw new Error("unused");
      },
      openActive: async () => null,
      openLatestRun: async () => null,
      userConfigOpts,
    });
    ext(fakePi.pi);

    const { ctx: uiCtx } = makeFakeCtx({ cwd: repoRoot, hasUI: true });
    const uiRes = await fakePi.callTool(
      "troop_scout",
      { queries: [{ topic: "UI check", question: "Check" }] },
      uiCtx,
    );
    assert.match(uiRes.text, /Defaults: maxConcurrency=4 \| autoApply=true/);

    const { ctx: headlessCtx } = makeFakeCtx({ cwd: repoRoot, hasUI: false });
    const headlessRes = await fakePi.callTool(
      "troop_scout",
      { queries: [{ topic: "Headless check", question: "Check" }] },
      headlessCtx,
    );
    assert.match(headlessRes.text, /Defaults: maxConcurrency=4 \| autoApply=true/);
    assert.deepEqual(seenModels, [
      { model: "openai/gpt-5", thinking: "medium" },
      { model: "openai/gpt-5", thinking: "medium" },
    ]);
  });

  it("pre-suppresses wakeups and awaits handleTerminal on synchronous settlement in troop_control(resume), troop_update, and wait:false dispatchFromPlan", async () => {
    const repoRoot = makeTempDir("pi-troop-wait-races-");
    initGitRepo(repoRoot);

    // Part A: troop_control(resume, wait: true) synchronously completes during ctrl.resume()
    {
      const run: SwarmRun = {
        schemaVersion: 1,
        id: "run-sync-resume",
        goal: "Sync resume",
        baseCommit: "11111111",
        integrationBranch: "troop/run-sync-resume/integration",
        expectedIntegrationSha: "22222222",
        contractVersion: 1,
        contractSha256: "abc",
        status: "paused",
        pauseReason: "user",
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        config: resolveRunConfig({ autoApply: true }),
        budget: { spawnsUsed: 1, inputTokens: 0, outputTokens: 0, estimatedCostUsd: 0 },
      };

      let applyFinished = false;
      let onStateChangeCb: ((snap: TroopStatusSnapshot) => void) | undefined;

      const makeSnap = (): TroopStatusSnapshot => ({
        run: { ...run },
        tasks: [],
        blackboardCount: 0,
        contractsMarkdown: "# C",
        activeWorkers: 0,
        mergeQueueDepth: 0,
      });

      const fakePi = makeFakePi();
      const ext = createPiTroopExtension({
        resolveRepoRoot: () => repoRoot,
        registerRoles: () => ({ ok: true, dispose() {} }),
        createFleetPublisher: (id) => new FleetRunsPublisher(id),
        createRunner: () => new FakeRunnerAdapter(),
        createFromPlan: async () => {
          throw new Error("unused");
        },
        openActive: async (opts) => {
          onStateChangeCb = opts.onStateChange;
          return {
            waitUntilSettled: async () => run,
            pause: async () => {},
            resume: async () => {
              // Synchronously settles during resume() AND emits onStateChange!
              run.status = "completed";
              run.pauseReason = undefined;
              onStateChangeCb?.(makeSnap());
            },
            diff: async () => ({ stat: "", patch: "", truncated: false }),
            apply: async () => {
              await new Promise((r) => setTimeout(r, 15));
              applyFinished = true;
              return {
                ok: true,
                mode: "auto",
                strategyUsed: "ff",
                targetBranch: "main",
                preApplyHeadSha: "11111111",
                appliedHeadSha: "22222222",
              };
            },
            abort: async () => {},
            clean: async () => {},
            getSnapshot: makeSnap,
            inspectTask: () => {
              throw new Error("none");
            },
            getRecentAuditEvents: () => [],
            shutdown: async () => {},
          };
        },
        openLatestRun: async () => null,
      });
      ext(fakePi.pi);

      const { ctx } = makeFakeCtx({ cwd: repoRoot, hasUI: true });
      await fakePi.emitEvent("session_start", {}, ctx);
      const res = await fakePi.callTool(
        "troop_control",
        { action: "resume", wait: true },
        ctx,
      );
      // handleTerminal was awaited before returning, landing is reported, and ZERO duplicate wakeups fired!
      assert.equal(applyFinished, true);
      const details = res.details as {
        status: string;
        landing?: { status: string };
      };
      assert.equal(details.status, "completed");
      assert.equal(details.landing?.status, "applied");
      assert.equal(fakePi.sentMessages.length, 0);
    }

    // Part B: troop_update(wait: true) synchronously completes during ctrl.mutateDag()
    {
      const run: SwarmRun = {
        schemaVersion: 1,
        id: "run-sync-update",
        goal: "Sync update",
        baseCommit: "11111111",
        integrationBranch: "troop/run-sync-update/integration",
        expectedIntegrationSha: "33333333",
        contractVersion: 1,
        contractSha256: "abc",
        status: "paused",
        pauseReason: "final_verify_failed",
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        config: resolveRunConfig({ autoApply: true }),
        budget: { spawnsUsed: 1, inputTokens: 0, outputTokens: 0, estimatedCostUsd: 0 },
      };

      let applyFinished = false;
      let onStateChangeCb: ((snap: TroopStatusSnapshot) => void) | undefined;
      const makeSnap = (): TroopStatusSnapshot => ({
        run: { ...run },
        tasks: [],
        blackboardCount: 0,
        contractsMarkdown: "# C",
        activeWorkers: 0,
        mergeQueueDepth: 0,
      });

      const fakePi = makeFakePi();
      const ext = createPiTroopExtension({
        resolveRepoRoot: () => repoRoot,
        registerRoles: () => ({ ok: true, dispose() {} }),
        createFleetPublisher: (id) => new FleetRunsPublisher(id),
        createRunner: () => new FakeRunnerAdapter(),
        createFromPlan: async () => {
          throw new Error("unused");
        },
        openActive: async (opts) => {
          onStateChangeCb = opts.onStateChange;
          return {
            waitUntilSettled: async () => run,
            pause: async () => {},
            resume: async () => {},
            mutateDag: async () => {
              run.status = "completed";
              run.pauseReason = undefined;
              onStateChangeCb?.(makeSnap());
              return { ok: true, resumed: true };
            },
            diff: async () => ({ stat: "", patch: "", truncated: false }),
            apply: async () => {
              await new Promise((r) => setTimeout(r, 15));
              applyFinished = true;
              return {
                ok: true,
                mode: "auto",
                strategyUsed: "ff",
                targetBranch: "main",
                preApplyHeadSha: "11111111",
                appliedHeadSha: "33333333",
              };
            },
            abort: async () => {},
            clean: async () => {},
            getSnapshot: makeSnap,
            inspectTask: () => {
              throw new Error("none");
            },
            getRecentAuditEvents: () => [],
            shutdown: async () => {},
          };
        },
        openLatestRun: async () => null,
      });
      ext(fakePi.pi);

      const { ctx } = makeFakeCtx({ cwd: repoRoot, hasUI: false });
      await fakePi.emitEvent("session_start", {}, ctx);
      const res = await fakePi.callTool(
        "troop_update",
        { resume: true },
        ctx,
      );
      assert.equal(applyFinished, true);
      const details = res.details as {
        status: string;
        landing?: { status: string };
      };
      assert.equal(details.status, "completed");
      assert.equal(details.landing?.status, "applied");
      assert.equal(fakePi.sentMessages.length, 0);
    }

    // Part C: dispatchFromPlan with wait: false where createFromPlan immediately pauses on budget_exceeded
    {
      const pausedRun: SwarmRun = {
        schemaVersion: 1,
        id: "run-immediate-pause",
        goal: "Immediate pause",
        baseCommit: "11111111",
        integrationBranch: "troop/run-immediate-pause/integration",
        expectedIntegrationSha: "11111111",
        contractVersion: 1,
        contractSha256: "abc",
        status: "paused",
        pauseReason: "budget_exceeded",
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        config: resolveRunConfig({ maxBudgetUsd: 1 }),
        budget: { spawnsUsed: 1, inputTokens: 0, outputTokens: 0, estimatedCostUsd: 1.5 },
      };
      const pausedSnap: TroopStatusSnapshot = {
        run: pausedRun,
        tasks: [],
        blackboardCount: 0,
        contractsMarkdown: "# C",
        activeWorkers: 0,
        mergeQueueDepth: 0,
      };

      const fakePi = makeFakePi();
      const ext = createPiTroopExtension({
        resolveRepoRoot: () => repoRoot,
        registerRoles: () => ({ ok: true, dispose() {} }),
        createFleetPublisher: (id) => new FleetRunsPublisher(id),
        createRunner: () => new FakeRunnerAdapter(),
        createFromPlan: async (_plan, opts) => {
          // Fires onStateChange while controller is still null inside createFromPlan
          opts.onStateChange?.(pausedSnap);
          return {
            waitUntilSettled: async () => pausedRun,
            pause: async () => {},
            resume: async () => {},
            diff: async () => ({ stat: "", patch: "", truncated: false }),
            apply: async () => ({ ok: true, mode: "auto" }),
            abort: async () => {},
            clean: async () => {},
            getSnapshot: () => pausedSnap,
            inspectTask: () => {
              throw new Error("none");
            },
            getRecentAuditEvents: () => [],
            shutdown: async () => {},
          };
        },
        openActive: async () => null,
        openLatestRun: async () => null,
      });
      ext(fakePi.pi);

      const { ctx } = makeFakeCtx({ cwd: repoRoot, hasUI: true });
      await fakePi.emitEvent("session_start", {}, ctx);
      const dispRes = await fakePi.callTool(
        "troop_dispatch",
        {
          goal: "Immediate pause",
          contracts: "# C",
          wait: false,
          tasks: [
            {
              id: "t1",
              title: "Task 1",
              description: "Do work 1",
              ownedPaths: ["src/a.ts"],
              acceptanceCriteria: ["Done"],
            },
            {
              id: "t2",
              title: "Task 2",
              description: "Do work 2",
              ownedPaths: ["src/b.ts"],
              acceptanceCriteria: ["Done"],
            },
          ],
        },
        ctx,
      );
      assert.equal(
        (dispRes.details as { pauseReason?: string }).pauseReason,
        "budget_exceeded",
      );
      // Allow emitPauseWakeup microtask to flush
      await new Promise((r) => setTimeout(r, 10));
      assert.equal(fakePi.sentMessages.length, 1);
      assert.equal(
        (fakePi.sentMessages[0]?.message as { customType?: string }).customType,
        TROOP_WAKEUP_MESSAGE_TYPE,
      );
    }
  });

  it("allows troop_update steerTasks to target a task added in the same addTasks batch", async () => {
    const repoRoot = makeTempDir("pi-troop-add-and-steer-");
    initGitRepo(repoRoot);

    const run: SwarmRun = {
      schemaVersion: 1,
      id: "run-add-steer",
      goal: "Add and steer",
      baseCommit: "11111111",
      integrationBranch: "troop/run-add-steer/integration",
      expectedIntegrationSha: "11111111",
      contractVersion: 1,
      contractSha256: "abc",
      status: "running",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      config: resolveRunConfig(),
      budget: { spawnsUsed: 1, inputTokens: 0, outputTokens: 0, estimatedCostUsd: 0 },
    };

    let capturedMutation: Record<string, unknown> | undefined;
    const fakePi = makeFakePi();
    const ext = createPiTroopExtension({
      resolveRepoRoot: () => repoRoot,
      registerRoles: () => ({ ok: true, dispose() {} }),
      createFleetPublisher: (id) => new FleetRunsPublisher(id),
      createRunner: () => new FakeRunnerAdapter(),
      createFromPlan: async () => {
        throw new Error("unused");
      },
      openActive: async () => ({
        waitUntilSettled: async () => run,
        pause: async () => {},
        resume: async () => {},
        mutateDag: async (mutation) => {
          capturedMutation = mutation as unknown as Record<string, unknown>;
          return {
            ok: true,
            addedTasks: [
              {
                id: "new-helper",
                title: "Add helper",
                description: "Helper",
                dependsOn: [],
                ownedPaths: ["src/helper.ts"],
                acceptanceCriteria: ["Works"],
                leaseHeld: false,
                status: "pending",
                attempts: [],
              },
            ],
            steeredResults: [
              {
                mode: "queued_note",
                taskId: "new-helper",
                message: "Watch out for edge cases",
              },
            ],
          };
        },
        diff: async () => ({ stat: "", patch: "", truncated: false }),
        apply: async () => ({ ok: true, mode: "auto" }),
        abort: async () => {},
        clean: async () => {},
        getSnapshot: () => ({
          run,
          tasks: [
            {
              id: "existing-task",
              title: "Existing",
              description: "Existing",
              dependsOn: [],
              ownedPaths: ["src/base.ts"],
              acceptanceCriteria: ["Done"],
              leaseHeld: true,
              status: "running",
              attempts: [],
            },
          ],
          blackboardCount: 0,
          contractsMarkdown: "# C",
          activeWorkers: 1,
          mergeQueueDepth: 0,
        }),
        inspectTask: () => {
          throw new Error("none");
        },
        getRecentAuditEvents: () => [],
        shutdown: async () => {},
      }),
      openLatestRun: async () => null,
    });
    ext(fakePi.pi);

    const { ctx } = makeFakeCtx({ cwd: repoRoot, hasUI: true });
    await fakePi.emitEvent("session_start", {}, ctx);
    const res = await fakePi.callTool(
      "troop_update",
      {
        addTasks: [
          {
            id: "new-helper",
            title: "Add helper",
            description: "Write helper",
            ownedPaths: ["src/helper.ts"],
            acceptanceCriteria: ["Helper works"],
          },
        ],
        steerTasks: [
          {
            taskId: "new-helper",
            message: "Watch out for edge cases",
          },
        ],
      },
      ctx,
    );
    assert.equal((res.details as { ok: boolean }).ok, true);
    assert.deepEqual(capturedMutation?.steerTasks, [
      { taskId: "new-helper", message: "Watch out for edge cases" },
    ]);
  });

  it("enforces anti-swarm fast path for single-task and tiny sequential plans while allowing parallel and stacked waves", async () => {
    const single = evaluateSwarmWorthiness([
      { id: "t1", dependsOn: [], ownedPaths: ["src/a.ts"] },
    ]);
    assert.equal(single.worthy, false);

    const tinySeq = evaluateSwarmWorthiness([
      { id: "t1", dependsOn: [], ownedPaths: ["src/a.ts"] },
      { id: "t2", dependsOn: ["t1"], ownedPaths: ["src/b.ts"] },
    ]);
    assert.equal(tinySeq.worthy, false);
    assert.equal(tinySeq.parallelismRatio, 1);
    assert.equal(tinySeq.estimatedOwnedFileCount, 2);

    const parallel = evaluateSwarmWorthiness([
      { id: "t1", dependsOn: [], ownedPaths: ["src/a.ts"] },
      { id: "t2", dependsOn: [], ownedPaths: ["src/b.ts"] },
    ]);
    assert.equal(parallel.worthy, true);
    assert.equal(parallel.parallelismRatio, 2);

    const repoRoot = makeTempDir("pi-troop-fastpath-");
    initGitRepo(repoRoot);
    let createCalled = 0;
    const fakePi = makeFakePi();
    const ext = createPiTroopExtension({
      resolveRepoRoot: () => repoRoot,
      registerRoles: () => ({ ok: true, dispose() {} }),
      createFleetPublisher: (id) => new FleetRunsPublisher(id),
      createRunner: () => new FakeRunnerAdapter(),
      createFromPlan: async () => {
        createCalled++;
        throw new Error("should not be called for fast-path plan");
      },
      openActive: async () => null,
      openLatestRun: async () => null,
    });
    ext(fakePi.pi);

    const { ctx } = makeFakeCtx({ cwd: repoRoot, hasUI: true });
    await fakePi.emitEvent("session_start", {}, ctx);
    const fastRes = await fakePi.callTool(
      "troop_dispatch",
      {
        goal: "Fix typo",
        contracts: "# C",
        tasks: [
          {
            id: "fix",
            title: "Fix typo",
            description: "Fix one line",
            ownedPaths: ["src/a.ts"],
            acceptanceCriteria: ["Fixed"],
          },
        ],
      },
      ctx,
    );
    assert.equal(createCalled, 0);
    assert.equal((fastRes.details as { ok: boolean }).ok, false);
    assert.equal(
      (fastRes.details as { fastPathRecommended?: boolean }).fastPathRecommended,
      true,
    );
    assert.match(fastRes.text, /Fast path recommended/);
  });

  it("clears sticky warmSnapshot and widget when unrelated user chat starts while suppressing redundant completion toasts", async () => {
    const repoRoot = makeTempDir("pi-troop-warm-clear-");
    initGitRepo(repoRoot);
    const completedRun: SwarmRun = {
      schemaVersion: 1,
      id: "run-warm-1",
      goal: "Refactor auth",
      baseCommit: "11111111",
      integrationBranch: "troop/run-warm-1/integration",
      expectedIntegrationSha: "22222222",
      contractVersion: 1,
      contractSha256: "abc",
      status: "completed",
      targetBranch: "main",
      preApplyHeadSha: "11111111",
      appliedHeadSha: "22222222",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      config: resolveRunConfig(),
      budget: { spawnsUsed: 2, inputTokens: 0, outputTokens: 0, estimatedCostUsd: 0.02 },
    };
    const completedSnap: TroopStatusSnapshot = {
      run: completedRun,
      tasks: [
        {
          id: "t1",
          title: "Auth",
          description: "Auth",
          dependsOn: [],
          ownedPaths: ["src/auth.ts"],
          acceptanceCriteria: ["ok"],
          leaseHeld: false,
          status: "integrated",
          attempts: [],
        },
      ],
      blackboardCount: 0,
      contractsMarkdown: "# C",
      activeWorkers: 0,
      mergeQueueDepth: 0,
    };

    assert.equal(
      isPromptRelatedToRecentWave("undo that last change", completedSnap, null),
      true,
    );
    assert.equal(
      isPromptRelatedToRecentWave("explain how Promise.race works", completedSnap, null),
      false,
    );

    const fakePi = makeFakePi();
    let onStateChangeCb: ((snap: TroopStatusSnapshot) => void) | undefined;
    let currentSnap: TroopStatusSnapshot = {
      ...completedSnap,
      run: { ...completedRun, status: "running" },
    };
    const ext = createPiTroopExtension({
      resolveRepoRoot: () => repoRoot,
      registerRoles: () => ({ ok: true, dispose() {} }),
      createFleetPublisher: (id) => new FleetRunsPublisher(id),
      createRunner: () => new FakeRunnerAdapter(),
      createFromPlan: async (_plan, opts) => {
        onStateChangeCb = opts.onStateChange;
        return {
          waitUntilSettled: async () => currentSnap.run,
          pause: async () => {},
          resume: async () => {},
          diff: async () => ({ stat: "", patch: "", truncated: false }),
          apply: async () => ({
            ok: true,
            mode: "auto",
            strategyUsed: "ff",
            targetBranch: "main",
            preApplyHeadSha: "11111111",
            appliedHeadSha: "22222222",
          }),
          abort: async () => {},
          clean: async () => {},
          getSnapshot: () => currentSnap,
          inspectTask: () => {
            throw new Error("none");
          },
          getRecentAuditEvents: () => [],
          shutdown: async () => {},
        } as TroopControllerLike;
      },
      openActive: async () => null,
      openLatestRun: async () => null,
    });
    ext(fakePi.pi);

    const { ctx, notifications } = makeFakeCtx({ cwd: repoRoot, hasUI: true });
    const widgetHistory: Array<unknown> = [];
    ctx.ui.setWidget = (_key: string, factory: unknown) => {
      widgetHistory.push(factory);
    };
    await fakePi.emitEvent("session_start", {}, ctx);
    await fakePi.callTool(
      "troop_dispatch",
      {
        goal: "Refactor auth",
        contracts: "# C",
        tasks: [
          {
            id: "t1",
            title: "A",
            description: "A",
            ownedPaths: ["src/a.ts"],
            acceptanceCriteria: ["ok"],
          },
          {
            id: "t2",
            title: "B",
            description: "B",
            ownedPaths: ["src/b.ts"],
            acceptanceCriteria: ["ok"],
          },
        ],
      },
      ctx,
    );

    // Transition to completed: wakeup fires, redundant completion toast is NOT emitted
    currentSnap = completedSnap;
    onStateChangeCb?.(completedSnap);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(fakePi.sentMessages.length, 1);
    assert.equal(
      notifications.some((n) => /Applied swarm changes/.test(n.message)),
      false,
    );

    // Wave-related prompt preserves warm context
    const related = await fakePi.emitEvent(
      "before_agent_start",
      { systemPrompt: "BASE", messageType: "user", prompt: "can you undo the wave?" },
      ctx,
    );
    assert.ok(related && typeof related === "object");

    // Unrelated prompt immediately clears warm snapshot and dismisses the widget
    const unrelated = await fakePi.emitEvent(
      "before_agent_start",
      {
        systemPrompt: "BASE",
        messageType: "user",
        prompt: "explain how JavaScript closures work",
      },
      ctx,
    );
    assert.equal(unrelated, undefined);
    assert.equal(widgetHistory[widgetHistory.length - 1], undefined);
  });

  it("resets turn origin on agent_end so a finished autonomous wakeup never leaks into the next operator turn", async () => {
    const repoRoot = makeTempDir("pi-troop-turn-origin-");
    initGitRepo(repoRoot);
    const capturedAutonomous: boolean[] = [];
    const pausedRun: SwarmRun = {
      schemaVersion: 1,
      id: "run-origin",
      goal: "Origin test",
      baseCommit: "11111111",
      integrationBranch: "troop/run-origin/integration",
      expectedIntegrationSha: "11111111",
      contractVersion: 1,
      contractSha256: "abc",
      status: "paused",
      pauseReason: "task_failed",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      config: resolveRunConfig(),
      budget: { spawnsUsed: 1, inputTokens: 0, outputTokens: 0, estimatedCostUsd: 0 },
    };

    const fakePi = makeFakePi();
    const ext = createPiTroopExtension({
      resolveRepoRoot: () => repoRoot,
      registerRoles: () => ({ ok: true, dispose() {} }),
      createFleetPublisher: (id) => new FleetRunsPublisher(id),
      createRunner: () => new FakeRunnerAdapter(),
      createFromPlan: async () => {
        throw new Error("unused");
      },
      openActive: async () => ({
        waitUntilSettled: async () => pausedRun,
        pause: async () => {},
        resume: async () => {},
        mutateDag: async (mut) => {
          capturedAutonomous.push(Boolean(mut.isAutonomousTurn));
          return { ok: true, resumed: true };
        },
        diff: async () => ({ stat: "", patch: "", truncated: false }),
        apply: async () => ({ ok: true, mode: "auto" }),
        abort: async () => {},
        clean: async () => {},
        getSnapshot: () => ({
          run: pausedRun,
          tasks: [
            {
              id: "t1",
              title: "T1",
              description: "T1",
              dependsOn: [],
              ownedPaths: ["src/a.ts"],
              acceptanceCriteria: ["ok"],
              leaseHeld: false,
              status: "failed",
              attempts: [],
            },
          ],
          blackboardCount: 0,
          contractsMarkdown: "# C",
          activeWorkers: 0,
          mergeQueueDepth: 0,
        }),
        inspectTask: () => {
          throw new Error("none");
        },
        getRecentAuditEvents: () => [],
        shutdown: async () => {},
      }),
      openLatestRun: async () => null,
    });
    ext(fakePi.pi);

    const { ctx } = makeFakeCtx({ cwd: repoRoot, hasUI: true });
    await fakePi.emitEvent("session_start", {}, ctx);

    await fakePi.emitEvent(
      "before_agent_start",
      {
        systemPrompt: "BASE",
        messageType: "custom",
        message: { customType: TROOP_WAKEUP_MESSAGE_TYPE },
      },
      ctx,
    );
    await fakePi.callTool("troop_update", { retryTasks: [{ taskId: "t1" }] }, ctx);
    assert.equal(capturedAutonomous[0], true);

    await fakePi.emitEvent("agent_end", { messages: [] }, ctx);
    await fakePi.callTool("troop_update", { retryTasks: [{ taskId: "t1" }] }, ctx);
    assert.equal(capturedAutonomous[1], false);
  });

  it("registers non-empty promptGuidelines on troop_scout and troop_dispatch while keeping idle before_agent_start context undefined", () => {
    const fakePi = makeFakePi();
    const ext = createPiTroopExtension({
      resolveRepoRoot: () => null,
      registerRoles: () => ({ ok: true, dispose() {} }),
      createRunner: () => new FakeRunnerAdapter(),
      openActive: async () => null,
      openLatestRun: async () => null,
    });
    ext(fakePi.pi);

    const scoutTool = fakePi.tools.get("troop_scout");
    const dispatchTool = fakePi.tools.get("troop_dispatch");
    assert.ok(scoutTool);
    assert.ok(dispatchTool);
    assert.ok(
      Array.isArray(scoutTool.promptGuidelines) &&
        scoutTool.promptGuidelines.length > 0,
    );
    assert.ok(
      Array.isArray(dispatchTool.promptGuidelines) &&
        dispatchTool.promptGuidelines.length > 0,
    );
    assert.match(scoutTool.promptGuidelines.join("\n"), /troop_scout/);
    assert.match(dispatchTool.promptGuidelines.join("\n"), /troop_dispatch/);
    assert.match(
      dispatchTool.promptGuidelines.join("\n"),
      /2\+ independent parallelizable/,
    );
    assert.equal(buildTroopOrchestratorContext(null, null), undefined);
  });

  it("promotes non-slow final test commands to perMerge when no typecheck/lint exists, respects slowCommands demotion, and reports both in buildTroopRepoContextFooter", () => {
    const testOnlyRepo = makeTempDir("pi-troop-verify-testonly-");
    initGitRepo(testOnlyRepo);
    fs.writeFileSync(
      path.join(testOnlyRepo, "package.json"),
      JSON.stringify({ name: "test-only", scripts: { test: "node --test" } }),
      "utf8",
    );

    // 1. Test-only repo promotes fast `npm test` into perMerge
    const promoted = resolveAutoVerifyCommandsForRepo(testOnlyRepo);
    assert.deepEqual(promoted.perMerge, ["npm test"]);
    assert.deepEqual(promoted.final, ["npm test"]);

    const effective = loadEffectiveConfig({
      env: { PI_TROOP_GLOBAL_CONFIG: process.env.PI_TROOP_GLOBAL_CONFIG },
    });
    const promotedFooter = buildTroopRepoContextFooter(testOnlyRepo, effective);
    assert.match(
      promotedFooter,
      /Verify commands: perMerge=npm test \(auto-detected\) \| final=npm test \(auto-detected\)/,
    );

    // 2. RepoMemory slowCommands demotes `npm test` back out of perMerge to final-only
    updateRepoMemoryFromRun(testOnlyRepo, {
      run: {
        status: "completed",
        config: {
          perMergeVerifyCommands: ["npm test"],
          finalVerifyCommands: ["npm test"],
        },
      },
      tasks: [
        {
          id: "t1",
          title: "Task 1",
          status: "integrated",
          ownedPaths: ["src/base.ts"],
          dependsOn: [],
          attempts: [{ outcome: "integrated", summary: "ok" }],
        },
      ],
      blackboard: [],
      events: [
        {
          type: "verify_command_finished",
          phase: "per_merge",
          command: "npm test",
          exitCode: 0,
          durationMs: 40_000,
        },
      ],
    });
    const demoted = resolveAutoVerifyCommandsForRepo(testOnlyRepo);
    assert.deepEqual(demoted.perMerge, []);
    assert.deepEqual(demoted.final, ["npm test"]);

    const demotedFooter = buildTroopRepoContextFooter(testOnlyRepo, effective);
    assert.match(
      demotedFooter,
      /Verify commands: perMerge=\(none detected\) \| final=npm test \(auto-detected\)/,
    );

    // 3. Repo with typecheck keeps perMerge as typecheck only (does not promote npm test)
    const typedRepo = makeTempDir("pi-troop-verify-typed-");
    initGitRepo(typedRepo);
    fs.writeFileSync(
      path.join(typedRepo, "package.json"),
      JSON.stringify({
        name: "typed-repo",
        scripts: { typecheck: "tsc --noEmit", test: "node --test" },
      }),
      "utf8",
    );
    const typed = resolveAutoVerifyCommandsForRepo(typedRepo);
    assert.deepEqual(typed.perMerge, ["npm run typecheck"]);
    assert.deepEqual(typed.final, ["npm run typecheck", "npm test"]);

    const typedFooter = buildTroopRepoContextFooter(typedRepo, effective);
    assert.match(
      typedFooter,
      /Verify commands: perMerge=npm run typecheck \(auto-detected\) \| final=npm run typecheck ; npm test \(auto-detected\)/,
    );
  });

  it("instructs autonomous triage wakeups to keep remediation tasks minimal and strictly scoped to cited blockers", () => {
    const pausedRun: SwarmRun = {
      schemaVersion: 1,
      id: "run-triage-scope",
      goal: "Fix verify blocker",
      baseCommit: "11111111",
      integrationBranch: "troop/run-triage-scope/integration",
      expectedIntegrationSha: "11111111",
      contractVersion: 1,
      contractSha256: "abc",
      status: "paused",
      pauseReason: "final_verify_failed",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      config: resolveRunConfig(),
      budget: { spawnsUsed: 2, inputTokens: 0, outputTokens: 0, estimatedCostUsd: 0.1 },
    };
    const snap: TroopStatusSnapshot = {
      run: pausedRun,
      tasks: [],
      blackboardCount: 0,
      contractsMarkdown: "# C",
      activeWorkers: 0,
      mergeQueueDepth: 0,
      triageContext: {
        pauseReason: "final_verify_failed",
        remediationsUsed: 1,
        remediationsRemaining: 2,
        maxAutoRemediations: 3,
        amendmentsUsed: 1,
        amendmentsRemaining: 1,
        maxAutoAmendments: 2,
        stagnated: false,
        humanDecisionRequired: false,
        failedTasks: [],
        pendingContractBlockers: [],
      },
    };
    const wakeup = buildWakeupContent(snap, {
      runId: pausedRun.id,
      goal: pausedRun.goal,
      status: "paused",
      pauseReason: "final_verify_failed",
    });
    assert.match(wakeup, /AUTONOMOUS TRIAGE/);
    assert.match(
      wakeup,
      /minimal and strictly scoped to the cited concrete blockers/i,
    );
  });
});
