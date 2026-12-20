import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  DRY_RUN_PLAN_REL_PATH,
  SCOUT_EVAL_CASES,
  antiSwarmOffByOneScenario,
  buildArmGlobalConfig,
  buildComparePrompt,
  buildFailureAttribution,
  buildScoutEvalGlobalConfig,
  buildSoloDecisionScoutDraft,
  classifyAttemptFailure,
  computeCriticalPathLength,
  computeTroopSingleAgentFastPath,
  detectVerifierFalsePositives,
  extractAdaptiveReviewMetrics,
  formatCompareMarkdown,
  formatScoutEvalMarkdown,
  loadDryRunPlanFromRepo,
  materializeScenarioRepo,
  modularCommerceScenario,
  parseCompareArms,
  parseDryRunPlanToScoutDraft,
  parsePiJsonStream,
  runCli,
  runCompare,
  runScoutEval,
  scoreScoutDraft,
  waveFanoutScenario,
  type CompareArmRunResult,
  type ScoutDraft,
  type ScoutEvalReport,
} from "../bench/index.ts";
import { resolveRunConfig } from "../src/config.ts";
import { buildCleanGitEnv } from "../src/io.ts";
import { TroopStore } from "../src/store.ts";
import { validatePersistedConfig } from "../src/user-config.ts";
import type {
  SwarmRun,
  TaskAttempt,
  TaskNode,
  TroopEvent,
} from "../src/types.ts";

const execFileAsync = promisify(execFile);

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
    stdout: (c) => {
      stdout += c;
    },
    stderr: (c) => {
      stderr += c;
    },
  });
  return { exitCode, stdout, stderr };
}

function makeAttempt(
  outcome: TaskAttempt["outcome"],
  extra: Partial<TaskAttempt> = {},
): TaskAttempt {
  return {
    attempt: 1,
    contractVersion: 1,
    baseIntegrationSha: "aaa111",
    attemptBaseSha: "aaa111",
    outcome,
    summary: `summary for ${outcome}`,
    startedAt: "2026-12-13T00:00:00.000Z",
    endedAt: "2026-12-13T00:00:10.000Z",
    ...extra,
  };
}

function makeTask(id: string, attempts: TaskAttempt[]): TaskNode {
  return {
    id,
    title: `Task ${id}`,
    description: "desc",
    dependsOn: [],
    ownedPaths: ["src/a.ts"],
    acceptanceCriteria: ["passes"],
    leaseHeld: false,
    status: "integrated",
    attempts,
  };
}

