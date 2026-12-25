import { isFailureOutcome } from "../dag.ts";
import {
  formatReviewLensesForPrompt,
  parseDiffReviewMetrics,
} from "../review-policy.ts";
import type {
  BlackboardEntry,
  ProposedTask,
  ReviewLens,
  SwarmRun,
  TaskAttempt,
  TaskNode,
  VerifierVerdict,
  WorkerRetryContext,
} from "../types.ts";

const MAX_PROMPT_BLACKBOARD_ENTRIES = 20;
const MAX_PROMPT_DIFF_CHARS = 64_000;
const MAX_PROMPT_SNIPPET_CHARS = 8_000;
const MAX_PROPOSALS_PER_ATTEMPT = 4;
const MAX_VERIFY_SUMMARY_CHARS = 140;
const MAX_HANDOFF_NOTES_PER_TASK = 5;

const HANDOFF_BLACKBOARD_KINDS: ReadonlySet<BlackboardEntry["kind"]> = new Set([
  "interface_note",
  "decision",
  "discovery",
]);

export interface PassedVerifyCommandSummary {
  command: string;
  durationMs?: number;
  summary?: string;
}

function formatPassedVerifyCommandsSection(
  commands: readonly PassedVerifyCommandSummary[] | undefined,
): string | null {
  if (!commands || commands.length === 0) return null;
  const lines: string[] = [];
  for (const cmd of commands) {
    const trimmedCmd = cmd.command.trim();
    if (!trimmedCmd) continue;
    const durationPart =
      cmd.durationMs !== undefined ? ` (${Math.round(cmd.durationMs)}ms)` : "";
    const rawSummary = cmd.summary?.replace(/\s+/g, " ").trim();
    const summaryPart = rawSummary
      ? ` — ${
          rawSummary.length > MAX_VERIFY_SUMMARY_CHARS
            ? `${rawSummary.slice(0, MAX_VERIFY_SUMMARY_CHARS - 3)}...`
            : rawSummary
        }`
      : "";
    lines.push(`- \`${trimmedCmd}\` — exit 0${durationPart}${summaryPart}`);
  }
  if (lines.length === 0) return null;
  return [
    "## Deterministic Verification Already Passed (Controller-Executed)",
    "The controller already executed these deterministic checks on this exact commit and all exited 0. Trust these passing results unless the diff genuinely misses required behavior or tests are clearly vacuous/broken:",
    ...lines,
  ].join("\n");
}

function buildUpstreamDependencyHandoffsSection(
  task: TaskNode,
  allTasks: readonly TaskNode[],
  blackboardEntries: readonly BlackboardEntry[],
): string | null {
  if (task.dependsOn.length === 0) return null;
  const depSet = new Set(task.dependsOn);
  const integratedDeps = allTasks.filter(
    (t) => depSet.has(t.id) && t.status === "integrated",
  );
  if (integratedDeps.length === 0) return null;

  const lines: string[] = [];
  for (const dep of integratedDeps) {
    const owned = dep.ownedPaths.map((p) => `\`${p}\``).join(", ");
    lines.push(`- **${dep.id}** — ${dep.title} | owned: ${owned}`);
    const notes = blackboardEntries
      .filter(
        (e) =>
          e.status === "committed" &&
          e.taskId === dep.id &&
          HANDOFF_BLACKBOARD_KINDS.has(e.kind),
      )
      .slice(-MAX_HANDOFF_NOTES_PER_TASK);
    for (const note of notes) {
      const pathsSuffix =
        note.paths && note.paths.length > 0
          ? ` [${note.paths.join(", ")}]`
          : "";
      lines.push(`  - (${note.kind}) ${note.summary}${pathsSuffix}`);
    }
  }
  return `## Upstream Dependency Handoffs\n${lines.join("\n")}`;
}

function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const omitted = text.length - maxChars;
  return `${text.slice(0, maxChars)}\n... [truncated ${omitted} chars]`;
}

