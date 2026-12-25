import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  CONTROLLER_BRIDGE_SYMBOL,
  getRunBridge,
  readWorkerBinding,
  registerRunBridge,
  resolveWorkerBindingPath,
  unregisterRunBridge,
  writeWorkerBinding,
  type BridgeHandler,
} from "../src/bridge.ts";
import {
  MAX_SUBAGENT_TIMEOUT_MS,
  resolveRunConfig,
} from "../src/config.ts";
import { truncateAtWordBoundary } from "../src/controller/bridge-host.ts";
import { summarizePassedVerifyCommands } from "../src/controller/merge-pipeline.ts";
import { computeUnifiedDiff } from "../src/diff-util.ts";
import {
  ADVISOR_ADVICE_JSON_SCHEMA,
  TROOP_ADVISOR_SYSTEM_PROMPT,
  TROOP_SCOUT_SYSTEM_PROMPT,
  TROOP_VERIFIER_SYSTEM_PROMPT,
  TROOP_WORKER_SYSTEM_PROMPT,
  VERIFIER_VERDICT_JSON_SCHEMA,
  buildFinalVerifierPrompt,
  buildVerifierPrompt,
  buildWorkerPrompt,
  selectRetryFailureContext,
  validateFinalVerifierVerdict,
  validateVerifierVerdict,
} from "../src/prompts.ts";
import { FakeRunnerAdapter } from "../src/runner/fake.ts";
import {
  EXTERNAL_RUNS_REGISTRY_SYMBOL,
  FleetRunsPublisher,
  PiSubagentsAdapter,
  RUNTIME_AGENT_REGISTER_EVENT,
  SUBAGENT_DELEGATION_CANCEL_EVENT,
  SUBAGENT_DELEGATION_REQUEST_EVENT,
  SUBAGENT_DELEGATION_RESPONSE_EVENT,
  SUBAGENT_DELEGATION_STARTED_EVENT,
  SUBAGENT_DELEGATION_UPDATE_EVENT,
  buildDelegationRequest,
  registerTroopRuntimeRoles,
  resolveFleetSessionId,
  resolveTroopWorkerToolsPath,
  type PiEventBus,
  type RuntimeAgentRegisterPayload,
} from "../src/runner/pi-subagents.ts";
import type {
  BlackboardEntry,
  ProposedTask,
  TroopExtensionBinding,
  RunnerEvent,
  SpawnRequest,
  SwarmRun,
  TaskAttempt,
  TaskNode,
  VerifierVerdict,
} from "../src/types.ts";

const ALLOWED_DELEGATION_KEYS = new Set([
  "requestId",
  "ownerRunId",
  "nodeId",
  "agent",
  "task",
  "context",
  "cwd",
  "result",
  "model",
  "thinking",
  "timeoutMs",
  "toolBudget",
  "skill",
  "artifacts",
  "intercomBridge",
]);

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
    id: "20261210-120000-abc123",
    goal: "Split auth module into parser and token validator",
    baseCommit: "1111111111111111111111111111111111111111",
    integrationBranch: "troop/20261210-120000-abc123/integration",
    expectedIntegrationSha: "2222222222222222222222222222222222222222",
    contractVersion: 1,
    contractSha256: "deadbeef",
    status: "running",
    createdAt: "2026-12-10T12:00:00Z",
    updatedAt: "2026-12-10T12:00:00Z",
    config: resolveRunConfig({
      perMergeVerifyCommands: ["npm test"],
      finalVerifyCommands: ["npm run lint", "npm test"],
    }),
    budget: {
      spawnsUsed: 1,
      inputTokens: 0,
      outputTokens: 0,
      estimatedCostUsd: 0,
    },
    ...overrides,
  };
}

function makeSampleTask(overrides?: Partial<TaskNode>): TaskNode {
  return {
    id: "t1",
    title: "Implement auth parser",
    description: "Parse JWT headers and claims cleanly.",
    dependsOn: ["t0"],
    ownedPaths: ["src/auth/parser.ts", "test/auth/parser.test.ts"],
    acceptanceCriteria: [
      "Exports parseJwtHeader(raw: string)",
      "Rejects malformed base64 segments",
    ],
    leaseHeld: true,
    status: "ready",
    attempts: [],
    ...overrides,
  };
}

function makeSampleProposal(overrides?: Partial<ProposedTask>): ProposedTask {
  return {
    id: "prop-1",
    proposedByTaskId: "t1",
    proposedByAttempt: 1,
    title: "Update billing caller to pass token leeway",
    description: "Pass explicit clockSkewSec to parseJwtHeader in billing.",
    dependsOn: ["t1"],
    blocks: ["t3"],
    ownedPaths: ["src/billing/auth-adapter.ts"],
    acceptanceCriteria: [
      "Billing adapter passes clockSkewSec",
      "Existing billing unit tests pass",
    ],
    rationale: "Discovered hidden call site outside t1 ownedPaths.",
    status: "pending",
    ...overrides,
  };
}

describe("JSON schemas & system prompts", () => {
  it("exports plain JSON schemas well under pi-subagents 64 KiB cap", () => {
    const verifierBytes = Buffer.byteLength(
      JSON.stringify(VERIFIER_VERDICT_JSON_SCHEMA),
      "utf8",
    );
    assert.ok(verifierBytes > 100 && verifierBytes <= 64 * 1024);
    assert.equal(VERIFIER_VERDICT_JSON_SCHEMA.type, "object");

    const advisorBytes = Buffer.byteLength(
      JSON.stringify(ADVISOR_ADVICE_JSON_SCHEMA),
      "utf8",
    );
    assert.ok(advisorBytes > 100 && advisorBytes <= 64 * 1024);
    assert.equal(ADVISOR_ADVICE_JSON_SCHEMA.type, "object");
  });

  it("includes key guardrails in role system prompts (RFC-0004 read-only scout researcher + worker/verifier/advisor)", () => {
    assert.match(TROOP_SCOUT_SYSTEM_PROMPT, /read-only codebase researcher/i);
    assert.match(TROOP_SCOUT_SYSTEM_PROMPT, /read, grep, find, and ls/i);
    assert.match(TROOP_SCOUT_SYSTEM_PROMPT, /Relevant Files/i);
    assert.match(TROOP_SCOUT_SYSTEM_PROMPT, /Key Types, Signatures & Contracts/i);
    assert.match(TROOP_SCOUT_SYSTEM_PROMPT, /Call Sites & Dependencies/i);
    assert.match(TROOP_SCOUT_SYSTEM_PROMPT, /Risks & Gotchas/i);
    assert.match(TROOP_SCOUT_SYSTEM_PROMPT, /Suggested File-Ownership Boundaries/i);
    assert.doesNotMatch(TROOP_SCOUT_SYSTEM_PROMPT, /ScoutDraft/);
    assert.match(TROOP_WORKER_SYSTEM_PROMPT, /ownedPaths/);
    assert.match(TROOP_WORKER_SYSTEM_PROMPT, /contract_blocker/);
    assert.match(TROOP_WORKER_SYSTEM_PROMPT, /exported symbol name, signature, parameter order, return shape, and error type/i);
    assert.match(TROOP_WORKER_SYSTEM_PROMPT, /1-line interface_note/i);
    assert.match(TROOP_VERIFIER_SYSTEM_PROMPT, /escalation/);
    assert.match(TROOP_VERIFIER_SYSTEM_PROMPT, /nonBlockingNotes/);
    assert.match(TROOP_VERIFIER_SYSTEM_PROMPT, /Deterministic Verification Already Passed/);
    assert.match(TROOP_VERIFIER_SYSTEM_PROMPT, /concrete, realistic, reproducible defects/i);
    assert.match(TROOP_VERIFIER_SYSTEM_PROMPT, /speculative, adversarial-caller hypotheticals/i);
    assert.match(TROOP_ADVISOR_SYSTEM_PROMPT, /read-only stronger-model/i);
    assert.match(TROOP_ADVISOR_SYSTEM_PROMPT, /read, grep, find, and ls/i);
    assert.match(TROOP_ADVISOR_SYSTEM_PROMPT, /plan_critique/);
    assert.match(TROOP_ADVISOR_SYSTEM_PROMPT, /stuck_diagnosis/);
    assert.match(TROOP_ADVISOR_SYSTEM_PROMPT, /triage_counsel/);
    assert.match(TROOP_ADVISOR_SYSTEM_PROMPT, /AdvisorAdvice/);
  });
});

