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
  TROOP_SUBCOMMAND_SPECS,
  formatAuditLogs,
  formatBlackboardEntries,
  formatEffectiveConfig,
  formatHelpText,
  formatPauseReasonMessage,
  formatStatusReport,
  formatTaskInspection,
  parseTroopCommand,
  tokenizeArgs,
  type TroopStatusSnapshotLike,
} from "../src/cli-format.ts";
import { resolveRunConfig } from "../src/config.ts";
import { TroopLifecycleCoordinator } from "../src/extension/completion.ts";
import { loadEffectiveConfigWithWarnings } from "../src/extension/configure-ui.ts";
import { FakeRunnerAdapter } from "../src/runner/fake.ts";
import {
  FleetRunsPublisher,
  SUBAGENT_RPC_READY_EVENT,
} from "../src/runner/pi-subagents.ts";
import {
  loadEffectiveConfig,
  loadGlobalConfig,
  saveGlobalConfig,
} from "../src/user-config.ts";
import type {
  BlackboardEntry,
  ProposedTask,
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

function makeProposal(overrides?: Partial<ProposedTask>): ProposedTask {
  return {
    id: "prop-1",
    proposedByTaskId: "t1",
    proposedByAttempt: 1,
    title: "Update legacy call site",
    description: "Adapt src/legacy.ts to new signature",
    dependsOn: ["t1"],
    blocks: ["t3"],
    ownedPaths: ["src/legacy.ts"],
    acceptanceCriteria: ["Legacy call site compiles", "Unit tests pass"],
    rationale: "Found hidden consumer of changed interface",
    status: "pending",
    ...overrides,
  };
}

describe("tokenizeArgs & parseTroopCommand", () => {
  it("tokenizes quoted strings and escapes cleanly", () => {
    const res = tokenizeArgs(
      'configure set worktreeSetupCommand "npm ci \\"--offline\\"" \'--project\'',
    );
    assert.deepEqual(res, {
      ok: true,
      tokens: [
        "configure",
        "set",
        "worktreeSetupCommand",
        'npm ci "--offline"',
        "--project",
      ],
    });

    const bad = tokenizeArgs('"unterminated goal');
    assert.equal(bad.ok, false);
  });

  it("parses the minimal 3-command, 0-flag surface accurately", () => {
    assert.deepEqual(parseTroopCommand(""), { kind: "empty" });
    assert.deepEqual(parseTroopCommand("   "), { kind: "empty" });
    assert.deepEqual(parseTroopCommand('""'), { kind: "empty" });
    assert.deepEqual(parseTroopCommand("models"), { kind: "models" });
    assert.deepEqual(parseTroopCommand("  models  "), { kind: "models" });
    assert.deepEqual(parseTroopCommand("stop"), { kind: "stop" });
    assert.deepEqual(parseTroopCommand("  stop  "), { kind: "stop" });
  });

  it("parses plain-English goals unconditionally (single words, leading verbs, contractions, embedded flags)", () => {
    // Quoted whole goals unwrap outer matching quotes cleanly
    assert.deepEqual(parseTroopCommand('"Add OAuth login"'), {
      kind: "goal",
      goal: "Add OAuth login",
    });
    assert.deepEqual(parseTroopCommand("'Add OAuth login'"), {
      kind: "goal",
      goal: "Add OAuth login",
    });
    // Explicitly quoted subcommand names parse as goals
    assert.deepEqual(parseTroopCommand('"models"'), {
      kind: "goal",
      goal: "models",
    });
    assert.deepEqual(parseTroopCommand('"stop"'), {
      kind: "goal",
      goal: "stop",
    });

    // Unquoted single-word goals work (including former subcommands & prototype names)
    for (const word of [
      "refactor",
      "clean",
      "plan",
      "status",
      "diff",
      "undo",
      "help",
      "exit",
      "configure",
      "review",
      "constructor",
      "toString",
      "valueOf",
      "__proto__",
    ]) {
      assert.deepEqual(parseTroopCommand(word), { kind: "goal", goal: word });
    }

    // Multi-word plain English starting with any verb (including "stop" or "models") ALWAYS parses as a goal
    for (const goal of [
      "Add OAuth login",
      "clean up auth tests",
      "review race conditions",
      "stop infinite retries",
      "models migration for sqlite",
      "plan the storage refactor",
      "run database migrations",
      "inspect memory leaks in worker pool",
      "support --json output",
      "add --plan flag to CLI",
      "don't break user's apostrophes",
      'fix "quoted" string parsing',
      "stop --force",
      "models show",
    ]) {
      assert.deepEqual(parseTroopCommand(goal), { kind: "goal", goal });
    }
  });

  it("documents only the 3-command surface in compact help and completions", () => {
    const help = formatHelpText();
    const allNames = TROOP_SUBCOMMAND_SPECS.map((s) => s.name);
    assert.deepEqual(allNames, ["models", "stop"]);
    assert.match(help, /\/troop <goal>/);
    assert.match(help, /\/troop models/);
    assert.match(help, /\/troop stop/);
    assert.doesNotMatch(
      help,
      /\/troop status|\/troop diff|\/troop undo|\/troop configure|\/troop help|--plan|--force/,
    );
  });
});

describe("Status, config, inspection, audit & blackboard formatters", () => {
  it("formats status report with plain-English pause hints, tasks, and budget (no internal jargon)", () => {
    const running = formatStatusReport(makeSnapshot());
    assert.match(running, /pi-troop run 20261210-150000-abc123/);
    assert.match(running, /Status: running \| Contract: v1/);
    assert.doesNotMatch(running, /Policy:|Workers:/);
    assert.match(running, /Budget: \$0\.42 \/ \$5\.00/);
    assert.match(running, /t1 \[running\] Worker A/);
    assert.match(running, /Next: Chat with Pi to steer or add work  \|  \/troop stop/);
    assert.doesNotMatch(running, /pending proposal|contract blocker|\/troop steer|\/troop diff|\/troop status|troop_update|troop_control|Attention:/);

    const pausedBudget = formatStatusReport(
      makeSnapshot({
        run: makeRun({ status: "paused", pauseReason: "budget_exceeded" }),
      }),
    );
    assert.match(pausedBudget, /paused \(budget_exceeded\)/);
    assert.match(pausedBudget, /raise the budget/i);
    assert.doesNotMatch(pausedBudget, /troop_control/);

    const completedApplied = formatStatusReport(
      makeSnapshot({
        run: makeRun({
          status: "completed",
          appliedHeadSha: "3333333333333333333333333333333333333333",
        }),
      }),
    );
    assert.match(completedApplied, /Next: Ask Pi to inspect the diff or undo/);
    assert.doesNotMatch(completedApplied, /\/troop diff|\/troop undo/);

    // Unreported cost with non-zero tokens renders Budget: n/a
    const unreportedCost = formatStatusReport(
      makeSnapshot({
        run: makeRun({
          budget: {
            spawnsUsed: 1,
            inputTokens: 70_000,
            outputTokens: 3_200,
            estimatedCostUsd: 0,
          },
          config: resolveRunConfig({ maxBudgetUsd: 5, maxTotalSpawns: 20 }),
        }),
      }),
    );
    assert.match(unreportedCost, /Budget: n\/a \/ \$5\.00/);
  });

  it("surfaces pending proposals, contract blockers, pause guidance, and phases in formatStatusReport", () => {
    const rpcRun = makeRun({
      config: resolveRunConfig({
        maxBudgetUsd: 5,
        maxTotalSpawns: 20,
        proposalPolicy: "auto_admit",
        workerExecutionMode: "rpc_detached",
      }),
    });
    const attentionStatus = formatStatusReport(
      makeSnapshot({
        run: rpcRun,
        pendingProposalsCount: 2,
        pendingContractBlockersCount: 1,
      }),
    );
    assert.doesNotMatch(attentionStatus, /Policy:|Workers:|troop_update|troop_control/);
    assert.match(attentionStatus, /2 pending proposals/);
    assert.match(attentionStatus, /1 contract blocker/);
    assert.match(
      attentionStatus,
      /Attention: 2 pending proposals \| 1 contract blocker/,
    );
    assert.doesNotMatch(attentionStatus, /\/troop steer/);

    const propPausedSnap = makeSnapshot({
      run: makeRun({ status: "paused", pauseReason: "proposal_review" }),
      tasks: [
        makeTask({ id: "t0", status: "integrated" }),
        makeTask({ id: "t1", status: "failed", title: "Broken worker" }),
      ],
      activeWorkers: 0,
      mergeQueueDepth: 0,
      pendingProposalsCount: 2,
    });
    const propStatus = formatStatusReport(propPausedSnap);
    assert.match(propStatus, /paused \(proposal_review\)/);
    assert.match(propStatus, /Pause:.*proposal_review.*2 pending proposals.*1 failed task/);
    assert.match(propStatus, /Attention: 2 pending proposals \| 1 failed task/);
    assert.doesNotMatch(propStatus, /troop_update/);

    const amendPausedSnap = makeSnapshot({
      run: makeRun({ status: "paused", pauseReason: "contract_amendment" }),
      activeWorkers: 0,
      mergeQueueDepth: 0,
      pendingContractBlockersCount: 1,
    });
    const amendStatus = formatStatusReport(amendPausedSnap);
    assert.match(amendStatus, /paused \(contract_amendment\)/);
    assert.match(amendStatus, /Pause:.*contract_amendment.*1 contract blocker/);
    assert.doesNotMatch(amendStatus, /troop_update|troop_inspect/);

    // Direct formatPauseReasonMessage coverage (all plain English, zero tool jargon)
    assert.match(
      formatPauseReasonMessage("proposal_review"),
      /paused \(proposal_review\)/,
    );
    assert.match(
      formatPauseReasonMessage("contract_amendment"),
      /paused \(contract_amendment\)/,
    );
    assert.match(
      formatPauseReasonMessage("spawn_ceiling"),
      /paused \(spawn_ceiling\)/,
    );
    assert.match(
      formatPauseReasonMessage("integrity_error"),
      /paused \(integrity_error\).*CAS mismatch.*\/troop stop/,
    );
    assert.match(
      formatPauseReasonMessage("setup_required"),
      /paused \(setup_required\).*dependency setup failed/,
    );
    assert.match(formatPauseReasonMessage(undefined), /paused \(user\)/);
    for (const reason of [
      "proposal_review",
      "contract_amendment",
      "budget_exceeded",
      "spawn_ceiling",
      "final_verify_failed",
      "verifier_escalation",
      "task_failed",
      "verifier_error",
      "recovered",
      "integrity_error",
      "setup_required",
    ] as const) {
      assert.doesNotMatch(
        formatPauseReasonMessage(reason),
        /troop_update|troop_control|troop_inspect|\/troop status|\/troop diff/,
        `Pause reason "${reason}" must not leak internal tool or retired command jargon`,
      );
    }

    const integrityStatus = formatStatusReport(
      makeSnapshot({
        run: makeRun({ status: "paused", pauseReason: "integrity_error" }),
        activeWorkers: 0,
      }),
    );
    assert.match(
      integrityStatus,
      /Next: Ask Pi to inspect the diff  \|  \/troop stop/,
    );
    assert.doesNotMatch(integrityStatus, /Next:.*resume/);

    // Phase grouping
    const phasedOut = formatStatusReport(
      makeSnapshot({
        tasks: [
          makeTask({ id: "types", title: "Shared types", phase: "Phase 1: Core", status: "integrated" }),
          makeTask({ id: "adapter-a", title: "Adapter A", phase: "Phase 2: Adapters", status: "running" }),
          makeTask({ id: "adapter-b", title: "Adapter B", phase: "Phase 2: Adapters", status: "pending" }),
        ],
      }),
    );
    assert.match(phasedOut, /Phase: Phase 1: Core \(1\/1\)/);
    assert.match(phasedOut, /Phase: Phase 2: Adapters \(0\/2\)/);

    // Compact paths, live worker activity, and setup_required diagnostic summary
    const nowMs = Date.parse("2026-12-11T19:07:14Z");
    const liveStatus = formatStatusReport(
      makeSnapshot({
        tasks: [
          makeTask({
            id: "t0",
            title: "Schema",
            status: "integrated",
            ownedPaths: ["src/a.ts", "src/b.ts", "src/c.ts", "src/d.ts", "src/e.ts"],
          }),
          makeTask({
            id: "t1-rust-ffi",
            title: "Rust FFI",
            status: "running",
            leaseHeld: true,
            ownedPaths: ["rust/ffi/a.rs", "rust/ffi/b.rs", "rust/ffi/c.rs"],
          }),
        ],
        activeWorkers: 1,
        activeWorkerActivities: {
          "t1-rust-ffi": {
            taskId: "t1-rust-ffi",
            attempt: 1,
            startedAt: "2026-12-11T19:05:00Z",
            lastActivityAt: "2026-12-11T19:07:10Z",
            currentAction: "bash: cargo build --release",
            toolName: "bash",
            stalled: false,
          },
        },
      }),
      nowMs,
    );
    assert.match(liveStatus, /src\/a\.ts, src\/b\.ts \(\+3 more\)/);
    assert.doesNotMatch(liveStatus, /src\/e\.ts/);
    assert.match(liveStatus, /rust\/ffi\/a\.rs, rust\/ffi\/b\.rs \(\+1 more\)/);
    assert.match(liveStatus, /active 2m14s: bash: cargo build --release/);
    assert.doesNotMatch(liveStatus, /\/troop status/);

    const longSetupDiag =
      'Dependency isolation trap: task "t1" owns manifest "sync-server/package-lock.json" while existing repo node_modules requires isolated setup; configure worktreeSetupCommand via /troop configure set worktreeSetupCommand "npm --prefix sync-server ci" --project.';
    const setupStatus = formatStatusReport(
      makeSnapshot({
        run: makeRun({ status: "paused", pauseReason: "setup_required" }),
        tasks: [makeTask({ id: "t1", status: "failed" })],
        activeWorkers: 0,
        lastDiagnostic: longSetupDiag,
      }),
      nowMs,
    );
    assert.match(setupStatus, /Diagnostic: Dependency isolation trap/);
    assert.match(setupStatus, /worktreeSetupCommand/);
  });

  it("formats effective config with source badges and legacy migration warnings", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-troop-fmt-cfg-"));
    try {
      const homeDir = path.join(tmp, "home");
      const cfgPath = path.join(homeDir, ".pi", "agent", "troop.json");
      fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
      fs.writeFileSync(
        cfgPath,
        JSON.stringify({
          profile: "balanced",
          models: {
            default: "anthropic/claude-sonnet-4:medium",
            verifier: "openai/gpt-5:high",
          },
        }),
        "utf8",
      );
      const effective = loadEffectiveConfig({ homeDir, env: {} });
      const text = formatEffectiveConfig(effective);
      assert.match(text, /anthropic\/claude-sonnet-4:medium/);
      assert.match(text, /openai\/gpt-5:high/);
      assert.match(text, /\[global\]/);
      assert.match(text, /\[from model\]/);
      assert.match(text, /Ignored retired config key "profile"/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("formats blackboard entries, full untruncated task inspection, and audit logs", () => {
    assert.match(
      formatBlackboardEntries([], { runId: "r1" }),
      /No blackboard entries found \(run r1\)\./,
    );
    const bbText = formatBlackboardEntries(
      [
        {
          id: "bb-1",
          taskId: "types",
          attempt: 1,
          status: "committed",
          kind: "interface_note",
          summary: "Exported AuthResult type",
          paths: ["src/types.ts"],
          createdAt: "2026-12-11T19:01:00Z",
        },
      ],
      { runId: "r1" },
    );
    assert.match(bbText, /Blackboard entries \(run r1\) \(1 entry\):/);
    assert.match(
      bbText,
      /\[interface_note\/committed\] types \(19:01:00\): Exported AuthResult type \| paths: src\/types\.ts/,
    );

    const longBlocker = `Contract missing User.tenantId field required across services. ${"Detailed explanation. ".repeat(20)}END_OF_BLOCKER`;
    const inspection: TaskInspection = {
      runId: "20261211-190000-def456",
      task: makeTask({
        id: "t2",
        title: "Sync server auth",
        description: "Wire JWT verification",
        dependsOn: ["t0", "t1"],
        ownedPaths: [
          "sync-server/src/a.ts",
          "sync-server/src/b.ts",
          "sync-server/src/c.ts",
          "sync-server/src/d.ts",
        ],
        acceptanceCriteria: ["Rejects expired tokens", "All unit tests pass"],
        verifyCommands: ["npm --prefix sync-server test"],
        status: "running",
        leaseHeld: true,
        attempts: [
          {
            attempt: 1,
            contractVersion: 1,
            baseIntegrationSha: "11111111",
            attemptBaseSha: "11111111",
            outcome: "verifier_rejected",
            summary: "Missing audience claim check in verifyJwt()",
            verdict: {
              pass: false,
              blockers: [
                {
                  category: "correctness_bug",
                  path: "sync-server/src/a.ts",
                  line: 42,
                  description: "aud claim not validated",
                  requiredFix: "Pass audience option to jwt.verify",
                },
              ],
              nonBlockingNotes: [],
            },
            startedAt: "2026-12-11T19:00:00Z",
            endedAt: "2026-12-11T19:01:35Z",
          },
        ],
      }),
      blackboard: [
        {
          id: "bb-1",
          taskId: "t2",
          attempt: 1,
          status: "provisional",
          kind: "contract_blocker",
          summary: longBlocker,
          paths: ["sync-server/src/a.ts"],
          createdAt: "2026-12-11T19:01:00Z",
        },
      ],
      proposals: [makeProposal({ id: "prop-9", proposedByTaskId: "t2" })],
      activeActivity: {
        taskId: "t2",
        attempt: 2,
        startedAt: "2026-12-11T19:02:00Z",
        lastActivityAt: "2026-12-11T19:03:00Z",
        toolName: "bash",
        currentAction: "bash: npm --prefix sync-server test",
        recentOutput: "Running 14 tests...",
      },
    };

    const inspectOut = formatTaskInspection(
      inspection,
      Date.parse("2026-12-11T19:03:10Z"),
    );
    assert.match(inspectOut, /Task t2 \[running\] — Sync server auth/);
    assert.match(inspectOut, /sync-server\/src\/d\.ts/);
    assert.match(inspectOut, /npm --prefix sync-server test/);
    assert.match(inspectOut, /#1 \[verifier_rejected\] \(1m35s, contract v1\)/);
    assert.match(inspectOut, /Blocker \[correctness_bug\] sync-server\/src\/a\.ts:42/);
    assert.ok(inspectOut.includes("END_OF_BLOCKER"));
    assert.match(inspectOut, /prop-9 \[pending\]/);
    assert.match(inspectOut, /Live worker activity \(attempt #2\):/);
    assert.match(inspectOut, /Elapsed: 1m10s \| Quiet: 10s/);

    // Audit logs formatting (including worktree_setup and contract_blocker)
    assert.match(
      formatAuditLogs([], { runId: "r-empty" }),
      /No audit events recorded for run r-empty/,
    );
    const sampleEvents: TroopEvent[] = [
      {
        schemaVersion: 1,
        timestamp: "2026-12-11T19:00:05.123Z",
        runId: "r1",
        type: "run_created",
        goal: "Add sync server",
        baseCommit: "1111111122222222",
      },
      {
        schemaVersion: 1,
        timestamp: "2026-12-11T19:01:12.000Z",
        runId: "r1",
        type: "task_status_changed",
        taskId: "t1",
        from: "running",
        to: "verifying",
      },
      {
        schemaVersion: 1,
        timestamp: "2026-12-11T19:02:00.000Z",
        runId: "r1",
        type: "verify_command_finished",
        phase: "per_merge",
        taskId: "t1",
        command: "npm test",
        exitCode: 0,
        durationMs: 4200,
      },
      {
        schemaVersion: 1,
        timestamp: "2026-12-11T19:03:00.000Z",
        runId: "r1",
        type: "stall_detected",
        role: "troop-worker",
        taskId: "t2",
        requestId: "req-1",
        idleMs: 300_000,
      },
      {
        schemaVersion: 1,
        timestamp: "2026-12-11T19:03:30.000Z",
        runId: "r1",
        type: "blackboard_posted",
        entryId: "bb-1",
        taskId: "t2",
        attempt: 1,
        kind: "contract_blocker",
        status: "provisional",
      },
      {
        schemaVersion: 1,
        timestamp: "2026-12-11T19:04:00.000Z",
        runId: "r1",
        type: "error",
        scope: "worktree_setup",
        taskId: "t2",
        message:
          'Dependency isolation trap for sync-server/package-lock.json while repo node_modules exists; recover by configuring worktreeSetupCommand "npm --prefix sync-server ci"',
      },
      {
        schemaVersion: 1,
        timestamp: "2026-12-11T19:04:30.000Z",
        runId: "r1",
        type: "run_applied",
        mode: "auto",
        strategyUsed: "branch",
        targetBranch: "main",
        branchName: "troop/result-r1",
        fallbackReason: "Uncommitted local changes overlap with wave changes",
      },
      {
        schemaVersion: 1,
        timestamp: "2026-12-11T19:04:40.000Z",
        runId: "r1",
        type: "run_applied",
        mode: "auto",
        strategyUsed: "ff",
        targetBranch: "main",
        preApplyHeadSha: "1111111122222222",
        appliedHeadSha: "aaaaaaaa33333333",
      },
      {
        schemaVersion: 1,
        timestamp: "2026-12-11T19:04:50.000Z",
        runId: "r1",
        type: "run_undone",
        revertedFromSha: "aaaaaaaa33333333",
        restoredHeadSha: "1111111122222222",
        branchName: "main",
      },
      {
        schemaVersion: 1,
        timestamp: "2026-12-11T19:05:00.000Z",
        runId: "r1",
        type: "future_custom_event",
        taskId: "t2",
        summary: "Forward-compatible event payload",
      } as unknown as TroopEvent,
    ];
    const logsOut = formatAuditLogs(sampleEvents, { runId: "r1" });
    assert.match(logsOut, /Recent audit logs \(r1\) \(10 events\):/);
    assert.match(logsOut, /19:00:05 run_created — goal="Add sync server"/);
    assert.match(logsOut, /19:01:12 task_status_changed \[t1\] — running -> verifying/);
    assert.match(
      logsOut,
      /19:02:00 verify_command_finished \[t1\] — per_merge exit=0 \(4s\) `npm test`/,
    );
    assert.match(logsOut, /19:03:00 stall_detected \[t2\] — troop-worker quiet 300s/);
    assert.match(
      logsOut,
      /19:03:30 blackboard_posted \[t2\] — contract_blocker \(provisional, id=bb-1\)/,
    );
    assert.match(
      logsOut,
      /19:04:00 error \[t2\] — \[worktree_setup\].*worktreeSetupCommand "npm --prefix sync-server ci"/,
    );
    assert.match(
      logsOut,
      /19:04:30 run_applied — branch -> troop\/result-r1 — Uncommitted local changes overlap with wave changes/,
    );
    assert.match(
      logsOut,
      /19:04:40 run_applied — ff -> main \(11111111\.\.aaaaaaaa\)/,
    );
    assert.match(
      logsOut,
      /19:04:50 run_undone — aaaaaaaa -> 11111111 on main/,
    );
    assert.match(
      logsOut,
      /19:05:00 future_custom_event \[t2\] — Forward-compatible event payload/,
    );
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
    const events = new Map<
      string,
      (ev: unknown, ctx: ExtensionContext) => unknown
    >();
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
        ) => Promise<{
          content: Array<{ type: string; text: string }>;
          details?: unknown;
        }>;
      }
    >();
    const sentMessages: Array<{ message: unknown; options?: unknown }> = [];
    const sentUserMessages: Array<{ content: string; options?: unknown }> = [];
    const appendedEntries: Array<{ customType: string; data: unknown }> = [];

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
        ) => Promise<{
          content: Array<{ type: string; text: string }>;
          details?: unknown;
        }>;
      }) {
        tools.set(def.name, def);
      },
      sendMessage(message: unknown, options?: unknown) {
        sentMessages.push({ message, options });
      },
      sendUserMessage(content: string, options?: unknown) {
        sentUserMessages.push({ content, options });
      },
      appendEntry(customType: string, data: unknown) {
        appendedEntries.push({ customType, data });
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

    return {
      pi,
      events,
      commands,
      tools,
      sentMessages,
      sentUserMessages,
      appendedEntries,
      busListeners,
    };
  }

  function makeFakeCtx(opts?: {
    hasUI?: boolean;
    cwd?: string;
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
      cwd: opts?.cwd ?? "/tmp/fake-repo",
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

  function makeFakeController(
    initialSnap = makeSnapshot(),
    fakeOpts?: {
      blackboard?: BlackboardEntry[];
      auditEvents?: TroopEvent[];
    },
  ) {
    let snap = initialSnap;
    const calls: Array<{ method: string; args: unknown[] }> = [];

    const ctrl: TroopControllerLike = {
      async waitUntilSettled() {
        calls.push({ method: "waitUntilSettled", args: [] });
        return snap.run;
      },
      async pause(opts) {
        calls.push({ method: "pause", args: [opts] });
        snap = {
          ...snap,
          run: {
            ...snap.run,
            status: "paused",
            pauseReason: opts?.reason ?? "user",
          },
        };
      },
      async resume(opts) {
        calls.push({ method: "resume", args: [opts] });
        snap = {
          ...snap,
          run: { ...snap.run, status: "running", pauseReason: undefined },
        };
      },
      async diff(taskId) {
        calls.push({ method: "diff", args: [taskId] });
        return {
          stat: " src/a.ts | 3 +++",
          patch: "+export const a = 1;",
          truncated: false,
        };
      },
      async apply(mode, branchName) {
        calls.push({ method: "apply", args: [mode, branchName] });
        return {
          ok: true,
          mode,
          strategyUsed: mode === "auto" ? "ff" : mode,
          targetBranch: "main",
          preApplyHeadSha: snap.run.baseCommit,
          appliedHeadSha: snap.run.expectedIntegrationSha,
          headSha: snap.run.expectedIntegrationSha,
        };
      },
      async undo() {
        calls.push({ method: "undo", args: [] });
        snap = {
          ...snap,
          run: { ...snap.run, appliedHeadSha: undefined },
        };
        return {
          ok: true,
          branchName: "main",
          revertedFromSha: snap.run.expectedIntegrationSha,
          restoredHeadSha: snap.run.baseCommit,
        };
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
        const task =
          snap.tasks.find((t) => t.id === taskId) ??
          makeTask({ id: taskId, title: `Task ${taskId}` });
        return {
          runId: snap.run.id,
          task,
          blackboard: (fakeOpts?.blackboard ?? []).filter(
            (b) => b.taskId === taskId,
          ),
          proposals: [],
          activeActivity: snap.activeWorkerActivities?.[taskId],
        };
      },
      getBlackboard(opts) {
        calls.push({ method: "getBlackboard", args: [opts] });
        const all = fakeOpts?.blackboard ?? [];
        const filtered = opts?.taskId
          ? all.filter((b) => b.taskId === opts.taskId)
          : all;
        return opts?.limit ? filtered.slice(-opts.limit) : filtered;
      },
      getRecentAuditEvents(limit = 20) {
        calls.push({ method: "getRecentAuditEvents", args: [limit] });
        const evs = fakeOpts?.auditEvents ?? [];
        return evs.slice(-limit);
      },
      async shutdown() {
        calls.push({ method: "shutdown", args: [] });
      },
    };

    return {
      ctrl,
      calls,
      setSnapshot(next: TroopStatusSnapshotLike) {
        snap = next;
      },
    };
  }

  function makeBaseDeps(
    overrides?: Partial<PiTroopExtensionDeps>,
  ): PiTroopExtensionDeps {
    return {
      resolveRepoRoot: () => "/tmp/fake-repo",
      registerRoles: () => ({ ok: true, dispose() {} }),
      createFleetPublisher: (id) => new FleetRunsPublisher(id),
      createRunner: () => new FakeRunnerAdapter(),
      createFromPlan: async () => makeFakeController().ctrl,
      openActive: async () => null,
      openLatestRun: async () => null,
      ...overrides,
    };
  }

  it("exits immediately when PI_SUBAGENT_CHILD=1 without registering commands, tools, or hooks", () => {
    process.env.PI_SUBAGENT_CHILD = "1";
    const fakePi = makeFakePi();
    const ext = createPiTroopExtension(makeBaseDeps());
    ext(fakePi.pi);
    assert.equal(fakePi.commands.size, 0);
    assert.equal(fakePi.tools.size, 0);
    assert.equal(fakePi.events.size, 0);
  });

  it("handles session_start reconciliation, widget updates, zero-LLM commands (status/diff/undo/stop), bare /troop, and session_shutdown", async () => {
    const fakeCtrl = makeFakeController(
      makeSnapshot({
        run: makeRun({ status: "paused", pauseReason: "recovered" }),
      }),
      {
        auditEvents: [
          {
            schemaVersion: 1,
            timestamp: "2026-12-10T15:00:05Z",
            runId: "20261210-150000-abc123",
            type: "run_created",
            goal: "Refactor storage layer",
            baseCommit: "11111111",
          },
        ],
      },
    );
    let disposedRoles = false;
    let disposedRunner = false;
    const fakePi = makeFakePi();
    const ext = createPiTroopExtension(
      makeBaseDeps({
        registerRoles: () => ({
          ok: true,
          dispose() {
            disposedRoles = true;
          },
        }),
        createRunner: () =>
          Object.assign(new FakeRunnerAdapter(), {
            dispose() {
              disposedRunner = true;
            },
          }),
        openActive: async () =>
          fakeCtrl.ctrl.getSnapshot().run.status === "aborted"
            ? null
            : fakeCtrl.ctrl,
      }),
    );
    ext(fakePi.pi);

    // Verify 6 orchestrator tools registered (including optional troop_advise) and NO tool_call lock hook
    assert.deepEqual(
      [...fakePi.tools.keys()].sort(),
      [
        "troop_advise",
        "troop_control",
        "troop_dispatch",
        "troop_inspect",
        "troop_scout",
        "troop_update",
      ],
    );
    assert.equal(fakePi.events.has("tool_call"), false);

    const fakeCtx = makeFakeCtx();
    await fakePi.events.get("session_start")!({}, fakeCtx.ctx);
    assert.ok(
      fakeCtx.notifications.some((n) =>
        /Recovered pi-troop wave .* \(paused\)/.test(n.message),
      ),
    );
    assert.ok(fakeCtx.widgets.length >= 1);

    const cmd = fakePi.commands.get("troop")!;
    // Bare /troop shows concise active wave status when active (no modal select!)
    await cmd.handler("", fakeCtx.ctx);
    assert.equal(fakeCtx.selectCalls.length, 0);
    assert.ok(
      fakeCtx.notifications.some((n) =>
        /pi-troop run 20261210-150000-abc123/.test(n.message),
      ),
    );

    // /troop <goal> while a wave is active steers the active wave via troop_update instead of failing!
    await cmd.handler("also add rate limiting", fakeCtx.ctx);
    assert.equal(fakePi.sentUserMessages.length, 1);
    assert.match(fakePi.sentUserMessages[0]!.content, /Update or steer the active pi-troop wave/);
    assert.match(fakePi.sentUserMessages[0]!.content, /also add rate limiting/);
    assert.match(fakePi.sentUserMessages[0]!.content, /troop_update/);
    assert.deepEqual(fakePi.sentUserMessages[0]!.options, {
      deliverAs: "steer",
    });

    // /troop stop aborts AND always cleans temporary worktrees (no --force needed)
    await cmd.handler("stop", fakeCtx.ctx);
    assert.ok(fakeCtrl.calls.some((c) => c.method === "abort"));
    assert.ok(fakeCtrl.calls.some((c) => c.method === "clean"));

    // Bare /troop when idle shows crisp 3-command usage hint
    const idleCtx = makeFakeCtx();
    await cmd.handler("", idleCtx.ctx);
    assert.ok(
      idleCtx.notifications.some(
        (n) =>
          /\/troop <goal>/.test(n.message) &&
          /\/troop models/.test(n.message) &&
          /\/troop stop/.test(n.message),
      ),
    );

    // session_shutdown tears down services cleanly
    await fakePi.events.get("session_shutdown")!({}, fakeCtx.ctx);
    assert.equal(disposedRoles, true);
    assert.equal(disposedRunner, true);
  });

  it("handles /troop <goal> via pi.sendUserMessage in UI (idle start vs active steer) and fails cleanly in headless", async () => {
    const fakePi = makeFakePi();
    const ext = createPiTroopExtension(makeBaseDeps());
    ext(fakePi.pi);
    const cmd = fakePi.commands.get("troop")!;

    const uiCtx = makeFakeCtx({ hasUI: true });
    await cmd.handler("Build auth service", uiCtx.ctx);
    assert.equal(fakePi.sentUserMessages.length, 1);
    assert.match(fakePi.sentUserMessages[0]!.content, /Build auth service/);
    assert.match(fakePi.sentUserMessages[0]!.content, /troop_scout/);
    assert.match(fakePi.sentUserMessages[0]!.content, /troop_dispatch/);
    assert.match(fakePi.sentUserMessages[0]!.content, /Fast path:/);
    assert.match(fakePi.sentUserMessages[0]!.content, /Plan approval:/);
    assert.deepEqual(fakePi.sentUserMessages[0]!.options, {
      deliverAs: "followUp",
    });

    // Leading-verb plain English goals pass through untouched
    await cmd.handler("clean up auth tests and support --json output", uiCtx.ctx);
    assert.equal(fakePi.sentUserMessages.length, 2);
    assert.match(
      fakePi.sentUserMessages[1]!.content,
      /clean up auth tests and support --json output/,
    );

    // Headless refusal
    const headlessCtx = makeFakeCtx({ hasUI: false });
    await cmd.handler("Build auth service", headlessCtx.ctx);
    assert.equal(fakePi.sentUserMessages.length, 2);
    assert.ok(
      headlessCtx.notifications.some(
        (n) => n.type === "error" && /pi -p/.test(n.message),
      ),
    );
  });

  it("handles /troop stop cleanly when no active run exists", async () => {
    const fakePi = makeFakePi();
    const ext = createPiTroopExtension(makeBaseDeps());
    ext(fakePi.pi);
    const fakeCtx = makeFakeCtx();
    await fakePi.commands.get("troop")!.handler("stop", fakeCtx.ctx);
    assert.ok(
      fakeCtx.notifications.some(
        (n) =>
          n.type === "warning" && /No pi-troop waves found/.test(n.message),
      ),
    );
  });

  it("retries registerRoles on subagents:rpc:v1:ready and unsubscribes on session_shutdown", async () => {
    let attempts = 0;
    const fakePi = makeFakePi();
    const ext = createPiTroopExtension(
      makeBaseDeps({
        registerRoles: () => {
          attempts++;
          if (attempts === 1) {
            return {
              ok: false,
              error: new Error("pi-subagents not loaded yet"),
              dispose() {},
            };
          }
          return { ok: true, dispose() {} };
        },
      }),
    );
    ext(fakePi.pi);

    const fakeCtx = makeFakeCtx();
    await fakePi.events.get("session_start")!({}, fakeCtx.ctx);
    assert.equal(attempts, 1);

    fakePi.pi.events.emit(SUBAGENT_RPC_READY_EVENT, {});
    assert.equal(attempts, 2);

    await fakePi.events.get("session_shutdown")!({}, fakeCtx.ctx);
    assert.equal(
      fakePi.busListeners.get(SUBAGENT_RPC_READY_EVENT)?.size ?? 0,
      0,
    );
  });

  it("retries session_start reconciliation cleanly on transient no_active_session RPC errors", async () => {
    let openCalls = 0;
    const fakeCtrl = makeFakeController(makeSnapshot());
    const fakePi = makeFakePi();
    const ext = createPiTroopExtension(
      makeBaseDeps({
        sessionStartRetryDelaysMs: [10, 20],
        openActive: async () => {
          openCalls++;
          if (openCalls === 1) {
            const err = new Error("no active extension context for subagent rpc");
            (err as { code?: string }).code = "no_active_session";
            throw err;
          }
          return fakeCtrl.ctrl;
        },
      }),
    );
    ext(fakePi.pi);

    const fakeCtx = makeFakeCtx();
    await fakePi.events.get("session_start")!({}, fakeCtx.ctx);
    assert.equal(openCalls, 1);
    assert.equal(
      fakeCtx.notifications.some((n) => n.type === "error"),
      false,
    );

    await new Promise((r) => setTimeout(r, 40));
    assert.equal(openCalls, 2);
    assert.ok(fakeCtx.widgets.length >= 1);
  });

  it("supports /troop models interactive model picker and headless fallback", async () => {
    const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pi-troop-cfg-repo-"));
    try {
      const userConfigOpts = {
        env: { PI_TROOP_GLOBAL_CONFIG: process.env.PI_TROOP_GLOBAL_CONFIG },
      };
      saveGlobalConfig({ models: { default: "openai/gpt-5:medium" } }, userConfigOpts);

      const fakePi = makeFakePi();
      const ext = createPiTroopExtension(
        makeBaseDeps({
          resolveRepoRoot: () => repoRoot,
          userConfigOpts,
        }),
      );
      ext(fakePi.pi);
      const cmd = fakePi.commands.get("troop")!;

      // Non-interactive (!hasUI) /troop models falls back to showing effective config
      const headlessCfgCtx = makeFakeCtx({ hasUI: false, cwd: repoRoot });
      await cmd.handler("models", headlessCfgCtx.ctx);
      assert.ok(
        headlessCfgCtx.notifications.some((n) =>
          /requires a TUI session/i.test(n.message),
        ),
      );

      // Interactive /troop models picker: pick model from modelRegistry, test cancel, invalid custom input, inherit clear, show, reset
      const wizardCtx = makeFakeCtx({
        cwd: repoRoot,
        availableModels: [{ provider: "anthropic", id: "claude-sonnet-4" }],
        selects: [
          "Worker model: inherit default (openai/gpt-5:medium)",
          "anthropic/claude-sonnet-4",
          "Scout model: inherit default (openai/gpt-5:medium)",
          "Cancel",
          "Scout model: inherit default (openai/gpt-5:medium)",
          "Custom provider/model[:thinking]...",
          "Worker model: anthropic/claude-sonnet-4",
          "Inherit (clear override)",
          "Show effective config",
          "Reset config",
          "Done",
        ],
        inputs: ["inherit:high"],
        confirms: [true],
      });
      await cmd.handler("models", wizardCtx.ctx);
      assert.deepEqual(loadGlobalConfig(userConfigOpts), {});
      assert.ok(
        wizardCtx.notifications.some((n) =>
          /anthropic\/claude-sonnet-4/.test(n.message),
        ),
      );
      assert.ok(
        wizardCtx.notifications.some(
          (n) => n.type === "error" && /cannot attach ":high" to "inherit"/.test(n.message),
        ),
      );
      assert.ok(
        wizardCtx.notifications.some((n) => /Cleared worker\.model/.test(n.message)),
      );
    } finally {
      fs.rmSync(repoRoot, { recursive: true, force: true });
    }
  });

  it("notifies once on legacy config warnings via loadEffectiveConfigWithWarnings and deduplicates per ctx", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-troop-warn-"));
    try {
      const globalPath = path.join(tmp, "troop.json");
      fs.writeFileSync(
        globalPath,
        JSON.stringify({
          profile: "thorough",
          roleModels: { "troop-worker": { model: "openai/gpt-5:high" } },
        }),
        "utf8",
      );
      const fakeCtx = makeFakeCtx({ hasUI: true });
      const opts = { env: { PI_TROOP_GLOBAL_CONFIG: globalPath } };
      const eff = loadEffectiveConfigWithWarnings(fakeCtx.ctx, opts);
      // Calling a second time on the same ctx deduplicates the warning toast
      loadEffectiveConfigWithWarnings(fakeCtx.ctx, opts);
      assert.equal(eff.config.roleModels?.["troop-worker"]?.model, "openai/gpt-5");
      assert.equal(eff.config.roleModels?.["troop-worker"]?.thinking, "high");
      assert.ok(eff.warnings.length >= 2);
      assert.equal(
        fakeCtx.notifications.filter((n) => n.type === "warning").length,
        1,
      );
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("lifecycle & widget regressions: cherry-pick/branch/failed apply, undo warm bar, and in-flight terminal cancellation", async () => {
    const fakePi = makeFakePi();
    const fakeCtx = makeFakeCtx();
    const refreshed: Array<TroopStatusSnapshotLike | null> = [];
    const coord = new TroopLifecycleCoordinator({
      pi: fakePi.pi,
      refreshWidget: (_ctx, snap) => refreshed.push(snap),
    });

    // Cherry-pick landing
    const cpSnap = makeSnapshot({ run: makeRun({ status: "completed" }) });
    const cpCtrl = makeFakeController(cpSnap).ctrl;
    cpCtrl.apply = async () => ({
      ok: true,
      mode: "auto",
      strategyUsed: "cherry-pick",
      targetBranch: "main",
      preApplyHeadSha: "11111111",
      appliedHeadSha: "33333333",
    });
    const cpLanding = await coord.handleTerminal(cpCtrl, cpSnap, fakeCtx.ctx);
    assert.equal(cpLanding?.status, "applied");
    assert.equal(cpLanding?.strategyUsed, "cherry-pick");

    // In-flight terminal cancelled by beginNewRun
    coord.beginNewRun("run-next");
    let resolveApply!: (val: {
      ok: boolean;
      mode: "auto";
      strategyUsed: "ff";
      targetBranch: string;
    }) => void;
    const slowSnap = makeSnapshot({
      run: makeRun({ id: "run-slow", status: "completed" }),
    });
    const slowCtrl = makeFakeController(slowSnap).ctrl;
    slowCtrl.apply = () =>
      new Promise((resolve) => {
        resolveApply = resolve;
      });

    const slowPromise = coord.handleTerminal(slowCtrl, slowSnap, fakeCtx.ctx);
    coord.clearWarmState(); // bumps generation
    resolveApply({
      ok: true,
      mode: "auto",
      strategyUsed: "ff",
      targetBranch: "main",
    });
    const staleResult = await slowPromise;
    assert.equal(staleResult, undefined);
  });
});