function formatTaskSummaryLine(
  task: Pick<
    TaskNode,
    "id" | "title" | "status" | "ownedPaths" | "dependsOn"
  > &
    Partial<
      Pick<
        TaskNode,
        "leaseHeld" | "activeContractVersion" | "integratedContractVersion"
      >
    >,
  includeContractMeta = false,
): string {
  const deps = task.dependsOn.length > 0 ? task.dependsOn.join(", ") : "none";
  let metaSuffix = "";
  if (includeContractMeta) {
    const meta: string[] = [];
    if (task.leaseHeld) meta.push("leaseHeld");
    if (task.activeContractVersion !== undefined) {
      meta.push(`activeContract=v${task.activeContractVersion}`);
    }
    if (task.integratedContractVersion !== undefined) {
      meta.push(`integratedContract=v${task.integratedContractVersion}`);
    }
    if (meta.length > 0) metaSuffix = ` | ${meta.join(", ")}`;
  }
  return `- ${task.id} [${task.status}] "${task.title}" | owned: ${task.ownedPaths.join(", ")} | dependsOn: ${deps}${metaSuffix}`;
}

function formatBlackboardLines(
  entries: readonly BlackboardEntry[],
  includeStatus: boolean,
): string[] {
  return entries.map((e) => {
    const pathsSuffix =
      e.paths && e.paths.length > 0 ? ` [${e.paths.join(", ")}]` : "";
    const statusPrefix = includeStatus ? `[${e.status}] ` : "";
    return `- ${statusPrefix}(${e.kind}) ${e.taskId}: ${e.summary}${pathsSuffix}`;
  });
}

export type ResolvedRetryState =
  | { kind: "initial" }
  | { kind: "interrupted_only"; interruptedCount: number }
  | {
      kind: "contract_amended";
      interruptedCount: number;
      priorContractVersion: number;
      summary: string;
    }
  | {
      kind: "failed_attempt";
      attempt: TaskAttempt;
      interruptedCount: number;
    };

/**
 * Selects the relevant prior failure context for a worker retry, ignoring
 * intervening "interrupted" attempts and clearing stale pre-amendment failure
 * packets after "contract_blocked" or a bumped contractVersion.
 */
export function selectRetryFailureContext(
  task: Pick<TaskNode, "attempts">,
  currentContractVersion: number,
): ResolvedRetryState {
  if (!task.attempts || task.attempts.length === 0) {
    return { kind: "initial" };
  }

  let interruptedCount = 0;
  for (let i = task.attempts.length - 1; i >= 0; i--) {
    const attempt = task.attempts[i];
    if (attempt.outcome === "interrupted") {
      interruptedCount++;
      continue;
    }
    if (
      attempt.outcome === "contract_blocked" ||
      attempt.contractVersion < currentContractVersion
    ) {
      return {
        kind: "contract_amended",
        interruptedCount,
        priorContractVersion: attempt.contractVersion,
        summary: attempt.summary,
      };
    }
    if (isFailureOutcome(attempt.outcome)) {
      return {
        kind: "failed_attempt",
        attempt,
        interruptedCount,
      };
    }
    return { kind: "initial" };
  }

  return interruptedCount > 0
    ? { kind: "interrupted_only", interruptedCount }
    : { kind: "initial" };
}

export interface WorkerPromptInput {
  run: SwarmRun;
  task: TaskNode;
  contractsMarkdown: string;
  allTasks: readonly TaskNode[];
  blackboardEntries: readonly BlackboardEntry[];
  subdirPrefix?: string;
  retryContext?: WorkerRetryContext;
  contractAmendedNote?: string;
  steeringNotes?: readonly string[];
}

function formatVerdictForPrompt(verdict: VerifierVerdict): string {
  const lines: string[] = [];
  if (verdict.blockers.length > 0) {
    lines.push("Blockers:");
    for (const b of verdict.blockers) {
      const loc = b.line !== undefined ? `${b.path}:${b.line}` : b.path;
      lines.push(
        `- [${b.category}] \`${loc}\`: ${b.description}\n  Required fix: ${b.requiredFix}`,
      );
    }
  }
  if (verdict.escalation) {
    lines.push(
      `Escalation (${verdict.escalation.kind}): ${verdict.escalation.summary}`,
    );
  }
  if (verdict.nonBlockingNotes.length > 0) {
    lines.push("Non-blocking notes:");
    for (const note of verdict.nonBlockingNotes) {
      lines.push(`- ${note}`);
    }
  }
  return lines.join("\n");
}

