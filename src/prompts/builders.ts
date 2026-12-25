import { isFailureOutcome } from "../dag.ts";
import {
  formatReviewLensesForPrompt,
  parseDiffReviewMetrics,
} from "../review-policy.ts";
import { formatAdvisorOutputInstructions } from "./schemas.ts";
import type {
  AdvisorAdvice,
  BlackboardEntry,
  IntegratedFileStat,
  IntegratedTaskDigest,
  PauseReason,
  ProposedTask,
  ReviewLens,
  SwarmRun,
  TaskAttempt,
  TaskNode,
  TaskRisk,
  TroopTriageContext,
  VerifierVerdict,
  WorkerDifficulty,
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

function formatIntegratedFileStat(file: IntegratedFileStat): string {
  const pathPart = file.previousPath
    ? `\`${file.previousPath}\` -> \`${file.path}\``
    : `\`${file.path}\``;
  if (file.isBinary) {
    return `${pathPart} (binary)`;
  }
  return `${pathPart} (+${file.addedLines}/-${file.deletedLines})`;
}

function formatIntegratedDigestHandoffLines(
  digest: IntegratedTaskDigest,
): string[] {
  const lines: string[] = [];
  if (digest.changedFiles.length > 0) {
    const fileParts = digest.changedFiles.map(formatIntegratedFileStat);
    if (digest.truncatedFilesCount && digest.truncatedFilesCount > 0) {
      fileParts.push(`+${digest.truncatedFilesCount} more file(s)`);
    }
    lines.push(`  - Verified integrated changes: ${fileParts.join(", ")}`);
  } else if (digest.exportedSymbols.length > 0) {
    lines.push(`  - Verified integrated changes:`);
  }

  if (digest.exportedSymbols.length > 0) {
    const byFile = new Map<string, string[]>();
    for (const sym of digest.exportedSymbols) {
      let list = byFile.get(sym.file);
      if (!list) {
        list = [];
        byFile.set(sym.file, list);
      }
      list.push(`\`${sym.signature}\``);
    }
    const truncatedSuffix =
      digest.truncatedSymbolsCount && digest.truncatedSymbolsCount > 0
        ? ` (+${digest.truncatedSymbolsCount} more)`
        : "";
    if (byFile.size === 1) {
      const [[file, syms]] = Array.from(byFile.entries());
      lines.push(
        `  - Exported symbols (\`${file}\`): ${syms.join(", ")}${truncatedSuffix}`,
      );
    } else {
      lines.push(`  - Exported symbols${truncatedSuffix}:`);
      for (const [file, syms] of byFile.entries()) {
        lines.push(`    - \`${file}\`: ${syms.join(", ")}`);
      }
    }
  }
  return lines;
}

export function buildUpstreamDependencyHandoffsSection(
  task: TaskNode,
  allTasks: readonly TaskNode[],
  blackboardEntries: readonly BlackboardEntry[],
  upstreamDigests?: Readonly<Record<string, IntegratedTaskDigest>>,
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
    const digest = upstreamDigests?.[dep.id] ?? dep.integratedDigest;
    if (
      digest &&
      (digest.changedFiles.length > 0 || digest.exportedSymbols.length > 0)
    ) {
      lines.push(...formatIntegratedDigestHandoffLines(digest));
    }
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
  upstreamDigests?: Readonly<Record<string, IntegratedTaskDigest>>;
  subdirPrefix?: string;
  retryContext?: WorkerRetryContext;
  contractAmendedNote?: string;
  steeringNotes?: readonly string[];
  advisorGuidance?: string;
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
    input.upstreamDigests,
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

  const advisorGuidanceSection = buildAdvisorGuidanceSection(
    input.advisorGuidance ?? input.retryContext?.advisorGuidance,
  );
  if (advisorGuidanceSection) {
    sections.push(advisorGuidanceSection);
  }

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

const MAX_ADVISOR_GUIDANCE_ITEMS = 8;
const MAX_ADVISOR_HISTORY_ATTEMPTS = 6;

/**
 * Formats structured `AdvisorAdvice` (or pre-formatted guidance text) into a
 * concise markdown section suitable for injecting into worker retry prompts.
 * Returns `null` when guidance is absent or empty.
 */
export function buildAdvisorGuidanceSection(
  advice: AdvisorAdvice | string | undefined,
  opts?: { model?: string },
): string | null {
  if (advice === undefined) return null;

  if (typeof advice === "string") {
    const trimmed = advice.trim();
    if (trimmed.length === 0) return null;
    if (/^##\s+Advisor Guidance\b/i.test(trimmed)) {
      return truncateText(trimmed, MAX_PROMPT_SNIPPET_CHARS);
    }
    const header = opts?.model?.trim()
      ? `## Advisor Guidance (${opts.model.trim()})`
      : "## Advisor Guidance (Tactical Retry Notes)";
    return [
      header,
      "A read-only advisor diagnosed the prior failure(s). Apply this guidance strictly within your assigned `ownedPaths` and the frozen contract:",
      truncateText(trimmed, MAX_PROMPT_SNIPPET_CHARS),
    ].join("\n\n");
  }

  const summary = advice.summary.trim();
  const rootCause = advice.rootCause?.trim();
  const recommendations = advice.recommendations
    .map((r) => r.trim())
    .filter((r) => r.length > 0)
    .slice(0, MAX_ADVISOR_GUIDANCE_ITEMS);
  const contractGaps = (advice.contractGaps ?? [])
    .map((g) => g.trim())
    .filter((g) => g.length > 0)
    .slice(0, MAX_ADVISOR_GUIDANCE_ITEMS);
  const riskFlags = (advice.riskFlags ?? [])
    .map((f) => f.trim())
    .filter((f) => f.length > 0)
    .slice(0, MAX_ADVISOR_GUIDANCE_ITEMS);

  if (
    !summary &&
    !rootCause &&
    recommendations.length === 0 &&
    contractGaps.length === 0 &&
    riskFlags.length === 0
  ) {
    return null;
  }

  const modelPrefix = opts?.model?.trim() ? `${opts.model.trim()}, ` : "";
  const lines: string[] = [
    `## Advisor Guidance (${modelPrefix}confidence: ${advice.confidence})`,
    "A read-only advisor reviewed the prior failure(s). Use this tactical guidance alongside the frozen contract, acceptance criteria, and your strict `ownedPaths` scope:",
  ];

  if (summary) {
    lines.push(`**Summary:** ${summary}`);
  }
  if (rootCause) {
    lines.push(`**Root Cause:** ${rootCause}`);
  }
  if (recommendations.length > 0) {
    lines.push(
      `**Recommended Actions:**\n${recommendations.map((r, i) => `${i + 1}. ${r}`).join("\n")}`,
    );
  }
  if (contractGaps.length > 0) {
    lines.push(
      `**Potential Contract Gaps (post \`contract_blocker\` if confirmed instead of hacking around them):**\n${contractGaps.map((g) => `- ${g}`).join("\n")}`,
    );
  }
  if (riskFlags.length > 0) {
    lines.push(
      `**Watch Out For:**\n${riskFlags.map((f) => `- ${f}`).join("\n")}`,
    );
  }

  return truncateText(lines.join("\n\n"), MAX_PROMPT_SNIPPET_CHARS);
}

export interface PlanCritiqueTaskInput {
  id: string;
  title: string;
  phase?: string;
  description: string;
  dependsOn: readonly string[];
  ownedPaths: readonly string[];
  acceptanceCriteria: readonly string[];
  verifyCommands?: readonly string[];
  skipPerMergeVerify?: boolean;
  skipVerifier?: boolean;
  difficulty?: WorkerDifficulty;
  risk?: TaskRisk;
}

export interface PlanCritiqueAdvisorPromptInput {
  goal: string;
  contractsMarkdown: string;
  tasks: readonly PlanCritiqueTaskInput[];
  subdirPrefix?: string;
  perMergeVerifyCommands?: readonly string[];
  finalVerifyCommands?: readonly string[];
  focusQuestion?: string;
  scoutSummary?: string;
}

export function buildPlanCritiqueAdvisorPrompt(
  input: PlanCritiqueAdvisorPromptInput,
): string {
  const sections: string[] = [
    "# Pre-Dispatch Plan & Contract Critique",
    "Audit this proposed wave plan and frozen contract before workers launch. Use read-only tools (`read`, `grep`, `find`, `ls`) to verify key repository files, call sites, and types against the plan. Report only concrete, high-signal contract gaps, DAG/ownership hazards, and actionable plan improvements.",
    `## Goal\n${input.goal.trim()}`,
  ];

  if (input.focusQuestion?.trim()) {
    sections.push(`## Specific Focus Question\n${input.focusQuestion.trim()}`);
  }

  if (input.subdirPrefix?.trim()) {
    sections.push(
      `## Monorepo Subdirectory Context\nActive subdirectory prefix: \`${input.subdirPrefix.trim()}\`. Cite all paths as canonical repo-root-relative POSIX paths.`,
    );
  }

  sections.push(
    `## Proposed Frozen Contract\n${truncateText(input.contractsMarkdown.trim(), MAX_PROMPT_DIFF_CHARS)}`,
  );

  if (input.tasks.length > 0) {
    const taskBlocks = input.tasks.map((task) => {
      const deps =
        task.dependsOn.length > 0 ? task.dependsOn.join(", ") : "none";
      const meta: string[] = [];
      if (task.phase) meta.push(`phase=${task.phase}`);
      if (task.difficulty) meta.push(`difficulty=${task.difficulty}`);
      if (task.risk) meta.push(`risk=${task.risk}`);
      if (task.skipPerMergeVerify) meta.push("skipPerMergeVerify=true");
      if (task.skipVerifier) meta.push("skipVerifier=true");
      const metaSuffix = meta.length > 0 ? ` | ${meta.join(", ")}` : "";
      const criteria = task.acceptanceCriteria
        .map((c) => `  - ${c}`)
        .join("\n");
      const verifyLine =
        task.verifyCommands && task.verifyCommands.length > 0
          ? `\n  - verifyCommands: ${task.verifyCommands.map((c) => `\`${c}\``).join(", ")}`
          : "";
      return [
        `- **${task.id}** — "${task.title}" | dependsOn: ${deps}${metaSuffix}`,
        `  - ownedPaths: ${task.ownedPaths.map((p) => `\`${p}\``).join(", ")}`,
        `  - description: ${truncateText(task.description.trim(), 1_200)}`,
        `  - acceptanceCriteria:\n${criteria}${verifyLine}`,
      ].join("\n");
    });
    sections.push(
      `## Proposed Task DAG (${input.tasks.length} tasks)\n${taskBlocks.join("\n\n")}`,
    );
  } else {
    sections.push("## Proposed Task DAG\n(No tasks supplied yet.)");
  }

  const verifyLines: string[] = [];
  if (input.perMergeVerifyCommands && input.perMergeVerifyCommands.length > 0) {
    verifyLines.push(
      `- perMergeVerifyCommands: ${input.perMergeVerifyCommands.map((c) => `\`${c}\``).join(", ")}`,
    );
  }
  if (input.finalVerifyCommands && input.finalVerifyCommands.length > 0) {
    verifyLines.push(
      `- finalVerifyCommands: ${input.finalVerifyCommands.map((c) => `\`${c}\``).join(", ")}`,
    );
  }
  if (verifyLines.length > 0) {
    sections.push(`## Planned Verification Commands\n${verifyLines.join("\n")}`);
  }

  if (input.scoutSummary?.trim()) {
    sections.push(
      `## Prior Scout Findings\n${truncateText(input.scoutSummary.trim(), MAX_PROMPT_SNIPPET_CHARS)}`,
    );
  }

  sections.push(
    [
      "## Critique Checklist",
      "- **Contract completeness**: Are exported symbol names, parameter orders, return types, error cases, and shared invariants unambiguous in `contracts.md`?",
      "- **Ownership & hidden call sites**: Do any tasks miss required callers, barrel exports, or test files outside their `ownedPaths`? Flag concrete unowned call sites.",
      "- **DAG dependencies & parallelism**: Are there missing `dependsOn` edges, overlapping concurrent edits, or unnecessary serialization?",
      "- **Verification & breaking-refactor seams**: Are `skipPerMergeVerify` tasks safely paired with downstream repair tasks and full final checks?",
      "- Put concrete `contracts.md` omissions/contradictions in `contractGaps`, integration/ownership hazards in `riskFlags`, and ordered plan edits in `recommendations`.",
    ].join("\n"),
  );

  sections.push(formatAdvisorOutputInstructions("plan_critique"));
  return sections.join("\n\n");
}

