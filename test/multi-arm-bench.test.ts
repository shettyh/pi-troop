import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  buildArmGlobalConfig,
  computePhaseTimingMetrics,
  computeRunTokenBreakdown,
  extractGradeAssertionCounts,
  extractRunMetrics,
  formatCompareMarkdown,
  gradeScenarioRepo,
  materializeScenarioRepo,
  modularCommerceScenario,
  parseArmConfigArgs,
  parseArmConfigSpec,
  parseCompareArms,
  runCli,
  runCompare,
  summarizeCompareReport,
  waveFanoutScenario,
  type CompareArmRunResult,
  type CompareScenarioRow,
  type GradeCommandOutput,
  type SwarmRunMetrics,
} from "../bench/index.ts";
import { resolveRunConfig } from "../src/config.ts";
import { TroopController } from "../src/controller.ts";
import {
  executeTroopScout,
  mergeBudgetState,
} from "../src/extension/scout-tool.ts";
import { FakeRunnerAdapter, type FakeRunHandle } from "../src/runner/fake.ts";
import { mapRpcUsage } from "../src/runner/pi-subagents-rpc-protocol.ts";
import { TroopStore } from "../src/store.ts";
import type { TroopEvent } from "../src/types.ts";
import type { PersistedTroopConfig } from "../src/user-config.ts";
import { WorktreeManager } from "../src/worktree.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

async function captureCli(
  argv: readonly string[],
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  let stdout = "";
  let stderr = "";
  const exitCode = await runCli(argv, {
    stdout: (chunk) => {
      stdout += chunk;
    },
    stderr: (chunk) => {
      stderr += chunk;
    },
  });
  return { exitCode, stdout, stderr };
}

describe("runner usage capture (cacheReadTokens, cacheWriteTokens, turns)", () => {
  it("extracts camelCase, short-key, and snake_case token/cache/turn fields plus nested cost.total", () => {
    assert.deepEqual(
      mapRpcUsage({
        input: 1200,
        output: 300,
        cacheRead: 9000,
        cacheWrite: 450,
        turns: 5,
        cost: 0.04,
      }),
      {
        inputTokens: 1200,
        outputTokens: 300,
        cacheReadTokens: 9000,
        cacheWriteTokens: 450,
        turns: 5,
        costUsd: 0.04,
      },
    );

    assert.deepEqual(
      mapRpcUsage({
        input_tokens: 800,
        output_tokens: 200,
        cache_read_input_tokens: 15000,
        cache_creation_input_tokens: 1200,
        turns: 3,
        cost: { total: 0.012 },
      }),
      {
        inputTokens: 800,
        outputTokens: 200,
        cacheReadTokens: 15000,
        cacheWriteTokens: 1200,
        turns: 3,
        costUsd: 0.012,
      },
    );
  });
});

