import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { createPiTroopExtension } from "../extensions/index.ts";
import { getRunBridge } from "../src/bridge.ts";
import { TroopController } from "../src/controller.ts";
import {
  evaluateStuckTaskAdvisorEligibility,
  modelSpecsEqual,
} from "../src/controller/worker-lifecycle.ts";
import {
  TroopLifecycleCoordinator,
  buildWakeupContent,
} from "../src/extension/completion.ts";
import { isPromptRelatedToRecentWave } from "../src/extension/orchestrator-tools.ts";
import {
  TROOP_MILESTONE_ENTRY_TYPE,
  TROOP_WAKEUP_MESSAGE_TYPE,
  type TroopMilestoneData,
} from "../src/extension/scrollback.ts";
import { buildCleanGitEnv } from "../src/io.ts";
import { FakeRunnerAdapter, type FakeRunHandle } from "../src/runner/fake.ts";
import { TroopStore } from "../src/store.ts";
import type {
  AdvisorAdvice,
  AgentTelemetryEvent,
  SpawnRequest,
  SwarmRun,
  TaskNode,
  TroopEvent,
  VerifierVerdict,
} from "../src/types.ts";
import { saveGlobalConfig } from "../src/user-config.ts";
import { WorktreeManager } from "../src/worktree.ts";

