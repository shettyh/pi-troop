# pi-troop Command, Tool & Configuration Reference

This reference covers how `pi-troop` orchestrates swarms in Pi, the 3 `/troop` slash commands, interactive below-editor tree & live agent streams, tiered model configuration and routing, automated verification and smart landing, orchestrator tools, and local storage.

---

## How a Wave Works

**Your main Pi window is the orchestrator.** `pi-troop` adds parallel execution capabilities without changing how you normally work in Pi:

1. **No tool locking, zero idle overhead & automatic fast path:**
   - Pi always keeps its normal editing and shell tools — before, during, and after a wave.
   - Single-task or tightly sequential small changes (`<= 3` files) automatically stay on the single-agent fast path directly in Pi with no worktree or merge overhead.
   - When a wave completes and you move on to unrelated chat, warm wave context clears automatically and the below-editor widget dismisses cleanly.
2. **Parallel read-only research & adaptive plan approval:**
   - Pi explores multiple areas of a repository concurrently using read-only `troop-scout` agents without filling your main chat with raw file contents.
   - Clear, straightforward goals dispatch directly. For large, multi-phase, high-risk, or architecturally ambiguous goals, Pi presents the proposed contracts, tasks, and file ownership in chat for your confirmation before dispatching.
3. **Isolated parallel execution & live interactive tree:**
   - Before creating worktrees or spawning workers, `pi-troop` validates the task dependency graph and enforces disjoint concurrent file ownership.
   - Workers run in isolated Git worktrees while compact zero-token milestone updates appear in scrollback and a live, selectable agent tree renders below Pi's editor.
4. **Seamless mid-wave steering & atomic updates:**
   - While a wave is running or paused, keep talking in Pi — or run `/troop <instruction>` — to steer running, queued, or verifying tasks, add/edit tasks, amend shared contracts, or retry/skip failed tasks atomically.
   - Within a wave, tasks can be grouped into labeled phases with dependency edges; across waves, follow-up waves can stack onto an unapplied review branch.
5. **Autonomous permissions, self-healing & minimal human checkpoints:**
   - Permissions and worktree dependency setup (`CoW → symlink → offline lockfile → standard install`) are assumed and handled automatically.
   - Transient worker failures, stalls, worker proposals, verifier errors, and recoverable contract reconciliations are triaged and retried autonomously (including automatic difficulty tier escalation) within stagnation guardrails.
   - Pi pauses for human input only when genuinely needed (e.g. non-trivial plan approval, budget/spawn ceiling, stagnated unrecoverable failure, or external integration-branch divergence).
6. **Headless (`pi -p`) operation:**
   - In non-interactive `pi -p` runs, dispatching or resuming a wave waits until completion or a human checkpoint, landing verified changes automatically on completion.

---

## Slash Commands (`/troop`)

`pi-troop` exposes **3 commands and 0 flags**. All other operations (checking status, viewing diffs, steering, or undoing a landed wave) work naturally in chat:

| Command | Description |
| --- | --- |
| `/troop <goal>` | Sends `<goal>` to Pi's main window to orchestrate a swarm wave — or steers/updates the active wave if one is already running. Any plain-English multi-word text (including leading verbs or embedded `--flags`) parses cleanly as a goal. Bare `/troop` shows active wave status or a 3-line usage hint when idle. |
| `/troop models` | Opens the unified model selection overlay (`Default`, `Scout`, `Verifier`, `Workers` default + `Easy`/`Medium`/`Hard` tiers, and optional `Advisor` off by default) saved in `~/.pi/agent/troop.json`. |
| `/troop stop` | Immediately aborts any active wave and cleans up temporary worktrees and branches (deterministic 0-LLM kill switch). |

---

## Interactive Swarm Tree & Live Agent Streams

While scouts or a wave are active, `pi-troop` mounts a persistent, focusable tree widget below Pi's editor (without replacing Pi's editor or disturbing prompt history):

### Tree Hierarchy