function formatAttemptHistoryEntry(attempt: TaskAttempt): string {
  const metaParts: string[] = [
    `attempt #${attempt.attempt}`,
    attempt.outcome,
    `contract v${attempt.contractVersion}`,
  ];
  if (attempt.difficulty) metaParts.push(`tier=${attempt.difficulty}`);
  if (attempt.modelUsed) {
    metaParts.push(
      attempt.thinkingUsed
        ? `model=${attempt.modelUsed}:${attempt.thinkingUsed}`
        : `model=${attempt.modelUsed}`,
    );
  }
  const lines: string[] = [
    `- **${metaParts.join(" | ")}**`,
    `  Summary: ${truncateText(attempt.summary.trim() || "(no summary)", 1_500)}`,
  ];
  if (attempt.verdict) {
    const verdictText = formatVerdictForPrompt(attempt.verdict);
    if (verdictText.trim().length > 0) {
      lines.push(
        `  Verifier verdict:\n${truncateText(verdictText, 2_000)
          .split("\n")
          .map((l) => `    ${l}`)
          .join("\n")}`,
      );
    }
  }
  return lines.join("\n");
}

export interface StuckTaskAdvisorPromptInput {
  run: SwarmRun;
  task: TaskNode;
  contractsMarkdown: string;
  allTasks: readonly TaskNode[];
  blackboardEntries: readonly BlackboardEntry[];
  retryContext?: WorkerRetryContext;
  diffText?: string;
  subdirPrefix?: string;
  focusQuestion?: string;
}

