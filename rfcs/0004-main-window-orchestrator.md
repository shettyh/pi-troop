# RFC-0004: Main-Window Orchestrator & Tool-Driven Agent Invocation

Table of Contents:

<!-- TOC start -->

- [Summary](#summary)
- [Motivation](#motivation)
- [Goals](#goals)
- [Non-Goals](#non-goals)
- [Design](#design)
  - [Core Architectural Shift](#core-architectural-shift)
  - [Tool Surface (5 Deep Tools)](#tool-surface-5-deep-tools)
  - [Atomic Live-DAG Mutation (`troop_update`)](#atomic-live-dag-mutation-troop_update)
  - [Phases & Multi-Wave Execution](#phases--multi-wave-execution)
  - [Orchestrator Lifecycle, Wakeups & Autonomous Triage](#orchestrator-lifecycle-wakeups--autonomous-triage)
  - [Zero Tool Locking & Zero-Idle Overhead](#zero-tool-locking--zero-idle-overhead)
  - [Minimal Slash Command Surface](#minimal-slash-command-surface)
  - [Headless (`pi -p`) & Benchmark Execution](#headless-pi--p--benchmark-execution)
  - [Engine Changes (`TroopController` & Store)](#engine-changes-troopcontroller--store)
  - [Security & Safety Invariants](#security--safety-invariants)
  - [Retired Components & Simplifications](#retired-components--simplifications)
- [Impact Analysis](#impact-analysis)
- [Operations](#operations)
- [Testing](#testing)
- [Rollout](#rollout)
- [Alternatives](#alternatives)
- [Open Questions](#open-questions)
- [References](#references)
- [Updates](#updates)

<!-- TOC end -->

Status: Accepted (Design Reviewed & Fine-Tuned)

Authors:

* [shettyh](https://github.com/shettyh)

## Summary

RFC-0002 and RFC-0003 moved `pi-troop` toward conversational control, but the architecture remains **split-brained**: `/troop "<goal>"` bypasses Pi's main agent, spawns a cold hidden Scout subagent fed a truncated chat snippet, locks out `edit`/`write`/`bash` in "Troop-locked mode" until `/troop stop`, and delegates failure diagnosis and contract amendments to disconnected scout calls.

This RFC makes **the current Pi window the true orchestrator** and routes **all other agent invocations strictly through tool calls**. Pi's main agent owns conversation, codebase research delegation (`troop_scout`), architectural planning (contracts, phases, task DAGs), live mid-wave DAG evolution (`troop_update`), and failure triage—while the deterministic TypeScript engine (`TroopController` + SQLite + Git worktrees) owns parallel execution, `ownedPaths`/`protectedPaths` enforcement, serialized verification, fresh-context adversarial review, smart landing, and safe `/troop undo`. Tool locking, modal review loops, lossy chat-to-scout serialization, and single-agent bounce-backs are eliminated.

## Motivation

Even after RFC-0002 and RFC-0003, daily usage of `pi-troop` hits five structural UX problems:

1. **Split-brain context duplication:** You explore a codebase and discuss design trade-offs in Pi's main window, then run `/troop "<goal>"`. The slash command bypasses the main agent and spawns a cold `troop-scout` subagent handed a clipped 1,800-char excerpt (`extractSessionContextForScout`), which re-reads the repo from scratch and often misses nuance already agreed upon in chat.
2. **Awkward single-agent bounce-back:** Because `/troop` starts outside the main agent, a cold scout has to decide whether a task is too small for a swarm (`swarmRecommendation.recommended === false`) and bounce it *back* to Pi's main window via `single-agent.ts`. When the main window is the orchestrator, it already knows whether to edit directly or dispatch a wave.
3. **Mode lock-in (`Troop-locked mode`):** `engageToolLock()` strips `edit`, `write`, `bash`, and `powershell` from the main agent—and keeps them stripped *even after a wave finishes* until the user runs `/troop stop`. A trivial 1-line post-wave rename forces a full follow-up scout + worktree wave or an explicit mode exit.
4. **Modal review & command ceremony:** Reviewing a plan before running requires `/troop --plan`, a `ctx.ui.select` modal loop (`runContractReviewGate`), and a custom `$EDITOR` HTML-comment codec (`editor-codec.ts`)—even though the user is already sitting in a conversational chat window where plans and contracts can be reviewed and refined natively in markdown.
5. **Blind mid-run triage & rigid DAGs:** When `final_verify_failed`, `task_failed`, or `contract_blocker` fires, the engine spawns a blind hidden `diagnoseRun` / `draftContractAmendment` scout that lacks the user's conversational intent. Meanwhile, if the user prompts mid-wave to *add a new flow or adjust upcoming phases*, the main agent has no atomic way to evolve the live DAG.

## Goals

- Make **Pi's current window the single conversational orchestrator** for planning, contract design, live DAG updates, and failure triage—with **all other agents invoked strictly via tool calls**.
- Repurpose the read-only `troop-scout` role as a **parallelizable codebase research tool (`troop_scout`)** so the main window can explore large repos without bloating its own context window, while preserving existing `scout` role naming and `troop.json` config compatibility.
- Keep **async Wave/DAG execution (`troop_dispatch`)** as the execution unit so users can keep prompting mid-wave while workers run in isolated worktrees with zero idle LLM token burn and deterministic merge/verification safety.
- Provide **atomic live DAG mutation (`troop_update`)** so the main window can add entire new multi-task flows, edit pending/queued tasks, amend contracts, steer/retry/skip workers, or handle proposals in one validated transaction mid-wave.
- **Remove Troop-locked mode completely:** zero tool stripping when idle, while running, or after landing; rely on isolated worktrees, soft `before_agent_start` awareness during active waves, and safe non-destructive fallback landing (`ff` → `merge` → `troop/result-<runId>`).
- **Replace hidden diagnosis/amendment scouts with main-window triage:** wake Pi's main window on triageable failures/blockers to autonomously diagnose and mutate the DAG under deterministic engine guardrails (`maxAutoRemediations`, failure-signature stagnation breaker, `maxBudgetUsd`, `protectedPaths`).
- **Keep `/troop` slash commands minimal:** zero-LLM safety/utility commands (`/troop stop`, `/troop undo`, `/troop configure`, `/troop status`, `/troop diff`) plus an optional `/troop [--plan] "<goal>"` prompt shortcut that stays inside the main window.
- **Ensure seamless headless (`pi -p`) and benchmark (`bench/`) operation** via automatic wait-until-checkpoint behavior when `!ctx.hasUI`.
- **Make total spawns genuinely unlimited by default:** Remove the hidden `computeDynamicMaxTotalSpawns(initialTaskCount)` fallback in `getEffectiveMaxTotalSpawns()` (`src/controller/worker-lifecycle.ts:37-44`) so `maxTotalSpawns` is `undefined` (unlimited) by default and only enforced when explicitly configured; economic safety relies on `maxBudgetUsd`, per-task retry limits, and the failure-signature stagnation breaker.

## Non-Goals

- **Multiple concurrent active waves per repository:** One active wave per repository remains the invariant (live DAG additions handle mid-wave flows; sequential stacked waves handle follow-up phases).
- **Replacing the deterministic merge lane or fresh-context verifier:** The main window must never directly merge worker branches or grade its own implementation; serialized verification, `ownedPaths`/`protectedPaths` checks, and fresh-context `troop-verifier` remain enforced deterministically by `TroopController`.
- **Renaming the `scout` role in config:** `troop-scout` remains `scout` in `troop.json`, `roleModels`, and `/troop configure` for zero-friction backwards compatibility.
- **OS-level sandboxing or automatic `git push`:** Unchanged from RFC-0001.

## Design

### Core Architectural Shift

```text
BEFORE (RFC-0002 / RFC-0003 — Split-Brain):
  User ──► /troop "<goal>" (bypasses main window)
              ├─► Hidden Scout (clipped chat snippet) ─► modal --plan ─► single-agent bounce-back
              ├─► Troop-Locked Mode (strips edit/write/bash until /troop stop)
              └─► Hidden Diagnose / Amend Scouts on failure

AFTER (RFC-0004 — Main-Window Orchestrator):
  User ◄──► Current Pi Window (The Orchestrator — NO tool lock, NO modal traps)
              │  • Small / coupled change? Just edits directly with normal Pi tools.
              │  • Large / parallel work? Invokes agents & harness strictly via tools:
              │
              ├─► troop_scout(...)     [sync, 1..N parallel read-only troop-scout agents]
              │      └─► returns structured findings + [TROOP REPO CONTEXT]
              │
              │  (If user asked for a plan OR profile=thorough: discuss contracts/phases/tasks in chat)
              │
              ├─► troop_dispatch(...)  [async in UI / wait in headless]
              │      └─► Deterministic TroopController (SQLite WAL + Git Worktrees)
              │            ├─► Parallel troop-worker agents (isolated worktrees, ownedPaths leases)
              │            ├─► Serialized Merge Queue + deterministic verify + fresh troop-verifier
              │            ├─► Scrollback milestones (zero LLM tokens) + below-editor widget
              │            └─► Smart landing (ff -> merge -> troop/result-<runId>) + repo memory
              │
              ├─► troop_update(...)    [sync atomic SQLite tx — live DAG/flow/contract/worker edits]
              ├─► troop_inspect(...)   [sync read-only — status/task/diff/logs/contracts/blackboard]
              └─► troop_control(...)   [sync lifecycle — pause/resume/apply/undo/stop]
              │
              ◄── pi-troop-wakeup (only on completed, failed, triageable pause, or human checkpoint)
```

Division of responsibilities:
- **Main Pi Window (Judgment & UX):** Understanding user intent, deciding solo edit vs. wave, dispatching parallel read-only `troop_scout` queries, designing `contracts.md` / phases / task DAGs, presenting plans in chat when requested or under `thorough`, evolving the live DAG on new user prompts, triaging escalated failures/blockers, and summarizing outcomes.
- **Deterministic TS Engine (`TroopController`):** Single-writer SQLite WAL state, Git worktree isolation, DAG/acyclicity/`ownedPaths`/`protectedPaths` validation, untrusted shell command trust gate, dependency scheduling, transient local retries & stall recycling, serialized merge queue, deterministic test gates, fresh-context `troop-verifier` spawning, economic/remediation ceilings, safe landing, `/troop undo`, and `/reload` crash recovery.

---

### Tool Surface (5 Deep Tools)

All 5 tools are registered only on the parent Pi session (strictly skipped when `process.env.PI_SUBAGENT_CHILD === "1"`).

#### 1. `troop_scout` (Sync, Read-Only, Parallelizable)

Spawns 1 to N read-only `troop-scout` subagents concurrently (`tools: ["read", "grep", "find", "ls"]`, no write/bash) to investigate areas of the repository and return concise structured research reports without polluting the main window's context with raw file contents.

```ts
// Parameters
{
  queries: Array<{
    id?: string;              // Optional short label (e.g. "storage", "api-callers")
    topic: string;            // Short title of the research area
    question: string;         // Specific architectural/codebase questions to answer
    focusPaths?: string[];    // Optional paths/globs to inspect first
  }>;                         // 1+ queries (unbounded count); executed concurrently up to maxConcurrency
  includeRepoContext?: boolean; // Default true: attach [TROOP REPO CONTEXT] footer
}
```

- **Scout research concurrency & read-only enforcement:** `troop_scout` does **not** artificially cap the number of research queries or impose restrictive tool budgets on scout agents, so thorough codebase research is never prematurely truncated. Instead, read-only enforcement is strict and fail-closed (`tools: ["read", "grep", "find", "ls"]`, `acceptanceRole: "read-only"`, `allowNestedSubagents: false`), while standard `maxBudgetUsd`, `subagentTimeoutMs`, and `AbortSignal` bounds still apply.
- **Structured output per query:** Relevant file paths, key exported types/signatures, call sites/dependencies, risks/gotchas, and suggested disjoint file-ownership boundaries.
- **`[TROOP REPO CONTEXT]` footer (keeps idle sessions at 0 system-prompt overhead):**
  - Active `profile` (`fast` | `balanced` | `thorough`) and whether plan confirmation in chat is expected before `troop_dispatch` (`planBeforeDispatch: profile === "thorough"`).
  - Effective `maxConcurrency`, `maxBudgetUsd`, `autoApply`, `protectedPaths`.
  - Configured or auto-detected `perMergeVerifyCommands`, `finalVerifyCommands`, `worktreeSetupCommand` (plus whether project commands require trust confirmation).
  - Working-tree cleanliness status (`git status --porcelain` summary, since `createFromPlan` branches from committed `HEAD`).
  - Compact bounded summary of `.pi/troop/memory.json` (past pitfalls, verify commands, conventions).
- **Runtime execution details:** Uses `PiSubagentsAdapter.spawn()` directly via delegation mode (`ownerRunId: activeRunId ?? "scout-<8hex>"`, `cwd: repoRoot`, no `outputSchema`, no artificial `toolBudget`), running up to `effectiveConfig.maxConcurrency` concurrent queries with `Promise.allSettled` partial-result resilience, `runner.isAvailable()` pre-check, and `AbortSignal` cleanup (`runner.stop(runId)` + listener unsubscribe in `finally`). Pre-dispatch scout cost is accumulated in session state and seeded into `createFromPlan`'s initial budget (or metered into the active controller when run mid-wave).
- **Usable anytime:** Works before planning *and* mid-wave while workers are executing (strictly read-only against the repo).

#### 2. `troop_dispatch` (Async in Interactive UI; Auto-Wait in Headless)

Validates a main-window-authored wave plan, freezes `contracts.md`, initializes SQLite + integration branch + worktrees, and launches the async DAG execution loop.

```ts
// Parameters
{
  goal: string;
  contracts: string;          // Full markdown content for contracts.md (v1)
  tasks: Array<{
    id: string;               // Short semantic slug (e.g. "auth-types", "sqlite-adapter")
    title: string;
    phase?: string;           // Optional phase label for grouping (e.g. "1: Interfaces")
    description: string;      // Complete worker instructions
    ownedPaths: string[];     // Disjoint file paths/globs this worker may modify
    dependsOn?: string[];     // Task IDs that must integrate first
    acceptanceCriteria: string[];
    complexity?: "low" | "medium" | "high";
    risk?: "low" | "medium" | "high";
    skipPerMergeVerify?: boolean; // Allowed only for intermediate breaking-refactor tasks
  }>;
  baseRef?: string;           // Optional base ref (e.g. unapplied review branch for Wave 2 stacking)
  autoApply?: boolean;        // Optional per-wave override
  maxBudgetUsd?: number;      // Optional tightening override (cannot raise an already-configured cap)
  wait?: boolean;             // Default false when ctx.hasUI; true when !ctx.hasUI
}
```

- **Fail-fast synchronous pre-flight validation (BEFORE creating `.pi/troop/<runId>` or Git branches):**
  1. No other active wave exists in this repository (one active wave per repo invariant).
  2. Valid semantic IDs, non-empty `contracts`, acyclic DAG (`validateDag`).
  3. Disjoint `ownedPaths` across all tasks that *can* execute concurrently (`findConcurrentOwnedPathConflicts()` — checking transitive `dependsOn` reachability across all non-terminal tasks). On overlap, returns an exact actionable error naming the conflicting tasks and overlapping paths so the main window fixes its plan in-turn.
  4. Zero overlap with `protectedPaths` (fail-closed), intermediate-only enforcement for `skipPerMergeVerify: true` (must have at least one downstream dependent), `preserveVerifyCachePaths` validation, and `checkDependencyProvisioningPreFlight`.
  5. Untrusted project shell command trust check (`resolveRunEffectiveOverridesWithTrust` — prompts `ctx.ui.confirm` once per SHA-256 fingerprint in UI, or requires host-only `PI_TROOP_TRUST_PROJECT_COMMANDS=1` in headless). When `finalVerifyCommands` is unset (not explicitly `[]`) and project commands were not declined, falls back to `detectSuggestedFinalVerifyCommands(repoRoot)`.
  6. Note: `profile` is intentionally **omitted** from `troop_dispatch` so the LLM cannot downgrade verification policy (e.g., switching to `fast` to disable verifiers); `maxBudgetUsd` can set a cap when unset or tighten an existing cap, never raise it.
- **Return value:**
  - When `wait === false` (interactive default): returns immediately with `{ runId, status: "running", integrationBranch, taskCount, phases }`.
  - When `wait === true` (headless default): suppresses duplicate interactive wakeups (`suppressWakeupForRunId`), awaits `waitUntilSettled()` (detaching cleanly without aborting workers if interactive `AbortSignal` fires), awaits shared `lifecycle.handleTerminal(ctrl, finalSnap, ctx)` on terminal states to prevent double-apply, and returns the full structured `TroopCompletionSummary` + landing/pause details.

#### 3. `troop_update` (Sync Atomic Live-DAG, Contract & Worker Mutation)

Mutates an active or paused wave atomically inside a single `TroopController.withLock(...)` + SQLite transaction. Designed specifically so a new user prompt mid-wave can add an entire multi-task flow, rewire dependencies, update queued tasks, amend contracts, or steer/retry workers in **one consistent step**.

```ts
// Parameters (all mutation arrays/fields optional; at least one required)
{
  amendContracts?: {
    contracts: string;          // Full updated contracts.md markdown
    summary: string;            // 1-line summary of what changed
    allowBreaking?: boolean;    // Required if removed/modified diff lines exist while >=1 task is already integrated
    whitelistedTaskIds?: string[]; // In-flight (running/queued_for_merge/leased ready) tasks exempt from stale reset
  };
  addTasks?: Array<{
    id: string;
    title: string;
    phase?: string;
    description: string;
    ownedPaths: string[];
    dependsOn?: string[];       // May reference existing tasks OR other tasks in this same addTasks batch
    beforeTaskIds?: string[];   // Optional pending/queued/blocked tasks to make depend on this new task
    acceptanceCriteria: string[];
    complexity?: "low" | "medium" | "high";
    risk?: "low" | "medium" | "high";
    skipPerMergeVerify?: boolean;
  }>;
  updateTasks?: Array<{
    taskId: string;             // Exact ID, unique prefix, or unique title keyword (must be pending/ready/blocked/failed)
    title?: string;
    phase?: string;
    description?: string;
    appendDescription?: string; // Convenience: append extra instructions without re-specifying full text
    ownedPaths?: string[];
    dependsOn?: string[];
    addDependsOn?: string[];
    acceptanceCriteria?: string[];
    appendAcceptanceCriteria?: string[];
    complexity?: "low" | "medium" | "high";
    risk?: "low" | "medium" | "high";
  }>;
  steerTasks?: Array<{
    taskId: string;
    message: string;            // Live RPC steer (rpc_detached) or cancel-with-note + retry (delegation)
  }>;
  retryTasks?: Array<{
    taskId: string;
    hint?: string;              // Persisted into task steeringNotes
    ownedPaths?: string[];      // Optional non-protected scope expansion for scope_violation recovery
  }>;
  skipTaskIds?: Array<{
    taskId: string;
    unblockDependents?: boolean;
  }>;
  approveProposals?: Array<{
    proposalId: string;
    dependsOn?: string[];
    blocks?: string[];
    ownedPaths?: string[];
  }>;
  rejectProposals?: Array<{
    proposalId: string;
    reason?: string;
  }>;
  resume?: boolean;             // Default true when wave is paused on a triageable failure/blocker
  isRemediation?: boolean;      // Engine tracks automatically when wave is paused on a failure reason
  wait?: boolean;               // Default false in UI; true when !ctx.hasUI and resume triggers execution
}
```

#### 4. `troop_inspect` (Sync, Read-Only)

Read-only view into the active or latest wave. Extends the existing `troop_inspect` with `blackboard` so the main window can directly read committed/provisional worker discoveries, decisions, warnings, and contract blockers.

```ts
{
  action: "status" | "task" | "diff" | "logs" | "contracts" | "blackboard";
  taskId?: string;              // Accepts exact ID, unique prefix, or unique title keyword
  limit?: number;               // For logs / blackboard (default 20, max 200)
}
```

#### 5. `troop_control` (Sync Lifecycle)

Run-level lifecycle switches (narrowed cleanly by moving DAG/proposal/amend/diagnose operations into `troop_update`):

```ts
{
  action: "pause" | "resume" | "apply" | "undo" | "stop";
  maxBudgetUsd?: number;        // For resume
  stopActive?: boolean;         // For pause
  force?: boolean;              // For stop (also delete worktrees & branches)
  wait?: boolean;               // For resume in headless mode
}
```

---

### Atomic Live-DAG Mutation (`troop_update`)

Executing all requested edits in one `withLock` + SQLite transaction prevents partial states and scheduler races:

1. **Pre-validation (before any DB or disk write):**
   - Reject if run is already terminal (`completed` / `failed` / `aborted`) with guidance to use `troop_dispatch` (or direct `edit`) instead.
   - **Deterministic `amendContracts` classification via `computeUnifiedDiff(oldContracts, newContracts)`:**
     - **Strictly additive** (zero removed `-` lines): never requires `allowBreaking`, never invalidates already-`integrated` tasks, and bumps `activeContractVersion` on unaffected in-flight tasks unless reset.
     - **Breaking** (any removed/modified `-` lines while ≥1 task is `integrated`): reject if `this.mergeLanePromise !== null` (prevents mid-merge v1/v2 contract races); if `allowBreaking !== true`, abort cleanly and return `{ ok: false, requiresConfirmation: true, affectedIntegratedTasks, contractsUnifiedDiff }` so Pi confirms with the user and reconciles already-`integrated` commits via `addTasks` (already-squashed commits are reconciled by follow-up tasks rather than reset in place). In-flight (`running`, `queued_for_merge`, leased `ready`) tasks not in `whitelistedTaskIds` are reset to pick up the new contract. Step 5 merge-lane commit also verifies `meta.contractVersion === liveRun.contractVersion` as defense-in-depth, and `contracts.md` is rolled back on disk if `store.transaction()` throws.
   - Validate `updateTasks` targets are mutable (`pending`, `ready` with `!leaseHeld`, `blocked`, or `failed`). Reject `running`, `queued_for_merge`, `verifying`, or leased retrying-`ready` tasks with guidance to use `steerTasks`; reject `integrated` tasks with guidance to add a follow-up task in `addTasks`.
   - Validate `beforeTaskIds` against lease deadlock: reject `beforeTaskIds: [Q]` whenever `Q.leaseHeld && ownedPathSetsOverlap(newTask.ownedPaths, Q.ownedPaths)` (which would deadlock `Q`'s merge wait against `newTask`'s dispatch lease).
   - Validate all `addTasks` + `beforeTaskIds` + `updateTasks` paths against `protectedPaths`, intermediate-only `skipPerMergeVerify` (disallowed on remediation tasks), and transitive concurrent `ownedPaths` overlap across all non-terminal tasks (`findConcurrentOwnedPathConflicts()`).
   - Run full-graph `validateDag()` on the post-mutation task set to guarantee acyclicity and valid references.
2. **Handling `verifying_final` race without deadlocking `withLock`:**
   - Never await `finalVerifyPromise` inside `withLock` (since `pauseFinalVerificationOnAbort()` itself acquires `withLock`). Instead, inside `withLock`: abort `verifyAbortController`, collect active `final:verify:*` runner run IDs, transition `verifying_final` → `running`, and commit the mutation atomically. Guard `tick()` with `if (!this.mergeLanePromise && !this.finalVerifyPromise)` so `runMergeLane` never touches `<verifyWt>` while cancelled final-verify tears down. Stop any collected `final:verify:*` runner run ID outside `withLock`, and re-trigger `tick()` when `finalVerifyPromise` finishes cleanup.
3. **Commit & post-commit side effects:**
   - Persist `contracts.md` (if amended, with rollback on failure), commit all task/proposal changes in one SQLite transaction, update `this.pinned.taskFlags` and `this.pinned.contractSha256`, recompute task states (`recomputeTaskStates`), emit a single `dag_mutated` audit event and `plan_updated` scrollback milestone, execute `steerTasks` (including delegation cancel-with-note fallback) in the post-commit phase outside the SQLite transaction, and tick the scheduler.
4. **Autonomous triage vs. manual operator recovery (no lockout bug):**
   - Track turn origin via Pi's `BeforeAgentStartEvent.messageType` (`"user" | "custom"`):
     - **Autonomous triage turns** (`messageType === "custom"` from `pi-troop-wakeup`, or headless `!ctx.hasUI`): `mutateDag()` strictly enforces `maxAutoRemediations`, `maxAutoAmendments`, and `!stagnated` (comparing the incoming failure's signature against the *previously remediated* `run.lastFailureSignature`, persisting the new signature only when remediation is consumed), returning `{ ok: false, humanDecisionRequired: true }` when exhausted or stagnated.
     - **Operator-directed turns** (`messageType === "user"` in `ctx.hasUI`): `mutateDag()` permits manual recovery even after auto-remediations are exhausted/stagnated, clears `lastFailureSignature` on resume, and clears `handledPauseKey` so repeated pause reasons always re-wake cleanly.

---

### Phases & Multi-Wave Execution

Two first-class ways to structure phased work:
1. **Within-wave phases (continuous):** Tasks carry an optional `phase` label (e.g., `"Phase 1: Core Interfaces"`, `"Phase 2: Adapters"`, `"Phase 3: Integration Tests"`) backed by `dependsOn` edges. The below-editor widget, `/troop status`, and scrollback milestones group tasks by phase while the DAG scheduler streams across phase boundaries with zero idle gaps.
2. **Cross-wave phases (human-gated):** When the user wants a review checkpoint between major phases (e.g., *"finish Phase 1 and let me inspect before Phase 2"*), Pi dispatches Wave 1, discusses the landed (or unapplied branch) result on wakeup, and dispatches Wave 2 (automatically passing `baseRef` if Wave 1 remained on an unapplied review branch). Each wave remains independently undoable via `/troop undo`.

---

### Orchestrator Lifecycle, Wakeups & Autonomous Triage

#### Plan Confirmation Policy (Profile-Driven + User Intent)
- If the user explicitly asks to see/approve a plan (e.g., *"plan first"*, *"propose tasks before coding"*, `/troop --plan "..."`) **OR** effective `profile === "thorough"`:
  - Pi uses `troop_scout` as needed, presents the proposed `contracts.md` summary, phases, tasks, and file ownership directly in normal chat markdown, iterates conversationally, and calls `troop_dispatch` only after user confirmation.
- Under `balanced` (default) or `fast` when the user did not ask to gate on a plan:
  - Pi scouts as needed and calls `troop_dispatch` directly.

#### Event-Driven Wakeups (`pi-troop-wakeup`)
Mid-run task completions emit zero-token durable scrollback milestones (`pi-troop-milestone`) and update the live widget—they do **not** wake the main agent. The controller emits `pi-troop-wakeup` (`{ triggerTurn: true, deliverAs: "followUp" }`) in interactive mode (`ctx.hasUI`) only on:

| Event | Main-Window Behavior | Engine Guardrails |
| --- | --- | --- |
| **`completed`** *(after auto-apply)* | Summarize what changed, verification results, landing strategy/SHAs, and `/troop undo` hint. Session immediately returns to normal idle Pi. | Idempotent per `(runId, terminalState)`; updates `.pi/troop/memory.json`. |
| **Triageable failure / blocker** (`final_verify_failed`, persistent `task_failed`, `verifier_escalation`, `contract_amendment` blocker) | Wakeup includes failing command/output, diff stat, worker notes, and `remediationsRemaining`. Main window inspects (`troop_inspect`), autonomously calls `troop_update` (add remediation flow, expand non-protected `ownedPaths` & retry, or amend contracts) when `remediationsRemaining > 0`, and posts a brief 1–2 line chat note explaining what it fixed (in addition to the `plan_updated` scrollback milestone). | Engine enforces `maxAutoRemediations` (default 2), `maxAutoAmendments` (default 1), failure-signature stagnation breaker (same signature halts immediately), `maxBudgetUsd`, and `protectedPaths`. |
| **Human checkpoint** (`budget_exceeded`, breaking `contract_amendment` affecting integrated tasks, `integrity_error`, `setup_required`, `proposal_review` under `thorough`, or exhausted auto-remediations) | Wakeup explicitly marks `humanDecisionRequired: true`. Main window presents the 1-sentence root cause and concrete options and waits for user reply. | Engine refuses autonomous resume until the human condition is resolved (e.g., higher `maxBudgetUsd`, `allowBreaking: true`, or explicit `skip`/`stop`). |
| **`failed`** | Summarize root cause, partial work preserved on integration branch, and next options. | Clean teardown of active workers; integration branch preserved for inspection. |

*Transient noise stays deterministic:* local task retries (`maxRetriesPerTask`), 2-stage stall worker recycling, transient `verifier_error` backoff, lockfile `--offline --frozen-lockfile --ignore-scripts` auto-setup, and clean `/reload` auto-resume continue to run silently in `TroopController` without waking the main window.

---

### Zero Tool Locking & Zero-Idle Overhead

1. **No tool locking (`engageToolLock` / `tool_call` blocking deleted):**
   - Pi's `edit`, `write`, `bash`, and `powershell` tools are **never removed or blocked**—before, during, or after a wave.
   - Immediately after a wave completes and lands, Pi is normal Pi: quick 1-file tweaks happen directly with `edit` with zero wave overhead.
2. **Zero-idle `before_agent_start`:**
   - When no wave is active or warm in the current session, `before_agent_start` returns `undefined` (zero extra tokens). Tool discovery relies solely on the crisp `promptSnippet`s on `troop_scout` and `troop_dispatch` (which explain: edit directly for small/coupled tasks; use `troop_scout` + `troop_dispatch` for multi-file parallelizable work).
   - While a wave is **active** (`running`, `verifying_final`, `paused`), `before_agent_start` injects a compact `[PI-TROOP LIVE WAVE]` block (run ID, status, phases/tasks with live worker action or failure reason, recent blackboard highlights, pending proposals/blockers, budget) plus a **soft guardrail**: *"Route changes related to this active wave through `troop_update` rather than editing overlapping files in the working tree so auto-landing fast-forwards cleanly."* If the working tree *does* get dirty, `apply("auto")` still protects the user non-destructively via `troop/result-<runId>`.
   - While a wave is **warm** (recently completed/failed in this session), `before_agent_start` injects a 2–3 line landing summary (landed SHAs + undo capability, or unapplied review branch name for optional Wave 2 `baseRef` stacking), cleared once the user starts unrelated work or stops/cleans.

---

### Minimal Slash Command Surface

Slash commands stop competing with natural conversation and shrink to **zero-LLM deterministic utilities** plus one optional prompt shortcut:

| Command | Behavior |
| --- | --- |
| `/troop stop [--force]` | Zero-LLM kill switch: immediately aborts any active wave (`--force` also cleans worktrees & branches). Alias: `exit`. |
| `/troop undo` | Zero-LLM safe 1-step rollback of the last applied wave (identical safety preconditions to RFC-0003). |
| `/troop configure [show\|set\|unset\|reset] [--project]` | Interactive 6-choice defaults wizard (`profile`, `model` + `scout`/`worker`/`verifier` overrides, `maxBudgetUsd`, `maxConcurrency`, `autoApply`, project `finalVerifyCommands`). |
| `/troop status [taskRef] [--logs [n]]` | Zero-LLM quick glance at wave progress, phases, budget, or audit logs. |
| `/troop diff [taskRef]` | Zero-LLM quick view of integration or single-task diff. |
| `/troop [--plan] "<goal>"` *(optional shortcut)* | **Thin prompt injector (interactive UI only):** calls `pi.sendUserMessage(..., { deliverAs: "followUp" })` so Pi's main window orchestrates `<goal>` using `troop_scout` and `troop_dispatch` (including `"show and confirm the plan first"` if `--plan` is set). In headless mode (`!ctx.hasUI`), fails cleanly with guidance to pass the goal prompt directly to `pi -p`. Bare `/troop` shows `/troop status` when a wave is active, or `/troop help` when idle. |
| `/troop help` | Compact 10-line command & tool overview. |

Removed: bare `/troop` TUI modal hub, `--force-swarm`, `--no-apply` / `--yes` / `--concurrency` / `--max-budget` goal-command plumbing (all expressible conversationally or via `troop_dispatch` / `/troop configure`), and legacy headless aliases (`plan`, `run`, `approve`, `apply`, `pause`, `resume`, `abort`, `clean`)—with parse-error hints pointing to the replacement tool/command if invoked.

---

### Headless (`pi -p`) & Benchmark Execution

When `!ctx.hasUI` (headless `pi -p` or `bench/compare.ts`):
1. `troop_dispatch` defaults `wait` to `true`, blocking until the wave reaches a settled state (`completed`, `failed`, or `paused` checkpoint) and running controller-level `apply("auto")` on `completed`.
2. If `troop_dispatch` returns a triageable `paused` checkpoint (e.g. `final_verify_failed` with `remediationsRemaining > 0`), Pi's normal agentic loop immediately inspects the error and calls `troop_update(..., resume: true, wait: true)` in the very next turn—running autonomous main-window triage identically to interactive mode without needing `pi-troop-wakeup`!
3. If `troop_dispatch` / `troop_update` returns `completed` or a hard human checkpoint, Pi emits its final summary and `pi -p` exits deterministically.

---

### Engine Changes (`TroopController` & Store)

Most of `TroopController` (`src/controller/controller.ts`) is reused intact. Required additions are tightly scoped:

1. **Additive SQLite column (`src/store-schema.ts` + `src/store.ts`):**
   - `ALTER TABLE tasks ADD COLUMN phase TEXT;` (nullable; backwards compatible with existing v1 DBs).
2. **`TroopController.createFromPlan(plan, opts)` (`src/controller/controller.ts`):**
   - Creates a `SwarmRun` directly in `running` status (skipping `scouting` / `contract_review`), validates the DAG + `ownedPaths` + `protectedPaths`, writes `contracts.md` v1, persists tasks in one transaction, creates `troop/<runId>/integration` from `baseRef ?? HEAD`, pins `PinnedRunIntegrity`, and calls `startLoop()`.
   - Reuses `WorktreeManager`, `WorkerBridgeHost`, `RunnerSessionTracker`, `runMergeLane`, `runFinalVerification`, and `updateRepoMemoryFromRun` unchanged.
3. **`TroopController.mutateDag(mutation)` (`src/controller/controller.ts`):**
   - Single `withLock` + SQLite transaction implementing `troop_update` (`amendContracts`, `addTasks`, `updateTasks`, `steerTasks`, `retryTasks`, `skipTaskIds`, `approveProposals`, `rejectProposals`, `resume`), including `verifying_final` abort-and-requeue when new work arrives during final verification.
4. **Main-window triage delegation (`src/controller/controller.ts`):**
   - Replace automatic hidden-scout spawns inside `triggerAutoRemediationLocked()` (`final_verify_failed`, `verifier_escalation`, `task_failed`) and `triggerAutoContractAmendmentLocked()` (`contract_blocker`) with transitioning cleanly to `paused` carrying structured `triageContext` (`remediationsRemaining`, `failureSignature`, `stagnated`, `failedCommand`, `errorExcerpt`, `blockers`) so the extension wakes up the main window via `pi-troop-wakeup` (or returns from `wait: true` in headless mode).
   - Keep `maxAutoRemediations`, `maxAutoAmendments`, and `lastFailureSignature` stagnation enforcement inside `mutateDag()` so guardrails remain 100% deterministic.
5. **Unlimited spawns by default (`src/controller/worker-lifecycle.ts`, `merge-pipeline.ts`, `controller.ts`, `config.ts`):**
   - `getEffectiveMaxTotalSpawns(run)` returns `run.config.maxTotalSpawns` (`number | undefined`), removing the hidden `computeDynamicMaxTotalSpawns(initialTaskCount)` fallback so `spawn_ceiling` only triggers when explicitly configured (and `resume({ maxTotalSpawns: null })` truly clears it to unlimited).
6. **`setup_required` recovery via `troop_control(action: "resume")`:**
   - When resuming a run paused on `setup_required`, `troop_control` reloads effective trusted config via `resolveRunEffectiveOverridesWithTrust` and forwards any newly configured trusted `worktreeSetupCommand` into `ctrl.resume({ worktreeSetupCommand })`.
7. **Parallel read-only `troop_scout` runner helper (`src/extension/scout-tool.ts`) & prompt (`src/prompts/schemas.ts`):**
   - Update `TROOP_SCOUT_SYSTEM_PROMPT` to a focused read-only codebase researcher prompt (replacing monolithic `ScoutDraft` JSON output). Runs 1..N `troop-scout` subagents concurrently via `RunnerAdapter` and appends `[TROOP REPO CONTEXT]` from `loadEffectiveConfig`, manifest auto-detection, dirty-tree check, and `repo-memory.ts`.
   - Add `TroopController.getBlackboard(opts?)`, `recentBlackboard` + persisted-state-derived `triageContext` (covering ALL failed tasks, surviving `/reload`) on `TroopStatusSnapshot`, `dag_mutated` on `TroopEvent`, and `plan_updated` on `TroopMilestoneKind`.

---

### Security & Safety Invariants

All RFC-0001 / RFC-0003 security boundaries remain strictly fail-closed:
1. **`protectedPaths` immutability:** Neither `troop_dispatch` nor `troop_update` can modify `protectedPaths` or admit/update any task whose `ownedPaths` intersect `protectedPaths`.
2. **Untrusted repo shell command trust gate:** `troop_dispatch` and `troop_update` **do not accept arbitrary shell command strings** (`verifyCommands` is omitted from tool schemas). Verification and worktree setup commands come solely from auto-detected safe defaults (`--ignore-scripts`) or user-trusted `.pi/troop.json` gated by SHA-256 fingerprint confirmation.
3. **Fail-closed verification:** Tool schemas **do not expose `skipVerifier`**. Fresh-context adversarial verification is controlled exclusively by `profile` / `verifierPolicy`. `skipPerMergeVerify: true` is allowed only on intermediate tasks while wave-level `finalVerifyCommands` and `finalAdversarialReview` remain mandatory.
4. **Subagent isolation:** Parent orchestrator tools (`troop_scout`, `troop_dispatch`, `troop_update`, `troop_inspect`, `troop_control`) and `before_agent_start` hooks are never registered when `process.env.PI_SUBAGENT_CHILD === "1"`.
5. **Single-writer & CAS integrity:** SQLite WAL + `withLock` + Git CAS integration-branch verification (`integrity_error`) remain untouched.

---

### Retired Components & Simplifications

| Component | Disposition | Reason |
| --- | --- | --- |
| Troop-locked mode (`engageToolLock`, `releaseToolLock`, `TROOP_BLOCKED_MUTATING_TOOLS`, `tool_call` hook) | **Delete** | Main window is always free; worktrees + fallback landing protect `ctx.cwd`. |
| `src/extension/session-context.ts` (`extractSessionContextForScout`) | **Delete** | Main window *is* the session context. |
| `src/extension/single-agent.ts` | **Delete** | Main window decides directly whether to edit solo vs. call `troop_dispatch`. |
| `src/cli/editor-codec.ts` | **Delete** | Contracts are reviewed & refined natively in chat markdown. |
| `src/extension/review-flows.ts` (`runContractReviewGate`, `runContractAmendmentGate`, `runProposalsInteractiveLoop`) | **Delete** | Replaced by conversational chat + `troop_update`. |
| Bare `/troop` modal hub (`runBareTroopHub` in `extensions/index.ts`) | **Delete** | Replaced by natural conversation + minimal utility commands. |
| Hidden `startScout` / `diagnoseRun` / `draftContractAmendment` LLM loops in `src/controller/contract-lifecycle.ts` | **Retire** *(keep deterministic `applyContractAmendment` / `computeFailureSignature` / `listStaleIntegratedTasks` helpers)* | Main window handles planning, diagnosis, and contract amendments directly. |
| `troop_steer` tool | **Superseded by `troop_update`** | Unified atomic DAG/contract/worker mutation surface. |

## Impact Analysis

pi-troop features and components that this RFC interacts with.

### Planning & Contracts

- [x] Codebase scouting & decomposition (repurposed `troop-scout` into parallel read-only `troop_scout` research tool; main window authors DAG & contracts)
- [x] Contract freeze (frozen via `troop_dispatch`, directly amended via `troop_update` with deterministic stale-task checking)
- [x] Human approval / steering checkpoints (conversational plan review when requested or under `thorough`; 4 hard human checkpoints preserved)

### Task DAG & Scheduling

- [x] Task schema & dependency graph (optional `phase` label; atomic multi-task subgraph insertion & pending task updates in `mutateDag`)
- [x] File ownership & path leasing (fail-fast concurrent overlap validation on `troop_dispatch` and active-lease overlap validation on `troop_update`)
- [x] Dynamic task proposals & re-planning (worker proposals admitted/rejected via `troop_update`; live user-driven flows added mid-wave)
- [x] Retry, backoff, and escalation policies (transient retries stay deterministic; architectural failures wake main window under deterministic remediation/stagnation/budget guardrails)

### Blackboard & Shared State

- [x] On-disk state store & durability / crash recovery (additive `tasks.phase TEXT` column; full `/reload` recovery re-hydrates main window via `before_agent_start` + `troop_inspect`)
- [x] Blackboard entries (exposed read-only to main window via `troop_inspect(action: "blackboard")` and live snapshot highlights)
- [ ] Cross-process worker protocol (unchanged)

### Worker Execution & Isolation

- [ ] Git worktree lifecycle & cleanup (unchanged)
- [x] Worker roles, prompts, and context construction (`troop-scout` prompt updated for focused read-only research; `troop-worker` and `troop-verifier` unchanged)
- [x] Capability ceilings & tool permissions (unchanged for workers/scouts/verifiers; parent tool-lock removed)

### Merge & Verification Gate

- [x] Integration branch & serialized merge queue (`verifying_final` cleanly aborts and re-queues if `troop_update` adds new work mid-final-verify)
- [ ] Rebase / conflict resolution policy (unchanged)
- [x] Deterministic verifiers (auto-detected & trust-gated at `troop_dispatch`; never bypassable via tool args)
- [x] Fresh-context adversarial validation (preserved unchanged inside merge/final-verify gate)

### Runner Backends

- [ ] `RunnerAdapter` interface (unchanged)
- [ ] `pi-subagents` RPC & workflow integration (unchanged)
- [ ] Alternative / direct SDK runners (unchanged)

### Pi Extension & UX

- [x] Commands (`/troop ...`) & LLM tools (5-tool surface `troop_scout`, `troop_dispatch`, `troop_update`, `troop_inspect`, `troop_control`; minimal slash commands; Troop-locked mode deleted)
- [x] TUI widgets & live status views (widget & scrollback milestones updated to show optional `phase` grouping and live plan-update milestones)
- [x] Configuration & budgets (`scout` role naming preserved; `profile` drives plan-confirmation behavior; zero breaking config changes)

## Operations

### Performance & Cost

- **Token multiplier & budget controls:** Eliminating the redundant cold planning scout (and blind diagnosis/amendment scouts) removes 1–3 full repo-scan LLM calls per run. Offloading large-repo exploration to parallel `troop_scout` subagents keeps the main window's context lean and cache-friendly. All `troop_scout`, `troop-worker`, and `troop-verifier` spend continues to be metered against `maxBudgetUsd`.
- **Wall-clock latency & parallelism limits:** Parallel `troop_scout` fan-out speeds up initial exploration; async `troop_dispatch` keeps dependency handoffs zero-latency inside `TroopController` while letting the user continue interacting without blocking.
- **Worktree & disk overhead:** Unchanged (1 active wave per repo, automatic cleanup after landing).

### Observability

- **Configuration changes:** None required for existing users (`troop.json` and `scout` role settings remain valid unchanged).
- **Run artifacts & event logs:** Add `dag_mutated` audit event in `events.jsonl` recording added/updated/skipped task IDs and contract version bumps from `troop_update`.
- **TUI / FleetView visibility:** `pi-troop-milestone` gains a `plan_updated` milestone kind; below-editor widget and `/troop status` group tasks by `phase` when present.

### Compatibility

- **On-disk run state format:** Backwards compatible (`schema_version = 1` with guarded `ALTER TABLE tasks ADD COLUMN phase TEXT`). Existing active runs opened on upgrade recover cleanly.
- **`pi-subagents` RPC / extension API compatibility:** Unchanged (`pi-subagents >= 0.90`, `troop-scout`, `troop-worker`, `troop-verifier` runtime roles).
- **Pi extension API compatibility:** Uses standard `pi.registerTool`, `pi.on("before_agent_start")` (including `event.messageType`), `pi.appendEntry`, `pi.sendMessage`, `pi.sendUserMessage`, `pi.registerCommand`—and *removes* dependency on `pi.getActiveTools` / `pi.setActiveTools` / `pi.on("tool_call")` locking.

## Testing

- **Unit tests:**
  - `TroopController.createFromPlan`: valid DAG launch, concurrent `ownedPaths` overlap rejection, `protectedPaths` rejection, cycle rejection, single-active-wave enforcement.
  - `TroopController.mutateDag`: atomic multi-task flow addition (`addTasks` with intra-batch `dependsOn` + `beforeTaskIds`), `updateTasks` status guards (reject `running`/`integrated`), active-lease `ownedPaths` conflict rejection, additive vs. breaking `amendContracts` (`allowBreaking` gate), `verifying_final` abort-and-requeue race, rollback on partial validation failure.
  - `troop_scout` tool: parallel fan-out, `AbortSignal` cancellation, `[TROOP REPO CONTEXT]` footer formatting (profile, verify commands, protected paths, repo memory).
  - Auto-remediation guardrails: `maxAutoRemediations` cap, failure-signature stagnation breaker, `maxBudgetUsd` gate enforced deterministically during main-window triage.
- **Integration tests:**
  - Full interactive lifecycle with mock `ExtensionAPI` + `FakeRunnerAdapter`: idle (zero `before_agent_start` injection, all tools unlocked) → `troop_scout` → `troop_dispatch` (async) → mid-wave `troop_update` adding a 2-task flow + amending contracts → completion auto-apply + `pi-troop-wakeup` → direct post-wave `edit` with zero locking.
  - Main-window triage flow: seeded `final_verify_failed` wakes main window → main window calls `troop_update` with remediation task → passes and lands; second identical failure trips stagnation breaker and escalates as human checkpoint.
  - Headless (`!ctx.hasUI`) flow: `troop_dispatch` defaults to `wait: true`, pauses on failure, resumes via `troop_update(..., wait: true)`, and settles cleanly with zero `pi-troop-wakeup` turns.
- **Deterministic simulation tests:**
  - `npm run bench:smoke` migrated to `TroopController.createFromPlan` across all 9 scenarios (including `proposal-splice`, `contract-amendment`, `detached-reload`).
- **Fault-injection / failure-mode tests:**
  - `troop_update` racing with `verifying_final` completion and worker merge-lane commit.
  - `/reload` mid-wave followed by `before_agent_start` snapshot re-hydration and `troop_inspect(contracts | blackboard)`.
- **Real-repository dogfooding:**
  - Update `bench/compare.ts` to run `pi -p` against the main-window orchestrator tools directly (no `/troop run` bypass) and compare pass rate, token cost, and wall-clock latency against single-agent Pi on `wave-fanout`, `breaking-refactor`, `anti-swarm-offbyone`, and `modular-commerce`.

## Rollout

- **Phase 1 — Engine Foundation:**
  - Add additive `tasks.phase` column to SQLite schema (`src/store-schema.ts`, `src/store.ts`).
  - Implement `TroopController.createFromPlan(...)` and atomic `TroopController.mutateDag(...)` (including `verifying_final` cancel-and-requeue).
  - Refactor auto-remediation / auto-amendment hooks to pause with structured `triageContext` and enforce guardrails deterministically inside `mutateDag`.
  - Add unit + race-condition tests for `createFromPlan` and `mutateDag`.
- **Phase 2 — 5-Tool Main-Window Orchestrator Surface:**
  - Implement `troop_scout` (parallel read-only `troop-scout` runner + `[TROOP REPO CONTEXT]` footer).
  - Implement `troop_dispatch`, `troop_update`, `troop_inspect` (+ `blackboard`), and slimmed `troop_control` with `wait` auto-detection (`!ctx.hasUI`).
  - Update `before_agent_start` (zero-idle, live wave snapshot + soft guardrail) and `pi-troop-wakeup` triage/checkpoint payloads.
  - Update widget & scrollback milestones for `phase` grouping and `plan_updated`.
- **Phase 3 — Cleanup & Surface Removal:**
  - Remove Troop-locked mode (`engageToolLock`, `tool_call` hook), `session-context.ts`, `single-agent.ts`, `editor-codec.ts`, `review-flows.ts`, bare `/troop` modal hub, and hidden planning/diagnosis/amendment scout loops.
  - Convert `/troop [--plan] "<goal>"` into a thin prompt injector; keep zero-LLM `/troop stop`, `/troop undo`, `/troop configure`, `/troop status`, `/troop diff`, `/troop help`.
- **Phase 4 — Benchmarks, Evals & Docs:**
  - Migrate `bench/runner.ts` (`smoke`) to `createFromPlan`, adapt `bench/scout-eval.ts` to evaluate main-window planning quality (`pi -p` calling `troop_scout` + `troop_dispatch` in dry-run/plan mode, while keeping `--replay` deterministic offline scoring), and migrate `bench/compare.ts` to natural main-window tool orchestration.
  - Update `README.md`, `docs/reference.md`, and `bench/README.md`.
- **Feature flags / opt-in:** None needed; clean minor-version shift with backwards-compatible `troop.json` and SQLite v1 schema.

## Alternatives

1. **Status quo (RFC-0002/0003 split-brain with `/troop` + Troop-locked mode):** Rejected because bypassing the main window forces context re-discovery, awkward single-agent bounce-backs, modal contract review, and frustrating tool lock-in after runs complete.
2. **Per-worker granular tools (`troop_spawn_worker`, `troop_merge`, `troop_verify`) without Wave/DAG orchestration:** Rejected because making the main LLM manually schedule every dependency edge and merge step adds latency, burns orchestrator tokens on deterministic plumbing, and risks weakened verification/ordering invariants.
3. **Synchronous (blocking) `troop_dispatch` in interactive UI:** Rejected because a multi-minute blocking tool call prevents the user from prompting mid-wave to ask questions, steer workers, or inject new flows into the live DAG. (Using `wait: true` strictly as the headless `!ctx.hasUI` default captures the simplicity of sync execution where it is actually needed.)
4. **Thin `troop_start(goal)` wrapper over the existing hidden Scout:** Rejected because it preserves the worst UX failure mode—double-LLM latency, lossy context handoff, and two brains disagreeing on the plan.

## Open Questions

*(All initial design questions resolved; open for fresh-context design review.)*

- **Resolved — Scout research bounds:** Do not artificially bound `troop_scout` query count or tool-call budget; strictly enforce read-only tool permissions (`read`, `grep`, `find`, `ls`, `allowNestedSubagents: false`) and standard run budget/timeout/abort controls.
- **Resolved — Auto-triage chat visibility:** When `pi-troop-wakeup` triggers autonomous main-window triage, emit a brief 1–2 line chat note explaining the fix alongside the `plan_updated` scrollback milestone.
- **Resolved — `bench/scout-eval.ts`:** Adapt `bench/scout-eval.ts` to evaluate main-window planning quality (`troop_scout` + `troop_dispatch` plan/dry-run evaluation) while keeping offline `--replay` working.

## References

- [RFC-0001: Swarm Architecture](./0001-swarm-architecture.md)
- [RFC-0002: Persistent Troop Sessions & Conversational Follow-Ups](./0002-persistent-troop-session.md)
- [RFC-0003: UX Simplification, Bounded Autonomy & Minimal Control Surface](./0003-ux-simplification-and-autonomy.md)
- [Extension Entrypoint](../extensions/index.ts)
- [Orchestrator Tools](../src/extension/orchestrator-tools.ts)
- [Controller](../src/controller/controller.ts)
- [Runtime Roles](../src/runner/runtime-roles.ts)

## Updates

- **2026-12-13:** Initial draft capturing the main-window orchestrator architecture, 5-tool surface (`troop_scout`, `troop_dispatch`, `troop_update`, `troop_inspect`, `troop_control`), atomic live-DAG mutation, removal of Troop-locked mode, and headless `wait` semantics.
- **2026-12-13 (Design Review Fine-Tuning):** Incorporated fresh-context Staff Architect review findings: unified-diff additive vs. breaking `amendContracts` classification, deadlock-free `verifying_final` abort & `beforeTaskIds` lease validation, `BeforeAgentStartEvent.messageType` autonomous vs. operator recovery separation, removed `profile` downgrade bypass & budget-raise bypass on `troop_dispatch`, wired `detectSuggestedFinalVerifyCommands` fallback & `setup_required` resume config reload, added `suppressWakeupForRunId` on `wait: true`, specified `pi.sendUserMessage` UI-only shortcut, and fixed hidden `computeDynamicMaxTotalSpawns` cap so total spawns are genuinely unlimited by default.