describe("validateVerifierVerdict", () => {
  const owned = ["src/auth/**", "test/auth/*.test.ts"];

  it("accepts pass: true with empty blockers and no escalation", () => {
    const res = validateVerifierVerdict(
      {
        pass: true,
        blockers: [],
        nonBlockingNotes: ["Consider extracting helper"],
      },
      owned,
    );
    assert.equal(res.ok, true);
  });

  it("rejects pass: true with blockers or escalation", () => {
    const withBlocker = validateVerifierVerdict(
      {
        pass: true,
        blockers: [
          {
            category: "correctness_bug",
            path: "src/auth/login.ts",
            description: "Bug",
            requiredFix: "Fix it",
          },
        ],
        nonBlockingNotes: [],
      },
      owned,
    );
    assert.equal(withBlocker.ok, false);
    if (!withBlocker.ok) {
      assert.ok(withBlocker.errors.some((e) => e.includes("blockers must be empty")));
    }

    const withEscalation = validateVerifierVerdict(
      {
        pass: true,
        blockers: [],
        escalation: {
          kind: "contract_gap",
          summary: "Ambiguous error code",
        },
        nonBlockingNotes: [],
      },
      owned,
    );
    assert.equal(withEscalation.ok, false);
    if (!withEscalation.ok) {
      assert.ok(
        withEscalation.errors.some((e) => e.includes("escalation must be absent")),
      );
    }
  });

  it("rejects pass: false when both blockers are empty and escalation is absent", () => {
    const res = validateVerifierVerdict(
      {
        pass: false,
        blockers: [],
        nonBlockingNotes: ["Looks sketchy"],
      },
      owned,
    );
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.ok(
        res.errors.some((e) =>
          e.includes("either escalation must be set or blockers must be non-empty"),
        ),
      );
    }
  });

  it("accepts pass: false with in-scope blockers (including caseInsensitive option)", () => {
    const res = validateVerifierVerdict(
      {
        pass: false,
        blockers: [
          {
            category: "contract_violation",
            path: "src/auth/login.ts",
            line: 42,
            description: "Returns null instead of throwing AuthError",
            requiredFix: "Throw AuthError per contracts.md section 3",
          },
        ],
        nonBlockingNotes: [],
      },
      owned,
    );
    assert.equal(res.ok, true);

    const apfs = validateVerifierVerdict(
      {
        pass: false,
        blockers: [
          {
            category: "correctness_bug",
            path: "SRC/AUTH/Login.ts",
            description: "Case mismatch",
            requiredFix: "Fix",
          },
        ],
        nonBlockingNotes: [],
      },
      owned,
      { caseInsensitive: true },
    );
    assert.equal(apfs.ok, true);
  });

  it("rejects pass: false with out-of-scope blocker path", () => {
    const res = validateVerifierVerdict(
      {
        pass: false,
        blockers: [
          {
            category: "correctness_bug",
            path: "src/billing/invoice.ts",
            description: "Broken caller",
            requiredFix: "Update billing",
          },
        ],
        nonBlockingNotes: [],
      },
      owned,
    );
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.ok(res.errors.some((e) => e.includes("outside task.ownedPaths")));
    }
  });

  it("accepts pass: false with escalation and empty blockers", () => {
    const contractGap = validateVerifierVerdict(
      {
        pass: false,
        blockers: [],
        escalation: {
          kind: "contract_gap",
          summary: "contracts.md omits timeout unit",
          affectedPaths: ["src/auth/login.ts"],
        },
        nonBlockingNotes: [],
      },
      owned,
    );
    assert.equal(contractGap.ok, true);

    const upstreamBug = validateVerifierVerdict(
      {
        pass: false,
        blockers: [],
        escalation: {
          kind: "upstream_bug",
          summary: "t0 exported wrong Token shape",
          upstreamTaskId: "t0",
        },
        nonBlockingNotes: [],
      },
      owned,
    );
    assert.equal(upstreamBug.ok, true);
  });
});

describe("validateFinalVerifierVerdict", () => {
  it("accepts pass: true and cross-module blockers on canonical repo-relative POSIX paths", () => {
    const passRes = validateFinalVerifierVerdict({
      pass: true,
      blockers: [],
      nonBlockingNotes: ["Clean integration"],
    });
    assert.equal(passRes.ok, true);

    const failRes = validateFinalVerifierVerdict({
      pass: false,
      blockers: [
        {
          category: "contract_violation",
          path: "src/api/handler.ts",
          line: 27,
          description: "Caller passes raw string instead of Token object",
          requiredFix: "Pass parsed Token returned by parseJwtHeader",
        },
        {
          category: "security_or_regression",
          path: "app/users/[id]/route.ts",
          description: "Missing auth guard on dynamic route",
          requiredFix: "Invoke verifySession before returning user record",
        },
      ],
      nonBlockingNotes: [],
    });
    assert.equal(failRes.ok, true);
    if (failRes.ok) {
      assert.equal(failRes.value.blockers.length, 2);
      assert.equal(failRes.value.blockers[0].path, "src/api/handler.ts");
    }
  });

  it("rejects non-canonical, absolute, traversal, backslash, and drive-prefixed blocker paths", () => {
    const badPaths = [
      "/etc/passwd",
      "../outside.ts",
      "src/../secret.ts",
      "./src/a.ts",
      "src\\a.ts",
      "C:src/a.ts",
      "src/dir/",
      "~/secret.ts",
    ];
    for (const badPath of badPaths) {
      const res = validateFinalVerifierVerdict({
        pass: false,
        blockers: [
          {
            category: "correctness_bug",
            path: badPath,
            description: "Bad path",
            requiredFix: "Fix",
          },
        ],
        nonBlockingNotes: [],
      });
      assert.equal(res.ok, false, `Expected "${badPath}" to be rejected`);
      if (!res.ok) {
        assert.ok(
          res.errors.some((e) => e.includes("canonical repo-relative POSIX path")),
          `Unexpected errors for "${badPath}": ${res.errors.join("; ")}`,
        );
      }
    }
  });
});

