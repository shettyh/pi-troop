import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  DEFAULT_MAX_ADVISOR_CALLS_PER_RUN,
  DEFAULT_RUN_CONFIG,
  MAX_SUBAGENT_TIMEOUT_MS,
  VALID_ROLES,
  resolveAdvisorModel,
  resolveRunConfig,
} from "../src/config.ts";
import {
  RunnerSessionTracker,
  type ChildStallInfo,
} from "../src/controller/runner-sessions.ts";
import {
  ADVISOR_ADVICE_JSON_SCHEMA,
  TROOP_ADVISOR_SYSTEM_PROMPT,
  VALID_ADVISOR_CONSULTATION_MODES,
  buildAdvisorGuidanceSection,
  buildPlanCritiqueAdvisorPrompt,
  buildStuckTaskAdvisorPrompt,
  buildTriageAdvisorPrompt,
  buildWorkerPrompt,
  formatAdvisorOutputInstructions,
  isValidAdvisorConsultationMode,
  parseAdvisorAdvice,
} from "../src/prompts.ts";
import { FakeRunnerAdapter } from "../src/runner/fake.ts";
import {
  PiSubagentsAdapter,
  SUBAGENT_DELEGATION_REQUEST_EVENT,
  buildDelegationRequest,
  type PiEventBus,
} from "../src/runner/pi-subagents.ts";
import { buildTroopRuntimeRoleDefinitions } from "../src/runner/runtime-roles.ts";
import type {
  AdvisorAdvice,
  AgentTelemetryEvent,
  BlackboardEntry,
  ProposedTask,
  RunUsage,
  SwarmRun,
  TaskAttempt,
  TaskNode,
  TroopEvent,
  TroopTriageContext,
} from "../src/types.ts";
import {
  CONFIGURABLE_KEYS,
  MODEL_SLOTS,
  getPersistedConfigValue,
  loadEffectiveConfig,
  loadGlobalConfig,
  resolveAdvisorModelSpec,
  resolveConfigurableKey,
  resolveRoleModels,
  saveGlobalConfig,
  setPersistedConfigKey,
  unsetPersistedConfigKey,
  validatePersistedConfig,
  type PersistedTroopConfig,
  type UserConfigOptions,
} from "../src/user-config.ts";

const tempDirs: string[] = [];
const trackersToShutdown: RunnerSessionTracker[] = [];

function makeTempDir(prefix = "pi-troop-advisor-core-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 2_000,
): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error(`Condition timed out after ${timeoutMs}ms`);
    }
    await new Promise((r) => setTimeout(r, 10));
  }
}

function makeMockEventBus(): {
  bus: PiEventBus;
  emitted: Array<{ channel: string; data: unknown }>;
} {
  const handlers = new Map<string, Set<(data: unknown) => void>>();
  const emitted: Array<{ channel: string; data: unknown }> = [];
  const bus: PiEventBus = {
    emit(channel: string, data: unknown) {
      emitted.push({ channel, data });
      const set = handlers.get(channel);
      if (set) {
        for (const fn of [...set]) {
          fn(data);
        }
      }
    },
    on(channel: string, handler: (data: unknown) => void) {
      let set = handlers.get(channel);
      if (!set) {
        set = new Set();
        handlers.set(channel, set);
      }
      set.add(handler);
      return () => {
        set?.delete(handler);
      };
    },
  };
  return { bus, emitted };
}

function makeSampleRun(overrides?: Partial<SwarmRun>): SwarmRun {
  return {
    schemaVersion: 1,
    id: "20261225-140000-adv001",
    goal: "Refactor billing pipeline and enforce idempotency keys",
    baseCommit: "1111111111111111111111111111111111111111",
    integrationBranch: "troop/20261225-140000-adv001/integration",
    expectedIntegrationSha: "2222222222222222222222222222222222222222",
    contractVersion: 1,
    contractSha256: "deadbeef1234",
    status: "running",
    createdAt: "2026-12-25T14:00:00Z",
    updatedAt: "2026-12-25T14:00:00Z",
    config: resolveRunConfig({
      perMergeVerifyCommands: ["npm run typecheck"],
      finalVerifyCommands: ["npm run typecheck", "npm test"],
      advisorModel: { model: "anthropic/claude-opus-4", thinking: "high" },
    }),
    budget: {
      spawnsUsed: 2,
      inputTokens: 1_000,
      outputTokens: 300,
      estimatedCostUsd: 0.05,
    },
    ...overrides,
  };
}

function makeSampleTask(overrides?: Partial<TaskNode>): TaskNode {
  return {
    id: "t1",
    title: "Implement idempotency ledger",
    description: "Store and validate idempotency keys with TTL expiry.",
    dependsOn: ["t0"],
    ownedPaths: ["src/billing/ledger.ts", "test/billing/ledger.test.ts"],
    acceptanceCriteria: [
      "Rejects conflicting payload hash for an active key",
      "Expires keys cleanly after ttlMs",
    ],
    leaseHeld: true,
    status: "ready",
    attempts: [],
    ...overrides,
  };
}

