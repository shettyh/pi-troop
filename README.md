# pi-troop

Multi-agent swarm orchestration extension for [Pi](https://pi.dev). Splits large features and cross-cutting refactors into parallel tasks with upfront interface contracts, isolated Git worktrees, verified sequential merges, and a **live Pi-native conversational orchestrator**.

## Install

`pi-troop` delegates worker execution through `pi-subagents`, so install both packages in Pi:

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

Inside a Pi session in your Git repository, start a swarm with `/troop`:

```text
/troop "Migrate storage layer to async API"
```

From there, the workflow stays inside a **Troop-locked orchestrator session** until you exit with `/troop stop`:

1. **Watch durable milestones in scrollback** — Compact milestone cards appear directly in Pi's chat scrollback as scouting finishes, tasks integrate, verification runs, and changes land (zero LLM token bloat).
2. **Troop-first conversational orchestration** — While a Troop session is active or warm (including after a run completes), direct file editing and shell tools (`edit`, `write`, `bash`, `powershell`) are locked on Pi's main agent while read-only tools and Troop tools (`troop_inspect`, `troop_steer`, `troop_control`) stay available. Just type naturally in Pi:
   - *"How is task 2 doing?"* or *"Explain the diff"* → answered directly with `troop_inspect` and read-only tools
   - *"Tell the auth worker to keep the cookie fallback"* → `troop_steer`
   - *"Raise budget to $15 and continue"*, *"Skip the docs task"*, or *"Apply the review branch"* → `troop_control`
   - Any follow-up tweak or new work → routed through `troop_steer(action: "followup")` with warm contracts/diff/blackboard context (and stacked directly on an unapplied review branch when needed)
3. **Automatic smart landing & completion summary** — When the swarm finishes (including after `--plan` reviews or pause/resume cycles), verified commits automatically land on your branch (`ff` → clean `merge` → non-destructive `troop/result-<runId>` review branch if tracked changes or a collision block landing; unrelated untracked files do not block landing). Pi wakes up automatically with a concise summary of what changed, what passed, and how it landed.
4. **Instant zero-LLM safety controls** — Undo a landed run cleanly in one step with `/troop undo`, exit Troop mode and restore direct editing/shell tools with `/troop stop` (add `--force` to also clean up worktrees and branches), or open the contextual action hub with bare `/troop`.

Want to review the plan first or customize defaults?

- **Review contracts before coding:** `/troop --plan "Migrate storage layer to async API"` — shows a readable contracts excerpt with `[Approve & run] [View full contracts.md] [Edit contracts.md in $EDITOR] [Revise with feedback] [Abort]`; approving runs and auto-applies exactly like a normal run.
- **Single-agent fast-path & override:** If the scout determines a task is small or tightly coupled (`recommended: false`), interactive `/troop "<goal>"` automatically hands the goal, scout rationale, and contract notes back to Pi's main agent directly in-session (zero worktree/merge overhead). Pass `--force-swarm` to force a swarm anyway.
- **Keep changes on an integration branch:** `/troop --no-apply "Migrate storage layer to async API"`
- **Pick an intent profile:** `/troop --profile thorough "..."` (`fast` | `balanced` *(default)* | `thorough`).
- **Customize defaults:** `/troop configure` opens a 6-choice wizard: profile, model (one `provider/model[:thinking]` for all roles, with per-role customization), budget, concurrency, auto-apply, and project-scoped verification commands.

## How it works

1. **Scout with chat context & repo memory** — A read-only scout automatically inherits recent Pi chat turns, mentioned files, and bounded cross-run repository memory (`.pi/troop/memory.json`) to design a task DAG with short semantic slugs (e.g. `auth-api`, `sync-tests`), shared interface contracts, and non-overlapping file ownership. Small tasks route straight to Pi's single-agent fast-path.
2. **Run workers in parallel with complexity routing** — Independent tasks execute concurrently in isolated Git worktrees (optionally tiered by task `complexity` via `complexityModels`) while Pi's main agent remains live to answer questions, steer workers (`troop_steer`), or handle checkpoints (`troop_control`).
3. **Adaptive verification & serial merges** — Finished tasks merge one by one onto an integration branch with strict file scope and test/build checks. Under `balanced` (default), `verifierPolicy: "adaptive"` runs fresh-context per-task review with specialized lenses (`security`, `contracts`, `test_gaps`, `concurrency`, `correctness`) when risk/diff warrants it, followed by a holistic final adversarial review (`finalAdversarialReview`) across the integrated diff.
4. **Land cleanly & summarize** — Verified commits auto-apply safely onto your branch (or fall back non-destructively to `troop/result-<runId>`), temporary worktrees are cleaned up, repo memory is updated, and Pi summarizes the result with `/troop undo` guidance.

For architecture and UX design details, see [RFC-0001](https://github.com/shettyh/pi-troop/blob/main/rfcs/0001-swarm-architecture.md), [RFC-0002](https://github.com/shettyh/pi-troop/blob/main/rfcs/0002-persistent-troop-session.md), and [RFC-0003](https://github.com/shettyh/pi-troop/blob/main/rfcs/0003-ux-simplification-and-autonomy.md).

## Primary Commands & Pi Orchestrator Tools

### Daily Commands

| Command | Description |
| --- | --- |
| `/troop "<goal>"` | Start a swarm (`--plan`, `--no-apply`, `--yes`, `--profile <fast\|balanced\|thorough>`, `--max-budget <usd\|none>`, `--concurrency <n>`, `--trust-project-commands`; advanced flags like `--force-swarm` in `/troop help --all`) |
| `/troop` | Open the contextual TUI hub for the active run (recovery actions, apply/undo, pause/resume, stop) or show compact help when idle |
| `/troop status [taskRef] [--logs [limit]]` | Run progress, task states with inline failure reasons, and budget; drill into one task (exact ID, prefix, or title keyword) or recent audit logs |
| `/troop diff [taskRef]` | Inspect the integration branch diff or a single task's diff (accepts exact ID, prefix, or title keyword) |
| `/troop undo` | Safe 1-step rollback of the last auto-applied run (refuses safely if tree is dirty or `HEAD` moved) |
| `/troop stop [--force]` | Zero-LLM kill switch to abort any active run, exit Troop-locked mode, and restore direct editing/shell tools (`--force` also cleans worktrees & branches; alias: `exit`) |
| `/troop configure [show\|set\|unset\|reset] [--project]` | 6-choice defaults wizard, plus scriptable sub-actions |
| `/troop help [--all]` | Show primary commands (`--all` also lists headless/scripting aliases) |

Headless/scripting aliases (`plan`, `run`, `approve`, `apply`, `pause`, `resume`, `abort`, `clean`) are listed only in `/troop help --all`. Older manual DAG-surgery commands and flags were removed in RFC-0003 Phase B and now fail with a hint — see the [migration table](https://github.com/shettyh/pi-troop/blob/main/docs/reference.md#removed-in-phase-b).

### Live Pi Orchestrator Tools

When a Troop run is active or warm in your session, Pi's main agent automatically receives compact live context and three tools (never registered inside worker subagents):

- **`troop_inspect`** — Read-only inspection of run status, individual tasks, diffs, audit logs, and frozen contracts.
- **`troop_steer`** — Steer running or queued workers in plain English (live RPC steer in `rpc_detached`, or graceful cancel-with-note + retry in `delegation`), retry failed tasks with hints, or launch follow-up waves.
- **`troop_control`** — Pause, resume (with optional budget bump), skip tasks, approve/reject proposals, amend contracts, diagnose failures, apply, undo, or stop a run conversationally.

See the full [Command & Configuration Reference](https://github.com/shettyh/pi-troop/blob/main/docs/reference.md) for tool parameters, flags, profiles, smart landing & undo guarantees, configuration files, and extension details.

## Development

```bash
npm install
npm run typecheck
npm test
npm run bench:smoke
```

For end-to-end synthetic benchmarks and live Pi dogfooding scenarios, see [`bench/README.md`](https://github.com/shettyh/pi-troop/blob/main/bench/README.md).

## License

Licensed under the [Apache License, Version 2.0](https://github.com/shettyh/pi-troop/blob/main/LICENSE).