function formatContractAmendmentSection(
  priorContractVersion: number | undefined,
  currentContractVersion: number,
  amendedNote: string | undefined,
  interruptedCount: number,
): string {
  const heading =
    priorContractVersion !== undefined &&
    priorContractVersion < currentContractVersion
      ? `## Contract Amendment Update (v${priorContractVersion} -> v${currentContractVersion})`
      : `## Contract Amendment Update (v${currentContractVersion})`;
  const body =
    amendedNote ??
    (priorContractVersion !== undefined
      ? `Prior attempt diagnostics from contract v${priorContractVersion} have been cleared. Follow the updated contracts.md (v${currentContractVersion}) cleanly from the reset worktree.`
      : `Follow the updated contracts.md (v${currentContractVersion}) cleanly from the reset worktree.`);
  const lines = [heading, body];
  if (interruptedCount > 0) {
    lines.push(
      `Note: ${interruptedCount} intervening attempt(s) were interrupted by reload/crash.`,
    );
  }
  return lines.join("\n");
}

function buildRetrySection(
  run: SwarmRun,
  task: TaskNode,
  retryContext: WorkerRetryContext | undefined,
  topLevelContractAmendedNote?: string,
): string | null {
  const amendedNote =
    topLevelContractAmendedNote?.trim() ||
    retryContext?.contractAmendedNote?.trim() ||
    undefined;

  let failedAttempt = retryContext?.lastFailedAttempt;
  let interruptedCount = retryContext?.interruptedCountSinceLastFailure ?? 0;

  if (
    failedAttempt &&
    (failedAttempt.outcome === "contract_blocked" ||
      failedAttempt.contractVersion < run.contractVersion)
  ) {
    return formatContractAmendmentSection(
      failedAttempt.contractVersion,
      run.contractVersion,
      amendedNote,
      interruptedCount,
    );
  }

  if (!failedAttempt) {
    const resolved = selectRetryFailureContext(task, run.contractVersion);
    if (resolved.kind === "initial") {
      return amendedNote
        ? formatContractAmendmentSection(
            undefined,
            run.contractVersion,
            amendedNote,
            0,
          )
        : null;
    }
    if (resolved.kind === "interrupted_only") {
      return amendedNote
        ? formatContractAmendmentSection(
            undefined,
            run.contractVersion,
            amendedNote,
            resolved.interruptedCount,
          )
        : `## Prior Attempt Interrupted\n${resolved.interruptedCount} prior attempt(s) were interrupted by reload/crash and rolled back cleanly. Start cleanly from the current worktree state.`;
    }
    if (resolved.kind === "contract_amended") {
      return formatContractAmendmentSection(
        resolved.priorContractVersion,
        run.contractVersion,
        amendedNote,
        resolved.interruptedCount,
      );
    }
    failedAttempt = resolved.attempt;
    interruptedCount = Math.max(interruptedCount, resolved.interruptedCount);
  }

  const lines: string[] = [
    `## Retry Failure Packet (Prior Attempt #${failedAttempt.attempt}: ${failedAttempt.outcome})`,
  ];

  if (interruptedCount > 0) {
    lines.push(
      `Note: ${interruptedCount} intervening attempt(s) were interrupted by reload/crash; the underlying failure packet from attempt #${failedAttempt.attempt} is preserved below.`,
    );
  }

  const attemptRef =
    retryContext?.attemptRef ??
    `refs/troop/${run.id}/attempts/${task.id}/${failedAttempt.attempt}`;

  switch (failedAttempt.outcome) {
    case "scope_violation": {
      if (retryContext?.inScopeRestored !== false) {
        lines.push(
          `Your valid in-scope edits from attempt #${failedAttempt.attempt} have already been pre-restored into this worktree (inspect with \`git status\` and \`git diff\`). Out-of-scope changes were stripped.`,
        );
      } else {
        lines.push(
          `The worktree was rolled back cleanly to the attempt base because automatic in-scope pre-restoration could not be applied cleanly.`,
        );
      }
      lines.push(
        `Pinned prior attempt ref (read-only inspection): \`${attemptRef}\``,
      );
      if (retryContext?.violatingPaths?.length) {
        lines.push(
          `Offending out-of-scope paths removed:\n${retryContext.violatingPaths.map((p) => `- \`${p}\``).join("\n")}`,
        );
      }
      if (failedAttempt.summary) {
        lines.push(
          `Diagnostic:\n${truncateText(failedAttempt.summary, MAX_PROMPT_SNIPPET_CHARS)}`,
        );
      }
      lines.push(
        `Complete the task strictly within your assigned ownedPaths (${task.ownedPaths.join(", ")}).`,
      );
      break;
    }

    case "rebase_conflict": {
      lines.push(
        `Your branch conflicted with the updated integration tip (\`${run.expectedIntegrationSha}\`). This worktree has been reset onto \`${run.expectedIntegrationSha}\` so you can re-apply and resolve your changes cleanly.`,
      );
      lines.push(
        `Pinned prior attempt ref (read-only inspection): \`${attemptRef}\``,
      );
      if (retryContext?.conflictingPaths?.length) {
        lines.push(
          `Conflicting paths:\n${retryContext.conflictingPaths.map((p) => `- \`${p}\``).join("\n")}`,
        );
      }
      const conflictText = retryContext?.conflictDiff ?? failedAttempt.summary;
      if (conflictText) {
        lines.push(
          `Conflict details / hunks:\n\`\`\`\n${truncateText(conflictText, MAX_PROMPT_SNIPPET_CHARS)}\n\`\`\``,
        );
      }
      break;
    }

    case "verify_cmd_failed": {
      lines.push(
        `Deterministic per-merge verification failed on your candidate merge commit. Your worktree branch is already positioned atop that candidate commit so you can reproduce and fix the failure directly.`,
      );
      if (retryContext?.failedCommand) {
        const codeText =
          retryContext.exitCode !== undefined
            ? ` (exit code ${retryContext.exitCode})`
            : "";
        lines.push(`Failing command: \`${retryContext.failedCommand}\`${codeText}`);
      }
      const cmdOutput = retryContext?.commandOutput ?? failedAttempt.summary;
      if (cmdOutput) {
        lines.push(
          `Command output:\n\`\`\`\n${truncateText(cmdOutput, MAX_PROMPT_SNIPPET_CHARS)}\n\`\`\``,
        );
      }
      if (retryContext?.dirtyPaths?.length) {
        lines.push(
          `Unexpected dirty paths left by verification:\n${retryContext.dirtyPaths.map((p) => `- \`${p}\``).join("\n")}`,
        );
      }
      break;
    }

    case "verifier_rejected": {
      lines.push(
        `The fresh-context verifier rejected your candidate merge commit. Your worktree branch is already positioned atop that candidate commit—fix every blocker below while staying strictly inside your ownedPaths.`,
      );
      if (failedAttempt.verdict) {
        lines.push(formatVerdictForPrompt(failedAttempt.verdict));
      } else if (failedAttempt.summary) {
        lines.push(
          `Verifier feedback:\n${truncateText(failedAttempt.summary, MAX_PROMPT_SNIPPET_CHARS)}`,
        );
      }
      if (retryContext?.diffSummary) {
        lines.push(
          `Diff summary against integration tip:\n\`\`\`\n${truncateText(retryContext.diffSummary, MAX_PROMPT_SNIPPET_CHARS)}\n\`\`\``,
        );
      }
      break;
    }

    case "worker_error": {
      lines.push(`Prior attempt failed during Step 0 snapshot/branch checks:`);
      lines.push(
        truncateText(
          failedAttempt.summary || "Empty diff or invalid git branch state.",
          MAX_PROMPT_SNIPPET_CHARS,
        ),
      );
      lines.push(
        `Ensure you stay on your assigned task branch, do not rewrite history prior to attempt base, and produce non-empty in-scope changes.`,
      );
      break;
    }
  }

  return lines.join("\n\n");
}