export function buildStuckTaskAdvisorPrompt(
  input: StuckTaskAdvisorPromptInput,
): string {
  const { run, task, contractsMarkdown, allTasks, blackboardEntries } = input;
  const sections: string[] = [
    "# Stuck-Task Root-Cause Diagnosis & Tactical Retry Guidance",
    "A worker task has failed repeatedly. Inspect the failure history, frozen contract, and relevant repository files (read-only via `read`, `grep`, `find`, `ls`) to pinpoint the exact root cause and produce concise, concrete, in-scope tactical guidance for the next worker retry.",
    `## Goal\n${run.goal.trim()}`,
    `## Frozen Contract (v${run.contractVersion})\n${truncateText(contractsMarkdown.trim(), MAX_PROMPT_DIFF_CHARS)}`,
  ];

  if (input.subdirPrefix?.trim()) {
    sections.push(
      `## Monorepo Subdirectory Context\nActive subdirectory prefix: \`${input.subdirPrefix.trim()}\`. All paths are canonical repo-root-relative POSIX paths.`,
    );
  }

  const taskBlock = [
    `## Stuck Task: ${task.id} — ${task.title}`,
    task.description.trim(),
    `### Owned Paths (Strict Worker Scope)\n${task.ownedPaths.map((p) => `- \`${p}\``).join("\n")}`,
    `### Acceptance Criteria\n${task.acceptanceCriteria.map((c) => `- ${c}`).join("\n")}`,
    `### Task State\n- status: ${task.status}\n- attempts recorded: ${task.attempts.length}\n- skipPerMergeVerify: ${Boolean(task.skipPerMergeVerify)}`,
  ];
  sections.push(taskBlock.join("\n\n"));

  const recentAttempts = task.attempts.slice(-MAX_ADVISOR_HISTORY_ATTEMPTS);
  if (recentAttempts.length > 0) {
    sections.push(
      `## Attempt Failure History\n${recentAttempts.map(formatAttemptHistoryEntry).join("\n")}`,
    );
  }

  if (input.retryContext) {
    const rc = input.retryContext;
    const evidence: string[] = [];
    if (rc.failedCommand) {
      const code =
        rc.exitCode !== undefined ? ` (exit code ${rc.exitCode})` : "";
      evidence.push(`- Failing command: \`${rc.failedCommand}\`${code}`);
    }
    if (rc.commandOutput?.trim()) {
      evidence.push(
        `- Command output:\n\`\`\`\n${truncateText(rc.commandOutput.trim(), MAX_PROMPT_SNIPPET_CHARS)}\n\`\`\``,
      );
    }
    if (rc.violatingPaths && rc.violatingPaths.length > 0) {
      evidence.push(
        `- Out-of-scope violating paths: ${rc.violatingPaths.map((p) => `\`${p}\``).join(", ")}`,
      );
    }
    if (rc.conflictingPaths && rc.conflictingPaths.length > 0) {
      evidence.push(
        `- Conflicting paths: ${rc.conflictingPaths.map((p) => `\`${p}\``).join(", ")}`,
      );
    }
    if (rc.conflictDiff?.trim()) {
      evidence.push(
        `- Conflict hunks:\n\`\`\`\n${truncateText(rc.conflictDiff.trim(), MAX_PROMPT_SNIPPET_CHARS)}\n\`\`\``,
      );
    }
    if (rc.dirtyPaths && rc.dirtyPaths.length > 0) {
      evidence.push(
        `- Unexpected dirty paths: ${rc.dirtyPaths.map((p) => `\`${p}\``).join(", ")}`,
      );
    }
    if (rc.diffSummary?.trim()) {
      evidence.push(
        `- Candidate diff summary:\n\`\`\`\n${truncateText(rc.diffSummary.trim(), MAX_PROMPT_SNIPPET_CHARS)}\n\`\`\``,
      );
    }
    if (evidence.length > 0) {
      sections.push(`## Latest Failure Evidence\n${evidence.join("\n\n")}`);
    }
  }

  if (input.diffText?.trim()) {
    sections.push(
      `## Candidate / Current Diff\n\`\`\`diff\n${truncateText(input.diffText.trim(), MAX_PROMPT_DIFF_CHARS)}\n\`\`\``,
    );
  }

  if (allTasks.length > 0) {
    sections.push(
      `## Task DAG & Ownership Map (Worker Cannot Edit Sibling Files)\n${allTasks.map((t) => formatTaskSummaryLine(t)).join("\n")}`,
    );
  }

  const visibleEntries = blackboardEntries
    .filter((e) => e.status !== "discarded")
    .slice(-MAX_PROMPT_BLACKBOARD_ENTRIES);
  if (visibleEntries.length > 0) {
    sections.push(
      `## Relevant Blackboard Entries\n${formatBlackboardLines(visibleEntries, true).join("\n")}`,
    );
  }

  if (input.focusQuestion?.trim()) {
    sections.push(`## Specific Focus Question\n${input.focusQuestion.trim()}`);
  }

  sections.push(
    [
      "## Diagnostic Guardrails",
      "- Identify the concrete technical `rootCause` (not just restating the error message).",
      "- Keep `recommendations` directly executable by the retry worker strictly inside `task.ownedPaths` (referencing exact files, symbols, and checks).",
      "- NEVER advise the worker to edit unowned sibling files. If an out-of-scope edit is genuinely required, advise calling `troop_propose_task` or record the issue under `contractGaps` / `riskFlags`.",
      "- If `contracts.md` contains an actual contradiction or omission blocking a valid fix, document it clearly in `contractGaps`.",
    ].join("\n"),
  );

  sections.push(formatAdvisorOutputInstructions("stuck_diagnosis"));
  return sections.join("\n\n");
}

