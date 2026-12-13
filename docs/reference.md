# pi-troop Command, Tool & Configuration Reference

This reference covers how `pi-troop` orchestrates waves in Pi, `/troop` slash commands, model configuration, automated verification and smart landing, orchestrator tools, and local storage.

---

## How a Wave Works

**Your main Pi window is the orchestrator.** `pi-troop` adds parallel execution capabilities without changing how you normally work in Pi:

1. **No tool locking & zero idle overhead:**
   - Pi always keeps its normal editing and shell tools — before, during, and after a wave. Small or tightly coupled changes happen directly in Pi with no swarm overhead.
   - When no wave is active, `pi-troop` adds no extra prompt overhead. While a wave is running, Pi stays aware of wave progress and routes wave-related adjustments through live wave updates so landing stays clean.
2. **Parallel read-only research & optional chat planning:**
   - Pi can explore multiple areas of a repository in parallel using read-only research agents without filling your main chat with raw file contents.
   - By default, Pi dispatches directly once it has a solid plan. Ask Pi to propose a plan first — or run `/troop --plan "<goal>"` — whenever you want to review shared contracts, phases, tasks, and file ownership in chat before workers start.
3. **Isolated parallel execution & live progress:**
   - Before creating worktrees or spawning workers, `pi-troop` validates the task dependency graph and ensures concurrent tasks own disjoint file paths.
   - Workers execute in isolated Git worktrees while compact milestone updates appear in scrollback alongside a live progress widget grouped by optional phase.
4. **Atomic mid-wave updates:**
   - While a wave is running or paused, keep talking in Pi to add follow-up tasks, edit queued tasks, amend shared contracts, steer/retry/skip workers, or approve/reject worker-proposed tasks in a single atomic update.
   - Within a wave, tasks can be grouped into labeled phases with dependency edges; across waves, you can stack a follow-up wave onto an unapplied review branch.
5. **Automatic recovery & human checkpoints:**
   - Transient worker failures and stalls are retried automatically in the background.
   - Persistent task failures, verification failures, or contract blockers wake Pi to inspect the issue and adjust the wave within built-in safety limits.
   - Hard checkpoints — such as hitting a budget cap or a breaking contract change affecting already-merged work — pause the wave and wait for your direction.
6. **Headless (`pi -p`) operation:**
   - In non-interactive `pi -p` runs, dispatching or resuming a wave waits until completion or a pause checkpoint, landing verified changes automatically on completion. If a recoverable failure occurs, Pi inspects and resumes automatically on the next turn until completion or a human checkpoint.

---

## Slash Commands (`/troop`)

Slash commands provide fast, deterministic utilities plus an interactive prompt shortcut:

| Command | Description |
| --- | --- |
| `/troop [--plan] "<goal>"` | **Interactive shortcut:** sends `<goal>` into Pi's main window to orchestrate a wave (`--plan` asks Pi to present and confirm the plan in chat first). Bare `/troop` shows status when a wave is active, or help when idle. In headless `pi -p`, pass your goal prompt directly to Pi instead. |
| `/troop configure [show\|set\|unset\|reset]` | Opens the interactive model picker, or shows/updates/resets global model settings in `~/.pi/agent/troop.json`. |
| `/troop status [taskRef] [--logs [n]]` | Shows wave progress, phases, task states, budget, single-task details, or recent logs. |
| `/troop diff [taskRef]` | Shows the wave's integrated diff or a single task's diff. |
| `/troop undo` | Safely rolls back the last landed wave (refuses cleanly with a `git revert` command if the branch changed, `HEAD` moved, or the working tree is dirty). |
| `/troop stop [--force]` | Immediately aborts any active wave (`--force` also removes temporary worktrees and branches). Alias: `/troop exit`. |
| `/troop help` | Shows a compact command overview. |

---

## Configuration

`pi-troop` ships with sensible defaults for concurrency, adaptive review, verification command detection, and smart landing. The only user configuration is **model selection**, stored globally in `~/.pi/agent/troop.json`.