export function buildWorkerPrompt(input: WorkerPromptInput): string {
  const { run, task, contractsMarkdown, allTasks, blackboardEntries } = input;
  const subdirPrefix = input.subdirPrefix?.trim() ?? "";
  const sections: string[] = [];

  sections.push(
    `# Frozen Contract (v${run.contractVersion})\n${contractsMarkdown.trim()}`,
  );

  if (subdirPrefix.length > 0) {
    sections.push(
      `## Monorepo Subdirectory Guidance\n- Your working directory is the repository root.\n- All file edits and \`ownedPaths\` are repo-root-relative POSIX paths.\n- Run build/test verification commands inside \`${subdirPrefix}\`.`,
    );
  }

  const taskLines = [
    `## Assigned Task: ${task.id} — ${task.title}`,
    task.description.trim(),
    `### Owned Paths (Strict Scope)\n${task.ownedPaths.map((p) => `- \`${p}\``).join("\n")}`,
    `### Acceptance Criteria\n${task.acceptanceCriteria.map((c) => `- ${c}`).join("\n")}`,
  ];
  if (task.skipPerMergeVerify) {
    taskLines.push(
      `Note: \`skipPerMergeVerify\` is enabled for this task because downstream tasks repair cross-module callers before final verification.`,
    );
  }
  sections.push(taskLines.join("\n\n"));

  const upstreamHandoffsSection = buildUpstreamDependencyHandoffsSection(
    task,
    allTasks,
    blackboardEntries,
  );
  if (upstreamHandoffsSection) {
    sections.push(upstreamHandoffsSection);
  }

  const siblings = allTasks.filter((t) => t.id !== task.id);
  if (siblings.length > 0) {
    sections.push(
      `## Sibling Task Ownership Map (Do Not Edit Their Files)\n${siblings.map((t) => formatTaskSummaryLine(t)).join("\n")}`,
    );
  }

  const localVerifyCommands: string[] = [
    ...(task.verifyCommands ?? []),
    ...(task.skipPerMergeVerify ? [] : run.config.perMergeVerifyCommands),
  ];
  if (localVerifyCommands.length > 0) {
    const cmdLocation =
      subdirPrefix.length > 0 ? `\`${subdirPrefix}\`` : "the worktree root";
    sections.push(
      `## Local Pre-Verification (Run Before Exiting)\nRun these commands inside ${cmdLocation} and fix all failures before finishing:\n${localVerifyCommands.map((cmd) => `- \`${cmd}\``).join("\n")}`,
    );
  } else {
    sections.push(
      `## Local Pre-Verification\nNo per-merge verification commands are configured; still sanity-check your edits before finishing.`,
    );
  }

  const committedEntries = blackboardEntries
    .filter((e) => e.status === "committed")
    .slice(-MAX_PROMPT_BLACKBOARD_ENTRIES);
  if (committedEntries.length > 0) {
    sections.push(
      `## Committed Blackboard Notes\n${formatBlackboardLines(committedEntries, false).join("\n")}\n\nUse \`troop_blackboard_read\` for full updates and \`troop_blackboard_post\` to share discoveries, decisions, warnings, interface notes, or a \`contract_blocker\`.`,
    );
  } else {
    sections.push(
      `## Blackboard\nNo committed blackboard entries yet. Use \`troop_blackboard_read\` / \`troop_blackboard_post\` as needed.`,
    );
  }

  sections.push(
    `## Task Proposals (\`troop_propose_task\`)\n- If you uncover required follow-up work strictly outside your \`ownedPaths\` (e.g., hidden call sites or downstream adapters), call \`troop_propose_task\` instead of editing unowned files.\n- Rate limit: <= ${MAX_PROPOSALS_PER_ATTEMPT} proposals per attempt (run cap: ${run.config.maxProposedTasksPerRun}, max depth: ${run.config.maxProposalDepth}, policy: \`${run.config.proposalPolicy}\`).\n- Forbidden fields: \`verifyCommands\`, \`skipPerMergeVerify\`, and \`skipVerifier\` are forbidden on proposals (admitted tasks inherit frozen run verification settings).\n- \`blocks\` semantics: pass optional \`blocks: string[]\` only for existing sibling task IDs that must wait for the proposed task to integrate first. Targets in \`blocks\` are held upon worker completion and can only be spliced automatically when \`pending\` or unleased-\`ready\` (leased or terminal targets escalate for human review).`,
  );

  const retrySection = buildRetrySection(
    run,
    task,
    input.retryContext,
    input.contractAmendedNote,
  );
  if (retrySection) sections.push(retrySection);

  const steeringNotes = (input.steeringNotes ?? task.steeringNotes ?? [])
    .map((n) => n.trim())
    .filter((n) => n.length > 0);
  if (steeringNotes.length > 0) {
    sections.push(
      `## Operator Steering & Guidance (Follow Strictly)\nThe operator provided the following direct guidance for this task. Prioritize these instructions alongside the contract and acceptance criteria:\n${steeringNotes.map((n) => `- ${truncateText(n, MAX_PROMPT_SNIPPET_CHARS)}`).join("\n")}`,
    );
  }

  return sections.join("\n\n");
}

