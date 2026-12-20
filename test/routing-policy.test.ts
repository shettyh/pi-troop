import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { resolveRunConfig } from "../src/config.ts";
import type { RepoMemory } from "../src/repo-memory.ts";
import {
  classifyTaskDifficulty,
  escalateDifficultyForAttempts,
  resolveWorkerModelForTier,
  resolveWorkerRoutingForAttempt,
} from "../src/routing-policy.ts";
import type { TaskAttempt, TaskNode } from "../src/types.ts";
import { loadEffectiveConfig, resolveRoleModels, resolveWorkerTierModels } from "../src/user-config.ts";

function makeTask(overrides: Partial<TaskNode> = {}): TaskNode {
  return {
    id: "task-1",
    title: "Implement helper",
    description: "Add utility function",
    dependsOn: [],
    ownedPaths: ["src/util.ts"],
    acceptanceCriteria: ["Works cleanly"],
    leaseHeld: false,
    status: "ready",
    attempts: [],
    ...overrides,
  };
}

function makeAttempt(
  attempt: number,
  outcome: TaskAttempt["outcome"],
  overrides: Partial<TaskAttempt> = {},
): TaskAttempt {
  return {
    attempt,
    contractVersion: 1,
    baseIntegrationSha: "aaa111",
    attemptBaseSha: "aaa111",
    outcome,
    summary: `Attempt ${attempt} ${outcome}`,
    startedAt: "2026-12-19T00:00:00.000Z",
    endedAt: "2026-12-19T00:01:00.000Z",
    ...overrides,
  };
}

function makeRepoMemory(overrides: Partial<RepoMemory> = {}): RepoMemory {
  return {
    schemaVersion: 1,
    updatedAt: "2026-12-19T00:00:00.000Z",
    runsRecorded: 2,
    verifiedCommands: { perMerge: [], final: [] },
    hotWiringFiles: [],
    conventions: [],
    recentLessons: [],
    ...overrides,
  };
}