describe("MAST failure attribution and adaptive review telemetry", () => {
  it("classifies attempt failures into MAST root-cause buckets", () => {
    const task = makeTask("auth", [
      makeAttempt("scope_violation", { attempt: 1 }),
      makeAttempt("contract_blocked", { attempt: 2 }),
      makeAttempt("rebase_conflict", { attempt: 3 }),
      makeAttempt("verify_cmd_failed", { attempt: 4 }),
      makeAttempt("verifier_rejected", {
        attempt: 5,
        verdict: {
          pass: false,
          blockers: [],
          escalation: { kind: "contract_gap", summary: "missing tenantId" },
          nonBlockingNotes: [],
        },
      }),
      makeAttempt("verifier_rejected", {
        attempt: 6,
        workerHeadSha: "deadbeef1234",
        verdict: {
          pass: false,
          blockers: [
            {
              category: "correctness_bug",
              path: "src/a.ts",
              description: "off by one",
              requiredFix: "use <",
            },
          ],
          nonBlockingNotes: [],
        },
      }),
      makeAttempt("worker_error", { attempt: 7 }),
      makeAttempt("integrated", { attempt: 8 }),
    ]);

    assert.equal(classifyAttemptFailure(task, task.attempts[7]!), null);

    const summary = buildFailureAttribution([task]);
    assert.equal(summary.totalFailures, 7);
    assert.equal(summary.byBucket.scout_bad_split, 3); // scope_violation + contract_blocked + contract_gap
    assert.equal(summary.byBucket.merge_friction, 1);
    assert.equal(summary.byBucket.worker_impl_bug, 2); // verify_cmd_failed + normal verifier_rejected
    assert.equal(summary.byBucket.infra_or_runtime, 1);
    assert.equal(summary.byBucket.verifier_false_positive, 0);
  });

  it("reclassifies verifier_rejected attempts as verifier_false_positive when hidden tests pass", async () => {
    const task = makeTask("paginator", [
      makeAttempt("verifier_rejected", {
        attempt: 1,
        verifiedIntegrationSha: "goodsha1234567890",
        verdict: {
          pass: false,
          blockers: [
            {
              category: "correctness_bug",
              path: "src/paginator.ts",
              description: "pedantic nit",
              requiredFix: "style change",
            },
          ],
          nonBlockingNotes: [],
        },
      }),
      makeAttempt("verifier_rejected", {
        attempt: 2,
        workerHeadSha: "badsha9999999999",
      }),
      makeAttempt("verifier_rejected", {
        attempt: 3,
        workerHeadSha: "missing_gc_sha",
      }),
    ]);

    const initial = buildFailureAttribution([task]);
    assert.equal(initial.byBucket.worker_impl_bug, 3);

    const enriched = await detectVerifierFalsePositives(
      antiSwarmOffByOneScenario,
      "/tmp/fake-repo",
      initial,
      async (_scenario, _repoRoot, ref) => {
        if (ref === "missing_gc_sha") {
          throw new Error("git rev-parse failed");
        }
        return {
          scenarioId: antiSwarmOffByOneScenario.id,
          ref,
          commitSha: ref,
          passed: ref === "goodsha1234567890",
          durationMs: 12,
          commands: [],
        };
      },
    );

    assert.equal(enriched.falsePositiveChecks, 2);
    assert.equal(enriched.falsePositivesConfirmed, 1);
    assert.equal(enriched.byBucket.verifier_false_positive, 1);
    assert.equal(enriched.byBucket.worker_impl_bug, 2);
    assert.equal(enriched.attempts[0]!.falsePositiveConfirmed, true);
    assert.equal(enriched.attempts[1]!.falsePositiveConfirmed, false);
    assert.equal(enriched.attempts[2]!.falsePositiveChecked, false);
  });

  it("extracts adaptive review metrics and single-agent fast-path detection", () => {
    const run: SwarmRun = {
      schemaVersion: 1,
      id: "run-review-1",
      goal: "test",
      baseCommit: "abc",
      integrationBranch: "troop/run-review-1/integration",
      expectedIntegrationSha: "abc",
      contractVersion: 1,
      contractSha256: "sha",
      status: "completed",
      autoRemediationsUsed: 1,
      autoAmendmentsUsed: 0,
      createdAt: "2026-12-13T00:00:00.000Z",
      updatedAt: "2026-12-13T00:01:00.000Z",
      config: resolveRunConfig(),
      budget: {
        spawnsUsed: 4,
        inputTokens: 1000,
        outputTokens: 500,
        estimatedCostUsd: 0.05,
      },
    };
    const events: TroopEvent[] = [
      {
        schemaVersion: 1,
        timestamp: "2026-12-13T00:00:10.000Z",
        runId: run.id,
        type: "verifier_skipped",
        taskId: "t1",
        attempt: 1,
        policy: "adaptive",
        reasons: ["low_risk_small_diff"],
      },
      {
        schemaVersion: 1,
        timestamp: "2026-12-13T00:00:20.000Z",
        runId: run.id,
        type: "verifier_verdict",
        taskId: "t2",
        attempt: 1,
        verdict: { pass: true, blockers: [], nonBlockingNotes: [] },
        verifierRetry: 0,
      },
      {
        schemaVersion: 1,
        timestamp: "2026-12-13T00:00:30.000Z",
        runId: run.id,
        type: "final_verifier_verdict",
        verdict: { pass: true, blockers: [], nonBlockingNotes: [] },
        lenses: ["contracts", "correctness"],
        verifierRetry: 0,
      },
    ];

    const review = extractAdaptiveReviewMetrics(
      { ...run, status: "aborted" },
      [],
      events,
    );

    assert.equal(review.verifierPolicy, "adaptive");
    assert.equal(review.verifiersRun, 1);
    assert.equal(review.verifiersSkipped, 1);
    assert.equal(review.verifierPassed, 1);
    assert.equal(review.verifierRejected, 0);
    assert.equal(review.finalReviewRun, true);
    assert.equal(review.finalReviewPassed, true);
    assert.equal(review.autoRemediationsUsed, 1);
    assert.equal(review.singleAgentFastPath, true);
  });

  it("grade --check-fp detects verifier_false_positive end-to-end against a real git repo + SQLite store", async () => {
    const { repoRoot, baseCommit } = await materializeScenarioRepo(
      antiSwarmOffByOneScenario,
    );
    tempDirs.push(repoRoot);

    // Create a valid passing commit on a branch so its SHA is resolvable by git archive
    const step = antiSwarmOffByOneScenario.reference.steps[0]!;
    for (const [relPath, content] of Object.entries(step.files)) {
      writeFileSync(path.join(repoRoot, relPath), content, "utf8");
    }
    const env = buildCleanGitEnv();
    await execFileAsync("git", ["add", "-A"], { cwd: repoRoot, env });
    await execFileAsync(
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
        "fix paginator",
      ],
      { cwd: repoRoot, env },
    );
    const fixedSha = (
      await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: repoRoot, env })
    ).stdout.trim();

    // Record a SwarmRun with a verifier_rejected attempt pointing to that passing commit!
    const runId = "run-fp-check";
    const store = new TroopStore(repoRoot, runId);
    try {
      store.createRun({
        goal: antiSwarmOffByOneScenario.goal,
        baseCommit,
        expectedIntegrationSha: fixedSha,
        contractVersion: 1,
        contractSha256: "abc",
        status: "completed",
        config: resolveRunConfig(),
      });
      store.insertTasks([
        {
          id: "paginator",
          title: "Fix paginator",
          description: "Fix boundary bugs",
          dependsOn: [],
          ownedPaths: ["src/paginator.ts", "test/paginator.test.ts"],
          acceptanceCriteria: ["passes"],
          status: "integrated",
        },
      ]);
      store.recordAttempt(
        "paginator",
        makeAttempt("verifier_rejected", {
          attempt: 1,
          verifiedIntegrationSha: fixedSha,
        }),
      );
      store.recordAttempt(
        "paginator",
        makeAttempt("integrated", {
          attempt: 2,
          verifiedIntegrationSha: fixedSha,
        }),
      );
    } finally {
      store.close();
    }

    const res = await captureCli([
      "grade",
      "anti-swarm-offbyone",
      "--repo",
      repoRoot,
      "--check-fp",
      "--json",
    ]);
    assert.equal(res.exitCode, 0, res.stderr);
    const parsed = JSON.parse(res.stdout) as {
      passed: boolean;
      metrics: {
        attribution: {
          falsePositiveChecks: number;
          falsePositivesConfirmed: number;
          byBucket: { verifier_false_positive: number };
        };
      };
    };
    assert.equal(parsed.passed, true);
    assert.equal(parsed.metrics.attribution.falsePositiveChecks, 1);
    assert.equal(parsed.metrics.attribution.falsePositivesConfirmed, 1);
    assert.equal(parsed.metrics.attribution.byBucket.verifier_false_positive, 1);
  });
});