export interface VerifierPromptInput {
  run: SwarmRun;
  task: TaskNode;
  contractsMarkdown: string;
  allTasks: readonly TaskNode[];
  blackboardEntries: readonly BlackboardEntry[];
  diffText: string;
  subdirPrefix?: string;
  priorVerdict?: VerifierVerdict;
  schemaFeedback?: string;
  pendingProposals?: readonly ProposedTask[];
  reviewLenses?: readonly ReviewLens[];
  passedVerifyCommands?: readonly PassedVerifyCommandSummary[];
}

function formatProposalForVerifier(proposal: ProposedTask): string {
  const deps =
    proposal.dependsOn.length > 0 ? proposal.dependsOn.join(", ") : "none";
  const blocks =
    proposal.blocks && proposal.blocks.length > 0
      ? proposal.blocks.join(", ")
      : "none";
  return [
    `- **${proposal.id}**: "${proposal.title}"`,
    `  - ownedPaths: ${proposal.ownedPaths.join(", ")}`,
    `  - dependsOn: ${deps}`,
    `  - blocks: ${blocks}`,
    `  - rationale: ${proposal.rationale}`,
    `  - description: ${proposal.description}`,
    `  - acceptanceCriteria: ${proposal.acceptanceCriteria.join("; ")}`,
  ].join("\n");
}

