# pi-troop Command, Tool & Configuration Reference

This document covers the RFC-0004 main-window orchestrator workflow, all 5 parent-session tools, minimal `/troop` slash commands, migration notes, environment variables, profiles and configuration, smart landing & `/troop undo`, persistence paths, and extension details.

---

## Main-Window Orchestrator Workflow

Under [RFC-0004](../rfcs/0004-main-window-orchestrator.md), **Pi's current window is the single conversational orchestrator** and **all other agent invocations happen strictly via tool calls**:

1. **Zero tool locking & zero-idle overhead:**
   - Pi's `edit`, `write`, `bash`, and `powershell` tools are **never stripped or blocked** — before, during, or after a wave. Small or tightly coupled changes happen directly in Pi with zero swarm overhead.
   - When no wave is active or warm in the session, `before_agent_start` returns `undefined` (zero extra system-prompt tokens).
   - While a wave is **active** (`running`, `verifying_final`, `paused`), `before_agent_start` injects a compact `[PI-TROOP LIVE WAVE]` block (run ID, status, phases/tasks, live activity or failure reasons, recent blackboard highlights, pending proposals/blockers, budget) plus a soft guardrail to route wave-related changes through `troop_update` so auto-landing fast-forwards cleanly.
   - While a wave is **warm** (recently completed or failed in this session), `before_agent_start` injects a brief 2–3 line landing summary (landed SHAs + `/troop undo` hint, or unapplied review branch for optional Wave 2 `baseRef` stacking).
2. **Parallel read-only research & conversational planning:**
   - Pi calls `troop_scout` to investigate large or unfamiliar areas in parallel without filling the main window with raw file contents.
   - If the user asks to review a plan first (or uses `/troop --plan "<goal>"`), or when effective `profile === "thorough"`, Pi presents the proposed contracts, phases, tasks, and file ownership directly in chat markdown and waits for confirmation before calling `troop_dispatch`. Under `balanced` (default) or `fast` without an explicit plan request, Pi dispatches directly.
3. **Async wave execution & durable scrollback milestones:**
   - `troop_dispatch` validates contracts, DAG acyclicity, disjoint concurrent `ownedPaths`, `protectedPaths`, and project shell command trust **synchronously before creating branches or SQLite state**.
   - Mid-run milestones (`task_integrated`, `plan_updated`, `final_verify_started`, `landed`, checkpoints) appear as compact `pi-troop-milestone` cards in scrollback with **zero LLM token burn** alongside the live below-editor widget (grouped by optional `phase`).
4. **Atomic mid-wave evolution (`troop_update`) & phases:**
   - While a wave is active or paused, Pi can add new multi-task flows (`addTasks` with intra-batch `dependsOn` and `beforeTaskIds`), edit mutable (`pending`/`ready`/`blocked`/`failed`) tasks, amend `contracts.md`, steer/retry/skip workers, or approve/reject worker proposals in a single locked SQLite transaction.
   - Within-wave phases use `phase` labels + `dependsOn` edges for continuous streaming; cross-wave human-gated phases dispatch sequential waves (optionally passing `baseRef` to stack on an unapplied review branch).
5. **Event-driven wakeups & autonomous main-window triage:**
   - Transient retries (`maxRetriesPerTask`), 2-stage stall recycling, transient `verifier_error` backoff, and clean `/reload` recovery stay silent inside `TroopController`.
   - In interactive Pi (`ctx.hasUI`), `pi-troop-wakeup` wakes the main window only on `completed` (after auto-apply), `failed`, triageable pauses (`final_verify_failed`, persistent `task_failed`, `verifier_escalation`, `contract_amendment` blocker), or hard human checkpoints (`budget_exceeded`, breaking `contract_amendment` affecting integrated tasks, `integrity_error`, `setup_required`, `proposal_review` under `thorough`, or exhausted/stagnated auto-remediations).
   - On triageable pauses, Pi inspects (`troop_inspect`) and autonomously mutates the DAG (`troop_update`) under deterministic engine guardrails (`maxAutoRemediations`, `maxAutoAmendments`, failure-signature stagnation breaker, `maxBudgetUsd`, `protectedPaths`). Operator-directed user turns can always recover manually even after autonomous limits are exhausted.
