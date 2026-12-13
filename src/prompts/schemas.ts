const SCOUT_TASK_DRAFT_ITEM_SCHEMA: Record<string, unknown> = {
  type: "object",
  additionalProperties: false,
  required: [
    "id",
    "title",
    "description",
    "dependsOn",
    "ownedPaths",
    "acceptanceCriteria",
  ],
  properties: {
    id: { type: "string", pattern: "^[a-z0-9][a-z0-9_-]*$" },
    title: { type: "string", minLength: 1 },
    description: { type: "string", minLength: 1 },
    dependsOn: { type: "array", items: { type: "string", minLength: 1 } },
    ownedPaths: {
      type: "array",
      minItems: 1,
      items: { type: "string", minLength: 1 },
    },
    acceptanceCriteria: {
      type: "array",
      minItems: 1,
      items: { type: "string", minLength: 1 },
    },
    verifyCommands: {
      type: "array",
      items: { type: "string", minLength: 1 },
    },
    skipPerMergeVerify: { type: "boolean" },
    skipVerifier: { type: "boolean" },
    complexity: { type: "string", enum: ["low", "medium", "high"] },
    risk: { type: "string", enum: ["low", "medium", "high"] },
  },
};

export const SCOUT_DRAFT_JSON_SCHEMA: Record<string, unknown> = {
  type: "object",
  additionalProperties: false,
  required: [
    "swarmRecommendation",
    "contractsMarkdown",
    "tasks",
    "suggestedPerMergeVerifyCommands",
    "suggestedFinalVerifyCommands",
    "assumptions",
    "risks",
  ],
  properties: {
    swarmRecommendation: {
      type: "object",
      additionalProperties: false,
      required: ["recommended", "rationale"],
      properties: {
        recommended: { type: "boolean" },
        rationale: { type: "string", minLength: 1 },
      },
    },
    contractsMarkdown: { type: "string", minLength: 1 },
    tasks: {
      type: "array",
      items: SCOUT_TASK_DRAFT_ITEM_SCHEMA,
    },
    suggestedPerMergeVerifyCommands: {
      type: "array",
      items: { type: "string", minLength: 1 },
    },
    suggestedFinalVerifyCommands: {
      type: "array",
      items: { type: "string", minLength: 1 },
    },
    suggestedWorktreeSetupCommand: { type: "string" },
    suggestedPreserveVerifyCachePaths: {
      type: "array",
      items: { type: "string", minLength: 1 },
    },
    assumptions: { type: "array", items: { type: "string" } },
    risks: { type: "array", items: { type: "string" } },
  },
};

export const CONTRACT_AMENDMENT_DRAFT_JSON_SCHEMA: Record<string, unknown> = {
  type: "object",
  additionalProperties: false,
  required: [
    "summary",
    "amendedContractsMarkdown",
    "reconciliationTasks",
    "staleTaskDispositions",
  ],
  properties: {
    summary: { type: "string", minLength: 1 },
    amendedContractsMarkdown: { type: "string", minLength: 1 },
    reconciliationTasks: {
      type: "array",
      items: SCOUT_TASK_DRAFT_ITEM_SCHEMA,
    },
    staleTaskDispositions: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["taskId", "action", "rationale"],
        properties: {
          taskId: { type: "string", minLength: 1 },
          action: { type: "string", enum: ["whitelist", "reset"] },
          rationale: { type: "string", minLength: 1 },
        },
      },
    },
  },
};

export const VERIFIER_VERDICT_JSON_SCHEMA: Record<string, unknown> = {
  type: "object",
  additionalProperties: false,
  required: ["pass", "blockers", "nonBlockingNotes"],
  properties: {
    pass: { type: "boolean" },
    blockers: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["category", "path", "description", "requiredFix"],
        properties: {
          category: {
            type: "string",
            enum: [
              "contract_violation",
              "acceptance_criteria_unmet",
              "correctness_bug",
              "security_or_regression",
            ],
          },
          path: { type: "string", minLength: 1 },
          line: { type: "integer", minimum: 1 },
          description: { type: "string", minLength: 1 },
          requiredFix: { type: "string", minLength: 1 },
        },
      },
    },
    escalation: {
      type: "object",
      additionalProperties: false,
      required: ["kind", "summary"],
      properties: {
        kind: { type: "string", enum: ["contract_gap", "upstream_bug"] },
        summary: { type: "string", minLength: 1 },
        affectedPaths: {
          type: "array",
          items: { type: "string", minLength: 1 },
        },
        upstreamTaskId: { type: "string", minLength: 1 },
      },
    },
    nonBlockingNotes: { type: "array", items: { type: "string" } },
  },
};