export function buildVerifierPrompt(input: VerifierPromptInput): string {
  const { run, task, contractsMarkdown, allTasks, blackboardEntries, diffText } =
    input;
  const sections: string[] = [];

  sections.push(
    `# Frozen Contract (v${run.contractVersion})\n${contractsMarkdown.trim()}`,
  );

  const taskLines = [
    `## Task Under Review: ${task.id} — ${task.title}`,
    task.description.trim(),
    `### Owned Paths (Every Blocker Path MUST Match These)\n${task.ownedPaths.map((p) => `- \`${p}\``).join("\n")}`,
    `### Acceptance Criteria\n${task.acceptanceCriteria.map((c) => `- ${c}`).join("\n")}`,
    `### Flags\n- skipPerMergeVerify: ${Boolean(task.skipPerMergeVerify)}`,
  ];
  if (input.subdirPrefix?.trim()) {
    taskLines.push(`- subdirPrefix: \`${input.subdirPrefix}\``);
  }
  sections.push(taskLines.join("\n\n"));

  sections.push(
    `## Task DAG & Ownership Map\n${allTasks.map((t) => formatTaskSummaryLine(t)).join("\n")}`,
  );

  const visibleEntries = blackboardEntries
    .filter((e) => e.status !== "discarded")
    .slice(-MAX_PROMPT_BLACKBOARD_ENTRIES);
  if (visibleEntries.length > 0) {
    sections.push(
      `## Blackboard Entries\n${formatBlackboardLines(visibleEntries, true).join("\n")}`,
    );
  }

  const pendingProposals = (input.pendingProposals ?? []).filter(
    (p) => p.status === "pending",
  );
  if (pendingProposals.length > 0) {
    sections.push(
      `## Pending Task Proposals (Submitted by This Attempt)\nAudit these worker-submitted follow-up proposals alongside the diff. Verify they legitimately defer out-of-scope follow-up work rather than omitting required in-scope acceptance criteria (put proposal feedback in \`nonBlockingNotes\`, or cite an in-scope blocker if required in-scope work is missing):\n${pendingProposals.map(formatProposalForVerifier).join("\n")}`,
    );
  }

  if (input.priorVerdict) {
    sections.push(
      `## Prior VerifierVerdict (Check Resolution Without Flip-Flopping)\n${formatVerdictForPrompt(input.priorVerdict)}`,
    );
  }

  if (input.reviewLenses && input.reviewLenses.length > 0) {
    const lensSection = formatReviewLensesForPrompt(input.reviewLenses);
    if (lensSection) sections.push(lensSection);
  }

  const passedVerifySection = formatPassedVerifyCommandsSection(
    input.passedVerifyCommands,
  );
  if (passedVerifySection) {
    sections.push(passedVerifySection);
  }

  sections.push(
    `## Candidate Diff (expectedIntegrationSha..candidateCommitSha)\n\`\`\`diff\n${truncateText(diffText.trim(), MAX_PROMPT_DIFF_CHARS)}\n\`\`\``,
  );

  if (input.schemaFeedback?.trim()) {
    sections.push(
      `## Schema / Scope Validation Retry\nYour previous VerifierVerdict failed validation:\n${input.schemaFeedback.trim()}\n\nReturn a strictly valid VerifierVerdict JSON object.`,
    );
  }

  sections.push(
    `## Verdict Requirements\nReturn a JSON object matching VerifierVerdict:\n- If pass is true: blockers MUST be [] and escalation MUST be omitted.\n- If pass is false: either set escalation ("contract_gap" or "upstream_bug") with blockers: [], OR list non-empty blockers whose path strictly matches this task's ownedPaths.\n- Do not block on downstream wiring owned by other tasks or purely stylistic preferences (put those in nonBlockingNotes).`,
  );

  return sections.join("\n\n");
}