describe("routing-policy: classifyTaskDifficulty", () => {
  it("classifies docs-only, isolated tests, and small leaf tasks as easy by default", () => {
    const docs = classifyTaskDifficulty({
      task: makeTask({ ownedPaths: ["docs/guide.md", "README.md"] }),
    });
    assert.equal(docs.tier, "easy");
    assert.ok(docs.reasons.includes("docs_only_scope"));

    const tests = classifyTaskDifficulty({
      task: makeTask({ ownedPaths: ["test/util.test.ts"] }),
    });
    assert.equal(tests.tier, "easy");
    assert.ok(tests.reasons.includes("isolated_test_scope"));

    const leaf = classifyTaskDifficulty({
      task: makeTask({
        ownedPaths: ["src/format.ts"],
        acceptanceCriteria: ["Formats dates"],
      }),
    });
    assert.equal(leaf.tier, "easy");
    assert.ok(leaf.reasons.includes("small_isolated_leaf"));
  });

  it("defaults multi-file production tasks to medium and never downgrades explicit hard priors", () => {
    const multi = classifyTaskDifficulty({
      task: makeTask({
        ownedPaths: ["src/a.ts", "src/b.ts"],
      }),
    });
    assert.equal(multi.tier, "medium");
    assert.ok(multi.reasons.includes("default_medium"));

    const explicitHardDocs = classifyTaskDifficulty({
      task: makeTask({
        ownedPaths: ["docs/spec.md"],
        difficulty: "hard",
      }),
    });
    assert.equal(explicitHardDocs.tier, "hard");
    assert.ok(explicitHardDocs.reasons.includes("orchestrator_prior_hard"));

    const legacyHigh = classifyTaskDifficulty({
      task: makeTask({
        ownedPaths: ["docs/spec.md"],
        complexity: "high",
      }),
    });
    assert.equal(legacyHigh.tier, "hard");
  });

  it("promotes underestimated easy tasks on high risk, sensitive paths, core contracts, or skipPerMergeVerify", () => {
    const highRisk = classifyTaskDifficulty({
      task: makeTask({ difficulty: "easy", risk: "high" }),
    });
    assert.equal(highRisk.tier, "hard");
    assert.ok(highRisk.reasons.includes("high_risk_task"));

    const sensitive = classifyTaskDifficulty({
      task: makeTask({
        difficulty: "easy",
        ownedPaths: ["src/auth/jwt-verifier.ts"],
      }),
    });
    assert.equal(sensitive.tier, "hard");
    assert.ok(sensitive.reasons.includes("sensitive_path"));

    const migration = classifyTaskDifficulty({
      task: makeTask({
        ownedPaths: ["db/migrations/004_users.sql"],
      }),
    });
    assert.equal(migration.tier, "hard");
    assert.ok(migration.reasons.includes("sensitive_path"));

    const coreContract = classifyTaskDifficulty({
      task: makeTask({
        difficulty: "easy",
        ownedPaths: ["src/protocol/messages.ts"],
      }),
    });
    assert.equal(coreContract.tier, "hard");
    assert.ok(coreContract.reasons.includes("contract_schema_path"));

    const breakingRefactor = classifyTaskDifficulty({
      task: makeTask({
        difficulty: "easy",
        skipPerMergeVerify: true,
      }),
    });
    assert.equal(breakingRefactor.tier, "hard");
    assert.ok(breakingRefactor.reasons.includes("breaking_refactor_skip_verify"));
  });

  it("promotes based on owned-path breadth, DAG fan-out/fan-in, amendments, proposals, and steering", () => {
    const fivePaths = classifyTaskDifficulty({
      task: makeTask({
        difficulty: "easy",
        ownedPaths: ["src/a.ts", "src/b.ts", "src/c.ts", "src/d.ts", "src/e.ts"],
      }),
    });
    assert.equal(fivePaths.tier, "medium");
    assert.ok(fivePaths.reasons.includes("broad_owned_paths"));

    const ninePaths = classifyTaskDifficulty({
      task: makeTask({
        difficulty: "easy",
        ownedPaths: Array.from({ length: 9 }, (_, i) => `src/f${i}.ts`),
      }),
    });
    assert.equal(ninePaths.tier, "hard");
    assert.ok(ninePaths.reasons.includes("very_broad_owned_paths"));

    const globProd = classifyTaskDifficulty({
      task: makeTask({
        difficulty: "easy",
        ownedPaths: ["src/features/**"],
      }),
    });
    assert.equal(globProd.tier, "medium");
    assert.ok(globProd.reasons.includes("broad_owned_paths"));

    const foundation = makeTask({
      id: "core",
      difficulty: "easy",
      ownedPaths: ["src/types.ts"],
    });
    const fanOutTasks = [
      foundation,
      makeTask({ id: "d1", dependsOn: ["core"] }),
      makeTask({ id: "d2", dependsOn: ["core"] }),
      makeTask({ id: "d3", dependsOn: ["core"] }),
    ];
    const fanOutResult = classifyTaskDifficulty({
      task: foundation,
      allTasks: fanOutTasks,
    });
    assert.equal(fanOutResult.tier, "hard");
    assert.ok(fanOutResult.reasons.includes("high_dag_fanout"));

    const fanIn = classifyTaskDifficulty({
      task: makeTask({ difficulty: "easy", dependsOn: ["a", "b"] }),
    });
    assert.equal(fanIn.tier, "medium");
    assert.ok(fanIn.reasons.includes("high_dag_fanin"));

    const amended = classifyTaskDifficulty({
      task: makeTask({ difficulty: "easy" }),
      contractVersion: 2,
    });
    assert.equal(amended.tier, "medium");
    assert.ok(amended.reasons.includes("amended_contract"));

    const proposed = classifyTaskDifficulty({
      task: makeTask({ difficulty: "easy", proposalDepth: 1 }),
    });
    assert.equal(proposed.tier, "medium");
    assert.ok(proposed.reasons.includes("proposed_followup_task"));

    const steered = classifyTaskDifficulty({
      task: makeTask({ difficulty: "easy", steeringNotes: ["Preserve order"] }),
    });
    assert.equal(steered.tier, "medium");
    assert.ok(steered.reasons.includes("steered_task"));
  });

  it("incorporates cross-run RepoMemory hotWiringFiles and recentLessons", () => {
    const hotMem = makeRepoMemory({
      hotWiringFiles: ["src/index.ts"],
    });
    const hotRes = classifyTaskDifficulty({
      task: makeTask({ difficulty: "easy", ownedPaths: ["src/index.ts"] }),
      repoMemory: hotMem,
    });
    assert.equal(hotRes.tier, "medium");
    assert.ok(hotRes.reasons.includes("repo_memory_hot_wiring"));

    const lessonMem = makeRepoMemory({
      recentLessons: [
        {
          kind: "scope_violation",
          summary: "Edited sibling helper",
          paths: ["src/router.ts"],
          updatedAt: "2026-12-19T00:00:00.000Z",
        },
      ],
    });
    const bumpedFromMedium = classifyTaskDifficulty({
      task: makeTask({ difficulty: "medium", ownedPaths: ["src/router.ts"] }),
      repoMemory: lessonMem,
    });
    assert.equal(bumpedFromMedium.tier, "hard");
    assert.ok(bumpedFromMedium.reasons.includes("repo_memory_friction_lesson"));
  });

  it("does not falsely promote test files with sensitive or schema keywords to hard", () => {
    const pipelineTest = classifyTaskDifficulty({
      task: makeTask({ ownedPaths: ["test/pipeline.test.ts"] }),
    });
    assert.equal(pipelineTest.tier, "easy");
    assert.ok(!pipelineTest.reasons.includes("sensitive_path"));

    const authTest = classifyTaskDifficulty({
      task: makeTask({ ownedPaths: ["test/auth.test.ts"] }),
    });
    assert.equal(authTest.tier, "easy");
    assert.ok(!authTest.reasons.includes("sensitive_path"));

    const schemaTest = classifyTaskDifficulty({
      task: makeTask({ ownedPaths: ["test/schema.test.ts"] }),
    });
    assert.equal(schemaTest.tier, "easy");
    assert.ok(!schemaTest.reasons.includes("contract_schema_path"));

    const leafWithPipelineTest = classifyTaskDifficulty({
      task: makeTask({
        difficulty: "easy",
        risk: "low",
        ownedPaths: ["src/collectors/counter.ts", "test/pipeline.test.ts"],
      }),
    });
    assert.equal(leafWithPipelineTest.tier, "easy");
    assert.ok(!leafWithPipelineTest.reasons.includes("sensitive_path"));

    // Production pipeline/auth paths still promote to hard
    const prodPipeline = classifyTaskDifficulty({
      task: makeTask({
        difficulty: "easy",
        ownedPaths: ["src/merge/pipeline.ts", "test/pipeline.test.ts"],
      }),
    });
    assert.equal(prodPipeline.tier, "hard");
    assert.ok(prodPipeline.reasons.includes("sensitive_path"));
  });

  it("does not unnecessarily promote explicit easy leaf tasks mentioned in contracts.md to hard when risk !== high and fanOut < 3", () => {
    const contractsMarkdown =
      "## Frozen Contract\n- `src/collectors/counter.ts` exports `incrementCounter`.\n- `test/collectors/counter.test.ts` tests it.";

    const easyLowRisk = classifyTaskDifficulty({
      task: makeTask({
        difficulty: "easy",
        risk: "low",
        ownedPaths: [
          "src/collectors/counter.ts",
          "test/collectors/counter.test.ts",
        ],
      }),
      contractsMarkdown,
    });
    assert.equal(easyLowRisk.tier, "easy");

    const easyMediumRisk = classifyTaskDifficulty({
      task: makeTask({
        difficulty: "easy",
        risk: "medium",
        ownedPaths: [
          "src/collectors/counter.ts",
          "test/collectors/counter.test.ts",
        ],
      }),
      contractsMarkdown,
    });
    assert.equal(easyMediumRisk.tier, "medium");
    assert.ok(easyMediumRisk.reasons.includes("contract_referenced_path"));
    assert.ok(!easyMediumRisk.reasons.includes("contract_surface_high_impact"));

    // High risk still promotes to hard
    const easyHighRisk = classifyTaskDifficulty({
      task: makeTask({
        difficulty: "easy",
        risk: "high",
        ownedPaths: [
          "src/collectors/counter.ts",
          "test/collectors/counter.test.ts",
        ],
      }),
      contractsMarkdown,
    });
    assert.equal(easyHighRisk.tier, "hard");
    assert.ok(easyHighRisk.reasons.includes("high_risk_task"));

    // High fan-out (>= 3) still promotes to hard
    const leafTask = makeTask({
      id: "counter",
      difficulty: "easy",
      risk: "low",
      ownedPaths: [
        "src/collectors/counter.ts",
        "test/collectors/counter.test.ts",
      ],
    });
    const highFanOut = classifyTaskDifficulty({
      task: leafTask,
      allTasks: [
        leafTask,
        makeTask({ id: "d1", dependsOn: ["counter"] }),
        makeTask({ id: "d2", dependsOn: ["counter"] }),
        makeTask({ id: "d3", dependsOn: ["counter"] }),
      ],
      contractsMarkdown,
    });
    assert.equal(highFanOut.tier, "hard");
    assert.ok(highFanOut.reasons.includes("contract_surface_high_impact"));

    // Medium prior with medium risk on contract-referenced file still promotes to hard
    const mediumPriorMediumRisk = classifyTaskDifficulty({
      task: makeTask({
        difficulty: "medium",
        risk: "medium",
        ownedPaths: [
          "src/collectors/counter.ts",
          "test/collectors/counter.test.ts",
        ],
      }),
      contractsMarkdown,
    });
    assert.equal(mediumPriorMediumRisk.tier, "hard");
    assert.ok(
      mediumPriorMediumRisk.reasons.includes("contract_surface_high_impact"),
    );
  });
});