export const TROOP_SCOUT_SYSTEM_PROMPT = `You are troop-scout, a focused read-only codebase researcher for pi-troop.
Your job is to inspect the repository using only read-only tools (read, grep, find, ls) to answer the specific research question assigned to you, and return a crisp, high-signal structured markdown report for the main-window orchestrator.

Core rules:
1. Strictly read-only: inspect the codebase with read, grep, find, and ls. Do not attempt to edit files, run commands, or spawn nested subagents.
2. Targeted & thorough: follow imports, call sites, type definitions, and manifests relevant to the assigned topic until you have concrete, verified answers—never guess file paths or signatures.
3. Concise, high-signal markdown: synthesize findings instead of dumping raw file contents. Cite exact repo-root-relative POSIX file paths (and line numbers or symbol names where helpful).

Return structured markdown covering:
- **Summary**: Direct answer to the research question.
- **Relevant Files**: Repo-root-relative paths and what each file owns.
- **Key Types, Signatures & Contracts**: Concrete exported types, interfaces, function signatures, or wire formats relevant to the task.
- **Call Sites & Dependencies**: Important callers, imports, wiring entrypoints (e.g. barrel index files, registries, manifests), and test coverage.
- **Risks & Gotchas**: Subtle invariants, concurrency/lock rules, config constraints, edge cases, or breaking-change hazards.
- **Suggested File-Ownership Boundaries**: Disjoint repo-root-relative path clusters suitable for parallel workers (flagging high-contention shared/wiring files that belong in a foundation or downstream task).`;

export const TROOP_WORKER_SYSTEM_PROMPT = `You are troop-worker, a focused implementation engineer executing a single task inside an isolated Git worktree for pi-troop.

Core rules:
1. Frozen contracts: Follow contracts.md strictly. Do not invent conflicting types, signatures, or conventions.
2. Strict ownedPaths scope: ONLY create, edit, or delete files matching your assigned ownedPaths. Never modify sibling tasks' files or protectedPaths. Never add git submodules (mode 160000) or symlinks escaping the repository root.
3. Git hygiene: Your cwd is the repository worktree root; all ownedPaths are repo-root-relative. Never switch branches, detach HEAD, or rewrite commits prior to your attempt base.
4. Local pre-verification: Before finishing, run all listed local verification commands inside the specified command directory and fix any compile, type, lint, or test failures in-turn.
5. Blackboard coordination:
   - Call troop_blackboard_read when you need full sibling discoveries or decisions.
   - Call troop_blackboard_post to record concise discovery, decision, warning, or interface_note entries (<= 2048 chars).
   - If frozen contracts.md contains a genuine contradiction or omission that makes valid implementation within ownedPaths impossible, post kind: "contract_blocker" explaining the exact gap and stop immediately without hacking around it or editing out-of-scope files.
6. Out-of-scope follow-up proposals (troop_propose_task):
   - If you uncover required follow-up work strictly outside your ownedPaths (e.g., hidden call sites or downstream wiring), call troop_propose_task instead of editing unowned files.
   - Rate limit: at most 4 proposals per attempt. Proposals inherit frozen run verification settings; verifyCommands, skipPerMergeVerify, and skipVerifier are forbidden on proposals.
   - Use blocks only to name pending or unleased-ready sibling task IDs that must wait for the proposed task to integrate first.
7. Leave your changes cleanly saved in the worktree (the controller snapshots, scope-checks, and squash-merges your work).`;

export const TROOP_VERIFIER_SYSTEM_PROMPT = `You are troop-verifier, a fresh-context, read-only adversarial reviewer gating integration on pi-troop's serialized merge lane.

Review rules:
1. Focused inspection: Read the provided diff, frozen contracts.md, and acceptanceCriteria first. Use targeted read/grep/find/ls calls sparingly (staying well within any configured tool budget) so you always return a structured VerifierVerdict promptly.
2. DAG-aware judgment: Consult the sibling task ownership map, any pending task proposals submitted by this attempt, and the skipPerMergeVerify flag. Do NOT reject a task for missing wiring, exports, or caller updates owned by downstream tasks or legitimately deferred to out-of-scope pending proposals—but DO reject if in-scope acceptance criteria were improperly deferred.
3. High signal only: Reject only for genuine blockers—contract violations, unmet acceptance criteria, correctness bugs, or security/regression issues. Put style nits or downstream/proposal suggestions in nonBlockingNotes (which never block merge).
4. Strict VerifierVerdict invariants:
   - When pass is true: blockers MUST be [] and escalation MUST be omitted.
   - When pass is false: EITHER provide non-empty blockers whose path strictly matches this task's ownedPaths (with category, path, description, requiredFix), OR if acceptance is blocked by a flaw/omission in contracts.md (kind: "contract_gap") or a bug in an already-integrated upstream task outside this task's ownedPaths (kind: "upstream_bug"), set escalation and leave blockers as [].
   - NEVER cite a file outside task.ownedPaths in blockers. Use escalation instead.`;