6. **Headless (`pi -p`) operation:**
   - When `!ctx.hasUI`, `troop_dispatch` (and resuming `troop_update` / `troop_control(action: "resume")`) default `wait` to `true`, blocking until a settled state (`completed`, `failed`, or `paused` checkpoint) and running `apply("auto")` on `completed`.
   - On a triageable pause in headless mode, Pi's normal tool loop inspects and calls `troop_update(..., resume: true, wait: true)` in the next turn, exiting deterministically on completion or a hard human checkpoint. Interactive wakeups (`triggerTurn: true`) are never emitted headless.

---

## Parent-Session Orchestrator Tools

`pi-troop` registers exactly **5 tools** on Pi's main agent. None of them are registered inside spawned subagents (`PI_SUBAGENT_CHILD === "1"`).

> **Fail-closed security invariants:** Tool schemas intentionally omit `profile`, `verifyCommands`, `skipVerifier`, and `protectedPaths` overrides. Verification policy comes strictly from user/project config, shell commands come strictly from auto-detected safe defaults or user-trusted `.pi/troop.json`, and neither `troop_dispatch` nor `troop_update` can touch `protectedPaths`.

### 1. `troop_scout` (Sync, Read-Only, Parallelizable)

Spawns 1..N read-only `troop-scout` subagents concurrently (`tools: ["read", "grep", "find", "ls"]`, no write/bash, no nested subagents) to investigate areas of the repository and return concise structured research findings plus a `[TROOP REPO CONTEXT]` footer. Usable before planning or mid-wave.

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `queries` | `Array<ScoutQuery>` | Yes | One or more research queries (unbounded count; executed concurrently up to `maxConcurrency`). |
| `queries[].id` | `string` | No | Optional short label (e.g. `"storage"`, `"api-callers"`). |
| `queries[].topic` | `string` | Yes | Short title of the research area. |
| `queries[].question` | `string` | Yes | Specific architectural or codebase questions to answer. |
| `queries[].focusPaths` | `string[]` | No | Optional repo-relative paths or globs to inspect first. |
| `includeRepoContext` | `boolean` | No | Default `true`: append `[TROOP REPO CONTEXT]` (active profile & `planBeforeDispatch`, `maxConcurrency`, `maxBudgetUsd`, `autoApply`, `protectedPaths`, verification/setup commands, git cleanliness, and bounded `.pi/troop/memory.json` summary). |

Pre-dispatch scout token/cost usage is accumulated in session state and seeded into `TroopController.createFromPlan`'s initial budget (or metered into the active wave when run mid-wave).

### 2. `troop_dispatch` (Async in UI / Auto-Wait in Headless)

Validates a main-window-authored wave plan fail-fast, freezes `contracts.md` (v1), initializes SQLite + integration branch + worktrees, and starts parallel DAG execution.

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `goal` | `string` | Yes | Concise wave goal statement. |
| `contracts` | `string` | Yes | Full markdown content for `contracts.md` (v1). |
| `tasks` | `Array<DispatchTask>` | Yes | Non-empty task DAG (must be acyclic with disjoint concurrent `ownedPaths`). |
| `tasks[].id` | `string` | Yes | Short semantic slug (`^[a-z0-9][a-z0-9_-]*$`, e.g. `"auth-types"`). |
| `tasks[].title` | `string` | Yes | Short imperative task title. |
| `tasks[].phase` | `string` | No | Optional phase label for widget/status grouping (e.g. `"Phase 1: Interfaces"`). |
| `tasks[].description` | `string` | Yes | Complete worker instructions. |
| `tasks[].ownedPaths` | `string[]` | Yes | Non-empty disjoint repo-relative file paths/globs this worker may modify (must not intersect `protectedPaths`). |
| `tasks[].dependsOn` | `string[]` | No | Task IDs that must integrate before this task runs (default `[]`). |
| `tasks[].acceptanceCriteria` | `string[]` | Yes | Non-empty list of concrete verifiable acceptance criteria. |
| `tasks[].complexity` | `"low" \| "medium" \| "high"` | No | Optional complexity tier for `complexityModels` routing. |
| `tasks[].risk` | `"low" \| "medium" \| "high"` | No | Optional risk tier used by adaptive verification. |
| `tasks[].skipPerMergeVerify` | `boolean` | No | Allowed **only** on intermediate breaking-refactor tasks that have at least one downstream dependent; final verification always runs. |
| `baseRef` | `string` | No | Optional base Git ref (e.g. an unapplied `troop/result-<runId>` review branch for Wave 2 stacking). |
| `autoApply` | `boolean` | No | Optional per-wave override for smart auto-landing. |
| `maxBudgetUsd` | `number` | No | Optional tightening budget cap in USD (can set a cap when unset or lower an existing cap; cannot raise an already-configured ceiling). |
| `wait` | `boolean` | No | Default `false` in interactive UI (`ctx.hasUI`); default `true` in headless mode (`!ctx.hasUI`). |