const tempDirs: string[] = [];
const controllersToClose: TroopController[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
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

function initTempGitRepo(): {
  repoRoot: string;
  cacheRoot: string;
  baseCommit: string;
} {
  const repoRoot = makeTempDir("pi-troop-adv-repo-");
  const cacheRoot = makeTempDir("pi-troop-adv-cache-");
  git(repoRoot, ["init", "-b", "main"]);
  mkdirSync(path.join(repoRoot, "src"), { recursive: true });
  writeFileSync(path.join(repoRoot, "README.md"), "# Advisor Test Repo\n", "utf8");
  writeFileSync(
    path.join(repoRoot, "src", "base.ts"),
    "export const base = 1;\n",
    "utf8",
  );
  git(repoRoot, ["add", "."]);
  git(repoRoot, ["commit", "-m", "initial"]);
  const baseCommit = git(repoRoot, ["rev-parse", "HEAD"]);
  return { repoRoot, cacheRoot, baseCommit };
}

function writeRelFile(root: string, relPath: string, content: string): void {
  const full = path.join(root, relPath);
  mkdirSync(path.dirname(full), { recursive: true });
  writeFileSync(full, content, "utf8");
}

function passVerdict(note = "Looks good"): VerifierVerdict {
  return {
    pass: true,
    blockers: [],
    nonBlockingNotes: [note],
  };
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
    eventHandlers,
    appendedEntries,
    sentMessages,
    async emitEvent(name: string, ev: unknown, ctx: ExtensionContext) {
      const results: unknown[] = [];
      for (const h of eventHandlers.get(name) ?? []) {
        results.push(await h(ev, ctx));
      }
      return results;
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
  model?: { provider: string; id: string };
  thinkingLevel?: string;
}) {
  const notifications: Array<{ message: string; type?: string }> = [];
  const widgetCalls: Array<{ key: string; mounted: boolean }> = [];
  const ctx = {
    cwd: opts.cwd,
    hasUI: opts.hasUI ?? true,
    ...(opts.model ? { model: opts.model } : {}),
    ...(opts.thinkingLevel ? { thinkingLevel: opts.thinkingLevel } : {}),
    sessionManager: {
      getBranch: () => [],
    },
    ui: {
      notify(message: string, type?: string) {
        notifications.push({ message, type });
      },
      setWidget(key: string, value: unknown) {
        widgetCalls.push({ key, mounted: value !== undefined });
      },
      setStatus() {},
      confirm: async () => true,
      select: async () => undefined,
    },
  } as unknown as ExtensionContext;
  return { ctx, notifications, widgetCalls };
}

afterEach(async () => {
  while (controllersToClose.length > 0) {
    const ctrl = controllersToClose.pop()!;
    await ctrl.shutdown();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("PR 2 Wave 2B-Engine: Optional Stronger-Model Advisor", () => {
  it("troop_advise returns clean non-error disabled guidance with 0 spawns when models.advisor is off (even if models.default is set)", async () => {
    const { repoRoot } = initTempGitRepo();
    const homeDir = makeTempDir("pi-troop-adv-home-");
    saveGlobalConfig(
      { models: { default: "openai/gpt-5.2:high" } },
      { homeDir, env: {} },
    );

    const spawns: SpawnRequest[] = [];
    const runner = new FakeRunnerAdapter({
      onSpawn(req) {
        spawns.push(req);
      },
    });

    const fakePi = makeFakePi();
    const ext = createPiTroopExtension({
      resolveRepoRoot: () => repoRoot,
      registerRoles: () => ({ ok: true, dispose() {} }),
      createRunner: () => Object.assign(runner, { dispose() {} }),
      userConfigOpts: { homeDir, env: {} },
    });
    ext(fakePi.pi);

    assert.ok(fakePi.tools.has("troop_advise"));

    const { ctx } = makeFakeCtx({
      cwd: repoRoot,
      model: { provider: "openai", id: "gpt-5.2" },
    });

    const res = await fakePi.callTool(
      "troop_advise",
      {
        mode: "plan_critique",
        goal: "Build billing ledger",
        contractsMd: "# Contracts\nexport interface Ledger {}\n",
      },
      ctx,
    );

    const details = res.details as {
      ok?: boolean;
      disabled?: boolean;
      reason?: string;
      mode?: string;
    };
    assert.equal(details.ok, true);
    assert.equal(details.disabled, true);
    assert.equal(details.reason, "advisor_off");
    assert.equal(details.mode, "plan_critique");
    assert.match(res.text, /models\.advisor.*off/i);
    assert.match(res.text, /\/troop models/);
    assert.equal(spawns.length, 0);
  });

  it("troop_advise runs pre-dispatch plan_critique with live telemetry, milestones, budget accumulation, and maxBudgetUsd guard", async () => {
    const { repoRoot, cacheRoot } = initTempGitRepo();
    const homeDir = makeTempDir("pi-troop-adv-home-");
    saveGlobalConfig(
      {
        models: {
          default: "openai/gpt-5-mini",
          advisor: "anthropic/claude-opus-4-6:high",
        },
      },
      { homeDir, env: {} },
    );

    const spawned: SpawnRequest[] = [];
    const runner = new FakeRunnerAdapter({
      onSpawn(req, handle) {
        spawned.push(req);
        if (req.agent === "troop-advisor") {
          handle.emitProgress({
            currentAction: "Inspecting contracts and task DAG",
            toolName: "read",
          });
          const advice: AdvisorAdvice = {
            mode: "plan_critique",
            summary: "Task auth-api is missing barrel export ownership.",
            recommendations: [
              "Add src/index.ts to a downstream wiring task",
              "Specify error code union in contracts.md",
            ],
            contractGaps: ["Error code enum omitted from AuthError contract"],
            riskFlags: ["Parallel tasks both import src/types.ts"],
            confidence: "high",
          };
          handle.complete({
            structuredOutput: advice,
            usage: {
              inputTokens: 1200,
              outputTokens: 350,
              cacheReadTokens: 400,
              costUsd: 0.08,
              turns: 2,
            },
          });
        }
      },
    });

    let capturedInitialBudget: Partial<SwarmRun["budget"]> | undefined;
    const wm = await WorktreeManager.create(repoRoot, { cacheRoot });
    const fakePi = makeFakePi();
    const ext = createPiTroopExtension({
      resolveRepoRoot: () => repoRoot,
      registerRoles: () => ({ ok: true, dispose() {} }),
      createRunner: () => Object.assign(runner, { dispose() {} }),
      createFromPlan: async (plan, opts) => {
        capturedInitialBudget = opts.initialBudget;
        const ctrl = await TroopController.createFromPlan(plan, {
          ...opts,
          worktreeManager: wm,
        });
        controllersToClose.push(ctrl);
        return ctrl as never;
      },
      userConfigOpts: { homeDir, env: {} },
    });
    ext(fakePi.pi);

    const { ctx } = makeFakeCtx({ cwd: repoRoot, hasUI: true });

    const res = await fakePi.callTool(
      "troop_advise",
      {
        mode: "plan_critique",
        goal: "Add auth module",
        contractsMd: "# Contracts\nexport interface AuthToken { id: string }\n",
        tasks: [
          {
            id: "auth-types",
            title: "Auth types",
            description: "Define AuthToken",
            ownedPaths: ["src/auth/types.ts"],
            acceptanceCriteria: ["Exports AuthToken"],
          },
          {
            id: "auth-api",
            title: "Auth API",
            description: "Implement auth API",
            dependsOn: ["auth-types"],
            ownedPaths: ["src/auth/api.ts"],
            acceptanceCriteria: ["Exports authenticate"],
          },
        ],
      },
      ctx,
    );

    const details = res.details as {
      ok?: boolean;
      mode?: string;
      model?: string;
      thinking?: string;
      advice?: AdvisorAdvice;
      usageDelta?: SwarmRun["budget"];
      events?: TroopEvent[];
    };
    assert.equal(details.ok, true);
    assert.equal(details.mode, "plan_critique");
    assert.equal(details.model, "anthropic/claude-opus-4-6");
    assert.equal(details.thinking, "high");
    assert.equal(
      details.advice?.summary,
      "Task auth-api is missing barrel export ownership.",
    );
    assert.equal(details.usageDelta?.spawnsUsed, 1);
    assert.equal(details.usageDelta?.inputTokens, 1200);
    assert.equal(details.usageDelta?.outputTokens, 350);
    assert.equal(details.usageDelta?.cacheReadTokens, 400);
    assert.equal(details.usageDelta?.estimatedCostUsd, 0.08);
    assert.match(res.text, /Troop Advisor \(plan_critique/);
    assert.match(res.text, /Add src\/index\.ts to a downstream wiring task/);

    // Verify read-only troop-advisor role and explicit model/thinking forwarded
    assert.equal(spawned.length, 1);
    assert.equal(spawned[0]!.agent, "troop-advisor");
    assert.equal(spawned[0]!.model, "anthropic/claude-opus-4-6");
    assert.equal(spawned[0]!.thinking, "high");
    assert.ok(spawned[0]!.outputSchema);

    // Verify TroopEvents + scrollback milestones emitted
    assert.deepEqual(
      details.events?.map((e) => e.type),
      ["advisor_started", "advisor_completed"],
    );
    const advisorMilestones = fakePi.appendedEntries.filter(
      (e) =>
        e.customType === TROOP_MILESTONE_ENTRY_TYPE &&
        String((e.data as { kind?: string }).kind).startsWith("advisor_"),
    );
    assert.deepEqual(
      advisorMilestones.map((m) => (m.data as { kind: string }).kind),
      ["advisor_started", "advisor_completed"],
    );

    // Dispatch a wave and verify pre-dispatch advisor budget was seeded into initialBudget
    const dispatchRunnerSpawns = spawned.length;
    await fakePi.callTool(
      "troop_dispatch",
      {
        goal: "Parallel auth modules",
        contracts: "# Contracts\nexport const a = 1;\n",
        maxBudgetUsd: 0.05, // Already exhausted by the $0.08 pre-dispatch advisor spend!
        wait: false,
        tasks: [
          {
            id: "mod-a",
            title: "Module A",
            description: "Write src/a.ts",
            ownedPaths: ["src/a.ts"],
            acceptanceCriteria: ["src/a.ts exists"],
          },
          {
            id: "mod-b",
            title: "Module B",
            description: "Write src/b.ts",
            ownedPaths: ["src/b.ts"],
            acceptanceCriteria: ["src/b.ts exists"],
          },
        ],
      },
      ctx,
    );
    assert.equal(capturedInitialBudget?.spawnsUsed, 1);
    assert.equal(capturedInitialBudget?.estimatedCostUsd, 0.08);

    // Now calling troop_advise during the active wave with exhausted maxBudgetUsd MUST refuse cleanly (0 new spawns)
    const beforeBudgetGuardSpawns = spawned.length;
    assert.equal(beforeBudgetGuardSpawns, dispatchRunnerSpawns);
    const blockedRes = await fakePi.callTool(
      "troop_advise",
      {
        mode: "triage_counsel",
        question: "Why did the wave pause?",
      },
      ctx,
    );
    const blockedDetails = blockedRes.details as {
      ok?: boolean;
      skippedReason?: string;
    };
    assert.equal(blockedDetails.ok, false);
    assert.equal(blockedDetails.skippedReason, "maxBudgetUsd");
    assert.equal(spawned.length, beforeBudgetGuardSpawns);
  });

  it("troop_advise active-wave triage_counsel routes via controller, emits live telemetry + audit events, and updates budget & snapshot", async () => {
    const { repoRoot, cacheRoot } = initTempGitRepo();
    const homeDir = makeTempDir("pi-troop-adv-home-");
    saveGlobalConfig(
      {
        models: {
          default: "openai/gpt-5-mini",
          advisor: "anthropic/claude-opus-4-6:high",
        },
      },
      { homeDir, env: {} },
    );

    const wm = await WorktreeManager.create(repoRoot, { cacheRoot });
    const telemetry: AgentTelemetryEvent[] = [];
    let workerHandle: FakeRunHandle | undefined;
    let workerCwd = "";
    let activeAdvisorSeenInSnapshot = false;

    const runner = new FakeRunnerAdapter({
      onSpawn(req, handle) {
        if (req.agent === "troop-worker") {
          workerHandle = handle;
          workerCwd = req.cwd;
          return;
        }
        if (req.agent === "troop-advisor") {
          handle.emitProgress({
            currentAction: "Reviewing paused wave diagnostics",
            toolName: "grep",
          });
          setTimeout(() => {
            const snap = ctrl.getSnapshot();
            if (
              snap.activeAdvisorActivities &&
              Object.keys(snap.activeAdvisorActivities).length > 0
            ) {
              activeAdvisorSeenInSnapshot = true;
            }
            handle.complete({
              structuredOutput: {
                mode: "triage_counsel",
                summary: "Add missing export in contracts.md and retry mod-a.",
                rootCause: "Shared type mismatch between mod-a and mod-b.",
                recommendations: ["Amend contracts.md with FooResult"],
                contractGaps: ["FooResult missing from contracts.md"],
                confidence: "high",
              },
              usage: {
                inputTokens: 900,
                outputTokens: 200,
                costUsd: 0.05,
                turns: 1,
              },
            });
          }, 15);
        }
      },
    });

    const ctrl = await TroopController.createFromPlan(
      {
        goal: "Test active-wave troop_advise",
        contractsMarkdown: "# Contracts\nexport const v = 1;\n",
        tasks: [
          {
            id: "mod-a",
            title: "Module A",
            description: "Write src/a.ts",
            ownedPaths: ["src/a.ts"],
            acceptanceCriteria: ["src/a.ts exists"],
          },
        ],
      },
      {
        repoRoot,
        worktreeManager: wm,
        runner,
        config: {
          advisorModel: { model: "anthropic/claude-opus-4-6", thinking: "high" },
          maxBudgetUsd: 2.0,
          verifierPolicy: "off",
          finalAdversarialReview: false,
        },
        onAgentTelemetry: (ev) => telemetry.push(ev),
      },
    );
    controllersToClose.push(ctrl);

    const consultRes = await ctrl.consultAdvisor({
      mode: "triage_counsel",
      question: "How should we resolve this contract mismatch?",
    });

    assert.equal(consultRes.ok, true);
    assert.equal(consultRes.mode, "triage_counsel");
    assert.equal(consultRes.model, "anthropic/claude-opus-4-6");
    assert.equal(consultRes.thinking, "high");
    assert.equal(activeAdvisorSeenInSnapshot, true);
    assert.equal(
      consultRes.advice?.summary,
      "Add missing export in contracts.md and retry mod-a.",
    );

    const snap = ctrl.getSnapshot();
    assert.equal(snap.advisorCalls, 1);
    assert.equal(snap.run.advisorCallsUsed, 1);
    assert.equal(snap.recentAdvisorRecords?.length, 1);
    assert.equal(snap.recentAdvisorRecords?.[0]?.status, "completed");
    assert.equal(snap.recentAdvisorRecords?.[0]?.mode, "triage_counsel");
    assert.equal(snap.activeAdvisorActivities, undefined);
    assert.equal(snap.run.budget.inputTokens, 900);
    assert.equal(snap.run.budget.outputTokens, 200);
    assert.equal(snap.run.budget.estimatedCostUsd, 0.05);

    const advisorTelemetry = telemetry.filter(
      (ev) => ev.kind === "runner_event" && ev.role === "advisor",
    );
    assert.ok(advisorTelemetry.length >= 3); // started, progress, completed
    for (const ev of advisorTelemetry) {
      if (ev.kind === "runner_event") {
        assert.ok(ev.agentNodeId.startsWith("advisor:"));
        assert.equal(ev.advisorMode, "triage_counsel");
        assert.equal(ev.model, "anthropic/claude-opus-4-6");
        assert.equal(ev.thinking, "high");
      }
    }

    const events = ctrl.getRecentAuditEvents(50);
    assert.ok(events.some((e) => e.type === "advisor_started"));
    assert.ok(events.some((e) => e.type === "advisor_completed"));
    assert.ok(
      events.some(
        (e) => e.type === "budget_updated" && e.role === "troop-advisor",
      ),
    );

    assert.ok(workerHandle && workerCwd);
    writeRelFile(workerCwd, "src/a.ts", "export const a = 1;\n");
    workerHandle.complete();
    await ctrl.waitUntilSettled();
  });

  it("automatic stuck_diagnosis skips clean passing tasks (0 calls) and injects ## Advisor Guidance on attempt >= 2 retry", async () => {
    const { repoRoot, cacheRoot } = initTempGitRepo();
    const wm = await WorktreeManager.create(repoRoot, { cacheRoot });

    const advisorSpawns: SpawnRequest[] = [];
    const workerPromptsByTaskAndAttempt = new Map<string, string>();
    const workerCounts = new Map<string, number>();

    const runner = new FakeRunnerAdapter({
      onSpawn(req, handle) {
        if (req.agent === "troop-advisor") {
          advisorSpawns.push(req);
          handle.complete({
            structuredOutput: {
              mode: "stuck_diagnosis",
              summary: "Export computeTotal with numeric return type in src/b.ts.",
              rootCause: "src/b.ts threw syntax/assertion error in verify command.",
              recommendations: [
                "Return exact sum 42 from computeTotal in src/b.ts",
                "Remove debug throw statement",
              ],
              confidence: "high",
            },
            usage: { inputTokens: 600, outputTokens: 150, costUsd: 0.04 },
          });
          return;
        }
        if (req.agent === "troop-worker") {
          const taskId = req.nodeId.split(":")[0]!;
          const attempt = (workerCounts.get(taskId) ?? 0) + 1;
          workerCounts.set(taskId, attempt);
          workerPromptsByTaskAndAttempt.set(`${taskId}:${attempt}`, req.task);

          if (taskId === "clean-task") {
            writeRelFile(req.cwd, "src/a.ts", "export const a = 42;\n");
            handle.complete({
              usage: { inputTokens: 100, outputTokens: 50, costUsd: 0.01 },
            });
            return;
          }
          if (taskId === "flaky-task") {
            if (attempt === 1) {
              // Produce a file that fails perMergeVerifyCommands
              writeRelFile(
                req.cwd,
                "src/b.ts",
                "export const computeTotal = () => 0; // FAIL_MARKER\n",
              );
              handle.complete({
                usage: { inputTokens: 120, outputTokens: 60, costUsd: 0.01 },
              });
            } else {
              // Attempt 2 fixes the bug
              writeRelFile(
                req.cwd,
                "src/b.ts",
                "export const computeTotal = () => 42;\n",
              );
              handle.complete({
                usage: { inputTokens: 140, outputTokens: 70, costUsd: 0.01 },
              });
            }
          }
        }
      },
    });

    const ctrl = await TroopController.createFromPlan(
      {
        goal: "Test clean vs stuck retry advisor",
        contractsMarkdown: "# Contracts\nexport const computeTotal: () => number;\n",
        tasks: [
          {
            id: "clean-task",
            title: "Clean Task",
            description: "Write src/a.ts",
            ownedPaths: ["src/a.ts"],
            acceptanceCriteria: ["Exports a = 42"],
          },
          {
            id: "flaky-task",
            title: "Flaky Task",
            description: "Write src/b.ts",
            ownedPaths: ["src/b.ts"],
            acceptanceCriteria: ["computeTotal returns 42"],
          },
        ],
      },
      {
        repoRoot,
        worktreeManager: wm,
        runner,
        config: {
          roleModels: {
            "troop-worker": { model: "openai/gpt-5-mini" },
          },
          advisorModel: { model: "anthropic/claude-opus-4-6", thinking: "high" },
          maxRetriesPerTask: 2,
          maxAdvisorCallsPerRun: 3,
          perMergeVerifyCommands: [
            "node -e \"const fs=require('fs'); if(fs.existsSync('src/b.ts') && fs.readFileSync('src/b.ts','utf8').includes('FAIL_MARKER')) process.exit(1);\"",
          ],
          verifierPolicy: "off",
          finalAdversarialReview: false,
        },
      },
    );
    controllersToClose.push(ctrl);

    const finalRun = await ctrl.waitUntilSettled();
    assert.equal(finalRun.status, "completed");

    // Clean task ran once with ZERO advisor guidance or calls
    assert.equal(workerCounts.get("clean-task"), 1);
    assert.doesNotMatch(
      workerPromptsByTaskAndAttempt.get("clean-task:1") ?? "",
      /## Advisor Guidance/,
    );

    // Flaky task failed attempt 1, triggered stuck_diagnosis ONCE before attempt 2,
    // and received ## Advisor Guidance in attempt 2's prompt!
    assert.equal(workerCounts.get("flaky-task"), 2);
    assert.equal(advisorSpawns.length, 1);
    assert.equal(advisorSpawns[0]!.model, "anthropic/claude-opus-4-6");
    assert.equal(advisorSpawns[0]!.thinking, "high");
    assert.match(advisorSpawns[0]!.task, /Stuck Task: flaky-task/);

    const attempt1Prompt = workerPromptsByTaskAndAttempt.get("flaky-task:1") ?? "";
    const attempt2Prompt = workerPromptsByTaskAndAttempt.get("flaky-task:2") ?? "";
    assert.doesNotMatch(attempt1Prompt, /## Advisor Guidance/);
    assert.match(attempt2Prompt, /## Advisor Guidance/);
    assert.match(
      attempt2Prompt,
      /Return exact sum 42 from computeTotal in src\/b\.ts/,
    );

    const snap = ctrl.getSnapshot();
    assert.equal(snap.advisorCalls, 1);
    assert.equal(snap.recentAdvisorRecords?.length, 1);
    assert.equal(snap.recentAdvisorRecords?.[0]?.taskId, "flaky-task");
    assert.equal(snap.recentAdvisorRecords?.[0]?.attempt, 2);
    assert.equal(snap.recentAdvisorRecords?.[0]?.mode, "stuck_diagnosis");
    assert.equal(snap.recentAdvisorRecords?.[0]?.status, "completed");
  });

  it("strictly deduplicates advisor calls via modelSpecsEqual when advisor matches worker.hard promotion OR lastAttempt", async () => {
    // 1. Unit assertions on modelSpecsEqual & evaluateStuckTaskAdvisorEligibility
    assert.equal(
      modelSpecsEqual(
        { model: "anthropic/claude-opus-4-6", thinking: "high" },
        { model: "anthropic/claude-opus-4-6", thinking: "HIGH" },
      ),
      true,
    );
    assert.equal(
      modelSpecsEqual(
        { model: "anthropic/claude-opus-4-6", thinking: "high" },
        { model: "anthropic/claude-opus-4-6", thinking: "medium" },
      ),
      false,
    );

    const baseRun: SwarmRun = {
      schemaVersion: 1,
      id: "20261225-000000-dedup1",
      goal: "Dedup test",
      baseCommit: "aaaa",
      integrationBranch: "troop/integration/20261225-000000-dedup1",
      expectedIntegrationSha: "aaaa",
      contractVersion: 1,
      contractSha256: "hash",
      status: "running",
      advisorCallsUsed: 0,
      createdAt: "2026-12-25T00:00:00.000Z",
      updatedAt: "2026-12-25T00:00:00.000Z",
      config: {
        maxConcurrency: 2,
        maxRetriesPerTask: 2,
        maxInterruptionsPerTask: 3,
        maxVerifierRetries: 1,
        maxAdvisorCallsPerRun: 3,
        stallTimeoutMs: 60_000,
        perMergeVerifyCommands: [],
        finalVerifyCommands: [],
        worktreeNodeModulesMode: "auto",
        requireFreshVerifier: false,
        verifierPolicy: "off",
        finalAdversarialReview: false,
        autoApply: false,
        scopePolicy: "strict",
        protectedPaths: [],
        proposalPolicy: "auto_admit",
        maxProposedTasksPerRun: 4,
        maxProposalDepth: 2,
        onTaskFailure: "continue_independent",
        workerExecutionMode: "delegation",
        advisorModel: { model: "anthropic/claude-opus-4-6", thinking: "high" },
        workerTierModels: {
          easy: { model: "openai/gpt-5-mini" },
          hard: { model: "anthropic/claude-opus-4-6", thinking: "high" },
        },
      },
      budget: {
        spawnsUsed: 1,
        inputTokens: 0,
        outputTokens: 0,
        estimatedCostUsd: 0,
      },
    };
    const sampleTask: TaskNode = {
      id: "t1",
      title: "T1",
      description: "Desc",
      dependsOn: [],
      ownedPaths: ["src/a.ts"],
      acceptanceCriteria: ["ok"],
      leaseHeld: true,
      status: "ready",
      attempts: [
        {
          attempt: 1,
          contractVersion: 1,
          baseIntegrationSha: "aaaa",
          attemptBaseSha: "aaaa",
          outcome: "verifier_rejected",
          summary: "Bug found",
          difficulty: "easy",
          modelUsed: "openai/gpt-5-mini",
          startedAt: "2026-12-25T00:00:00.000Z",
          endedAt: "2026-12-25T00:00:01.000Z",
        },
      ],
    };

    // Case A: Next attempt promotes to worker.hard === advisorSpec -> MUST SKIP
    const dedupNext = evaluateStuckTaskAdvisorEligibility({
      run: baseRun,
      task: sampleTask,
      attemptNum: 2,
      retryState: {
        kind: "failed_attempt",
        attempt: sampleTask.attempts[0]!,
        interruptedCount: 0,
      },
      routing: {
        difficulty: "hard",
        escalatedFrom: "easy",
        model: "anthropic/claude-opus-4-6",
        thinking: "high",
      },
    });
    assert.equal(dedupNext.shouldConsult, false);
    assert.equal(dedupNext.reason, "dedup_matches_next_attempt");

    // Case B: Last attempt already ran on advisorSpec -> MUST SKIP
    const lastAttemptSameTask: TaskNode = {
      ...sampleTask,
      attempts: [
        {
          ...sampleTask.attempts[0]!,
          difficulty: "hard",
          modelUsed: "anthropic/claude-opus-4-6",
          thinkingUsed: "high",
        },
      ],
    };
    const dedupLast = evaluateStuckTaskAdvisorEligibility({
      run: baseRun,
      task: lastAttemptSameTask,
      attemptNum: 2,
      retryState: {
        kind: "failed_attempt",
        attempt: lastAttemptSameTask.attempts[0]!,
        interruptedCount: 0,
      },
      routing: {
        difficulty: "medium",
        model: "openai/gpt-5-mini",
      },
    });
    assert.equal(dedupLast.shouldConsult, false);
    assert.equal(dedupLast.reason, "dedup_matches_last_attempt");

    // Case C: Same model but distinct thinking level (medium vs high) -> ELIGIBLE
    const distinctThinking = evaluateStuckTaskAdvisorEligibility({
      run: baseRun,
      task: sampleTask,
      attemptNum: 2,
      retryState: {
        kind: "failed_attempt",
        attempt: sampleTask.attempts[0]!,
        interruptedCount: 0,
      },
      routing: {
        difficulty: "hard",
        escalatedFrom: "easy",
        model: "anthropic/claude-opus-4-6",
        thinking: "medium",
      },
    });
    assert.equal(distinctThinking.shouldConsult, true);

    // 2. End-to-end controller verification: worker.hard === advisorSpec produces 0 advisor spawns!
    const { repoRoot, cacheRoot } = initTempGitRepo();
    const wm = await WorktreeManager.create(repoRoot, { cacheRoot });
    const advisorSpawns: SpawnRequest[] = [];
    let workerAttempts = 0;

    const runner = new FakeRunnerAdapter({
      onSpawn(req, handle) {
        if (req.agent === "troop-advisor") {
          advisorSpawns.push(req);
          handle.complete({
            structuredOutput: {
              mode: "stuck_diagnosis",
              summary: "Should not run",
              recommendations: [],
              confidence: "low",
            },
          });
          return;
        }
        if (req.agent === "troop-worker") {
          workerAttempts++;
          if (workerAttempts === 1) {
            writeRelFile(req.cwd, "src/a.ts", "export const v = 'FAIL';\n");
            handle.complete();
          } else {
            // Confirm attempt 2 was promoted directly to worker.hard
            assert.equal(req.model, "anthropic/claude-opus-4-6");
            assert.equal(req.thinking, "high");
            assert.doesNotMatch(req.task, /## Advisor Guidance/);
            writeRelFile(req.cwd, "src/a.ts", "export const v = 'OK';\n");
            handle.complete();
          }
          return;
        }
        if (req.agent === "troop-verifier") {
          if (workerAttempts === 1) {
            handle.complete({
              structuredOutput: {
                pass: false,
                blockers: [
                  {
                    category: "correctness_bug",
                    path: "src/a.ts",
                    description: "Value is FAIL instead of OK",
                    requiredFix: "Return OK",
                  },
                ],
                nonBlockingNotes: [],
              } satisfies VerifierVerdict,
            });
          } else {
            handle.complete({ structuredOutput: passVerdict() });
          }
        }
      },
    });

    const ctrl = await TroopController.createFromPlan(
      {
        goal: "Dedup worker.hard end-to-end",
        contractsMarkdown: "# Contracts\nexport const v: 'OK';\n",
        tasks: [
          {
            id: "dedup-task",
            title: "Dedup Task",
            description: "Write src/a.ts",
            ownedPaths: ["src/a.ts"],
            acceptanceCriteria: ["v === 'OK'"],
            difficulty: "medium",
          },
        ],
      },
      {
        repoRoot,
        worktreeManager: wm,
        runner,
        config: {
          workerTierModels: {
            medium: { model: "openai/gpt-5-mini" },
            hard: { model: "anthropic/claude-opus-4-6", thinking: "high" },
          },
          advisorModel: { model: "anthropic/claude-opus-4-6", thinking: "high" },
          verifierPolicy: "always",
          finalAdversarialReview: false,
        },
      },
    );
    controllersToClose.push(ctrl);

    const settled = await ctrl.waitUntilSettled();
    assert.equal(settled.status, "completed");
    assert.equal(workerAttempts, 2);
    assert.equal(advisorSpawns.length, 0);
    assert.equal(ctrl.getSnapshot().advisorCalls, undefined);
  });

  it("enforces maxAdvisorCallsPerRun cap and falls back gracefully when advisor fails without blocking retry", async () => {
    const { repoRoot, cacheRoot } = initTempGitRepo();
    const wm = await WorktreeManager.create(repoRoot, { cacheRoot });

    let advisorAttempts = 0;
    const workerAttempts = new Map<string, number>();

    const runner = new FakeRunnerAdapter({
      onSpawn(req, handle) {
        if (req.agent === "troop-advisor") {
          advisorAttempts++;
          // Simulate advisor failure! Must NOT block the retry worker!
          handle.fail("Advisor upstream timeout (simulated)");
          return;
        }
        if (req.agent === "troop-worker") {
          const taskId = req.nodeId.split(":")[0]!;
          const attempt = (workerAttempts.get(taskId) ?? 0) + 1;
          workerAttempts.set(taskId, attempt);
          const rel = taskId === "t1" ? "src/a.ts" : "src/b.ts";
          if (attempt === 1) {
            writeRelFile(req.cwd, rel, "export const x = 'FAIL_MARKER';\n");
          } else {
            writeRelFile(req.cwd, rel, "export const x = 'OK';\n");
          }
          handle.complete();
        }
      },
    });

    const ctrl = await TroopController.createFromPlan(
      {
        goal: "Cap + graceful failure fallback",
        contractsMarkdown: "# Contracts\nexport const x: string;\n",
        tasks: [
          {
            id: "t1",
            title: "Task 1",
            description: "Write src/a.ts",
            ownedPaths: ["src/a.ts"],
            acceptanceCriteria: ["x === 'OK'"],
          },
          {
            id: "t2",
            title: "Task 2",
            description: "Write src/b.ts",
            ownedPaths: ["src/b.ts"],
            acceptanceCriteria: ["x === 'OK'"],
          },
        ],
      },
      {
        repoRoot,
        worktreeManager: wm,
        runner,
        config: {
          roleModels: { "troop-worker": { model: "openai/gpt-5-mini" } },
          advisorModel: { model: "anthropic/claude-opus-4-6", thinking: "high" },
          maxAdvisorCallsPerRun: 1, // Strict cap = 1 across both failing tasks
          maxRetriesPerTask: 2,
          perMergeVerifyCommands: [
            "node -e \"const fs=require('fs'); for (const p of ['src/a.ts','src/b.ts']) { if(fs.existsSync(p) && fs.readFileSync(p,'utf8').includes('FAIL_MARKER')) process.exit(1); }\"",
          ],
          verifierPolicy: "off",
          finalAdversarialReview: false,
        },
      },
    );
    controllersToClose.push(ctrl);

    const settled = await ctrl.waitUntilSettled();
    assert.equal(settled.status, "completed");
    assert.equal(workerAttempts.get("t1"), 2);
    assert.equal(workerAttempts.get("t2"), 2);

    // Strictly capped at 1 advisor call despite 2 failing tasks!
    assert.equal(advisorAttempts, 1);
    assert.equal(ctrl.getSnapshot().advisorCalls, 1);
    assert.equal(ctrl.getSnapshot().recentAdvisorRecords?.length, 1);
    assert.equal(ctrl.getSnapshot().recentAdvisorRecords?.[0]?.status, "failed");

    const events = ctrl.getRecentAuditEvents(100);
    assert.ok(events.some((e) => e.type === "advisor_started"));
    assert.ok(
      events.some(
        (e) =>
          e.type === "advisor_failed" &&
          e.error.includes("Advisor upstream timeout"),
      ),
    );
  });

  it("runs automatic triage_counsel on recoverable pause, attaches advice to snapshot & wakeup, and skips when advisor === sessionModel", async () => {
    // Part A: Recoverable contract_blocker pause with distinct advisor -> triage_counsel runs and surfaces in wakeup!
    const { repoRoot, cacheRoot } = initTempGitRepo();
    const wm = await WorktreeManager.create(repoRoot, { cacheRoot });

    const advisorSpawns: SpawnRequest[] = [];
    const runner = new FakeRunnerAdapter({
      onSpawn(req, handle) {
        if (req.agent === "troop-worker") {
          const bridge = getRunBridge(req.ownerRunId);
          assert.ok(bridge && req.troopBinding);
          bridge.postBlackboard(req.troopBinding.token, {
            kind: "contract_blocker",
            summary:
              "contracts.md omits return type for parseInvoice(); cannot implement cleanly.",
            paths: ["src/invoice.ts"],
          });
          handle.complete();
          return;
        }
        if (req.agent === "troop-advisor") {
          advisorSpawns.push(req);
          handle.complete({
            structuredOutput: {
              mode: "triage_counsel",
              summary:
                "Amend contracts.md v2 to define ParsedInvoice and resume invoice-parser.",
              rootCause:
                "contracts.md left parseInvoice return shape unspecified.",
              recommendations: [
                "Add export interface ParsedInvoice { totalCents: number } to contracts.md",
                "Resume invoice-parser via troop_update(amendContracts, resume: true)",
              ],
              contractGaps: ["Missing ParsedInvoice interface in contracts.md"],
              riskFlags: ["Check downstream consumers of parseInvoice"],
              confidence: "high",
            } satisfies AdvisorAdvice,
            usage: { inputTokens: 800, outputTokens: 250, costUsd: 0.05 },
          });
        }
      },
    });

    const fakePi = makeFakePi();
    const { ctx } = makeFakeCtx({
      cwd: repoRoot,
      hasUI: true,
      model: { provider: "openai", id: "gpt-5-mini" },
    });
    const lifecycle = new TroopLifecycleCoordinator({
      pi: fakePi.pi,
      refreshWidget() {},
    });

    let ctrlRef: TroopController | null = null;
    const ctrl = await TroopController.createFromPlan(
      {
        goal: "Invoice parser",
        contractsMarkdown: "# Contracts\nexport function parseInvoice(raw: string);\n",
        tasks: [
          {
            id: "invoice-parser",
            title: "Invoice parser",
            description: "Implement parseInvoice",
            ownedPaths: ["src/invoice.ts"],
            acceptanceCriteria: ["Parses invoices"],
          },
        ],
      },
      {
        repoRoot,
        worktreeManager: wm,
        runner,
        sessionModel: { model: "openai/gpt-5-mini" },
        config: {
          roleModels: { "troop-worker": { model: "openai/gpt-5-mini" } },
          advisorModel: { model: "anthropic/claude-opus-4-6", thinking: "high" },
          verifierPolicy: "off",
          finalAdversarialReview: false,
        },
        onStateChange: (snapshot) => {
          lifecycle.handleStateChange(ctrlRef as never, snapshot, ctx);
        },
      },
    );
    ctrlRef = ctrl;
    controllersToClose.push(ctrl);

    const paused = await ctrl.waitUntilSettled();
    assert.equal(paused.status, "paused");
    assert.equal(paused.pauseReason, "contract_amendment");
    assert.equal(advisorSpawns.length, 1);
    assert.match(advisorSpawns[0]!.task, /Cross-Task Pause Triage/);

    const snap = ctrl.getSnapshot();
    assert.equal(snap.advisorCalls, 1);
    assert.equal(snap.recentAdvisorRecords?.length, 1);
    assert.equal(snap.recentAdvisorRecords?.[0]?.mode, "triage_counsel");
    assert.equal(snap.recentAdvisorRecords?.[0]?.status, "completed");

    // Verify buildWakeupContent surfaces Advisor Triage Counsel cleanly
    const summary = await ctrl.getCompletionSummary();
    const wakeupText = buildWakeupContent(snap, summary);
    assert.match(wakeupText, /Advisor Triage Counsel/);
    assert.match(
      wakeupText,
      /Amend contracts\.md v2 to define ParsedInvoice/,
    );
    assert.match(wakeupText, /Missing ParsedInvoice interface in contracts\.md/);

    // Verify lifecycle coordinator sent the wakeup message with the advisor counsel included
    await new Promise((r) => setTimeout(r, 40));
    const wakeupMsg = fakePi.sentMessages.find(
      (m) =>
        (m.message as { customType?: string }).customType ===
        TROOP_WAKEUP_MESSAGE_TYPE,
    );
    assert.ok(wakeupMsg);
    assert.match(
      (wakeupMsg.message as { content: string }).content,
      /Advisor Triage Counsel/,
    );

    // Part B: Same recoverable pause when advisorSpec === sessionModel -> MUST SKIP triage_counsel (0 advisor spawns)
    const { repoRoot: repo2, cacheRoot: cache2 } = initTempGitRepo();
    const wm2 = await WorktreeManager.create(repo2, { cacheRoot: cache2 });
    let advisorSpawns2 = 0;
    const runner2 = new FakeRunnerAdapter({
      onSpawn(req, handle) {
        if (req.agent === "troop-worker") {
          const bridge = getRunBridge(req.ownerRunId);
          bridge!.postBlackboard(req.troopBinding!.token, {
            kind: "contract_blocker",
            summary: "Missing type",
          });
          handle.complete();
        } else if (req.agent === "troop-advisor") {
          advisorSpawns2++;
          handle.complete({
            structuredOutput: {
              mode: "triage_counsel",
              summary: "Should not run",
              recommendations: [],
              confidence: "low",
            },
          });
        }
      },
    });
    const ctrl2 = await TroopController.createFromPlan(
      {
        goal: "Dedup session model triage",
        contractsMarkdown: "# Contracts\nexport const a = 1;\n",
        tasks: [
          {
            id: "t1",
            title: "T1",
            description: "Write src/a.ts",
            ownedPaths: ["src/a.ts"],
            acceptanceCriteria: ["ok"],
          },
        ],
      },
      {
        repoRoot: repo2,
        worktreeManager: wm2,
        runner: runner2,
        sessionModel: { model: "anthropic/claude-opus-4-6", thinking: "high" },
        config: {
          advisorModel: { model: "anthropic/claude-opus-4-6", thinking: "high" },
          verifierPolicy: "off",
          finalAdversarialReview: false,
        },
      },
    );
    controllersToClose.push(ctrl2);

    const paused2 = await ctrl2.waitUntilSettled();
    assert.equal(paused2.status, "paused");
    assert.equal(paused2.pauseReason, "contract_amendment");
    assert.equal(advisorSpawns2, 0);
  });

  it("NEVER silently overrides models.verifier with models.advisor on per-task or final adversarial review", async () => {
    const { repoRoot, cacheRoot } = initTempGitRepo();
    const wm = await WorktreeManager.create(repoRoot, { cacheRoot });

    const verifierSpawns: SpawnRequest[] = [];
    const advisorSpawns: SpawnRequest[] = [];

    const runner = new FakeRunnerAdapter({
      onSpawn(req, handle) {
        if (req.agent === "troop-worker") {
          writeRelFile(
            req.cwd,
            "src/auth.ts",
            "export function verifyToken(t: string): boolean { return t.length > 0; }\n",
          );
          handle.complete();
          return;
        }
        if (req.agent === "troop-verifier") {
          verifierSpawns.push(req);
          handle.complete({ structuredOutput: passVerdict() });
          return;
        }
        if (req.agent === "troop-advisor") {
          advisorSpawns.push(req);
          handle.complete({
            structuredOutput: {
              mode: "triage_counsel",
              summary: "Unused",
              recommendations: [],
              confidence: "low",
            },
          });
        }
      },
    });

    const ctrl = await TroopController.createFromPlan(
      {
        goal: "Verify verifier is never hijacked by advisor",
        contractsMarkdown:
          "# Contracts\nexport function verifyToken(t: string): boolean;\n",
        tasks: [
          {
            id: "auth-core",
            title: "Auth core",
            description: "Implement verifyToken in src/auth.ts",
            ownedPaths: ["src/auth.ts"],
            acceptanceCriteria: ["verifyToken checks non-empty token"],
            risk: "high",
          },
        ],
      },
      {
        repoRoot,
        worktreeManager: wm,
        runner,
        config: {
          roleModels: {
            "troop-worker": { model: "openai/gpt-5-mini" },
            "troop-verifier": { model: "openai/gpt-5.2", thinking: "medium" },
          },
          advisorModel: { model: "anthropic/claude-opus-4-6", thinking: "high" },
          verifierPolicy: "always",
          finalAdversarialReview: true,
        },
      },
    );
    controllersToClose.push(ctrl);

    const settled = await ctrl.waitUntilSettled();
    assert.equal(settled.status, "completed");

    // Both per-task review AND final review ran using models.verifier — NEVER models.advisor!
    assert.ok(verifierSpawns.length >= 1);
    for (const req of verifierSpawns) {
      assert.equal(req.agent, "troop-verifier");
      assert.equal(req.model, "openai/gpt-5.2");
      assert.equal(req.thinking, "medium");
      assert.notEqual(req.model, "anthropic/claude-opus-4-6");
    }
    // Clean passing wave had 0 advisor calls!
    assert.equal(advisorSpawns.length, 0);
  });

  it("persists advisorCallsUsed and advisor_records in SQLite and migrates legacy databases cleanly", () => {
    const repoRoot = makeTempDir("pi-troop-store-adv-");
    const runId = "20261225-120000-adv001";

    const store = new TroopStore(repoRoot, runId);
    const created = store.createRun({
      goal: "Store persistence test",
      baseCommit: "1111111",
    });
    assert.equal(created.advisorCallsUsed, 0);

    const rec = store.upsertAdvisorRecord({
      requestId: "req-1",
      mode: "stuck_diagnosis",
      taskId: "t1",
      attempt: 2,
      status: "running",
      model: "anthropic/claude-opus-4-6",
      thinking: "high",
      startedAt: "2026-12-25T12:00:00.000Z",
    });
    assert.equal(rec.status, "running");

    store.updateRun({ advisorCallsUsed: 1 });
    store.upsertAdvisorRecord({
      ...rec,
      status: "completed",
      endedAt: "2026-12-25T12:00:05.000Z",
      durationMs: 5000,
      summary: "Fixed root cause",
      advice: {
        mode: "stuck_diagnosis",
        summary: "Fixed root cause",
        recommendations: ["Step 1"],
        confidence: "high",
      },
      usage: { inputTokens: 500, outputTokens: 100, costUsd: 0.02 },
    });
    store.close();

    // Reopen and verify persistence
    const reopened = new TroopStore(repoRoot, runId);
    const loadedRun = reopened.getRun();
    assert.equal(loadedRun?.advisorCallsUsed, 1);
    const records = reopened.listAdvisorRecords();
    assert.equal(records.length, 1);
    assert.equal(records[0]?.status, "completed");
    assert.equal(records[0]?.advice?.summary, "Fixed root cause");
    assert.equal(records[0]?.usage?.inputTokens, 500);
    reopened.close();

    // Legacy DB migration safety (runs table missing advisor_calls_used, no advisor_records table)
    const legacyRepo = makeTempDir("pi-troop-legacy-adv-");
    const legacyRunId = "20261225-120001-leg001";
    const legacyDir = path.join(legacyRepo, ".pi", "troop", legacyRunId);
    mkdirSync(legacyDir, { recursive: true });
    const legacyDb = new DatabaseSync(path.join(legacyDir, "state.sqlite"));
    legacyDb.exec(`
      CREATE TABLE runs (
        id TEXT PRIMARY KEY,
        schema_version INTEGER NOT NULL,
        goal TEXT NOT NULL,
        base_commit TEXT NOT NULL,
        integration_branch TEXT NOT NULL,
        expected_integration_sha TEXT NOT NULL,
        contract_version INTEGER NOT NULL,
        contract_sha256 TEXT NOT NULL,
        status TEXT NOT NULL,
        pause_reason TEXT,
        config_json TEXT NOT NULL,
        budget_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      INSERT INTO runs VALUES (
        '${legacyRunId}', 1, 'Legacy goal', 'aaaa', 'troop/integration/${legacyRunId}',
        'aaaa', 1, 'sha', 'paused', 'user', '{}',
        '{"spawnsUsed":0,"inputTokens":0,"outputTokens":0,"estimatedCostUsd":0}',
        '2026-12-25T00:00:00.000Z', '2026-12-25T00:00:00.000Z'
      );
    `);
    legacyDb.close();

    const migrated = new TroopStore(legacyRepo, legacyRunId);
    const legacyRun = migrated.getRun();
    assert.equal(legacyRun?.advisorCallsUsed, 0);
    assert.deepEqual(migrated.listAdvisorRecords(), []);
    migrated.updateRun({ advisorCallsUsed: 2 });
    assert.equal(migrated.getRun()?.advisorCallsUsed, 2);
    migrated.close();
  });

  it("handles final_verify_failed and verifier_escalation triage_counsel, fails gracefully on triage error, skips user pause, and routes active-wave troop_advise tool calls", async () => {
    // Part A: final_verify_failed triggers triage_counsel; when advisor fails, pause still settles cleanly!
    const { repoRoot, cacheRoot } = initTempGitRepo();
    const wm = await WorktreeManager.create(repoRoot, { cacheRoot });

    let triageCalls = 0;
    const runner = new FakeRunnerAdapter({
      onSpawn(req, handle) {
        if (req.agent === "troop-worker") {
          const taskId = req.nodeId.split(":")[0];
          const rel = taskId === "mod-b" ? "src/b.ts" : "src/a.ts";
          writeRelFile(req.cwd, rel, "export const ok = true;\n");
          handle.complete();
          return;
        }
        if (req.agent === "troop-advisor") {
          triageCalls++;
          // First call (auto triage_counsel on final_verify_failed) fails gracefully
          if (triageCalls === 1) {
            handle.fail("Transient advisor failure");
          } else {
            // Second call (explicit active-wave troop_advise tool) succeeds
            handle.complete({
              structuredOutput: {
                mode: "triage_counsel",
                summary: "Fix final verify script in package setup.",
                recommendations: ["Update src/a.ts to satisfy final check"],
                confidence: "high",
              } satisfies AdvisorAdvice,
              usage: { inputTokens: 300, outputTokens: 100, costUsd: 0.02 },
            });
          }
        }
      },
    });

    const homeDir = makeTempDir("pi-troop-adv-home-");
    saveGlobalConfig(
      {
        models: {
          default: "openai/gpt-5-mini",
          advisor: "anthropic/claude-opus-4-6:high",
        },
      },
      { homeDir, env: {} },
    );

    const fakePi = makeFakePi();
    let activeCtrl: TroopController | null = null;
    const ext = createPiTroopExtension({
      resolveRepoRoot: () => repoRoot,
      registerRoles: () => ({ ok: true, dispose() {} }),
      createRunner: () => Object.assign(runner, { dispose() {} }),
      createFromPlan: async (plan, opts) => {
        const ctrl = await TroopController.createFromPlan(plan, {
          ...opts,
          worktreeManager: wm,
          config: {
            ...opts.config,
            perMergeVerifyCommands: [],
            finalVerifyCommands: ["node -e \"process.exit(1)\""],
            verifierPolicy: "off",
            finalAdversarialReview: false,
          },
        });
        activeCtrl = ctrl;
        controllersToClose.push(ctrl);
        return ctrl as never;
      },
      userConfigOpts: { homeDir, env: {} },
    });
    ext(fakePi.pi);

    const { ctx } = makeFakeCtx({
      cwd: repoRoot,
      hasUI: false,
      model: { provider: "openai", id: "gpt-5-mini" },
    });

    // Dispatch in headless mode (wait: true) -> task integrates, final verify fails,
    // auto triage_counsel fails gracefully, and wave STILL settles cleanly in paused(final_verify_failed)!
    const dispatchRes = await fakePi.callTool(
      "troop_dispatch",
      {
        goal: "Final verify triage test",
        contracts: "# Contracts\nexport const ok: boolean;\n",
        tasks: [
          {
            id: "mod-a",
            title: "Module A",
            description: "Write src/a.ts",
            ownedPaths: ["src/a.ts"],
            acceptanceCriteria: ["src/a.ts exports ok"],
          },
          {
            id: "mod-b",
            title: "Module B",
            description: "Write src/b.ts",
            ownedPaths: ["src/b.ts"],
            acceptanceCriteria: ["src/b.ts exports ok"],
          },
        ],
      },
      ctx,
    );
    const ctrl = activeCtrl as TroopController | null;
    assert.ok(ctrl);
    const settledSnap = ctrl.getSnapshot();
    assert.equal(settledSnap.run.status, "paused");
    assert.equal(settledSnap.run.pauseReason, "final_verify_failed");
    assert.equal(triageCalls, 1);
    assert.equal(settledSnap.recentAdvisorRecords?.[0]?.status, "failed");
    assert.match(dispatchRes.text, /final_verify_failed/);

    // Now invoke troop_advise tool directly on the paused active wave
    const toolRes = await fakePi.callTool(
      "troop_advise",
      {
        mode: "triage_counsel",
        question: "What caused final verification failure?",
      },
      ctx,
    );
    const toolDetails = toolRes.details as {
      ok?: boolean;
      mode?: string;
      advice?: AdvisorAdvice;
    };
    assert.equal(toolDetails.ok, true);
    assert.equal(toolDetails.mode, "triage_counsel");
    assert.equal(
      toolDetails.advice?.summary,
      "Fix final verify script in package setup.",
    );
    assert.equal(triageCalls, 2);
    assert.equal(ctrl.getSnapshot().advisorCalls, 2);

    // Part B: Operator user pause MUST NOT trigger automatic triage_counsel
    const { repoRoot: repo2, cacheRoot: cache2 } = initTempGitRepo();
    const wm2 = await WorktreeManager.create(repo2, { cacheRoot: cache2 });
    let userPauseAdvisorCalls = 0;
    const runner2 = new FakeRunnerAdapter({
      onSpawn(req, handle) {
        if (req.agent === "troop-advisor") {
          userPauseAdvisorCalls++;
          handle.complete({
            structuredOutput: {
              mode: "triage_counsel",
              summary: "Should not run on user pause",
              recommendations: [],
              confidence: "low",
            },
          });
        }
      },
    });
    const ctrl2 = await TroopController.createFromPlan(
      {
        goal: "User pause no triage",
        contractsMarkdown: "# Contracts\nexport const x = 1;\n",
        tasks: [
          {
            id: "t1",
            title: "T1",
            description: "Write src/a.ts",
            ownedPaths: ["src/a.ts"],
            acceptanceCriteria: ["ok"],
          },
        ],
      },
      {
        repoRoot: repo2,
        worktreeManager: wm2,
        runner: runner2,
        config: {
          advisorModel: { model: "anthropic/claude-opus-4-6", thinking: "high" },
          verifierPolicy: "off",
          finalAdversarialReview: false,
        },
      },
    );
    controllersToClose.push(ctrl2);
    await ctrl2.pause({ stopActive: true, reason: "user" });
    assert.equal(ctrl2.getSnapshot().run.status, "paused");
    assert.equal(ctrl2.getSnapshot().run.pauseReason, "user");
    assert.equal(userPauseAdvisorCalls, 0);
  });

  it("NEVER silently assigns models.advisor to troop-verifier when models.verifier is unset", async () => {
    const { repoRoot, cacheRoot } = initTempGitRepo();
    const wm = await WorktreeManager.create(repoRoot, { cacheRoot });

    const verifierSpawns: SpawnRequest[] = [];
    const runner = new FakeRunnerAdapter({
      onSpawn(req, handle) {
        if (req.agent === "troop-worker") {
          writeRelFile(req.cwd, "src/a.ts", "export const a = 1;\n");
          handle.complete();
        } else if (req.agent === "troop-verifier") {
          verifierSpawns.push(req);
          handle.complete({ structuredOutput: passVerdict() });
        }
      },
    });

    const ctrl = await TroopController.createFromPlan(
      {
        goal: "Unset verifier stays inherited",
        contractsMarkdown: "# Contracts\nexport const a = 1;\n",
        tasks: [
          {
            id: "t1",
            title: "T1",
            description: "Write src/a.ts",
            ownedPaths: ["src/a.ts"],
            acceptanceCriteria: ["ok"],
            risk: "high",
          },
        ],
      },
      {
        repoRoot,
        worktreeManager: wm,
        runner,
        config: {
          // verifier deliberately unset; advisor explicitly configured
          advisorModel: { model: "anthropic/claude-opus-4-6", thinking: "high" },
          verifierPolicy: "always",
          finalAdversarialReview: true,
        },
      },
    );
    controllersToClose.push(ctrl);

    const settled = await ctrl.waitUntilSettled();
    assert.equal(settled.status, "completed");
    assert.ok(verifierSpawns.length >= 1);
    for (const req of verifierSpawns) {
      assert.equal(req.model, undefined);
      assert.equal(req.thinking, undefined);
    }
  });

  it("clears pre-dispatch advisor-only widget on unrelated user turns, preserves live/related turns, and emits canonical scrollback milestones", async () => {
    const { repoRoot, cacheRoot } = initTempGitRepo();
    const homeDir = makeTempDir("pi-troop-adv-widget-home-");
    saveGlobalConfig(
      { models: { advisor: "anthropic/claude-opus-4-6:high" } },
      { homeDir, env: {} },
    );

    let holdAdvisorHandle: FakeRunHandle | undefined;
    let holdNextAdvisor = false;
    const runner = new FakeRunnerAdapter({
      onSpawn(req, handle) {
        if (req.agent === "troop-advisor") {
          if (holdNextAdvisor) {
            holdAdvisorHandle = handle;
            return;
          }
          handle.complete({
            structuredOutput: {
              mode: "plan_critique",
              summary: "Add explicit return contract before parallelizing.",
              recommendations: ["Document return shape in contracts.md"],
              confidence: "high",
            },
            usage: {
              inputTokens: 1_200,
              outputTokens: 350,
              cacheReadTokens: 4_000,
              turns: 2,
              costUsd: 0.09,
            },
          });
          return;
        }
        const targetFile = req.nodeId === "t2" ? "src/b.ts" : "src/a.ts";
        writeRelFile(req.cwd, targetFile, "export const v = 1;\n");
        handle.complete();
      },
    });

    let capturedInitialBudget: unknown;
    const fakePi = makeFakePi();
    const ext = createPiTroopExtension({
      resolveRepoRoot: () => repoRoot,
      registerRoles: () => ({ ok: true, dispose() {} }),
      createRunner: () => Object.assign(runner, { dispose() {} }),
      createFromPlan: async (plan, opts) => {
        capturedInitialBudget = opts.initialBudget;
        const wm = await WorktreeManager.create(repoRoot, { cacheRoot });
        const ctrl = await TroopController.createFromPlan(plan, {
          ...opts,
          worktreeManager: wm,
          config: {
            ...opts.config,
            verifierPolicy: "off",
            finalAdversarialReview: false,
          },
        });
        controllersToClose.push(ctrl);
        return ctrl as never;
      },
      userConfigOpts: { homeDir, env: {} },
    });
    ext(fakePi.pi);

    const { ctx, widgetCalls } = makeFakeCtx({
      cwd: repoRoot,
      hasUI: true,
      model: { provider: "anthropic", id: "claude-sonnet-4" },
    });

    // 1. Pre-dispatch standalone troop_advise mounts below-editor widget & emits canonical scrollback milestones
    await fakePi.callTool(
      "troop_advise",
      {
        mode: "plan_critique",
        goal: "Parallel refactor",
        contractsMd: "# Contracts\n",
      },
      ctx,
    );
    assert.ok(
      widgetCalls.some((w) => w.mounted),
      "pre-dispatch troop_advise should mount the tree widget",
    );

    const advisorMilestones = fakePi.appendedEntries
      .filter((e) => e.customType === TROOP_MILESTONE_ENTRY_TYPE)
      .map((e) => e.data as TroopMilestoneData)
      .filter((d) => d.kind.startsWith("advisor_"));
    assert.equal(advisorMilestones.length, 2);
    assert.equal(advisorMilestones[0]!.kind, "advisor_started");
    assert.equal(advisorMilestones[0]!.advisorMode, "plan_critique");
    assert.equal(advisorMilestones[0]!.model, "anthropic/claude-opus-4-6");
    assert.equal(advisorMilestones[0]!.thinking, "high");
    assert.equal(
      advisorMilestones[0]!.title,
      "advisor (plan critique) [anthropic/claude-opus-4-6:high] — consulting…",
    );
    assert.equal(advisorMilestones[1]!.kind, "advisor_completed");
    assert.equal(
      advisorMilestones[1]!.title,
      "advisor (plan critique) [anthropic/claude-opus-4-6:high] — Add explicit return contract before parallelizing.",
    );
    assert.match(
      advisorMilestones[1]!.detail ?? "",
      /high confidence · 1 recommendation/,
    );

    // 2. Related follow-up user turn MUST NOT unmount the pre-dispatch advisor widget
    const callsBeforeRelated = widgetCalls.length;
    await fakePi.emitEvent(
      "before_agent_start",
      {
        messageType: "user",
        prompt: "What did the advisor recommend for the plan?",
        systemPrompt: "base",
      },
      ctx,
    );
    assert.equal(
      widgetCalls.slice(callsBeforeRelated).some((w) => !w.mounted),
      false,
      "related advisor follow-up must keep widget mounted",
    );

    // 3. New UNRELATED user turn (fast path without troop_dispatch) MUST unmount sticky advisor widget & reset abandoned pre-dispatch budget
    const callsBeforeUnrelated = widgetCalls.length;
    await fakePi.emitEvent(
      "before_agent_start",
      {
        messageType: "user",
        prompt: "How does Array.prototype.flatMap work in JavaScript?",
        systemPrompt: "base",
      },
      ctx,
    );
    assert.equal(
      widgetCalls.slice(callsBeforeUnrelated).some((w) => !w.mounted),
      true,
      "unrelated user turn must unmount stale pre-dispatch advisor widget",
    );

    // Dispatching an unrelated wave later must NOT inherit the abandoned fast-path advisor budget
    await fakePi.callTool(
      "troop_dispatch",
      {
        goal: "Unrelated later wave",
        contracts: "# Contracts\nexport const a = 1;\n",
        wait: true,
        tasks: [
          {
            id: "t1",
            title: "Task 1",
            description: "Write src/a.ts",
            ownedPaths: ["src/a.ts"],
            acceptanceCriteria: ["ok"],
          },
          {
            id: "t2",
            title: "Task 2",
            description: "Write src/b.ts",
            ownedPaths: ["src/b.ts"],
            acceptanceCriteria: ["ok"],
          },
        ],
      },
      ctx,
    );
    assert.equal(
      capturedInitialBudget,
      undefined,
      "abandoned fast-path advisor spend must be cleared by clearWarmState",
    );

    // Warm completed wave follow-up recognizes advisor queries
    const completedCtrl = controllersToClose[controllersToClose.length - 1]!;
    assert.equal(
      isPromptRelatedToRecentWave(
        "What did the advisor say about this wave?",
        completedCtrl.getSnapshot(),
        null,
      ),
      true,
    );

    // 4. Live in-flight pre-dispatch troop_advise MUST NOT be cleared mid-flight by before_agent_start
    await fakePi.emitEvent(
      "before_agent_start",
      {
        messageType: "user",
        prompt: "Completely unrelated topic to clear the completed wave first",
        systemPrompt: "base",
      },
      ctx,
    );
    holdNextAdvisor = true;
    const inFlightPromise = fakePi.callTool(
      "troop_advise",
      {
        mode: "plan_critique",
        goal: "In-flight critique",
        contractsMd: "# Contracts\n",
      },
      ctx,
    );
    const deadline = Date.now() + 3_000;
    while (!holdAdvisorHandle && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.ok(holdAdvisorHandle, "in-flight advisor should spawn");
    const callsBeforeMidFlight = widgetCalls.length;
    await fakePi.emitEvent(
      "before_agent_start",
      {
        messageType: "user",
        prompt: "Random unrelated prompt while advisor is still running",
        systemPrompt: "base",
      },
      ctx,
    );
    assert.equal(
      widgetCalls.slice(callsBeforeMidFlight).some((w) => !w.mounted),
      false,
      "live in-flight advisor must not be cleared mid-flight",
    );
    holdAdvisorHandle!.complete({
      structuredOutput: {
        mode: "plan_critique",
        summary: "Looks solid.",
        recommendations: [],
        confidence: "medium",
      },
    });
    await inFlightPromise;
  });

  it("resolves waitUntilSettled() promptly when abort() runs while automatic triage_counsel is in flight", async () => {
    const { repoRoot, cacheRoot } = initTempGitRepo();
    const wm = await WorktreeManager.create(repoRoot, { cacheRoot });

    let triageHandle: FakeRunHandle | undefined;
    const runner = new FakeRunnerAdapter({
      onSpawn(req, handle) {
        if (req.agent === "troop-worker") {
          writeRelFile(req.cwd, "src/a.ts", "export const a = 1;\n");
          handle.complete();
        } else if (req.agent === "troop-advisor") {
          // Hold triage_counsel in flight so we can call controller.abort() mid-triage
          triageHandle = handle;
        }
      },
    });

    const ctrl = await TroopController.createFromPlan(
      {
        goal: "Abort during in-flight triage_counsel",
        contractsMarkdown: "# Contracts\nexport const a = 1;\n",
        tasks: [
          {
            id: "t1",
            title: "Task 1",
            description: "Write src/a.ts",
            ownedPaths: ["src/a.ts"],
            acceptanceCriteria: ["ok"],
          },
        ],
      },
      {
        repoRoot,
        worktreeManager: wm,
        runner,
        sessionModel: { model: "anthropic/claude-sonnet-4", thinking: "medium" },
        config: {
          advisorModel: { model: "anthropic/claude-opus-4-6", thinking: "high" },
          verifierPolicy: "off",
          finalAdversarialReview: false,
          finalVerifyCommands: ["node -e 'process.exit(1)'"],
          maxAutoRemediations: 0,
        },
      },
    );
    controllersToClose.push(ctrl);

    const settledPromise = ctrl.waitUntilSettled();

    // Wait until automatic triage_counsel advisor delegation has started
    const deadline = Date.now() + 5_000;
    while (!triageHandle && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.ok(triageHandle, "automatic triage_counsel advisor should be in flight");

    // Abort while triage_counsel is in flight
    await ctrl.abort();

    // waitUntilSettled() MUST resolve promptly with status === "aborted" (must not hang!)
    const settled = await Promise.race([
      settledPromise,
      new Promise<never>((_resolve, reject) =>
        setTimeout(
          () => reject(new Error("waitUntilSettled() hung after abort() during in-flight triage_counsel")),
          3_000,
        ),
      ),
    ]);
    assert.equal(settled.status, "aborted");
  });

  it("deduplicates omitted advisor thinking against inherited session thinking without conflating distinct explicit thinking levels", async () => {
    // (a) Omitted thinking on advisor deduplicates against sessionModel carrying active thinking
    assert.equal(
      modelSpecsEqual(
        { model: "provider/opus" },
        { model: "provider/opus", thinking: "high" },
        "high",
      ),
      true,
    );
    // (b) Explicit advisor :high does NOT deduplicate against session :low
    assert.equal(
      modelSpecsEqual(
        { model: "provider/opus", thinking: "high" },
        { model: "provider/opus", thinking: "low" },
        "low",
      ),
      false,
    );
    // (c) Omitted advisor thinking (inherits session "high") does NOT deduplicate against explicit attempt "low"
    assert.equal(
      modelSpecsEqual(
        { model: "provider/opus" },
        { model: "provider/opus", thinking: "low" },
        "high",
      ),
      false,
    );

    // End-to-end controller triage_counsel check:
    // Case 1: advisor = { model: "provider/opus" } (no thinking) vs sessionModel = { model: "provider/opus", thinking: "high" } -> skipped (0 advisor spawns)
    {
      const { repoRoot, cacheRoot } = initTempGitRepo();
      const wm = await WorktreeManager.create(repoRoot, { cacheRoot });
      let advisorSpawns = 0;
      const runner = new FakeRunnerAdapter({
        onSpawn(req, handle) {
          if (req.agent === "troop-worker") {
            writeRelFile(req.cwd, "src/a.ts", "export const a = 1;\n");
            handle.complete();
          } else if (req.agent === "troop-advisor") {
            advisorSpawns++;
            handle.complete({
              structuredOutput: {
                mode: "triage_counsel",
                summary: "Should not run",
                recommendations: [],
                confidence: "low",
              },
            });
          }
        },
      });
      const ctrl = await TroopController.createFromPlan(
        {
          goal: "Inherited thinking dedup skip",
          contractsMarkdown: "# Contracts\n",
          tasks: [
            {
              id: "t1",
              title: "T1",
              description: "Write src/a.ts",
              ownedPaths: ["src/a.ts"],
              acceptanceCriteria: ["ok"],
            },
          ],
        },
        {
          repoRoot,
          worktreeManager: wm,
          runner,
          sessionModel: { model: "provider/opus", thinking: "high" },
          config: {
            advisorModel: { model: "provider/opus" },
            verifierPolicy: "off",
            finalAdversarialReview: false,
            finalVerifyCommands: ["node -e 'process.exit(1)'"],
            maxAutoRemediations: 0,
          },
        },
      );
      controllersToClose.push(ctrl);
      const paused = await ctrl.waitUntilSettled();
      assert.equal(paused.status, "paused");
      assert.equal(paused.pauseReason, "final_verify_failed");
      assert.equal(
        advisorSpawns,
        0,
        "omitted advisor thinking must deduplicate against identical session model + thinking",
      );
    }

    // Case 2: advisor = { model: "provider/opus", thinking: "high" } vs sessionModel = { model: "provider/opus", thinking: "low" } -> runs (1 advisor spawn)
    {
      const { repoRoot, cacheRoot } = initTempGitRepo();
      const wm = await WorktreeManager.create(repoRoot, { cacheRoot });
      let advisorSpawns = 0;
      const runner = new FakeRunnerAdapter({
        onSpawn(req, handle) {
          if (req.agent === "troop-worker") {
            writeRelFile(req.cwd, "src/a.ts", "export const a = 1;\n");
            handle.complete();
          } else if (req.agent === "troop-advisor") {
            advisorSpawns++;
            handle.complete({
              structuredOutput: {
                mode: "triage_counsel",
                summary: "Higher thinking level diagnosed root cause.",
                recommendations: ["Fix failing script"],
                confidence: "high",
              },
            });
          }
        },
      });
      const ctrl = await TroopController.createFromPlan(
        {
          goal: "Distinct explicit thinking runs advisor",
          contractsMarkdown: "# Contracts\n",
          tasks: [
            {
              id: "t1",
              title: "T1",
              description: "Write src/a.ts",
              ownedPaths: ["src/a.ts"],
              acceptanceCriteria: ["ok"],
            },
          ],
        },
        {
          repoRoot,
          worktreeManager: wm,
          runner,
          sessionModel: { model: "provider/opus", thinking: "low" },
          config: {
            advisorModel: { model: "provider/opus", thinking: "high" },
            verifierPolicy: "off",
            finalAdversarialReview: false,
            finalVerifyCommands: ["node -e 'process.exit(1)'"],
            maxAutoRemediations: 0,
          },
        },
      );
      controllersToClose.push(ctrl);
      const paused = await ctrl.waitUntilSettled();
      assert.equal(paused.status, "paused");
      assert.equal(paused.pauseReason, "final_verify_failed");
      assert.equal(
        advisorSpawns,
        1,
        "explicit :high advisor must NOT deduplicate against :low session model",
      );
    }
  });
});
