# pi-troop Command & Configuration Reference

This document covers the live conversational workflow, primary `/troop` commands, Pi orchestrator tools, headless/scripting aliases, CLI flags, profiles and configuration, persistence paths, and extension details.

---

## Conversational Workflow (Troop-Locked Live Orchestrator)

`pi-troop` keeps **Pi's own main agent alive** as a **Troop-locked live orchestrator** during and after a swarm run — routing all mutations, follow-ups, and git landing actions through Troop until you explicitly exit with `/troop stop`:

1. **Launch with automatic chat context & single-agent fast-path:** Run `/troop "<goal>"` (add `--plan` to review contracts before execution, `--no-apply` to keep commits on the integration branch, or `--force-swarm` to override single-agent routing). Recent Pi chat turns and mentioned repo-relative file paths are summarized and passed to the scout automatically (excluding raw tool dumps and internal `pi-troop` entries). If the scout recommends single-agent execution (`recommended: false`), interactive runs abort the draft cleanly, release the Troop tool lock, and hand the goal, rationale, and contract notes back to Pi's main agent in-session; headless runs collapse multi-task drafts into a single scoped worker task.
2. **Troop-locked tool session:** Whenever a Troop run is active or warm (`scouting`, `contract_review`, `running`, `verifying_final`, `paused`, `completed`, `failed`), `pi-troop` snapshots your original active tool list once via `pi.getActiveTools()`, removes direct mutating/shell tools (`edit`, `write`, `bash`, `powershell`, and mutating aliases) via `pi.setActiveTools()`, and engages a defense-in-depth `pi.on("tool_call")` guardrail. Read-only tools (`read`, `grep`, `find`, `ls`) plus `troop_inspect`, `troop_steer`, and `troop_control` stay active. Running `/troop stop` (or `troop_control(action: "stop")`), `/troop abort`, `/troop clean`, exiting to single-agent fast-path, or ending the session restores your exact saved tool list. Inside spawned worker subagents (`PI_SUBAGENT_CHILD === "1"`), `pi-troop` exits immediately so workers retain full editing/shell tools inside their isolated worktrees.
3. **Durable mid-run scrollback milestones & semantic slugs:** Meaningful run events (scouting plan started, single-agent fast-path routing, task integrated, failure/escalation/pause checkpoint, final verification started, landing outcome) are written directly to Pi's chat scrollback as compact `pi-troop-milestone` cards with **zero LLM token bloat**. Tasks use short semantic slugs (e.g. `auth-api`, `sync-tests`), and the widget displays active reviewers as `◆ review <taskId>`.
4. **Steer, inspect, follow up & recover in plain English:** While a run is active or warm in the session, `pi.on("before_agent_start")` injects a compact live snapshot (goal, status, tasks, pause reason, budget, landing status) plus Troop-first orchestrator rules. Task references in `/troop status`, `/troop diff`, `troop_inspect`, `troop_steer`, and `troop_control` resolve by exact ID, case-insensitive ID, unique prefix (e.g. `auth` → `auth-api`), or unique title keyword:
   - *"How is task 2 going? Show me its diff."* → `troop_inspect` + read-only tools
   - *"Tell the storage worker to keep the sync fallback export."* → `troop_steer`
   - *"Raise budget to $15 and continue"*, *"Skip docs"*, *"Apply the review branch"*, or *"Exit Troop mode"* → `troop_control`
   - Any follow-up implementation, tweak, or bugfix → `troop_steer(action: "followup")`, carrying forward warm contracts, diff stat, task summaries, and blackboard highlights (and stacking onto the unapplied review/integration branch if the prior wave was not yet applied).
   - When idle (no active or warm run), `before_agent_start` returns `undefined` for zero overhead.