### 3. `troop_update` (Sync Atomic Live-DAG, Contract & Worker Mutation)

Mutates an active or paused wave inside a single `TroopController.withLock(...)` + SQLite transaction. All mutation fields are optional; at least one must be provided. If the wave is currently in `verifying_final` and new/altered work is introduced, final verification is aborted cleanly and re-queued automatically after the new work integrates.

| Parameter | Type | Description |
| --- | --- | --- |
| `amendContracts` | `{ contracts: string; summary: string; allowBreaking?: boolean; whitelistedTaskIds?: string[] }` | Update `contracts.md` deterministically via unified diff. Strictly additive diffs never require `allowBreaking`. Breaking diffs (removed/modified lines while ≥1 task is `integrated`) require `allowBreaking: true` (otherwise returns `{ ok: false, requiresConfirmation: true, affectedIntegratedTasks, contractsUnifiedDiff }`) and reset in-flight tasks not listed in `whitelistedTaskIds`. |
| `addTasks` | `Array<DispatchTask & { beforeTaskIds?: string[] }>` | Insert one or more tasks (may reference existing tasks or sibling tasks in the same batch via `dependsOn`, and splice ahead of mutable tasks via `beforeTaskIds`). Validates acyclicity, `protectedPaths`, concurrent `ownedPaths`, and lease-deadlock safety. |
| `updateTasks` | `Array<{ taskId: string; title?: string; phase?: string \| null; description?: string; appendDescription?: string; ownedPaths?: string[]; dependsOn?: string[]; addDependsOn?: string[]; acceptanceCriteria?: string[]; appendAcceptanceCriteria?: string[]; complexity?: "low" \| "medium" \| "high"; risk?: "low" \| "medium" \| "high" }>` | Edit mutable (`pending`, unleased `ready`, `blocked`, `failed`) tasks. Accepts exact ID, unique prefix, or unique title keyword. |
| `steerTasks` | `Array<{ taskId: string; message: string }>` | Steer active or queued tasks in plain English (live RPC steer in `rpc_detached`, graceful cancel-with-note + retry in `delegation`, or queued prompt injection). |
| `retryTasks` | `Array<{ taskId: string; hint?: string; ownedPaths?: string[] }>` | Re-queue failed (or paused `queued_for_merge`) tasks with an optional steering hint and optional non-protected `ownedPaths` expansion (for `scope_violation` recovery). |
| `skipTaskIds` | `Array<{ taskId: string; unblockDependents?: boolean }>` | Mark mutable tasks as `skipped`, optionally unblocking downstream dependents. |
| `approveProposals` | `Array<{ proposalId: string; dependsOn?: string[]; blocks?: string[]; ownedPaths?: string[] }>` | Admit pending worker-proposed tasks into the DAG with optional dependency/scope overrides. |
| `rejectProposals` | `Array<{ proposalId: string; reason?: string }>` | Reject pending worker-proposed tasks with an optional reason. |
| `resume` | `boolean` | Resume a paused wave after applying mutations (defaults to `true` when paused on a triageable failure/blocker). |
| `wait` | `boolean` | Default `false` in UI; `true` when `!ctx.hasUI` and `resume` triggers execution. |

### 4. `troop_inspect` (Sync, Read-Only)

Read-only inspection of the active or latest wave.

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `action` | `"status" \| "task" \| "diff" \| "logs" \| "contracts" \| "blackboard"` | Yes | What to inspect (`blackboard` exposes committed and provisional worker discoveries, decisions, warnings, and contract blockers). |
| `taskId` | `string` | No | Exact ID, case-insensitive ID, unique prefix, or unique title keyword (required for `"task"`, optional for single-task `"diff"` or `"blackboard"`). |
| `limit` | `number` | No | Max entries for `"logs"` or `"blackboard"` (default `20`, max `200`). |

