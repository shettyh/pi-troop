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
import { buildWakeupContent } from "../src/extension/completion.ts";
import {
  TROOP_MILESTONE_ENTRY_TYPE,
  type TroopMilestoneData,
} from "../src/extension/scrollback.ts";
import {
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
import {
  saveGlobalConfig,
  saveProjectConfig,
  trustProjectCommands,
  computeProjectCommandsFingerprint,
} from "../src/user-config.ts";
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
      { profile: "thorough", maxConcurrency: 2, maxBudgetUsd: 12 },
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
    assert.ok(peakConcurrency <= 2, `peak concurrency ${peakConcurrency} exceeded 2`);
    assert.ok(updates.length > 0);
    assert.equal(res.usageDelta.spawnsUsed, 6);
    assert.equal(res.usageDelta.inputTokens, 1100);
    assert.equal(res.usageDelta.outputTokens, 270);
    assert.ok(Math.abs(res.usageDelta.estimatedCostUsd - 0.11) < 1e-6);

    for (const req of spawnedReqs) {
      assert.equal(req.agent, "troop-scout");
      assert.equal(req.outputSchema, undefined);
      assert.equal(req.toolBudget, undefined);
      assert.equal(req.workerExecutionMode, undefined);
    }

    // Verify [TROOP REPO CONTEXT] footer
    assert.match(res.text, /\[TROOP REPO CONTEXT\]/);
    assert.match(res.text, /Profile: thorough \(planBeforeDispatch: true\)/);
    assert.match(res.text, /maxConcurrency=2 \| maxBudgetUsd=\$12\.00/);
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
          getLastDiagnostic: () => undefined,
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
          title: "Task",
          description: "Do work",
          ownedPaths: ["src/a.ts"],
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
      { maxBudgetUsd: 5 },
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
          getLastDiagnostic: () => undefined,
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

    // 2. Rejects raising an already-configured maxBudgetUsd (5 -> 10)
    await assert.rejects(
      () => fakePi.callTool("troop_dispatch", { ...basePlan, maxBudgetUsd: 10 }, ctx),
      /Cannot raise configured maxBudgetUsd/,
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
    assert.equal(drDetails.taskCount, 1);
    const written = JSON.parse(fs.readFileSync(drDetails.planPath, "utf8"));
    assert.equal(written.goal, "Security test");
    assert.equal(written.contractsMarkdown, "# Contract v1");
    assert.equal(written.swarmRecommendation.recommended, true);
    assert.equal(git(repoRoot, ["branch", "--list", "troop/*"]), "");

    // 4. Normal dispatch with tightened maxBudgetUsd (3 <= 5) + auto-detected finalVerifyCommands
    await fakePi.callTool("troop_dispatch", { ...basePlan, maxBudgetUsd: 3 }, ctx);
    assert.equal(capturedConfig?.maxBudgetUsd, 3);
    assert.deepEqual(capturedConfig?.finalVerifyCommands, ["npm test"]);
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
        getLastDiagnostic: () => undefined,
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
            title: "Long",
            description: "Long work",
            ownedPaths: ["src/a.ts"],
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
            title: "Initial task",
            phase: "Phase 1",
            description: "Write src/a.ts",
            ownedPaths: ["src/a.ts"],
            acceptanceCriteria: ["a.ts exists"],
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

  it("reloads newly configured trusted worktreeSetupCommand on troop_control(action: 'resume') after setup_required", async () => {
    const repoRoot = makeTempDir("pi-troop-setup-recover-");
    initGitRepo(repoRoot);
    const globalCfgPath = process.env.PI_TROOP_GLOBAL_CONFIG!;
    const userConfigOpts = { env: { PI_TROOP_GLOBAL_CONFIG: globalCfgPath } };

    // Configure and trust project worktreeSetupCommand
    const projectCfg = { worktreeSetupCommand: "npm ci --offline" };
    saveProjectConfig(repoRoot, projectCfg);
    const fp = computeProjectCommandsFingerprint(projectCfg)!;
    trustProjectCommands(repoRoot, fp, userConfigOpts);

    let capturedResumeOpts: Record<string, unknown> | undefined;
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
        resume: async (opts) => {
          capturedResumeOpts = opts as Record<string, unknown>;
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
        getLastDiagnostic: () => undefined,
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
    assert.equal(capturedResumeOpts?.worktreeSetupCommand, "npm ci --offline");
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
    assert.match(autoTriageWakeup, /brief 1–2 line chat note/);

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
});
