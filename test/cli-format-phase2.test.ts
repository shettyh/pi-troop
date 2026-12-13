import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  REMOVED_SUBCOMMAND_HINTS,
  TROOP_SUBCOMMAND_SPECS,
  formatAmendmentApplied,
  formatAmendmentDraft,
  formatAuditLogs,
  formatBlackboardEntries,
  formatFooterStatus,
  formatHelpText,
  formatPauseReasonMessage,
  formatProposalsList,
  formatStatusReport,
  formatTaskInspection,
  formatTroopStatus,
  formatWidgetLines,
  parseTroopCommand,
  type TroopStatusSnapshotLike,
} from "../src/cli-format.ts";
import { resolveRunConfig } from "../src/config.ts";
import type {
  ApplyAmendmentResult,
  ContractAmendmentDraft,
  ProposalSpliceDiagnostics,
  ProposedTask,
  SwarmRun,
  TaskInspection,
  TaskNode,
  TroopEvent,
} from "../src/types.ts";

function makeRun(overrides?: Partial<SwarmRun>): SwarmRun {
  return {
    schemaVersion: 1,
    id: "20261211-190000-def456",
    goal: "Migrate auth service",
    baseCommit: "1111111111111111111111111111111111111111",
    integrationBranch: "troop/20261211-190000-def456/integration",
    expectedIntegrationSha: "2222222222222222222222222222222222222222",
    contractVersion: 1,
    contractSha256: "abcdef1234567890abcdef1234567890",
    status: "running",
    createdAt: "2026-12-11T19:00:00Z",
    updatedAt: "2026-12-11T19:05:00Z",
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
    title: "Implement auth handler",
    description: "Auth handler implementation",
    dependsOn: [],
    ownedPaths: ["src/auth.ts"],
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

function makeAmendmentDraft(
  overrides?: Partial<ContractAmendmentDraft>,
): ContractAmendmentDraft {
  return {
    summary: "Add optional tenantId field to SessionContext",
    amendedContractsMarkdown: "# Contract v2\n\nexport interface SessionContext { userId: string; tenantId?: string; }\n",
    contractsUnifiedDiff: [
      "--- a/contracts.md",
      "+++ b/contracts.md",
      "@@ -1,3 +1,3 @@",
      "-# Contract v1",
      "-export interface SessionContext { userId: string; }",
      "+# Contract v2",
      "+export interface SessionContext { userId: string; tenantId?: string; }",
    ].join("\n"),
    reconciliationTasks: [
      {
        id: "t-recon-1",
        title: "Propagate tenantId in middleware",
        description: "Pass tenantId through request middleware",
        dependsOn: ["t0"],
        ownedPaths: ["src/middleware.ts"],
        acceptanceCriteria: ["Middleware forwards tenantId"],
      },
    ],
    staleTaskDispositions: [
      {
        taskId: "t2",
        action: "whitelist",
        rationale: "Touches only logger formatting; unaffected by SessionContext",
      },
      {
        taskId: "t3",
        action: "reset",
        rationale: "Constructs SessionContext directly and must handle tenantId",
      },
    ],
    ...overrides,
  };
}

describe("RFC-0004 minimal /troop command parsing & retired subcommands/flags", () => {
  it("parses /troop [--plan] goal shortcut and rejects retired flags with actionable hints", () => {
    assert.deepEqual(parseTroopCommand('"Split auth module"'), {
      kind: "goal",
      goal: "Split auth module",
      plan: false,
    });
    assert.deepEqual(parseTroopCommand('--plan "Split auth module"'), {
      kind: "goal",
      goal: "Split auth module",
      plan: true,
    });
    assert.deepEqual(parseTroopCommand('"Split auth module" --plan'), {
      kind: "goal",
      goal: "Split auth module",
      plan: true,
    });
    assert.deepEqual(parseTroopCommand("Refactor storage layer"), {
      kind: "goal",
      goal: "Refactor storage layer",
      plan: false,
    });

    for (const [flag, hint] of [
      ["--worker-mode rpc_detached", /--worker-mode was retired: worker execution mode is auto-selected/],
      ["--scout-thinking high", /--scout-thinking was retired/],
      ["--worker-thinking=low", /--worker-thinking was retired/],
      ["--verifier-thinking max", /--verifier-thinking was retired/],
      ["--max-spawns 40", /--max-spawns was retired: spawns are unlimited by default/],
      ["--force-swarm", /--force-swarm was retired/],
      ["--no-apply", /--no-apply was retired/],
      ["--profile fast", /--profile was retired/],
      ["--max-budget 5", /--max-budget was retired/],
    ] as const) {
      const res = parseTroopCommand(`"Refactor auth" ${flag}`);
      assert.equal(res.kind, "error", flag);
      if (res.kind === "error") assert.match(res.message, hint);
    }
  });

  it("returns a helpful parse error with RFC-0004 replacements for every legacy/removed subcommand", () => {
    const expectations: Record<string, RegExp> = {
      plan: /\/troop plan was removed\. Use \/troop --plan/,
      run: /\/troop run was removed\. Use \/troop "<goal>"/,
      approve: /\/troop approve was removed.*troop_dispatch/,
      apply: /\/troop apply was removed.*troop_control/,
      pause: /\/troop pause was removed.*troop_control/,
      resume: /\/troop resume was removed.*troop_control/,
      abort: /\/troop abort was removed\. Use \/troop stop/,
      clean: /\/troop clean was removed\. Use \/troop stop --force/,
      "add-task --title x --paths a": /\/troop add-task was removed.*troop_update/,
      fail: /\/troop fail was removed\. Use \/troop stop/,
      review: /\/troop review was removed.*troop_dispatch/,
      "inspect t1": /\/troop inspect was removed\. Use \/troop status/,
      "logs 50": /\/troop logs was removed\. Use \/troop status --logs/,
      "retry t1": /\/troop retry was removed.*troop_update/,
      "skip t1 --unblock-dependents": /\/troop skip was removed.*troop_update/,
      "proposals approve p1": /\/troop proposals was removed.*troop_update/,
      "amend --manual": /\/troop amend was removed.*troop_update/,
      diagnose: /\/troop diagnose was removed.*troop_inspect \+ troop_update/,
      "steer t1 use the new API": /\/troop steer was removed.*troop_update/,
    };
    for (const [input, re] of Object.entries(expectations)) {
      const res = parseTroopCommand(input);
      assert.equal(res.kind, "error", input);
      if (res.kind === "error") assert.match(res.message, re, input);
    }
    assert.deepEqual(
      Object.keys(REMOVED_SUBCOMMAND_HINTS).sort(),
      [
        "abort",
        "add-task",
        "amend",
        "apply",
        "approve",
        "clean",
        "diagnose",
        "fail",
        "inspect",
        "logs",
        "pause",
        "plan",
        "proposals",
        "resume",
        "retry",
        "review",
        "run",
        "skip",
        "steer",
      ],
    );
    // A quoted goal that happens to be a removed verb still parses as a goal shortcut.
    assert.deepEqual(parseTroopCommand('"review"'), {
      kind: "goal",
      goal: "review",
      plan: false,
    });
  });

  it("documents the minimal slash commands and 5 orchestrator tools in compact help", () => {
    const help = formatHelpText();
    for (const name of ["status", "diff", "undo", "stop", "configure", "help"]) {
      assert.ok(TROOP_SUBCOMMAND_SPECS.some((s) => s.name === name));
    }
    for (const tool of [
      "troop_scout",
      "troop_dispatch",
      "troop_update",
      "troop_inspect",
      "troop_control",
    ]) {
      assert.match(help, new RegExp(tool));
    }
    assert.match(help, /\/troop \[--plan\] "<goal>"/);
    assert.match(help, /\/troop status \[taskRef\] \[--logs \[limit\]\]/);
    assert.doesNotMatch(help, /\/troop approve|\/troop resume|\/troop apply/);
  });
});

describe("Phase 2 status, widget, and pause reason formatters", () => {
  it("keeps formatTroopStatus aliased to formatStatusReport and handles absent optional counts cleanly", () => {
    assert.equal(formatTroopStatus, formatStatusReport);

    const snap = makeSnapshot(); // pendingProposalsCount & pendingContractBlockersCount omitted
    const status = formatTroopStatus(snap);
    assert.match(status, /Policy: human_gate \| Workers: delegation/);
    assert.doesNotMatch(status, /pending proposal/);
    assert.doesNotMatch(status, /contract blocker/);
    assert.doesNotMatch(status, /\/troop steer/);
    assert.doesNotMatch(status, /Attention:/);

    const widget = formatWidgetLines(snap);
    assert.equal(widget.length, 3);
    assert.doesNotMatch(widget.join("\n"), /proposal/);
    assert.doesNotMatch(widget.join("\n"), /blocker/);
  });

  it("surfaces pendingProposalsCount, pendingContractBlockersCount, and bare /troop hints while running", () => {
    const rpcRun = makeRun({
      config: resolveRunConfig({
        maxBudgetUsd: 5,
        maxTotalSpawns: 20,
        proposalPolicy: "auto_admit",
        workerExecutionMode: "rpc_detached",
      }),
    });
    const snap = makeSnapshot({
      run: rpcRun,
      pendingProposalsCount: 2,
      pendingContractBlockersCount: 1,
    });

    const status = formatTroopStatus(snap);
    assert.match(status, /Policy: auto_admit \| Workers: rpc_detached/);
    assert.match(status, /2 pending proposals/);
    assert.match(status, /1 contract blocker/);
    assert.match(status, /Attention: 2 pending proposals \(troop_update\) \| 1 contract blocker \(troop_update\)/);
    assert.match(status, /troop_update \(review pending items\)/);
    assert.doesNotMatch(status, /\/troop steer/);

    const widget = formatWidgetLines(snap);
    assert.equal(widget.length, 4);
    assert.match(widget[0], /rpc_detached/);
    assert.match(widget[2], /2 proposals/);
    assert.match(widget[2], /1 blocker/);
    assert.match(widget[3], /1 contract blocker\(s\) · 2 proposal\(s\) — troop_update/);

    // Proposals only while running
    const propOnlyWidget = formatWidgetLines(
      makeSnapshot({ pendingProposalsCount: 1, pendingContractBlockersCount: 0 }),
    );
    assert.equal(propOnlyWidget.length, 4);
    assert.match(propOnlyWidget[2], /1 proposal\b/);
    assert.match(propOnlyWidget[3], /1 pending proposal — troop_update/);

    // Blockers only while running
    const blockerOnlyWidget = formatWidgetLines(
      makeSnapshot({ pendingProposalsCount: 0, pendingContractBlockersCount: 2 }),
    );
    assert.equal(blockerOnlyWidget.length, 4);
    assert.match(blockerOnlyWidget[2], /2 blockers/);
    assert.match(blockerOnlyWidget[3], /2 contract blockers — troop_update/);
  });

  it("formats proposal_review (with co-occurring failed tasks), contract_amendment, and integrity_error pause guidance", () => {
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

    const propStatus = formatTroopStatus(propPausedSnap);
    assert.match(propStatus, /paused \(proposal_review\)/);
    assert.match(propStatus, /Pause:.*proposal_review.*2 pending proposals.*1 failed task/);
    assert.match(propStatus, /Attention: 2 pending proposals \(troop_update\) \| 1 failed task/);
    assert.match(propStatus, /troop_update \(remediate\/resume\)/);

    const propWidget = formatWidgetLines(propPausedSnap);
    assert.equal(propWidget.length, 4);
    assert.match(propWidget[3], /paused \(proposal_review\)/);
    assert.match(propWidget[3], /troop_update/);

    const amendPausedSnap = makeSnapshot({
      run: makeRun({ status: "paused", pauseReason: "contract_amendment" }),
      activeWorkers: 0,
      mergeQueueDepth: 0,
      pendingContractBlockersCount: 1,
    });

    const amendStatus = formatTroopStatus(amendPausedSnap);
    assert.match(amendStatus, /paused \(contract_amendment\)/);
    assert.match(amendStatus, /Pause:.*contract_amendment.*1 contract blocker.*troop_update/);
    assert.match(amendStatus, /troop_update \(remediate\/resume\)/);

    const amendWidget = formatWidgetLines(amendPausedSnap);
    assert.equal(amendWidget.length, 4);
    assert.match(amendWidget[3], /paused \(contract_amendment\)/);
    assert.match(amendWidget[3], /troop_update/);

    // Direct formatPauseReasonMessage coverage including integrity_error
    assert.match(
      formatPauseReasonMessage("proposal_review"),
      /paused \(proposal_review\).*troop_update/,
    );
    assert.match(
      formatPauseReasonMessage("contract_amendment"),
      /paused \(contract_amendment\).*troop_update/,
    );
    assert.match(
      formatPauseReasonMessage("spawn_ceiling"),
      /paused \(spawn_ceiling\).*unlimited by default/,
    );
    assert.match(
      formatPauseReasonMessage("integrity_error"),
      /paused \(integrity_error\).*CAS mismatch.*\/troop diff.*\/troop status --logs.*\/troop stop/,
    );
    const integritySnap = makeSnapshot({
      run: makeRun({ status: "paused", pauseReason: "integrity_error" }),
      activeWorkers: 0,
    });
    const integrityStatus = formatTroopStatus(integritySnap);
    assert.match(integrityStatus, /Next: \/troop diff  \|  \/troop status --logs  \|  \/troop stop/);
    assert.doesNotMatch(integrityStatus, /Next:.*resume/);
    assert.match(
      formatPauseReasonMessage(undefined),
      /paused \(user\)/,
    );
  });

  it("formats contract_review draftTaskCount and unreported cost (Budget: n/a) in status and widget", () => {
    const snap = makeSnapshot({
      run: makeRun({
        status: "contract_review",
        contractVersion: 0,
        budget: {
          spawnsUsed: 1,
          inputTokens: 70_000,
          outputTokens: 3_200,
          estimatedCostUsd: 0,
        },
        config: resolveRunConfig({ maxBudgetUsd: 5, maxTotalSpawns: 20 }),
      }),
      tasks: [],
      draftTaskCount: 6,
      activeWorkers: 0,
      mergeQueueDepth: 0,
    });

    const status = formatTroopStatus(snap);
    assert.match(status, /Budget: n\/a \/ \$5\.00/);
    assert.match(status, /Draft: 6 task\(s\) awaiting review/);
    assert.match(status, /Next: \/troop stop/);

    const widget = formatWidgetLines(snap);
    assert.match(widget[2], /budget: n\/a/);
  });

  it("groups tasks by optional phase label in formatStatusReport and formats blackboard entries", () => {
    const phasedSnap = makeSnapshot({
      tasks: [
        makeTask({ id: "types", title: "Shared types", phase: "Phase 1: Core", status: "integrated" }),
        makeTask({ id: "adapter-a", title: "Adapter A", phase: "Phase 2: Adapters", status: "running" }),
        makeTask({ id: "adapter-b", title: "Adapter B", phase: "Phase 2: Adapters", status: "pending" }),
      ],
    });
    const out = formatStatusReport(phasedSnap);
    assert.match(out, /Phase: Phase 1: Core \(1\/1\)/);
    assert.match(out, /Phase: Phase 2: Adapters \(0\/2\)/);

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
    assert.match(bbText, /\[interface_note\/committed\] types \(19:01:00\): Exported AuthResult type \| paths: src\/types\.ts/);
  });
});

describe("Phase 2 pure formatters: proposals list & amendment draft/applied/editor", () => {
  it("formats empty, pending (with spliceable/non-spliceable/missing diagnostics), approved, and rejected proposals", () => {
    assert.equal(formatProposalsList([]), "No task proposals found.");

    const diagnostics: ProposalSpliceDiagnostics[] = [
      {
        proposal: makeProposal({
          id: "prop-1",
          blocks: ["t3", "t4", "t99"],
        }),
        spliceableBlocks: ["t3"],
        nonSpliceableBlocks: [
          { taskId: "t4", status: "running", leaseHeld: true },
          { taskId: "t2", status: "integrated", leaseHeld: false },
        ],
        missingBlocks: ["t99"],
      },
      {
        proposal: makeProposal({
          id: "prop-2",
          status: "approved",
          admittedTaskId: "t5",
          blocks: undefined,
        }),
        spliceableBlocks: [],
        nonSpliceableBlocks: [],
      },
      {
        proposal: makeProposal({
          id: "prop-3",
          status: "rejected",
          rejectionReason: "Protected path overlap: .github/ci.yml",
          blocks: undefined,
        }),
        spliceableBlocks: [],
        nonSpliceableBlocks: [],
      },
      {
        proposal: makeProposal({
          id: "prop-4",
          status: "discarded",
          rejectionReason: "Attempt failed",
          blocks: undefined,
        }),
        spliceableBlocks: [],
        nonSpliceableBlocks: [],
      },
    ];

    const out = formatProposalsList(diagnostics);
    assert.match(out, /Task proposals \(4 total, 1 pending\):/);
    assert.match(out, /prop-1 \[pending\] Update legacy call site \(by t1#1\)/);
    assert.match(out, /Spliceable blocks \(held\): t3/);
    assert.match(
      out,
      /\[WARNING\] Non-spliceable blocks: t4 \(running, leased\), t2 \(integrated\)/,
    );
    assert.match(out, /\[WARNING\] Missing block targets: t99/);
    assert.match(out, /prop-2 \[approved\].*-> task t5/);
    assert.match(
      out,
      /Rejection reason: Protected path overlap: \.github\/ci\.yml/,
    );
    assert.match(out, /Discard reason: Attempt failed/);
    assert.match(out, /Actions: ask Pi to approve\/reject pending proposals via troop_update/);

    // No Actions footer when zero pending proposals
    const resolvedOnly = formatProposalsList([diagnostics[1]]);
    assert.match(resolvedOnly, /1 total, 0 pending/);
    assert.doesNotMatch(resolvedOnly, /Actions:/);
  });

  it("formats contract amendment drafts with diff, reconciliation tasks, and stale task dispositions", () => {
    const draft = makeAmendmentDraft();
    const out = formatAmendmentDraft(draft, ["t2", "t3", "t4"]);

    assert.match(out, /Contract Amendment Draft/);
    assert.match(out, /Summary: Add optional tenantId field to SessionContext/);
    assert.match(out, /Contract diff:/);
    assert.match(out, /\+# Contract v2/);
    assert.match(out, /Reconciliation tasks \(1\):/);
    assert.match(out, /t-recon-1: Propagate tenantId in middleware \(deps: t0\) -> src\/middleware\.ts/);
    assert.match(out, /Stale in-progress tasks \(3\):/);
    assert.match(out, /t2: \[whitelist\] Touches only logger formatting/);
    assert.match(out, /t3: \[reset\] Constructs SessionContext directly/);
    // t4 wasn't in staleTaskDispositions -> fail-safe reset default
    assert.match(out, /t4: \[reset \(default\)\]/);

    // Empty reconciliation tasks & empty stale tasks
    const minimal = formatAmendmentDraft(
      makeAmendmentDraft({
        contractsUnifiedDiff: undefined,
        reconciliationTasks: [],
        staleTaskDispositions: [],
      }),
      [],
    );
    assert.match(minimal, /Reconciliation tasks: \(none\)/);
    assert.match(minimal, /Stale in-progress tasks: \(none\)/);
    assert.doesNotMatch(minimal, /Contract diff:/);

    // Huge diff is truncated gracefully
    const hugeDiffDraft = makeAmendmentDraft({
      contractsUnifiedDiff: `+${"x".repeat(9000)}`,
    });
    assert.match(
      formatAmendmentDraft(hugeDiffDraft, []),
      /\.\.\. \[diff truncated\]/,
    );
  });

  it("formats ApplyAmendmentResult summary cleanly", () => {
    const result: ApplyAmendmentResult = {
      run: makeRun({ contractVersion: 2, contractSha256: "9988776655443322" }),
      addedTasks: [
        makeTask({
          id: "t-recon-1",
          title: "Propagate tenantId",
          status: "pending",
        }),
      ],
      whitelistedTaskIds: ["t2"],
      resetTaskIds: ["t3", "t4"],
      resolvedBlockersCount: 2,
    };

    const out = formatAmendmentApplied(result);
    assert.match(out, /Contract v2 \(99887766\)/);
    assert.match(out, /Resolved contract blockers: 2/);
    assert.match(out, /Added reconciliation tasks \(1\): t-recon-1 \(Propagate tenantId\)/);
    assert.match(out, /Whitelisted stale tasks \(1\): t2/);
    assert.match(out, /Reset stale tasks \(2\): t3, t4/);
    assert.match(
      out,
      /Next: \/troop status  \|  troop_control\(action="resume"\) or troop_update\(resume: true\)/,
    );

    const emptyResult: ApplyAmendmentResult = {
      run: makeRun({ contractVersion: 3, contractSha256: "11223344" }),
      addedTasks: [],
      whitelistedTaskIds: [],
      resetTaskIds: [],
      resolvedBlockersCount: 0,
    };
    const emptyOut = formatAmendmentApplied(emptyResult);
    assert.match(emptyOut, /Added reconciliation tasks \(0\): \(none\)/);
    assert.match(emptyOut, /Whitelisted stale tasks \(0\): \(none\)/);
    assert.match(emptyOut, /Reset stale tasks \(0\): \(none\)/);
  });
});

describe("Observability CLI parsers & formatters (status [taskRef] [--logs], live widget, footer pill)", () => {
  it("parses /troop status [taskRef] [--logs [limit]] and documents minimal commands in help", () => {
    assert.deepEqual(parseTroopCommand("status"), { kind: "status" });
    assert.deepEqual(parseTroopCommand("status t0-rust-ffi"), {
      kind: "status",
      taskId: "t0-rust-ffi",
    });
    assert.equal(parseTroopCommand("status t1 t2").kind, "error");
    assert.equal(parseTroopCommand("status --flag").kind, "error");
    assert.equal(parseTroopCommand("status t1 --logs").kind, "error");

    assert.deepEqual(parseTroopCommand("status --logs"), {
      kind: "status",
      logs: true,
    });
    assert.deepEqual(parseTroopCommand("status --logs 50"), {
      kind: "status",
      logs: true,
      limit: 50,
    });
    assert.deepEqual(parseTroopCommand("status --logs=999"), {
      kind: "status",
      logs: true,
      limit: 200,
    });
    assert.equal(parseTroopCommand("status --logs=0").kind, "error");
    assert.equal(parseTroopCommand("status --logs=-5").kind, "error");
    assert.equal(parseTroopCommand("status --logs=abc").kind, "error");
    assert.equal(parseTroopCommand("status --logs 10 20").kind, "error");

    const allNames = TROOP_SUBCOMMAND_SPECS.map((s) => s.name);
    assert.ok(allNames.includes("status"));
    assert.ok(!allNames.includes("inspect"));
    assert.ok(!allNames.includes("logs"));

    const help = formatHelpText();
    assert.match(help, /\/troop status \[taskRef\] \[--logs \[limit\]\]/);
  });

  it("formats setup_required pause guidance, compact status paths, live worker activity, diagnostic summary, and footer pill", () => {
    const setupMsg = formatPauseReasonMessage("setup_required");
    assert.match(
      setupMsg,
      /paused \(setup_required\).*worktreeSetupCommand.*troop_control\(action="resume"\)/,
    );

    const nowMs = Date.parse("2026-12-11T19:07:14Z");
    const runningSnap = makeSnapshot({
      tasks: [
        makeTask({
          id: "t0",
          title: "Schema",
          status: "integrated",
          ownedPaths: [
            "src/a.ts",
            "src/b.ts",
            "src/c.ts",
            "src/d.ts",
            "src/e.ts",
          ],
        }),
        makeTask({
          id: "t1-rust-ffi",
          title: "Rust FFI",
          status: "running",
          leaseHeld: true,
          ownedPaths: ["rust/ffi/a.rs", "rust/ffi/b.rs", "rust/ffi/c.rs"],
        }),
        makeTask({
          id: "t2-schema",
          title: "Verify Schema",
          status: "verifying",
          leaseHeld: true,
          ownedPaths: ["src/schema.ts"],
        }),
      ],
      activeWorkers: 1,
      activeVerifyingTaskId: "t2-schema",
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
    });

    // Compact /troop status truncates >2 ownedPaths, shows live activity, and includes inspect/logs hint
    const status = formatStatusReport(runningSnap, nowMs);
    assert.match(status, /src\/a\.ts, src\/b\.ts \(\+3 more\)/);
    assert.doesNotMatch(status, /src\/e\.ts/);
    assert.match(status, /rust\/ffi\/a\.rs, rust\/ffi\/b\.rs \(\+1 more\)/);
    assert.match(status, /active 2m14s: bash: cargo build --release/);
    assert.match(status, /\/troop status <taskId>/);
    assert.match(status, /\/troop status --logs/);

    // Live widget includes verifying line and active worker line with elapsed time & currentAction
    const widget = formatWidgetLines(runningSnap, nowMs);
    assert.ok(widget.some((l) => /✓ verifying t2-schema/.test(l)));
    assert.ok(
      widget.some((l) =>
        /▶ t1-rust-ffi \(2m14s\) bash: cargo build --release/.test(l),
      ),
    );

    // Stalled worker tag & >4 active worker cap in widget
    const manyActiveSnap = makeSnapshot({
      tasks: [
        makeTask({ id: "t1", status: "running" }),
        makeTask({ id: "t2", status: "running" }),
        makeTask({ id: "t3", status: "running" }),
        makeTask({ id: "t4", status: "running" }),
        makeTask({ id: "t5", status: "running" }),
      ],
      activeWorkers: 5,
      activeWorkerActivities: {
        t1: {
          taskId: "t1",
          attempt: 1,
          startedAt: "2026-12-11T19:05:00Z",
          lastActivityAt: "2026-12-11T19:05:01Z",
          currentAction: "bash: gradle assembleDebug",
          stalled: true,
        },
        t2: {
          taskId: "t2",
          attempt: 1,
          startedAt: "2026-12-11T19:06:00Z",
          lastActivityAt: "2026-12-11T19:07:00Z",
          currentAction: "edit src/two.ts",
        },
        t3: {
          taskId: "t3",
          attempt: 1,
          startedAt: "2026-12-11T19:06:30Z",
          lastActivityAt: "2026-12-11T19:07:00Z",
          currentAction: "edit src/three.ts",
        },
        t4: {
          taskId: "t4",
          attempt: 1,
          startedAt: "2026-12-11T19:06:40Z",
          lastActivityAt: "2026-12-11T19:07:00Z",
          currentAction: "edit src/four.ts",
        },
        t5: {
          taskId: "t5",
          attempt: 1,
          startedAt: "2026-12-11T19:06:50Z",
          lastActivityAt: "2026-12-11T19:07:00Z",
          currentAction: "edit src/five.ts",
        },
      },
    });
    const manyWidget = formatWidgetLines(manyActiveSnap, nowMs);
    assert.ok(manyWidget.some((l) => /\[stalled\?\]/.test(l)));
    assert.ok(manyWidget.some((l) => /\(\+2 more active\)/.test(l)));

    // Paused (setup_required) with long (~290 char) lastDiagnostic preserves recovery command in status & logs, truncates in widget
    const longSetupDiag =
      'Dependency isolation trap: task "t1" owns manifest "sync-server/package-lock.json" while existing repo node_modules requires isolated setup; configure worktreeSetupCommand via /troop resume --worktree-setup "npm --prefix sync-server ci" or /troop configure set worktreeSetupCommand "npm --prefix sync-server ci" --project.';
    const setupPausedSnap = makeSnapshot({
      run: makeRun({ status: "paused", pauseReason: "setup_required" }),
      tasks: [makeTask({ id: "t1", status: "failed" })],
      activeWorkers: 0,
      lastDiagnostic: longSetupDiag,
    });
    const setupStatus = formatStatusReport(setupPausedSnap, nowMs);
    assert.match(setupStatus, /Diagnostic: Dependency isolation trap/);
    assert.match(setupStatus, /worktreeSetupCommand/);

    const setupWidget = formatWidgetLines(setupPausedSnap, nowMs);
    assert.ok(setupWidget.some((l) => /paused \(setup_required\)/.test(l)));
    assert.ok(setupWidget.some((l) => /diag: Dependency isolation trap/.test(l)));
    assert.ok(
      setupWidget.some((l) =>
        /Run \/troop status t1 or \/troop status --logs for details/.test(l),
      ),
    );

    // Footer status pill across all lifecycle states
    assert.equal(formatFooterStatus(null), undefined);
    assert.equal(
      formatFooterStatus(runningSnap),
      "troop: running 1/3 (1 active, verifying t2-schema)",
    );
    assert.equal(
      formatFooterStatus(
        makeSnapshot({
          tasks: [
            makeTask({ id: "t0", status: "integrated" }),
            makeTask({ id: "t1", status: "running" }),
            makeTask({ id: "t2", status: "running" }),
          ],
          activeWorkers: 2,
        }),
      ),
      "troop: running 1/3 (2 active)",
    );
    assert.equal(
      formatFooterStatus(setupPausedSnap),
      "troop: paused (setup_required)",
    );
    assert.equal(
      formatFooterStatus(
        makeSnapshot({
          run: makeRun({ status: "completed" }),
          tasks: [
            makeTask({ id: "t0", status: "integrated" }),
            makeTask({ id: "t1", status: "integrated" }),
          ],
          activeWorkers: 0,
        }),
      ),
      "troop: completed 2/2",
    );
    assert.equal(
      formatFooterStatus(
        makeSnapshot({
          run: makeRun({ status: "contract_review" }),
          tasks: [],
          draftTaskCount: 5,
          activeWorkers: 0,
        }),
      ),
      "troop: contract_review (5 tasks)",
    );
  });

  it("formats full untruncated /troop inspect output and /troop logs audit trail", () => {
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

    // Audit logs formatting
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
        timestamp: "2026-12-11T19:04:00.000Z",
        runId: "r1",
        type: "error",
        scope: "worktree_setup",
        taskId: "t2",
        message:
          'Dependency isolation trap for sync-server/package-lock.json while repo node_modules exists; recover by running /troop resume --worktree-setup "npm --prefix sync-server ci"',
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
    assert.match(logsOut, /Recent audit logs \(r1\) \(6 events\):/);
    assert.match(logsOut, /19:00:05 run_created — goal="Add sync server"/);
    assert.match(logsOut, /19:01:12 task_status_changed \[t1\] — running -> verifying/);
    assert.match(logsOut, /19:02:00 verify_command_finished \[t1\] — per_merge exit=0 \(4s\) `npm test`/);
    assert.match(logsOut, /19:03:00 stall_detected \[t2\] — troop-worker quiet 300s/);
    assert.match(
      logsOut,
      /19:04:00 error \[t2\] — \[worktree_setup\].*\/troop resume --worktree-setup "npm --prefix sync-server ci"/,
    );
    assert.match(
      logsOut,
      /19:05:00 future_custom_event \[t2\] — Forward-compatible event payload/,
    );
  });
});