### 5. `troop_control` (Sync Lifecycle)

Run-level lifecycle switches.

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `action` | `"pause" \| "resume" \| "apply" \| "undo" \| "stop"` | Yes | Lifecycle operation. |
| `maxBudgetUsd` | `number` | No | Optional new USD budget ceiling when calling `"resume"` (operator-directed only; rejected on autonomous turns; e.g. to recover from `budget_exceeded`). |
| `maxTotalSpawns` | `number \| null` | No | Optional new spawn ceiling (positive integer, or `null` to uncap) when calling `"resume"` (operator-directed only; rejected on autonomous turns; e.g. to recover from `spawn_ceiling`). |
| `stopActive` | `boolean` | No | Stop active workers immediately on `"pause"`. |
| `force` | `boolean` | No | On `"stop"`, also delete worktrees and temporary branches. |
| `wait` | `boolean` | No | On `"resume"`, wait for settlement (defaults to `true` when `!ctx.hasUI`). |

When resuming a wave paused on `setup_required`, `troop_control(action: "resume")` reloads effective trusted config and forwards any newly configured trusted `worktreeSetupCommand` automatically.

---

## Minimal `/troop` Slash Commands

Slash commands are deterministic zero-LLM utilities plus one interactive prompt shortcut:

| Command | Description |
| --- | --- |
| `/troop [--plan] "<goal>"` | **Interactive UI shortcut:** injects `<goal>` into Pi's main window via `pi.sendUserMessage(..., { deliverAs: "followUp" })` so Pi orchestrates with `troop_scout` and `troop_dispatch` (`--plan` adds an instruction to present and confirm the plan in chat first). Fails cleanly in headless mode (`!ctx.hasUI`) with guidance to pass the goal prompt directly to `pi -p`. Bare `/troop` prints `/troop status` when a wave is active, or `/troop help` when idle. |
| `/troop stop [--force]` | Zero-LLM kill switch: aborts any active wave immediately without prompting (`--force` also cleans up worktrees and temporary branches). Alias: `/troop exit`. |
| `/troop undo` | Zero-LLM safe 1-step rollback of the last applied wave (refuses cleanly with an exact `git revert` command if branch changed, tree is dirty, or `HEAD` moved). |
| `/troop configure [show\|set\|unset\|reset] [--project]` | Interactive 6-choice defaults wizard plus scriptable sub-actions (see [Configuration](#configuration)). |
| `/troop status [taskRef] [--logs [n]]` | Zero-LLM quick glance at wave progress, phases, task states, budget, single-task details, or recent audit logs. |
| `/troop diff [taskRef]` | Zero-LLM quick view of the integration branch diff or a single task's diff. |
| `/troop help` | Compact command and tool overview. |

### Migration Table (Retired in RFC-0003 & RFC-0004)

Removed commands, tools, and flags fail with a parse error and hint pointing to the replacement:

| Retired | Use Instead |
| --- | --- |
| `troop_steer` tool | `troop_update` (`steerTasks`, `retryTasks`, `addTasks`) or natural follow-up in chat (`troop_dispatch`) |
| Troop-locked mode (auto-stripping `edit`/`write`/`bash`) | Removed — main Pi window always retains direct tools; active waves show a soft guardrail in `before_agent_start` |
| `/troop run "<goal>"`, `/troop plan "<goal>"` | Talk naturally in Pi (or interactive `/troop [--plan] "<goal>"`; in headless `pi -p`, pass the plain goal prompt directly) |
| Bare `/troop` TUI modal hub & `$EDITOR` contract gate | Talk naturally in chat markdown + `/troop status` / `/troop stop` / `/troop undo` |
| `/troop approve`, `apply`, `pause`, `resume`, `abort`, `clean` | Ask Pi (`troop_control` / `troop_update`) or use `/troop stop [--force]` |
| `/troop inspect`, `logs`, `review`, `retry`, `skip`, `proposals`, `amend`, `diagnose`, `steer`, `add-task`, `fail` | `/troop status [taskRef] [--logs [n]]`, `/troop stop`, or ask Pi (`troop_inspect` / `troop_update`) |
| Goal flags `--force-swarm`, `--no-apply`, `--yes`, `--profile`, `--max-budget`, `--concurrency`, `--trust-project-commands`, `--max-spawns` | Express conversationally, pass per-wave overrides on `troop_dispatch`, configure via `/troop configure` / `PI_TROOP_GLOBAL_CONFIG`, or set `PI_TROOP_TRUST_PROJECT_COMMANDS=1` in headless CI |
| Config keys `workerExecutionMode`, `scout/worker/verifier.thinking`, `maxTotalSpawns` (legacy dynamic cap), `stallTimeoutMs`, `maxProposedTasksPerRun`, `maxProposalDepth` | Ignored with a deprecation warning in `/troop configure show`; `maxTotalSpawns` is genuinely unlimited by default unless explicitly set at runtime |

---

## Verification, Landing & `/troop undo`

### Adaptive Verification & Specialized Review Lenses

`verifierPolicy` controls fresh-context `troop-verifier` review:

- **`off`** (`fast` profile) — skips fresh-context LLM review; relies on strict `ownedPaths` scope and verification commands.
- **`adaptive`** (`balanced` default) — runs per-task fresh-context verification selectively based on task risk, diff size/blast radius, contract/interface touches, and failure history (logging `verifier_skipped` when a low-risk task is fast-tracked), followed by a holistic **final adversarial review** (`finalAdversarialReview: true`) across the integrated diff before landing.
- **`always`** (`thorough` profile) — verifies every task plus holistic final adversarial review.

Both per-task and final reviews select specialized **review lenses** (`security`, `contracts`, `test_gaps`, `concurrency`, `correctness`) tailored to changed paths and diff characteristics, recorded in `verifier_verdict` and `final_verifier_verdict` audit events.

### Smart Landing (`apply("auto")`) & Safe `/troop undo`

When `autoApply` is enabled (default `true`), verified commits automatically land on completion via three-tier smart landing:

1. **Fast-forward (`ff`):** If your working tree has no conflicting tracked edits and `HEAD` has not moved, fast-forwards your current branch directly to the verified integration commit.
2. **Clean merge (`merge`):** If your working tree is clean and `HEAD` moved forward, runs `git merge --no-edit`. On any conflict, immediately runs `git merge --abort` to leave your tree untouched and falls through to Step 3.
3. **Non-destructive review branch (`branch`):** If tracked changes or a merge conflict block landing, `pi-troop` **never modifies your working files** — it creates an unchecked-out review branch `troop/result-<runId>` and reports the fallback reason.

Whenever changes land directly onto your branch (`ff`, `merge`, or `cherry-pick`), temporary worktrees/refs are cleaned up and `targetBranch`, `preApplyHeadSha`, and `appliedHeadSha` are persisted in SQLite.

**Safe `/troop undo` preconditions:** `/troop undo` resets your branch back to `preApplyHeadSha` **only** when all four checks pass:
1. Rollback metadata exists for the run (double-undo is refused).
2. Current branch matches `targetBranch` (refuses on detached `HEAD` or after switching branches).
3. Current `HEAD` still equals `appliedHeadSha`.
4. Working tree is clean (`git status --porcelain` is empty).

If any precondition fails, `/troop undo` refuses safely and prints the exact manual `git revert <preApplyHeadSha>..<appliedHeadSha>` command.

---

## Configuration

Settings resolve in order of increasing precedence:

1. Built-in defaults
2. Global config — `~/.pi/agent/troop.json` (or `PI_TROOP_GLOBAL_CONFIG`)
3. Project config — `<repoRoot>/.pi/troop.json`
4. Per-wave `troop_dispatch` overrides (`autoApply`, tightening `maxBudgetUsd`)

Explicit JSON keys always beat profile defaults.

Manage settings with `/troop configure`:

- `/troop configure` — interactive 6-choice wizard:
  1. **`profile`** — `fast` \| `balanced` *(default)* \| `thorough`
  2. **model** — one `provider/model[:thinking]` for all roles, plus `[Customize scout / worker / verifier roles]` (the `scout` role name is preserved for `troop_scout` backwards compatibility)
  3. **`maxBudgetUsd`** — `$5` / `$10` / `$25` / Custom / Unlimited
  4. **`maxConcurrency`** — parallel worker and `troop_scout` query limit
  5. **`autoApply`** — auto-land verified runs vs keep on the integration branch
  6. **`finalVerifyCommands`** — **project scope only**; auto-suggested from `package.json`, `Cargo.toml`, `pyproject.toml`, or `Makefile`
- `/troop configure show` — active profile, effective values with source tags `[profile|global|project|default]`, and deprecation warnings for retired keys
- `/troop configure set <key> <value> [--project]` — e.g. `profile thorough`, `worker.model anthropic/claude-sonnet-4:high`, `maxConcurrency 6`, `autoApply false`
- `/troop configure unset <key> [--project]` / `reset [--project]` — clear or reset saved settings

### Profiles

| Setting | `fast` | `balanced` *(default)* | `thorough` |
| --- | --- | --- | --- |
| Default thinking (when a model has no `:thinking` suffix) | `low` | `medium` | `high` |
| `verifierPolicy` | `off` | `adaptive` | `always` |
| `finalAdversarialReview` | `false` | `true` | `true` |
| `requireFreshVerifier` | `false` | `true` | `true` |
| `proposalPolicy` | `auto_admit` | `auto_admit` | `human_gate` |
| Conversational plan confirmation (`planBeforeDispatch`) | `false` | `false` | `true` |
| `maxAutoRemediations` | `1` | `2` | `2` |
| `maxAutoAmendments` | `1` | `1` | `1` |

### Configurable Keys & Spawn Policy

- **Tier 1 (wizard):** `profile`, `scout.model`, `worker.model`, `verifier.model`, `maxConcurrency`, `maxBudgetUsd`, `autoApply`, `finalVerifyCommands`
- **Tier 2 (JSON / `configure set` escape hatches):** `verifierPolicy`, `finalAdversarialReview`, `complexityModels`, `proposalPolicy`, `requireFreshVerifier`, `maxAutoRemediations`, `maxAutoAmendments`, `scoutToolBudget`, `verifierToolBudget`, `subagentTimeoutMs`, `worktreeNodeModulesMode`, `worktreeSetupCommand`, `perMergeVerifyCommands`, `protectedPaths`, `preserveVerifyCachePaths`

Key notes:
- **Unlimited spawns by default:** `maxTotalSpawns` is `undefined` (genuinely unlimited) by default — the legacy `max(32, tasks × 5)` dynamic cap has been removed. Economic safety is enforced via `maxBudgetUsd`, per-task retry ceilings, and the failure-signature stagnation breaker.
- **`scout` role naming preserved:** `roleModels["troop-scout"]` and `scout.model` configure the read-only subagents spawned by `troop_scout`, maintaining 100% config backwards compatibility.
- **Model specs & complexity routing:** Model keys accept `provider/model[:thinking]` (e.g. `anthropic/claude-sonnet-4:high`). Optional `complexityModels` maps task complexity (`low`, `medium`, `high`) to worker model/thinking overrides while inheriting `worker.model` for unspecified tiers.
- **Unlimited caps by default:** `maxBudgetUsd`, `subagentTimeoutMs`, `scoutToolBudget`, and `verifierToolBudget` default to unlimited (`null` / `none` overrides a global cap back to unlimited; `unset` inherits).
- **Auto-selected worker mode:** Uses `rpc_detached` when `pi-subagents` advertises `suppressNotify`, otherwise `delegation`.

### Project Command Trust

Shell commands in `<repoRoot>/.pi/troop.json` (`worktreeSetupCommand`, `perMergeVerifyCommands`, `finalVerifyCommands`) are never executed blindly:
- In interactive UI (`ctx.hasUI`), `troop_dispatch` prompts once per SHA-256 command fingerprint (`ctx.ui.confirm`) and re-prompts whenever any command changes.
- In headless mode (`!ctx.hasUI`), untrusted project shell commands **fail loudly** unless the host sets `PI_TROOP_TRUST_PROJECT_COMMANDS=1` (honored for that process only without persisting trust).

---

## Environment Variables

| Variable | Scope | Description |
| --- | --- | --- |
| `PI_TROOP_GLOBAL_CONFIG` | Host / CI / Bench | Absolute or relative path to a global `troop.json` file overriding `~/.pi/agent/troop.json`. Allows benchmarks and CI harnesses to configure `profile`, models, budgets, and concurrency without touching scenario repositories. |
| `PI_TROOP_TRUST_PROJECT_COMMANDS` | Host / CI | Set to `1` to authorize untrusted project shell commands in `<repoRoot>/.pi/troop.json` during headless (`!ctx.hasUI`) runs without persisting trust. Never settable by an LLM tool call. |
| `PI_TROOP_DRY_RUN_DISPATCH` | Bench / Eval | Set to `1` to run `troop_dispatch` in dry-run evaluation mode: executes full pre-flight validation, writes `<repoRoot>/.pi/troop/dry-run-plan.json` (`{ goal, contractsMarkdown, tasks, swarmRecommendation }`), and returns without creating Git branches or spawning workers. |
| `PI_SUBAGENT_CHILD` | Internal | Set to `1` inside spawned subagents; causes `pi-troop` to skip registering parent orchestrator tools and `before_agent_start` hooks so workers retain clean isolated toolsets. |

---

## Persistence

- **Run state:** Stored per run under `<repoRoot>/.pi/troop/<runId>/` (`state.sqlite`, `contracts.md`, `events.jsonl`; automatically added to `.git/info/exclude`). Persists `tasks.phase`, `targetBranch`, `preApplyHeadSha`, `appliedHeadSha`, and per-task steering notes.
- **Cross-run repo memory:** Stored at `<repoRoot>/.pi/troop/memory.json` (git-excluded). Surfaced compactly in `troop_scout`'s `[TROOP REPO CONTEXT]` footer so future waves inherit repo conventions, verify commands, and past pitfalls.
- **Worktrees:** Isolated worker and verification worktrees live in your OS cache directory (`~/Library/Caches/pi-troop/worktrees` on macOS, `~/.cache/pi-troop/worktrees` on Linux).
- **Config:** Saved in `~/.pi/agent/troop.json` (global, overridable via `PI_TROOP_GLOBAL_CONFIG`) and `<repoRoot>/.pi/troop.json` (project).

---

## Extension Footprint & Caveats

### What `pi-troop` adds to Pi

- **Slash command:** `/troop` (minimal deterministic utilities + interactive prompt shortcut)
- **Parent-session orchestrator tools (main Pi session only; skipped when `PI_SUBAGENT_CHILD === "1"`):** `troop_scout`, `troop_dispatch`, `troop_update`, `troop_inspect`, `troop_control`
- **Subagent roles:** registers `troop-scout` (read-only research), `troop-worker`, and `troop-verifier` with `pi-subagents` (worker coordination tools are loaded only inside spawned worker subagents)
- **Scrollback & wakeup rendering:**
  - `pi-troop-milestone` (`pi.appendEntry` + `pi.registerEntryRenderer`) for durable mid-run milestone cards with zero LLM token overhead
  - `pi-troop-wakeup` (`pi.sendMessage(..., { triggerTurn: true })` + `pi.registerMessageRenderer`) for interactive-only completion, failure, triageable pause, and human checkpoint wakeups
- **Widget & status:** live below-editor swarm progress (grouped by optional `phase`) while active; clears automatically when idle
- **Events hooked:**
  - `session_start`: registers roles and reconciles any active wave across restarts or `/reload`
  - `before_agent_start`: returns `undefined` when idle; injects compact `[PI-TROOP LIVE WAVE]` snapshot + soft guardrail while active, or a 2–3 line warm landing summary right after completion
  - `session_shutdown`: cleans up active controllers and disposes registered roles
- **No `tool_call` blocking / tool locking**, **no `pi.on("input")` hijacking**, and **no global Pi keybindings**.

### Dependencies & Caveats

- Requires **Node.js `>= 24.0.0`**, **Git**, **Pi (`@earendil-works/pi-coding-agent >= 1.9.0`)**, and **`pi-subagents >= 0.90.0`** loaded in your Pi session.
- Requires a Git repository. `troop_dispatch` branches from committed `HEAD` (or `baseRef`); `troop_scout`'s `[TROOP REPO CONTEXT]` flags dirty working trees before dispatch, and `apply("auto")` falls back non-destructively to `troop/result-<runId>` if tracked changes or a conflict prevent clean landing.
- Active-worker `/reload` survival and live RPC steering require `rpc_detached` (auto-selected when `pi-subagents` advertises `suppressNotify`); `delegation` falls back to graceful cancel-with-note + retry.