describe("per-phase latency & token breakdown extraction (bench/runner.ts)", () => {
  it("computes scoutMs, waveMs, mergeWaitMs, verifyCmdMs, verifierMs, finalReviewMs, outsideControllerMs, and token totals", () => {
    const repoRoot = makeTempDir("pi-troop-phase-metrics-");
    const runId = "run-phase-1";
    const baseTs = Date.parse("2026-12-25T10:00:00.000Z");
    const isoAt = (offsetMs: number) => new Date(baseTs + offsetMs).toISOString();

    const store = new TroopStore(repoRoot, runId);
    try {
      store.createRun({
        goal: "Phase telemetry test",
        baseCommit: "1111111111111111111111111111111111111111",
        status: "completed",
        contractVersion: 1,
        contractSha256: "abc",
        createdAt: isoAt(0),
        config: resolveRunConfig(),
      });
      store.insertTasks([
        {
          id: "t1",
          title: "Task 1",
          description: "d1",
          dependsOn: [],
          ownedPaths: ["src/t1.ts"],
          acceptanceCriteria: ["ok"],
          status: "integrated",
        },
        {
          id: "t2",
          title: "Task 2",
          description: "d2",
          dependsOn: [],
          ownedPaths: ["src/t2.ts"],
          acceptanceCriteria: ["ok"],
          status: "integrated",
        },
      ]);
      store.addBudgetUsage(
        {
          inputTokens: 10_000,
          outputTokens: 2_500,
          cacheReadTokens: 40_000,
          cacheWriteTokens: 3_000,
          turns: 8,
          costUsd: 0,
        },
        true,
      );
      store.addBudgetUsage(
        {
          inputTokens: 4_000,
          outputTokens: 1_000,
          cacheReadTokens: 12_000,
          cacheWriteTokens: 500,
          turns: 3,
          costUsd: 0,
        },
        true,
      );

      const events: TroopEvent[] = [
        {
          schemaVersion: 1,
          timestamp: isoAt(0),
          runId,
          type: "run_created",
          goal: "Phase telemetry test",
          baseCommit: "1111111111111111111111111111111111111111",
        },
        {
          schemaVersion: 1,
          timestamp: isoAt(5_000),
          runId,
          type: "contract_frozen",
          contractVersion: 1,
          contractSha256: "abc",
          taskCount: 2,
        },
        {
          schemaVersion: 1,
          timestamp: isoAt(5_100),
          runId,
          type: "task_status_changed",
          taskId: "t1",
          from: "ready",
          to: "running",
        },
        {
          schemaVersion: 1,
          timestamp: isoAt(5_200),
          runId,
          type: "task_status_changed",
          taskId: "t2",
          from: "ready",
          to: "running",
        },
        {
          schemaVersion: 1,
          timestamp: isoAt(15_000),
          runId,
          type: "task_status_changed",
          taskId: "t1",
          from: "running",
          to: "queued_for_merge",
        },
        {
          schemaVersion: 1,
          timestamp: isoAt(15_050),
          runId,
          type: "task_status_changed",
          taskId: "t1",
          from: "queued_for_merge",
          to: "verifying",
        },
        {
          schemaVersion: 1,
          timestamp: isoAt(16_000),
          runId,
          type: "task_status_changed",
          taskId: "t2",
          from: "running",
          to: "queued_for_merge",
        },
        {
          schemaVersion: 1,
          timestamp: isoAt(17_050),
          runId,
          type: "verify_command_finished",
          phase: "per_merge",
          taskId: "t1",
          command: "npm test",
          exitCode: 0,
          durationMs: 1_800,
        },
        {
          schemaVersion: 1,
          timestamp: isoAt(25_050),
          runId,
          type: "verifier_verdict",
          taskId: "t1",
          attempt: 1,
          verdict: { pass: true, blockers: [], nonBlockingNotes: [] },
          verifierRetry: 0,
        },
        {
          schemaVersion: 1,
          timestamp: isoAt(25_150),
          runId,
          type: "task_status_changed",
          taskId: "t1",
          from: "verifying",
          to: "integrated",
        },
        {
          schemaVersion: 1,
          timestamp: isoAt(25_200),
          runId,
          type: "task_status_changed",
          taskId: "t2",
          from: "queued_for_merge",
          to: "verifying",
        },
        {
          schemaVersion: 1,
          timestamp: isoAt(27_200),
          runId,
          type: "verify_command_finished",
          phase: "per_merge",
          taskId: "t2",
          command: "npm test",
          exitCode: 0,
          durationMs: 1_900,
        },
        {
          schemaVersion: 1,
          timestamp: isoAt(27_250),
          runId,
          type: "verifier_skipped",
          taskId: "t2",
          attempt: 1,
          policy: "adaptive",
          reasons: ["low_risk_small_diff"],
        },
        {
          schemaVersion: 1,
          timestamp: isoAt(27_300),
          runId,
          type: "task_status_changed",
          taskId: "t2",
          from: "verifying",
          to: "integrated",
        },
        {
          schemaVersion: 1,
          timestamp: isoAt(27_400),
          runId,
          type: "run_status_changed",
          from: "running",
          to: "verifying_final",
        },
        {
          schemaVersion: 1,
          timestamp: isoAt(30_400),
          runId,
          type: "verify_command_finished",
          phase: "final",
          command: "npm test",
          exitCode: 0,
          durationMs: 2_900,
        },
        {
          schemaVersion: 1,
          timestamp: isoAt(42_400),
          runId,
          type: "final_verifier_verdict",
          verdict: { pass: true, blockers: [], nonBlockingNotes: [] },
          lenses: ["contracts", "correctness"],
          verifierRetry: 0,
        },
        {
          schemaVersion: 1,
          timestamp: isoAt(42_500),
          runId,
          type: "run_status_changed",
          from: "verifying_final",
          to: "completed",
        },
      ];
      for (const ev of events) {
        store.appendEvent(ev);
      }
    } finally {
      store.close();
    }

    // Pin updated_at in SQLite so durationMs equals the synthetic 42.5s timeline
    const db = new DatabaseSync(
      path.join(repoRoot, ".pi", "troop", runId, "state.sqlite"),
    );
    try {
      db.prepare("UPDATE runs SET updated_at = ? WHERE id = ?").run(
        isoAt(42_500),
        runId,
      );
    } finally {
      db.close();
    }

    const standalone = extractRunMetrics(repoRoot, runId);
    assert.equal(standalone.durationMs, 42_500);
    assert.deepEqual(standalone.phases, {
      scoutMs: 5_000,
      waveMs: 22_400,
      mergeWaitMs: 9_250, // t1: 50ms + t2: 9200ms
      verifyCmdMs: 6_600, // 1800 + 1900 + 2900
      verifierMs: 8_000, // t1: 25050 - 17050 (t2 skipped -> 0)
      finalReviewMs: 12_000, // 42400 - 30400
    });
    assert.equal(standalone.phases.outsideControllerMs, undefined);
    assert.deepEqual(standalone.tokens, {
      inputTokens: 14_000,
      outputTokens: 3_500,
      cacheReadTokens: 52_000,
      cacheWriteTokens: 3_500,
      totalTokens: 73_000,
      turns: 11,
    });

    // With outer Pi wall-clock bounds (started 20s before run_created, total 70s)
    const withOuter = extractRunMetrics(repoRoot, runId, {
      totalWallClockMs: 70_000,
      wallClockStartedAtMs: baseTs - 20_000,
    });
    assert.equal(withOuter.phases.outsideControllerMs, 27_500);
    assert.equal(withOuter.phases.scoutMs, 25_000); // 5s in-controller + 20s pre-dispatch
  });

  it("falls back to budget_updated events for legacy SQLite runs missing cache/turn fields on run.budget", () => {
    const tokens = computeRunTokenBreakdown(
      {
        budget: {
          spawnsUsed: 2,
          inputTokens: 5_000,
          outputTokens: 1_200,
          estimatedCostUsd: 0,
        },
      },
      [
        {
          schemaVersion: 1,
          timestamp: "2026-12-25T10:00:10.000Z",
          runId: "legacy-1",
          type: "budget_updated",
          role: "troop-worker",
          runnerRunId: "r1",
          usage: {
            inputTokens: 3_000,
            outputTokens: 800,
            cacheReadTokens: 18_000,
            cacheWriteTokens: 900,
            turns: 4,
            costUsd: 0,
          },
          totalBudget: {
            spawnsUsed: 1,
            inputTokens: 3_000,
            outputTokens: 800,
            estimatedCostUsd: 0,
          },
        },
        {
          schemaVersion: 1,
          timestamp: "2026-12-25T10:00:20.000Z",
          runId: "legacy-1",
          type: "budget_updated",
          role: "troop-verifier",
          runnerRunId: "r2",
          usage: {
            inputTokens: 2_000,
            outputTokens: 400,
            cacheReadTokens: 6_000,
            turns: 2,
            costUsd: 0,
          },
          totalBudget: {
            spawnsUsed: 2,
            inputTokens: 5_000,
            outputTokens: 1_200,
            estimatedCostUsd: 0,
          },
        },
      ],
    );

    assert.deepEqual(tokens, {
      inputTokens: 5_000,
      outputTokens: 1_200,
      cacheReadTokens: 24_000,
      cacheWriteTokens: 900,
      totalTokens: 31_100,
      turns: 6,
    });

    // Empty event stream produces zeroed non-negative phase breakdown
    const emptyPhases = computePhaseTimingMetrics(
      {
        createdAt: "2026-12-25T10:00:00.000Z",
        updatedAt: "2026-12-25T10:00:00.000Z",
      },
      [],
      [],
      0,
    );
    assert.deepEqual(emptyPhases, {
      scoutMs: 0,
      waveMs: 0,
      mergeWaitMs: 0,
      verifyCmdMs: 0,
      verifierMs: 0,
      finalReviewMs: 0,
    });
  });

  it("produces byte-identical baseCommit SHAs when materializeScenarioRepo shares commitDate", async () => {
    const commitDate = "2026-12-25T12:00:00.000Z";
    const repoA = await materializeScenarioRepo(waveFanoutScenario, undefined, {
      commitDate,
    });
    tempDirs.push(repoA.repoRoot);
    const repoB = await materializeScenarioRepo(waveFanoutScenario, undefined, {
      commitDate,
    });
    tempDirs.push(repoB.repoRoot);

    assert.notEqual(repoA.repoRoot, repoB.repoRoot);
    assert.equal(repoA.baseCommit, repoB.baseCommit);

    // Baseline hidden grading fails at module import (missing src/index.ts -> 0/1)
    const baselineGrade = await gradeScenarioRepo(
      waveFanoutScenario,
      repoA.repoRoot,
      repoA.baseCommit,
    );
    assert.equal(baselineGrade.passed, false);
    assert.equal(baselineGrade.assertionsPassed, 0);
    assert.equal(baselineGrade.assertionsTotal, 1);

    // Partial implementation where 3/4 hidden assertions pass surfaces 3/4 cleanly
    const partialDir = path.join(makeTempDir("pi-troop-partial-"), "repo");
    const partialRepo = await materializeScenarioRepo(
      waveFanoutScenario,
      partialDir,
      { commitDate },
    );
    assert.equal(partialRepo.baseCommit, repoA.baseCommit);

    // Apply all reference files except intentionally break counter.inc() return value
    const { execFileSync } = await import("node:child_process");
    const { mkdirSync } = await import("node:fs");
    for (const step of waveFanoutScenario.reference.steps) {
      for (const [relPath, content] of Object.entries(step.files)) {
        const patched =
          relPath === "src/collectors/counter.ts"
            ? content.replace("return total;\n    },", "return undefined as unknown as number;\n    },")
            : content;
        const full = path.join(partialRepo.repoRoot, relPath);
        mkdirSync(path.dirname(full), { recursive: true });
        writeFileSync(full, patched, "utf8");
      }
    }
    execFileSync("git", ["add", "-A"], { cwd: partialRepo.repoRoot });
    execFileSync(
      "git",
      [
        "-c",
        "user.name=test",
        "-c",
        "user.email=test@local",
        "-c",
        "commit.gpgsign=false",
        "commit",
        "--no-verify",
        "-m",
        "partial impl",
      ],
      { cwd: partialRepo.repoRoot },
    );

    const partialGrade = await gradeScenarioRepo(
      waveFanoutScenario,
      partialRepo.repoRoot,
      "HEAD",
    );
    assert.equal(partialGrade.passed, false);
    assert.equal(partialGrade.assertionsPassed, 3);
    assert.equal(partialGrade.assertionsTotal, 4);
  });
});