describe("Pi JSON stream parser and JSON extractor", () => {
  it("aggregates usage across message_end events and extracts final assistant text", () => {
    const stream = [
      JSON.stringify({ type: "session", id: "sess-1" }),
      JSON.stringify({
        type: "message_end",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "Inspecting files..." }],
          usage: {
            input: 1200,
            output: 150,
            cacheRead: 300,
            cost: { total: 0.0045 },
          },
        },
      }),
      JSON.stringify({
        type: "message_end",
        message: {
          role: "assistant",
          content: [
            { type: "text", text: '```json\n{"hello":"world","n":42}\n```' },
          ],
          usage: {
            input: 2000,
            output: 400,
            cost: { total: 0.0085 },
          },
        },
      }),
    ].join("\n");

    const parsed = parsePiJsonStream(stream);
    assert.equal(parsed.turns, 2);
    assert.equal(parsed.inputTokens, 3200);
    assert.equal(parsed.outputTokens, 550);
    assert.equal(parsed.cacheReadTokens, 300);
    assert.ok(Math.abs(parsed.estimatedCostUsd - 0.013) < 1e-9);
    assert.equal(parsed.errorMessage, undefined);
    assert.equal(parsed.assistantText, '```json\n{"hello":"world","n":42}\n```');
  });

  it("captures provider errorMessage when stopReason is error even with exit 0", () => {
    const stream = JSON.stringify({
      type: "message_end",
      message: {
        role: "assistant",
        content: [],
        stopReason: "error",
        errorMessage: "429 quota exceeded",
      },
    });
    const parsed = parsePiJsonStream(stream);
    assert.equal(parsed.assistantText, "");
    assert.equal(parsed.errorMessage, "429 quota exceeded");
  });
});