describe("routing-policy: inheritance fallback & escalation", () => {
  it("follows graceful inheritance chain without downgrading harder tiers to cheaper tiers", () => {
    // Only easy configured -> medium & hard inherit session (undefined)
    const easyOnlyCfg = resolveRunConfig({
      roleModels: resolveRoleModels({ worker: { easy: "anthropic/claude-haiku-4" } }),
      workerTierModels: resolveWorkerTierModels({
        worker: { easy: "anthropic/claude-haiku-4" },
      }),
    });
    assert.deepEqual(resolveWorkerModelForTier(easyOnlyCfg, "easy"), {
      model: "anthropic/claude-haiku-4",
    });
    assert.equal(resolveWorkerModelForTier(easyOnlyCfg, "medium"), undefined);
    assert.equal(resolveWorkerModelForTier(easyOnlyCfg, "hard"), undefined);

    // Worker default with thinking + easy override without thinking -> easy MUST NOT inherit thinking from default
    const tieredWithDefault = resolveRunConfig({
      roleModels: resolveRoleModels({
        worker: {
          default: "anthropic/claude-sonnet-4:high",
          easy: "anthropic/claude-haiku-4",
          hard: "anthropic/claude-opus-4:xhigh",
        },
      }),
      workerTierModels: resolveWorkerTierModels({
        worker: {
          default: "anthropic/claude-sonnet-4:high",
          easy: "anthropic/claude-haiku-4",
          hard: "anthropic/claude-opus-4:xhigh",
        },
      }),
    });
    assert.deepEqual(resolveWorkerModelForTier(tieredWithDefault, "easy"), {
      model: "anthropic/claude-haiku-4",
    });
    assert.deepEqual(resolveWorkerModelForTier(tieredWithDefault, "medium"), {
      model: "anthropic/claude-sonnet-4",
      thinking: "high",
    });
    assert.deepEqual(resolveWorkerModelForTier(tieredWithDefault, "hard"), {
      model: "anthropic/claude-opus-4",
      thinking: "xhigh",
    });

    // Zero config inherits session everywhere
    const zeroCfg = loadEffectiveConfig({
      homeDir: "/nonexistent-pi-troop-zero-home",
      env: {},
    }).config;
    assert.equal(resolveWorkerModelForTier(zeroCfg, "easy"), undefined);
    assert.equal(resolveWorkerModelForTier(zeroCfg, "medium"), undefined);
    assert.equal(resolveWorkerModelForTier(zeroCfg, "hard"), undefined);
  });

  it("escalates tiers across verifier_rejected, rebase_conflict, verify_cmd_failed, semantic worker_error, repeat scope_violation, and stall recycle", () => {
    const fullTierCfg = resolveRunConfig({
      workerTierModels: {
        easy: { model: "fast/haiku" },
        medium: { model: "mid/sonnet", thinking: "medium" },
        hard: { model: "deep/opus", thinking: "high" },
      },
    });

    // verifier_rejected: easy -> medium -> hard
    const r1 = escalateDifficultyForAttempts(
      "easy",
      [makeAttempt(1, "verifier_rejected", { difficulty: "easy", modelUsed: "fast/haiku" })],
      fullTierCfg,
    );
    assert.equal(r1.tier, "medium");
    assert.equal(r1.escalatedFrom, "easy");
    assert.ok(r1.reasons.includes("escalate_verifier_rejected"));

    const r2 = escalateDifficultyForAttempts(
      "easy",
      [
        makeAttempt(1, "verifier_rejected", { difficulty: "easy", modelUsed: "fast/haiku" }),
        makeAttempt(2, "verifier_rejected", {
          difficulty: "medium",
          modelUsed: "mid/sonnet",
          thinkingUsed: "medium",
        }),
      ],
      fullTierCfg,
    );
    assert.equal(r2.tier, "hard");
    assert.equal(r2.escalatedFrom, "easy");

    // rebase_conflict promotes immediately
    const reb = escalateDifficultyForAttempts(
      "easy",
      [makeAttempt(1, "rebase_conflict", { difficulty: "easy", modelUsed: "fast/haiku" })],
      fullTierCfg,
    );
    assert.equal(reb.tier, "medium");

    // verify_cmd_failed: 1st promotes easy -> medium, stays medium if already medium; 2nd promotes to hard
    const v1Easy = escalateDifficultyForAttempts(
      "easy",
      [makeAttempt(1, "verify_cmd_failed", { difficulty: "easy", modelUsed: "fast/haiku" })],
      fullTierCfg,
    );
    assert.equal(v1Easy.tier, "medium");

    const v1Med = escalateDifficultyForAttempts(
      "medium",
      [
        makeAttempt(1, "verify_cmd_failed", {
          difficulty: "medium",
          modelUsed: "mid/sonnet",
          thinkingUsed: "medium",
        }),
      ],
      fullTierCfg,
    );
    assert.equal(v1Med.tier, "medium");

    const v2Med = escalateDifficultyForAttempts(
      "medium",
      [
        makeAttempt(1, "verify_cmd_failed", {
          difficulty: "medium",
          modelUsed: "mid/sonnet",
          thinkingUsed: "medium",
        }),
        makeAttempt(2, "verify_cmd_failed", {
          difficulty: "medium",
          modelUsed: "mid/sonnet",
          thinkingUsed: "medium",
        }),
      ],
      fullTierCfg,
    );
    assert.equal(v2Med.tier, "hard");

    // worker_error: semantic promotes, transient infra keeps tier
    const semErr = escalateDifficultyForAttempts(
      "easy",
      [
        makeAttempt(1, "worker_error", {
          summary: "Worker produced an empty diff relative to integration merge-base",
          difficulty: "easy",
          modelUsed: "fast/haiku",
        }),
      ],
      fullTierCfg,
    );
    assert.equal(semErr.tier, "medium");

    const infraErr = escalateDifficultyForAttempts(
      "easy",
      [
        makeAttempt(1, "worker_error", {
          summary: "Worker spawn failed: 429 rate limit exceeded",
          difficulty: "easy",
          modelUsed: "fast/haiku",
        }),
      ],
      fullTierCfg,
    );
    assert.equal(infraErr.tier, "easy");

    // scope_violation: 1st keeps tier, 2nd promotes
    const sv1 = escalateDifficultyForAttempts(
      "easy",
      [makeAttempt(1, "scope_violation", { difficulty: "easy", modelUsed: "fast/haiku" })],
      fullTierCfg,
    );
    assert.equal(sv1.tier, "easy");

    const sv2 = escalateDifficultyForAttempts(
      "easy",
      [
        makeAttempt(1, "scope_violation", { difficulty: "easy", modelUsed: "fast/haiku" }),
        makeAttempt(2, "scope_violation", { difficulty: "easy", modelUsed: "fast/haiku" }),
      ],
      fullTierCfg,
    );
    assert.equal(sv2.tier, "medium");

    // interrupted: reload keeps tier, stall recycle promotes
    const reloadInt = escalateDifficultyForAttempts(
      "easy",
      [
        makeAttempt(1, "interrupted", {
          summary: "Worker interrupted by controller restart or /reload",
          difficulty: "easy",
          modelUsed: "fast/haiku",
        }),
      ],
      fullTierCfg,
    );
    assert.equal(reloadInt.tier, "easy");

    const stallInt = escalateDifficultyForAttempts(
      "easy",
      [
        makeAttempt(1, "interrupted", {
          summary: 'Stalled worker "task-1" recycled after 5m without progress',
          difficulty: "easy",
          modelUsed: "fast/haiku",
        }),
      ],
      fullTierCfg,
    );
    assert.equal(stallInt.tier, "medium");
    assert.ok(stallInt.reasons.includes("escalate_stall_recycle"));
  });

  it("skips duplicate tier promotion when medium resolves to the identical spec as failed easy", () => {
    // Only hard is configured; easy & medium both inherit session (undefined)
    const hardOnlyCfg = resolveRunConfig({
      workerTierModels: {
        hard: { model: "anthropic/claude-opus-4", thinking: "high" },
      },
    });

    const decision = resolveWorkerRoutingForAttempt({
      config: hardOnlyCfg,
      task: makeTask({ ownedPaths: ["src/format.ts"] }),
      attempts: [makeAttempt(1, "verifier_rejected", { difficulty: "easy" })],
    });
    assert.equal(decision.baseDifficulty, "easy");
    assert.equal(decision.difficulty, "hard");
    assert.equal(decision.escalatedFrom, "easy");
    assert.equal(decision.model, "anthropic/claude-opus-4");
    assert.equal(decision.thinking, "high");
    assert.ok(decision.reasons.includes("skip_duplicate_tier_spec"));
  });

  it("sets usedDowngradedTier accurately for easy overrides vs inherited/escalated attempts", () => {
    const cfg = resolveRunConfig({
      workerTierModels: {
        easy: { model: "anthropic/claude-haiku-4" },
        hard: { model: "anthropic/claude-opus-4", thinking: "high" },
      },
    });

    const first = resolveWorkerRoutingForAttempt({
      config: cfg,
      task: makeTask({ ownedPaths: ["src/format.ts"] }),
      attempts: [],
    });
    assert.equal(first.difficulty, "easy");
    assert.equal(first.model, "anthropic/claude-haiku-4");
    assert.equal(first.usedDowngradedTier, true);

    // After escalating easy -> medium (session inherit), no longer downgraded
    const second = resolveWorkerRoutingForAttempt({
      config: cfg,
      task: makeTask({ ownedPaths: ["src/format.ts"] }),
      attempts: [
        makeAttempt(1, "verifier_rejected", {
          difficulty: "easy",
          modelUsed: "anthropic/claude-haiku-4",
        }),
      ],
    });
    assert.equal(second.difficulty, "medium");
    assert.equal(second.model, undefined);
    assert.equal(second.usedDowngradedTier, false);
  });
});