describe("assertion count extraction from grade command output", () => {
  it("parses Node spec and TAP test summaries and prioritizes __grade__ commands", () => {
    const commands: GradeCommandOutput[] = [
      {
        command: "node --test test/*.test.ts",
        exitCode: 0,
        durationMs: 120,
        stdout: "ℹ tests 6\nℹ pass 6\nℹ fail 0\n",
        stderr: "",
      },
      {
        command: "node --test __grade__/*.test.ts",
        exitCode: 1,
        durationMs: 140,
        stdout: "\x1b[32mℹ tests 4\x1b[0m\n\x1b[32mℹ pass 3\x1b[0m\n\x1b[31mℹ fail 1\x1b[0m\n",
        stderr: "",
      },
    ];
    assert.deepEqual(extractGradeAssertionCounts(commands), {
      passed: 3,
      total: 4,
    });

    // TAP fallback
    assert.deepEqual(
      extractGradeAssertionCounts([
        {
          command: "node --test __grade__/*.test.ts",
          exitCode: 1,
          durationMs: 80,
          stdout: "TAP version 13\nok 1 - alpha\nnot ok 2 - beta\nok 3 - gamma\n",
          stderr: "",
        },
      ]),
      { passed: 2, total: 3 },
    );
  });
});

describe("multi-arm --arm-config parsing, token ratios on $0 models, and scorecard rendering", () => {
  it("parses file-backed and inline-JSON --arm-config specs and validates errors strictly", () => {
    const dir = makeTempDir("pi-troop-arm-cfgs-");
    const tieredPath = path.join(dir, "tiered.json");
    writeFileSync(
      tieredPath,
      JSON.stringify({
        models: {
          scout: "google/gemini-2.5-flash:low",
          worker: {
            easy: "google/gemini-2.5-flash:low",
            medium: "google/gemini-2.5-pro:medium",
            hard: "google/gemini-2.5-pro:high",
          },
          verifier: "google/gemini-2.5-pro:medium",
        },
      }),
      "utf8",
    );

    const parsedFile = parseArmConfigSpec(`troop-tiered=${tieredPath}`);
    assert.equal(parsedFile.name, "troop-tiered");
    assert.equal(parsedFile.source, path.resolve(tieredPath));
    assert.deepEqual(parsedFile.config, {
      models: {
        scout: "google/gemini-2.5-flash:low",
        worker: {
          easy: "google/gemini-2.5-flash:low",
          medium: "google/gemini-2.5-pro:medium",
          hard: "google/gemini-2.5-pro:high",
        },
        verifier: "google/gemini-2.5-pro:medium",
      },
    });

    const parsedInline = parseArmConfigSpec(
      'troop-uniform={"models":{"default":"google/gemini-2.5-pro:high"}}',
    );
    assert.equal(parsedInline.name, "troop-uniform");
    assert.equal(parsedInline.source, "inline");
    assert.deepEqual(parsedInline.config, {
      models: { default: "google/gemini-2.5-pro:high" },
    });

    const map = parseArmConfigArgs([
      `troop-uniform={"models":{"default":"google/gemini-2.5-pro:high"}}`,
      `troop-tiered=${tieredPath}`,
    ]);
    assert.deepEqual(Object.keys(map), ["troop-uniform", "troop-tiered"]);

    // Rejects invalid specs, single arm override, duplicates, missing files, invalid config keys
    assert.throws(() => parseArmConfigSpec("no-equals"), /Invalid --arm-config/);
    assert.throws(
      () => parseArmConfigSpec('single={"models":{"default":"a/b"}}'),
      /built-in "single" arm/,
    );
    assert.throws(
      () => parseArmConfigSpec("troop-bad=/does/not/exist/troop.json"),
      /not found/i,
    );
    assert.throws(
      () => parseArmConfigSpec("troop-bad={not-json"),
      /Malformed inline JSON/,
    );
    assert.throws(
      () => parseArmConfigSpec('troop-bad={"unknownKey":true}'),
      /Unknown config key/,
    );
    assert.throws(
      () =>
        parseArmConfigArgs([
          'troop-a={"models":{"default":"a/b"}}',
          'troop-a={"models":{"default":"c/d"}}',
        ]),
      /Duplicate --arm-config/,
    );
  });

  it("resolves compare arms cleanly with and without --arm-config while staying backwards-compatible", () => {
    // 2-arm default when --arm-config is omitted
    assert.deepEqual(parseCompareArms(undefined), ["single", "troop"]);
    assert.deepEqual(parseCompareArms("single,troop"), ["single", "troop"]);
    assert.throws(() => parseCompareArms("single,bogus"), /Invalid compare arm/);

    // Multi-arm default when --arm-config is supplied
    assert.deepEqual(
      parseCompareArms(undefined, ["troop-uniform", "troop-tiered"]),
      ["single", "troop-uniform", "troop-tiered"],
    );
    assert.deepEqual(parseCompareArms(undefined, ["troop"]), [
      "single",
      "troop",
    ]);

    // Explicit --arms selects/reorders subset of built-in + custom arms
    assert.deepEqual(
      parseCompareArms("troop-tiered,single", ["troop-uniform", "troop-tiered"]),
      ["troop-tiered", "single"],
    );
    assert.throws(
      () => parseCompareArms("single,troop-missing", ["troop-tiered"]),
      /Valid arms: single, troop, troop-tiered/,
    );
  });

  it("merges CLI --model fallback only when armConfig.models.default is unset", () => {
    const tieredNoDefault: PersistedTroopConfig = {
      models: {
        scout: "google/gemini-2.5-flash:low",
        worker: { easy: "google/gemini-2.5-flash:low" },
      },
    };
    assert.deepEqual(
      buildArmGlobalConfig({
        model: "google/gemini-2.5-pro",
        thinking: "high",
        armConfig: tieredNoDefault,
      }),
      {
        models: {
          default: "google/gemini-2.5-pro:high",
          scout: "google/gemini-2.5-flash:low",
          worker: { easy: "google/gemini-2.5-flash:low" },
        },
      },
    );

    const explicitDefault: PersistedTroopConfig = {
      models: {
        default: "anthropic/claude-sonnet-4-5:medium",
        verifier: "anthropic/claude-opus-4-6:high",
      },
    };
    assert.deepEqual(
      buildArmGlobalConfig({
        model: "google/gemini-2.5-pro",
        thinking: "high",
        armConfig: explicitDefault,
      }),
      explicitDefault,
    );
  });

  it("computes input/output/total token ratios on $0 subscription providers, aggregates phases & assertions, and renders full Markdown", async () => {
    const seenDatesByScenario = new Map<string, Set<string>>();
    const seenArmConfigs: Record<string, PersistedTroopConfig | undefined> = {};

    const makeMetrics = (
      runId: string,
      phases: SwarmRunMetrics["phases"],
      cacheReadTokens: number,
      inputTokens: number,
      outputTokens: number,
    ): SwarmRunMetrics => ({
      runId,
      status: "completed",
      contractVersion: 1,
      workerExecutionMode: "delegation",
      tasksTotal: 5,
      tasksIntegrated: 5,
      tasksFailed: 0,
      tasksSkipped: 0,
      totalAttempts: 5,
      attemptsByOutcome: { integrated: 5 },
      stallDetections: 0,
      proposalsTotal: 0,
      proposalsApproved: 0,
      proposalsRejected: 0,
      proposalsDiscarded: 0,
      contractAmendments: 0,
      workerSteers: 0,
      reattachedWorkers: 0,
      blackboardCommitted: 0,
      budget: {
        spawnsUsed: 6,
        inputTokens,
        outputTokens,
        cacheReadTokens,
        cacheWriteTokens: 0,
        turns: 14,
        estimatedCostUsd: 0,
      },
      tokens: {
        inputTokens,
        outputTokens,
        cacheReadTokens,
        cacheWriteTokens: 0,
        totalTokens: inputTokens + outputTokens + cacheReadTokens,
        turns: 14,
      },
      phases,
      durationMs: 60_000,
      review: {
        verifierPolicy: "adaptive",
        finalAdversarialReview: true,
        verifiersRun: 1,
        verifiersSkipped: 4,
        verifierPassed: 1,
        verifierRejected: 0,
        finalReviewRun: true,
        finalReviewPassed: true,
        autoRemediationsUsed: 0,
        autoAmendmentsUsed: 0,
        singleAgentFastPath: false,
      },
      attribution: {
        totalFailures: 0,
        byBucket: {
          scout_bad_split: 0,
          worker_impl_bug: 0,
          merge_friction: 0,
          verifier_false_positive: 0,
          infra_or_runtime: 0,
        },
        attempts: [],
        falsePositiveChecks: 0,
        falsePositivesConfirmed: 0,
      },
    });

    const report = await runCompare({
      scenarios: [waveFanoutScenario, modularCommerceScenario],
      armConfigs: {
        "troop-uniform": {
          models: { default: "google/gemini-2.5-pro:high" },
        },
        "troop-tiered": {
          models: {
            scout: "google/gemini-2.5-flash:low",
            worker: {
              easy: "google/gemini-2.5-flash:low",
              medium: "google/gemini-2.5-pro:medium",
              hard: "google/gemini-2.5-pro:high",
            },
            verifier: "google/gemini-2.5-pro:medium",
          },
        },
      },
      executor: async (scenario, arm, opts): Promise<CompareArmRunResult> => {
        assert.ok(opts.baseCommitDate, "expected shared baseCommitDate per scenario");
        const dateSet = seenDatesByScenario.get(scenario.id) ?? new Set<string>();
        dateSet.add(opts.baseCommitDate);
        seenDatesByScenario.set(scenario.id, dateSet);
        seenArmConfigs[arm] = opts.armConfig;

        if (arm === "single") {
          return {
            scenarioId: scenario.id,
            arm,
            baseCommit: `sha-${scenario.id}`,
            passed: scenario.id === "modular-commerce",
            assertionsPassed: scenario.id === "wave-fanout" ? 1 : 6,
            assertionsTotal: scenario.id === "wave-fanout" ? 4 : 6,
            durationMs: 100_000,
            inputTokens: 50_000,
            outputTokens: 20_000,
            cacheReadTokens: 30_000,
            cacheWriteTokens: 0,
            estimatedCostUsd: 0, // $0 subscription provider!
            exitCode: 0,
            humanInterventions: 0,
            singleAgentFastPath: false,
          };
        }

        if (arm === "troop-uniform") {
          return {
            scenarioId: scenario.id,
            arm,
            baseCommit: `sha-${scenario.id}`,
            passed: scenario.id === "modular-commerce",
            assertionsPassed: scenario.id === "wave-fanout" ? 3 : 6,
            assertionsTotal: scenario.id === "wave-fanout" ? 4 : 6,
            durationMs: 200_000,
            inputTokens: 250_000,
            outputTokens: 40_000,
            cacheReadTokens: 110_000,
            cacheWriteTokens: 0,
            estimatedCostUsd: 0,
            exitCode: 0,
            metrics: makeMetrics(
              `uniform-${scenario.id}`,
              {
                scoutMs: 25_000,
                waveMs: 40_000,
                mergeWaitMs: 5_000,
                verifyCmdMs: 6_000,
                verifierMs: 10_000,
                finalReviewMs: 14_000,
                outsideControllerMs: 140_000,
              },
              110_000,
              250_000,
              40_000,
            ),
            humanInterventions: 0,
            singleAgentFastPath: false,
          };
        }

        // troop-tiered
        return {
          scenarioId: scenario.id,
          arm,
          baseCommit: `sha-${scenario.id}`,
          passed: true,
          assertionsPassed: scenario.id === "wave-fanout" ? 4 : 6,
          assertionsTotal: scenario.id === "wave-fanout" ? 4 : 6,
          durationMs: 80_000,
          inputTokens: 100_000,
          outputTokens: 25_000,
          cacheReadTokens: 75_000,
          cacheWriteTokens: 0,
          estimatedCostUsd: 0,
          exitCode: 0,
          metrics: makeMetrics(
            `tiered-${scenario.id}`,
            {
              scoutMs: 10_000,
              waveMs: 35_000,
              mergeWaitMs: 2_000,
              verifyCmdMs: 5_000,
              verifierMs: 6_000,
              finalReviewMs: 8_000,
              outsideControllerMs: 20_000,
            },
            75_000,
            100_000,
            25_000,
          ),
          humanInterventions: 0,
          singleAgentFastPath: false,
        };
      },
    });

    // Every scenario shared exactly one deterministic baseCommitDate across all 3 arms
    for (const scenario of [waveFanoutScenario, modularCommerceScenario]) {
      assert.equal(seenDatesByScenario.get(scenario.id)?.size, 1);
    }
    assert.equal(seenArmConfigs.single, undefined);
    assert.equal(
      seenArmConfigs["troop-uniform"]?.models?.default,
      "google/gemini-2.5-pro:high",
    );
    assert.equal(
      seenArmConfigs["troop-tiered"]?.models?.scout,
      "google/gemini-2.5-flash:low",
    );

    assert.deepEqual(report.arms, ["single", "troop-uniform", "troop-tiered"]);
    assert.ok(report.armConfigs?.["troop-uniform"]);
    assert.ok(report.armConfigs?.["troop-tiered"]);

    const single = report.summaries.find((s) => s.arm === "single")!;
    const uniform = report.summaries.find((s) => s.arm === "troop-uniform")!;
    const tiered = report.summaries.find((s) => s.arm === "troop-tiered")!;

    // Single totals (across 2 scenarios): in=100k, out=40k, cacheRead=60k, total=200k, assertions=7/10
    assert.equal(single.totalInputTokens, 100_000);
    assert.equal(single.totalOutputTokens, 40_000);
    assert.equal(single.totalCacheReadTokens, 60_000);
    assert.equal(single.totalTokens, 200_000);
    assert.equal(single.assertionsPassed, 7);
    assert.equal(single.assertionsTotal, 10);
    assert.equal(single.assertionPassRate, 0.7);
    assert.equal(single.costRatioVsSingle, undefined);

    // Uniform ($0 cost => costRatioVsSingle undefined, token ratios populated!)
    assert.equal(uniform.costRatioVsSingle, undefined);
    assert.equal(uniform.speedupVsSingle, 0.5);
    assert.equal(uniform.inputTokenRatioVsSingle, 5); // 500k / 100k
    assert.equal(uniform.outputTokenRatioVsSingle, 2); // 80k / 40k
    assert.equal(uniform.totalTokenRatioVsSingle, 4); // 800k / 200k
    assert.equal(uniform.assertionsPassed, 9);
    assert.equal(uniform.assertionsTotal, 10);
    assert.deepEqual(uniform.phaseTotalsMs, {
      scoutMs: 50_000,
      waveMs: 80_000,
      mergeWaitMs: 10_000,
      verifyCmdMs: 12_000,
      verifierMs: 20_000,
      finalReviewMs: 28_000,
      outsideControllerMs: 280_000,
    });

    // Tiered ($0 cost => speedup 1.25x, input 2.00x, output 1.25x, total 2.00x, assertions 10/10)
    assert.equal(tiered.costRatioVsSingle, undefined);
    assert.equal(tiered.speedupVsSingle, 1.25);
    assert.equal(tiered.inputTokenRatioVsSingle, 2); // 200k / 100k
    assert.equal(tiered.outputTokenRatioVsSingle, 1.25); // 50k / 40k
    assert.equal(tiered.totalTokenRatioVsSingle, 2); // 400k / 200k
    assert.equal(tiered.assertionsPassed, 10);
    assert.equal(tiered.assertionsTotal, 10);
    assert.equal(tiered.assertionPassRate, 1);

    const md = formatCompareMarkdown(report);
    assert.ok(md.includes("## Arm Configs"));
    assert.ok(md.includes("`troop-uniform`"));
    assert.ok(md.includes("`troop-tiered`"));
    assert.ok(md.includes("Tokens (in/out/cacheRead/total)"));
    assert.ok(md.includes("Token Ratios vs Single (in/out/total)"));
    assert.ok(md.includes("5.00x / 2.00x / 4.00x"));
    assert.ok(md.includes("2.00x / 1.25x / 2.00x"));
    assert.ok(md.includes("## Per-Phase Latency Breakdown"));
    assert.ok(md.includes("280.0s")); // uniform outsideControllerMs total
    assert.ok(md.includes("**FAIL** (3/4,")); // wave-fanout uniform assertion count
    assert.ok(md.includes("**FAIL** (1/4,")); // wave-fanout single assertion count
    assert.ok(md.includes("**PASS** (4/4,")); // wave-fanout tiered assertion count
  });

  it("extracts assertion counts from grade.commands even when CompareArmRunResult omits precomputed assertion fields", () => {
    const rows: CompareScenarioRow[] = [
      {
        scenarioId: "wave-fanout",
        title: "Plugin Metrics Pipeline",
        category: "parallel",
        arms: {
          single: {
            scenarioId: "wave-fanout",
            arm: "single",
            passed: false,
            durationMs: 10_000,
            inputTokens: 1_000,
            outputTokens: 500,
            estimatedCostUsd: 0,
            exitCode: 0,
            humanInterventions: 0,
            singleAgentFastPath: false,
            grade: {
              scenarioId: "wave-fanout",
              ref: "HEAD",
              commitSha: "abc",
              passed: false,
              durationMs: 100,
              commands: [
                {
                  command: "node --test __grade__/*.test.ts",
                  exitCode: 1,
                  durationMs: 100,
                  stdout: "ℹ tests 4\nℹ pass 1\nℹ fail 3\n",
                  stderr: "",
                },
              ],
            },
          },
        },
      },
    ];
    const [summary] = summarizeCompareReport(["single"], rows);
    assert.equal(summary?.assertionsPassed, 1);
    assert.equal(summary?.assertionsTotal, 4);
    assert.equal(summary?.assertionPassRate, 0.25);
  });

  it("surfaces --arm-config in bench CLI help and validates invalid CLI --arm-config flags cleanly", async () => {
    const helpRes = await captureCli(["help"]);
    assert.equal(helpRes.exitCode, 0);
    assert.ok(helpRes.stdout.includes("--arm-config"));

    const badSingle = await captureCli([
      "compare",
      "wave-fanout",
      "--arm-config",
      'single={"models":{"default":"a/b"}}',
    ]);
    assert.equal(badSingle.exitCode, 1);
    assert.match(badSingle.stderr, /built-in "single" arm/);

    const dupArm = await captureCli([
      "compare",
      "wave-fanout",
      "--arm-config",
      'troop-a={"models":{"default":"a/b"}}',
      "--arm-config",
      'troop-a={"models":{"default":"c/d"}}',
    ]);
    assert.equal(dupArm.exitCode, 1);
    assert.match(dupArm.stderr, /Duplicate --arm-config/);

    const unknownArm = await captureCli([
      "compare",
      "wave-fanout",
      "--arm-config",
      'troop-tiered={"models":{"scout":"a/b:low"}}',
      "--arms",
      "single,troop-nope",
    ]);
    assert.equal(unknownArm.exitCode, 1);
    assert.match(unknownArm.stderr, /Invalid compare arm "troop-nope"/);
  });

  it("handles final_verifier_skipped (0ms finalReviewMs) and surfaces cache tokens + phases in grade CLI text output", async () => {
    const repoRoot = makeTempDir("pi-troop-grade-phases-");
    const { repoRoot: matRoot, baseCommit } = await materializeScenarioRepo(
      waveFanoutScenario,
      path.join(repoRoot, "repo"),
    );
    const runId = "run-grade-phases";
    const baseTs = Date.parse("2026-12-25T11:00:00.000Z");
    const isoAt = (offsetMs: number) => new Date(baseTs + offsetMs).toISOString();

    const store = new TroopStore(matRoot, runId);
    try {
      store.createRun({
        goal: waveFanoutScenario.goal,
        baseCommit,
        status: "completed",
        contractVersion: 1,
        contractSha256: "abc",
        createdAt: isoAt(0),
        config: resolveRunConfig(),
      });
      store.insertTasks([
        {
          id: "t0",
          title: "Types",
          description: "Types",
          dependsOn: [],
          ownedPaths: ["src/types.ts"],
          acceptanceCriteria: ["ok"],
          status: "integrated",
        },
      ]);
      store.addBudgetUsage(
        {
          inputTokens: 2_000,
          outputTokens: 600,
          cacheReadTokens: 12_000,
          cacheWriteTokens: 500,
          turns: 4,
          costUsd: 0,
        },
        true,
      );
      const events: TroopEvent[] = [
        {
          schemaVersion: 1,
          timestamp: isoAt(0),
          runId,
          type: "run_created",
          goal: waveFanoutScenario.goal,
          baseCommit,
        },
        {
          schemaVersion: 1,
          timestamp: isoAt(1_000),
          runId,
          type: "contract_frozen",
          contractVersion: 1,
          contractSha256: "abc",
          taskCount: 1,
        },
        {
          schemaVersion: 1,
          timestamp: isoAt(8_000),
          runId,
          type: "run_status_changed",
          from: "running",
          to: "verifying_final",
        },
        {
          schemaVersion: 1,
          timestamp: isoAt(10_000),
          runId,
          type: "verify_command_finished",
          phase: "final",
          command: "node --test test/*.test.ts",
          exitCode: 0,
          durationMs: 1_900,
        },
        {
          schemaVersion: 1,
          timestamp: isoAt(10_100),
          runId,
          type: "recovery_action",
          action: "final_verifier_skipped",
          details: "docs_or_tests_only",
        },
        {
          schemaVersion: 1,
          timestamp: isoAt(10_200),
          runId,
          type: "run_status_changed",
          from: "verifying_final",
          to: "completed",
        },
      ];
      for (const ev of events) store.appendEvent(ev);
    } finally {
      store.close();
    }

    const db = new DatabaseSync(
      path.join(matRoot, ".pi", "troop", runId, "state.sqlite"),
    );
    try {
      db.prepare("UPDATE runs SET updated_at = ? WHERE id = ?").run(
        isoAt(10_200),
        runId,
      );
    } finally {
      db.close();
    }

    const metrics = extractRunMetrics(matRoot, runId);
    assert.equal(metrics.phases.finalReviewMs, 0);
    assert.equal(metrics.phases.verifyCmdMs, 1_900);
    assert.equal(metrics.phases.scoutMs, 1_000);
    assert.equal(metrics.phases.waveMs, 7_000);

    const gradeRes = await captureCli([
      "grade",
      "wave-fanout",
      "--repo",
      matRoot,
    ]);
    assert.equal(gradeRes.exitCode, 1); // baseline repo fails hidden tests
    assert.match(gradeRes.stdout, /\+12000cacheRead\/\+500cacheWrite, total=15100/);
    assert.match(gradeRes.stdout, /turns=4/);
    assert.match(gradeRes.stdout, /Phases:\s+scout=1\.00s, wave=7\.00s/);
  });
});

