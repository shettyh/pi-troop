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
  parseEditedContractsMarkdown,
  parseTroopCommand,
  REMOVED_SUBCOMMAND_HINTS,
  RETIRED_FLAG_HINTS,
  serializeAmendmentForEditor,
  tokenizeArgs,
  type TroopStatusSnapshotLike,
} from "../src/cli-format.ts";
import { resolveRunConfig } from "../src/config.ts";
import { computeUnifiedDiff } from "../src/diff-util.ts";
import { TroopLifecycleCoordinator } from "../src/extension/completion.ts";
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
  ApplyAmendmentResult,
  BlackboardEntry,
  ContractAmendmentDraft,
  ProposalSpliceDiagnostics,
  ProposedTask,
  RunConfig,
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
    contractsMarkdown: "# Contract\n\n## Types\n```ts\nexport type Id = string;\n```",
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
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.deepEqual(res.tokens, [
        "configure",
        "set",
        "worktreeSetupCommand",
        'npm ci "--offline"',
        "--project",
      ]);
    }

    const bad = tokenizeArgs('plan "unterminated');
    assert.equal(bad.ok, false);
  });

  it("parses plan and run commands with flags", () => {
    const plan = parseTroopCommand(
      'plan --concurrency 6 --max-budget 3.5 --no-verifier "Split auth module"',
    );
    assert.deepEqual(plan, {
      kind: "plan",
      goal: "Split auth module",
      configOverrides: {
        maxConcurrency: 6,
        maxBudgetUsd: 3.5,
        requireFreshVerifier: false,
      },
    });

    const run = parseTroopCommand("run --yes Refactor parser and verifier");
    assert.deepEqual(run, {
      kind: "run",
      goal: "Refactor parser and verifier",
      yes: true,
      explicitYes: true,
      configOverrides: {},
    });

    assert.equal(parseTroopCommand("plan --concurrency 0 foo").kind, "error");
    assert.equal(parseTroopCommand("plan --unknown foo").kind, "error");
    assert.equal(parseTroopCommand("plan").kind, "error");
    assert.equal(parseTroopCommand("plan --yes foo").kind, "error");
  });

  it("parses all primary subcommands and headless aliases accurately", () => {
    assert.deepEqual(parseTroopCommand(""), { kind: "help" });
    assert.deepEqual(parseTroopCommand("help"), { kind: "help" });
    assert.deepEqual(parseTroopCommand("help --all"), { kind: "help", all: true });
    assert.deepEqual(parseTroopCommand("approve"), { kind: "approve" });
    assert.equal(parseTroopCommand("approve extra").kind, "error");
    assert.deepEqual(parseTroopCommand("status"), { kind: "status" });
    assert.deepEqual(parseTroopCommand("status t1"), {
      kind: "status",
      taskId: "t1",
    });
    assert.deepEqual(parseTroopCommand("status --logs"), {
      kind: "status",
      logs: true,
    });
    assert.deepEqual(parseTroopCommand("status --logs 5"), {
      kind: "status",
      logs: true,
      limit: 5,
    });
    assert.deepEqual(parseTroopCommand("status --logs=500"), {
      kind: "status",
      logs: true,
      limit: 200,
    });
    assert.equal(parseTroopCommand("status --logs=0").kind, "error");
    assert.equal(parseTroopCommand("status t1 t2").kind, "error");
    assert.equal(parseTroopCommand("status t1 --logs").kind, "error");
    assert.equal(parseTroopCommand("status --verbose").kind, "error");
    assert.deepEqual(parseTroopCommand("diff"), { kind: "diff" });
    assert.deepEqual(parseTroopCommand("diff t1"), { kind: "diff", taskId: "t1" });
    assert.deepEqual(parseTroopCommand("undo"), { kind: "undo" });
    assert.deepEqual(parseTroopCommand("stop"), { kind: "stop", force: false });
    assert.deepEqual(parseTroopCommand("exit --force"), {
      kind: "stop",
      force: true,
    });
    assert.deepEqual(parseTroopCommand("apply"), { kind: "apply" });
    assert.deepEqual(parseTroopCommand("apply ff"), { kind: "apply", mode: "ff" });
    assert.deepEqual(parseTroopCommand("apply branch review/troop"), {
      kind: "apply",
      mode: "branch",
      branchName: "review/troop",
    });
    assert.equal(parseTroopCommand("apply bogus").kind, "error");

    assert.deepEqual(parseTroopCommand("pause"), {
      kind: "pause",
      stopActive: false,
    });
    assert.deepEqual(parseTroopCommand("pause --stop-active"), {
      kind: "pause",
      stopActive: true,
    });
    assert.deepEqual(
      parseTroopCommand("resume --max-budget 10 --max-spawns 50"),
      { kind: "resume", maxBudgetUsd: 10, maxTotalSpawns: 50 },
    );
    assert.deepEqual(parseTroopCommand("abort"), { kind: "abort" });
    assert.deepEqual(parseTroopCommand("clean --delete-branches"), {
      kind: "clean",
      deleteBranches: true,
    });
    assert.equal(parseTroopCommand("nope").kind, "error");
  });

  it("rejects every removed Option A subcommand with a helpful replacement hint", () => {
    const expectations: Record<string, RegExp> = {
      "add-task": /follow-up wave|\/troop "<goal>"/,
      fail: /\/troop stop/,
      review: /bare \/troop.*\/troop approve.*\/troop abort/,
      inspect: /\/troop status <taskId>/,
      logs: /\/troop status --logs/,
      retry: /bare \/troop.*ask Pi/,
      skip: /bare \/troop.*ask Pi/,
      proposals: /bare \/troop.*approve\/reject/,
      amend: /bare \/troop/,
      diagnose: /automatically.*bare \/troop/,
      steer: /Tell Pi in chat/,
    };
    assert.deepEqual(
      Object.keys(REMOVED_SUBCOMMAND_HINTS).sort(),
      Object.keys(expectations).sort(),
    );
    for (const [sub, hint] of Object.entries(expectations)) {
      for (const input of [sub, `${sub} t1`, `${sub} --manual some text`]) {
        const res = parseTroopCommand(input);
        assert.equal(res.kind, "error", input);
        if (res.kind === "error") {
          assert.match(res.message, new RegExp(`^/troop ${sub} was removed\\. `));
          assert.match(res.message, hint, input);
        }
      }
    }
    // Quoted goals that merely start with a removed verb still start a run.
    assert.deepEqual(parseTroopCommand('"review the auth module"'), {
      kind: "run",
      goal: "review the auth module",
      yes: true,
      configOverrides: {},
    });
  });

  it("rejects retired goal flags with replacement hints", () => {
    const cases: Array<[string, RegExp]> = [
      ['--worker-mode rpc_detached "Goal"', /--worker-mode was retired: the worker execution mode is auto-selected/],
      ['plan --worker-mode=delegation "Goal"', /--worker-mode was retired/],
      ['run --scout-thinking high "Goal"', /--scout-thinking was retired: use inline thinking on the model, e\.g\. --scout-model provider\/model:high/],
      ['"Goal" --worker-thinking=low', /--worker-thinking was retired/],
      ['"Goal" --verifier-thinking max', /--verifier-thinking was retired/],
      ['"Goal" --max-spawns 40', /--max-spawns was retired: the spawn ceiling is derived automatically; use --max-budget/],
      ['plan --max-spawns=none "Goal"', /--max-spawns was retired/],
    ];
    for (const [input, re] of cases) {
      const res = parseTroopCommand(input);
      assert.equal(res.kind, "error", input);
      if (res.kind === "error") assert.match(res.message, re, input);
    }
    assert.deepEqual(Object.keys(RETIRED_FLAG_HINTS).sort(), [
      "--max-spawns",
      "--scout-thinking",
      "--verifier-thinking",
      "--worker-mode",
      "--worker-thinking",
    ]);
  });

  it("parses --profile, --trust-project-commands, explicit --yes, and --flag=value on goal commands", () => {
    assert.deepEqual(
      parseTroopCommand(
        '"Harden auth" --profile thorough --trust-project-commands --max-budget=7.5 --concurrency=2',
      ),
      {
        kind: "run",
        goal: "Harden auth",
        yes: true,
        configOverrides: {
          profile: "thorough",
          maxBudgetUsd: 7.5,
          maxConcurrency: 2,
        },
        trustProjectCommands: true,
      },
    );
    assert.deepEqual(parseTroopCommand('--profile=fast --yes "Quick fix"'), {
      kind: "run",
      goal: "Quick fix",
      yes: true,
      explicitYes: true,
      configOverrides: { profile: "fast" },
    });
    assert.deepEqual(
      parseTroopCommand('plan --profile balanced --trust-project-commands "Plan it"'),
      {
        kind: "plan",
        goal: "Plan it",
        configOverrides: { profile: "balanced" },
        trustProjectCommands: true,
      },
    );
    assert.deepEqual(parseTroopCommand('"Plan gate" --plan --profile=fast'), {
      kind: "plan",
      goal: "Plan gate",
      configOverrides: { profile: "fast" },
    });
    const badProfile = parseTroopCommand('--profile turbo "Goal"');
    assert.equal(badProfile.kind, "error");
    if (badProfile.kind === "error") {
      assert.match(badProfile.message, /Invalid --profile "turbo"\. Expected one of: fast, balanced, thorough/);
    }
    assert.equal(parseTroopCommand('--profile "Goal"').kind, "error");
    assert.equal(parseTroopCommand('"Goal" --profile').kind, "error");
    assert.equal(parseTroopCommand('"Goal" --profile=').kind, "error");

    // Empty goal usage lists the primary flags
    const usage = parseTroopCommand("--profile fast");
    assert.equal(usage.kind, "error");
    if (usage.kind === "error") {
      assert.match(usage.message, /--profile <fast\|balanced\|thorough>/);
      assert.match(usage.message, /--trust-project-commands/);
    }
  });

  it("parses default /troop \"<goal>\" shorthand, flags, and single-word typo guard", () => {
    assert.deepEqual(parseTroopCommand('"Migrate storage layer to async API"'), {
      kind: "run",
      goal: "Migrate storage layer to async API",
      yes: true,
      configOverrides: {},
    });

    // Quoted goals starting with subcommand names never collide with subcommands
    assert.deepEqual(parseTroopCommand('"clean up the auth module"'), {
      kind: "run",
      goal: "clean up the auth module",
      yes: true,
      configOverrides: {},
    });
    assert.deepEqual(parseTroopCommand('"refactor"'), {
      kind: "run",
      goal: "refactor",
      yes: true,
      configOverrides: {},
    });
    assert.deepEqual(parseTroopCommand('"--literal-goal"'), {
      kind: "run",
      goal: "--literal-goal",
      yes: true,
      configOverrides: {},
    });

    // Unquoted multi-word goals work too
    assert.deepEqual(parseTroopCommand("Migrate storage layer to async API"), {
      kind: "run",
      goal: "Migrate storage layer to async API",
      yes: true,
      configOverrides: {},
    });

    // Flags work before or after default goal, including --no-apply / --apply
    assert.deepEqual(
      parseTroopCommand('--concurrency 6 --no-apply "Migrate storage layer"'),
      {
        kind: "run",
        goal: "Migrate storage layer",
        yes: true,
        configOverrides: { maxConcurrency: 6, autoApply: false },
      },
    );
    assert.deepEqual(
      parseTroopCommand('"Migrate storage layer" --apply --max-budget 5'),
      {
        kind: "run",
        goal: "Migrate storage layer",
        yes: true,
        configOverrides: { autoApply: true, maxBudgetUsd: 5 },
      },
    );
    assert.deepEqual(parseTroopCommand('run --no-apply "Refactor"'), {
      kind: "run",
      goal: "Refactor",
      yes: false,
      configOverrides: { autoApply: false },
    });

    // Guardrails: single unquoted unknown word, empty quotes, unknown flag, --no-apply on plan
    const typo = parseTroopCommand("stauts");
    assert.equal(typo.kind, "error");
    assert.match(typo.message, /Unknown \/troop subcommand "stauts"/);
    assert.match(typo.message, /\/troop "stauts"/);
    assert.equal(parseTroopCommand('""').kind, "error");
    assert.equal(parseTroopCommand("--unknown foo").kind, "error");
    assert.equal(parseTroopCommand("--concurrency 4").kind, "error");
    assert.equal(parseTroopCommand('plan --no-apply "Goal"').kind, "error");
  });

  it("parses /troop configure subcommands and role model CLI flags", () => {
    assert.deepEqual(parseTroopCommand("configure"), {
      kind: "configure",
      action: "wizard",
    });
    assert.deepEqual(parseTroopCommand("configure wizard"), {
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
    assert.deepEqual(parseTroopCommand("configure set profile thorough --project"), {
      kind: "configure",
      action: "set",
      key: "profile",
      value: "thorough",
      scope: "project",
    });
    assert.deepEqual(
      parseTroopCommand(
        'configure set worktreeSetupCommand "npm ci --offline" --project',
      ),
      {
        kind: "configure",
        action: "set",
        key: "worktreeSetupCommand",
        value: "npm ci --offline",
        scope: "project",
      },
    );
    assert.deepEqual(
      parseTroopCommand("configure unset worker.model --project"),
      {
        kind: "configure",
        action: "unset",
        key: "worker.model",
        scope: "project",
      },
    );
    assert.deepEqual(parseTroopCommand("configure reset"), {
      kind: "configure",
      action: "reset",
      scope: "global",
    });
    assert.deepEqual(parseTroopCommand("configure reset --project"), {
      kind: "configure",
      action: "reset",
      scope: "project",
    });
    assert.equal(parseTroopCommand("configure bogus").kind, "error");
    assert.equal(parseTroopCommand("configure set onlykey").kind, "error");
    assert.equal(parseTroopCommand("configure unset").kind, "error");
    assert.equal(parseTroopCommand("configure show extra").kind, "error");

    // Per-run tool budget flags on plan, run, and default
    assert.deepEqual(
      parseTroopCommand(
        'plan --scout-tool-budget 25/40 --verifier-tool-budget=20 "Bounded run"',
      ),
      {
        kind: "plan",
        goal: "Bounded run",
        configOverrides: {
          scoutToolBudget: { soft: 25, hard: 40 },
          verifierToolBudget: { hard: 20 },
        },
      },
    );
    const runWithUnlimited = parseTroopCommand(
      'run --yes --scout-tool-budget=none --verifier-tool-budget unlimited "Unbounded run"',
    );
    assert.equal(runWithUnlimited.kind, "run");
    if (runWithUnlimited.kind === "run") {
      assert.equal("scoutToolBudget" in runWithUnlimited.configOverrides, true);
      assert.equal(runWithUnlimited.configOverrides.scoutToolBudget, undefined);
      assert.equal(
        "verifierToolBudget" in runWithUnlimited.configOverrides,
        true,
      );
      assert.equal(
        runWithUnlimited.configOverrides.verifierToolBudget,
        undefined,
      );
    }
    assert.equal(
      parseTroopCommand('plan --scout-tool-budget 50/40 "Bad"').kind,
      "error",
    );
    assert.equal(
      parseTroopCommand('plan --verifier-tool-budget 0 "Bad"').kind,
      "error",
    );
    assert.equal(
      parseTroopCommand("plan --scout-tool-budget").kind,
      "error",
    );

    // Per-run --max-budget flag (space, =, none/unlimited, validation)
    assert.deepEqual(
      parseTroopCommand('plan --max-budget 12.5 "Bounded caps"'),
      {
        kind: "plan",
        goal: "Bounded caps",
        configOverrides: {
          maxBudgetUsd: 12.5,
        },
      },
    );
    const runCapsCleared = parseTroopCommand(
      'run --yes --max-budget UNLIMITED "Unbounded caps"',
    );
    assert.equal(runCapsCleared.kind, "run");
    if (runCapsCleared.kind === "run") {
      assert.equal("maxBudgetUsd" in runCapsCleared.configOverrides, true);
      assert.equal(runCapsCleared.configOverrides.maxBudgetUsd, undefined);
    }
    assert.equal(parseTroopCommand('plan --max-budget 0 "Bad"').kind, "error");
    assert.equal(parseTroopCommand('plan --max-budget=-2 "Bad"').kind, "error");
    assert.equal(parseTroopCommand('plan --max-budget= "Bad"').kind, "error");

    // Per-run --subagent-timeout flag (space, =, boundary values, none/unlimited, validation)
    assert.deepEqual(
      parseTroopCommand('plan --subagent-timeout 60000 "Timed run"'),
      {
        kind: "plan",
        goal: "Timed run",
        configOverrides: { subagentTimeoutMs: 60_000 },
      },
    );
    assert.deepEqual(
      parseTroopCommand('run --yes --subagent-timeout=2147483647 "Max timed"'),
      {
        kind: "run",
        goal: "Max timed",
        yes: true,
        explicitYes: true,
        configOverrides: { subagentTimeoutMs: 2_147_483_647 },
      },
    );
    const runTimeoutCleared = parseTroopCommand(
      'run --yes --subagent-timeout=none "Unlimited timeout"',
    );
    assert.equal(runTimeoutCleared.kind, "run");
    if (runTimeoutCleared.kind === "run") {
      assert.equal("subagentTimeoutMs" in runTimeoutCleared.configOverrides, true);
      assert.equal(runTimeoutCleared.configOverrides.subagentTimeoutMs, undefined);
    }
    const planTimeoutUnlimited = parseTroopCommand(
      'plan --subagent-timeout UNLIMITED "Unlimited plan"',
    );
    assert.equal(planTimeoutUnlimited.kind, "plan");
    if (planTimeoutUnlimited.kind === "plan") {
      assert.equal("subagentTimeoutMs" in planTimeoutUnlimited.configOverrides, true);
      assert.equal(planTimeoutUnlimited.configOverrides.subagentTimeoutMs, undefined);
    }
    assert.equal(parseTroopCommand('plan --subagent-timeout 0 "Bad"').kind, "error");
    assert.equal(parseTroopCommand('plan --subagent-timeout -5 "Bad"').kind, "error");
    assert.equal(parseTroopCommand('plan --subagent-timeout=1.5 "Bad"').kind, "error");
    assert.equal(
      parseTroopCommand('plan --subagent-timeout 2147483648 "Bad"').kind,
      "error",
    );
    assert.equal(parseTroopCommand('plan --subagent-timeout= "Bad"').kind, "error");

    // Resume keeps --max-budget and --max-spawns (spawn_ceiling recovery hatch)
    assert.deepEqual(
      parseTroopCommand("resume --max-budget=15.5 --max-spawns=50"),
      { kind: "resume", maxBudgetUsd: 15.5, maxTotalSpawns: 50 },
    );
    assert.deepEqual(
      parseTroopCommand("resume --max-budget none --max-spawns=UNLIMITED"),
      { kind: "resume", maxBudgetUsd: null, maxTotalSpawns: null },
    );
    const resumeClearSpawnsOnly = parseTroopCommand("resume --max-spawns none");
    assert.deepEqual(resumeClearSpawnsOnly, {
      kind: "resume",
      maxTotalSpawns: null,
    });
    assert.equal("maxBudgetUsd" in resumeClearSpawnsOnly, false);
    assert.equal(parseTroopCommand("resume --max-spawns 0").kind, "error");
    assert.equal(parseTroopCommand("resume --max-spawns=").kind, "error");
    assert.equal(parseTroopCommand("resume --max-budget=0").kind, "error");
    assert.equal(parseTroopCommand("resume --max-budget=").kind, "error");

    // Per-run role model flags on plan and run (inline :thinking)
    const planWithModels = parseTroopCommand(
      'plan --scout-model anthropic/claude-opus-4:high --worker-model=ollama/qwen2.5:32b --verifier-model openai/gpt-5:xhigh "Split modules"',
    );
    assert.deepEqual(planWithModels, {
      kind: "plan",
      goal: "Split modules",
      configOverrides: {
        roleModels: {
          "troop-scout": { model: "anthropic/claude-opus-4", thinking: "high" },
          "troop-worker": { model: "ollama/qwen2.5:32b", thinking: undefined },
          "troop-verifier": { model: "openai/gpt-5", thinking: "xhigh" },
        },
      },
    });

    const runWithInherit = parseTroopCommand(
      'run --yes --worker-model inherit "Run clean"',
    );
    assert.deepEqual(runWithInherit, {
      kind: "run",
      goal: "Run clean",
      yes: true,
      explicitYes: true,
      configOverrides: {
        roleModels: {
          "troop-worker": { model: undefined, thinking: undefined },
        },
      },
    });

    assert.equal(parseTroopCommand("plan --scout-model").kind, "error");
    assert.equal(
      parseTroopCommand('run --verifier-model ":high" "goal"').kind,
      "error",
    );
  });
});