describe("scout-eval scorer and replay suite", () => {
  it("computes DAG critical path length accurately", () => {
    assert.equal(computeCriticalPathLength([]), 0);
    assert.equal(
      computeCriticalPathLength([
        { id: "a", dependsOn: [] },
        { id: "b", dependsOn: ["a"] },
        { id: "c", dependsOn: ["a"] },
        { id: "d", dependsOn: ["b", "c"] },
      ]),
      3,
    );
  });

  it("penalizes routing errors, broad ownedPaths, overlapping sibling leases, and generic task IDs", () => {
    const evalCase = SCOUT_EVAL_CASES.find((c) => c.id === "modular-commerce")!;
    const badDraft: ScoutDraft = {
      swarmRecommendation: {
        recommended: false, // wrong routing!
        rationale: "bad guess",
      },
      contractsMarkdown: "# Contracts\nOnly mentions CheckoutV2Request.",
      tasks: [
        {
          id: "t0", // generic ID
          title: "Do half",
          description: "desc",
          dependsOn: [],
          ownedPaths: ["src/**"], // overly broad!
          acceptanceCriteria: ["done"],
        },
        {
          id: "t1", // generic ID + overlaps with independent sibling t0!
          title: "Do other half",
          description: "desc",
          dependsOn: [],
          ownedPaths: ["src/discounts/v2-stacking.ts"],
          acceptanceCriteria: ["done"],
        },
      ],
      suggestedPerMergeVerifyCommands: ["npm test"],
      suggestedFinalVerifyCommands: ["npm test"],
      assumptions: [],
      risks: [],
    };

    const score = scoreScoutDraft(evalCase, badDraft);
    assert.equal(score.schemaValid, true);
    assert.equal(score.routingCorrect, false);
    assert.ok(score.broadPatterns.includes("t0:src/**"));
    assert.ok(score.overlappingSiblingPairs.includes("t0<->t1"));
    assert.deepEqual(score.genericTaskIds, ["t0", "t1"]);
    assert.equal(score.slugScore, 0);
    assert.ok(score.contractCoverage < 0.5);
    assert.ok(score.compositeScore < 50);
  });

  it("runs all 16 scout-eval cases in replay mode with 100% routing accuracy and CLI --out persistence", async () => {
    assert.ok(
      SCOUT_EVAL_CASES.length >= 15,
      `expected >= 15 scout-eval cases, got ${SCOUT_EVAL_CASES.length}`,
    );

    const outDir = makeTempDir("pi-troop-scout-out-");
    const outBase = path.join(outDir, "scout-replay");

    const cliRes = await captureCli([
      "scout-eval",
      "--replay",
      "--out",
      outBase,
      "--json",
    ]);
    assert.equal(cliRes.exitCode, 0, cliRes.stderr);

    const report = JSON.parse(cliRes.stdout) as ScoutEvalReport;
    assert.equal(report.mode, "replay");
    assert.equal(report.summary.totalCases, SCOUT_EVAL_CASES.length);
    assert.equal(report.summary.errorCases, 0);
    assert.equal(report.summary.schemaValidRate, 1);
    assert.equal(report.summary.routingAccuracy, 1);
    assert.equal(report.summary.swarmPrecision, 1);
    assert.equal(report.summary.swarmRecall, 1);
    assert.ok(report.summary.trueNegatives >= 5, "expected >= 5 anti-swarm traps");
    assert.ok(report.summary.avgParallelismOnSwarmCases >= 1.5);

    const jsonPath = path.join(outBase, "scout-eval.json");
    const mdPath = path.join(outBase, "scout-eval.md");
    assert.equal(existsSync(jsonPath), true);
    assert.equal(existsSync(mdPath), true);
    const mdText = readFileSync(mdPath, "utf8");
    assert.ok(mdText.includes("# Main-Window Planning Eval Report (replay)"));
    assert.ok(mdText.includes("modular-commerce"));
    assert.ok(mdText.includes("anti-swarm-offbyone"));

    // Verify category filtering works
    const antiSwarmReport = await runScoutEval({
      mode: "replay",
      categories: ["anti_swarm"],
    });
    assert.equal(antiSwarmReport.summary.totalCases, 5);
    assert.equal(antiSwarmReport.summary.trueNegatives, 5);
    assert.ok(formatScoutEvalMarkdown(antiSwarmReport).includes("anti-swarm-offbyone"));
  });

  it("parses and scores RFC-0004 dry-run-plan.json payloads from disk", () => {
    const repoDir = makeTempDir("pi-troop-dry-run-");
    assert.equal(loadDryRunPlanFromRepo(repoDir), undefined);

    const evalCase = SCOUT_EVAL_CASES.find((c) => c.id === "wave-fanout")!;
    const planPath = path.join(repoDir, DRY_RUN_PLAN_REL_PATH);
    mkdirSync(path.dirname(planPath), { recursive: true });
    writeFileSync(
      planPath,
      JSON.stringify(
        {
          goal: evalCase.goal,
          contractsMarkdown: evalCase.referenceDraft.contractsMarkdown,
          // Omit optional dependsOn on root task and omit legacy ScoutDraft fields
          tasks: evalCase.referenceDraft.tasks.map((t, idx) => ({
            id: t.id,
            title: t.title,
            description: t.description,
            ownedPaths: t.ownedPaths,
            ...(idx === 0 ? {} : { dependsOn: t.dependsOn }),
            acceptanceCriteria: t.acceptanceCriteria,
          })),
          swarmRecommendation: {
            recommended: true,
            rationale: "Parallel collectors and formatter fan out cleanly.",
          },
        },
        null,
        2,
      ),
      "utf8",
    );

    const parsed = loadDryRunPlanFromRepo(repoDir);
    assert.ok(parsed, "expected dry-run plan to load");
    assert.equal(parsed.swarmRecommendation.recommended, true);
    assert.deepEqual(parsed.tasks[0]!.dependsOn, []);
    assert.deepEqual(parsed.suggestedPerMergeVerifyCommands, []);
    assert.deepEqual(parsed.suggestedFinalVerifyCommands, []);

    const score = scoreScoutDraft(evalCase, parsed);
    assert.equal(score.schemaValid, true, score.schemaErrors.join("; "));
    assert.equal(score.recommended, true);
    assert.equal(score.routingCorrect, true);
    assert.equal(score.parallelismMet, true);
    assert.equal(score.contractCoverage, 1);
    assert.ok(score.compositeScore >= 90, `expected >= 90, got ${score.compositeScore}`);

    // Rejects non-object payloads and malformed JSON
    assert.throws(() => parseDryRunPlanToScoutDraft("not-an-object"), /JSON object/i);
    writeFileSync(planPath, "{ invalid json", "utf8");
    assert.throws(() => loadDryRunPlanFromRepo(repoDir), /Malformed JSON/i);
  });

  it("scores main-window solo decisions cleanly on anti-swarm traps and penalizes false negatives on swarm cases", () => {
    const soloDraft = buildSoloDecisionScoutDraft(
      "Fixed boundary condition directly in src/paginator.ts and verified tests pass.",
    );

    const offByOne = SCOUT_EVAL_CASES.find((c) => c.id === "anti-swarm-offbyone")!;
    const seqChain = SCOUT_EVAL_CASES.find(
      (c) => c.id === "anti-swarm-sequential-chain",
    )!;
    for (const trap of [offByOne, seqChain]) {
      const score = scoreScoutDraft(trap, soloDraft);
      assert.equal(score.schemaValid, true, score.schemaErrors.join("; "));
      assert.equal(score.recommended, false);
      assert.equal(score.routingCorrect, true);
      assert.equal(score.taskCount, 0);
      assert.equal(score.contractCoverage, 1);
      assert.equal(score.compositeScore, 100);
      assert.deepEqual(score.issues, []);
    }

    const waveFanout = SCOUT_EVAL_CASES.find((c) => c.id === "wave-fanout")!;
    const fnScore = scoreScoutDraft(waveFanout, soloDraft);
    assert.equal(fnScore.schemaValid, true);
    assert.equal(fnScore.recommended, false);
    assert.equal(fnScore.routingCorrect, false);
    assert.equal(fnScore.parallelismMet, false);
    assert.equal(fnScore.contractCoverage, 0);
    assert.ok(fnScore.compositeScore < 50);
    assert.ok(fnScore.issues.some((i) => i.includes("Routing mismatch")));

    const cfg = buildScoutEvalGlobalConfig({
      model: "anthropic/claude-sonnet-4-5",
      thinking: "medium",
    });
    const warnings: string[] = [];
    const validated = validatePersistedConfig(cfg, { warnings });
    assert.deepEqual(warnings, []);
    assert.deepEqual(validated, {
      models: { default: "anthropic/claude-sonnet-4-5:medium" },
    });
  });
});