- **Root:** `● Troop(<goal>)  ████░░░░ done/total · N active · M verifying · $cost   Alt+T tree`
- **Scouts:** Live `⌕ scout · <topic>` rows while scouting; automatically collapses to `▸ ✓ scouts (N/N)` once a wave dispatches (still expandable to inspect scout streams).
- **Advisor:** First-class `✦ advisor [model]` rows shown only when `models.advisor` is configured and an advisor consultation is active or ran (`plan critique`, `stuck diagnosis`, `triage`); selectable to inspect in the read-only live stream overlay. Renders zero rows when disabled or unused.
- **Phase groups:** Collapsible `▾ Phase N (done/total)` headers shown only when tasks carry `phase`; otherwise tasks appear flat directly under the root.
- **Worker tasks:** Status glyph (`●` running, `◆` verifying, `⧗` queued for merge, `✓` integrated, `○` pending, `⚠` stalled/blocked, `✗` failed), task ID & title, subtle `[easy]`/`[med]`/`[hard]` (or `[↑med]`/`[↑hard]` when escalated) badge where terminal width permits (`>= 60` cols), attempt `#N` (when `> 1`), live current action — plus `waiting on <deps>` on pending tasks and concrete failure/blocker reasons (`blocked by <task> (failed)`, `contract blocker: ...`) on blocked/failed rows.
- **Persistent attention banners:** Pause reasons, diagnostics, contract blockers, and pending-proposal alerts stay visible even while the tree widget is focused for inspection.
- **Child sub-nodes:** Live `◆ verifier` (showing live verifier actions) and `⇄ merge` nodes under active/merging tasks, plus `◆ final-verify` during final verification.
- **SQLite / snapshot hydration:** Opening any pending, queued, verifying, blocked, failed, completed, or post-`/reload` task in the stream viewer hydrates persisted task context (`ownedPaths`, `dependsOn` with parent statuses, `acceptanceCriteria`, difficulty/escalation/model routing, latest attempt verdicts/blockers, steering notes, and relevant blackboard entries) instead of showing an empty stream. Live stream entries continue to stream smoothly whenever active.

### Navigation & Controls

| Action | Keys / Mouse |
| --- | --- |
| Enter tree from main editor | `Alt+T` anytime (even with draft text), `Alt+↓` (or `↓` when editor is empty), or click any row |
| Move selection in tree | `↑` / `↓` (or `j` / `k`) |
| Fold / unfold scouts or phase groups | `←` / `→` (or `Enter` on group header) |
| Open agent's full-pane live stream | `Enter` on an agent row, or left-click any agent row |
| Return to main editor from tree | `↑` at row 0, `Esc`, or start typing any character (forwards keystroke directly into the editor) |
| Scroll inside agent stream view | `↑` / `↓`, `PgUp` / `PgDn`, `Home` / `End`, or mouse wheel (`f` resumes tail follow when paused) |
| Cycle between swarm agents in stream view | `←` / `→` (when command bar is empty) |
| Steer any non-terminal worker from stream view | Type a message in the bottom bar and press `Enter` (delivers live for `running` workers; queues/re-queues for `pending`, `queued`, `queued_for_merge`, `verifying`, `blocked`, and `failed` tasks; read-only for `scout`/`verifier`/`advisor` and `completed` tasks) |
| Return to main orchestrator from stream view | `Esc`, or type `/back` or `/main` in the bottom bar |

---

## Model Configuration & Tiered Worker Routing

By default (`{}` or missing `~/.pi/agent/troop.json`), **all standard roles (`scout`, `verifier`, `worker`) inherit your active Pi session model and reasoning level**, while the optional stronger-model **`advisor` defaults to `off`** (zero extra calls, cost, or UI rows unless explicitly set).

### File Format (`~/.pi/agent/troop.json`)

```json
{
  "models": {
    "scout": "anthropic/claude-haiku-4-5",
    "verifier": "anthropic/claude-opus-4-6:high",
    "worker": {
      "easy": "anthropic/claude-haiku-4-5",
      "hard": "anthropic/claude-opus-4-6:high"
    },
    "advisor": "anthropic/claude-opus-4-6:high"
  }
}
```

- All fields are optional. `models.worker` accepts either a single model string (for all workers) or an object `{ default?, easy?, medium?, hard? }`.
- **Graceful inheritance chain (never silently downgrades a harder tier to a cheaper tier):**
  - `scout` → `models.scout ?? models.default ?? <session>`
  - `verifier` → `models.verifier ?? models.default ?? <session>`
  - `worker(tier)` → `models.worker[tier] ?? models.worker.default ?? models.default ?? <session>`
  - `advisor` → `models.advisor` only (**default `off`** — never inherits `models.default` or the active Pi session model; set `"off"` or clear it to disable)
  - In the example above, `easy` tasks run on Haiku, `medium` tasks inherit the main session model, `hard` tasks run on Opus with `high` reasoning, and the read-only advisor consults Opus with `high` reasoning when invoked.