describe("Prompt builders & retry packet preservation", () => {
  it("builds initial worker prompt with frozen contract, siblings, local verify commands, and committed-only blackboard", () => {
    const run = makeSampleRun();
    const t0 = makeSampleTask({
      id: "t0",
      title: "Types",
      status: "integrated",
      dependsOn: [],
      ownedPaths: ["src/auth/types.ts"],
    });
    const t1 = makeSampleTask({
      verifyCommands: ["node --test test/auth/parser.test.ts"],
    });
    const blackboard: BlackboardEntry[] = [
      {
        id: "bb-1",
        taskId: "t0",
        status: "committed",
        kind: "interface_note",
        summary: "Token.exp is epoch seconds",
        createdAt: "2026-12-10T12:01:00Z",
      },
      {
        id: "bb-2",
        taskId: "t2",
        attempt: 1,
        status: "provisional",
        kind: "discovery",
        summary: "SHOULD NOT APPEAR IN INITIAL PROMPT",
        createdAt: "2026-12-10T12:02:00Z",
      },
      {
        id: "bb-3",
        taskId: "t1",
        attempt: 1,
        status: "discarded",
        kind: "warning",
        summary: "DISCARDED NOTE",
        createdAt: "2026-12-10T12:03:00Z",
      },
    ];

    const prompt = buildWorkerPrompt({
      run,
      task: t1,
      contractsMarkdown: "# Contract v1\nUse strict types.",
      allTasks: [t0, t1],
      blackboardEntries: blackboard,
      subdirPrefix: "packages/auth/",
    });

    assert.match(prompt, /Frozen Contract \(v1\)/);
    assert.match(prompt, /packages\/auth\//);
    assert.match(prompt, /Sibling Task Ownership Map/);
    assert.match(prompt, /t0 \[integrated\]/);
    assert.match(prompt, /node --test test\/auth\/parser\.test\.ts/);
    assert.match(prompt, /npm test/);
    assert.match(prompt, /Token\.exp is epoch seconds/);
    assert.doesNotMatch(prompt, /SHOULD NOT APPEAR/);
    assert.doesNotMatch(prompt, /DISCARDED NOTE/);
  });

  it("preserves underlying retry failure packet across intervening interrupted attempts", () => {
    const run = makeSampleRun();
    const scopeFail: TaskAttempt = {
      attempt: 1,
      contractVersion: 1,
      baseIntegrationSha: run.baseCommit,
      attemptBaseSha: run.baseCommit,
      outcome: "scope_violation",
      summary: "Modified unowned file src/index.ts",
      startedAt: "2026-12-10T12:00:00Z",
      endedAt: "2026-12-10T12:01:00Z",
    };
    const interrupted1: TaskAttempt = {
      attempt: 2,
      contractVersion: 1,
      baseIntegrationSha: run.baseCommit,
      attemptBaseSha: run.baseCommit,
      outcome: "interrupted",
      summary: "Parent reloaded",
      startedAt: "2026-12-10T12:02:00Z",
      endedAt: "2026-12-10T12:02:30Z",
    };
    const interrupted2: TaskAttempt = {
      attempt: 3,
      contractVersion: 1,
      baseIntegrationSha: run.baseCommit,
      attemptBaseSha: run.baseCommit,
      outcome: "interrupted",
      summary: "Crash recovery",
      startedAt: "2026-12-10T12:03:00Z",
      endedAt: "2026-12-10T12:03:10Z",
    };

    const task = makeSampleTask({
      attempts: [scopeFail, interrupted1, interrupted2],
    });

    const resolved = selectRetryFailureContext(task, run.contractVersion);
    assert.equal(resolved.kind, "failed_attempt");
    if (resolved.kind === "failed_attempt") {
      assert.equal(resolved.attempt.attempt, 1);
      assert.equal(resolved.attempt.outcome, "scope_violation");
      assert.equal(resolved.interruptedCount, 2);
    }

    const prompt = buildWorkerPrompt({
      run,
      task,
      contractsMarkdown: "# Contract",
      allTasks: [task],
      blackboardEntries: [],
      retryContext: {
        inScopeRestored: true,
        violatingPaths: ["src/index.ts"],
      },
    });
    assert.match(prompt, /Prior Attempt #1: scope_violation/);
    assert.match(prompt, /2 intervening attempt\(s\) were interrupted/);
    assert.match(prompt, /pre-restored into this worktree/);
    assert.match(prompt, /refs\/troop\/20261210-120000-abc123\/attempts\/t1\/1/);
    assert.match(prompt, /src\/index\.ts/);
  });

  it("clears stale failure packets after contract_blocked or bumped contractVersion", () => {
    const run = makeSampleRun({ contractVersion: 2 });
    const oldFail: TaskAttempt = {
      attempt: 1,
      contractVersion: 1,
      baseIntegrationSha: run.baseCommit,
      attemptBaseSha: run.baseCommit,
      outcome: "verify_cmd_failed",
      summary: "Old v1 compile failure",
      startedAt: "2026-12-10T12:00:00Z",
      endedAt: "2026-12-10T12:01:00Z",
    };
    const task = makeSampleTask({ attempts: [oldFail] });

    const resolved = selectRetryFailureContext(task, 2);
    assert.equal(resolved.kind, "contract_amended");

    const prompt = buildWorkerPrompt({
      run,
      task,
      contractsMarkdown: "# Contract v2",
      allTasks: [task],
      blackboardEntries: [],
    });
    assert.match(prompt, /Contract Amendment Update \(v1 -> v2\)/);
    assert.doesNotMatch(prompt, /Old v1 compile failure/);
  });

  it("renders outcome-specific retry packets for rebase_conflict, verify_cmd_failed, verifier_rejected, and worker_error", () => {
    const run = makeSampleRun();
    const verdict: VerifierVerdict = {
      pass: false,
      blockers: [
        {
          category: "acceptance_criteria_unmet",
          path: "src/auth/parser.ts",
          line: 19,
          description: "Does not reject empty signature",
          requiredFix: "Throw when signature part is empty",
        },
      ],
      nonBlockingNotes: ["Rename variable x"],
    };

    const cases: Array<{
      attempt: TaskAttempt;
      retryContext?: Parameters<typeof buildWorkerPrompt>[0]["retryContext"];
      expected: RegExp[];
    }> = [
      {
        attempt: {
          attempt: 1,
          contractVersion: 1,
          baseIntegrationSha: run.baseCommit,
          attemptBaseSha: run.baseCommit,
          outcome: "rebase_conflict",
          summary: "<<<<<<< HEAD\nfoo\n=======\nbar\n>>>>>>>",
          startedAt: "2026-12-10T12:00:00Z",
          endedAt: "2026-12-10T12:01:00Z",
        },
        retryContext: { conflictingPaths: ["src/auth/parser.ts"] },
        expected: [/rebase_conflict/, /<<<<<<< HEAD/, /attempts\/t1\/1/],
      },
      {
        attempt: {
          attempt: 1,
          contractVersion: 1,
          baseIntegrationSha: run.baseCommit,
          attemptBaseSha: run.baseCommit,
          outcome: "verify_cmd_failed",
          summary: "TypeError: boom",
          startedAt: "2026-12-10T12:00:00Z",
          endedAt: "2026-12-10T12:01:00Z",
        },
        retryContext: {
          failedCommand: "npm test",
          exitCode: 1,
          dirtyPaths: ["coverage/out.json"],
        },
        expected: [/verify_cmd_failed/, /npm test/, /exit code 1/, /coverage\/out\.json/],
      },
      {
        attempt: {
          attempt: 1,
          contractVersion: 1,
          baseIntegrationSha: run.baseCommit,
          attemptBaseSha: run.baseCommit,
          outcome: "verifier_rejected",
          summary: "Rejected by verifier",
          verdict,
          startedAt: "2026-12-10T12:00:00Z",
          endedAt: "2026-12-10T12:01:00Z",
        },
        expected: [
          /verifier_rejected/,
          /src\/auth\/parser\.ts:19/,
          /Throw when signature part is empty/,
          /Rename variable x/,
        ],
      },
      {
        attempt: {
          attempt: 1,
          contractVersion: 1,
          baseIntegrationSha: run.baseCommit,
          attemptBaseSha: run.baseCommit,
          outcome: "worker_error",
          summary: "HEAD is detached; expected refs/heads/troop/.../tasks/t1",
          startedAt: "2026-12-10T12:00:00Z",
          endedAt: "2026-12-10T12:01:00Z",
        },
        expected: [/worker_error/, /HEAD is detached/],
      },
    ];

    for (const c of cases) {
      const prompt = buildWorkerPrompt({
        run,
        task: makeSampleTask({ attempts: [c.attempt] }),
        contractsMarkdown: "# Contract",
        allTasks: [makeSampleTask()],
        blackboardEntries: [],
        retryContext: c.retryContext,
      });
      for (const re of c.expected) {
        assert.match(prompt, re);
      }
    }
  });

  it("builds verifier prompt with priorVerdict, schemaFeedback, diff, and non-discarded blackboard", () => {
    const run = makeSampleRun();
    const task = makeSampleTask({ skipPerMergeVerify: true });
    const prompt = buildVerifierPrompt({
      run,
      task,
      contractsMarkdown: "# Contract v1",
      allTasks: [task],
      blackboardEntries: [
        {
          id: "bb-1",
          taskId: "t1",
          attempt: 1,
          status: "provisional",
          kind: "decision",
          summary: "Used URL-safe base64 decoder",
          createdAt: "2026-12-10T12:01:00Z",
        },
        {
          id: "bb-2",
          taskId: "t1",
          attempt: 1,
          status: "discarded",
          kind: "warning",
          summary: "HIDDEN DISCARDED",
          createdAt: "2026-12-10T12:02:00Z",
        },
      ],
      diffText: "diff --git a/src/auth/parser.ts b/src/auth/parser.ts\n+export const x = 1;",
      priorVerdict: {
        pass: false,
        blockers: [
          {
            category: "correctness_bug",
            path: "src/auth/parser.ts",
            description: "Old blocker",
            requiredFix: "Fix old blocker",
          },
        ],
        nonBlockingNotes: [],
      },
      schemaFeedback: "blockers[0].path was outside task.ownedPaths",
    });

    assert.match(prompt, /Schema \/ Scope Validation Retry/);
    assert.match(prompt, /blockers\[0\]\.path was outside task\.ownedPaths/);
    assert.match(prompt, /skipPerMergeVerify: true/);
    assert.match(prompt, /Used URL-safe base64 decoder/);
    assert.doesNotMatch(prompt, /HIDDEN DISCARDED/);
    assert.match(prompt, /Prior VerifierVerdict/);
    assert.match(prompt, /\+export const x = 1;/);
  });

  it("injects reviewLenses into buildVerifierPrompt and builds holistic buildFinalVerifierPrompt", () => {
    const run = makeSampleRun();
    const task = makeSampleTask({ id: "auth" });
    const perTaskPrompt = buildVerifierPrompt({
      run,
      task,
      contractsMarkdown: "# Contract v1",
      allTasks: [task],
      blackboardEntries: [],
      diffText: "diff --git a/src/auth/parser.ts b/src/auth/parser.ts\n+export const x = 1;",
      reviewLenses: ["security", "contracts"],
    });
    assert.match(perTaskPrompt, /## Adversarial Review Lenses/);
    assert.match(perTaskPrompt, /\*\*Security \(`security`\)\*\*/);
    assert.match(perTaskPrompt, /\*\*Contracts \(`contracts`\)\*\*/);

    const finalPrompt = buildFinalVerifierPrompt({
      run,
      tasks: [task],
      contractsMarkdown: "# Contract v1",
      blackboardEntries: [
        {
          id: "bb-1",
          taskId: "auth",
          status: "committed",
          kind: "decision",
          summary: "Normalized bearer prefix",
          createdAt: "2026-12-10T12:01:00Z",
        },
        {
          id: "bb-2",
          taskId: "auth",
          status: "discarded",
          kind: "warning",
          summary: "DISCARDED_FINAL_NOTE",
          createdAt: "2026-12-10T12:02:00Z",
        },
      ],
      diffText: "diff --git a/src/auth/parser.ts b/src/auth/parser.ts\n+export const ok = true;",
      subdirPrefix: "packages/core/",
      reviewLenses: ["contracts", "correctness"],
      schemaFeedback: "blockers[0].path must be canonical",
    });
    assert.match(finalPrompt, /# Schema Validation Retry/);
    assert.match(finalPrompt, /blockers\[0\]\.path must be canonical/);
    assert.match(finalPrompt, /# Final Holistic Adversarial Review/);
    assert.match(finalPrompt, /Integrated Task DAG & Acceptance Criteria/);
    assert.match(finalPrompt, /Exports parseJwtHeader/);
    assert.match(finalPrompt, /Normalized bearer prefix/);
    assert.doesNotMatch(finalPrompt, /DISCARDED_FINAL_NOTE/);
    assert.match(finalPrompt, /## Adversarial Review Lenses/);
    assert.match(finalPrompt, /## Complete Integrated Diff/);
    assert.match(finalPrompt, /packages\/core\//);
  });

  it("documents troop_propose_task constraints in worker system prompt and buildWorkerPrompt", () => {
    assert.match(TROOP_WORKER_SYSTEM_PROMPT, /troop_propose_task/);
    assert.match(TROOP_WORKER_SYSTEM_PROMPT, /4 proposals per attempt/);
    assert.match(TROOP_WORKER_SYSTEM_PROMPT, /verifyCommands/);
    assert.match(TROOP_WORKER_SYSTEM_PROMPT, /skipPerMergeVerify/);
    assert.match(TROOP_WORKER_SYSTEM_PROMPT, /skipVerifier/);
    assert.match(TROOP_WORKER_SYSTEM_PROMPT, /blocks/);

    const run = makeSampleRun({
      config: resolveRunConfig({
        perMergeVerifyCommands: ["npm test"],
        finalVerifyCommands: ["npm run typecheck", "npm test"],
        proposalPolicy: "human_gate",
        maxProposedTasksPerRun: 8,
        maxProposalDepth: 2,
      }),
    });
    const task = makeSampleTask({ activeContractVersion: 1 });
    const prompt = buildWorkerPrompt({
      run,
      task,
      contractsMarkdown: "# Contracts v1",
      allTasks: [task],
      blackboardEntries: [],
    });

    assert.match(prompt, /## Task Proposals \(`troop_propose_task`\)/);
    assert.match(prompt, /<= 4 proposals per attempt/);
    assert.match(prompt, /run cap: 8/);
    assert.match(prompt, /max depth: 2/);
    assert.match(prompt, /policy: `human_gate`/);
    assert.match(prompt, /`verifyCommands`/);
    assert.match(prompt, /`skipPerMergeVerify`/);
    assert.match(prompt, /`skipVerifier`/);
    assert.match(prompt, /`blocks` semantics/);
    assert.match(prompt, /pending.*unleased-`ready`/i);
  });

  it("renders top-level contractAmendedNote and strips stale pre-amendment failure packets", () => {
    const run = makeSampleRun({ contractVersion: 2 });
    const oldFailedAttempt: TaskAttempt = {
      attempt: 1,
      contractVersion: 1,
      baseIntegrationSha: run.baseCommit,
      attemptBaseSha: run.baseCommit,
      outcome: "verify_cmd_failed",
      summary: "STALE_V1_TYPE_ERROR: Token.leeway missing",
      startedAt: "2026-12-11T14:01:00Z",
      endedAt: "2026-12-11T14:02:00Z",
    };
    const contractBlockedAttempt: TaskAttempt = {
      attempt: 2,
      contractVersion: 1,
      baseIntegrationSha: run.baseCommit,
      attemptBaseSha: run.baseCommit,
      outcome: "contract_blocked",
      summary: "Reset by contract amendment to v2",
      startedAt: "2026-12-11T14:03:00Z",
      endedAt: "2026-12-11T14:03:05Z",
    };
    const interruptedAttempt: TaskAttempt = {
      attempt: 3,
      contractVersion: 2,
      baseIntegrationSha: run.expectedIntegrationSha,
      attemptBaseSha: run.expectedIntegrationSha,
      outcome: "interrupted",
      summary: "Parent reload",
      startedAt: "2026-12-11T14:04:00Z",
      endedAt: "2026-12-11T14:04:10Z",
    };

    const task = makeSampleTask({
      attempts: [oldFailedAttempt, contractBlockedAttempt, interruptedAttempt],
    });

    const prompt = buildWorkerPrompt({
      run,
      task,
      contractsMarkdown: "# Contracts v2\nAdded optional clockSkewSec.",
      allTasks: [task],
      blackboardEntries: [],
      contractAmendedNote:
        "Contract v2 adds TokenOptions.clockSkewSec (default 30s). Re-implement cleanly from integration tip.",
    });

    assert.match(prompt, /Contract Amendment Update \(v1 -> v2\)/);
    assert.match(prompt, /TokenOptions\.clockSkewSec \(default 30s\)/);
    assert.match(prompt, /1 intervening attempt\(s\) were interrupted/);
    assert.doesNotMatch(prompt, /STALE_V1_TYPE_ERROR/);
  });

  it("clears stale pre-amendment retryContext.lastFailedAttempt when contractVersion bumped", () => {
    const run = makeSampleRun({ contractVersion: 2 });
    const oldFailedAttempt: TaskAttempt = {
      attempt: 1,
      contractVersion: 1,
      baseIntegrationSha: run.baseCommit,
      attemptBaseSha: run.baseCommit,
      outcome: "verifier_rejected",
      summary: "STALE_V1_VERIFIER_BLOCKER",
      startedAt: "2026-12-11T14:01:00Z",
      endedAt: "2026-12-11T14:02:00Z",
    };
    const task = makeSampleTask({ attempts: [oldFailedAttempt] });

    const prompt = buildWorkerPrompt({
      run,
      task,
      contractsMarkdown: "# Contracts v2",
      allTasks: [task],
      blackboardEntries: [],
      contractAmendedNote: "Contract v2 changed AuthError code format.",
      retryContext: {
        lastFailedAttempt: oldFailedAttempt,
      },
    });

    assert.match(prompt, /Contract Amendment Update \(v1 -> v2\)/);
    assert.match(prompt, /Contract v2 changed AuthError code format\./);
    assert.doesNotMatch(prompt, /STALE_V1_VERIFIER_BLOCKER/);
  });

  it("renders top-level contractAmendedNote on initial attempts with no prior attempts", () => {
    const run = makeSampleRun({ contractVersion: 2 });
    const task = makeSampleTask({ attempts: [] });

    const prompt = buildWorkerPrompt({
      run,
      task,
      contractsMarkdown: "# Contracts v2",
      allTasks: [task],
      blackboardEntries: [],
      contractAmendedNote: "Contracts amended before first dispatch.",
    });

    assert.match(prompt, /Contract Amendment Update \(v2\)/);
    assert.match(prompt, /Contracts amended before first dispatch\./);
  });

  it("mentions pending proposals in TROOP_VERIFIER_SYSTEM_PROMPT and renders pendingProposals in buildVerifierPrompt", () => {
    assert.match(TROOP_VERIFIER_SYSTEM_PROMPT, /pending task proposals/i);

    const run = makeSampleRun();
    const task = makeSampleTask();
    const pending = makeSampleProposal();
    const discarded = makeSampleProposal({
      id: "prop-old",
      title: "DISCARDED_PROPOSAL_SHOULD_NOT_APPEAR",
      status: "discarded",
    });

    const prompt = buildVerifierPrompt({
      run,
      task,
      contractsMarkdown: "# Contracts v1",
      allTasks: [task],
      blackboardEntries: [],
      diffText: "diff --git a/src/auth/parser.ts b/src/auth/parser.ts\n+export const ok = true;\n",
      pendingProposals: [pending, discarded],
    });

    assert.match(
      prompt,
      /## Pending Task Proposals \(Submitted by This Attempt\)/,
    );
    assert.match(prompt, /\*\*prop-1\*\*: "Update billing caller to pass token leeway"/);
    assert.match(prompt, /ownedPaths: src\/billing\/auth-adapter\.ts/);
    assert.match(prompt, /dependsOn: t1/);
    assert.match(prompt, /blocks: t3/);
    assert.match(prompt, /Discovered hidden call site outside t1 ownedPaths\./);
    assert.match(prompt, /Billing adapter passes clockSkewSec/);
    assert.doesNotMatch(prompt, /DISCARDED_PROPOSAL_SHOULD_NOT_APPEAR/);
  });

  it("omits pending proposals section when none are pending or omitted", () => {
    const run = makeSampleRun();
    const task = makeSampleTask();
    const prompt = buildVerifierPrompt({
      run,
      task,
      contractsMarkdown: "# Contracts v1",
      allTasks: [task],
      blackboardEntries: [],
      diffText: "+ok\n",
      pendingProposals: [],
    });

    assert.doesNotMatch(prompt, /Pending Task Proposals/);
  });

  it("renders Deterministic Verification Already Passed in buildVerifierPrompt and buildFinalVerifierPrompt when passedVerifyCommands is non-empty", () => {
    const run = makeSampleRun();
    const task = makeSampleTask();
    const passed = [
      { command: "npm run typecheck", durationMs: 420, summary: "0 errors" },
      { command: "npm test", durationMs: 1280, summary: "tests 18, pass 18, fail 0" },
    ];

    const perTask = buildVerifierPrompt({
      run,
      task,
      contractsMarkdown: "# Contract v1",
      allTasks: [task],
      blackboardEntries: [],
      diffText: "diff --git a/src/auth/parser.ts b/src/auth/parser.ts\n+export const ok = true;\n",
      passedVerifyCommands: passed,
    });
    assert.match(
      perTask,
      /## Deterministic Verification Already Passed \(Controller-Executed\)/,
    );
    assert.match(perTask, /`npm run typecheck` — exit 0 \(420ms\) — 0 errors/);
    assert.match(
      perTask,
      /`npm test` — exit 0 \(1280ms\) — tests 18, pass 18, fail 0/,
    );

    const perTaskWithout = buildVerifierPrompt({
      run,
      task,
      contractsMarkdown: "# Contract v1",
      allTasks: [task],
      blackboardEntries: [],
      diffText: "+ok\n",
      passedVerifyCommands: [],
    });
    assert.doesNotMatch(
      perTaskWithout,
      /Deterministic Verification Already Passed/,
    );

    const finalPrompt = buildFinalVerifierPrompt({
      run,
      tasks: [task],
      contractsMarkdown: "# Contract v1",
      blackboardEntries: [],
      diffText: "diff --git a/src/auth/parser.ts b/src/auth/parser.ts\n+export const ok = true;\n",
      passedVerifyCommands: passed,
    });
    assert.match(
      finalPrompt,
      /## Deterministic Verification Already Passed \(Controller-Executed\)/,
    );
    assert.match(finalPrompt, /`npm test` — exit 0 \(1280ms\) — tests 18, pass 18, fail 0/);
    assert.match(finalPrompt, /Do NOT block on speculative out-of-contract edge cases/i);
    assert.match(finalPrompt, /nonBlockingNotes/);
  });

  it("keeps schemaFeedback AFTER # Frozen Contract and diff for KV prompt-cache prefix stability", () => {
    const run = makeSampleRun();
    const task = makeSampleTask();
    const baseInput = {
      run,
      task,
      contractsMarkdown: "# Contract v1\nStrict contract text.",
      allTasks: [task],
      blackboardEntries: [],
      diffText: "diff --git a/src/auth/parser.ts b/src/auth/parser.ts\n+export const ok = true;\n",
      passedVerifyCommands: [
        { command: "npm test", durationMs: 250, summary: "pass 5" },
      ],
    };

    const initialPerTask = buildVerifierPrompt(baseInput);
    const retryPerTask = buildVerifierPrompt({
      ...baseInput,
      schemaFeedback: "blockers[0].path was outside task.ownedPaths",
    });

    const contractIdx = retryPerTask.indexOf("# Frozen Contract (v1)");
    const diffIdx = retryPerTask.indexOf("## Candidate Diff");
    const feedbackIdx = retryPerTask.indexOf("Schema / Scope Validation Retry");
    const verdictIdx = retryPerTask.indexOf("## Verdict Requirements");

    assert.equal(contractIdx, 0);
    assert.ok(contractIdx < diffIdx);
    assert.ok(diffIdx < feedbackIdx);
    assert.ok(feedbackIdx < verdictIdx);
    // Everything up to "## Verdict Requirements" in initial prompt must be an exact prefix of retry prompt
    const stablePrefix = initialPerTask.slice(
      0,
      initialPerTask.indexOf("## Verdict Requirements"),
    );
    assert.equal(retryPerTask.startsWith(stablePrefix), true);

    const baseFinalInput = {
      run,
      tasks: [task],
      contractsMarkdown: "# Contract v1\nStrict contract text.",
      blackboardEntries: [],
      diffText: "diff --git a/src/auth/parser.ts b/src/auth/parser.ts\n+export const ok = true;\n",
      passedVerifyCommands: [
        { command: "npm test", durationMs: 250, summary: "pass 5" },
      ],
    };
    const initialFinal = buildFinalVerifierPrompt(baseFinalInput);
    const retryFinal = buildFinalVerifierPrompt({
      ...baseFinalInput,
      schemaFeedback: "blockers[0].path must be canonical",
    });

    const finalContractIdx = retryFinal.indexOf("# Frozen Contract (v1)");
    const finalDiffIdx = retryFinal.indexOf("## Complete Integrated Diff");
    const finalFeedbackIdx = retryFinal.indexOf("Schema Validation Retry");
    const finalVerdictIdx = retryFinal.indexOf("## Verdict Requirements");

    assert.ok(finalContractIdx > 0);
    assert.ok(finalContractIdx < finalDiffIdx);
    assert.ok(finalDiffIdx < finalFeedbackIdx);
    assert.ok(finalFeedbackIdx < finalVerdictIdx);
    const stableFinalPrefix = initialFinal.slice(
      0,
      initialFinal.indexOf("## Verdict Requirements"),
    );
    assert.equal(retryFinal.startsWith(stableFinalPrefix), true);
  });

  it("includes full diffStat, truncation warning with read/grep guidance, and omitted files in buildFinalVerifierPrompt", () => {
    const run = makeSampleRun();
    const task = makeSampleTask({ id: "t1" });
    const diffStat = [
      " docs/aaa-guide.md   | 1200 ++++++++++++++++++++++++++++++++++++++++++++",
      " src/auth/session.ts |   45 ++",
      " 2 files changed, 1245 insertions(+)",
    ].join("\n");

    const prompt = buildFinalVerifierPrompt({
      run,
      tasks: [task],
      contractsMarkdown: "# Contract v1",
      blackboardEntries: [],
      diffText: "diff --git a/docs/aaa-guide.md b/docs/aaa-guide.md\n+# Guide\n",
      diffStat,
      changedFiles: ["docs/aaa-guide.md", "src/auth/session.ts"],
      diffTruncated: true,
    });

    assert.match(prompt, /## Complete Integrated Diff Stat/);
    assert.ok(prompt.includes("src/auth/session.ts |   45 ++"));
    assert.match(prompt, /INLINE DIFF TRUNCATED/);
    assert.match(prompt, /`read`.*`grep`/);
    assert.match(prompt, /Omitted files not shown in the inline patch/);
    assert.ok(prompt.includes("- `src/auth/session.ts`"));
    assert.equal(prompt.includes("- `docs/aaa-guide.md`"), false);

    // Also triggers truncation warning automatically if diffText exceeds 64,000 chars even when diffTruncated is omitted
    const hugePrompt = buildFinalVerifierPrompt({
      run,
      tasks: [task],
      contractsMarkdown: "# Contract v1",
      blackboardEntries: [],
      diffText: `diff --git a/docs/a.md b/docs/a.md\n+${"x".repeat(65_000)}\n`,
      changedFiles: ["docs/a.md", "src/late.ts"],
    });
    assert.match(hugePrompt, /INLINE DIFF TRUNCATED/);
    assert.ok(hugePrompt.includes("- `src/late.ts`"));

    // KV cache prefix stability still holds with diffStat + diffTruncated when schemaFeedback is appended
    const retryPrompt = buildFinalVerifierPrompt({
      run,
      tasks: [task],
      contractsMarkdown: "# Contract v1",
      blackboardEntries: [],
      diffText: "diff --git a/docs/aaa-guide.md b/docs/aaa-guide.md\n+# Guide\n",
      diffStat,
      changedFiles: ["docs/aaa-guide.md", "src/auth/session.ts"],
      diffTruncated: true,
      schemaFeedback: "Fix blocker path",
    });
    const stablePrefix = prompt.slice(
      0,
      prompt.indexOf("## Verdict Requirements"),
    );
    assert.equal(retryPrompt.startsWith(stablePrefix), true);
  });

  it("renders Upstream Dependency Handoffs right after Assigned Task for integrated deps with committed notes", () => {
    const run = makeSampleRun();
    const depIntegrated = makeSampleTask({
      id: "t0",
      title: "Shared types",
      status: "integrated",
      dependsOn: [],
      ownedPaths: ["src/auth/types.ts"],
    });
    const depPending = makeSampleTask({
      id: "t-pending",
      title: "Not integrated yet",
      status: "pending",
      dependsOn: [],
      ownedPaths: ["src/auth/pending.ts"],
    });
    const unrelatedIntegrated = makeSampleTask({
      id: "t-other",
      title: "Unrelated helper",
      status: "integrated",
      dependsOn: [],
      ownedPaths: ["src/other.ts"],
    });
    const downstream = makeSampleTask({
      id: "t1",
      title: "Implement auth parser",
      dependsOn: ["t0", "t-pending"],
    });

    const prompt = buildWorkerPrompt({
      run,
      task: downstream,
      contractsMarkdown: "# Contract v1",
      allTasks: [depIntegrated, depPending, unrelatedIntegrated, downstream],
      blackboardEntries: [
        {
          id: "bb-1",
          taskId: "t0",
          status: "committed",
          kind: "interface_note",
          summary: "AuthToken.exp is Unix seconds",
          paths: ["src/auth/types.ts"],
          createdAt: "2026-12-10T12:01:00Z",
        },
        {
          id: "bb-2",
          taskId: "t0",
          status: "committed",
          kind: "decision",
          summary: "Header alg defaults to HS256",
          createdAt: "2026-12-10T12:01:30Z",
        },
        {
          id: "bb-3",
          taskId: "t0",
          status: "provisional",
          kind: "discovery",
          summary: "PROVISIONAL_SHOULD_NOT_BE_IN_HANDOFF",
          createdAt: "2026-12-10T12:02:00Z",
        },
        {
          id: "bb-4",
          taskId: "t0",
          status: "committed",
          kind: "warning",
          summary: "WARNING_NOT_HANDOFF_KIND",
          createdAt: "2026-12-10T12:02:30Z",
        },
      ],
    });

    const assignedIdx = prompt.indexOf("## Assigned Task: t1");
    const handoffIdx = prompt.indexOf("## Upstream Dependency Handoffs");
    const siblingIdx = prompt.indexOf("## Sibling Task Ownership Map");

    assert.ok(assignedIdx > 0);
    assert.ok(handoffIdx > assignedIdx);
    assert.ok(siblingIdx > handoffIdx);

    const handoffSection = prompt.slice(handoffIdx, siblingIdx);
    assert.match(handoffSection, /\*\*t0\*\* — Shared types \| owned: `src\/auth\/types\.ts`/);
    assert.match(handoffSection, /\(interface_note\) AuthToken\.exp is Unix seconds \[src\/auth\/types\.ts\]/);
    assert.match(handoffSection, /\(decision\) Header alg defaults to HS256/);
    assert.doesNotMatch(handoffSection, /t-pending/);
    assert.doesNotMatch(handoffSection, /t-other/);
    assert.doesNotMatch(handoffSection, /PROVISIONAL_SHOULD_NOT_BE_IN_HANDOFF/);
    assert.doesNotMatch(handoffSection, /WARNING_NOT_HANDOFF_KIND/);

    // No integrated dependencies -> section omitted
    const noDepsPrompt = buildWorkerPrompt({
      run,
      task: makeSampleTask({ id: "root", dependsOn: [] }),
      contractsMarkdown: "# Contract v1",
      allTasks: [depIntegrated],
      blackboardEntries: [],
    });
    assert.doesNotMatch(noDepsPrompt, /## Upstream Dependency Handoffs/);
  });

  it("summarizePassedVerifyCommands extracts compact 1-line summaries and ignores failed runs", () => {
    assert.deepEqual(summarizePassedVerifyCommands(undefined), []);
    assert.deepEqual(
      summarizePassedVerifyCommands({
        ok: false,
        results: [
          {
            command: "npm test",
            exitCode: 1,
            durationMs: 100,
            stdout: "fail 1",
            stderr: "",
            truncated: false,
            aborted: false,
          },
        ],
        dirtyPaths: [],
      }),
      [],
    );

    const summaries = summarizePassedVerifyCommands({
      ok: true,
      dirtyPaths: [],
      results: [
        {
          command: "npm test",
          exitCode: 0,
          durationMs: 512,
          stdout: [
            "ok 1 - parses token",
            "# tests 18",
            "# suites 3",
            "# pass 18",
            "# fail 0",
            "# duration_ms 42.1",
          ].join("\n"),
          stderr: "",
          truncated: false,
          aborted: false,
        },
        {
          command: "npm run typecheck",
          exitCode: 0,
          durationMs: 310,
          stdout: "\x1b[32m0 errors\x1b[0m\n",
          stderr: "",
          truncated: false,
          aborted: false,
        },
        {
          command: "npm run lint",
          exitCode: 0,
          durationMs: 90,
          stdout: "x".repeat(200),
          stderr: "",
          truncated: false,
          aborted: false,
        },
      ],
    });

    assert.equal(summaries.length, 3);
    assert.deepEqual(summaries[0], {
      command: "npm test",
      durationMs: 512,
      summary: "tests 18, pass 18, fail 0",
    });
    assert.deepEqual(summaries[1], {
      command: "npm run typecheck",
      durationMs: 310,
      summary: "0 errors",
    });
    assert.equal(summaries[2]!.summary?.length, 140);
    assert.ok(summaries[2]!.summary?.endsWith("..."));
  });
});

describe("computeUnifiedDiff", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  function makeTempDir(): string {
    const dir = mkdtempSync(path.join(os.tmpdir(), "pi-troop-diff-test-"));
    tempDirs.push(dir);
    return dir;
  }

  it("returns empty string for identical texts (empty, single-line, multi-line, no trailing newline)", () => {
    assert.equal(computeUnifiedDiff("", ""), "");
    assert.equal(computeUnifiedDiff("hello", "hello"), "");
    assert.equal(computeUnifiedDiff("a\nb\nc\n", "a\nb\nc\n"), "");
    assert.equal(computeUnifiedDiff("a\nb\nc", "a\nb\nc"), "");
  });

  it("handles pure insertions from empty text (with and without trailing newline)", () => {
    const diffWithNl = computeUnifiedDiff("", "line 1\nline 2\n");
    assert.equal(
      diffWithNl,
      [
        "--- a/contracts.md",
        "+++ b/contracts.md",
        "@@ -0,0 +1,2 @@",
        "+line 1",
        "+line 2",
        "",
      ].join("\n"),
    );

    const diffNoNl = computeUnifiedDiff("", "only line");
    assert.equal(
      diffNoNl,
      [
        "--- a/contracts.md",
        "+++ b/contracts.md",
        "@@ -0,0 +1,1 @@",
        "+only line",
        "\\ No newline at end of file",
        "",
      ].join("\n"),
    );
  });

  it("handles pure deletions to empty text (with and without trailing newline)", () => {
    const diffWithNl = computeUnifiedDiff("alpha\nbeta\n", "");
    assert.equal(
      diffWithNl,
      [
        "--- a/contracts.md",
        "+++ b/contracts.md",
        "@@ -1,2 +0,0 @@",
        "-alpha",
        "-beta",
        "",
      ].join("\n"),
    );

    const diffNoNl = computeUnifiedDiff("alpha", "");
    assert.equal(
      diffNoNl,
      [
        "--- a/contracts.md",
        "+++ b/contracts.md",
        "@@ -1,1 +0,0 @@",
        "-alpha",
        "\\ No newline at end of file",
        "",
      ].join("\n"),
    );
  });

  it("supports custom labels and contextLines", () => {
    const oldText = "1\n2\n3\n4\n5\n";
    const newText = "1\n2\nTHREE\n4\n5\n";
    const diff = computeUnifiedDiff(oldText, newText, {
      oldLabel: "contracts.md (v1)",
      newLabel: "contracts.md (v2)",
      contextLines: 1,
    });
    assert.equal(
      diff,
      [
        "--- contracts.md (v1)",
        "+++ contracts.md (v2)",
        "@@ -2,3 +2,3 @@",
        " 2",
        "-3",
        "+THREE",
        " 4",
        "",
      ].join("\n"),
    );

    const zeroContext = computeUnifiedDiff(oldText, newText, {
      contextLines: 0,
    });
    assert.equal(
      zeroContext,
      [
        "--- a/contracts.md",
        "+++ b/contracts.md",
        "@@ -3,1 +3,1 @@",
        "-3",
        "+THREE",
        "",
      ].join("\n"),
    );
  });

  it("splits distant edits into multiple hunks and merges nearby edits", () => {
    const baseLines = Array.from({ length: 16 }, (_, i) => `line-${i + 1}`);
    const farLines = [...baseLines];
    farLines[1] = "line-2-edited";
    farLines[14] = "line-15-edited";

    const farDiff = computeUnifiedDiff(
      `${baseLines.join("\n")}\n`,
      `${farLines.join("\n")}\n`,
    );
    const farHunks = farDiff
      .split("\n")
      .filter((line) => line.startsWith("@@ "));
    assert.equal(farHunks.length, 2);
    assert.equal(farHunks[0], "@@ -1,5 +1,5 @@");
    assert.equal(farHunks[1], "@@ -12,5 +12,5 @@");

    // 6 equal lines between index 1 and index 8 => 6 <= 2 * 3 => merged into 1 hunk
    const nearLines = [...baseLines];
    nearLines[1] = "line-2-edited";
    nearLines[8] = "line-9-edited";
    const nearDiff = computeUnifiedDiff(
      `${baseLines.join("\n")}\n`,
      `${nearLines.join("\n")}\n`,
    );
    const nearHunks = nearDiff
      .split("\n")
      .filter((line) => line.startsWith("@@ "));
    assert.equal(nearHunks.length, 1);
    assert.equal(nearHunks[0], "@@ -1,12 +1,12 @@");
  });

  it("handles missing trailing newline additions, removals, and unchanged context", () => {
    const dropNl = computeUnifiedDiff("a\nb\n", "a\nb");
    assert.equal(
      dropNl,
      [
        "--- a/contracts.md",
        "+++ b/contracts.md",
        "@@ -1,2 +1,2 @@",
        " a",
        "-b",
        "+b",
        "\\ No newline at end of file",
        "",
      ].join("\n"),
    );

    const addNl = computeUnifiedDiff("a\nb", "a\nb\n");
    assert.equal(
      addNl,
      [
        "--- a/contracts.md",
        "+++ b/contracts.md",
        "@@ -1,2 +1,2 @@",
        " a",
        "-b",
        "\\ No newline at end of file",
        "+b",
        "",
      ].join("\n"),
    );

    const unchangedNoNl = computeUnifiedDiff("old\ntail", "new\ntail");
    assert.equal(
      unchangedNoNl,
      [
        "--- a/contracts.md",
        "+++ b/contracts.md",
        "@@ -1,2 +1,2 @@",
        "-old",
        "+new",
        " tail",
        "\\ No newline at end of file",
        "",
      ].join("\n"),
    );
  });

  it("produces git-apply-valid patches across diverse edge cases", () => {
    const cases: Array<{ name: string; oldText: string; newText: string }> = [
      {
        name: "pure insert into empty file",
        oldText: "",
        newText: "# Contract\n\nexport type ID = string;\n",
      },
      {
        name: "pure delete to empty file",
        oldText: "line A\nline B\n",
        newText: "",
      },
      {
        name: "multi-hunk contract amendment with insertions and deletions",
        oldText: [
          "# Contracts",
          "## Section 1",
          "alpha",
          "beta",
          "gamma",
          "delta",
          "epsilon",
          "zeta",
          "eta",
          "theta",
          "## Section 2",
          "oldType = number;",
          "keepMe = true;",
          "",
        ].join("\n"),
        newText: [
          "# Contracts (v2)",
          "## Section 1",
          "alpha",
          "beta-updated",
          "beta-extra",
          "delta",
          "epsilon",
          "zeta",
          "eta",
          "theta",
          "## Section 2",
          "newType = string;",
          "keepMe = true;",
          "addedFooter = 1;",
          "",
        ].join("\n"),
      },
      {
        name: "trailing newline removed",
        oldText: "first\nsecond\n",
        newText: "first\nsecond",
      },
      {
        name: "trailing newline added",
        oldText: "first\nsecond",
        newText: "first\nsecond\n",
      },
      {
        name: "no trailing newline on both with middle edit",
        oldText: "header\nold-body\nfooter-no-nl",
        newText: "header\nnew-body-1\nnew-body-2\nfooter-no-nl",
      },
      {
        name: "repeated lines reordering",
        oldText: "x\ny\nx\ny\nz\n",
        newText: "y\nx\nz\nx\n",
      },
    ];

    for (const tc of cases) {
      const dir = makeTempDir();
      const targetFile = path.join(dir, "contracts.md");
      const patchFile = path.join(dir, "amend.patch");
      writeFileSync(targetFile, tc.oldText, "utf8");

      const diff = computeUnifiedDiff(tc.oldText, tc.newText, {
        oldLabel: "a/contracts.md",
        newLabel: "b/contracts.md",
      });
      writeFileSync(patchFile, diff, "utf8");

      execFileSync("git", ["apply", "--unidiff-zero", patchFile], {
        cwd: dir,
        stdio: "pipe",
      });

      const applied = readFileSync(targetFile, "utf8");
      assert.equal(
        applied,
        tc.newText,
        `git apply round-trip mismatch for case: ${tc.name}`,
      );
    }
  });
});

describe("truncateAtWordBoundary (contract_blocker alert formatting)", () => {
  it("collapses whitespace/newlines and leaves short text untouched", () => {
    assert.equal(truncateAtWordBoundary("  hello\n\n  world\t! "), "hello world !");
    assert.equal(truncateAtWordBoundary("exact", 5), "exact");
  });

  it("truncates long summaries at a word boundary with ellipsis and falls back cleanly on unbroken tokens", () => {
    const text =
      "Contract section 2 omits the authentication header format required by sync-server endpoints";
    const truncated = truncateAtWordBoundary(text, 45);
    assert.ok(truncated.length <= 45);
    assert.equal(truncated, "Contract section 2 omits the authentication…");

    const unbroken = "a".repeat(300);
    const hardTrunc = truncateAtWordBoundary(unbroken, 40);
    assert.equal(hardTrunc.length, 40);
    assert.ok(hardTrunc.endsWith("…"));
  });
});

describe("bridge.ts global registry & git worktree binding", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    unregisterRunBridge("bridge-test-run");
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("registers and retrieves handlers via globalThis Symbol.for registry with token auth", async () => {
    const validToken = "tok-secret-123";
    const entries: BlackboardEntry[] = [];
    const handler: BridgeHandler = {
      readBlackboard(token, params) {
        if (token !== validToken) {
          throw new Error("Unauthorized bridge token");
        }
        return {
          contractVersion: 1,
          entries: params.kind
            ? entries.filter((e) => e.kind === params.kind)
            : [...entries],
        };
      },
      postBlackboard(token, params) {
        if (token !== validToken) {
          throw new Error("Unauthorized bridge token");
        }
        const entry: BlackboardEntry = {
          id: `bb-${entries.length + 1}`,
          taskId: "t1",
          attempt: 1,
          status: "provisional",
          kind: params.kind,
          summary: params.summary,
          paths: params.paths,
          createdAt: "2026-12-10T12:00:00Z",
        };
        entries.push(entry);
        return { entry };
      },
    };

    registerRunBridge("bridge-test-run", handler);

    // Verify stored on globalThis[Symbol.for("pi-troop.controller-bridge.v1")]
    const globalReg = (globalThis as Record<PropertyKey, unknown>)[
      CONTROLLER_BRIDGE_SYMBOL
    ] as Map<string, BridgeHandler>;
    assert.ok(globalReg instanceof Map);
    assert.equal(globalReg.get("bridge-test-run"), handler);
    assert.equal(getRunBridge("bridge-test-run"), handler);

    const posted = await handler.postBlackboard(validToken, {
      kind: "discovery",
      summary: "Found edge case",
      paths: ["src/a.ts"],
    });
    assert.equal(posted.entry.status, "provisional");

    const readRes = await handler.readBlackboard(validToken, {});
    assert.equal(readRes.contractVersion, 1);
    assert.equal(readRes.entries.length, 1);

    assert.throws(
      () => handler.readBlackboard("wrong-token", {}),
      /Unauthorized/,
    );

    assert.equal(unregisterRunBridge("bridge-test-run"), true);
    assert.equal(getRunBridge("bridge-test-run"), undefined);
  });

  it("writes and reads pi-troop-binding.json inside linked git worktree gitdir without dirtying working tree", () => {
    const tmpBase = mkdtempSync(path.join(os.tmpdir(), "pi-troop-bridge-"));
    tempDirs.push(tmpBase);

    const repoDir = path.join(tmpBase, "repo");
    const wtDir = path.join(tmpBase, "worker-wt");

    execFileSync("git", ["init", repoDir], { stdio: "ignore" });
    execFileSync(
      "git",
      [
        "-C",
        repoDir,
        "-c",
        "user.name=test",
        "-c",
        "user.email=test@local",
        "-c",
        "commit.gpgsign=false",
        "commit",
        "--allow-empty",
        "-m",
        "init",
      ],
      { stdio: "ignore" },
    );
    execFileSync(
      "git",
      ["-C", repoDir, "worktree", "add", "-b", "troop/r1/tasks/t1", wtDir],
      { stdio: "ignore" },
    );

    const bindingPath = resolveWorkerBindingPath(wtDir);
    assert.ok(
      bindingPath.includes(path.join(".git", "worktrees")),
      `Expected binding inside .git/worktrees, got ${bindingPath}`,
    );
    assert.ok(!bindingPath.startsWith(wtDir + path.sep));

    const binding: TroopExtensionBinding = {
      runId: "r1",
      taskId: "t1",
      attempt: 2,
      token: "bearer-abc",
      transport: "in_process",
    };
    writeWorkerBinding(bindingPath, binding);

    // Ensure git status in the worktree stays completely clean
    const status = execFileSync("git", ["-C", wtDir, "status", "--porcelain"], {
      encoding: "utf8",
    });
    assert.equal(status.trim(), "");

    // Read strictly via worktreePath (independent of process.cwd() and inherited GIT_* env vars)
    const prevEnv = {
      GIT_DIR: process.env.GIT_DIR,
      GIT_WORK_TREE: process.env.GIT_WORK_TREE,
      GIT_INDEX_FILE: process.env.GIT_INDEX_FILE,
      GIT_COMMON_DIR: process.env.GIT_COMMON_DIR,
    };
    process.env.GIT_DIR = path.join(repoDir, ".git");
    process.env.GIT_WORK_TREE = repoDir;
    process.env.GIT_INDEX_FILE = path.join(repoDir, ".git", "index");
    process.env.GIT_COMMON_DIR = path.join(repoDir, ".git");
    try {
      assert.equal(resolveWorkerBindingPath(wtDir), bindingPath);
      const loaded = readWorkerBinding(wtDir);
      assert.deepEqual(loaded, binding);
      assert.equal(Object.isFrozen(loaded), true);
    } finally {
      for (const [key, val] of Object.entries(prevEnv)) {
        if (val === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = val;
        }
      }
    }
  });
});

describe("FakeRunnerAdapter", () => {
  it("records spawns, emits lifecycle events, supports scripts, usage, cancellation, and no duplicate terminals", async () => {
    const adapter = new FakeRunnerAdapter({ autoEmitStarted: false });
    assert.equal(await adapter.isAvailable(), true);
    assert.equal(adapter.supportsSteer, false);

    const events: RunnerEvent[] = [];
    const unsub = adapter.onEvent((e) => events.push(e));

    const req1: SpawnRequest = {
      ownerRunId: "run-1",
      nodeId: "t1:work:1",
      requestId: "req-1",
      agent: "troop-worker",
      task: "Implement t1",
      cwd: "/tmp/wt1",
      context: "fresh",
    };
    const { runId: r1 } = await adapter.spawn(req1);
    assert.equal((await adapter.status(r1)).state, "queued");
    assert.equal((await adapter.status("rpc-spawn-req-1")).runId, r1);

    const handle1 = adapter.getHandle(r1);
    handle1.emitStarted();
    handle1.emitProgress({
      output: "Running tests",
      usage: { inputTokens: 100, outputTokens: 20, costUsd: 0.01 },
    });
    handle1.complete({
      output: "Done",
      usage: { inputTokens: 250, outputTokens: 80, costUsd: 0.03, turns: 2 },
    });
    // Duplicate terminal call must be ignored
    handle1.fail("late error");

    assert.deepEqual(
      events.map((e) => e.type),
      ["started", "progress", "completed"],
    );
    assert.equal((await adapter.status(r1)).state, "completed");
    assert.equal((await adapter.status(r1)).usage?.costUsd, 0.03);

    // Scripted structured verifier run
    const verdict: VerifierVerdict = {
      pass: true,
      blockers: [],
      nonBlockingNotes: [],
    };
    adapter.enqueueScript(
      {
        kind: "complete",
        structuredOutput: verdict,
        usage: { inputTokens: 50, outputTokens: 10, costUsd: 0.005 },
      },
      "troop-verifier",
    );
    const { runId: r2 } = await adapter.spawn({
      ownerRunId: "run-1",
      nodeId: "t1:verify:1",
      requestId: "req-2",
      agent: "troop-verifier",
      task: "Review t1",
      cwd: "/tmp/verify",
      context: "fresh",
      outputSchema: VERIFIER_VERDICT_JSON_SCHEMA,
    });
    assert.equal((await adapter.status(r2)).state, "completed");
    assert.deepEqual(events[events.length - 1].structuredOutput, verdict);

    // Cancellation
    const { runId: r3 } = await adapter.spawn({
      ownerRunId: "run-1",
      nodeId: "t2:work:1",
      requestId: "req-3",
      agent: "troop-worker",
      task: "Implement t2",
      cwd: "/tmp/wt2",
      context: "fresh",
    });
    await adapter.stop(r3);
    assert.equal((await adapter.status(r3)).state, "stopped");
    assert.equal(events[events.length - 1].type, "stopped");

    await assert.rejects(() => adapter.steer(r1, "hi"), /does not support/);
    assert.equal(adapter.requests.length, 3);
    assert.equal((await adapter.status("nonexistent")).state, "unknown");
    unsub();
  });
});

describe("PiSubagentsAdapter, registerTroopRuntimeRoles & FleetRunsPublisher", () => {
  afterEach(() => {
    const reg = (globalThis as Record<PropertyKey, unknown>)[
      EXTERNAL_RUNS_REGISTRY_SYMBOL
    ] as { runs?: Map<string, unknown> } | undefined;
    reg?.runs?.clear();
  });

  it("registers all 3 Phase-1 roles with absolute worker tools path and Phase-1 tool allowlists", () => {
    const { bus } = makeMockEventBus();
    const registered: RuntimeAgentRegisterPayload[] = [];
    const disposed: string[] = [];

    bus.on(RUNTIME_AGENT_REGISTER_EVENT, (raw) => {
      const req = raw as RuntimeAgentRegisterPayload;
      registered.push(req);
      req.result = {
        ok: true,
        registration: {
          dispose() {
            disposed.push(req.name);
          },
        },
      };
    });

    const res = registerTroopRuntimeRoles({ events: bus });
    assert.equal(res.ok, true);
    assert.deepEqual(
      registered.map((r) => r.name),
      ["troop-scout", "troop-verifier", "troop-worker", "troop-advisor"],
    );

    const advisor = registered.find((r) => r.name === "troop-advisor")!;
    assert.deepEqual(advisor.definition.tools, ["read", "grep", "find", "ls"]);
    assert.deepEqual(advisor.definition.subagentOnlyExtensions, []);
    assert.equal(advisor.definition.acceptanceRole, "read-only");

    const worker = registered.find((r) => r.name === "troop-worker")!;
    assert.ok(worker.definition.tools.includes("troop_blackboard_read"));
    assert.ok(worker.definition.tools.includes("troop_blackboard_post"));
    assert.ok(
      worker.definition.tools.includes("troop_propose_task"),
      "Phase 2 must include troop_propose_task in troop-worker allowlist",
    );
    assert.equal(worker.definition.subagentOnlyExtensions.length, 1);
    const workerExtPath = worker.definition.subagentOnlyExtensions[0];
    assert.equal(path.isAbsolute(workerExtPath), true);
    assert.equal(workerExtPath, resolveTroopWorkerToolsPath());
    assert.equal(existsSync(workerExtPath), true);

    for (const r of registered) {
      assert.equal(r.version, 1);
      assert.equal(r.definition.allowNestedSubagents, false);
      assert.equal(r.definition.defaultContext, "fresh");
      assert.equal(r.definition.defaultAcceptance, false);
      assert.equal(r.definition.defaultTimeoutMs, MAX_SUBAGENT_TIMEOUT_MS);
    }

    res.dispose();
    res.dispose(); // idempotent
    assert.deepEqual(disposed.sort(), [
      "troop-advisor",
      "troop-scout",
      "troop-verifier",
      "troop-worker",
    ]);
  });

  it("rolls back partial registrations if pi-subagents is absent or rejects a role", () => {
    const { bus: emptyBus } = makeMockEventBus();
    const missingRes = registerTroopRuntimeRoles({ events: emptyBus });
    assert.equal(missingRes.ok, false);
    assert.match(missingRes.error?.message ?? "", /pi-subagents/);

    const { bus: failingBus } = makeMockEventBus();
    const disposed: string[] = [];
    failingBus.on(RUNTIME_AGENT_REGISTER_EVENT, (raw) => {
      const req = raw as RuntimeAgentRegisterPayload;
      if (req.name === "troop-worker") {
        req.result = { ok: false, error: new Error("collision") };
      } else {
        req.result = {
          ok: true,
          registration: {
            dispose() {
              disposed.push(req.name);
            },
          },
        };
      }
    });
    const failRes = registerTroopRuntimeRoles({ events: failingBus });
    assert.equal(failRes.ok, false);
    assert.match(failRes.error?.message ?? "", /collision/);
    assert.deepEqual(disposed.sort(), ["troop-scout", "troop-verifier"]);
  });

  it("emits strict 15-key SubagentDelegationRequest, maps lifecycle/usage/statuses, cancels cleanly, and updates FleetRunsPublisher", async () => {
    const { bus, emitted } = makeMockEventBus();
    const sessionId = resolveFleetSessionId({
      getSessionFile: () => "/tmp/sessions/sess-1.jsonl",
      getSessionId: () => "fallback-id",
    });
    assert.equal(sessionId, "/tmp/sessions/sess-1.jsonl");
    assert.equal(
      resolveFleetSessionId({ getSessionId: () => "only-id" }),
      "only-id",
    );

    const fleet = new FleetRunsPublisher(sessionId);
    const adapter = new PiSubagentsAdapter(
      { events: bus },
      { fleetPublisher: fleet, defaultTimeoutMs: 60_000 },
    );
    const events: RunnerEvent[] = [];
    adapter.onEvent((e) => events.push(e));

    const req: SpawnRequest = {
      ownerRunId: "run-42",
      nodeId: "t1:verify:1",
      requestId: "req-verify-1",
      agent: "troop-verifier",
      task: "Review diff",
      cwd: "/tmp/verify-wt",
      context: "fresh",
      label: "Verify t1",
      model: "claude-sonnet-4-5",
      thinking: "high",
      outputSchema: VERIFIER_VERDICT_JSON_SCHEMA,
      toolBudget: { soft: 12, hard: 20, block: ["read", "grep", "find", "ls"] },
      troopBinding: {
        runId: "run-42",
        taskId: "t1",
        attempt: 1,
        token: "tok",
        transport: "in_process",
      },
    };

    const { runId } = await adapter.spawn(req);
    assert.equal(runId, "req-verify-1");

    const reqEvent = emitted.find(
      (e) => e.channel === SUBAGENT_DELEGATION_REQUEST_EVENT,
    );
    assert.ok(reqEvent);
    const payload = reqEvent.data as Record<string, unknown>;
    for (const key of Object.keys(payload)) {
      assert.ok(
        ALLOWED_DELEGATION_KEYS.has(key),
        `Disallowed extra key "${key}" in SubagentDelegationRequest`,
      );
    }
    assert.equal("label" in payload, false);
    assert.equal("troopBinding" in payload, false);
    assert.equal("extensionBindings" in payload, false);
    assert.equal(payload.context, "fresh");
    assert.deepEqual(payload.intercomBridge, { mode: "off" });
    assert.deepEqual(payload.result, {
      kind: "structured",
      schema: VERIFIER_VERDICT_JSON_SCHEMA,
    });
    assert.deepEqual(payload.toolBudget, {
      soft: 12,
      hard: 20,
      block: ["read", "grep", "find", "ls"],
    });

    // Check FleetRunsPublisher queued entry
    const globalFleet = (globalThis as Record<PropertyKey, unknown>)[
      EXTERNAL_RUNS_REGISTRY_SYMBOL
    ] as { version: number; runs: Map<string, Record<string, unknown>> };
    assert.equal(globalFleet.version, 2);
    const fleetKey = `${sessionId}\0${runId}`;
    assert.equal(globalFleet.runs.get(fleetKey)?.state, "queued");

    // Emit started -> update -> response
    bus.emit(SUBAGENT_DELEGATION_STARTED_EVENT, {
      requestId: "req-verify-1",
      ownerRunId: "run-42",
      nodeId: "t1:verify:1",
    });
    assert.equal((await adapter.status(runId)).state, "running");
    assert.equal(globalFleet.runs.get(fleetKey)?.state, "running");

    bus.emit(SUBAGENT_DELEGATION_UPDATE_EVENT, {
      requestId: "req-verify-1",
      ownerRunId: "run-42",
      nodeId: "t1:verify:1",
      runId: "child-internal-99",
      currentTool: "read",
      currentToolArgs: "src/auth/parser.ts",
      usage: { input: 500, output: 40, cacheRead: 100, turns: 1 },
    });
    // Alias lookup works via internal child runId too
    assert.equal((await adapter.status("child-internal-99")).runId, runId);

    const verdict: VerifierVerdict = {
      pass: true,
      blockers: [],
      nonBlockingNotes: [],
    };
    bus.emit(SUBAGENT_DELEGATION_RESPONSE_EVENT, {
      requestId: "req-verify-1",
      ownerRunId: "run-42",
      nodeId: "t1:verify:1",
      runId: "child-internal-99",
      status: "completed",
      result: { kind: "structured", value: verdict },
      usage: {
        input: 1200,
        output: 300,
        cacheRead: 200,
        cacheWrite: 50,
        cost: 0.045,
        turns: 3,
      },
    });

    assert.equal((await adapter.status(runId)).state, "completed");
    assert.equal(globalFleet.runs.get(fleetKey)?.state, "completed");
    assert.deepEqual(
      events.map((e) => e.type),
      ["started", "progress", "completed"],
    );
    assert.deepEqual(events[2].structuredOutput, verdict);
    assert.deepEqual(events[2].usage, {
      inputTokens: 1200,
      outputTokens: 300,
      cacheReadTokens: 200,
      cacheWriteTokens: 50,
      costUsd: 0.045,
      turns: 3,
    });

    // Test failure & stop status mappings + exact 3-key cancel
    const { runId: rBudget } = await adapter.spawn({
      ownerRunId: "run-42",
      nodeId: "scout:1",
      requestId: "req-budget",
      agent: "troop-scout",
      task: "Scout",
      cwd: "/tmp/scout",
      context: "fresh",
    });
    bus.emit(SUBAGENT_DELEGATION_RESPONSE_EVENT, {
      requestId: "req-budget",
      ownerRunId: "run-42",
      nodeId: "scout:1",
      status: "tool_budget_exhausted",
      error: "Hard cap reached",
    });
    assert.equal((await adapter.status(rBudget)).state, "failed");
    const budgetEv = events[events.length - 1];
    assert.equal(budgetEv.type, "failed");
    assert.match(budgetEv.error ?? "", /tool_budget_exhausted/);

    const { runId: rCancel } = await adapter.spawn({
      ownerRunId: "run-42",
      nodeId: "t2:work:1",
      requestId: "req-cancel",
      agent: "troop-worker",
      task: "Work",
      cwd: "/tmp/wt2",
      context: "fresh",
    });
    await adapter.stop(rCancel);
    const cancelEv = emitted.find(
      (e) => e.channel === SUBAGENT_DELEGATION_CANCEL_EVENT,
    );
    assert.ok(cancelEv);
    assert.deepEqual(cancelEv.data, {
      requestId: "req-cancel",
      ownerRunId: "run-42",
      nodeId: "t2:work:1",
    });
    bus.emit(SUBAGENT_DELEGATION_RESPONSE_EVENT, {
      requestId: "req-cancel",
      ownerRunId: "run-42",
      nodeId: "t2:work:1",
      status: "cancelled",
    });
    assert.equal((await adapter.status(rCancel)).state, "stopped");
    assert.equal(events[events.length - 1].type, "stopped");

    // Oversized schema throws before emit
    assert.throws(
      () =>
        buildDelegationRequest({
          ownerRunId: "run-42",
          nodeId: "big",
          requestId: "req-big",
          agent: "troop-scout",
          task: "Scout",
          cwd: "/tmp",
          context: "fresh",
          outputSchema: { type: "string", description: "x".repeat(70_000) },
        }),
      /64 KiB/,
    );

    fleet.dispose();
    assert.equal(globalFleet.runs.size, 0);
    adapter.dispose();
    assert.equal(await adapter.isAvailable(), false);
  });

  it("omits toolBudget from SubagentDelegationRequest when undefined and preserves hard-only or soft+hard budgets", () => {
    const unlimitedPayload = buildDelegationRequest({
      ownerRunId: "run-99",
      nodeId: "t1:verify:1",
      requestId: "req-unlim",
      agent: "troop-verifier",
      task: "Review task diff",
      cwd: "/tmp/verify-wt",
      context: "fresh",
      outputSchema: VERIFIER_VERDICT_JSON_SCHEMA,
    });
    assert.equal("toolBudget" in unlimitedPayload, false);

    const hardOnlyPayload = buildDelegationRequest({
      ownerRunId: "run-99",
      nodeId: "t1:verify:2",
      requestId: "req-hard",
      agent: "troop-verifier",
      task: "Review task diff",
      cwd: "/tmp/verify-wt",
      context: "fresh",
      outputSchema: VERIFIER_VERDICT_JSON_SCHEMA,
      toolBudget: { hard: 30, block: ["read", "grep", "find", "ls"] },
    });
    assert.deepEqual(hardOnlyPayload.toolBudget, {
      hard: 30,
      block: ["read", "grep", "find", "ls"],
    });
    assert.equal("soft" in hardOnlyPayload.toolBudget!, false);
  });

  it("explicitly sends MAX_SUBAGENT_TIMEOUT_MS by default on delegation spawns and honors req.timeoutMs overrides", async () => {
    const baseReq: SpawnRequest = {
      ownerRunId: "run-timeout",
      nodeId: "t1:work:1",
      requestId: "req-timeout-1",
      agent: "troop-worker",
      task: "Long running task",
      cwd: "/tmp/wt-timeout",
      context: "fresh",
    };

    // Pure builder: defaults to MAX_SUBAGENT_TIMEOUT_MS (never omitted -> never hits 30m default)
    const defaultPayload = buildDelegationRequest(baseReq);
    assert.equal(defaultPayload.timeoutMs, MAX_SUBAGENT_TIMEOUT_MS);
    assert.equal(defaultPayload.timeoutMs, 2_147_483_647);

    // req.timeoutMs takes precedence over opts.timeoutMs
    const overridePayload = buildDelegationRequest(
      { ...baseReq, timeoutMs: 45_000 },
      { timeoutMs: 60_000 },
    );
    assert.equal(overridePayload.timeoutMs, 45_000);

    // Boundary values 1 and MAX_SUBAGENT_TIMEOUT_MS accepted
    assert.equal(buildDelegationRequest({ ...baseReq, timeoutMs: 1 }).timeoutMs, 1);
    assert.equal(
      buildDelegationRequest({ ...baseReq, timeoutMs: MAX_SUBAGENT_TIMEOUT_MS })
        .timeoutMs,
      MAX_SUBAGENT_TIMEOUT_MS,
    );

    // Invalid req.timeoutMs falls back safely to valid opts.timeoutMs or MAX_SUBAGENT_TIMEOUT_MS
    for (const bad of [0, -1, 1.5, Number.NaN, MAX_SUBAGENT_TIMEOUT_MS + 1]) {
      assert.equal(
        buildDelegationRequest({ ...baseReq, timeoutMs: bad }, { timeoutMs: 90_000 })
          .timeoutMs,
        90_000,
      );
      assert.equal(
        buildDelegationRequest({ ...baseReq, timeoutMs: bad }).timeoutMs,
        MAX_SUBAGENT_TIMEOUT_MS,
      );
    }
    assert.equal(
      buildDelegationRequest(baseReq, { timeoutMs: MAX_SUBAGENT_TIMEOUT_MS + 1 })
        .timeoutMs,
      MAX_SUBAGENT_TIMEOUT_MS,
    );

    // Adapter instantiated without defaultTimeoutMs emits MAX_SUBAGENT_TIMEOUT_MS for all 3 roles
    const { bus, emitted } = makeMockEventBus();
    const adapter = new PiSubagentsAdapter({ events: bus });
    try {
      await adapter.spawn({ ...baseReq, requestId: "r-scout", agent: "troop-scout" });
      await adapter.spawn({ ...baseReq, requestId: "r-worker", agent: "troop-worker" });
      await adapter.spawn({
        ...baseReq,
        requestId: "r-verifier",
        agent: "troop-verifier",
      });
      await adapter.spawn({
        ...baseReq,
        requestId: "r-custom",
        agent: "troop-worker",
        timeoutMs: 180_000,
      });

      const payloads = emitted
        .filter((e) => e.channel === SUBAGENT_DELEGATION_REQUEST_EVENT)
        .map((e) => e.data as Record<string, unknown>);
      assert.equal(payloads.length, 4);
      assert.equal(payloads[0]!.timeoutMs, MAX_SUBAGENT_TIMEOUT_MS);
      assert.equal(payloads[1]!.timeoutMs, MAX_SUBAGENT_TIMEOUT_MS);
      assert.equal(payloads[2]!.timeoutMs, MAX_SUBAGENT_TIMEOUT_MS);
      assert.equal(payloads[3]!.timeoutMs, 180_000);
    } finally {
      adapter.dispose();
    }
  });
});