export interface FinalVerifierPromptInput {
  run: SwarmRun;
  tasks: readonly TaskNode[];
  contractsMarkdown: string;
  blackboardEntries: readonly BlackboardEntry[];
  diffText: string;
  diffStat?: string;
  changedFiles?: readonly string[];
  diffTruncated?: boolean;
  subdirPrefix?: string;
  reviewLenses?: readonly ReviewLens[];
  schemaFeedback?: string;
  passedVerifyCommands?: readonly PassedVerifyCommandSummary[];
}

export function buildFinalVerifierPrompt(
  input: FinalVerifierPromptInput,
): string {
  const { run, tasks, contractsMarkdown, blackboardEntries, diffText } = input;
  const sections: string[] = [];

  sections.push(
    `# Final Holistic Adversarial Review\nPerform a cross-module adversarial audit over the complete integrated diff (\`${run.baseCommit}\`..\`${run.expectedIntegrationSha}\`) for this run. Check cross-task seams, end-to-end contract compliance, acceptance criteria across all tasks, security, concurrency hazards, and regressions.`,
  );

  sections.push(`## Goal\n${run.goal.trim()}`);

  sections.push(
    `## Frozen Contract (v${run.contractVersion})\n${contractsMarkdown.trim()}`,
  );

  if (input.subdirPrefix?.trim()) {
    sections.push(
      `## Monorepo Subdirectory Context\n- Active subdirectory prefix: \`${input.subdirPrefix.trim()}\`\n- All blocker paths MUST be canonical repo-root-relative POSIX paths.`,
    );
  }

  if (tasks.length > 0) {
    const taskBlocks = tasks.map((t) => {
      const header = formatTaskSummaryLine(t);
      const criteria = t.acceptanceCriteria.map((c) => `  - ${c}`).join("\n");
      return `${header}\n${criteria}`;
    });
    sections.push(
      `## Integrated Task DAG & Acceptance Criteria\n${taskBlocks.join("\n")}`,
    );
  }

  const visibleEntries = blackboardEntries
    .filter((e) => e.status !== "discarded")
    .slice(-MAX_PROMPT_BLACKBOARD_ENTRIES);
  if (visibleEntries.length > 0) {
    sections.push(
      `## Blackboard Entries\n${formatBlackboardLines(visibleEntries, true).join("\n")}`,
    );
  }

  if (input.reviewLenses && input.reviewLenses.length > 0) {
    const lensSection = formatReviewLensesForPrompt(input.reviewLenses);
    if (lensSection) sections.push(lensSection);
  }

  const passedVerifySection = formatPassedVerifyCommandsSection(
    input.passedVerifyCommands,
  );
  if (passedVerifySection) {
    sections.push(passedVerifySection);
  }

  if (input.diffStat?.trim()) {
    sections.push(
      `## Complete Integrated Diff Stat (${run.baseCommit}..${run.expectedIntegrationSha})\n\`\`\`text\n${input.diffStat.trim()}\n\`\`\``,
    );
  }

  const trimmedDiff = diffText.trim();
  const renderedDiff = truncateText(trimmedDiff, MAX_PROMPT_DIFF_CHARS);
  const isDiffTruncated =
    input.diffTruncated === true || trimmedDiff.length > MAX_PROMPT_DIFF_CHARS;

  const diffSectionParts: string[] = [
    `## Complete Integrated Diff (${run.baseCommit}..${run.expectedIntegrationSha})`,
  ];
  if (isDiffTruncated) {
    diffSectionParts.push(
      `> **WARNING — INLINE DIFF TRUNCATED**: The inline patch below was truncated to fit the prompt size budget, so some changed files or hunks are omitted. Do NOT assume the inline patch is complete — review the full diff stat above and inspect omitted files directly in the repository using \`read\` and \`grep\` (and \`find\`/\`ls\` if needed) before issuing your verdict.`,
    );
    if (input.changedFiles && input.changedFiles.length > 0) {
      const inlineFiles = new Set(
        parseDiffReviewMetrics(renderedDiff).changedFiles,
      );
      const omittedFiles = input.changedFiles.filter((file) => {
        const normalized = file
          .trim()
          .replace(/\\/g, "/")
          .replace(/^\.\//, "")
          .replace(/\/+/g, "/");
        return normalized.length > 0 && !inlineFiles.has(normalized);
      });
      if (omittedFiles.length > 0) {
        diffSectionParts.push(
          `Omitted files not shown in the inline patch (inspect via \`read\`/\`grep\`):\n${omittedFiles.map((f) => `- \`${f}\``).join("\n")}`,
        );
      } else if (!input.diffStat?.trim()) {
        diffSectionParts.push(
          `Changed files across the complete integrated diff:\n${input.changedFiles.map((f) => `- \`${f}\``).join("\n")}`,
        );
      }
    }
  }
  diffSectionParts.push(`\`\`\`diff\n${renderedDiff}\n\`\`\``);
  sections.push(diffSectionParts.join("\n\n"));

  if (input.schemaFeedback?.trim()) {
    sections.push(
      `## Schema Validation Retry\nYour previous VerifierVerdict failed validation:\n${input.schemaFeedback.trim()}\n\nReturn a strictly valid VerifierVerdict JSON object.`,
    );
  }

  sections.push(
    `## Verdict Requirements\nReturn a JSON object matching VerifierVerdict:\n- If pass is true: blockers MUST be [] and escalation MUST be omitted.\n- If pass is false: list concrete, reproducible blockers (each with a valid canonical repo-relative POSIX \`path\`, optional \`line\`, \`category\`, \`description\`, and actionable \`requiredFix\`) OR set \`escalation\` with \`blockers: []\`.\n- Unlike per-task review, final review blockers may reference any canonical repo-relative file path across the integrated diff.\n- Focus on real cross-module seam defects, contract mismatches, unmet acceptance criteria, and genuine correctness, security, or regression bugs.\n- Do NOT block on speculative out-of-contract edge cases, type-invalid inputs outside documented validation rules, or hostile-getter/re-entrant hypotheticals; put optional hardening suggestions and style nits in \`nonBlockingNotes\`.`,
  );

  return sections.join("\n\n");
}

export interface ScoutResearchPromptInput {
  topic: string;
  question: string;
  focusPaths?: readonly string[];
  subdirPrefix?: string;
  activeGoal?: string;
}

export function buildScoutResearchPrompt(
  input: ScoutResearchPromptInput,
): string {
  const sections: string[] = [
    `# Codebase Research Assignment: ${input.topic.trim()}`,
    `## Research Question\n${input.question.trim()}`,
  ];

  if (input.focusPaths && input.focusPaths.length > 0) {
    const cleaned = input.focusPaths
      .map((p) => p.trim())
      .filter((p) => p.length > 0);
    if (cleaned.length > 0) {
      sections.push(
        `## Focus Paths (Inspect First)\n${cleaned.map((p) => `- \`${p}\``).join("\n")}`,
      );
    }
  }

  if (input.subdirPrefix?.trim()) {
    sections.push(
      `## Subdirectory Context\nActive working subdirectory: \`${input.subdirPrefix.trim()}\`. Cite all paths as canonical repo-root-relative POSIX paths.`,
    );
  }

  if (input.activeGoal?.trim()) {
    sections.push(
      `## Active Wave Context\nCurrent wave goal: ${input.activeGoal.trim()}`,
    );
  }

  sections.push(
    [
      "## Expected Report Format (Concise Structured Markdown)",
      "- **Summary**: Direct answer to the research question.",
      "- **Relevant Files**: Repo-root-relative paths and what each file owns.",
      "- **Key Types, Signatures & Contracts**: Concrete exported types/interfaces/functions relevant to this topic.",
      "- **Call Sites & Dependencies**: Callers, imports, wiring entrypoints, and related tests.",
      "- **Risks & Gotchas**: Invariants, edge cases, config/build traps, or breaking-change hazards.",
      "- **Suggested File-Ownership Boundaries**: Disjoint repo-root-relative path clusters for parallel workers (noting high-contention wiring files).",
    ].join("\n"),
  );

  return sections.join("\n\n");
}