- **Reasoning / thinking overrides:** Values use `provider/model` or `provider/model:<level>` (`off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`). Reasoning is **only allowed when a model is explicitly overridden** — standalone `:thinking` without a model ID on an inherited slot is rejected.

### Managing Models with `/troop models`

Run `/troop models` to open the overlay picker:

- Shows `Default (all roles)`, `Scout`, `Verifier`, `Workers (default)`, `Easy`, `Medium`, `Hard`, `Advisor (off by default)`, and `Reset all to inherit` (plus any non-fatal config migration warnings).
- Standard inherited slots display `inherit (<active session model>)` (or `inherit → Workers`) and never prompt for reasoning. `Advisor (off by default)` displays `off` when unset and offers `Off (disabled)` as its clear option so `troop.json` stays minimal.
- Type inside the model picker to filter available models; selecting a reasoning-capable model override offers a 1-keypress reasoning picker, while non-reasoning models save immediately.
- Press `r` on an explicitly overridden reasoning-capable slot to adjust reasoning, `Backspace` to clear back to `inherit` (or `off` for Advisor), and `Esc` when done.

### Optional Stronger-Model Advisor (`models.advisor`)

When `models.advisor` is configured, `pi-troop` enables a read-only `troop-advisor` role (`read`, `grep`, `find`, `ls` — no edit or shell tools) for high-leverage guidance without silently overriding `models.verifier`:

- **Explicit consultation (`troop_advise`):** Ask Pi in chat (e.g. *"ask the advisor to critique this plan"*) for pre-dispatch `plan_critique`, `stuck_diagnosis`, or `triage_counsel`.
- **Automatic stuck-task diagnosis & pause triage:** On repeat task retries (`attempt >= 2` or verifier rejection/escalation retries) and recoverable cross-task pauses, the controller can consult the advisor within the per-run call cap (default `3`) and `maxBudgetUsd`, automatically skipping redundant calls when `models.advisor` matches the failing or promoted `(model, thinking)` spec.
- **Observability:** Every advisor call streams live as a `✦ advisor [model]` row in the tree widget and read-only stream overlay, emits compact zero-token `✦ [troop] advisor (...)` scrollback milestones, and accounts usage in run budget and `troop_inspect` status/logs.

### Deterministic Difficulty Classification & Auto-Escalation

Inside the controller (`src/routing-policy.ts`), every task is routed deterministically with zero extra LLM calls:

1. **Classification (`easy | medium | hard`):** Combines orchestrator `difficulty` hint (`complexity` accepted as alias, never downgrading explicit `hard`), `risk === "high"`, `skipPerMergeVerify`, path sensitivity (docs/isolated tests → `easy`; auth/security/migrations/locks/core contracts → `hard`), owned-path breadth (`> 4` → `medium`, `> 8` → `hard`), DAG fan-out/fan-in and post-amendment/steering signals, and cross-run repository memory lessons.
2. **Automatic tier escalation on retries (`easy → medium → hard`):** Automatically promotes failed tasks on `verifier_rejected`, `rebase_conflict`, `verify_cmd_failed`, semantic `worker_error`, repeated `scope_violation`, and stall recycles. If the next tier resolves to the same `(model, thinking)` as the failed attempt, the controller skips straight to the next distinct stronger tier.
3. **Adaptive review coupling:** Promoted `hard` tasks receive mandatory fresh-context verification with the `correctness` lens; downgraded `easy` workers making non-trivial or unverified production edits trigger per-task verification (`downgraded_worker_tier`).

### Upgrading from Older Versions

Existing `~/.pi/agent/troop.json` files continue to load cleanly: legacy `roleModels` entries migrate automatically, and retired keys are ignored with a warning and cleaned up on next save via `/troop models`.

### Environment Variables

| Variable | Description |
| --- | --- |
| `PI_TROOP_GLOBAL_CONFIG` | Path to an alternate `troop.json` file overriding `~/.pi/agent/troop.json` (useful in CI or benchmarks). |

---

## Verification, Smart Landing & Natural-Language Undo

### Automated Verification & Adaptive Review