describe("scout & external budget parity (cacheReadTokens, cacheWriteTokens, turns)", () => {
  it("accumulates and merges optional cache/turn fields in executeTroopScout and mergeBudgetState while keeping legacy shape when omitted", async () => {
    // Legacy merge without optional fields keeps exact 4-field shape
    const legacyMerged = mergeBudgetState(
      { spawnsUsed: 1, inputTokens: 100, outputTokens: 20, estimatedCostUsd: 0.01 },
      { spawnsUsed: 2, inputTokens: 300, outputTokens: 80, estimatedCostUsd: 0.02 },
    );
    assert.deepEqual(legacyMerged, {
      spawnsUsed: 3,
      inputTokens: 400,
      outputTokens: 100,
      estimatedCostUsd: 0.03,
    });
    assert.equal("cacheReadTokens" in legacyMerged, false);
    assert.equal("cacheWriteTokens" in legacyMerged, false);
    assert.equal("turns" in legacyMerged, false);

    // Cache-aware merge preserves & sums optional fields across mixed legacy/new operands
    const mixedMerged = mergeBudgetState(legacyMerged, {
      spawnsUsed: 1,
      inputTokens: 50,
      outputTokens: 25,
      cacheReadTokens: 4_200,
      cacheWriteTokens: 350,
      turns: 3,
      estimatedCostUsd: 0,
    });
    assert.equal(mixedMerged.cacheReadTokens, 4_200);
    assert.equal(mixedMerged.cacheWriteTokens, 350);
    assert.equal(mixedMerged.turns, 3);

    const preservedMerged = mergeBudgetState(mixedMerged, {
      spawnsUsed: 1,
      inputTokens: 10,
      outputTokens: 5,
      estimatedCostUsd: 0,
    });
    assert.equal(preservedMerged.cacheReadTokens, 4_200);
    assert.equal(preservedMerged.cacheWriteTokens, 350);
    assert.equal(preservedMerged.turns, 3);

    // executeTroopScout accumulates cacheReadTokens/cacheWriteTokens/turns into usageDelta
    const repoRoot = makeTempDir("pi-troop-scout-budget-");
    const { repoRoot: matRoot } = await materializeScenarioRepo(
      waveFanoutScenario,
      path.join(repoRoot, "repo"),
    );
    const missingGlobalCfg = path.join(repoRoot, "missing-global.json");

    let callIdx = 0;
    const runner = new FakeRunnerAdapter({
      onSpawn: (_req, handle) => {
        callIdx += 1;
        if (callIdx === 1) {
          handle.complete({
            output: "Findings 1",
            usage: {
              inputTokens: 500,
              outputTokens: 120,
              cacheReadTokens: 8_000,
              cacheWriteTokens: 600,
              turns: 2,
              costUsd: 0,
            },
          });
        } else {
          handle.complete({
            output: "Findings 2",
            usage: {
              inputTokens: 300,
              outputTokens: 80,
              cacheReadTokens: 2_500,
              turns: 1,
              costUsd: 0.01,
            },
          });
        }
      },
    });

    const res = await executeTroopScout(
      {
        queries: [
          { id: "q1", topic: "Topic 1", question: "Q1" },
          { id: "q2", topic: "Topic 2", question: "Q2" },
        ],
      },
      {
        repoRoot: matRoot,
        runner,
        userConfigOpts: { env: { PI_TROOP_GLOBAL_CONFIG: missingGlobalCfg } },
      },
    );

    assert.equal(res.ok, true);
    assert.equal(res.usageDelta.spawnsUsed, 2);
    assert.equal(res.usageDelta.inputTokens, 800);
    assert.equal(res.usageDelta.outputTokens, 200);
    assert.equal(res.usageDelta.cacheReadTokens, 10_500);
    assert.equal(res.usageDelta.cacheWriteTokens, 600);
    assert.equal(res.usageDelta.turns, 3);
    assert.ok(Math.abs(res.usageDelta.estimatedCostUsd - 0.01) < 1e-9);
  });

  it("forwards cacheReadTokens/cacheWriteTokens/turns through createFromPlan initialBudget and recordExternalBudget without dropping existing counters", async () => {
    const tmp = makeTempDir("pi-troop-ctrl-ext-budget-");
    const { repoRoot } = await materializeScenarioRepo(
      waveFanoutScenario,
      path.join(tmp, "repo"),
    );
    const cacheRoot = path.join(tmp, "cache");
    const wm = await WorktreeManager.create(repoRoot, { cacheRoot });

    let workerHandle: FakeRunHandle | undefined;
    const runner = new FakeRunnerAdapter({
      onSpawn: (_req, handle) => {
        workerHandle = handle;
      },
    });

    const controller = await TroopController.createFromPlan(
      {
        goal: "Verify external budget parity",
        contractsMarkdown: "# Contracts\n",
        tasks: [
          {
            id: "t1",
            title: "Task 1",
            description: "Work on src/types.ts",
            ownedPaths: ["src/types.ts"],
            acceptanceCriteria: ["ok"],
          },
        ],
      },
      {
        repoRoot,
        worktreeManager: wm,
        runner,
        config: { verifierPolicy: "off" },
        initialBudget: {
          spawnsUsed: 2,
          inputTokens: 800,
          outputTokens: 200,
          cacheReadTokens: 10_500,
          cacheWriteTokens: 600,
          turns: 3,
          estimatedCostUsd: 0.01,
        },
      },
    );

    try {
      const deadline = Date.now() + 5_000;
      while (!workerHandle && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.ok(workerHandle, "worker should spawn");

      const seeded = controller.getSnapshot().run.budget;
      assert.equal(seeded.cacheReadTokens, 10_500);
      assert.equal(seeded.cacheWriteTokens, 600);
      assert.equal(seeded.turns, 3);

      // Mid-wave external scout budget WITH cacheRead/cacheWrite/turns (costUsd=0)
      const afterScout = await controller.recordExternalBudget(
        "mid-wave-scout-1",
        {
          spawnsUsed: 1,
          inputTokens: 400,
          outputTokens: 100,
          cacheReadTokens: 5_000,
          cacheWriteTokens: 250,
          turns: 2,
          estimatedCostUsd: 0,
        },
      );
      assert.ok(afterScout);
      assert.equal(afterScout!.budget.cacheReadTokens, 15_500);
      assert.equal(afterScout!.budget.cacheWriteTokens, 850);
      assert.equal(afterScout!.budget.turns, 5);

      // Verify budget_updated audit event carries cacheReadTokens/cacheWriteTokens/turns
      const scoutEvent = controller
        .getRecentAuditEvents(50)
        .find(
          (e) =>
            e.type === "budget_updated" && e.runnerRunId === "mid-wave-scout-1",
        );
      assert.ok(scoutEvent && scoutEvent.type === "budget_updated");
      assert.equal(scoutEvent.usage.cacheReadTokens, 5_000);
      assert.equal(scoutEvent.usage.cacheWriteTokens, 250);
      assert.equal(scoutEvent.usage.turns, 2);

      // Subsequent external budget WITHOUT cache/turns MUST preserve existing counters
      const afterLegacy = await controller.recordExternalBudget(
        "mid-wave-scout-legacy",
        {
          spawnsUsed: 1,
          inputTokens: 100,
          outputTokens: 50,
          estimatedCostUsd: 0.005,
        },
      );
      assert.ok(afterLegacy);
      assert.equal(afterLegacy!.budget.cacheReadTokens, 15_500);
      assert.equal(afterLegacy!.budget.cacheWriteTokens, 850);
      assert.equal(afterLegacy!.budget.turns, 5);

      // Cache-only external delta (zero input/output/cost/spawns) is NOT silently dropped
      const afterCacheOnly = await controller.recordExternalBudget(
        "mid-wave-cache-only",
        {
          cacheReadTokens: 1_000,
          turns: 1,
        },
      );
      assert.ok(afterCacheOnly);
      assert.equal(afterCacheOnly!.budget.cacheReadTokens, 16_500);
      assert.equal(afterCacheOnly!.budget.cacheWriteTokens, 850);
      assert.equal(afterCacheOnly!.budget.turns, 6);

      // Complete worker cleanly and wait for its usage to be recorded before aborting
      workerHandle!.complete({
        usage: {
          inputTokens: 700,
          outputTokens: 150,
          cacheReadTokens: 3_500,
          cacheWriteTokens: 150,
          turns: 4,
          costUsd: 0.02,
        },
      });
      const usageDeadline = Date.now() + 5_000;
      while (
        controller.getSnapshot().run.budget.inputTokens < 2_000 &&
        Date.now() < usageDeadline
      ) {
        await new Promise((r) => setTimeout(r, 20));
      }
      await controller.abort();

      const metrics = extractRunMetrics(repoRoot, controller.runId);
      assert.equal(metrics.tokens.inputTokens, 2_000);
      assert.equal(metrics.tokens.outputTokens, 500);
      assert.equal(metrics.tokens.cacheReadTokens, 20_000);
      assert.equal(metrics.tokens.cacheWriteTokens, 1_000);
      assert.equal(metrics.tokens.totalTokens, 23_500);
      assert.equal(metrics.tokens.turns, 10);
    } finally {
      await controller.shutdown();
    }
  });
});