export interface TriageAdvisorPromptInput {
  run: SwarmRun;
  tasks: readonly TaskNode[];
  contractsMarkdown: string;
  blackboardEntries: readonly BlackboardEntry[];
  pauseReason?: PauseReason;
  triageContext?: TroopTriageContext;
  pendingProposals?: readonly ProposedTask[];
  lastDiagnostic?: string;
  diffStat?: string;
  subdirPrefix?: string;
  focusQuestion?: string;
}

export function buildTriageAdvisorPrompt(
  input: TriageAdvisorPromptInput,
): string {
  const { run, tasks, contractsMarkdown, blackboardEntries } = input;
  const pauseReason =
    input.pauseReason ?? input.triageContext?.pauseReason ?? run.pauseReason;
  const sections: string[] = [
    "# Cross-Task Pause Triage & Recovery Counsel",
    "The swarm run is paused and needs cross-task triage counsel for the main-window orchestrator. Inspect relevant integrated files, contracts, and failure evidence (read-only via `read`, `grep`, `find`, `ls`) and recommend the minimal, safest recovery plan (contract amendment, targeted DAG mutations via `troop_update`, proposal resolution, or user escalation).",
  ];

  const overviewLines: string[] = [
    `- Run ID: \`${run.id}\``,
    `- Goal: ${run.goal.trim()}`,
    `- Status: \`${run.status}\``,
    ...(pauseReason ? [`- Pause Reason: \`${pauseReason}\``] : []),
    `- Contract Version: v${run.contractVersion}`,
    `- Integration Tip: \`${run.expectedIntegrationSha}\``,
  ];
  if (input.triageContext) {
    const tc = input.triageContext;
    overviewLines.push(
      `- Auto-remediations: ${tc.remediationsUsed}/${tc.maxAutoRemediations} (${tc.remediationsRemaining} remaining)`,
      `- Auto-amendments: ${tc.amendmentsUsed}/${tc.maxAutoAmendments} (${tc.amendmentsRemaining} remaining)`,
      `- Stagnated: ${tc.stagnated}`,
      `- Human Decision Required: ${tc.humanDecisionRequired}`,
    );
    if (tc.failureSignature) {
      overviewLines.push(`- Failure Signature: \`${tc.failureSignature}\``);
    }
  }
  sections.push(`## Run Overview & Pause State\n${overviewLines.join("\n")}`);

  if (input.focusQuestion?.trim()) {
    sections.push(`## Specific Focus Question\n${input.focusQuestion.trim()}`);
  }

  if (input.subdirPrefix?.trim()) {
    sections.push(
      `## Monorepo Subdirectory Context\nActive subdirectory prefix: \`${input.subdirPrefix.trim()}\`. Cite all paths as canonical repo-root-relative POSIX paths.`,
    );
  }

  sections.push(
    `## Frozen Contract (v${run.contractVersion})\n${truncateText(contractsMarkdown.trim(), MAX_PROMPT_DIFF_CHARS)}`,
  );

  if (tasks.length > 0) {
    const taskLines = tasks.map((t) => formatTaskSummaryLine(t, true));
    sections.push(
      `## Task DAG Status (${tasks.length} tasks)\n${taskLines.join("\n")}`,
    );

    const troubledTasks = tasks.filter(
      (t) =>
        t.status === "failed" ||
        t.status === "blocked" ||
        t.attempts.some((a) => isFailureOutcome(a.outcome) || a.outcome === "contract_blocked"),
    );
    if (troubledTasks.length > 0) {
      const diagBlocks = troubledTasks.map((t) => {
        const recent = t.attempts.slice(-3);
        const attemptsText =
          recent.length > 0
            ? recent.map(formatAttemptHistoryEntry).join("\n")
            : "- (no attempts recorded)";
        return `### Task \`${t.id}\` [${t.status}] — ${t.title}\n${attemptsText}`;
      });
      sections.push(
        `## Task Failure & Blocker Diagnostics\n${diagBlocks.join("\n\n")}`,
      );
    }
  }

  if (input.triageContext && input.triageContext.failedTasks.length > 0) {
    const failedSummary = input.triageContext.failedTasks
      .map(
        (ft) =>
          `- \`${ft.id}\` ("${ft.title}")${ft.lastAttemptOutcome ? ` [${ft.lastAttemptOutcome}]` : ""}: ${truncateText(ft.reason, 800)}`,
      )
      .join("\n");
    sections.push(`## Triage Failed Task Summary\n${failedSummary}`);
  }

  const blockerMap = new Map<string, BlackboardEntry>();
  for (const entry of input.triageContext?.pendingContractBlockers ?? []) {
    blockerMap.set(entry.id, entry);
  }
  for (const entry of blackboardEntries) {
    if (entry.kind === "contract_blocker" && entry.status !== "discarded") {
      blockerMap.set(entry.id, entry);
    }
  }
  if (blockerMap.size > 0) {
    sections.push(
      `## Pending Contract Blockers\n${formatBlackboardLines([...blockerMap.values()], true).join("\n")}`,
    );
  }

  const pendingProposals = (input.pendingProposals ?? []).filter(
    (p) => p.status === "pending",
  );
  if (pendingProposals.length > 0) {
    sections.push(
      `## Pending Task Proposals\n${pendingProposals.map(formatProposalForVerifier).join("\n")}`,
    );
  }

  const diagnostic =
    input.lastDiagnostic?.trim() || input.triageContext?.diagnostic?.trim();
  if (diagnostic) {
    sections.push(
      `## Latest Run / Final-Verify Diagnostic\n\`\`\`\n${truncateText(diagnostic, MAX_PROMPT_SNIPPET_CHARS)}\n\`\`\``,
    );
  }

  if (input.diffStat?.trim()) {
    sections.push(
      `## Integrated Diff Stat (${run.baseCommit}..${run.expectedIntegrationSha})\n\`\`\`text\n${truncateText(input.diffStat.trim(), MAX_PROMPT_SNIPPET_CHARS)}\n\`\`\``,
    );
  }

  const visibleEntries = blackboardEntries
    .filter((e) => e.status !== "discarded")
    .slice(-MAX_PROMPT_BLACKBOARD_ENTRIES);
  if (visibleEntries.length > 0) {
    sections.push(
      `## Recent Blackboard Entries\n${formatBlackboardLines(visibleEntries, true).join("\n")}`,
    );
  }

  sections.push(
    [
      "## Triage Counsel Guidelines",
      "- Distinguish clearly between: (1) a `contracts.md` flaw/omission requiring an amendment (`contractGaps`), (2) a task-scoped or upstream bug fixable via targeted `troop_update` retry/edit/follow-up task, and (3) a genuine product/architecture ambiguity requiring user input.",
      "- Reference exact task IDs, canonical repo-relative file paths, and minimal blast-radius actions in `recommendations`.",
      "- Call out regression, cascading-reset, or stagnation risks in `riskFlags`.",
    ].join("\n"),
  );

  sections.push(formatAdvisorOutputInstructions("triage_counsel"));
  return sections.join("\n\n");
}