### File Format (`~/.pi/agent/troop.json`)

```json
{
  "models": {
    "default": "anthropic/claude-sonnet-4:medium",
    "scout": "anthropic/claude-haiku-4:low",
    "worker": "anthropic/claude-sonnet-4:medium",
    "verifier": "anthropic/claude-opus-4:high"
  }
}
```

- All fields are optional.
- `models.default` applies to every role unless a role-specific override (`scout`, `worker`, `verifier`) is set.
- Each value uses `provider/model` or `provider/model:thinking`, where `:thinking` is one of `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, or `max`.
- Omitting `:thinking` inherits Pi's active session thinking level; omitting a model inherits Pi's active session model.

### Managing Models with `/troop configure`

- `/troop configure` — opens the interactive model picker for `default`, `scout`, `worker`, and `verifier`.
- `/troop configure show` — displays active model assignments, where each value comes from, and any warnings.
- `/troop configure set <key> <value>` — sets a model override. Valid keys:
  - `model` *(alias: `default.model`)* — default model for all roles
  - `scout.model` — model for parallel read-only research agents
  - `worker.model` — model for task implementation workers
  - `verifier.model` — model for fresh-context code review
  - Pass `inherit` or `none` as `<value>` to clear an override.
- `/troop configure unset <key>` — clears a single model override.
- `/troop configure reset` — resets `~/.pi/agent/troop.json` back to defaults.

### Upgrading from Older Versions

Existing `~/.pi/agent/troop.json` files continue to load without breaking:
- Legacy `roleModels` entries are migrated into `models` automatically when loaded (with a warning).
- Retired settings from earlier versions are ignored with a non-fatal warning and cleaned up automatically the next time you save via `/troop configure`.

### Environment Variables

| Variable | Description |
| --- | --- |
| `PI_TROOP_GLOBAL_CONFIG` | Path to an alternate `troop.json` file overriding `~/.pi/agent/troop.json` (useful in CI or benchmarks). |

---

## Verification, Smart Landing & `/troop undo`

### Automated Verification & Adaptive Review

- **Auto-detected verification commands:** `pi-troop` automatically detects repository checks from `package.json` (`typecheck`, `lint`, `test` using npm/pnpm/yarn/bun), `Cargo.toml` (`cargo test`), `go.mod` (`go test ./...`), `pyproject.toml` (`pytest` or `compileall`), or `Makefile` (`check` / `test`). Model tool calls cannot disable or override verification commands.
- **Adaptive fresh-context review:** `pi-troop` selectively runs fresh-context per-task reviews based on risk, diff size, contract changes, and prior failures, followed by a holistic final adversarial review across the full integrated diff (checking correctness, contract adherence, concurrency, security, and test coverage) before landing.

### Smart Landing

Verified waves land automatically onto your branch in three non-destructive tiers:

1. **Fast-forward:** If your branch has not moved and has no conflicting tracked edits, fast-forwards directly to the verified commit.
2. **Clean merge:** If your branch moved forward and your working tree is clean, performs a merge. If any conflict occurs, the merge is aborted immediately so your working tree stays untouched and landing falls through to Step 3.
3. **Review branch fallback:** If tracked edits or a merge conflict block landing, `pi-troop` leaves your working files untouched and saves the verified result on a branch named `troop/result-<runId>`.

### Safe `/troop undo`

`/troop undo` rolls back the last directly landed wave only when all four safety checks pass:

1. The wave has not already been undone.
2. You are still on the same branch where the wave landed (not detached `HEAD` or a different branch).
3. No new commits have been added since the wave landed.
4. Your working tree is clean.

If any check fails, `/troop undo` refuses safely and prints the exact `git revert` command to run manually.

---

## Orchestrator Tools

`pi-troop` registers 5 tools in your main Pi session (never inside spawned subagents). Pi calls these automatically as you talk — you rarely need to reference them directly.

### 1. `troop_scout` (Read-Only Parallel Research)

Runs one or more parallel read-only research queries across the repository and returns structured findings along with repository context (auto-detected verification commands, git cleanliness, and saved repository memory). Usable before planning or mid-wave.

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `queries` | `Array<ScoutQuery>` | Yes | One or more research queries run concurrently. |
| `queries[].id` | `string` | No | Optional short label (e.g. `"storage"`). |
| `queries[].topic` | `string` | Yes | Short title of the research area. |
| `queries[].question` | `string` | Yes | Specific codebase or architectural questions to answer. |
| `queries[].focusPaths` | `string[]` | No | Optional repo-relative paths or globs to inspect first. |
| `includeRepoContext` | `boolean` | No | Default `true`: include repository verification commands, git status, and cross-run memory summary. |

### 2. `troop_dispatch` (Start a Parallel Wave)

Validates contracts, task dependencies, and disjoint file ownership up front, then starts parallel execution in isolated Git worktrees.

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `goal` | `string` | Yes | Concise wave goal statement. |
| `contracts` | `string` | Yes | Shared markdown contract defining interfaces and invariants for all workers. |
| `tasks` | `Array<DispatchTask>` | Yes | Non-empty acyclic task graph with disjoint concurrent file ownership. |
| `tasks[].id` | `string` | Yes | Short lowercase slug (e.g. `"auth-types"`). |
| `tasks[].title` | `string` | Yes | Short imperative task title. |
| `tasks[].phase` | `string` | No | Optional phase label for progress grouping. |
| `tasks[].description` | `string` | Yes | Complete instructions for the worker. |
| `tasks[].ownedPaths` | `string[]` | Yes | Non-empty repo-relative paths or globs this worker may modify. |
| `tasks[].dependsOn` | `string[]` | No | Task IDs that must finish and integrate before this task starts (default `[]`). |
| `tasks[].acceptanceCriteria` | `string[]` | Yes | Non-empty list of concrete, verifiable acceptance criteria. |
| `tasks[].complexity` | `"low" \| "medium" \| "high"` | No | Optional task complexity hint. |
| `tasks[].risk` | `"low" \| "medium" \| "high"` | No | Optional risk tier used by adaptive review. |
| `tasks[].skipPerMergeVerify` | `boolean` | No | Allowed only on intermediate breaking-refactor tasks that have downstream dependents; final verification always runs. |
| `baseRef` | `string` | No | Optional base Git ref (e.g. an unapplied `troop/result-<runId>` branch for follow-up waves). |
| `autoApply` | `boolean` | No | Optional per-wave toggle for automatic smart landing (default `true`). |
| `maxBudgetUsd` | `number` | No | Optional per-wave budget cap in USD. |
| `wait` | `boolean` | No | Default `false` in interactive Pi; default `true` in headless `pi -p` mode. |

### 3. `troop_update` (Atomic Mid-Wave Mutation)

Applies one or more live updates to an active or paused wave atomically. If final verification is already running when new or modified work is added, final verification restarts cleanly once the new work integrates.

| Parameter | Type | Description |
| --- | --- | --- |
| `amendContracts` | `{ contracts: string; summary: string; allowBreaking?: boolean; whitelistedTaskIds?: string[] }` | Update shared contracts. Additive changes apply directly; breaking changes affecting already-merged tasks require `allowBreaking: true` and reset affected in-flight tasks not listed in `whitelistedTaskIds`. |
| `addTasks` | `Array<DispatchTask & { beforeTaskIds?: string[] }>` | Insert new tasks (referencing existing or newly added tasks via `dependsOn`, or splicing ahead of queued tasks via `beforeTaskIds`). |
| `updateTasks` | `Array<{ taskId: string; title?: string; phase?: string \| null; description?: string; appendDescription?: string; ownedPaths?: string[]; dependsOn?: string[]; addDependsOn?: string[]; acceptanceCriteria?: string[]; appendAcceptanceCriteria?: string[]; complexity?: "low" \| "medium" \| "high"; risk?: "low" \| "medium" \| "high" }>` | Edit queued, blocked, or failed tasks. Accepts exact ID, unique prefix, or unique title keyword. |
| `steerTasks` | `Array<{ taskId: string; message: string }>` | Send plain-English guidance to running or queued workers. |
| `retryTasks` | `Array<{ taskId: string; hint?: string; ownedPaths?: string[] }>` | Re-queue failed tasks (or tasks awaiting merge while the wave is paused) with an optional hint and optional expanded file ownership. |
| `skipTaskIds` | `Array<{ taskId: string; unblockDependents?: boolean }>` | Mark queued, blocked, or failed tasks as skipped, optionally unblocking downstream dependents. |
| `approveProposals` | `Array<{ proposalId: string; dependsOn?: string[]; blocks?: string[]; ownedPaths?: string[] }>` | Admit pending worker-proposed tasks into the wave with optional dependency or path adjustments. |
| `rejectProposals` | `Array<{ proposalId: string; reason?: string }>` | Reject pending worker-proposed tasks with an optional reason. |
| `resume` | `boolean` | Resume a paused wave after applying updates (defaults to `true` on recoverable pauses). |
| `wait` | `boolean` | Default `false` in interactive Pi; default `true` in headless `pi -p` mode when resuming. |

### 4. `troop_inspect` (Read-Only Wave Inspection)

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `action` | `"status" \| "task" \| "diff" \| "logs" \| "contracts" \| "blackboard"` | Yes | What to inspect (`blackboard` shows shared worker discoveries, decisions, warnings, and blockers). |
| `taskId` | `string` | No | Exact ID, unique prefix, or unique title keyword (required for `"task"`, optional for `"diff"` or `"blackboard"`). |
| `limit` | `number` | No | Maximum entries for `"logs"` or `"blackboard"` (default `20`, max `200`). |

### 5. `troop_control` (Wave Lifecycle)

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `action` | `"pause" \| "resume" \| "apply" \| "undo" \| "stop"` | Yes | Lifecycle action for the active or most recent wave. |
| `maxBudgetUsd` | `number` | No | Optional updated USD budget ceiling when calling `"resume"` (user-directed turns only). |
| `maxTotalSpawns` | `number \| null` | No | Optional updated spawn ceiling (positive integer, or `null` to uncap) when calling `"resume"` (user-directed turns only). |
| `stopActive` | `boolean` | No | Stop running workers immediately on `"pause"`. |
| `force` | `boolean` | No | On `"stop"`, also delete temporary worktrees and branches. |
| `wait` | `boolean` | No | On `"resume"`, wait until settled (default `true` in headless `pi -p` mode). |

---

## Storage & Requirements

### Where Files Live

- **Global model config:** `~/.pi/agent/troop.json` (overridable via `PI_TROOP_GLOBAL_CONFIG`).
- **Run data & repo memory:** `<repoRoot>/.pi/troop/` stores per-run state and cross-run repository memory so future waves remember repository conventions and past findings. This directory is added to `.git/info/exclude` automatically.
- **Temporary worktrees:** Isolated worker and verification worktrees live in your OS cache directory (`~/Library/Caches/pi-troop/worktrees` on macOS, `~/.cache/pi-troop/worktrees` on Linux) and are cleaned up after landing or `/troop stop --force`.

### Requirements & Caveats

- Requires **Node.js `>= 24.0.0`**, **Git**, **Pi `>= 1.9.0`**, and **`pi-subagents >= 0.90.0`**.
- Requires a Git repository. Waves branch from committed `HEAD` (or `baseRef`), and smart landing falls back safely to `troop/result-<runId>` if local tracked edits or conflicts would collide.
- Never locks out Pi's built-in tools or registers global keybindings.
- Active waves survive `/reload` automatically.