5. **Automatic landing & reactive summary:** When a run finishes (across uninterrupted `/troop "<goal>"`, `--plan` / `plan`, and paused-then-resumed runs), the controller automatically runs smart landing (`apply("auto")`) and — in interactive Pi (`ctx.hasUI`) — wakes Pi's main agent up once via `pi-troop-wakeup` to deliver a crisp summary of what changed, what passed verification, how it landed, and how to roll back with `/troop undo`. Interactive pause checkpoints also trigger a wakeup explaining the cause and options.
6. **Headless safety (`!ctx.hasUI`):** Non-interactive and CI runs **never** trigger LLM wakeup turns (`triggerTurn: true`) and never block on interactive prompts. Untrusted project shell commands fail loudly instead of being silently skipped (see [Project Command Trust](#project-command-trust)).

---

## Primary Commands

| Command | Description |
| --- | --- |
| `/troop "<goal>" [flags]` | Default 1-command run: scouts the repo, freezes contracts, runs workers in parallel, verifies, and auto-applies cleanly. See [Goal Flags](#goal-flags) |
| `/troop` | Bare contextual TUI hub (`ctx.ui.select`) when a run exists in interactive Pi: contract review, status/diff, pause/resume, budget bumps, recovery actions for escalated failures (retry with hint, skip & continue, amendment review), apply/undo, stop, configure, help. Prints compact primary help when idle or headless |
| `/troop status [taskRef] [--logs [limit]]` | Run progress, task states (with inline 1-line failure reasons), and budget usage. Pass `taskRef` (exact ID, unique prefix, or unique title keyword) to drill into one task, `--logs [limit]` for recent audit log entries |
| `/troop diff [taskRef]` | Inspect the integration branch diff or a single task's diff (accepts exact ID, unique prefix, or unique title keyword) |
| `/troop undo` | Safe 1-step rollback of the last applied run (refuses cleanly with an exact `git revert` command if branch changed, tree is dirty, or `HEAD` moved) |
| `/troop stop [--force]` | Zero-LLM kill switch: aborts the active run immediately without prompting (`--force` also cleans up worktrees and temporary branches). Alias: `/troop exit` |
| `/troop configure [show\|set\|unset\|reset] [--project]` | 6-choice setup wizard; sub-actions for scripting (see [Configuration](#configuration)) |
| `/troop help [--all]` | Show compact primary command card; pass `--all` to also list headless/scripting aliases |

> **Tip:** Wrapping your goal in quotes (e.g. `/troop "clean up auth module"`) guarantees it will never collide with subcommand names such as `clean`, `apply`, or `status`. Unquoted multi-word goals also work whenever the first word isn't a subcommand. Both `--flag value` and `--flag=value` syntax are supported.

### Contract Review (`--plan`)

With `--plan` (or `planByDefault` under the `thorough` profile in interactive Pi), the run pauses at contract review and shows a readable structured excerpt of `contracts.md` (interfaces, invariants, verification commands) with:

- `[Approve & run]` — proceeds through execution, verification, and auto-apply identically to a normal `/troop "<goal>"` run
- `[View full contracts.md]` — scrollable full view
- `[Edit contracts.md in $EDITOR]` — edits the raw markdown directly (no embedded JSON)
- `[Revise with feedback]` — plain-text feedback triggers a re-scout
- `[Abort]`
- `[Run single-agent instead (Recommended)]` — placed first when the scout does not recommend a swarm; aborts/cleans the draft and hands off directly to Pi's main agent in-session

Pressing Esc asks `[Keep draft paused | Abort draft]` so drafts are never silently stranded. Headless scripts use `/troop approve` or `/troop abort`.

### Adaptive Verification & Specialized Review Lenses

`pi-troop` supports three verifier policies via `verifierPolicy`:

- **`off`** (`fast` profile) — skips fresh-context LLM review; relies on strict file scope and verification commands.
- **`adaptive`** (`balanced` default) — runs per-task fresh-context verification selectively based on task risk, diff size/blast radius, contract/interface touches, and failure history (logging `verifier_skipped` in audit logs when a low-risk task is safely fast-tracked), then runs a holistic **final adversarial review** (`finalAdversarialReview: true`) across the integrated diff before landing.
- **`always`** (`thorough` profile) — verifies every task plus holistic final adversarial review.

Both per-task and final reviews select specialized **review lenses** (`security`, `contracts`, `test_gaps`, `concurrency`, `correctness`) tailored to the changed paths and diff characteristics, recorded in `verifier_verdict` and `final_verifier_verdict` audit events.

### Pause Checkpoints

Runs pause for a human only on: plan/contract review (opt-in), untrusted project shell commands, the budget ceiling (`budget_exceeded`), operator pauses, and escalated failures after bounded auto-remediation is exhausted. Resolve them from the bare `/troop` hub or by asking Pi. The `integrity_error` pause means the integration ref `refs/heads/troop/<runId>/integration` diverged externally; it is a hard checkpoint — inspect with `/troop diff` and `/troop status --logs`, then `/troop stop`.

### Auto-Apply, Smart Landing & Safe `/troop undo`

When `autoApply` is enabled (the default), the controller's completion listener lands verified commits automatically across **all** paths — `/troop "<goal>"`, `--plan` / `/troop plan`, and paused-then-resumed runs — using three-tier smart landing (`apply("auto")`):

1. **Fast-forward (`ff`):** If your working tree is clean and `HEAD` has not moved, fast-forwards your current branch directly to the verified integration commit.
2. **Clean merge (`merge`):** If your working tree is clean and `HEAD` moved forward, runs `git merge --no-edit`. If any merge conflict occurs, `pi-troop` immediately runs `git merge --abort` to leave your working tree untouched and falls through to Step 3.
3. **Non-destructive review branch (`branch`):** If your working tree is dirty or a merge conflicts, `pi-troop` **never modifies your working files** — it creates an unchecked-out review branch `troop/result-<runId>` and reports the exact fallback reason so you can inspect with `/troop diff` and merge manually later.

Whenever changes land directly onto your branch (`ff`, `merge`, or `cherry-pick`), `pi-troop` cleans up temporary worktrees/refs and persists `targetBranch`, `preApplyHeadSha`, and `appliedHeadSha` in SQLite.

**Safe `/troop undo` guarantees:** `/troop undo` resets your branch back to `preApplyHeadSha` **only** when all four preconditions hold:
1. Rollback metadata (`preApplyHeadSha` and `appliedHeadSha`) exists for the run (double-undo is refused).
2. Your current branch matches `targetBranch` (refuses on detached `HEAD` or after switching branches).
3. Current `HEAD` still equals `appliedHeadSha` (no newer commits stacked on top).
4. Your working tree is clean (`git status --porcelain` is empty).

If any precondition fails, `/troop undo` never runs `git reset --hard`; it refuses safely and prints the exact manual `git revert <preApplyHeadSha>..<appliedHeadSha>` command.

Pass `--no-apply` per run or run `/troop configure set autoApply false` to always inspect before applying.

---

## Pi Orchestrator Tools

`pi-troop` registers three focused tools on Pi's main agent so you can inspect, steer, and control runs in plain English. These tools are **never** registered inside spawned worker subagents (`PI_SUBAGENT_CHILD === "1"`).

### `troop_inspect`

Read-only inspection of the active or latest Troop run.

| Parameter | Type | Description |
| --- | --- | --- |
| `action` | `"status" \| "task" \| "diff" \| "logs" \| "contracts"` | What to inspect |
| `taskId` | `string` *(optional)* | Target task ID, unique prefix, or unique title keyword for `"task"` or single-task `"diff"` |
| `limit` | `number` *(optional)* | Max recent audit log entries for `"logs"` |

### `troop_steer`

Steer active/queued workers, retry failed tasks with hints, or kick off a follow-up wave.

| Parameter | Type | Description |
| --- | --- | --- |
| `action` | `"steer_task" \| "retry_task" \| "followup"` | Steering operation |
| `taskId` | `string` *(optional)* | Target task ID, unique prefix, or unique title keyword (required for `"steer_task"` and `"retry_task"`) |
| `message` | `string` | Plain-English steering instruction, retry hint, or follow-up goal |

- **`steer_task`:** Sends a live RPC steer when the worker is running in `rpc_detached` mode. In `delegation` mode (not live-steerable), it persists your note on the task, gracefully cancels the active worker, re-queues the task without burning failure escalation, and injects your note directly into the worker's prompt. On `pending`/`queued` tasks, it attaches the note for prompt injection on dispatch.
- **`retry_task`:** Persists your hint onto the task's steering notes, re-queues the failed task, and auto-resumes if the run was paused on `task_failed`.
- **`followup`:** Launches a follow-up swarm run carrying forward warm contracts, diff stat, task summaries, and blackboard highlights after a previous run finishes. If the prior completed run has unapplied commits on a review/integration branch (`fallback_branch`, `skipped`, or `failed` auto-apply), the follow-up wave automatically stacks on top of that branch (`baseRef`) so prior commits are preserved.

### `troop_control`

Deterministic lifecycle and checkpoint control invoked by Pi on your behalf. Never bypasses `protectedPaths` or untrusted repository shell command trust gates.

| Parameter | Type | Description |
| --- | --- | --- |
| `action` | `"pause" \| "resume" \| "skip_task" \| "approve_proposal" \| "reject_proposal" \| "amend_contract" \| "diagnose" \| "apply" \| "undo" \| "stop"` | Control operation |
| `taskId` | `string` *(optional)* | Task ID, unique prefix, or unique title keyword for `"skip_task"` |
| `proposalId` | `string` *(optional)* | Proposal ID for `"approve_proposal"` / `"reject_proposal"` |
| `reason` | `string` *(optional)* | Optional reason (for `"reject_proposal"`) or feedback (for `"amend_contract"`) |
| `allowBreaking` | `boolean` *(optional)* | For `"amend_contract"`: set `true` only after user confirms resetting already-integrated tasks |
| `maxBudgetUsd` | `number` *(optional)* | New USD budget ceiling when calling `"resume"` |
| `stopActive` | `boolean` *(optional)* | Stop active workers immediately on `"pause"` |
| `unblockDependents` | `boolean` *(optional)* | Unblock dependent tasks on `"skip_task"` |
| `force` | `boolean` *(optional)* | Also clean up worktrees and temporary branches on `"stop"` |

---

## Goal Flags

Accepted on `/troop "<goal>"` and the scripting aliases `run` and `plan`. Both `--flag value` and `--flag=value` work.

| Flag | Description |
| --- | --- |
| `--plan` | Gate on interactive contract & task review before execution (still auto-applies on completion unless `--no-apply` is set) |
| `--no-apply` | Keep verified commits on the integration branch instead of auto-landing |
| `--yes` | Skip interactive confirmation prompts (for headless/scripted runs) |
| `--profile <fast\|balanced\|thorough>` | Intent profile for this run (see [Profiles](#profiles)) |
| `--max-budget <usd\|none>` | Maximum estimated spend in USD before pausing (default: unlimited) |
| `--concurrency <n>` | Maximum parallel workers |
| `--trust-project-commands` | Honor untrusted `.pi/troop.json` shell commands for this run only, without persisting trust (required headless) |

Advanced flags:

| Flag | Description |
| --- | --- |
| `--force-swarm` | Force swarm execution even when the scout recommends single-agent (disables interactive fast-path handoff and headless single-task collapse) |
| `--subagent-timeout <ms\|none>` | Hard per-subagent timeout in ms (`1..2147483647`; default: unlimited) |
| `--scout-tool-budget <soft/hard\|hard\|none>` | Read/search tool-call cap for `troop-scout` (default: unlimited) |
| `--verifier-tool-budget <soft/hard\|hard\|none>` | Read/search tool-call cap for `troop-verifier` (default: unlimited) |
| `--no-verifier` | Skip fresh-context verifier review before merging |
| `--proposal-policy <human_gate\|auto_admit>` | Require manual approval or auto-admit worker task proposals |
| `--scout-model <provider/model[:thinking]\|inherit>` | Override the scout model (optional inline thinking level `off\|minimal\|low\|medium\|high\|xhigh\|max`) |
| `--worker-model <provider/model[:thinking]\|inherit>` | Override the worker model |
| `--verifier-model <provider/model[:thinking]\|inherit>` | Override the verifier model |

Example:

```text
/troop --plan --max-budget=15 --scout-model anthropic/claude-opus-4:high --worker-model anthropic/claude-sonnet-4:medium "Refactor storage layer"
```

Worker execution mode is auto-selected (`rpc_detached` when `pi-subagents` advertises `suppressNotify`, else `delegation`), and the subagent spawn ceiling is derived dynamically as `max(32, tasks × 5)`.

---

## Headless & Scripting Aliases (`/troop help --all`)

Hidden from default `/troop help` and Tab completion; intended for CI and scripts:

| Command | Description |
| --- | --- |
| `/troop plan <goal> [flags]` | Same as `/troop --plan "<goal>"` |
| `/troop run <goal> [--yes] [--plan] [--no-apply] [flags]` | Same as `/troop "<goal>"` |
| `/troop approve` | Approve a run waiting in contract review |
| `/troop apply [auto\|ff\|merge\|cherry-pick\|branch] [branch]` | Manually land a completed run (normally automatic) |
| `/troop pause [--stop-active]` | Pause the active run (optionally stopping active workers) |
| `/troop resume [--max-budget <usd\|none>] [--max-spawns <n\|none>] [--worktree-setup "<cmd>"]` | Resume a paused run; `--max-spawns` exists only to recover from a `spawn_ceiling` pause |
| `/troop abort` | Abort the active run |
| `/troop clean [--delete-branches]` | Remove leftover worktrees (and optionally temporary branches); normally automatic after landing |

### Removed in Phase B

These now fail with a parse error and a hint:

| Removed | Use instead |
| --- | --- |
| `/troop inspect <taskId>` | `/troop status <taskId>` |
| `/troop logs [limit]` | `/troop status --logs [limit]` |
| `/troop review` | Bare `/troop` (headless: `/troop approve` / `/troop abort`) |
| `/troop retry`, `skip`, `proposals`, `amend`, `diagnose` | Bare `/troop` hub recovery actions, or ask Pi naturally |
| `/troop steer` | Tell Pi in chat (`troop_steer`) |
| `/troop add-task` | Follow-up goal (ask Pi, `troop_steer` `followup`) |
| `/troop fail` | `/troop stop` |
| `--worker-mode` | Auto-selected by runner capability |
| `--scout-thinking`, `--worker-thinking`, `--verifier-thinking` | Inline `provider/model:thinking` or `--profile` |
| `--max-spawns` (goal commands) | Dynamic ceiling `max(32, tasks × 5)`; use `--max-budget` for cost control |
| Config keys `workerExecutionMode`, `scout/worker/verifier.thinking`, `maxTotalSpawns`, `stallTimeoutMs`, `maxProposedTasksPerRun`, `maxProposalDepth` | Ignored with a deprecation warning in `/troop configure show`; legacy `roleModels.<role>.thinking` migrates onto the role model spec automatically |

---

## Configuration

Settings resolve in order of increasing precedence:

1. Built-in defaults
2. Global config — `~/.pi/agent/troop.json`
3. Project config — `<repoRoot>/.pi/troop.json`
4. Per-run CLI flags

Explicit JSON keys and CLI flags always beat profile defaults.

Manage settings with `/troop configure`:

- `/troop configure` — interactive wizard with exactly 6 choices:
  1. **`profile`** — `fast` \| `balanced` *(default)* \| `thorough`, showing the settings each implies
  2. **model** — one `provider/model[:thinking]` for all roles, plus `[Customize scout / worker / verifier roles]`
  3. **`maxBudgetUsd`** — `$5` / `$10` / `$25` / Custom / Unlimited
  4. **`maxConcurrency`** — parallel worker limit
  5. **`autoApply`** — auto-land verified runs vs keep on the integration branch
  6. **`finalVerifyCommands`** — **project scope only**; auto-suggested from `package.json`, `Cargo.toml`, `pyproject.toml`, or `Makefile`

  The wizard refuses to save shell commands or `protectedPaths` to global config.
- `/troop configure show` — active profile, effective values with their source `[profile|global|project|default]`, and deprecation warnings for retired keys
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
| Plan gate by default (interactive only) | `false` | `false` | `true` |
| `maxAutoRemediations` | `1` | `2` | `2` |
| `maxAutoAmendments` | `1` | `1` | `1` |

### Configurable Keys

- **Tier 1 (wizard):** `profile`, `scout.model`, `worker.model`, `verifier.model`, `maxConcurrency`, `maxBudgetUsd`, `autoApply`, `finalVerifyCommands`
- **Tier 2 (JSON / `configure set` escape hatches):** `verifierPolicy`, `finalAdversarialReview`, `complexityModels`, `proposalPolicy`, `requireFreshVerifier`, `maxAutoRemediations`, `maxAutoAmendments`, `scoutToolBudget`, `verifierToolBudget`, `subagentTimeoutMs`, `worktreeNodeModulesMode`, `worktreeSetupCommand`, `perMergeVerifyCommands`, `protectedPaths`, `preserveVerifyCachePaths`

Model keys accept `provider/model[:thinking]` (e.g. `anthropic/claude-sonnet-4:high`). Optional **`complexityModels`** maps task complexity (`low`, `medium`, `high`) to worker model/thinking overrides (e.g. `{"low": {"model": "anthropic/claude-haiku-4", "thinking": "low"}, "high": {"model": "anthropic/claude-opus-4", "thinking": "high"}}`), letting the scout route boilerplate tasks to faster models and high-complexity tasks to stronger models while inheriting `worker.model` for unspecified tiers. `maxBudgetUsd`, `subagentTimeoutMs`, `scoutToolBudget`, and `verifierToolBudget` default to **unlimited**. Configure `maxBudgetUsd` with a positive USD amount (e.g. `15.5`), `subagentTimeoutMs` with a hard per-subagent timeout in milliseconds (`1..2147483647`; when unlimited, `pi-troop` explicitly sends `2147483647` ms so `pi-subagents` never applies its 30-minute default timeout), and `scoutToolBudget`/`verifierToolBudget` with `<soft>/<hard>` (e.g. `25/40`), `<hard>` (e.g. `40`), or a JSON object (`{"soft":25,"hard":40}` or `{"hard":40}`). These caps accept `none`/`unlimited` (saved as `null`, allowing project config or CLI flags to override a global cap back to unlimited while `unset` inherits).

Legacy config files containing retired keys still load without error; those values are ignored (see [Removed in Phase B](#removed-in-phase-b)).

### Project Command Trust

Shell commands configured in `<repoRoot>/.pi/troop.json` (`worktreeSetupCommand`, `perMergeVerifyCommands`, `finalVerifyCommands`) are never run automatically. Interactive runs prompt once for approval and re-prompt if any command changes. Headless runs (`!ctx.hasUI`) **fail loudly** with an actionable error on untrusted commands unless `--trust-project-commands` is passed, which honors them for that run only without persisting trust.

---

## Persistence

- **Run state:** Stored per run under `<repoRoot>/.pi/troop/<runId>/` (`state.sqlite`, `contracts.md`, `events.jsonl`; automatically added to `.git/info/exclude` so your working tree stays clean). Persists `targetBranch`, `preApplyHeadSha`, and `appliedHeadSha` for deterministic `/troop undo`, plus per-task steering notes.
- **Cross-run repo memory:** Stored at `<repoRoot>/.pi/troop/memory.json` (git-excluded). Captures bounded, high-signal conventions, verification commands, and architectural gotchas across runs so future scouts avoid rediscovering repo quirks.
- **Worktrees:** Isolated worker and verification worktrees live in your OS cache directory (`~/Library/Caches/pi-troop/worktrees` on macOS, `~/.cache/pi-troop/worktrees` on Linux).
- **Config:** Saved in `~/.pi/agent/troop.json` (global) and `<repoRoot>/.pi/troop.json` (project).

---

## Extension Footprint & Caveats

### What `pi-troop` adds to Pi

- **Slash command:** `/troop`
- **Parent-session orchestrator tools (main Pi session only; skipped when `PI_SUBAGENT_CHILD === "1"`):** `troop_inspect`, `troop_steer`, `troop_control`
- **Subagent roles:** registers `troop-scout`, `troop-worker`, and `troop-verifier` with `pi-subagents` (worker coordination tools are loaded only inside spawned worker subagents)
- **Scrollback & wakeup rendering:**
  - `pi-troop-milestone` (`pi.appendEntry` + `pi.registerEntryRenderer`) for durable mid-run milestone cards with zero LLM token overhead
  - `pi-troop-wakeup` (`pi.sendMessage(..., { triggerTurn: true })` + `pi.registerMessageRenderer`) for interactive-only completion and pause summaries
- **Widget & status:** shows live swarm progress while a run is active and clears automatically when idle
- **Events hooked:**
  - `session_start`: registers roles, reconciles any active run across restarts or `/reload`, and re-engages the Troop tool lock when an active run is recovered
  - `before_agent_start`: injects compact live Troop context + Troop-first orchestrator instructions only when a run is active or warm; returns `undefined` when idle
  - `tool_call`: defense-in-depth guardrail blocking direct mutating/shell tools (`edit`, `write`, `bash`, `powershell`, and mutating aliases) while a Troop session is locked; returns `undefined` when idle
  - `session_shutdown`: cleans up active controllers, restores original active tools, and disposes registered roles
- **No `pi.on("input")` hijacking** and **no global Pi keybindings**.

### Dependencies & Caveats

- Requires **Node.js `>= 24.0.0`**, **Git**, **Pi (`@earendil-works/pi-coding-agent >= 1.9.0`)**, and **`pi-subagents >= 0.90.0`** loaded in your Pi session.
- Requires a Git repository. When auto-applying with a dirty working tree or merge conflict, `pi-troop` leaves your working files untouched and creates a non-destructive `troop/result-<runId>` review branch.
- Plain-English steering works in both auto-selected execution modes: `rpc_detached` (live RPC steer, used when `pi-subagents` advertises `suppressNotify`) and `delegation` (graceful cancel-with-note + retry fallback). Active-worker `/reload` survival requires `rpc_detached`.
- Untrusted project-configured shell commands in `.pi/troop.json` cause non-interactive runs to fail loudly unless `--trust-project-commands` is passed.