afterEach(() => {
  while (trackersToShutdown.length > 0) {
    trackersToShutdown.pop()!.shutdown();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("models.advisor config slot (default off, never inherit) & maxAdvisorCallsPerRun", () => {
  it("keeps advisor undefined (off) by default even when models.default and all other role/tier slots are configured", () => {
    const fakeHome = makeTempDir("advisor-default-off-");
    const opts: UserConfigOptions = { homeDir: fakeHome, env: {} };

    // Empty global config -> advisor is undefined
    const emptyEff = loadEffectiveConfig(opts);
    assert.equal(emptyEff.config.advisorModel, undefined);
    assert.equal(emptyEff.config.roleModels?.["troop-advisor"], undefined);
    assert.equal(resolveAdvisorModel(emptyEff.config), undefined);
    assert.equal(emptyEff.sources["advisor.model"], "default");
    assert.equal(emptyEff.config.maxAdvisorCallsPerRun, 3);
    assert.equal(DEFAULT_MAX_ADVISOR_CALLS_PER_RUN, 3);
    assert.equal(DEFAULT_RUN_CONFIG.maxAdvisorCallsPerRun, 3);

    // Populating models.default + every other slot MUST STILL leave advisor off (undefined)
    saveGlobalConfig(
      {
        models: {
          default: "anthropic/claude-sonnet-4:high",
          scout: "anthropic/claude-haiku-4",
          verifier: "openai/gpt-5:xhigh",
          worker: {
            default: "anthropic/claude-sonnet-4:medium",
            easy: "anthropic/claude-haiku-4",
            medium: "anthropic/claude-sonnet-4:medium",
            hard: "anthropic/claude-opus-4:high",
          },
        },
      },
      opts,
    );

    const eff = loadEffectiveConfig(opts);
    assert.equal(eff.config.advisorModel, undefined);
    assert.equal(eff.config.roleModels?.["troop-advisor"], undefined);
    assert.equal(resolveAdvisorModel(eff.config), undefined);
    assert.equal(resolveAdvisorModelSpec(eff.globalConfig.models), undefined);
    assert.equal(
      resolveRoleModels(eff.globalConfig.models)?.["troop-advisor"],
      undefined,
    );
    assert.equal(eff.sources["advisor.model"], "default");

    // Non-advisor roles still inherit models.default cleanly
    assert.deepEqual(eff.config.roleModels?.["troop-scout"], {
      model: "anthropic/claude-haiku-4",
    });
    assert.deepEqual(eff.config.roleModels?.["troop-verifier"], {
      model: "openai/gpt-5",
      thinking: "xhigh",
    });
  });

  it("parses, normalizes, persists, and resolves explicit models.advisor specs", () => {
    const fakeHome = makeTempDir("advisor-explicit-");
    const opts: UserConfigOptions = { homeDir: fakeHome, env: {} };

    assert.ok((MODEL_SLOTS as readonly string[]).includes("advisor"));
    assert.ok((CONFIGURABLE_KEYS as readonly string[]).includes("advisor.model"));
    assert.equal(resolveConfigurableKey("advisor"), "advisor.model");
    assert.equal(resolveConfigurableKey("advisor.model"), "advisor.model");

    // Explicit advisor with thinking suffix + default model
    saveGlobalConfig(
      {
        models: {
          default: "anthropic/claude-haiku-4",
          advisor: "anthropic/claude-opus-4:HIGH",
        },
      },
      opts,
    );
    assert.deepEqual(loadGlobalConfig(opts), {
      models: {
        default: "anthropic/claude-haiku-4",
        advisor: "anthropic/claude-opus-4:high",
      },
    });

    const eff = loadEffectiveConfig(opts);
    assert.deepEqual(eff.config.advisorModel, {
      model: "anthropic/claude-opus-4",
      thinking: "high",
    });
    assert.deepEqual(eff.config.roleModels?.["troop-advisor"], {
      model: "anthropic/claude-opus-4",
      thinking: "high",
    });
    assert.deepEqual(resolveAdvisorModel(eff.config), {
      model: "anthropic/claude-opus-4",
      thinking: "high",
    });
    assert.equal(eff.sources["advisor.model"], "global");

    // Advisor without thinking suffix leaves thinking undefined
    assert.deepEqual(
      resolveAdvisorModelSpec({ advisor: "openai/o3" }),
      { model: "openai/o3" },
    );
    assert.equal("thinking" in resolveAdvisorModelSpec({ advisor: "openai/o3" })!, false);

    // Non-thinking colon tag preserved (e.g., Ollama tag + thinking)
    assert.deepEqual(
      resolveAdvisorModelSpec({ advisor: "ollama/qwen2.5:32b:xhigh" }),
      { model: "ollama/qwen2.5:32b", thinking: "xhigh" },
    );

    // Key mutation helpers (set / get / clear via "off" & "none" / unset)
    let cfg: PersistedTroopConfig = {};
    cfg = setPersistedConfigKey(cfg, "advisor", "openai/gpt-5:XHIGH");
    assert.equal(getPersistedConfigValue(cfg, "advisor.model"), "openai/gpt-5:xhigh");
    assert.equal(getPersistedConfigValue(cfg, "advisor"), "openai/gpt-5:xhigh");

    cfg = setPersistedConfigKey(cfg, "advisor.model", "off");
    assert.deepEqual(cfg, {});
    assert.equal(getPersistedConfigValue(cfg, "advisor.model"), undefined);

    cfg = setPersistedConfigKey(cfg, "advisor.model", "anthropic/claude-opus-4");
    cfg = setPersistedConfigKey(cfg, "advisor.model", "NONE");
    assert.deepEqual(cfg, {});

    cfg = setPersistedConfigKey(cfg, "advisor.model", "anthropic/claude-opus-4:high");
    cfg = unsetPersistedConfigKey(cfg, "advisor.model");
    assert.deepEqual(cfg, {});
  });

  it("rejects invalid advisor specs (including 'inherit' and thinking-only) and keeps maxAdvisorCallsPerRun internal-only", () => {
    // "off" and "none" disable advisor cleanly in troop.json
    assert.deepEqual(validatePersistedConfig({ models: { advisor: "off" } }), {});
    assert.deepEqual(validatePersistedConfig({ models: { advisor: "OFF" } }), {});
    assert.deepEqual(validatePersistedConfig({ models: { advisor: "none" } }), {});

    // "inherit" is explicitly forbidden for advisor
    assert.throws(
      () => validatePersistedConfig({ models: { advisor: "inherit" } }),
      /cannot inherit/i,
    );
    assert.throws(
      () => setPersistedConfigKey({}, "advisor.model", "inherit"),
      /cannot inherit/i,
    );

    // Malformed / thinking-only / off:thinking / whitespace / non-string
    for (const bad of ["", "   ", ":high", "off:high", "none:low", "inherit:medium", "openai/gpt 5", 42]) {
      assert.throws(
        () => validatePersistedConfig({ models: { advisor: bad } }),
        /Invalid "models\.advisor"/,
      );
    }

    // Retired advisor.thinking key gives helpful models-only hint
    assert.throws(
      () => setPersistedConfigKey({}, "advisor.thinking", "high"),
      /was retired/,
    );

    // maxAdvisorCallsPerRun is an internal RunConfig cap, NOT a troop.json user knob
    assert.throws(
      () => validatePersistedConfig({ maxAdvisorCallsPerRun: 5 }),
      /Unknown config key "maxAdvisorCallsPerRun"\. Allowed keys: models/,
    );

    // Internal RunConfig validation
    assert.equal(resolveRunConfig().maxAdvisorCallsPerRun, 3);
    assert.equal(resolveRunConfig({ maxAdvisorCallsPerRun: 0 }).maxAdvisorCallsPerRun, 0);
    assert.equal(resolveRunConfig({ maxAdvisorCallsPerRun: 5 }).maxAdvisorCallsPerRun, 5);
    assert.throws(
      () => resolveRunConfig({ maxAdvisorCallsPerRun: -1 }),
      /Invalid maxAdvisorCallsPerRun/,
    );
    assert.throws(
      () => resolveRunConfig({ maxAdvisorCallsPerRun: 1.5 }),
      /Invalid maxAdvisorCallsPerRun/,
    );

    // Programmatic resolveRunConfig advisorModel validation
    assert.equal(
      resolveRunConfig({
        roleModels: {
          "troop-scout": { model: "anthropic/claude-haiku-4" },
          "troop-worker": { model: "anthropic/claude-sonnet-4" },
          "troop-verifier": { model: "openai/gpt-5" },
        },
      }).advisorModel,
      undefined,
    );
    assert.deepEqual(
      resolveRunConfig({
        advisorModel: { model: "anthropic/claude-opus-4", thinking: "HIGH" },
      }).advisorModel,
      { model: "anthropic/claude-opus-4", thinking: "high" },
    );
    assert.deepEqual(
      resolveRunConfig({
        roleModels: {
          "troop-advisor": { model: "openai/o3", thinking: "high" },
        },
      }).advisorModel,
      { model: "openai/o3", thinking: "high" },
    );
    assert.throws(
      () => resolveRunConfig({ advisorModel: { model: "inherit" } }),
      /not a valid advisor model/i,
    );
    assert.throws(
      () => resolveRunConfig({ advisorModel: { model: "off" } }),
      /not a valid advisor model/i,
    );
    assert.throws(
      () => resolveRunConfig({ advisorModel: { thinking: "high" } as never }),
      /thinking requires an explicit model override/i,
    );
    assert.throws(
      () =>
        resolveRunConfig({
          roleModels: { "troop-advisor": { thinking: "high" } },
        }),
      /thinking requires an explicit model override/i,
    );
  });
});

describe("troop-advisor read-only runtime role & isolated delegation", () => {
  it("defines troop-advisor as strictly read-only with no nested subagents, no extensions, fresh context, and intercomBridge off", async () => {
    assert.ok((VALID_ROLES as readonly string[]).includes("troop-advisor"));

    const defs = buildTroopRuntimeRoleDefinitions();
    const advisor = defs["troop-advisor"];
    assert.ok(advisor);
    assert.deepEqual(advisor.tools, ["read", "grep", "find", "ls"]);
    assert.equal(advisor.tools.includes("bash"), false);
    assert.equal(advisor.tools.includes("edit"), false);
    assert.equal(advisor.tools.includes("write"), false);
    assert.equal(advisor.tools.includes("troop_blackboard_post"), false);
    assert.equal(advisor.tools.includes("troop_propose_task"), false);
    assert.deepEqual(advisor.subagentOnlyExtensions, []);
    assert.equal(advisor.acceptanceRole, "read-only");
    assert.equal(advisor.allowNestedSubagents, false);
    assert.equal(advisor.defaultContext, "fresh");
    assert.equal(advisor.defaultAcceptance, false);
    assert.equal(advisor.defaultTimeoutMs, MAX_SUBAGENT_TIMEOUT_MS);
    assert.equal(advisor.inheritProjectContext, false);
    assert.equal(advisor.inheritGlobalContext, false);
    assert.equal(advisor.inheritSkills, false);
    assert.equal(advisor.systemPrompt, TROOP_ADVISOR_SYSTEM_PROMPT);

    // Delegation payload uses fresh context, intercomBridge: off, and structured schema
    const delegationPayload = buildDelegationRequest({
      ownerRunId: "run-adv-1",
      nodeId: "advisor:plan_critique:1",
      requestId: "req-adv-1",
      agent: "troop-advisor",
      task: "Critique plan",
      cwd: "/tmp/repo",
      context: "fresh",
      model: "anthropic/claude-opus-4",
      thinking: "high",
      outputSchema: ADVISOR_ADVICE_JSON_SCHEMA,
    });
    assert.equal(delegationPayload.agent, "troop-advisor");
    assert.equal(delegationPayload.context, "fresh");
    assert.deepEqual(delegationPayload.intercomBridge, { mode: "off" });
    assert.equal(delegationPayload.model, "anthropic/claude-opus-4");
    assert.equal(delegationPayload.thinking, "high");
    assert.deepEqual(delegationPayload.result, {
      kind: "structured",
      schema: ADVISOR_ADVICE_JSON_SCHEMA,
    });

    // Even when workerExecutionMode is rpc_detached, troop-advisor stays on delegation
    const { bus, emitted } = makeMockEventBus();
    const adapter = new PiSubagentsAdapter(
      { events: bus },
      { workerExecutionMode: "rpc_detached" },
    );
    try {
      await adapter.spawn({
        ownerRunId: "run-adv-2",
        nodeId: "advisor:triage_counsel:1",
        requestId: "req-adv-2",
        agent: "troop-advisor",
        task: "Advise on pause",
        cwd: "/tmp/repo",
        context: "fresh",
        outputSchema: ADVISOR_ADVICE_JSON_SCHEMA,
      });
      const reqEvents = emitted.filter(
        (e) => e.channel === SUBAGENT_DELEGATION_REQUEST_EVENT,
      );
      assert.equal(reqEvents.length, 1);
      const data = reqEvents[0]!.data as Record<string, unknown>;
      assert.equal(data.agent, "troop-advisor");
      assert.deepEqual(data.intercomBridge, { mode: "off" });
    } finally {
      adapter.dispose();
    }
  });
});

describe("parseAdvisorAdvice JSON & resilient fallback parsing", () => {
  it("validates modes and parses strict JSON, structured objects, fenced JSON, and prose-embedded JSON", () => {
    assert.deepEqual([...VALID_ADVISOR_CONSULTATION_MODES], [
      "plan_critique",
      "stuck_diagnosis",
      "triage_counsel",
    ]);
    assert.equal(isValidAdvisorConsultationMode("plan_critique"), true);
    assert.equal(isValidAdvisorConsultationMode("stuck_diagnosis"), true);
    assert.equal(isValidAdvisorConsultationMode("triage_counsel"), true);
    assert.equal(isValidAdvisorConsultationMode("other"), false);

    // 1. Direct strict JSON string
    const strict = parseAdvisorAdvice(
      JSON.stringify({
        mode: "stuck_diagnosis",
        summary: "Ledger compares raw JSON strings instead of canonical payload hashes.",
        rootCause: "computePayloadHash() skipped key sorting in src/billing/ledger.ts:42.",
        recommendations: [
          "Sort object keys recursively before SHA-256 hashing in src/billing/ledger.ts",
          "Add key-order invariance test in test/billing/ledger.test.ts",
          "Sort object keys recursively before SHA-256 hashing in src/billing/ledger.ts",
        ],
        contractGaps: ["contracts.md should specify canonical JSON key ordering for payloadHash"],
        riskFlags: ["Existing persisted hash fixtures assume UTF-8 lowercase hex"],
        confidence: "HIGH",
      }),
      "stuck_diagnosis",
    );
    assert.deepEqual(strict, {
      mode: "stuck_diagnosis",
      summary: "Ledger compares raw JSON strings instead of canonical payload hashes.",
      rootCause: "computePayloadHash() skipped key sorting in src/billing/ledger.ts:42.",
      recommendations: [
        "Sort object keys recursively before SHA-256 hashing in src/billing/ledger.ts",
        "Add key-order invariance test in test/billing/ledger.test.ts",
      ],
      contractGaps: ["contracts.md should specify canonical JSON key ordering for payloadHash"],
      riskFlags: ["Existing persisted hash fixtures assume UTF-8 lowercase hex"],
      confidence: "high",
    });

    // 2. Structured object directly (e.g. event.structuredOutput), stamping authoritative mode
    const fromObject = parseAdvisorAdvice(
      {
        mode: "wrong_mode",
        summary: "Task t2 misses re-export in src/index.ts",
        recommendations: "Add barrel task t3 owning src/index.ts",
        confidence: "medium",
      },
      "plan_critique",
    );
    assert.deepEqual(fromObject, {
      mode: "plan_critique",
      summary: "Task t2 misses re-export in src/index.ts",
      recommendations: ["Add barrel task t3 owning src/index.ts"],
      confidence: "medium",
    });
    assert.equal("rootCause" in fromObject, false);
    assert.equal("contractGaps" in fromObject, false);
    assert.equal("riskFlags" in fromObject, false);

    // 3. Markdown-fenced JSON after an unrelated code block and unrelated JSON snippet
    const fencedWithNoise = [
      "I checked the config snippet:",
      "```json",
      '{"unrelated": true}',
      "```",
      "Here is the structured advice:",
      "```json",
      JSON.stringify({
        summary: "Amend contracts.md v2 to define retry error code",
        recommendations: ["Bump contract to v2", "Retry t1 and t2"],
        contractGaps: ["Missing IdempotencyConflictError code"],
        confidence: "high",
      }),
      "```",
    ].join("\n");
    const parsedFenced = parseAdvisorAdvice(fencedWithNoise, "triage_counsel");
    assert.equal(parsedFenced.mode, "triage_counsel");
    assert.equal(parsedFenced.summary, "Amend contracts.md v2 to define retry error code");
    assert.deepEqual(parsedFenced.recommendations, [
      "Bump contract to v2",
      "Retry t1 and t2",
    ]);
    assert.deepEqual(parsedFenced.contractGaps, [
      "Missing IdempotencyConflictError code",
    ]);
    assert.equal(parsedFenced.confidence, "high");

    // 4. Unfenced JSON object embedded in prose (with braces inside string values)
    const proseWrapped =
      'After inspecting files, my verdict is {"summary":"Use Map<{id}> lookup","recommendations":["Replace O(n) scan in ledger.ts"]} hope this helps.';
    const parsedProse = parseAdvisorAdvice(proseWrapped, "stuck_diagnosis");
    assert.equal(parsedProse.summary, "Use Map<{id}> lookup");
    assert.deepEqual(parsedProse.recommendations, [
      "Replace O(n) scan in ledger.ts",
    ]);
    assert.equal(parsedProse.confidence, "medium");

    // 5. Partial JSON missing summary synthesizes summary from rootCause
    const noSummary = parseAdvisorAdvice(
      JSON.stringify({
        rootCause: "Missing await on store.save()",
        recommendations: ["Await store.save() before returning"],
      }),
      "stuck_diagnosis",
    );
    assert.equal(noSummary.summary, "Missing await on store.save()");
    assert.equal(noSummary.rootCause, "Missing await on store.save()");
    assert.equal(noSummary.confidence, "medium");
  });

  it("handles malformed JSON, plain text, and empty inputs cleanly with low-confidence fallback", () => {
    const plainText = [
      "## Diagnosis",
      "The test fails because ttlMs is compared in seconds instead of milliseconds.",
      "- Convert ttlSec * 1000 before storing expiresAt",
      "- Update test/billing/ledger.test.ts fake clock step",
    ].join("\n");
    const fallback = parseAdvisorAdvice(plainText, "stuck_diagnosis");
    assert.equal(fallback.mode, "stuck_diagnosis");
    assert.equal(fallback.confidence, "low");
    assert.match(fallback.summary, /ttlMs is compared in seconds/);
    assert.deepEqual(fallback.recommendations, [
      "Convert ttlSec * 1000 before storing expiresAt",
      "Update test/billing/ledger.test.ts fake clock step",
    ]);

    const brokenJson = '```json\n{"summary": "truncated mid-stream\n```';
    const brokenFallback = parseAdvisorAdvice(brokenJson, "plan_critique");
    assert.equal(brokenFallback.mode, "plan_critique");
    assert.equal(brokenFallback.confidence, "low");
    assert.ok(brokenFallback.summary.length > 0);

    for (const empty of ["", "   \n ", null, undefined, {}, [], 123]) {
      const res = parseAdvisorAdvice(empty, "triage_counsel");
      assert.equal(res.mode, "triage_counsel");
      assert.equal(res.confidence, "low");
      assert.deepEqual(res.recommendations, []);
      assert.match(res.summary, /no parseable guidance/i);
    }

    // Format instructions mention the mode and strict JSON requirements
    const instructions = formatAdvisorOutputInstructions("plan_critique");
    assert.match(instructions, /"plan_critique"/);
    assert.match(instructions, /AdvisorAdvice/);
  });
});

describe("Advisor prompt builders & worker guidance injection", () => {
  it("builds plan critique prompt with contract, DAG, verify commands, scout findings, and strict JSON output instructions", () => {
    const prompt = buildPlanCritiqueAdvisorPrompt({
      goal: "Add idempotency keys across billing endpoints",
      contractsMarkdown: "# Contract\n`export interface IdempotencyRecord { key: string; }`",
      tasks: [
        {
          id: "t0",
          title: "Define ledger types",
          phase: "foundation",
          description: "Create shared types in src/billing/types.ts.",
          dependsOn: [],
          ownedPaths: ["src/billing/types.ts"],
          acceptanceCriteria: ["Exports IdempotencyRecord"],
          difficulty: "easy",
          risk: "low",
        },
        {
          id: "t1",
          title: "Implement ledger",
          phase: "core",
          description: "Implement TTL store and hash comparison.",
          dependsOn: ["t0"],
          ownedPaths: ["src/billing/ledger.ts", "test/billing/ledger.test.ts"],
          acceptanceCriteria: ["Rejects mismatched payload hash"],
          verifyCommands: ["node --test test/billing/ledger.test.ts"],
          skipPerMergeVerify: true,
          difficulty: "hard",
          risk: "high",
        },
      ],
      subdirPrefix: "packages/billing/",
      perMergeVerifyCommands: ["npm run typecheck"],
      finalVerifyCommands: ["npm run typecheck", "npm test"],
      focusQuestion: "Are there hidden callers in src/api/checkout.ts?",
      scoutSummary: "src/api/checkout.ts calls chargeCard() directly.",
    });

    assert.match(prompt, /Pre-Dispatch Plan & Contract Critique/);
    assert.match(prompt, /Add idempotency keys across billing endpoints/);
    assert.match(prompt, /Are there hidden callers in src\/api\/checkout\.ts\?/);
    assert.match(prompt, /packages\/billing\//);
    assert.match(prompt, /Proposed Task DAG \(2 tasks\)/);
    assert.match(prompt, /phase=foundation, difficulty=easy, risk=low/);
    assert.match(prompt, /skipPerMergeVerify=true/);
    assert.match(prompt, /node --test test\/billing\/ledger\.test\.ts/);
    assert.match(prompt, /npm run typecheck/);
    assert.match(prompt, /src\/api\/checkout\.ts calls chargeCard\(\)/);
    assert.match(prompt, /"plan_critique"/);
  });

  it("builds stuck-task diagnosis prompt with attempt history, retry evidence, diff, sibling map, and non-discarded blackboard", () => {
    const run = makeSampleRun();
    const attempt1: TaskAttempt = {
      attempt: 1,
      contractVersion: 1,
      baseIntegrationSha: run.baseCommit,
      attemptBaseSha: run.baseCommit,
      outcome: "verify_cmd_failed",
      summary: "TypeError: expected 409 conflict error",
      difficulty: "medium",
      modelUsed: "anthropic/claude-sonnet-4",
      thinkingUsed: "medium",
      startedAt: "2026-12-25T14:01:00Z",
      endedAt: "2026-12-25T14:02:00Z",
    };
    const attempt2: TaskAttempt = {
      attempt: 2,
      contractVersion: 1,
      baseIntegrationSha: run.baseCommit,
      attemptBaseSha: run.baseCommit,
      outcome: "verifier_rejected",
      summary: "Rejected by verifier",
      difficulty: "hard",
      modelUsed: "anthropic/claude-sonnet-4",
      thinkingUsed: "high",
      verdict: {
        pass: false,
        blockers: [
          {
            category: "contract_violation",
            path: "src/billing/ledger.ts",
            line: 54,
            description: "Does not preserve original response body on replay",
            requiredFix: "Return cached response snapshot when hash matches",
          },
        ],
        nonBlockingNotes: [],
      },
      startedAt: "2026-12-25T14:03:00Z",
      endedAt: "2026-12-25T14:04:00Z",
    };
    const task = makeSampleTask({ attempts: [attempt1, attempt2] });
    const sibling = makeSampleTask({
      id: "t2",
      title: "Checkout adapter",
      ownedPaths: ["src/api/checkout.ts"],
      status: "pending",
    });
    const blackboard: BlackboardEntry[] = [
      {
        id: "bb-1",
        taskId: "t0",
        status: "committed",
        kind: "interface_note",
        summary: "IdempotencyConflictError must expose code='IDEMPOTENCY_CONFLICT'",
        createdAt: "2026-12-25T14:00:30Z",
      },
      {
        id: "bb-2",
        taskId: "t1",
        status: "discarded",
        kind: "warning",
        summary: "DISCARDED_SECRET_NOTE",
        createdAt: "2026-12-25T14:01:30Z",
      },
    ];

    const prompt = buildStuckTaskAdvisorPrompt({
      run,
      task,
      contractsMarkdown: "# Contract v1",
      allTasks: [task, sibling],
      blackboardEntries: blackboard,
      retryContext: {
        failedCommand: "npm test",
        exitCode: 1,
        commandOutput: "AssertionError: expected cached body",
        violatingPaths: ["src/api/checkout.ts"],
        diffSummary: "1 file changed, 20 insertions(+)",
      },
      diffText: "diff --git a/src/billing/ledger.ts b/src/billing/ledger.ts\n+return null;",
      focusQuestion: "Why did replay return null?",
    });

    assert.match(prompt, /Stuck-Task Root-Cause Diagnosis/);
    assert.match(prompt, /attempt #1 \| verify_cmd_failed \| contract v1 \| tier=medium \| model=anthropic\/claude-sonnet-4:medium/);
    assert.match(prompt, /attempt #2 \| verifier_rejected/);
    assert.match(prompt, /Return cached response snapshot when hash matches/);
    assert.match(prompt, /Failing command: `npm test` \(exit code 1\)/);
    assert.match(prompt, /src\/api\/checkout\.ts/);
    assert.match(prompt, /\+return null;/);
    assert.match(prompt, /IDEMPOTENCY_CONFLICT/);
    assert.doesNotMatch(prompt, /DISCARDED_SECRET_NOTE/);
    assert.match(prompt, /Why did replay return null\?/);
    assert.match(prompt, /"stuck_diagnosis"/);
  });

  it("builds triage advisor prompt for pause checkpoints (contract_blocker, verifier_escalation, final_verify_failed, retry exhaustion)", () => {
    const run = makeSampleRun({
      status: "paused",
      pauseReason: "contract_amendment",
    });
    const failedTask = makeSampleTask({
      status: "failed",
      attempts: [
        {
          attempt: 1,
          contractVersion: 1,
          baseIntegrationSha: run.baseCommit,
          attemptBaseSha: run.baseCommit,
          outcome: "contract_blocked",
          summary: "contracts.md omits IdempotencyStore.delete() signature",
          startedAt: "2026-12-25T14:01:00Z",
          endedAt: "2026-12-25T14:02:00Z",
        },
      ],
    });
    const blocker: BlackboardEntry = {
      id: "bb-block-1",
      taskId: "t1",
      attempt: 1,
      status: "provisional",
      kind: "contract_blocker",
      summary: "Need explicit TTL cleanup method in contracts.md",
      paths: ["src/billing/ledger.ts"],
      createdAt: "2026-12-25T14:02:00Z",
    };
    const proposal: ProposedTask = {
      id: "prop-9",
      proposedByTaskId: "t1",
      proposedByAttempt: 1,
      title: "Wire checkout route to ledger",
      description: "Pass idempotency key header from HTTP layer.",
      dependsOn: ["t1"],
      ownedPaths: ["src/api/checkout.ts"],
      acceptanceCriteria: ["Forwards Idempotency-Key header"],
      rationale: "Unowned caller discovered during implementation",
      status: "pending",
    };
    const triageContext: TroopTriageContext = {
      pauseReason: "contract_amendment",
      remediationsUsed: 1,
      maxAutoRemediations: 5,
      remediationsRemaining: 4,
      amendmentsUsed: 0,
      maxAutoAmendments: 3,
      amendmentsRemaining: 3,
      failureSignature: "contract_blocker:t1",
      stagnated: false,
      humanDecisionRequired: false,
      failedTasks: [
        {
          id: "t1",
          title: failedTask.title,
          reason: "Blocked on missing delete() contract",
          lastAttemptOutcome: "contract_blocked",
        },
      ],
      pendingContractBlockers: [blocker],
      diagnostic: "Final verify failed on missing export",
    };

    const prompt = buildTriageAdvisorPrompt({
      run,
      tasks: [failedTask],
      contractsMarkdown: "# Contract v1",
      blackboardEntries: [blocker],
      triageContext,
      pendingProposals: [proposal],
      diffStat: " src/billing/types.ts | 12 ++++++++++++\n 1 file changed, 12 insertions(+)",
    });

    assert.match(prompt, /Cross-Task Pause Triage & Recovery Counsel/);
    assert.match(prompt, /Pause Reason: `contract_amendment`/);
    assert.match(prompt, /Auto-remediations: 1\/5 \(4 remaining\)/);
    assert.match(prompt, /Pending Contract Blockers/);
    assert.match(prompt, /Need explicit TTL cleanup method/);
    assert.match(prompt, /Pending Task Proposals/);
    assert.match(prompt, /prop-9/);
    assert.match(prompt, /Final verify failed on missing export/);
    assert.match(prompt, /src\/billing\/types\.ts \| 12/);
    assert.match(prompt, /"triage_counsel"/);
  });

  it("formats buildAdvisorGuidanceSection and injects advisorGuidance into buildWorkerPrompt with full backwards compatibility", () => {
    const run = makeSampleRun();
    const task = makeSampleTask({
      attempts: [
        {
          attempt: 1,
          contractVersion: 1,
          baseIntegrationSha: run.baseCommit,
          attemptBaseSha: run.baseCommit,
          outcome: "verify_cmd_failed",
          summary: "Hash mismatch on replay",
          startedAt: "2026-12-25T14:01:00Z",
          endedAt: "2026-12-25T14:02:00Z",
        },
      ],
    });

    // Empty / undefined guidance returns null and keeps buildWorkerPrompt unchanged
    assert.equal(buildAdvisorGuidanceSection(undefined), null);
    assert.equal(buildAdvisorGuidanceSection("   "), null);

    const basePrompt = buildWorkerPrompt({
      run,
      task,
      contractsMarkdown: "# Contract v1",
      allTasks: [task],
      blackboardEntries: [],
      steeringNotes: ["Keep helper pure"],
    });
    assert.doesNotMatch(basePrompt, /## Advisor Guidance/);

    const advice: AdvisorAdvice = {
      mode: "stuck_diagnosis",
      summary: "Normalize object keys before hashing payloads.",
      rootCause: "JSON.stringify preserves insertion order.",
      recommendations: [
        "Implement stableStringify() in src/billing/ledger.ts",
        "Add unit test with reversed key order",
      ],
      contractGaps: ["Specify canonical JSON serialization in contracts.md"],
      riskFlags: ["Handle null and arrays without sorting array elements"],
      confidence: "high",
    };

    const section = buildAdvisorGuidanceSection(advice, {
      model: "anthropic/claude-opus-4:high",
    });
    assert.ok(section);
    assert.match(section, /^## Advisor Guidance \(anthropic\/claude-opus-4:high, confidence: high\)/);
    assert.match(section, /\*\*Summary:\*\* Normalize object keys before hashing payloads\./);
    assert.match(section, /\*\*Root Cause:\*\* JSON\.stringify preserves insertion order\./);
    assert.match(section, /1\. Implement stableStringify\(\)/);
    assert.match(section, /2\. Add unit test with reversed key order/);
    assert.match(section, /Potential Contract Gaps/);
    assert.match(section, /Watch Out For/);

    // Idempotent when already formatted section is passed back in
    assert.equal(buildAdvisorGuidanceSection(section), section);

    // Worker prompt injects advisor guidance after Retry Failure Packet and before Operator Steering
    const promptWithGuidance = buildWorkerPrompt({
      run,
      task,
      contractsMarkdown: "# Contract v1",
      allTasks: [task],
      blackboardEntries: [],
      steeringNotes: ["Keep helper pure"],
      advisorGuidance: section,
    });
    const retryIdx = promptWithGuidance.indexOf("## Retry Failure Packet");
    const advisorIdx = promptWithGuidance.indexOf("## Advisor Guidance");
    const steerIdx = promptWithGuidance.indexOf("## Operator Steering & Guidance");
    assert.ok(retryIdx > -1 && advisorIdx > retryIdx && steerIdx > advisorIdx);

    // Also supports retryContext.advisorGuidance fallback with plain string
    const promptViaRetryContext = buildWorkerPrompt({
      run,
      task,
      contractsMarkdown: "# Contract v1",
      allTasks: [task],
      blackboardEntries: [],
      retryContext: {
        advisorGuidance: "Sort object keys before hashing.",
      },
    });
    assert.match(promptViaRetryContext, /## Advisor Guidance \(Tactical Retry Notes\)/);
    assert.match(promptViaRetryContext, /Sort object keys before hashing\./);
  });
});

describe("RunnerSessionTracker troop-advisor delegations, telemetry, RunUsage & Stage 2 stall recycle", () => {
  it("tracks active advisor activity, emits live telemetry, and forwards RunUsage unchanged on completion", async () => {
    let spawnedHandle: ReturnType<FakeRunnerAdapter["getHandle"]> | undefined;
    const runner = new FakeRunnerAdapter({
      onSpawn: (_req, handle) => {
        spawnedHandle = handle;
      },
    });

    const telemetry: AgentTelemetryEvent[] = [];
    let activityChanges = 0;
    const tracker = new RunnerSessionTracker({
      runner,
      activityThrottleMs: 0,
      isClosed: () => false,
      getStallConfig: () => ({ stallTimeoutMs: 5_000, isRpcDetached: false }),
      onWorkerTerminal: () => {},
      onActivityChange: () => {
        activityChanges++;
      },
      onAgentTelemetry: (ev) => telemetry.push(ev),
      onStallDetected: () => {},
    });
    trackersToShutdown.push(tracker);

    const delegationPromise = tracker.runDelegation(
      {
        ownerRunId: "run-adv",
        nodeId: "advisor:stuck_diagnosis:t1:2",
        requestId: "req-adv-live-1",
        agent: "troop-advisor",
        task: "Diagnose t1",
        cwd: process.cwd(),
        context: "fresh",
        label: "advisor stuck t1",
        model: "anthropic/claude-opus-4",
        thinking: "high",
        outputSchema: ADVISOR_ADVICE_JSON_SCHEMA,
      },
      { taskId: "t1", advisorMode: "stuck_diagnosis" },
    );

    await waitForCondition(() => Boolean(spawnedHandle));

    // Active advisor activity is visible while running
    const runningActivities = tracker.getActiveAdvisorActivities();
    const act = runningActivities["advisor:stuck_diagnosis:t1:2"];
    assert.ok(act);
    assert.equal(act.requestId, "req-adv-live-1");
    assert.equal(act.mode, "stuck_diagnosis");
    assert.equal(act.taskId, "t1");
    assert.equal(act.model, "anthropic/claude-opus-4");
    assert.equal(act.thinking, "high");

    // Emit progress update
    spawnedHandle!.emitProgress({
      currentAction: "Reading src/billing/ledger.ts",
      toolName: "read",
      output: "Inspecting hash function",
    });
    const updatedAct =
      tracker.getActiveAdvisorActivities()["advisor:stuck_diagnosis:t1:2"];
    assert.equal(updatedAct?.currentAction, "Reading src/billing/ledger.ts");
    assert.equal(updatedAct?.toolName, "read");
    assert.equal(updatedAct?.recentOutput, "Inspecting hash function");

    // Complete with full RunUsage including cacheReadTokens/cacheWriteTokens/turns
    const expectedUsage: RunUsage = {
      inputTokens: 4_200,
      outputTokens: 610,
      cacheReadTokens: 1_800,
      cacheWriteTokens: 250,
      costUsd: 0.0875,
      turns: 4,
    };
    const structuredAdvice: AdvisorAdvice = {
      mode: "stuck_diagnosis",
      summary: "Use canonical key ordering before hashing.",
      recommendations: ["Add stableStringify()"],
      confidence: "high",
    };
    spawnedHandle!.complete({
      output: JSON.stringify(structuredAdvice),
      structuredOutput: structuredAdvice,
      usage: expectedUsage,
    });

    const result = await delegationPromise;
    assert.equal(result.type, "completed");
    assert.deepEqual(result.usage, expectedUsage);
    assert.deepEqual(result.structuredOutput, structuredAdvice);

    // Activity map cleared cleanly upon completion
    assert.deepEqual(tracker.getActiveAdvisorActivities(), {});
    assert.ok(activityChanges >= 2);

    // Live telemetry emitted started -> progress -> completed with role: "advisor"
    const runnerEvents = telemetry.filter(
      (ev): ev is Extract<AgentTelemetryEvent, { kind: "runner_event" }> =>
        ev.kind === "runner_event",
    );
    const eventTypes = runnerEvents.map((ev) => ev.event.type);
    assert.equal(eventTypes[0], "started");
    assert.ok(eventTypes.includes("progress"));
    assert.equal(eventTypes[eventTypes.length - 1], "completed");
    for (const ev of runnerEvents) {
      assert.equal(ev.role, "advisor");
      assert.equal(ev.agentNodeId, "advisor:stuck_diagnosis:t1:2");
      assert.equal(ev.taskId, "t1");
      assert.equal(ev.advisorMode, "stuck_diagnosis");
      assert.equal(ev.model, "anthropic/claude-opus-4");
      assert.equal(ev.thinking, "high");
    }
    const completedTelemetry = runnerEvents[runnerEvents.length - 1]!;
    assert.deepEqual(completedTelemetry.event.usage, expectedUsage);
  });

  it("recycles wedged troop-advisor delegations at Stage 2 stall, stops late-resolving orphans, and does not stop fast synchronous completions", async () => {
    // 1. Wedged advisor triggers Stage 1 stall + Stage 2 recycle cleanly
    const runner = new FakeRunnerAdapter();
    const detected: ChildStallInfo[] = [];
    const recycled: ChildStallInfo[] = [];
    const telemetry: AgentTelemetryEvent[] = [];

    const tracker = new RunnerSessionTracker({
      runner,
      isClosed: () => false,
      getStallConfig: () => ({ stallTimeoutMs: 60, isRpcDetached: false }),
      onWorkerTerminal: () => {},
      onAgentTelemetry: (ev) => telemetry.push(ev),
      onStallDetected: (info) => detected.push(info),
      onStallRecycle: (info) => recycled.push(info),
    });
    trackersToShutdown.push(tracker);

    const wedgedEvent = await tracker.runDelegation({
      ownerRunId: "run-adv-stall",
      nodeId: "plan_critique:1",
      requestId: "req-adv-wedged",
      agent: "troop-advisor",
      task: "Critique plan",
      cwd: process.cwd(),
      context: "fresh",
      label: "advisor:plan_critique",
      model: "anthropic/claude-opus-4",
    });

    assert.equal(wedgedEvent.type, "stopped");
    assert.match(wedgedEvent.error ?? "", /Stalled troop-advisor.*recycled/i);
    assert.equal(detected.some((d) => d.role === "troop-advisor"), true);
    assert.equal(recycled.some((r) => r.role === "troop-advisor"), true);
    assert.equal(Object.keys(tracker.getActiveAdvisorActivities()).length, 0);
    assert.ok(runner.stops.length >= 1);
    assert.equal(
      telemetry.some(
        (ev) =>
          ev.kind === "stalled" &&
          ev.agentNodeId === "advisor:plan_critique:1" &&
          ev.stalled === true,
      ),
      true,
    );
    assert.equal(
      telemetry.some(
        (ev) =>
          ev.kind === "runner_event" &&
          ev.role === "advisor" &&
          ev.advisorMode === "plan_critique" &&
          ev.event.type === "stopped",
      ),
      true,
    );

    // 2. Late-resolving spawn after Stage 2 recycle stops orphaned runId (even without onStallRecycle)
    let resolveLateSpawn!: (val: { runId: string }) => void;
    const stoppedLateIds: string[] = [];
    const lateRunner = new FakeRunnerAdapter();
    lateRunner.spawn = () =>
      new Promise<{ runId: string }>((resolve) => {
        resolveLateSpawn = resolve;
      });
    lateRunner.stop = async (runId: string) => {
      stoppedLateIds.push(runId);
    };
    const lateTracker = new RunnerSessionTracker({
      runner: lateRunner,
      isClosed: () => false,
      getStallConfig: () => ({ stallTimeoutMs: 50, isRpcDetached: false }),
      onWorkerTerminal: () => {},
      onStallDetected: () => {},
    });
    trackersToShutdown.push(lateTracker);

    const lateRes = await lateTracker.runDelegation({
      ownerRunId: "run-adv-late",
      nodeId: "advisor:triage_counsel:1",
      requestId: "req-adv-late",
      agent: "troop-advisor",
      task: "Triage pause",
      cwd: process.cwd(),
      context: "fresh",
    });
    assert.equal(lateRes.type, "stopped");
    resolveLateSpawn({ runId: "orphan-advisor-run-1" });
    await waitForCondition(() => stoppedLateIds.includes("orphan-advisor-run-1"));

    // 3. Synchronous normal completion/failure must NOT trigger spurious runner.stop(runId)
    const syncRunner = new FakeRunnerAdapter({
      onSpawn: (req, handle) => {
        if (req.requestId === "req-adv-sync-fail") {
          handle.fail("provider error");
          return;
        }
        handle.complete({
          output: '{"summary":"ok","recommendations":[],"confidence":"high"}',
        });
      },
    });
    const syncTracker = new RunnerSessionTracker({
      runner: syncRunner,
      isClosed: () => false,
      getStallConfig: () => ({ stallTimeoutMs: 500, isRpcDetached: false }),
      onWorkerTerminal: () => {},
      onStallDetected: () => {},
    });
    trackersToShutdown.push(syncTracker);

    const syncOk = await syncTracker.runDelegation({
      ownerRunId: "run-adv-sync",
      nodeId: "advisor:plan_critique:sync",
      requestId: "req-adv-sync-ok",
      agent: "troop-advisor",
      task: "Sync advisor ok",
      cwd: process.cwd(),
      context: "fresh",
    });
    assert.equal(syncOk.type, "completed");

    const syncFail = await syncTracker.runDelegation({
      ownerRunId: "run-adv-sync",
      nodeId: "advisor:plan_critique:fail",
      requestId: "req-adv-sync-fail",
      agent: "troop-advisor",
      task: "Sync advisor fail",
      cwd: process.cwd(),
      context: "fresh",
    });
    assert.equal(syncFail.type, "failed");

    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(
      syncRunner.stops,
      [],
      "Synchronous normal advisor completion/failure must not trigger runner.stop(runId)",
    );

    // 4. AbortSignal cancels active advisor cleanly and clears activities
    let abortHandle: ReturnType<FakeRunnerAdapter["getHandle"]> | undefined;
    const abortRunner = new FakeRunnerAdapter({
      onSpawn: (_req, handle) => {
        abortHandle = handle;
      },
    });
    const abortTracker = new RunnerSessionTracker({
      runner: abortRunner,
      isClosed: () => false,
      getStallConfig: () => ({ stallTimeoutMs: 5_000, isRpcDetached: false }),
      onWorkerTerminal: () => {},
      onStallDetected: () => {},
    });
    trackersToShutdown.push(abortTracker);

    const ac = new AbortController();
    const abortPromise = abortTracker.runDelegation(
      {
        ownerRunId: "run-adv-abort",
        nodeId: "advisor:triage_counsel:abort",
        requestId: "req-adv-abort",
        agent: "troop-advisor",
        task: "Cancel me",
        cwd: process.cwd(),
        context: "fresh",
      },
      { signal: ac.signal },
    );
    await waitForCondition(() => Boolean(abortHandle));
    assert.equal(Object.keys(abortTracker.getActiveAdvisorActivities()).length, 1);
    ac.abort();
    const aborted = await abortPromise;
    assert.equal(aborted.type, "stopped");
    assert.equal(aborted.error, "Aborted");
    assert.equal(Object.keys(abortTracker.getActiveAdvisorActivities()).length, 0);
    assert.equal(abortRunner.stops.length, 1);

    // 5. Type-check sample TroopEvent advisor union shapes
    const sampleEvents: TroopEvent[] = [
      {
        schemaVersion: 1,
        timestamp: "2026-12-25T14:00:00Z",
        runId: "run-adv",
        type: "advisor_started",
        requestId: "req-1",
        mode: "plan_critique",
        model: "anthropic/claude-opus-4",
        thinking: "high",
      },
      {
        schemaVersion: 1,
        timestamp: "2026-12-25T14:00:05Z",
        runId: "run-adv",
        type: "advisor_completed",
        requestId: "req-1",
        mode: "plan_critique",
        summary: "Plan looks solid",
        confidence: "high",
        recommendationsCount: 0,
        durationMs: 5_000,
        usage: { inputTokens: 100, outputTokens: 50, costUsd: 0.01 },
      },
      {
        schemaVersion: 1,
        timestamp: "2026-12-25T14:00:10Z",
        runId: "run-adv",
        type: "advisor_failed",
        requestId: "req-2",
        mode: "stuck_diagnosis",
        taskId: "t1",
        attempt: 2,
        error: "Stalled troop-advisor recycled",
        durationMs: 10_000,
      },
    ];
    assert.equal(sampleEvents.length, 3);
  });
});
