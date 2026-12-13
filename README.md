# pi-troop

Multi-agent swarm orchestration extension for [Pi](https://pi.dev). **Your main Pi window is the orchestrator** — talk naturally without mode locks or modal plan traps, offload parallel read-only codebase research via `troop_scout`, dispatch parallel Git-worktree workers via `troop_dispatch`, evolve live DAGs atomically mid-wave via `troop_update`, and land verified changes safely with 1-step `/troop undo`.

## Install

`pi-troop` delegates subagent execution through `pi-subagents`, so install both packages in Pi:

```bash
pi install npm:pi-subagents
pi install npm:pi-troop
```

Or try it for a single session without saving to Pi settings:

```bash
pi -e npm:pi-troop
```

Requires **Node.js `>= 24`**, **Git**, **Pi `>= 1.9`**, and **`pi-subagents >= 0.90`**.

## Quick Start

Inside a Pi session in your Git repository, **just talk naturally** — no slash-command ceremony, no Troop-locked mode, and no modal review gates:

```text
Migrate the storage layer to an async API across all adapters and update the tests.
```

- **Small or tightly coupled task?** Pi edits directly with its normal `edit`/`write`/`bash` tools — zero worktree or merge overhead.
- **Large or parallelizable work?** Pi orchestrates everything through 5 focused tools while keeping you in a normal conversational Pi window:
  1. **Parallel read-only research (`troop_scout`)** — Spawns 1..N concurrent read-only `troop-scout` subagents (`read`, `grep`, `find`, `ls`) with no artificial query cap so large codebases are explored thoroughly without bloating your main window's context.
  2. **Conversational planning when you want it** — Ask *"propose a plan first"* (or use `/troop --plan "<goal>"` or set `profile: "thorough"`), and Pi presents contracts, phases, tasks, and file ownership right in normal chat markdown so you can iterate before dispatching.
  3. **Async parallel wave execution (`troop_dispatch`)** — Freezes `contracts.md`, validates the DAG and disjoint `ownedPaths` leases fail-fast, and launches parallel `troop-worker` subagents in isolated Git worktrees while streaming zero-token milestone cards to scrollback and updating the live progress widget.
  4. **Atomic mid-wave updates (`troop_update`)** — Keep talking while workers run: add new multi-task flows, edit queued tasks, amend contracts, steer/retry/skip workers, or handle worker proposals in a single validated SQLite transaction.
  5. **Autonomous failure triage & fresh-context verification** — Transient retries and stall recycling stay silent in the deterministic engine; persistent failures, `final_verify_failed`, or `contract_blocker`s wake Pi's main window to inspect (`troop_inspect`) and remediate (`troop_update`) under deterministic guardrails (`maxAutoRemediations`, failure-signature stagnation breaker, `maxBudgetUsd`, `protectedPaths`).
  6. **Smart landing & safe `/troop undo`** — Verified commits auto-land cleanly (`ff` → clean `merge` → non-destructive `troop/result-<runId>` review branch if tracked changes or a conflict would collide), repo memory (`.pi/troop/memory.json`) is updated, and Pi returns immediately to idle with 1-step `/troop undo` available.

Want an explicit prompt shortcut? `/troop "<goal>"` (or `/troop --plan "<goal>"`) injects the goal right into your main Pi window so it orchestrates with `troop_scout` and `troop_dispatch`.

## How it works

1. **Main-window orchestration, zero tool lock** — Pi's main agent keeps full conversation context and never strips `edit`, `write`, or `bash` before, during, or after a wave. When idle, `pi-troop` adds **zero** system-prompt overhead; during an active wave, it injects a compact live wave snapshot and soft guardrail guiding wave-related edits through `troop_update`.
2. **Parallel read-only scouting & shared contracts** — `troop_scout` runs unbounded concurrent read-only research queries (bounded by `maxConcurrency` and budget/timeout) and returns structured findings plus `[TROOP REPO CONTEXT]` (profile, verification commands, dirty-tree status, and `.pi/troop/memory.json`). The main window authors `contracts.md`, optional `phase` labels, semantic task slugs, and disjoint `ownedPaths`.
3. **Deterministic execution & adaptive adversarial review** — `TroopController` owns SQLite WAL state, Git worktree isolation, serialized merging, `ownedPaths`/`protectedPaths` enforcement, and fresh-context `troop-verifier` review. Under `balanced` (default), `verifierPolicy: "adaptive"` runs targeted per-task reviews with specialized lenses (`security`, `contracts`, `test_gaps`, `concurrency`, `correctness`) plus a holistic `finalAdversarialReview` across the integrated diff. Total spawns (`maxTotalSpawns`) are **unlimited by default**; economic safety relies on `maxBudgetUsd`, per-task retry limits, and the stagnation breaker.
4. **Safe landing & crash-safe recovery** — Verified integration commits auto-land via `apply("auto")` (`ff` → `merge` → `troop/result-<runId>`), `/reload` recovers active runs automatically, and `/troop undo` rolls back the last landed wave safely when preconditions hold.

For architecture and UX design details, see [RFC-0001](https://github.com/shettyh/pi-troop/blob/main/rfcs/0001-swarm-architecture.md), [RFC-0002](https://github.com/shettyh/pi-troop/blob/main/rfcs/0002-persistent-troop-session.md), [RFC-0003](https://github.com/shettyh/pi-troop/blob/main/rfcs/0003-ux-simplification-and-autonomy.md), and [RFC-0004](https://github.com/shettyh/pi-troop/blob/main/rfcs/0004-main-window-orchestrator.md).

## Orchestrator Tools & Slash Commands

### Main-Window Orchestrator Tools

Registered only on Pi's main session (never inside spawned subagents when `PI_SUBAGENT_CHILD === "1"`):

| Tool | Mode | Purpose |
| --- | --- | --- |
| **`troop_scout`** | Sync, read-only | Run 1..N parallel read-only `troop-scout` queries (`read`/`grep`/`find`/`ls`) and return structured codebase findings + `[TROOP REPO CONTEXT]`. Usable before planning or mid-wave. |
| **`troop_dispatch`** | Async in UI / Wait in `pi -p` | Validate contracts, DAG acyclicity, disjoint concurrent `ownedPaths`, `protectedPaths`, and project command trust fail-fast; freeze `contracts.md` and launch parallel worktree execution. |
| **`troop_update`** | Sync atomic tx | Mutate a live or paused wave in one SQLite transaction: amend contracts, add multi-task flows (`addTasks` + `beforeTaskIds`), update mutable tasks, steer/retry/skip workers, or approve/reject proposals. |
| **`troop_inspect`** | Sync, read-only | Inspect wave `status`, individual `task`, `diff`, audit `logs`, frozen `contracts`, or shared `blackboard` entries. |
| **`troop_control`** | Sync lifecycle | Run-level switches: `pause`, `resume` (with optional `maxBudgetUsd`), `apply`, `undo`, or `stop` (optional `force`). |

### Minimal `/troop` Slash Commands

Slash commands are deterministic zero-LLM utilities plus one interactive prompt shortcut:

| Command | Description |
| --- | --- |
| `/troop [--plan] "<goal>"` | Interactive UI prompt shortcut: sends `<goal>` into Pi's main window to orchestrate with `troop_scout` and `troop_dispatch` (add `--plan` to confirm the plan in chat first). Bare `/troop` shows status when a wave is active or help when idle. |
| `/troop stop [--force]` | Zero-LLM kill switch to abort any active wave immediately (`--force` also deletes worktrees & temporary branches; alias: `/troop exit`). |
| `/troop undo` | Safe 1-step rollback of the last landed wave (refuses cleanly with a `git revert` command if `HEAD` moved or tree is dirty). |
| `/troop configure [show\|set\|unset\|reset] [--project]` | Interactive 6-choice defaults wizard (`profile`, `model` + per-role overrides, `maxBudgetUsd`, `maxConcurrency`, `autoApply`, project `finalVerifyCommands`) plus scriptable sub-actions. |
| `/troop status [taskRef] [--logs [n]]` | Zero-LLM view of wave progress, phases, task states, budget, single-task details, or recent audit logs. |
| `/troop diff [taskRef]` | Zero-LLM view of the integration branch diff or a single task's diff. |
| `/troop help` | Compact command and tool overview. |

See the full [Command, Tool & Configuration Reference](https://github.com/shettyh/pi-troop/blob/main/docs/reference.md) for complete tool parameter schemas, profiles, environment variables, smart landing & undo guarantees, migration notes, and configuration details.

## Development

```bash
npm install
npm run typecheck
npm test
npm run bench:smoke
```

For deterministic synthetic benchmarks, main-window planning evals (`scout-eval`), and head-to-head A/B comparisons (`compare`), see [`bench/README.md`](https://github.com/shettyh/pi-troop/blob/main/bench/README.md).

## License

Licensed under the [Apache License, Version 2.0](https://github.com/shettyh/pi-troop/blob/main/LICENSE).