describe("head-to-head A/B compare runner", () => {
  it("parses and validates compare arms", () => {
    assert.deepEqual(parseCompareArms(undefined), ["single", "troop"]);
    assert.deepEqual(parseCompareArms("single,troop"), ["single", "troop"]);
    assert.throws(() => parseCompareArms("single,invalid-arm"), /Invalid compare arm/);
  });

  it("builds valid Option A global config and natural prompts (no /troop run)", () => {
    const cfg = buildArmGlobalConfig({
      model: "anthropic/claude-sonnet-4-5",
      thinking: "high",
    });
    const warnings: string[] = [];
    const validated = validatePersistedConfig(cfg, { warnings });
    assert.deepEqual(warnings, []);
    assert.deepEqual(validated, {
      models: { default: "anthropic/claude-sonnet-4-5:high" },
    });
    assert.deepEqual(validatePersistedConfig(buildArmGlobalConfig()), {});

    // Colon-containing model IDs (e.g. Ollama tags) preserve tag when appending :thinking
    const colonCfg = buildArmGlobalConfig({
      model: "ollama/qwen2.5:32b",
      thinking: "HIGH",
    });
    assert.deepEqual(validatePersistedConfig(colonCfg), {
      models: { default: "ollama/qwen2.5:32b:high" },
    });
    assert.deepEqual(
      validatePersistedConfig(
        buildArmGlobalConfig({
          model: "anthropic/claude-sonnet-4-5:low",
          thinking: "high",
        }),
      ),
      { models: { default: "anthropic/claude-sonnet-4-5:high" } },
    );
    assert.throws(
      () => buildArmGlobalConfig({ model: "openai/gpt-5", thinking: "turbo" }),
      /Invalid thinking level/,
    );

    const plainPrompt = buildComparePrompt("Build feature X", false);
    assert.equal(plainPrompt, "Build feature X");
    assert.equal(plainPrompt.includes("/troop run"), false);

    const forcedPrompt = buildComparePrompt("Build feature X", true);
    assert.ok(forcedPrompt.includes("Build feature X"));
    assert.ok(forcedPrompt.includes("troop_scout"));
    assert.ok(forcedPrompt.includes("troop_dispatch"));
    assert.equal(forcedPrompt.includes("/troop run"), false);
  });

  it("computes Pass@1, speedup ratio, cost ratio, and MAST scorecard across arms", async () => {
    const report = await runCompare({
      scenarios: [waveFanoutScenario, modularCommerceScenario, antiSwarmOffByOneScenario],
      arms: ["single", "troop"],
      model: "anthropic/claude-sonnet-4-5",
      checkFalsePositives: true,
      executor: async (scenario, arm): Promise<CompareArmRunResult> => {
        if (arm === "single") {
          const passed = scenario.id !== "modular-commerce";
          return {
            scenarioId: scenario.id,
            arm,
            passed,
            durationMs: 20_000,
            inputTokens: 10_000,
            outputTokens: 3_000,
            estimatedCostUsd: 0.1,
            exitCode: 0,
            humanInterventions: 0,
            singleAgentFastPath: false,
          };
        }
        return {
          scenarioId: scenario.id,
          arm,
          passed: true,
          durationMs: 10_000,
          inputTokens: 15_000,
          outputTokens: 4_000,
          estimatedCostUsd: 0.15,
          exitCode: 0,
          humanInterventions: 0,
          singleAgentFastPath: scenario.id === "anti-swarm-offbyone",
        };
      },
    });

    assert.equal(report.scenarios.length, 3);
    assert.equal(report.summaries.length, 2);

    const single = report.summaries.find((s) => s.arm === "single")!;
    const troop = report.summaries.find((s) => s.arm === "troop")!;
    assert.equal(single.passed, 2);
    assert.equal(single.total, 3);
    assert.equal(troop.passed, 3);
    assert.equal(troop.total, 3);
    assert.equal(troop.fastPathCount, 1);
    assert.equal(troop.speedupVsSingle, 2);
    assert.equal(troop.costRatioVsSingle, 1.5);

    const md = formatCompareMarkdown(report);
    assert.ok(md.includes("# pi-troop Head-to-Head A/B Scorecard"));
    assert.ok(md.includes("2.00x"));
    assert.ok(md.includes("1.50x"));
    assert.ok(md.includes("fast-path"));
    assert.ok(md.includes("modular-commerce"));
  });

  it("does not misclassify provider errors, timeouts, or empty crashes as single-agent fast-path", () => {
    // Real fast-path pass
    assert.equal(
      computeTroopSingleAgentFastPath({
        hasTroopRun: false,
        hasError: false,
        passed: true,
        hasRepoChanges: true,
        inputTokens: 18_000,
        outputTokens: 4_000,
      }),
      true,
    );

    // Real fast-path attempt that edited files but failed a hidden test
    assert.equal(
      computeTroopSingleAgentFastPath({
        hasTroopRun: false,
        hasError: false,
        passed: false,
        hasRepoChanges: true,
        inputTokens: 12_000,
        outputTokens: 2_000,
      }),
      true,
    );

    // Provider error / quota / OAuth crash before doing work
    assert.equal(
      computeTroopSingleAgentFastPath({
        hasTroopRun: false,
        hasError: true,
        passed: false,
        hasRepoChanges: false,
        inputTokens: 0,
        outputTokens: 0,
      }),
      false,
    );

    // Silent zero-token no-op crash without repo edits
    assert.equal(
      computeTroopSingleAgentFastPath({
        hasTroopRun: false,
        hasError: false,
        passed: false,
        hasRepoChanges: false,
        inputTokens: 0,
        outputTokens: 0,
      }),
      false,
    );

    // Dispatched troop swarm wave
    assert.equal(
      computeTroopSingleAgentFastPath({
        hasTroopRun: true,
        hasError: false,
        passed: true,
        hasRepoChanges: true,
        inputTokens: 100_000,
        outputTokens: 20_000,
      }),
      false,
    );
  });

  it("classifies missing verify binaries (exit 127 / command not found) as infra_or_runtime", () => {
    const task = makeTask("types", [
      makeAttempt("verify_cmd_failed", {
        attempt: 1,
        summary: 'Command "tsc --noEmit" failed (exit 127):\nsh: tsc: command not found',
      }),
      makeAttempt("verify_cmd_failed", {
        attempt: 2,
        summary: 'Command "node --test" failed (exit 1): AssertionError',
      }),
    ]);

    const first = classifyAttemptFailure(task, task.attempts[0]!);
    const second = classifyAttemptFailure(task, task.attempts[1]!);
    assert.equal(first?.bucket, "infra_or_runtime");
    assert.equal(second?.bucket, "worker_impl_bug");
  });

  it("specifies wave-fanout return values checked by hidden acceptance tests", () => {
    assert.match(waveFanoutScenario.goal, /inc\(delta\?\).*returning the updated total/i);
    assert.match(
      waveFanoutScenario.goal,
      /registerCollector\(collector\)\s+returning the registered collector/i,
    );
  });
});