- **Split fast per-merge vs. full final checks:** `pi-troop` automatically detects repository scripts from `package.json` (npm/pnpm/yarn/bun), `Cargo.toml`, `go.mod`, `pyproject.toml`, or `Makefile`, running fast `typecheck`/`lint` checks per merge and full test suites at final verification. Commands exceeding 30s are tracked in repository memory and automatically demoted from per-merge to final-only. Model tool calls cannot disable verification commands.
- **Adaptive fresh-context review & Wave-0 declaration fast-track:** Selectively runs fresh-context per-task reviews based on risk, difficulty, downgraded worker tier, diff size, contract changes, and prior failures, followed by a holistic final adversarial review across the full integrated diff (automatically skipped when redundant for docs/tests-only changes or a single already-reviewed task). Verified pure TypeScript declaration-only diffs (`type`/`interface`/`enum`/`export type` declarations with no runtime logic, sensitive paths, or contract-breaking edits) defer per-task LLM review to final adversarial review so parallel downstream waves unblock immediately.
- **Deterministic verified upstream handoffs:** On Step 5 task integration, the controller deterministically extracts a bounded digest (changed files + exported symbols, zero extra LLM calls) persisted in SQLite and automatically injected into downstream `dependsOn` workers alongside committed blackboard notes.
- **Bounded read-only tool budgets:** `troop-scout` and `troop-verifier` default to `{ soft: 20, hard: 25 }` read/search tool-call caps (`DEFAULT_SCOUT_TOOL_BUDGET` / `DEFAULT_VERIFIER_TOOL_BUDGET`) to keep exploration and review fast; programmatic callers can pass `scoutToolBudget: null` or `verifierToolBudget: null` to opt out for unlimited tool calls (preserved across `/reload`).

### Smart Landing

Verified waves land automatically onto your branch in three non-destructive tiers:

1. **Fast-forward:** If your branch has not moved and has no conflicting tracked edits, fast-forwards directly to the verified commit.
2. **Clean merge:** If your branch moved forward and your working tree is clean, performs a merge. On conflict, aborts immediately without touching your working tree and falls through to Step 3.
3. **Review branch fallback:** If tracked edits or a merge conflict block landing, saves the verified result on `troop/result-<runId>` while leaving your working files untouched.

### Safe Undo (Natural Language)

Ask Pi in chat (e.g. *"undo the last troop wave"*) to safely roll back the last directly landed wave. Undo succeeds only when all four safety checks pass:

1. The wave has not already been undone.
2. You are still on the same branch where the wave landed (not detached `HEAD` or a different branch).
3. No new commits have been stacked on top since landing.
4. Your working tree is clean.

If any check fails, undo refuses safely and provides the exact `git revert` command to run manually.

---

## Orchestrator Tools

`pi-troop` registers 6 tools in your main Pi session (never inside spawned subagents). Pi calls these automatically as you talk — you rarely need to reference them directly.

### 1. `troop_scout` (Read-Only Parallel Research)

Runs one or more parallel read-only research queries across the repository and returns structured findings plus repository context (auto-detected verify commands, git cleanliness, and saved repository memory). Usable before planning or mid-wave.

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `queries` | `Array<ScoutQuery>` | Yes | One or more research queries run concurrently. |
| `queries[].id` | `string` | No | Optional short label (e.g. `"storage"`). |
| `queries[].topic` | `string` | Yes | Short title of the research area. |
| `queries[].question` | `string` | Yes | Specific codebase or architectural questions to answer. |
| `queries[].focusPaths` | `string[]` | No | Optional repo-relative paths or globs to inspect first. |
| `includeRepoContext` | `boolean` | No | Default `true`: include repository verification commands, git status, and cross-run memory summary. |

### 2. `troop_dispatch` (Start a Parallel Wave)