describe("Status, widget, contract review & editor formatters", () => {
  it("formats status report with pause hints, tasks, and budget", () => {
    const runningReport = formatStatusReport(makeSnapshot());
    assert.match(runningReport, /20261210-150000-abc123/);
    assert.match(runningReport, /\$0\.42 \/ \$5\.00/);
    assert.match(runningReport, /t1 \[running\]/);
    assert.match(runningReport, /\/troop pause/);

    const pausedReport = formatStatusReport(
      makeSnapshot({
        run: makeRun({
          status: "paused",
          pauseReason: "verifier_escalation",
        }),
      }),
    );
    assert.match(pausedReport, /paused \(verifier_escalation\)/);
    assert.match(pausedReport, /bare \/troop to diagnose & remediate/);

    const integrityReport = formatStatusReport(
      makeSnapshot({
        run: makeRun({
          status: "paused",
          pauseReason: "integrity_error",
        }),
      }),
    );
    assert.match(integrityReport, /paused \(integrity_error\)/);
    assert.match(integrityReport, /ref CAS mismatch/);
    assert.match(integrityReport, /\/troop status --logs/);
    assert.match(integrityReport, /\/troop stop/);

    const reviewReport = formatStatusReport(
      makeSnapshot({
        run: makeRun({ status: "contract_review", contractVersion: 0 }),
        tasks: [],
        draftTaskCount: 4,
      }),
    );
    assert.match(reviewReport, /Draft: 4 task\(s\) awaiting review/);
    assert.doesNotMatch(reviewReport, /Tasks: \(none yet\)/);
    assert.match(reviewReport, /\/troop \(review contracts\)/);
    assert.match(reviewReport, /\/troop approve/);
    assert.match(reviewReport, /\/troop stop/);
    assert.doesNotMatch(reviewReport, /\/troop plan/);

    const reviewNoDraftCountReport = formatStatusReport(
      makeSnapshot({
        run: makeRun({ status: "contract_review", contractVersion: 0 }),
        tasks: [],
      }),
    );
    assert.match(reviewNoDraftCountReport, /Tasks: \(awaiting contract approval\)/);
    assert.doesNotMatch(reviewNoDraftCountReport, /Tasks: \(none yet\)/);

    const unreportedCostReport = formatStatusReport(
      makeSnapshot({
        run: makeRun({
          budget: {
            spawnsUsed: 1,
            inputTokens: 70_000,
            outputTokens: 4_500,
            estimatedCostUsd: 0,
          },
          config: resolveRunConfig({ maxBudgetUsd: 5, maxTotalSpawns: 20 }),
        }),
      }),
    );
    assert.match(unreportedCostReport, /Budget: n\/a \/ \$5\.00/);
    assert.doesNotMatch(unreportedCostReport, /Budget: \$0\.00/);

    const unreportedCostNoCapReport = formatStatusReport(
      makeSnapshot({
        run: makeRun({
          budget: {
            spawnsUsed: 1,
            inputTokens: 500,
            outputTokens: 0,
            estimatedCostUsd: 0,
          },
          config: resolveRunConfig({ maxTotalSpawns: 20 }),
        }),
      }),
    );
    assert.match(unreportedCostNoCapReport, /Budget: n\/a \| Tokens:/);

    const zeroUsageReport = formatStatusReport(
      makeSnapshot({
        run: makeRun({
          budget: {
            spawnsUsed: 0,
            inputTokens: 0,
            outputTokens: 0,
            estimatedCostUsd: 0,
          },
          config: resolveRunConfig({ maxTotalSpawns: 20 }),
        }),
      }),
    );
    assert.match(zeroUsageReport, /Budget: \$0\.00 \| Tokens:/);
    assert.match(zeroUsageReport, /Spawns: 0\/20/);

    // Unlimited maxTotalSpawns omits "/M" in status and widget (no "/undefined" or "/null")
    const unlimitedSpawnsSnap = makeSnapshot({
      run: makeRun({
        budget: {
          spawnsUsed: 7,
          inputTokens: 1200,
          outputTokens: 300,
          estimatedCostUsd: 0.25,
        },
        config: resolveRunConfig({}),
      }),
    });
    const unlimitedSpawnsStatus = formatStatusReport(unlimitedSpawnsSnap);
    assert.match(unlimitedSpawnsStatus, /Spawns: 7$/m);
    assert.equal(unlimitedSpawnsStatus.includes("undefined"), false);
    assert.equal(unlimitedSpawnsStatus.includes("null"), false);

    const unlimitedSpawnsWidget = formatWidgetLines(unlimitedSpawnsSnap);
    assert.match(unlimitedSpawnsWidget[2], /spawns 7 · bb/);
    assert.equal(unlimitedSpawnsWidget[2].includes("undefined"), false);

    const spawnPausedStatus = formatStatusReport(
      makeSnapshot({
        run: makeRun({ status: "paused", pauseReason: "spawn_ceiling" }),
      }),
    );
    assert.match(spawnPausedStatus, /--max-spawns <n\|none>/);
    const budgetPausedStatus = formatStatusReport(
      makeSnapshot({
        run: makeRun({ status: "paused", pauseReason: "budget_exceeded" }),
      }),
    );
    assert.match(budgetPausedStatus, /--max-budget <usd\|none>/);

    const help = formatHelpText();
    assert.match(help, /\/troop "<goal>"/);
    assert.match(help, /\/troop status/);
    assert.match(help, /\/troop diff/);
    assert.match(help, /\/troop undo/);
    assert.match(help, /\/troop stop/);
    assert.match(help, /\/troop configure/);
    assert.match(help, /\/troop help --all/);

    const fullHelp = formatHelpText({ all: true });
    assert.match(fullHelp, /\/troop plan/);
    assert.match(fullHelp, /\/troop approve/);
    assert.match(fullHelp, /--worker-model/);
    assert.match(fullHelp, /--profile <fast\|balanced\|thorough>/);
    assert.match(fullHelp, /Removed:.*add-task/);
    assert.doesNotMatch(fullHelp, /\/troop add-task/);
    assert.doesNotMatch(fullHelp, /\/troop review/);
  });

  it("formats effective config with source badges and untrusted project shell commands notice", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-troop-fmt-"));
    try {
      const homeDir = path.join(tmp, "home");
      const repoRoot = path.join(tmp, "repo");
      fs.mkdirSync(repoRoot, { recursive: true });
      const opts = { homeDir, env: {} };

      saveGlobalConfig(
        {
          profile: "fast",
          maxConcurrency: 6,
          maxBudgetUsd: 10,
          subagentTimeoutMs: 900_000,
          scoutToolBudget: { soft: 25, hard: 40 },
          verifierToolBudget: { hard: 20 },
          roleModels: {
            "troop-worker": { model: "anthropic/claude-sonnet-4", thinking: "high" },
          },
        },
        opts,
      );
      saveProjectConfig(repoRoot, {
        proposalPolicy: "human_gate",
        maxBudgetUsd: null,
        subagentTimeoutMs: null,
        verifierToolBudget: null,
        worktreeSetupCommand: "npm ci --offline",
        finalVerifyCommands: ["npm test"],
      });

      const effective = loadEffectiveConfig(repoRoot, opts);
      const formatted = formatEffectiveConfig(effective);
      assert.match(formatted, /Profile: fast \[global\]/);
      assert.match(
        formatted,
        /implies:.*verifierPolicy off.*finalAdversarialReview false/,
      );
      assert.match(formatted, /worker\.model: anthropic\/claude-sonnet-4:high \[global\]/);
      assert.match(formatted, /maxConcurrency: 6 \[global\]/);
      assert.match(formatted, /maxBudgetUsd: \(unlimited\) \[project\]/);
      assert.match(formatted, /subagentTimeoutMs: \(unlimited\) \[project\]/);
      assert.match(formatted, /scoutToolBudget: 25\/40 \[global\]/);
      assert.match(formatted, /verifierToolBudget: \(unlimited\) \[project\]/);
      assert.equal(formatted.includes("[object Object]"), false);
      assert.match(formatted, /proposalPolicy: human_gate \[project\]/);
      assert.match(formatted, /requireFreshVerifier: false \[profile\]/);
      assert.match(formatted, /scout\.model: \(inherit\) \[default\]/);
      assert.match(formatted, /Untrusted project shell commands/);
      assert.match(formatted, /--trust-project-commands/);
      assert.match(formatted, /npm ci --offline/);
      assert.match(formatted, /npm test/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("formats compact widget lines and returns empty array for null snapshot", () => {
    assert.deepEqual(formatWidgetLines(null), []);

    const runningLines = formatWidgetLines(makeSnapshot());
    assert.equal(runningLines.length, 3);
    assert.match(runningLines[0], /running/);
    assert.match(runningLines[1], /1\/3 done/);
    assert.match(runningLines[2], /spawns 4\/20/);

    const pausedLines = formatWidgetLines(
      makeSnapshot({
        run: makeRun({ status: "paused", pauseReason: "budget_exceeded" }),
      }),
    );
    assert.equal(pausedLines.length, 4);
    assert.match(pausedLines[3], /budget_exceeded/);
  });

  it("formats contract review summary with waves, compact paths, bulleted lists, and recommendation warning", () => {
    const recText = formatContractReviewSummary(makeDraft());
    assert.match(recText, /Swarm recommended/);
    assert.match(recText, /Wave 0:/);
    assert.match(recText, /Wave 1:/);
    assert.match(recText, /skipVerifier/);
    assert.match(recText, /skipPerMergeVerify/);
    assert.match(recText, /\.turbo/);
    assert.match(recText, /Assumptions:\n  - Node 24\+/);
    assert.match(recText, /Risks:\n  - Migration edge case/);
    assert.match(recText, /contracts\.md \(\d+ lines?, \d+ bytes\):/);
    assert.match(recText, /export type Id = string;/);
    // Long contracts.md produces a structured abridged excerpt with headings
    const longMd = Array.from({ length: 12 }, (_, i) => [
      `## Section ${i + 1}`,
      `Line ${i + 1}.1`,
      `Line ${i + 1}.2`,
      `Line ${i + 1}.3`,
      `Line ${i + 1}.4`,
      `Line ${i + 1}.5`,
    ].join("\n")).join("\n\n");
    const longSummary = formatContractReviewSummary(makeDraft({ contractsMarkdown: longMd }));
    assert.match(longSummary, /## Section 1/);
    assert.match(longSummary, /choose \[View full contracts\.md\]/);
    const excerpt = formatContractsExcerpt(longMd, { maxLines: 15, sectionLines: 2 });
    assert.equal(excerpt.abridged, true);
    assert.match(excerpt.text, /## Section 1/);
    assert.match(excerpt.text, /more line/);
    // Wave 0 task should not display a redundant deps label
    const wave0Block = recText.slice(
      recText.indexOf("Wave 0:"),
      recText.indexOf("Wave 1:"),
    );
    assert.doesNotMatch(wave0Block, /deps:/);
    assert.match(recText.slice(recText.indexOf("Wave 1:")), /deps: t0/);

    const warnText = formatContractReviewSummary(
      makeDraft({
        swarmRecommendation: {
          recommended: false,
          rationale: "Only 1 file needs edits",
        },
      }),
    );
    assert.match(warnText, /\[WARNING\] Swarm NOT recommended: Only 1 file needs edits/);

    // Multi-wave DAG + path truncation + capped bullets + unknown/cyclic deps fallback wave
    const complexText = formatContractReviewSummary(
      makeDraft({
        tasks: [
          {
            id: "t0",
            title: "Base schema",
            description: "Base",
            dependsOn: [],
            ownedPaths: [
              "src/schema/a.ts",
              "src/schema/b.ts",
              "src/schema/c.ts",
              "src/schema/d.ts",
              "src/schema/e.ts",
            ],
            acceptanceCriteria: ["Ok"],
          },
          {
            id: "t1",
            title: "Service A",
            description: "A",
            dependsOn: ["t0"],
            ownedPaths: ["src/a.ts", "src/a-helper.ts"],
            acceptanceCriteria: ["Ok"],
          },
          {
            id: "t2",
            title: "Integration",
            description: "Combines t0 and t1",
            dependsOn: ["t0", "t1"],
            ownedPaths: ["src/index.ts"],
            acceptanceCriteria: ["Ok"],
          },
          {
            id: "t-cyc-a",
            title: "Cyclic A",
            description: "Cycle",
            dependsOn: ["t-cyc-b"],
            ownedPaths: ["src/cyc-a.ts"],
            acceptanceCriteria: ["Ok"],
          },
          {
            id: "t-cyc-b",
            title: "Cyclic B",
            description: "Cycle",
            dependsOn: ["t-cyc-a"],
            ownedPaths: ["src/cyc-b.ts"],
            acceptanceCriteria: ["Ok"],
          },
          {
            id: "t-unknown",
            title: "Missing dep",
            description: "Unknown dep",
            dependsOn: ["does-not-exist"],
            ownedPaths: ["src/missing.ts"],
            acceptanceCriteria: ["Ok"],
          },
        ],
        assumptions: ["A1", "A2", "A3", "A4", "A5", "A6", "A7"],
        risks: ["R1", "R2", "R3", "R4", "R5", "R6"],
      }),
    );
    assert.match(complexText, /Wave 0:/);
    assert.match(complexText, /Wave 1:/);
    assert.match(complexText, /Wave 2:/);
    assert.match(complexText, /Wave 3 \(unresolved deps\):/);
    assert.ok(complexText.indexOf("Wave 0:") < complexText.indexOf("Wave 1:"));
    assert.ok(complexText.indexOf("Wave 1:") < complexText.indexOf("Wave 2:"));
    assert.ok(complexText.indexOf("Wave 2:") < complexText.indexOf("Wave 3 (unresolved deps):"));
    // 5 owned paths -> first 2 + (+3 more), remaining paths omitted
    assert.match(complexText, /paths: src\/schema\/a\.ts, src\/schema\/b\.ts \(\+3 more\)/);
    assert.doesNotMatch(complexText, /src\/schema\/e\.ts/);
    // 2 owned paths -> shown in full without (+N more)
    assert.match(complexText, /paths: src\/a\.ts, src\/a-helper\.ts\n/);
    // Bullet caps: 5 shown + (+N more)
    assert.match(complexText, /  - A5\n  \.\.\. \(\+2 more\)/);
    assert.doesNotMatch(complexText, /  - A6/);
    assert.match(complexText, /  - R5\n  \.\.\. \(\+1 more\)/);
    assert.doesNotMatch(complexText, /  - R6/);
  });

  it("parses pure-markdown contracts.md edits without composite HTML-comment codecs", () => {
    const base = makeDraft();
    const unchanged = parseEditedContractsMarkdown(base.contractsMarkdown, base);
    assert.equal(unchanged.ok, true);
    if (unchanged.ok) {
      assert.equal(unchanged.changed, false);
      assert.equal(unchanged.draft, base);
    }

    const modified = parseEditedContractsMarkdown(
      "# Contract\r\n\r\n## Types\r\n```ts\r\nexport type Id = number;\r\n```\r\n",
      base,
    );
    assert.equal(modified.ok, true);
    if (modified.ok) {
      assert.equal(modified.changed, true);
      assert.match(modified.draft.contractsMarkdown, /export type Id = number;/);
      assert.equal(modified.draft.contractsMarkdown.includes("\r"), false);
      assert.deepEqual(modified.draft.tasks, base.tasks);
    }

    const empty = parseEditedContractsMarkdown("   \n\t  ", base);
    assert.equal(empty.ok, false);
    if (!empty.ok) {
      assert.match(empty.error, /cannot be empty/);
    }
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
    const events = new Map<string, (ev: unknown, ctx: ExtensionContext) => unknown>();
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
        ) => Promise<{ content: Array<{ type: string; text: string }>; details?: unknown }>;
      }
    >();
    const sentMessages: Array<{ message: unknown; options?: unknown }> = [];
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
        ) => Promise<{ content: Array<{ type: string; text: string }>; details?: unknown }>;
      }) {
        tools.set(def.name, def);
      },
      sendMessage(message: unknown, options?: unknown) {
        sentMessages.push({ message, options });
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
    return { pi, events, commands, tools, sentMessages, busListeners };
  }

  function makeFakeCtx(opts?: {
    hasUI?: boolean;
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
      cwd: "/tmp/fake-repo",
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

  function makeProposal(overrides?: Partial<ProposedTask>): ProposedTask {
    return {
      id: "p1",
      proposedByTaskId: "t0",
      proposedByAttempt: 1,
      title: "Add helper module",
      description: "Extract shared helper",
      dependsOn: ["t0"],
      blocks: ["t2"],
      ownedPaths: ["src/helper.ts"],
      acceptanceCriteria: ["Helper tests pass"],
      rationale: "Avoid duplicated logic across workers",
      status: "pending",
      ...overrides,
    };
  }

  function makeAmendmentDraft(
    overrides?: Partial<ContractAmendmentDraft>,
  ): ContractAmendmentDraft {
    const amendedContractsMarkdown =
      "# Contract v2\n\n## Types\nexport type Id = number;\n";
    return {
      summary: "Update Id type to number",
      amendedContractsMarkdown,
      contractsUnifiedDiff: computeUnifiedDiff(
        "# Contract v1",
        amendedContractsMarkdown,
      ),
      reconciliationTasks: [
        {
          id: "t-rec-1",
          title: "Migrate callers to numeric Id",
          description: "Update callers",
          dependsOn: ["t0"],
          ownedPaths: ["src/migrate.ts"],
          acceptanceCriteria: ["Compiles cleanly"],
        },
      ],
      staleTaskDispositions: [
        {
          taskId: "t2",
          action: "whitelist",
          rationale: "Does not touch Id type",
        },
      ],
      ...overrides,
    };
  }

  function makeFakeController(
    initialSnap = makeSnapshot(),
    fakeOpts?: {
      draft?: ScoutDraft;
      proposals?: ProposalSpliceDiagnostics[];
      staleTasks?: TaskNode[];
      amendmentDraft?: ContractAmendmentDraft;
      steerError?: Error;
      blackboard?: BlackboardEntry[];
      auditEvents?: TroopEvent[];
    },
  ) {
    let snap = initialSnap;
    let currentDraft: ScoutDraft | undefined = fakeOpts?.draft;
    const calls: Array<{ method: string; args: unknown[] }> = [];
    const proposals: ProposalSpliceDiagnostics[] = [
      ...(fakeOpts?.proposals ?? []),
    ];
    let nextAdmittedIdx = 1;

    const recomputePendingCount = () => {
      const pendingCount = proposals.filter(
        (d) => d.proposal.status === "pending",
      ).length;
      snap = {
        ...snap,
        pendingProposalsCount: pendingCount,
      };
    };

    const ctrl: TroopControllerLike = {
      getDraft() {
        return currentDraft;
      },
      async rescout(feedback) {
        calls.push({ method: "rescout", args: [feedback] });
        currentDraft = makeDraft({
          contractsMarkdown: `# Revised for: ${feedback}`,
        });
        return currentDraft;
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
        snap = {
          ...snap,
          run: { ...snap.run, status: "completed" },
        };
        return snap.run;
      },
      async pause(opts) {
        calls.push({ method: "pause", args: [opts] });
        snap = {
          ...snap,
          run: { ...snap.run, status: "paused", pauseReason: opts?.reason ?? "user" },
        };
      },
      async resume(opts) {
        calls.push({ method: "resume", args: [opts] });
        snap = {
          ...snap,
          run: { ...snap.run, status: "running", pauseReason: undefined },
        };
      },
      async retryTask(taskId) {
        calls.push({ method: "retryTask", args: [taskId] });
      },
      async skipTask(taskId, opts) {
        calls.push({ method: "skipTask", args: [taskId, opts] });
      },
      async addTask(input) {
        calls.push({ method: "addTask", args: [input] });
        return makeTask({ id: input.id ?? "t99", title: input.title, status: "pending" });
      },
      async diagnose() {
        calls.push({ method: "diagnose", args: [] });
        return makeDraft();
      },
      async applyDiagnosis(draft, opts) {
        calls.push({ method: "applyDiagnosis", args: [draft, opts] });
        return [makeTask({ id: "t-fix", title: "Fix" })];
      },
      listProposals(status) {
        calls.push({ method: "listProposals", args: [status] });
        return status
          ? proposals.filter((d) => d.proposal.status === status)
          : [...proposals];
      },
      async approveProposal(proposalId, opts) {
        calls.push({ method: "approveProposal", args: [proposalId, opts] });
        const diag = proposals.find((d) => d.proposal.id === proposalId);
        if (!diag) {
          throw new Error(`Unknown proposal "${proposalId}"`);
        }
        const taskId = `p-task-${nextAdmittedIdx++}`;
        diag.proposal = {
          ...diag.proposal,
          status: "approved",
          admittedTaskId: taskId,
          dependsOn: opts?.dependsOn ?? diag.proposal.dependsOn,
          blocks: opts?.blocks ?? diag.proposal.blocks,
          ownedPaths: opts?.ownedPaths ?? diag.proposal.ownedPaths,
        };
        const task = makeTask({
          id: taskId,
          title: diag.proposal.title,
          status: "ready",
          dependsOn: diag.proposal.dependsOn,
          ownedPaths: diag.proposal.ownedPaths,
        });
        recomputePendingCount();
        return { proposal: diag.proposal, task };
      },
      async rejectProposal(proposalId, reason) {
        calls.push({ method: "rejectProposal", args: [proposalId, reason] });
        const diag = proposals.find((d) => d.proposal.id === proposalId);
        if (!diag) {
          throw new Error(`Unknown proposal "${proposalId}"`);
        }
        diag.proposal = {
          ...diag.proposal,
          status: "rejected",
          rejectionReason: reason ?? "Rejected by operator",
        };
        recomputePendingCount();
        return diag.proposal;
      },
      listStaleTasksForAmendment() {
        calls.push({ method: "listStaleTasksForAmendment", args: [] });
        if (fakeOpts?.staleTasks) {
          return [...fakeOpts.staleTasks];
        }
        return snap.tasks.filter(
          (t) =>
            t.status === "queued_for_merge" ||
            (t.status === "ready" && t.leaseHeld),
        );
      },
      async draftAmendment(feedback) {
        calls.push({ method: "draftAmendment", args: [feedback] });
        const base = fakeOpts?.amendmentDraft ?? makeAmendmentDraft();
        if (feedback) {
          return {
            ...base,
            summary: `${base.summary} (${feedback})`,
          };
        }
        return base;
      },
      async applyAmendment(draft, opts) {
        calls.push({ method: "applyAmendment", args: [draft, opts] });
        const stale = ctrl.listStaleTasksForAmendment().map((t) => t.id);
        const whitelistedTaskIds = [...(opts?.whitelistedTaskIds ?? [])];
        const wlSet = new Set(whitelistedTaskIds);
        const resetTaskIds = stale.filter((id) => !wlSet.has(id));
        const nextVersion = snap.run.contractVersion + 1;
        snap = {
          ...snap,
          run: {
            ...snap.run,
            contractVersion: nextVersion,
            contractSha256: `sha-v${nextVersion}`,
          },
          contractsMarkdown: draft.amendedContractsMarkdown,
          pendingContractBlockersCount: 0,
        };
        const addedTasks = draft.reconciliationTasks.map((t) =>
          makeTask({
            id: t.id,
            title: t.title,
            status: "pending",
            dependsOn: t.dependsOn,
            ownedPaths: t.ownedPaths,
          }),
        );
        const result: ApplyAmendmentResult = {
          run: snap.run,
          addedTasks,
          whitelistedTaskIds,
          resetTaskIds,
          resolvedBlockersCount: 1,
        };
        return result;
      },
      async steerTask(taskId, message) {
        calls.push({ method: "steerTask", args: [taskId, message] });
        if (fakeOpts?.steerError) {
          throw fakeOpts.steerError;
        }
      },
      async diff(taskId) {
        calls.push({ method: "diff", args: [taskId] });
        return {
          stat: "1 file changed",
          patch: "+export const ok = true;",
          truncated: false,
        };
      },
      async apply(mode, branchName) {
        calls.push({ method: "apply", args: [mode, branchName] });
        return { ok: true, mode, headSha: "abcdef1234567890", branchName };
      },
      async failRun(reason) {
        calls.push({ method: "failRun", args: [reason] });
        snap = { ...snap, run: { ...snap.run, status: "failed" } };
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
        const task = snap.tasks.find((t) => t.id === taskId);
        if (!task) {
          throw new Error(`Unknown task "${taskId}"`);
        }
        const activeActivity = snap.activeWorkerActivities?.[taskId];
        return {
          runId: snap.run.id,
          task,
          blackboard: (fakeOpts?.blackboard ?? []).filter(
            (e) => e.taskId === taskId,
          ),
          proposals: proposals
            .map((d) => d.proposal)
            .filter((p) => p.proposedByTaskId === taskId),
          ...(activeActivity ? { activeActivity } : {}),
        };
      },
      getRecentAuditEvents(limit = 20): TroopEvent[] {
        calls.push({ method: "getRecentAuditEvents", args: [limit] });
        const events = fakeOpts?.auditEvents ?? [];
        const safeLimit = Math.min(200, Math.max(1, Math.floor(limit)));
        return events.slice(-safeLimit);
      },
      getLastDiagnostic() {
        return snap.lastDiagnostic;
      },
      async shutdown() {
        calls.push({ method: "shutdown", args: [] });
      },
    };

    return { ctrl, calls };
  }

  it("exits immediately when PI_SUBAGENT_CHILD=1 without registering commands or hooks", () => {
    process.env.PI_SUBAGENT_CHILD = "1";
    const { pi, events, commands } = makeFakePi();
    createPiTroopExtension()(pi);
    assert.equal(commands.size, 0);
    assert.equal(events.size, 0);
  });

  it("handles session_start reconciliation, widget updates, operational commands, and session_shutdown cleanup", async () => {
    delete process.env.PI_SUBAGENT_CHILD;
    const { pi, events, commands } = makeFakePi();
    const { ctrl, calls } = makeFakeController(
      makeSnapshot({
        run: makeRun({ status: "paused", pauseReason: "recovered" }),
      }),
    );
    let rolesDisposed = 0;

    const deps: Partial<PiTroopExtensionDeps> = {
      resolveRepoRoot: () => "/tmp/fake-repo",
      registerRoles: () => ({
        ok: true,
        dispose() {
          rolesDisposed++;
        },
      }),
      createFleetPublisher: (sid) => new FleetRunsPublisher(sid),
      createRunner: () => new FakeRunnerAdapter(),
      openActive: async () => ctrl,
    };

    createPiTroopExtension(deps)(pi);
    assert.ok(commands.has("troop"));

    // Completions expose slimmed primary subcommands
    const troopCmd = commands.get("troop")!;
    const stComps = troopCmd.getArgumentCompletions?.("st") as Array<{ value: string }>;
    assert.deepEqual(
      stComps.map((c) => c.value).sort(),
      ["status", "stop"],
    );
    const allComps = troopCmd.getArgumentCompletions?.("") as Array<{ value: string }>;
    assert.deepEqual(
      allComps.map((c) => c.value).sort(),
      ["configure", "diff", "help", "status", "stop", "undo"],
    );
    assert.equal(troopCmd.getArgumentCompletions?.("resume --"), null);

    // session_start reconciles active run and sets widget
    const { ctx, notifications, widgets, statuses } = makeFakeCtx({
      confirms: [true, true],
    });
    await events.get("session_start")?.({ type: "session_start", reason: "startup" }, ctx);
    assert.ok(
      widgets.some(
        (w) =>
          w.key === "pi-troop" &&
          typeof w.content === "function" &&
          w.options?.placement === "belowEditor",
      ),
    );
    assert.ok(notifications.some((n) => /Recovered pi-troop run/.test(n.message)));

    // Commands
    await troopCmd.handler("help", ctx);
    assert.ok(notifications.some((n) => /\/troop "<goal>"/.test(n.message)));

    await troopCmd.handler("status", ctx);
    assert.ok(notifications.some((n) => /Refactor storage layer/.test(n.message)));

    await troopCmd.handler("resume --max-budget 10 --max-spawns 40", ctx);
    await troopCmd.handler("resume --max-budget=none --max-spawns unlimited", ctx);
    const resumeCalls = calls.filter((c) => c.method === "resume");
    assert.deepEqual(resumeCalls[0]?.args[0], {
      maxBudgetUsd: 10,
      maxTotalSpawns: 40,
    });
    assert.deepEqual(resumeCalls[1]?.args[0], {
      maxBudgetUsd: null,
      maxTotalSpawns: null,
    });
    await troopCmd.handler("pause --stop-active", ctx);
    await troopCmd.handler("diff", ctx);
    await troopCmd.handler("apply ff", ctx);
    await troopCmd.handler("clean --delete-branches", ctx);

    // Removed Option A commands return helpful error notifications and never invoke the controller
    await troopCmd.handler("retry t1", ctx);
    await troopCmd.handler("fail manual stop", ctx);
    assert.ok(
      notifications.some(
        (n) => n.type === "error" && /\/troop retry was removed/.test(n.message),
      ),
    );
    assert.ok(
      notifications.some(
        (n) => n.type === "error" && /\/troop fail was removed.*\/troop stop/.test(n.message),
      ),
    );

    const methods = calls.map((c) => c.method);
    assert.ok(methods.includes("resume"));
    assert.ok(methods.includes("pause"));
    assert.ok(methods.includes("diff"));
    assert.ok(methods.includes("apply"));
    assert.ok(methods.includes("clean"));
    assert.equal(methods.includes("retryTask"), false);
    assert.equal(methods.includes("failRun"), false);

    // session_shutdown disposes roles and clears widget/status
    await events.get("session_shutdown")?.({ type: "session_shutdown", reason: "quit" }, ctx);
    assert.equal(rolesDisposed, 1);
    assert.equal(widgets[widgets.length - 1].content, undefined);
    assert.equal(statuses[statuses.length - 1].text, undefined);
  });

  it("drives interactive contract_review (edit, re-scout, approve) and single-agent exit", async () => {
    delete process.env.PI_SUBAGENT_CHILD;
    const { pi, commands } = makeFakePi();
    const { ctrl, calls } = makeFakeController(
      makeSnapshot({ run: makeRun({ status: "contract_review" }) }),
    );
    let nextDraft = makeDraft({
      swarmRecommendation: { recommended: false, rationale: "Too small" },
    });

    const deps: Partial<PiTroopExtensionDeps> = {
      resolveRepoRoot: () => "/tmp/fake-repo",
      registerRoles: () => ({ ok: true, dispose() {} }),
      createFleetPublisher: (sid) => new FleetRunsPublisher(sid),
      createRunner: () => new FakeRunnerAdapter(),
      openActive: async () => null,
      startScout: async () => ({ controller: ctrl, draft: nextDraft }),
    };

    createPiTroopExtension(deps)(pi);
    const troopCmd = commands.get("troop")!;

    // 1. Single-agent exit when swarm is not recommended
    const ctx1 = makeFakeCtx({
      selects: ["Run single-agent instead (Recommended)"],
    });
    await troopCmd.handler("plan Small tweak", ctx1.ctx);
    assert.equal(ctx1.selectCalls[0]?.options[0], "Run single-agent instead (Recommended)");
    assert.ok(calls.some((c) => c.method === "abort"));
    assert.ok(calls.some((c) => c.method === "clean"));
    assert.ok(
      ctx1.notifications.some((n) => /single-agent path selected/.test(n.message)),
    );

    // 2. Interactive view full -> edit raw markdown -> revise -> approve on /troop run
    nextDraft = makeDraft();
    const ctx2 = makeFakeCtx({
      selects: [
        "View full contracts.md",
        "Edit contracts.md in $EDITOR",
        "Revise with feedback",
        "Approve & run",
      ],
      editors: ["# Edited Contract"],
      inputs: ["Split t1 further"],
    });
    await troopCmd.handler("run Big refactor", ctx2.ctx);
    // Interactive /troop run returns without blocking; let detached settlement complete.
    await new Promise((r) => setImmediate(r));
    assert.equal(ctx2.editorCalls[0]?.prefill, nextDraft.contractsMarkdown);
    assert.ok(
      ctx2.notifications.some((n) => /contracts\.md \(full\):/.test(n.message)),
    );
    assert.ok(calls.some((c) => c.method === "rescout"));
    assert.ok(calls.some((c) => c.method === "approveAndFreeze"));
    assert.ok(calls.some((c) => c.method === "waitUntilSettled"));

    // 3. Headless /troop run --yes cleanly shuts down prior completed controller and auto-approves without UI prompts
    const callsBeforeHeadless = calls.length;
    const ctx3 = makeFakeCtx({ hasUI: false });
    await troopCmd.handler("run --yes Headless refactor", ctx3.ctx);
    const headlessMethods = calls.slice(callsBeforeHeadless).map((c) => c.method);
    assert.deepEqual(headlessMethods, [
      "shutdown",
      "approveAndFreeze",
      "waitUntilSettled",
      "apply",
      "clean",
    ]);
  });

  it("handles /troop status cleanly when no active run exists", async () => {
    delete process.env.PI_SUBAGENT_CHILD;
    const { pi, commands } = makeFakePi();
    const deps: Partial<PiTroopExtensionDeps> = {
      resolveRepoRoot: () => "/tmp/fake-repo",
      registerRoles: () => ({ ok: true, dispose() {} }),
      createFleetPublisher: (sid) => new FleetRunsPublisher(sid),
      createRunner: () => new FakeRunnerAdapter(),
      openActive: async () => null,
      openLatestRun: async () => null,
    };
    createPiTroopExtension(deps)(pi);

    const { ctx, notifications } = makeFakeCtx();
    await commands.get("troop")!.handler("status", ctx);
    assert.ok(notifications.some((n) => /No pi-troop runs found/.test(n.message)));
  });

  it("supports terminal runs for status/diff/apply/clean, interactive --yes, registerRoles retry, and review-loop validation recovery", async () => {
    delete process.env.PI_SUBAGENT_CHILD;

    // 1. Terminal run fallback via openLatestRun (e.g. after /troop abort or reload on completed run)
    const { pi: pi1, commands: cmds1 } = makeFakePi();
    const { ctrl: completedCtrl, calls: completedCalls } = makeFakeController(
      makeSnapshot({ run: makeRun({ status: "completed" }) }),
    );
    createPiTroopExtension({
      resolveRepoRoot: () => "/tmp/fake-repo",
      registerRoles: () => ({ ok: true, dispose() {} }),
      createFleetPublisher: (sid) => new FleetRunsPublisher(sid),
      createRunner: () => new FakeRunnerAdapter(),
      openActive: async () => null,
      openLatestRun: async () => completedCtrl,
    })(pi1);

    const c1 = makeFakeCtx({ hasUI: true });
    // resume must NOT open a terminal run
    await cmds1.get("troop")!.handler("resume", c1.ctx);
    assert.ok(c1.notifications.some((n) => /No active pi-troop run/.test(n.message)));
    // status, diff, apply, clean DO open the latest terminal run
    await cmds1.get("troop")!.handler("status", c1.ctx);
    await cmds1.get("troop")!.handler("diff", c1.ctx);
    await cmds1.get("troop")!.handler("apply ff", c1.ctx);
    await cmds1.get("troop")!.handler("clean --delete-branches", c1.ctx);
    assert.deepEqual(
      completedCalls.map((c) => c.method),
      ["diff", "apply", "clean", "shutdown"],
    );

    // 2. Interactive /troop run --yes skips select prompts AND retries registerRoles after initial failure
    const { pi: pi2, events: ev2, commands: cmds2 } = makeFakePi();
    const { ctrl: yesCtrl, calls: yesCalls } = makeFakeController(
      makeSnapshot({ run: makeRun({ status: "contract_review" }) }),
    );
    let regAttempts = 0;
    createPiTroopExtension({
      resolveRepoRoot: () => "/tmp/fake-repo",
      registerRoles: () => {
        regAttempts++;
        if (regAttempts === 1) {
          return { ok: false, dispose() {}, error: new Error("pi-subagents not ready yet") };
        }
        return { ok: true, dispose() {} };
      },
      createFleetPublisher: (sid) => new FleetRunsPublisher(sid),
      createRunner: () => new FakeRunnerAdapter(),
      openActive: async () => null,
      openLatestRun: async () => null,
      startScout: async () => ({ controller: yesCtrl, draft: makeDraft() }),
    })(pi2);

    const c2 = makeFakeCtx({ hasUI: true });
    // Override select to fail if called (proves --yes bypasses prompts even with hasUI: true)
    c2.ctx.ui.select = async () => {
      throw new Error("select should not be called with --yes");
    };
    await ev2.get("session_start")?.({ type: "session_start", reason: "startup" }, c2.ctx);
    assert.equal(regAttempts, 1);
    await cmds2.get("troop")!.handler("run --yes Interactive auto-approve", c2.ctx);
    await new Promise((r) => setImmediate(r));
    assert.equal(regAttempts, 2);
    assert.deepEqual(
      yesCalls.map((c) => c.method),
      ["approveAndFreeze", "waitUntilSettled", "apply", "clean"],
    );

    // 3. Validation error in approveAndFreeze keeps user in review loop so they can edit & retry
    const { pi: pi3, commands: cmds3 } = makeFakePi();
    const { ctrl: retryCtrl } = makeFakeController(
      makeSnapshot({ run: makeRun({ status: "contract_review" }) }),
    );
    let freezeAttempts = 0;
    const origFreeze = retryCtrl.approveAndFreeze.bind(retryCtrl);
    retryCtrl.approveAndFreeze = async (draft, overrides) => {
      freezeAttempts++;
      if (freezeAttempts === 1) {
        throw new Error("Task dependency cycle detected");
      }
      return origFreeze(draft, overrides);
    };
    createPiTroopExtension({
      resolveRepoRoot: () => "/tmp/fake-repo",
      registerRoles: () => ({ ok: true, dispose() {} }),
      createFleetPublisher: (sid) => new FleetRunsPublisher(sid),
      createRunner: () => new FakeRunnerAdapter(),
      openActive: async () => null,
      openLatestRun: async () => null,
      startScout: async () => ({ controller: retryCtrl, draft: makeDraft() }),
    })(pi3);

    const c3 = makeFakeCtx({
      hasUI: true,
      selects: [
        "Approve & run",
        "Edit contracts.md in $EDITOR",
        "Approve & run",
      ],
      editors: ["# Fixed Contract"],
    });
    await cmds3.get("troop")!.handler("plan Recover from bad edit", c3.ctx);
    assert.equal(freezeAttempts, 2);
    assert.ok(
      c3.notifications.some((n) => /Contract validation failed: Task dependency cycle/.test(n.message)),
    );
    assert.equal(retryCtrl.getSnapshot().run.status, "running");
  });

  it("runs /troop \"<goal>\" straight through with auto-apply, supports --no-apply, and falls back safely on apply failure", async () => {
    delete process.env.PI_SUBAGENT_CHILD;

    // 1. Default /troop "<goal>" skips contract prompts, auto-applies via ff, and cleans up branches/worktrees
    const { pi: pi1, commands: cmds1 } = makeFakePi();
    const { ctrl: okCtrl, calls: okCalls } = makeFakeController(
      makeSnapshot({ run: makeRun({ status: "contract_review" }) }),
    );
    let capturedGoal = "";
    createPiTroopExtension({
      resolveRepoRoot: () => "/tmp/fake-repo",
      registerRoles: () => ({ ok: true, dispose() {} }),
      createFleetPublisher: (sid) => new FleetRunsPublisher(sid),
      createRunner: () => new FakeRunnerAdapter(),
      openActive: async () => null,
      openLatestRun: async () => null,
      startScout: async (goal) => {
        capturedGoal = goal;
        return { controller: okCtrl, draft: makeDraft() };
      },
    })(pi1);

    const c1 = makeFakeCtx({ hasUI: true });
    c1.ctx.ui.select = async () => {
      throw new Error("select should not be called for /troop \"<goal>\"");
    };
    await cmds1.get("troop")!.handler('"Migrate storage layer to async API"', c1.ctx);
    await new Promise((r) => setImmediate(r));
    assert.equal(capturedGoal, "Migrate storage layer to async API");
    assert.deepEqual(
      okCalls.map((c) => c.method),
      ["approveAndFreeze", "waitUntilSettled", "apply", "clean"],
    );
    assert.deepEqual(okCalls[2].args, ["auto", undefined]);
    assert.deepEqual(okCalls[3].args, [{ deleteBranches: true }]);
    assert.ok(
      c1.notifications.some(
        (n) =>
          n.type === "info" &&
          /Applied swarm changes to your current branch/.test(n.message) &&
          /git diff /.test(n.message),
      ),
    );

    // 2. Dirty working tree / failed auto-apply keeps integration branch intact (no clean call) and warns clearly
    const { pi: pi2, commands: cmds2 } = makeFakePi();
    const { ctrl: dirtyCtrl, calls: dirtyCalls } = makeFakeController(
      makeSnapshot({ run: makeRun({ status: "contract_review" }) }),
    );
    dirtyCtrl.apply = async (mode, branchName) => {
      dirtyCalls.push({ method: "apply", args: [mode, branchName] });
      return {
        ok: false,
        mode,
        error: "Working tree is dirty; commit or stash changes",
      };
    };
    createPiTroopExtension({
      resolveRepoRoot: () => "/tmp/fake-repo",
      registerRoles: () => ({ ok: true, dispose() {} }),
      createFleetPublisher: (sid) => new FleetRunsPublisher(sid),
      createRunner: () => new FakeRunnerAdapter(),
      openActive: async () => null,
      openLatestRun: async () => null,
      startScout: async () => ({ controller: dirtyCtrl, draft: makeDraft() }),
    })(pi2);

    const c2 = makeFakeCtx({ hasUI: true });
    await cmds2.get("troop")!.handler('"Refactor cache layer"', c2.ctx);
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(
      dirtyCalls.map((c) => c.method),
      ["approveAndFreeze", "waitUntilSettled", "apply"],
    );
    assert.ok(
      c2.notifications.some(
        (n) =>
          n.type === "warning" &&
          /could not auto-apply/.test(n.message) &&
          /\/troop diff/.test(n.message) &&
          /\/troop apply/.test(n.message),
      ),
    );

    // 3. --no-apply skips auto-apply and cleanup
    const { pi: pi3, commands: cmds3 } = makeFakePi();
    const { ctrl: noApplyCtrl, calls: noApplyCalls } = makeFakeController(
      makeSnapshot({ run: makeRun({ status: "contract_review" }) }),
    );
    createPiTroopExtension({
      resolveRepoRoot: () => "/tmp/fake-repo",
      registerRoles: () => ({ ok: true, dispose() {} }),
      createFleetPublisher: (sid) => new FleetRunsPublisher(sid),
      createRunner: () => new FakeRunnerAdapter(),
      openActive: async () => null,
      openLatestRun: async () => null,
      startScout: async () => ({ controller: noApplyCtrl, draft: makeDraft() }),
    })(pi3);

    const c3 = makeFakeCtx({ hasUI: true });
    await cmds3.get("troop")!.handler('--no-apply "Keep on integration branch"', c3.ctx);
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(
      noApplyCalls.map((c) => c.method),
      ["approveAndFreeze", "waitUntilSettled"],
    );

    // 4. Paused/failed run never auto-applies
    const { pi: pi4, commands: cmds4 } = makeFakePi();
    const { ctrl: pausedCtrl, calls: pausedCalls } = makeFakeController(
      makeSnapshot({ run: makeRun({ status: "contract_review" }) }),
    );
    pausedCtrl.waitUntilSettled = async () => {
      pausedCalls.push({ method: "waitUntilSettled", args: [] });
      await pausedCtrl.pause({ reason: "task_failed" });
      return pausedCtrl.getSnapshot().run;
    };
    createPiTroopExtension({
      resolveRepoRoot: () => "/tmp/fake-repo",
      registerRoles: () => ({ ok: true, dispose() {} }),
      createFleetPublisher: (sid) => new FleetRunsPublisher(sid),
      createRunner: () => new FakeRunnerAdapter(),
      openActive: async () => null,
      openLatestRun: async () => null,
      startScout: async () => ({ controller: pausedCtrl, draft: makeDraft() }),
    })(pi4);

    const c4 = makeFakeCtx({ hasUI: true });
    await cmds4.get("troop")!.handler('"Partially failing run"', c4.ctx);
    assert.ok(!pausedCalls.some((c) => c.method === "apply"));
    assert.ok(!pausedCalls.some((c) => c.method === "clean"));
  });

  it("retries registerRoles on subagents:rpc:v1:ready and unsubscribes on session_shutdown", async () => {
    delete process.env.PI_SUBAGENT_CHILD;
    const { pi, events, commands, busListeners } = makeFakePi();
    let regAttempts = 0;
    let runnerIsAvailable: (() => boolean) | undefined;

    createPiTroopExtension({
      resolveRepoRoot: () => "/tmp/fake-repo",
      registerRoles: () => {
        regAttempts++;
        if (regAttempts === 1) {
          return {
            ok: false,
            dispose() {},
            error: new Error("pi-subagents not loaded yet"),
          };
        }
        return { ok: true, dispose() {} };
      },
      createFleetPublisher: (sid) => new FleetRunsPublisher(sid),
      createRunner: (_pi, opts) => {
        runnerIsAvailable = opts.isAvailable;
        return new FakeRunnerAdapter();
      },
      openActive: async () => null,
      openLatestRun: async () => null,
    })(pi);

    assert.equal(busListeners.get(SUBAGENT_RPC_READY_EVENT)?.size, 1);

    const { ctx } = makeFakeCtx();
    await events.get("session_start")?.({ type: "session_start", reason: "startup" }, ctx);
    assert.equal(regAttempts, 1);
    assert.equal(runnerIsAvailable?.(), false);

    // pi-subagents finishes loading and emits subagents:rpc:v1:ready
    pi.events.emit(SUBAGENT_RPC_READY_EVENT, { version: 1 });
    assert.equal(regAttempts, 2);
    assert.equal(runnerIsAvailable?.(), true);

    // Subsequent ready events are a no-op once roles are registered
    pi.events.emit(SUBAGENT_RPC_READY_EVENT, { version: 1 });
    assert.equal(regAttempts, 2);

    // Completions expose slimmed primary commands (st -> status, stop; un -> undo)
    const troopCmd = commands.get("troop")!;
    const stComp = troopCmd.getArgumentCompletions?.("st") as Array<{ value: string }>;
    assert.deepEqual(stComp.map((c) => c.value).sort(), ["status", "stop"]);
    const unComp = troopCmd.getArgumentCompletions?.("un") as Array<{ value: string }>;
    assert.deepEqual(unComp.map((c) => c.value), ["undo"]);

    // session_shutdown unsubscribes ready listener cleanly
    await events.get("session_shutdown")?.({ type: "session_shutdown", reason: "quit" }, ctx);
    assert.equal(busListeners.get(SUBAGENT_RPC_READY_EVENT)?.size ?? 0, 0);
  });

  it("forwards --profile and --proposal-policy, auto-selects rpc_detached when suppressNotify is supported, and gates interactive thorough runs", async () => {
    delete process.env.PI_SUBAGENT_CHILD;
    const { pi, commands } = makeFakePi();
    const capturedConfigs: Array<Partial<RunConfig> | undefined> = [];
    const { ctrl } = makeFakeController(
      makeSnapshot({ run: makeRun({ status: "contract_review" }) }),
    );
    const runner = Object.assign(new FakeRunnerAdapter(), {
      supportsRpcSuppressNotify: () => true,
    });

    createPiTroopExtension({
      resolveRepoRoot: () => "/tmp/fake-repo",
      registerRoles: () => ({ ok: true, dispose() {} }),
      createFleetPublisher: (sid) => new FleetRunsPublisher(sid),
      createRunner: () => runner,
      openActive: async () => null,
      openLatestRun: async () => null,
      startScout: async (_goal, opts) => {
        capturedConfigs.push(opts.config);
        return { controller: ctrl, draft: makeDraft() };
      },
    })(pi);

    const troopCmd = commands.get("troop")!;

    // Retired --worker-mode flag returns a helpful error without starting scout
    const cRetired = makeFakeCtx({ hasUI: false });
    await troopCmd.handler(
      'plan --worker-mode rpc_detached "Retired flag"',
      cRetired.ctx,
    );
    assert.equal(capturedConfigs.length, 0);
    assert.ok(
      cRetired.notifications.some(
        (n) => n.type === "error" && /--worker-mode was retired/.test(n.message),
      ),
    );

    // 1. --profile fast expands preset + auto-selects rpc_detached from runner capability
    const c1 = makeFakeCtx({ selects: ["Approve & run"] });
    await troopCmd.handler(
      'plan --profile fast --proposal-policy human_gate "Split service"',
      c1.ctx,
    );
    assert.equal(capturedConfigs[0]?.profile, "fast");
    assert.equal(capturedConfigs[0]?.proposalPolicy, "human_gate"); // explicit CLI wins over fast preset
    assert.equal(capturedConfigs[0]?.requireFreshVerifier, false); // from fast preset
    assert.equal(capturedConfigs[0]?.maxAutoRemediations, 1);
    assert.equal(capturedConfigs[0]?.workerExecutionMode, "rpc_detached");
    assert.equal(capturedConfigs[0]?.roleModels?.["troop-worker"]?.thinking, "low");

    // 2. Interactive /troop "<goal>" --profile thorough triggers contract review gate (planByDefault)
    await ctrl.failRun("reset");
    const cThorough = makeFakeCtx({ hasUI: true, selects: ["Approve & run"] });
    await troopCmd.handler('"Careful change" --profile thorough', cThorough.ctx);
    await new Promise((r) => setImmediate(r));
    assert.equal(cThorough.selectCalls.length, 1);
    assert.equal(capturedConfigs[1]?.profile, "thorough");
    assert.equal(capturedConfigs[1]?.proposalPolicy, "human_gate");
    assert.equal(capturedConfigs[1]?.roleModels?.["troop-scout"]?.thinking, "high");

    // 3. Explicit --yes suppresses the thorough profile's interactive plan gate
    await ctrl.failRun("reset");
    const cThoroughYes = makeFakeCtx({ hasUI: true });
    cThoroughYes.ctx.ui.select = async () => {
      throw new Error("select should not be called when --yes is passed explicitly");
    };
    await troopCmd.handler(
      '--profile=thorough --yes "Skip gate explicitly"',
      cThoroughYes.ctx,
    );
    await new Promise((r) => setImmediate(r));
    assert.equal(capturedConfigs[2]?.profile, "thorough");
  });

  it("routes proposal review, contract amendment, budget recovery, and integrity_error cleanly through bare /troop hub", async () => {
    delete process.env.PI_SUBAGENT_CHILD;

    // 1. Bare /troop hub reviews proposals live while running and auto-resumes when paused
    {
      const p3 = makeProposal({ id: "p3", title: "Split parser", blocks: ["t4"] });
      const p4 = makeProposal({ id: "p4", title: "Docs cleanup", blocks: [] });
      const { pi, commands } = makeFakePi();
      const { ctrl, calls } = makeFakeController(
        makeSnapshot({
          run: makeRun({ status: "running" }),
          pendingProposalsCount: 2,
        }),
        {
          proposals: [
            {
              proposal: p3,
              spliceableBlocks: [],
              nonSpliceableBlocks: [{ taskId: "t4", status: "running", leaseHeld: true }],
            },
            { proposal: p4, spliceableBlocks: [], nonSpliceableBlocks: [] },
          ],
        },
      );
      createPiTroopExtension({
        resolveRepoRoot: () => "/tmp/fake-repo",
        registerRoles: () => ({ ok: true, dispose() {} }),
        createFleetPublisher: (sid) => new FleetRunsPublisher(sid),
        createRunner: () => new FakeRunnerAdapter(),
        openActive: async () => ctrl,
      })(pi);

      const troopCmd = commands.get("troop")!;
      // Removed /troop proposals, /troop amend, /troop steer return helpful error messages
      const cRemoved = makeFakeCtx();
      await troopCmd.handler("proposals", cRemoved.ctx);
      await troopCmd.handler("amend", cRemoved.ctx);
      await troopCmd.handler("steer t1 Focus", cRemoved.ctx);
      assert.equal(cRemoved.notifications.filter((n) => n.type === "error").length, 3);
      assert.ok(cRemoved.notifications.some((n) => /\/troop proposals was removed/.test(n.message)));
      assert.ok(cRemoved.notifications.some((n) => /\/troop amend was removed/.test(n.message)));
      assert.ok(cRemoved.notifications.some((n) => /\/troop steer was removed/.test(n.message)));

      // Live running -> bare /troop -> Review proposals -> approve p3 -> Done
      const cLive = makeFakeCtx({
        selects: ["Review proposals", "Approve p3: Split parser", "Done"],
        inputs: [""],
      });
      await troopCmd.handler("", cLive.ctx);
      const p3Approve = calls.find((c) => c.method === "approveProposal" && c.args[0] === "p3");
      assert.deepEqual(p3Approve?.args, ["p3", { blocks: [] }]);

      // Paused (proposal_review) -> bare /troop -> Review proposals -> reject last pending p4 -> auto-resumes
      await ctrl.pause({ reason: "proposal_review" });
      const cPaused = makeFakeCtx({
        selects: ["Review proposals", "Reject p4: Docs cleanup"],
        inputs: ["Defer to follow-up PR"],
      });
      await troopCmd.handler("", cPaused.ctx);
      const p4Reject = calls.find((c) => c.method === "rejectProposal" && c.args[0] === "p4");
      assert.deepEqual(p4Reject?.args, ["p4", "Defer to follow-up PR"]);
      assert.ok(calls.some((c) => c.method === "resume"));
    }

    // 2. Bare /troop hub drives contract amendment review (edit, re-draft, whitelist)
    {
      const { pi, commands } = makeFakePi();
      const staleTask = makeTask({
        id: "t2",
        title: "Worker B",
        status: "queued_for_merge",
        leaseHeld: true,
        activeContractVersion: 1,
      });
      const initialDraft = makeAmendmentDraft();
      const { ctrl, calls } = makeFakeController(
        makeSnapshot({
          run: makeRun({
            status: "paused",
            pauseReason: "contract_amendment",
            contractVersion: 1,
          }),
          tasks: [makeTask({ id: "t0", status: "integrated" }), staleTask],
          activeWorkers: 0,
          contractsMarkdown: "# Contract v1\nexport type Id = string;\n",
          pendingContractBlockersCount: 1,
        }),
        { staleTasks: [staleTask], amendmentDraft: initialDraft },
      );
      createPiTroopExtension({
        resolveRepoRoot: () => "/tmp/fake-repo",
        registerRoles: () => ({ ok: true, dispose() {} }),
        createFleetPublisher: (sid) => new FleetRunsPublisher(sid),
        createRunner: () => new FakeRunnerAdapter(),
        openActive: async () => ctrl,
      })(pi);

      const editedDoc = serializeAmendmentForEditor(initialDraft).replace(
        "export type Id = number;",
        "export type Id = bigint;",
      );
      const cScout = makeFakeCtx({
        selects: [
          "Review contract amendment",
          "Edit amendment draft",
          "Re-draft with feedback",
          "Approve & apply amendment",
          "Whitelist scout-recommended (t2)",
        ],
        editors: [editedDoc],
        inputs: ["Include migration notes"],
      });
      await commands.get("troop")!.handler("", cScout.ctx);
      assert.ok(cScout.notifications.some((n) => /\+export type Id = bigint;/.test(n.message)));
      const applyCall = calls.find((c) => c.method === "applyAmendment");
      assert.deepEqual(applyCall?.args[1], { whitelistedTaskIds: ["t2"] });
      assert.equal(ctrl.getSnapshot().run.contractVersion, 2);
    }

    // 3. Bare /troop hub for budget_exceeded offers +$5 & Resume and raises cap cleanly
    {
      const { pi, commands } = makeFakePi();
      const { ctrl, calls } = makeFakeController(
        makeSnapshot({
          run: makeRun({
            status: "paused",
            pauseReason: "budget_exceeded",
            config: resolveRunConfig({ maxBudgetUsd: 5 }),
          }),
        }),
      );
      createPiTroopExtension({
        resolveRepoRoot: () => "/tmp/fake-repo",
        registerRoles: () => ({ ok: true, dispose() {} }),
        createFleetPublisher: (sid) => new FleetRunsPublisher(sid),
        createRunner: () => new FakeRunnerAdapter(),
        openActive: async () => ctrl,
      })(pi);

      const cBudget = makeFakeCtx({ selects: ["+$5 & Resume"] });
      await commands.get("troop")!.handler("", cBudget.ctx);
      assert.ok(cBudget.selectCalls[0]?.options.includes("+$5 & Resume"));
      assert.ok(cBudget.selectCalls[0]?.options.includes("+$10 & Resume"));
      const resumeCall = calls.find((c) => c.method === "resume");
      assert.deepEqual(resumeCall?.args[0], { maxBudgetUsd: 10 });
    }

    // 4. Bare /troop hub for integrity_error omits Resume (unsafe) and keeps Status/Diff/Logs/Stop
    {
      const { pi, commands } = makeFakePi();
      const { ctrl } = makeFakeController(
        makeSnapshot({
          run: makeRun({
            status: "paused",
            pauseReason: "integrity_error",
          }),
          tasks: [makeTask({ id: "t1", status: "failed" })],
        }),
      );
      createPiTroopExtension({
        resolveRepoRoot: () => "/tmp/fake-repo",
        registerRoles: () => ({ ok: true, dispose() {} }),
        createFleetPublisher: (sid) => new FleetRunsPublisher(sid),
        createRunner: () => new FakeRunnerAdapter(),
        openActive: async () => ctrl,
      })(pi);

      const cInt = makeFakeCtx({ selects: ["Status"] });
      await commands.get("troop")!.handler("", cInt.ctx);
      const opts = cInt.selectCalls[0]?.options ?? [];
      assert.equal(opts.includes("Resume"), false);
      assert.equal(opts.some((o) => o.startsWith("Retry ")), false);
      assert.ok(opts.includes("Status"));
      assert.ok(opts.includes("Diff"));
      assert.ok(opts.includes("Logs"));
      assert.ok(opts.includes("Stop"));
      assert.match(cInt.selectCalls[0]?.title ?? "", /integrity_error/);
    }
  });

  it("refreshes widget and notifies on proposal, contract amendment, and alert controller callbacks", async () => {
    delete process.env.PI_SUBAGENT_CHILD;
    const { pi, events } = makeFakePi();
    const { ctrl } = makeFakeController(
      makeSnapshot({ run: makeRun({ status: "running", contractVersion: 1 }) }),
    );
    let onStateChangeCb:
      | ((snap: TroopStatusSnapshotLike) => void)
      | undefined;
    let onAlertCb:
      | ((message: string, level: "info" | "warning" | "error") => void)
      | undefined;

    createPiTroopExtension({
      resolveRepoRoot: () => "/tmp/fake-repo",
      registerRoles: () => ({ ok: true, dispose() {} }),
      createFleetPublisher: (sid) => new FleetRunsPublisher(sid),
      createRunner: () => new FakeRunnerAdapter(),
      openActive: async (opts) => {
        onStateChangeCb = opts.onStateChange;
        onAlertCb = opts.onAlert;
        return ctrl;
      },
    })(pi);

    const { ctx, notifications, widgets, renderWidgetEntry } = makeFakeCtx();
    await events.get("session_start")?.({ type: "session_start", reason: "startup" }, ctx);
    assert.ok(onStateChangeCb);
    assert.ok(onAlertCb);

    // 1. proposal_created -> pendingProposalsCount rises 0 -> 1
    onStateChangeCb(
      makeSnapshot({
        run: makeRun({ status: "running", contractVersion: 1 }),
        pendingProposalsCount: 1,
      }),
    );
    assert.ok(
      notifications.some(
        (n) =>
          n.type === "info" &&
          /1 pending task proposal.*\/troop or ask in chat/.test(n.message),
      ),
    );
    const lastWidgetAfterCreate = renderWidgetEntry(widgets[widgets.length - 1]);
    assert.ok(lastWidgetAfterCreate.some((line) => /1 proposal/.test(line)));

    // 2. Quiescence pause for proposal_review notifies once (deduped on repeat)
    const propPauseSnap = makeSnapshot({
      run: makeRun({ status: "paused", pauseReason: "proposal_review" }),
      pendingProposalsCount: 1,
    });
    onStateChangeCb(propPauseSnap);
    onStateChangeCb(propPauseSnap);
    const propPauseNotifs = notifications.filter((n) =>
      /paused \(proposal_review\)/.test(n.message),
    );
    assert.equal(propPauseNotifs.length, 1);

    // 3. proposal_resolved -> widget updates without proposal badge
    onStateChangeCb(
      makeSnapshot({
        run: makeRun({ status: "running", contractVersion: 1 }),
        pendingProposalsCount: 0,
      }),
    );
    const widgetAfterResolve = renderWidgetEntry(widgets[widgets.length - 1]);
    assert.ok(!widgetAfterResolve.some((line) => /proposal/.test(line)));

    // 4. contract_amendment pause + contract_amended version bump -> widget reflects v2
    onStateChangeCb(
      makeSnapshot({
        run: makeRun({
          status: "paused",
          pauseReason: "contract_amendment",
          contractVersion: 1,
        }),
        pendingContractBlockersCount: 1,
      }),
    );
    assert.ok(
      notifications.some(
        (n) =>
          n.type === "warning" &&
          /paused \(contract_amendment\).*bare \/troop/.test(n.message),
      ),
    );

    onStateChangeCb(
      makeSnapshot({
        run: makeRun({ status: "paused", pauseReason: "user", contractVersion: 2 }),
        pendingContractBlockersCount: 0,
      }),
    );
    const widgetAfterAmend = renderWidgetEntry(widgets[widgets.length - 1]);
    assert.ok(widgetAfterAmend.some((line) => /v2/.test(line)));

    // 5. Controller onAlert forwards alerts cleanly
    onAlertCb("Worker stalled on t1 — use /troop steer t1 <message>", "warning");
    assert.ok(
      notifications.some(
        (n) =>
          n.type === "warning" && /\/troop steer t1/.test(n.message),
      ),
    );
  });

  it("merges persistent global/project config with CLI role model flags and enforces two-tier shell command trust", async () => {
    delete process.env.PI_SUBAGENT_CHILD;
    const repoRoot = path.join(isolatedTmpDir!, "repo");
    fs.mkdirSync(repoRoot, { recursive: true });

    const userConfigOpts = {
      env: {
        PI_TROOP_GLOBAL_CONFIG: path.join(isolatedTmpDir!, "custom-global.json"),
      },
    };

    saveGlobalConfig(
      {
        maxConcurrency: 5,
        roleModels: {
          "troop-scout": { model: "anthropic/claude-opus-4", thinking: "high" },
          "troop-worker": { model: "anthropic/claude-sonnet-4", thinking: "medium" },
        },
      },
      userConfigOpts,
    );
    saveProjectConfig(repoRoot, {
      proposalPolicy: "auto_admit",
      roleModels: {
        "troop-worker": { thinking: "high" },
      },
      worktreeSetupCommand: "npm ci --offline",
      finalVerifyCommands: ["npm test"],
    });

    const { pi, commands } = makeFakePi();
    const capturedConfigs: Array<Partial<RunConfig> | undefined> = [];
    const { ctrl } = makeFakeController(
      makeSnapshot({ run: makeRun({ status: "contract_review" }) }),
    );

    createPiTroopExtension({
      resolveRepoRoot: () => repoRoot,
      registerRoles: () => ({ ok: true, dispose() {} }),
      createFleetPublisher: (sid) => new FleetRunsPublisher(sid),
      createRunner: () => new FakeRunnerAdapter(),
      openActive: async () => null,
      openLatestRun: async () => null,
      userConfigOpts,
      startScout: async (_goal, opts) => {
        capturedConfigs.push(opts.config);
        return { controller: ctrl, draft: makeDraft() };
      },
    })(pi);

    const troopCmd = commands.get("troop")!;

    // 1a. Headless mode FAILS LOUDLY when .pi/troop.json contains untrusted shell commands
    const cHeadlessFail = makeFakeCtx({ hasUI: false });
    await troopCmd.handler(
      'run --yes --worker-model openai/gpt-5 "Headless goal"',
      cHeadlessFail.ctx,
    );
    assert.equal(cHeadlessFail.confirmCalls.length, 0);
    assert.equal(capturedConfigs.length, 0);
    assert.ok(
      cHeadlessFail.notifications.some(
        (n) =>
          n.type === "error" &&
          /untrusted project shell commands/.test(n.message) &&
          /--trust-project-commands/.test(n.message) &&
          /npm ci --offline/.test(n.message),
      ),
    );

    // 1b. Headless mode with --trust-project-commands honors them for that run without persisting trust
    const cHeadless = makeFakeCtx({ hasUI: false });
    await troopCmd.handler(
      'run --yes --trust-project-commands --worker-model openai/gpt-5 "Headless goal"',
      cHeadless.ctx,
    );
    assert.equal(cHeadless.confirmCalls.length, 0);
    assert.equal(capturedConfigs[0]?.worktreeSetupCommand, "npm ci --offline");
    assert.deepEqual(capturedConfigs[0]?.finalVerifyCommands, ["npm test"]);
    assert.equal(capturedConfigs[0]?.maxConcurrency, 5);
    assert.equal(capturedConfigs[0]?.proposalPolicy, "auto_admit");
    assert.deepEqual(capturedConfigs[0]?.roleModels, {
      "troop-scout": { model: "anthropic/claude-opus-4", thinking: "high" },
      // CLI --worker-model without :thinking falls back to profile default ("medium")
      "troop-worker": { model: "openai/gpt-5", thinking: "medium" },
      "troop-verifier": { thinking: "medium" },
    });
    assert.equal(loadGlobalConfig(userConfigOpts).trustedProjectCommands, undefined);

    // 2. Interactive mode: user rejects trust prompt -> shell commands still ignored, not saved
    await ctrl.failRun("reset");
    const cReject = makeFakeCtx({
      hasUI: true,
      confirms: [false],
      selects: ["Approve & run"],
    });
    await troopCmd.handler('plan "Interactive reject trust"', cReject.ctx);
    assert.equal(cReject.confirmCalls.length, 1);
    assert.match(cReject.confirmCalls[0].message ?? "", /npm ci --offline/);
    assert.match(cReject.confirmCalls[0].message ?? "", /npm test/);
    assert.equal(capturedConfigs[1]?.worktreeSetupCommand, undefined);
    assert.equal(loadGlobalConfig(userConfigOpts).trustedProjectCommands, undefined);

    // 3. Interactive mode: user approves trust prompt -> applied AND persisted so next run does NOT re-prompt
    await ctrl.failRun("reset");
    const cApprove = makeFakeCtx({
      hasUI: true,
      confirms: [true],
      selects: ["Approve & run"],
    });
    await troopCmd.handler('plan "Interactive approve trust"', cApprove.ctx);
    assert.equal(cApprove.confirmCalls.length, 1);
    assert.equal(capturedConfigs[2]?.worktreeSetupCommand, "npm ci --offline");
    assert.deepEqual(capturedConfigs[2]?.finalVerifyCommands, ["npm test"]);

    await ctrl.failRun("reset");
    const cSecond = makeFakeCtx({
      hasUI: true,
      selects: ["Approve & run"],
    });
    await troopCmd.handler('plan "Second run trusted"', cSecond.ctx);
    assert.equal(cSecond.confirmCalls.length, 0);
    assert.equal(capturedConfigs[3]?.worktreeSetupCommand, "npm ci --offline");

    // 4. Changing project shell commands changes fingerprint -> re-prompts!
    saveProjectConfig(repoRoot, {
      proposalPolicy: "auto_admit",
      worktreeSetupCommand: "npm ci --offline && npm run build",
      finalVerifyCommands: ["npm test"],
    });
    await ctrl.failRun("reset");
    const cChanged = makeFakeCtx({
      hasUI: true,
      confirms: [true],
      selects: ["Approve & run"],
    });
    await troopCmd.handler('plan "Changed commands re-prompt"', cChanged.ctx);
    assert.equal(cChanged.confirmCalls.length, 1);
    assert.match(
      cChanged.confirmCalls[0].message ?? "",
      /npm ci --offline && npm run build/,
    );
    assert.equal(
      capturedConfigs[4]?.worktreeSetupCommand,
      "npm ci --offline && npm run build",
    );
  });

  it("supports direct /troop configure commands and interactive TUI wizard (modelRegistry, editor validation, reset)", async () => {
    delete process.env.PI_SUBAGENT_CHILD;
    const repoRoot = path.join(isolatedTmpDir!, "repo-cfg");
    fs.mkdirSync(repoRoot, { recursive: true });
    const userConfigOpts = {
      env: {
        PI_TROOP_GLOBAL_CONFIG: path.join(isolatedTmpDir!, "wiz-global.json"),
      },
    };

    const { pi, commands } = makeFakePi();
    createPiTroopExtension({
      resolveRepoRoot: () => repoRoot,
      registerRoles: () => ({ ok: false, dispose() {}, error: new Error("not needed for configure") }),
      createFleetPublisher: (sid) => new FleetRunsPublisher(sid),
      createRunner: () => new FakeRunnerAdapter(),
      openActive: async () => null,
      openLatestRun: async () => null,
      userConfigOpts,
    })(pi);

    const troopCmd = commands.get("troop")!;

    // Tab completion includes configure
    const confComp = troopCmd.getArgumentCompletions?.("co") as Array<{ value: string }>;
    assert.deepEqual(confComp.map((c) => c.value), ["configure"]);

    // 1. Direct set / show / unset / reset
    const cDirect = makeFakeCtx({ hasUI: false });
    await troopCmd.handler(
      "configure set worker.model anthropic/claude-sonnet-4:medium",
      cDirect.ctx,
    );
    await troopCmd.handler("configure set profile thorough", cDirect.ctx);
    await troopCmd.handler("configure set maxConcurrency 3 --project", cDirect.ctx);
    await troopCmd.handler("configure show", cDirect.ctx);
    assert.ok(
      cDirect.notifications.some(
        (n) =>
          /Profile: thorough \[global\]/.test(n.message) &&
          /worker\.model: anthropic\/claude-sonnet-4:medium \[global\]/.test(n.message) &&
          /maxConcurrency: 3 \[project\]/.test(n.message),
      ),
    );

    // Retired key fails with actionable error
    await troopCmd.handler("configure unset worker.thinking", cDirect.ctx);
    assert.ok(
      cDirect.notifications.some(
        (n) => n.type === "error" && /was retired/.test(n.message),
      ),
    );

    await troopCmd.handler("configure unset worker.model", cDirect.ctx);
    await troopCmd.handler("configure unset profile", cDirect.ctx);
    assert.deepEqual(loadGlobalConfig(userConfigOpts), {});

    await troopCmd.handler("configure reset --project", cDirect.ctx);
    assert.deepEqual(loadProjectConfig(repoRoot), {});

    // Headless /troop configure shows effective config + hint
    await troopCmd.handler("configure", cDirect.ctx);
    assert.ok(
      cDirect.notifications.some((n) =>
        /Interactive \/troop configure wizard requires a TUI session/.test(
          n.message,
        ),
      ),
    );

    // 2. Slimmed 6-choice Tier-1 interactive wizard:
    // - Pick Profile -> fast (shows exact implied settings)
    // - Pick Model -> [Customize scout / worker / verifier roles] -> scout -> anthropic/claude-opus-4 from modelRegistry
    // - Pick Budget -> $10
    // - Pick Final verify commands in global scope -> blocked (project-only guard!)
    // - Open JSON in editor (global) with finalVerifyCommands -> blocked (project-only guard!)
    // - Switch scope -> project -> Final verify commands -> Use detected (from package.json!)
    // - Open JSON in editor (project) with invalid JSON (rejected), then valid JSON (saved)
    // - Show effective config -> Reset project config -> Done
    fs.writeFileSync(
      path.join(repoRoot, "package.json"),
      JSON.stringify({ scripts: { typecheck: "tsc --noEmit", test: "node --test" } }),
    );
    const cWiz = makeFakeCtx({
      hasUI: true,
      availableModels: [
        { provider: "anthropic", id: "claude-opus-4" },
        { provider: "openai", id: "gpt-5" },
      ],
      selects: [
        // Main menu (global): Profile
        "Profile: inherit",
        "fast — thinking low · verifier off · proposals auto_admit · plan gate off · auto-remediations 1",
        // Main menu (global): Model -> roles submenu -> scout -> pick from modelRegistry -> Back
        "Model: inherit",
        "[Customize scout / worker / verifier roles]",
        "scout: inherit",
        "anthropic/claude-opus-4",
        "Back",
        // Main menu (global): Budget -> $10
        "Budget: inherit",
        "$10",
        // Main menu (global): Final verify commands -> blocked in global scope
        "Final verify commands (project only): n/a in global scope",
        // Main menu (global): Open JSON in editor -> tries to save finalVerifyCommands into global -> blocked
        "Open JSON in editor (advanced Tier-2 keys)",
        // Switch to project scope
        "Switch scope -> project (.pi/troop.json)",
        // Final verify commands (project) -> Use detected
        "Final verify commands (project only): inherit",
        "Use detected: npm run typecheck ; npm test",
        // Open JSON in editor (invalid JSON first, then valid JSON)
        "Open JSON in editor (advanced Tier-2 keys)",
        "Open JSON in editor (advanced Tier-2 keys)",
        // Show effective config
        "Show effective config",
        // Reset project config
        "Reset project config",
        // Done
        "Done",
      ],
      editors: [
        JSON.stringify({ finalVerifyCommands: ["npm test"] }, null, 2),
        "{ invalid json",
        JSON.stringify({ proposalPolicy: "auto_admit", maxConcurrency: 2 }, null, 2),
      ],
      confirms: [true],
    });

    await troopCmd.handler("configure", cWiz.ctx);

    assert.equal(loadGlobalConfig(userConfigOpts).profile, "fast");
    assert.equal(loadGlobalConfig(userConfigOpts).maxBudgetUsd, 10);
    assert.deepEqual(loadGlobalConfig(userConfigOpts).roleModels?.["troop-scout"], {
      model: "anthropic/claude-opus-4",
    });
    assert.equal(loadGlobalConfig(userConfigOpts).finalVerifyCommands, undefined);
    // Project-only guard warned on menu selection and rejected global JSON save
    assert.ok(
      cWiz.notifications.some(
        (n) =>
          n.type === "warning" &&
          /finalVerifyCommands is project-only/.test(n.message),
      ),
    );
    assert.ok(
      cWiz.notifications.some(
        (n) =>
          n.type === "error" &&
          /finalVerifyCommands is project-only and cannot be saved to the global config/.test(
            n.message,
          ),
      ),
    );
    // Invalid project editor JSON notified error
    assert.ok(
      cWiz.notifications.some(
        (n) => n.type === "error" && /Invalid project config JSON/.test(n.message),
      ),
    );
    // Valid editor JSON showed up in "Show effective config" before reset
    assert.ok(
      cWiz.notifications.some(
        (n) =>
          /maxConcurrency: 2 \[project\]/.test(n.message) &&
          /scout\.model: anthropic\/claude-opus-4 \[global\]/.test(n.message),
      ),
    );
    // Reset cleared project config
    assert.deepEqual(loadProjectConfig(repoRoot), {});

    // 3. Direct CLI /troop configure set/show for Tier-2 caps
    await troopCmd.handler("configure set scoutToolBudget 25/40", cDirect.ctx);
    await troopCmd.handler("configure set verifierToolBudget 15", cDirect.ctx);
    await troopCmd.handler("configure set maxBudgetUsd 12.5", cDirect.ctx);
    await troopCmd.handler("configure set subagentTimeoutMs 600000", cDirect.ctx);
    await troopCmd.handler("configure set scoutToolBudget none --project", cDirect.ctx);
    await troopCmd.handler("configure set maxBudgetUsd unlimited --project", cDirect.ctx);
    await troopCmd.handler("configure set subagentTimeoutMs none --project", cDirect.ctx);
    await troopCmd.handler("configure show", cDirect.ctx);
    const lastShow = cDirect.notifications[cDirect.notifications.length - 1]!.message;
    assert.match(lastShow, /scoutToolBudget: \(unlimited\) \[project\]/);
    assert.match(lastShow, /verifierToolBudget: 15 \[global\]/);
    assert.match(lastShow, /maxBudgetUsd: \(unlimited\) \[project\]/);
    assert.match(lastShow, /subagentTimeoutMs: \(unlimited\) \[project\]/);
    assert.equal(lastShow.includes("[object Object]"), false);
  });

  it("retries session_start reconciliation cleanly on transient no_active_session RPC errors without emitting an error toast", async () => {
    delete process.env.PI_SUBAGENT_CHILD;

    // 1. Timer fallback retry succeeds after initial No active extension context for subagent RPC error
    const { pi: pi1, events: ev1 } = makeFakePi();
    const { ctrl: ctrl1 } = makeFakeController(
      makeSnapshot({
        run: makeRun({ status: "paused", pauseReason: "recovered" }),
      }),
    );
    let openAttempts1 = 0;
    createPiTroopExtension({
      resolveRepoRoot: () => "/tmp/fake-repo",
      registerRoles: () => ({ ok: true, dispose() {} }),
      createFleetPublisher: (sid) => new FleetRunsPublisher(sid),
      createRunner: () => new FakeRunnerAdapter(),
      sessionStartRetryDelaysMs: [15, 40],
      openActive: async () => {
        openAttempts1++;
        if (openAttempts1 === 1) {
          const err = new Error(
            "No active extension context for subagent RPC.",
          ) as Error & { code?: string };
          err.code = "no_active_session";
          throw err;
        }
        return ctrl1;
      },
    })(pi1);

    const c1 = makeFakeCtx();
    await ev1.get("session_start")?.(
      { type: "session_start", reason: "startup" },
      c1.ctx,
    );
    assert.equal(openAttempts1, 1);
    assert.equal(
      c1.notifications.some((n) => n.type === "error"),
      false,
      "must not emit error toast on transient session_start RPC error",
    );

    // Wait for timer fallback retry to succeed
    const deadline1 = Date.now() + 1000;
    while (openAttempts1 < 2 && Date.now() < deadline1) {
      await new Promise((r) => setTimeout(r, 10));
    }
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(openAttempts1, 2);
    assert.equal(
      c1.notifications.some((n) => n.type === "error"),
      false,
    );
    assert.ok(
      c1.notifications.some((n) => /Recovered pi-troop run/.test(n.message)),
    );
    assert.ok(
      c1.widgets.some(
        (w) =>
          w.key === "pi-troop" &&
          typeof w.content === "function" &&
          w.options?.placement === "belowEditor",
      ),
    );
    await ev1.get("session_shutdown")?.(
      { type: "session_shutdown", reason: "quit" },
      c1.ctx,
    );

    // 2. SUBAGENT_RPC_READY_EVENT immediately triggers retry & clears timer
    const { pi: pi2, events: ev2 } = makeFakePi();
    const { ctrl: ctrl2 } = makeFakeController(
      makeSnapshot({
        run: makeRun({ status: "paused", pauseReason: "recovered" }),
      }),
    );
    let openAttempts2 = 0;
    createPiTroopExtension({
      resolveRepoRoot: () => "/tmp/fake-repo",
      registerRoles: () => ({ ok: true, dispose() {} }),
      createFleetPublisher: (sid) => new FleetRunsPublisher(sid),
      createRunner: () => new FakeRunnerAdapter(),
      sessionStartRetryDelaysMs: [5_000, 10_000],
      openActive: async () => {
        openAttempts2++;
        if (openAttempts2 === 1) {
          throw new Error("No active extension context for subagent RPC.");
        }
        return ctrl2;
      },
    })(pi2);

    const c2 = makeFakeCtx();
    await ev2.get("session_start")?.(
      { type: "session_start", reason: "startup" },
      c2.ctx,
    );
    assert.equal(openAttempts2, 1);
    assert.equal(
      c2.notifications.some((n) => n.type === "error"),
      false,
    );

    pi2.events.emit(SUBAGENT_RPC_READY_EVENT, { version: 1 });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(openAttempts2, 2);
    assert.equal(
      c2.notifications.some((n) => n.type === "error"),
      false,
    );
    assert.ok(
      c2.notifications.some((n) => /Recovered pi-troop run/.test(n.message)),
    );
    await ev2.get("session_shutdown")?.(
      { type: "session_shutdown", reason: "quit" },
      c2.ctx,
    );

    // 3. Exhausted retries surface the error toast; session_shutdown cancels pending retry cleanly
    const { pi: pi3, events: ev3 } = makeFakePi();
    let openAttempts3 = 0;
    createPiTroopExtension({
      resolveRepoRoot: () => "/tmp/fake-repo",
      registerRoles: () => ({ ok: true, dispose() {} }),
      createFleetPublisher: (sid) => new FleetRunsPublisher(sid),
      createRunner: () => new FakeRunnerAdapter(),
      sessionStartRetryDelaysMs: [10],
      openActive: async () => {
        openAttempts3++;
        throw new Error("No active extension context for subagent RPC.");
      },
    })(pi3);

    const c3 = makeFakeCtx();
    await ev3.get("session_start")?.(
      { type: "session_start", reason: "startup" },
      c3.ctx,
    );
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(openAttempts3, 2);
    assert.ok(
      c3.notifications.some(
        (n) =>
          n.type === "error" &&
          /pi-troop failed to reconcile active run: No active extension context for subagent RPC/.test(
            n.message,
          ),
      ),
    );
    await ev3.get("session_shutdown")?.(
      { type: "session_shutdown", reason: "quit" },
      c3.ctx,
    );
  });

  it("supports bare /troop contract review, /troop approve, and actionable --yes freeze failure recovery", async () => {
    delete process.env.PI_SUBAGENT_CHILD;

    // 1. --yes freeze failure catches error cleanly with recovery guidance, then bare /troop edits contracts.md & approves
    {
      const { pi, commands } = makeFakePi();
      const badDraft = makeDraft({
        contractsMarkdown: "# Broken Contract\nBROKEN_TOKEN\n",
      });
      const { ctrl, calls } = makeFakeController(
        makeSnapshot({
          run: makeRun({ status: "contract_review", contractVersion: 0 }),
          tasks: [],
          draftTaskCount: badDraft.tasks.length,
        }),
        { draft: badDraft },
      );
      const origFreeze = ctrl.approveAndFreeze.bind(ctrl);
      ctrl.approveAndFreeze = async (draft, overrides) => {
        if (draft.contractsMarkdown.includes("BROKEN_TOKEN")) {
          throw new Error("contract contains unresolved BROKEN_TOKEN");
        }
        return origFreeze(draft, overrides);
      };

      createPiTroopExtension({
        resolveRepoRoot: () => "/tmp/fake-repo",
        registerRoles: () => ({ ok: true, dispose() {} }),
        createFleetPublisher: (sid) => new FleetRunsPublisher(sid),
        createRunner: () => new FakeRunnerAdapter(),
        openActive: async () => ctrl,
        openLatestRun: async () => ctrl,
        startScout: async () => ({ controller: ctrl, draft: badDraft }),
      })(pi);

      const troopCmd = commands.get("troop")!;

      // Initial /troop run --yes fails during freeze -> actionable recovery error, does NOT call waitUntilSettled
      const cYes = makeFakeCtx({ hasUI: true });
      await troopCmd.handler('run --yes "Add Android app"', cYes.ctx);
      assert.equal(calls.filter((c) => c.method === "waitUntilSettled").length, 0);
      assert.ok(
        cYes.notifications.some(
          (n) =>
            n.type === "error" &&
            /Contract freeze failed:.*BROKEN_TOKEN.*Run bare \/troop to review\/edit the draft, or \/troop abort\./.test(
              n.message,
            ),
        ),
      );
      assert.equal(ctrl.getSnapshot().run.status, "contract_review");

      // /troop approve also catches freeze failure cleanly and guides user to bare /troop or /troop abort
      const cApproveFail = makeFakeCtx({ hasUI: true });
      await troopCmd.handler("approve", cApproveFail.ctx);
      assert.ok(
        cApproveFail.notifications.some(
          (n) =>
            n.type === "error" &&
            /Contract freeze failed:.*BROKEN_TOKEN.*bare \/troop.*\/troop abort/.test(
              n.message,
            ),
        ),
      );
      assert.equal(ctrl.getSnapshot().run.status, "contract_review");

      // Bare /troop opens Review contracts -> Edit contracts.md in $EDITOR (pure markdown) -> Approve & run
      const cReview = makeFakeCtx({
        hasUI: true,
        selects: [
          "Review contracts",
          "Edit contracts.md in $EDITOR",
          "Approve & run",
        ],
        editors: ["# Fixed Contract\nAll clean.\n"],
      });
      await troopCmd.handler("", cReview.ctx);
      assert.equal(cReview.editorCalls[0]?.prefill, badDraft.contractsMarkdown);
      assert.equal(ctrl.getSnapshot().run.status, "running");
      const freezeCall = calls.find((c) => c.method === "approveAndFreeze");
      assert.ok(freezeCall);
      assert.equal(
        (freezeCall.args[0] as ScoutDraft).contractsMarkdown,
        "# Fixed Contract\nAll clean.",
      );
      assert.ok(
        cReview.notifications.some((n) => /approved and running/.test(n.message)),
      );
    }

    // 2. /troop approve succeeds on a valid contract_review run and starts swarm
    {
      const { pi, commands } = makeFakePi();
      const draft = makeDraft();
      const { ctrl, calls } = makeFakeController(
        makeSnapshot({
          run: makeRun({ status: "contract_review", contractVersion: 0 }),
          tasks: [],
          draftTaskCount: draft.tasks.length,
        }),
        { draft },
      );

      createPiTroopExtension({
        resolveRepoRoot: () => "/tmp/fake-repo",
        registerRoles: () => ({ ok: true, dispose() {} }),
        createFleetPublisher: (sid) => new FleetRunsPublisher(sid),
        createRunner: () => new FakeRunnerAdapter(),
        openActive: async () => ctrl,
        openLatestRun: async () => ctrl,
      })(pi);

      const cApprove = makeFakeCtx({ hasUI: false });
      await commands.get("troop")!.handler("approve", cApprove.ctx);
      assert.equal(calls.filter((c) => c.method === "approveAndFreeze").length, 1);
      assert.equal(ctrl.getSnapshot().run.status, "running");
      assert.ok(
        cApprove.notifications.some(
          (n) => n.type === "info" && /approved and running/.test(n.message),
        ),
      );
    }

    // 3. /troop approve errors cleanly when run is not in contract_review or missing persisted draft; /troop review is removed
    {
      const { pi: piRunning, commands: cmdsRunning } = makeFakePi();
      const { ctrl: runningCtrl } = makeFakeController(
        makeSnapshot({ run: makeRun({ status: "running" }) }),
        { draft: makeDraft() },
      );
      createPiTroopExtension({
        resolveRepoRoot: () => "/tmp/fake-repo",
        registerRoles: () => ({ ok: true, dispose() {} }),
        createFleetPublisher: (sid) => new FleetRunsPublisher(sid),
        createRunner: () => new FakeRunnerAdapter(),
        openActive: async () => runningCtrl,
      })(piRunning);

      const cRunning = makeFakeCtx();
      await cmdsRunning.get("troop")!.handler("review", cRunning.ctx);
      await cmdsRunning.get("troop")!.handler("approve", cRunning.ctx);
      assert.ok(
        cRunning.notifications.some(
          (n) => n.type === "error" && /\/troop review was removed/.test(n.message),
        ),
      );
      assert.ok(
        cRunning.notifications.some(
          (n) => n.type === "error" && /Cannot approve contracts.*running/.test(n.message),
        ),
      );

      const { pi: piNoDraft, commands: cmdsNoDraft } = makeFakePi();
      const { ctrl: noDraftCtrl } = makeFakeController(
        makeSnapshot({ run: makeRun({ status: "contract_review", contractVersion: 0 }) }),
      );
      createPiTroopExtension({
        resolveRepoRoot: () => "/tmp/fake-repo",
        registerRoles: () => ({ ok: true, dispose() {} }),
        createFleetPublisher: (sid) => new FleetRunsPublisher(sid),
        createRunner: () => new FakeRunnerAdapter(),
        openActive: async () => noDraftCtrl,
      })(piNoDraft);

      const cNoDraft = makeFakeCtx();
      await cmdsNoDraft.get("troop")!.handler("approve", cNoDraft.ctx);
      assert.ok(
        cNoDraft.notifications.some(
          (n) => n.type === "error" && /no persisted draft found/i.test(n.message),
        ),
      );
    }
  });

  it("adversarial regressions: prototype-chain CLI goal words, standalone editor markers, Escape in TUI prompts, and auto-apply widget clear", async () => {
    // 1. Prototype-chain goal words are not hijacked as role model/thinking flags
    const ctorCmd = parseTroopCommand("plan Fix constructor");
    assert.equal(ctorCmd.kind, "plan");
    if (ctorCmd.kind === "plan") {
      assert.equal(ctorCmd.goal, "Fix constructor");
      assert.deepEqual(ctorCmd.configOverrides, {});
    }
    const toStringCmd = parseTroopCommand("plan Add toString method to User");
    assert.equal(toStringCmd.kind, "plan");
    if (toStringCmd.kind === "plan") {
      assert.equal(toStringCmd.goal, "Add toString method to User");
      assert.deepEqual(toStringCmd.configOverrides, {});
    }
    const hasOwnCmd = parseTroopCommand("run hasOwnProperty check");
    assert.equal(hasOwnCmd.kind, "run");
    if (hasOwnCmd.kind === "run") {
      assert.equal(hasOwnCmd.goal, "hasOwnProperty check");
      assert.deepEqual(hasOwnCmd.configOverrides, {});
    }

    // 2. Pure markdown editor preserves raw HTML comments verbatim without fragile composite markers
    const baseDraft = makeDraft({
      contractsMarkdown:
        "# Contracts\nDo not confuse inline `<!-- pi-troop:contracts:end -->` mentions.\nAfter mention.",
    });
    const parsedRaw = parseEditedContractsMarkdown(
      `${baseDraft.contractsMarkdown}\n<!-- custom note -->`,
      baseDraft,
    );
    assert.equal(parsedRaw.ok, true);
    if (parsedRaw.ok) {
      assert.equal(parsedRaw.changed, true);
      assert.match(parsedRaw.draft.contractsMarkdown, /<!-- custom note -->/);
    }

    // 3. Pressing Escape (undefined) in contract_review prompts [Keep draft paused | Abort draft]
    delete process.env.PI_SUBAGENT_CHILD;
    const { pi, commands } = makeFakePi();
    const { ctrl, calls } = makeFakeController(
      makeSnapshot({ run: makeRun({ status: "contract_review" }) }),
    );
    const notRecDraft = makeDraft({
      swarmRecommendation: { recommended: false, rationale: "Small" },
    });
    let currentDraft = notRecDraft;
    createPiTroopExtension({
      resolveRepoRoot: () => "/tmp/fake-repo",
      registerRoles: () => ({ ok: true, dispose() {} }),
      createFleetPublisher: (sid) => new FleetRunsPublisher(sid),
      createRunner: () => new FakeRunnerAdapter(),
      openActive: async () => null,
      startScout: async () => ({ controller: ctrl, draft: currentDraft }),
    })(pi);
    const troopCmd = commands.get("troop")!;

    // Escape on non-recommended prompt -> Keep draft paused
    const ctxEsc1 = makeFakeCtx({ selects: [undefined, "Keep draft paused"] });
    await troopCmd.handler("plan Small task", ctxEsc1.ctx);
    assert.equal(calls.some((c) => c.method === "abort"), false);
    assert.deepEqual(ctxEsc1.selectCalls[1]?.options, [
      "Keep draft paused",
      "Abort draft",
    ]);
    assert.ok(ctxEsc1.notifications.some((n) => /Left run paused in contract_review/.test(n.message)));

    // Escape on main Contract Review prompt -> Abort draft aborts cleanly
    currentDraft = makeDraft();
    const ctxEsc2 = makeFakeCtx({ selects: [undefined, "Abort draft"] });
    await troopCmd.handler("plan Normal task", ctxEsc2.ctx);
    assert.equal(calls.some((c) => c.method === "abort"), true);
    assert.ok(ctxEsc2.notifications.some((n) => /Swarm draft aborted/.test(n.message)));

    // 4. Successful auto-apply + clean transitions to the calm 1-line warm/ready widget
    const { ctrl: applyCtrl } = makeFakeController(
      makeSnapshot({ run: makeRun({ status: "contract_review" }) }),
    );
    const { pi: piApply, commands: cmdsApply } = makeFakePi();
    createPiTroopExtension({
      resolveRepoRoot: () => "/tmp/fake-repo",
      registerRoles: () => ({ ok: true, dispose() {} }),
      createFleetPublisher: (sid) => new FleetRunsPublisher(sid),
      createRunner: () => new FakeRunnerAdapter(),
      openActive: async () => null,
      startScout: async () => ({ controller: applyCtrl, draft: makeDraft() }),
    })(piApply);
    const ctxApply = makeFakeCtx({ selects: ["Approve & run"] });
    await cmdsApply.get("troop")!.handler("run Auto-apply widget clear", ctxApply.ctx);
    await new Promise((r) => setImmediate(r));
    const landedWidgetLines = ctxApply.renderWidgetEntry(
      ctxApply.widgets[ctxApply.widgets.length - 1],
    );
    assert.equal(landedWidgetLines.length, 2); // 1 warm line + divider
    assert.match(landedWidgetLines[0], /landed.*ready for follow-ups/);
    assert.equal(
      ctxApply.statuses[ctxApply.statuses.length - 1]?.text,
      undefined,
    );

    // 5. Pressing Escape (undefined) on proposal rejection reason cancels rejection (via bare /troop hub)
    const { pi: piProp, commands: cmdsProp } = makeFakePi();
    const { ctrl: propCtrl, calls: propCalls } = makeFakeController(
      makeSnapshot({
        run: makeRun({ status: "paused", pauseReason: "proposal_review" }),
        pendingProposalsCount: 1,
      }),
      {
        proposals: [
          {
            proposal: {
              id: "prop-1",
              proposedByTaskId: "t1",
              proposedByAttempt: 1,
              title: "Follow-up",
              description: "Fix edge case",
              dependsOn: ["t1"],
              blocks: [],
              ownedPaths: ["src/b.ts"],
              acceptanceCriteria: ["works"],
              rationale: "needed",
              status: "pending",
              createdAt: "2026-12-12T00:00:00.000Z",
            },
            spliceableBlocks: [],
            nonSpliceableBlocks: [],
            missingBlocks: [],
          },
        ],
      },
    );
    createPiTroopExtension({
      resolveRepoRoot: () => "/tmp/fake-repo",
      registerRoles: () => ({ ok: true, dispose() {} }),
      createFleetPublisher: (sid) => new FleetRunsPublisher(sid),
      createRunner: () => new FakeRunnerAdapter(),
      openActive: async () => propCtrl,
    })(piProp);
    const ctxProp = makeFakeCtx({
      selects: ["Review proposals", "Reject prop-1: Follow-up", "Done"],
      inputs: [undefined],
    });
    await cmdsProp.get("troop")!.handler("", ctxProp.ctx);
    assert.equal(propCalls.some((c) => c.method === "rejectProposal"), false);
  });

  it("wires footer status pill, milestone notifications, /troop inspect & /troop logs (active & terminal), and resume --worktree-setup", async () => {
    delete process.env.PI_SUBAGENT_CHILD;
    const { pi, events, commands } = makeFakePi();

    const longBlocker = `Missing field in contract. ${"More detail. ".repeat(20)}FULL_BLOCKER_TEXT`;
    const sampleAuditEvents: TroopEvent[] = [
      {
        schemaVersion: 1,
        timestamp: "2026-12-12T10:00:00Z",
        runId: "20261210-150000-abc123",
        type: "run_created",
        goal: "Refactor storage layer",
        baseCommit: "1111111111111111",
      },
      {
        schemaVersion: 1,
        timestamp: "2026-12-12T10:01:00Z",
        runId: "20261210-150000-abc123",
        type: "task_status_changed",
        taskId: "t1",
        from: "ready",
        to: "running",
      },
      {
        schemaVersion: 1,
        timestamp: "2026-12-12T10:02:00Z",
        runId: "20261210-150000-abc123",
        type: "error",
        scope: "worktree_setup",
        taskId: "t1",
        message: "Setup required for sync-server",
      },
    ];

    const initialSnap = makeSnapshot({
      run: makeRun({ status: "running" }),
      tasks: [
        makeTask({ id: "t0", title: "Types", status: "integrated" }),
        makeTask({ id: "t1", title: "Worker A", status: "running", leaseHeld: true }),
        makeTask({ id: "t2", title: "Worker B", status: "queued_for_merge", leaseHeld: true }),
      ],
      activeWorkers: 1,
    });

    const { ctrl, calls } = makeFakeController(initialSnap, {
      blackboard: [
        {
          id: "bb-1",
          taskId: "t1",
          attempt: 1,
          status: "provisional",
          kind: "contract_blocker",
          summary: longBlocker,
          createdAt: "2026-12-12T10:01:30Z",
        },
      ],
      auditEvents: sampleAuditEvents,
    });

    let onStateChangeCb:
      | ((snap: TroopStatusSnapshotLike) => void)
      | undefined;

    createPiTroopExtension({
      resolveRepoRoot: () => "/tmp/fake-repo",
      registerRoles: () => ({ ok: true, dispose() {} }),
      createFleetPublisher: (sid) => new FleetRunsPublisher(sid),
      createRunner: () => new FakeRunnerAdapter(),
      openActive: async (opts) => {
        onStateChangeCb = opts.onStateChange;
        return ctrl;
      },
    })(pi);

    const troopCmd = commands.get("troop")!;

    // Tab completions expose primary commands (inspect/logs remain hidden aliases)
    const diffComp = troopCmd.getArgumentCompletions?.("di") as Array<{ value: string }>;
    assert.deepEqual(diffComp.map((c) => c.value), ["diff"]);
    const insComp = troopCmd.getArgumentCompletions?.("in") as Array<{ value: string }>;
    assert.deepEqual(insComp.map((c) => c.value), []);

    // 1. session_start mounts belowEditor widget without duplicate footer status or spurious milestone toasts
    const c1 = makeFakeCtx();
    await events.get("session_start")?.({ type: "session_start", reason: "startup" }, c1.ctx);
    assert.ok(onStateChangeCb);
    assert.equal(c1.statuses[c1.statuses.length - 1]?.text, undefined);
    const startLines = c1.renderWidgetEntry(c1.widgets[c1.widgets.length - 1]);
    assert.match(startLines[0], /1\/3.*1 active/);
    assert.equal(
      c1.notifications.some((n) => /Integrated task|Verifying task/.test(n.message)),
      false,
    );

    // 2. Verifying and integrated transitions update belowEditor widget without duplicate footer status or toast spam
    const verifyingSnap = makeSnapshot({
      run: makeRun({ status: "running" }),
      tasks: [
        makeTask({ id: "t0", title: "Types", status: "integrated" }),
        makeTask({ id: "t1", title: "Worker A", status: "running", leaseHeld: true }),
        makeTask({ id: "t2", title: "Worker B", status: "verifying", leaseHeld: true }),
      ],
      activeWorkers: 1,
      activeVerifyingTaskId: "t2",
    });
    onStateChangeCb(verifyingSnap);
    onStateChangeCb(verifyingSnap);
    assert.equal(
      c1.notifications.some((n) => /Verifying task "t2"/.test(n.message)),
      false,
    );
    assert.equal(c1.statuses[c1.statuses.length - 1]?.text, undefined);
    const verifyingLines = c1.renderWidgetEntry(
      c1.widgets[c1.widgets.length - 1],
    );
    assert.match(verifyingLines[0], /1\/3.*1 active.*1 verifying/);
    assert.ok(verifyingLines.some((l) => /◆ review t2.*verifying…/.test(l)));

    const integratedSnap = makeSnapshot({
      run: makeRun({ status: "running" }),
      tasks: [
        makeTask({ id: "t0", title: "Types", status: "integrated" }),
        makeTask({ id: "t1", title: "Worker A", status: "running", leaseHeld: true }),
        makeTask({ id: "t2", title: "Worker B", status: "integrated", leaseHeld: false }),
      ],
      activeWorkers: 1,
    });
    onStateChangeCb(integratedSnap);
    assert.equal(
      c1.notifications.some((n) => /Integrated task "t2"/.test(n.message)),
      false,
    );
    assert.equal(c1.statuses[c1.statuses.length - 1]?.text, undefined);
    const integratedLines = c1.renderWidgetEntry(
      c1.widgets[c1.widgets.length - 1],
    );
    assert.match(integratedLines[0], /2\/3.*1 active/);

    // 3. /troop status <taskId> & /troop status --logs commands
    await troopCmd.handler("status t1", c1.ctx);
    assert.ok(
      c1.notifications.some(
        (n) =>
          n.type === "info" &&
          /Task t1 \[running\]/.test(n.message) &&
          n.message.includes("FULL_BLOCKER_TEXT"),
      ),
    );

    await troopCmd.handler("status --logs 2", c1.ctx);
    assert.deepEqual(
      calls.find((c) => c.method === "getRecentAuditEvents")?.args,
      [2],
    );
    assert.ok(
      c1.notifications.some(
        (n) =>
          n.type === "info" &&
          /Recent audit logs.*2 events/.test(n.message) &&
          /worktree_setup/.test(n.message),
      ),
    );

    // 4. /troop resume --worktree-setup forwards worktreeSetupCommand to controller
    await troopCmd.handler(
      'resume --worktree-setup "npm --prefix sync-server ci"',
      c1.ctx,
    );
    const resumeCall = calls.find((c) => c.method === "resume");
    assert.deepEqual(resumeCall?.args, [
      {
        maxBudgetUsd: undefined,
        maxTotalSpawns: undefined,
        worktreeSetupCommand: "npm --prefix sync-server ci",
      },
    ]);

    // 5. Terminal runs support /troop status <taskId> and /troop status --logs via openLatestRun
    const { pi: piTerm, commands: cmdsTerm } = makeFakePi();
    const { ctrl: termCtrl, calls: termCalls } = makeFakeController(
      makeSnapshot({ run: makeRun({ status: "completed" }) }),
      { auditEvents: sampleAuditEvents },
    );
    createPiTroopExtension({
      resolveRepoRoot: () => "/tmp/fake-repo",
      registerRoles: () => ({ ok: true, dispose() {} }),
      createFleetPublisher: (sid) => new FleetRunsPublisher(sid),
      createRunner: () => new FakeRunnerAdapter(),
      openActive: async () => null,
      openLatestRun: async () => termCtrl,
    })(piTerm);
    const cTerm = makeFakeCtx();
    await cmdsTerm.get("troop")!.handler("status t0", cTerm.ctx);
    await cmdsTerm.get("troop")!.handler("status --logs", cTerm.ctx);
    assert.deepEqual(
      termCalls.map((c) => c.method),
      ["inspectTask", "getRecentAuditEvents"],
    );

    // 6. session_start notifies on paused (setup_required)
    const { pi: piSetup, events: evSetup } = makeFakePi();
    const { ctrl: setupCtrl } = makeFakeController(
      makeSnapshot({
        run: makeRun({ status: "paused", pauseReason: "setup_required" }),
      }),
    );
    createPiTroopExtension({
      resolveRepoRoot: () => "/tmp/fake-repo",
      registerRoles: () => ({ ok: true, dispose() {} }),
      createFleetPublisher: (sid) => new FleetRunsPublisher(sid),
      createRunner: () => new FakeRunnerAdapter(),
      openActive: async () => setupCtrl,
    })(piSetup);
    const cSetup = makeFakeCtx();
    await evSetup.get("session_start")?.(
      { type: "session_start", reason: "startup" },
      cSetup.ctx,
    );
    assert.ok(
      cSetup.notifications.some(
        (n) =>
          n.type === "warning" &&
          /paused \(setup_required\).*--worktree-setup/.test(n.message),
      ),
    );
    assert.equal(cSetup.statuses[cSetup.statuses.length - 1]?.text, undefined);
    const setupLines = cSetup.renderWidgetEntry(
      cSetup.widgets[cSetup.widgets.length - 1],
    );
    assert.match(setupLines[0], /paused: setup required/);
    assert.ok(setupLines.some((l) => /--worktree-setup/.test(l)));

    await events.get("session_shutdown")?.({ type: "session_shutdown", reason: "quit" }, c1.ctx);
    assert.equal(c1.statuses[c1.statuses.length - 1]?.text, undefined);
    const shutdownWidget = c1.widgets[c1.widgets.length - 1];
    assert.equal(shutdownWidget?.content, undefined);
    assert.deepEqual(shutdownWidget?.options, { placement: "belowEditor" });
  });

  it("lifecycle & widget regressions: cherry-pick/branch/failed apply, undo warm bar, stop clearing, scouting clear, failed widget, and in-flight terminal cancellation", async () => {
    delete process.env.PI_SUBAGENT_CHILD;
    const mockTheme = {
      fg(token: string, text: string) {
        return `<${token}>${text}</${token}>`;
      },
      bold(text: string) {
        return `<b>${text}</b>`;
      },
    };

    // 1. /troop apply cherry-pick, branch, failed (preserving already-applied vs updating), /troop undo warm bar, /troop stop clear
    const { pi, commands, tools } = makeFakePi();
    let currentSnap = makeSnapshot({
      run: makeRun({
        id: "run-1",
        status: "completed",
        goal: "Ship widget fixes",
        integrationBranch: "troop/run-1",
      }),
      tasks: [
        makeTask({ id: "t0", status: "integrated" }),
        makeTask({ id: "t1", status: "integrated" }),
      ],
      activeWorkers: 0,
    });
    const { ctrl } = makeFakeController(currentSnap);
    ctrl.getSnapshot = () => currentSnap;
    let nextApplyMode: "fail" | "branch" | "cherry-pick" = "fail";
    ctrl.apply = async (mode, branchName) => {
      if (nextApplyMode === "fail") {
        return { ok: false, mode, error: "working tree dirty" };
      }
      if (nextApplyMode === "branch") {
        return {
          ok: true,
          mode: "branch",
          strategyUsed: "branch",
          branchName: branchName ?? "review/pr-16",
          headSha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        };
      }
      currentSnap = {
        ...currentSnap,
        run: {
          ...currentSnap.run,
          targetBranch: "main",
          appliedHeadSha: "cccccccccccccccccccccccccccccccccccccccc",
          preApplyHeadSha: "1111111111111111111111111111111111111111",
        },
      };
      return {
        ok: true,
        mode: "cherry-pick",
        strategyUsed: "cherry-pick",
        targetBranch: "main",
        appliedHeadSha: "cccccccccccccccccccccccccccccccccccccccc",
        preApplyHeadSha: "1111111111111111111111111111111111111111",
      };
    };
    ctrl.undo = async () => {
      currentSnap = {
        ...currentSnap,
        run: {
          ...currentSnap.run,
          appliedHeadSha: undefined,
        },
      };
      return {
        ok: true,
        branchName: "main",
        revertedFromSha: "cccccccccccccccccccccccccccccccccccccccc",
        restoredHeadSha: "1111111111111111111111111111111111111111",
      };
    };

    let scoutResolve:
      | ((val: { controller: TroopControllerLike; draft: ScoutDraft }) => void)
      | undefined;
    let scoutReject: ((err: Error) => void) | undefined;

    createPiTroopExtension({
      resolveRepoRoot: () => "/tmp/fake-repo",
      registerRoles: () => ({ ok: true, dispose() {} }),
      createFleetPublisher: (sid) => new FleetRunsPublisher(sid),
      createRunner: () => new FakeRunnerAdapter(),
      openActive: async () => null,
      openLatestRun: async () => ctrl,
      startScout: () =>
        new Promise((resolve, reject) => {
          scoutResolve = resolve;
          scoutReject = reject;
        }),
    })(pi);

    const troopCmd = commands.get("troop")!;
    const troopControl = tools.get("troop_control")!;
    const c = makeFakeCtx();

    // Failed /troop apply updates warm bar to auto-apply failed
    nextApplyMode = "fail";
    await troopCmd.handler("apply ff", c.ctx);
    assert.match(
      c.renderWidgetEntry(c.widgets[c.widgets.length - 1])[0],
      /2\/2 auto-apply failed/,
    );

    // /troop apply branch updates warm bar to fallback branch
    nextApplyMode = "branch";
    await troopCmd.handler("apply branch review/pr-16", c.ctx);
    assert.match(
      c.renderWidgetEntry(c.widgets[c.widgets.length - 1])[0],
      /2\/2 on review\/pr-16/,
    );

    // /troop apply cherry-pick transitions warm bar to landed using fresh snapshot
    nextApplyMode = "cherry-pick";
    await troopCmd.handler("apply cherry-pick", c.ctx);
    const landedLines = c.renderWidgetEntry(
      c.widgets[c.widgets.length - 1],
      120,
      mockTheme,
    );
    assert.match(landedLines[0], /<success>2\/2 landed<\/success>/);

    // Subsequent failed /troop apply must NOT clobber already-applied warm bar
    nextApplyMode = "fail";
    await troopCmd.handler("apply ff", c.ctx);
    assert.match(
      c.renderWidgetEntry(c.widgets[c.widgets.length - 1])[0],
      /2\/2 landed/,
    );

    // /troop undo retains calm reverted warm bar
    await troopCmd.handler("undo", c.ctx);
    const revertedLines = c.renderWidgetEntry(
      c.widgets[c.widgets.length - 1],
      120,
      mockTheme,
    );
    assert.match(revertedLines[0], /<muted>reverted<\/muted>/);
    assert.match(revertedLines[0], /ready for follow-ups \(\/troop stop\)/);

    // troop_control(action="apply") handles cherry-pick and troop_control(action="undo") updates warm bar
    nextApplyMode = "cherry-pick";
    await troopControl.execute("tc-1", { action: "apply" }, undefined, undefined, c.ctx);
    assert.match(
      c.renderWidgetEntry(c.widgets[c.widgets.length - 1])[0],
      /2\/2 landed/,
    );
    await troopControl.execute("tc-2", { action: "undo" }, undefined, undefined, c.ctx);
    assert.match(
      c.renderWidgetEntry(c.widgets[c.widgets.length - 1])[0],
      /reverted · ready for follow-ups/,
    );

    // Starting a new /troop run clears previous warm bar BEFORE startScout resolves (and stays cleared on scout failure)
    const runPromise = troopCmd.handler("run Next goal", c.ctx);
    await new Promise((r) => setImmediate(r));
    const clearedDuringScout = c.widgets[c.widgets.length - 1];
    assert.equal(clearedDuringScout?.content, undefined);
    assert.deepEqual(clearedDuringScout?.options, { placement: "belowEditor" });
    scoutReject!(new Error("scout failed"));
    await runPromise;
    assert.equal(c.widgets[c.widgets.length - 1]?.content, undefined);

    // Re-attach completed run, then /troop stop clears widget with belowEditor placement
    await troopCmd.handler("status", c.ctx);
    assert.ok(c.widgets[c.widgets.length - 1]?.content);
    await troopCmd.handler("stop", c.ctx);
    const stopWidget = c.widgets[c.widgets.length - 1];
    assert.equal(stopWidget?.content, undefined);
    assert.deepEqual(stopWidget?.options, { placement: "belowEditor" });

    // Unused variable guard
    void scoutResolve;

    // 2. Failed run mounts below-editor widget with diagnostic
    const { pi: piFail, events: evFail } = makeFakePi();
    const failedSnap = makeSnapshot({
      run: makeRun({ id: "run-fail", status: "failed", goal: "Broken migration" }),
      tasks: [makeTask({ id: "t2", title: "Migrate", status: "failed" })],
      activeWorkers: 0,
      lastDiagnostic: "SQLite constraint failed",
    });
    const { ctrl: failCtrl } = makeFakeController(failedSnap);
    let failStateCb: ((s: TroopStatusSnapshotLike) => void) | undefined;
    createPiTroopExtension({
      resolveRepoRoot: () => "/tmp/fake-repo",
      registerRoles: () => ({ ok: true, dispose() {} }),
      createFleetPublisher: (sid) => new FleetRunsPublisher(sid),
      createRunner: () => new FakeRunnerAdapter(),
      openActive: async (opts) => {
        failStateCb = opts.onStateChange;
        return failCtrl;
      },
    })(piFail);
    const cFail = makeFakeCtx();
    await evFail.get("session_start")?.({ type: "session_start" }, cFail.ctx);
    failStateCb?.(failedSnap);
    const failLines = cFail.renderWidgetEntry(cFail.widgets[cFail.widgets.length - 1]);
    assert.match(failLines[0], /failed · 0\/1 · 1 failed/);
    assert.ok(failLines.some((l) => /t2 · Migrate — SQLite constraint failed/.test(l)));

    // 3. TroopLifecycleCoordinator: beginNewRun clears prior run's lastLanding & in-flight terminal flow respects generation guard
    const { pi: piLife, sentMessages } = makeFakePi();
    const refreshCalls: Array<TroopStatusSnapshotLike | null> = [];
    const coord = new TroopLifecycleCoordinator({
      pi: piLife,
      refreshWidget: (_ctx, snap) => refreshCalls.push(snap),
    });

    coord.setLandingState({
      runId: "old-run",
      status: "applied",
      strategyUsed: "ff",
    });
    coord.beginNewRun("new-run");
    assert.equal(coord.getLandingState(), null);

    // Start handleTerminal with a deferred apply() and cancel via clearWarmState() mid-flight
    let resolveApply!: (res: { ok: boolean; mode: "ff"; strategyUsed: "ff" }) => void;
    const deferredSnap = makeSnapshot({
      run: makeRun({ id: "run-inflight", status: "completed" }),
      tasks: [makeTask({ id: "t0", status: "integrated" })],
      activeWorkers: 0,
    });
    const { ctrl: deferredCtrl } = makeFakeController(deferredSnap);
    deferredCtrl.apply = () =>
      new Promise((resolve) => {
        resolveApply = resolve;
      });

    const cLife = makeFakeCtx();
    const terminalPromise = coord.handleTerminal(
      deferredCtrl,
      deferredSnap,
      cLife.ctx,
    );
    const refreshCountBeforeStop = refreshCalls.length;
    const msgCountBeforeStop = sentMessages.length;

    // Simulate /troop stop while auto-apply is in flight
    coord.clearWarmState();
    resolveApply({ ok: true, mode: "ff", strategyUsed: "ff" });
    const landingRes = await terminalPromise;

    assert.equal(landingRes, undefined);
    assert.equal(coord.getLandingState(), null);
    assert.equal(refreshCalls.length, refreshCountBeforeStop);
    assert.equal(sentMessages.length, msgCountBeforeStop);
  });
});