Validates contracts, task dependencies, and disjoint file ownership up front (and checks swarm worthiness so tiny/sequential tasks stay on Pi's direct fast path), then starts parallel execution in isolated Git worktrees.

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
| `tasks[].difficulty` | `"easy" \| "medium" \| "hard"` | No | Optional task difficulty hint for worker model tier routing (`complexity`: `"low" \| "medium" \| "high"` also accepted as alias). |
| `tasks[].risk` | `"low" \| "medium" \| "high"` | No | Optional risk tier used by routing and adaptive review. |
| `tasks[].skipPerMergeVerify` | `boolean` | No | Allowed only on intermediate breaking-refactor tasks with downstream dependents; final verification always runs. |
| `baseRef` | `string` | No | Optional base Git ref (e.g. an unapplied `troop/result-<runId>` branch for follow-up waves). |
| `autoApply` | `boolean` | No | Optional per-wave toggle for automatic smart landing (default `true`). |
| `maxBudgetUsd` | `number` | No | Optional per-wave budget cap in USD. |
| `wait` | `boolean` | No | Default `false` in interactive Pi; default `true` in headless `pi -p` mode. |

### 3. `troop_update` (Atomic Mid-Wave Mutation)

Applies one or more live updates to an active or paused wave atomically. Supports steering running, queued, and verifying tasks seamlessly; restarts final verification cleanly if new work is added.

| Parameter | Type | Description |
| --- | --- | --- |
| `amendContracts` | `{ contracts: string; summary: string; allowBreaking?: boolean; whitelistedTaskIds?: string[] }` | Update shared contracts (autonomous within stagnation/amendment guardrails). |
| `addTasks` | `Array<DispatchTask & { beforeTaskIds?: string[] }>` | Insert new tasks (referencing existing/new tasks via `dependsOn`, or splicing ahead of queued tasks via `beforeTaskIds`). |
| `updateTasks` | `Array<{ taskId: string; title?: string; phase?: string \| null; description?: string; appendDescription?: string; ownedPaths?: string[]; dependsOn?: string[]; addDependsOn?: string[]; acceptanceCriteria?: string[]; appendAcceptanceCriteria?: string[]; difficulty?: "easy" \| "medium" \| "hard"; complexity?: "low" \| "medium" \| "high"; risk?: "low" \| "medium" \| "high" }>` | Edit queued, blocked, failed, or (for non-structural guidance) in-flight tasks. Accepts exact ID, unique prefix, or unique title keyword. |
| `steerTasks` | `Array<{ taskId: string; message: string }>` | Send plain-English guidance to running, queued, or verifying workers. |
| `retryTasks` | `Array<{ taskId: string; hint?: string; ownedPaths?: string[] }>` | Re-queue failed tasks with an optional hint and optional expanded file ownership. |
| `skipTaskIds` | `Array<{ taskId: string; unblockDependents?: boolean }>` | Mark queued, blocked, or failed tasks as skipped, optionally unblocking downstream dependents. |
| `approveProposals` | `Array<{ proposalId: string; dependsOn?: string[]; blocks?: string[]; ownedPaths?: string[] }>` | Admit pending worker-proposed tasks into the wave. |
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

### 6. `troop_advise` (Optional Stronger-Model Consultation)

Consults the read-only `troop-advisor` model configured in `models.advisor` (`~/.pi/agent/troop.json` or `/troop models`) for structured second-opinion guidance. When `models.advisor` is unset (`off`), returns a clean non-error notice without spawning any subagent or falling back to the session model.

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `mode` | `"plan_critique" \| "stuck_diagnosis" \| "triage_counsel"` | No | Consultation mode: pre-dispatch contract/DAG critique, stuck-task diagnosis, or cross-task pause triage. |
| `question` / `goal` | `string` | No | Optional specific question, wave goal, or failure context for the advisor to evaluate (defaults to active wave context when omitted). |
| `contractsMd` | `string` | No | Optional proposed or active shared contracts markdown for review. |
| `tasks` | `Array<object>` | No | Optional proposed task graph for `plan_critique`. |
| `taskId` | `string` | No | Optional task ID to focus `stuck_diagnosis` on an active wave task. |
| `context` | `string` | No | Optional extra error logs, verifier feedback, or repository notes. |

---

## Storage & Requirements

### Where Files Live

- **Global model config:** `~/.pi/agent/troop.json` (overridable via `PI_TROOP_GLOBAL_CONFIG`).
- **Run data & repo memory:** `<repoRoot>/.pi/troop/` stores per-run SQLite state and cross-run repository memory (including learned verify command timings and task lessons). Added to `.git/info/exclude` automatically.
- **Temporary worktrees:** Isolated worker and verification worktrees live in your OS cache directory (`~/Library/Caches/pi-troop/worktrees` on macOS, `~/.cache/pi-troop/worktrees` on Linux) and are cleaned up automatically after landing or `/troop stop`.

### Requirements & Caveats

- Requires **Node.js `>= 24.0.0`**, **Git**, **Pi `>= 1.9.0`**, and **`pi-subagents >= 0.90.0`**.
- Requires a Git repository. Waves branch from committed `HEAD` (or `baseRef`), and smart landing falls back safely to `troop/result-<runId>` if local tracked edits or conflicts would collide.
- Never locks out Pi's built-in tools or replaces Pi's editor component (preserving prompt history and compatibility with custom editor extensions).
- Active waves survive `/reload` automatically.
