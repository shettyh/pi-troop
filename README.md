# pi-troop

Multi-agent swarm orchestration extension for [Pi](https://pi.dev). **Your main Pi window stays the orchestrator** — talk naturally with no mode locks, offload parallel read-only research, dispatch parallel workers in isolated Git worktrees, adjust a live wave mid-flight, and land verified changes safely with 1-step `/troop undo`.

## Install

`pi-troop` runs subagents through `pi-subagents`, so install both packages in Pi:

```bash
pi install npm:pi-subagents
pi install npm:pi-troop
```

Or try it for a single session without changing your Pi settings:

```bash
pi -e npm:pi-troop
```

Requires **Node.js `>= 24`**, **Git**, **Pi `>= 1.9`**, and **`pi-subagents >= 0.90`**.

## Quick Start

Inside a Pi session in your Git repository, **just talk naturally** — no slash-command ceremony, no mode locks, and no modal gates:

```text
Migrate the storage layer to an async API across all adapters and update the tests.
```

- **Small or tightly coupled task?** Pi edits directly with its normal tools — zero worktree or merge overhead.
- **Large or parallelizable work?** Pi orchestrates the wave automatically while keeping you in your normal chat window:
  1. **Parallel read-only research** — Investigates multiple areas of your repository concurrently without filling your main conversation with raw files.
  2. **Conversational planning when you want it** — Ask *"propose a plan first"* (or run `/troop --plan "<goal>"`) to review shared contracts, tasks, and file ownership right in chat before dispatching.
  3. **Parallel Git-worktree workers** — Validates task dependencies and disjoint file ownership up front, then runs independent workers concurrently in isolated Git worktrees with live progress in Pi.
  4. **Mid-wave adjustments** — Keep talking while workers run to add tasks, edit queued work, update shared contracts, steer workers, or retry/skip failed tasks.
  5. **Automated verification & review** — Auto-detects your repository's test/check commands (`package.json`, `Cargo.toml`, `go.mod`, `pyproject.toml`, or `Makefile`) and runs adaptive fresh-context code review across tasks and the final integrated diff.
  6. **Smart landing & 1-step undo** — Verified changes land onto your branch automatically (fast-forward, clean merge, or a non-destructive `troop/result-<runId>` review branch if tracked edits or conflicts would collide), with `/troop undo` available to roll back cleanly.

Want an explicit prompt shortcut? `/troop "<goal>"` (or `/troop --plan "<goal>"`) sends the goal straight into your main Pi window for swarm orchestration.

## Commands

| Command | Description |
| --- | --- |
| `/troop [--plan] "<goal>"` | Send `<goal>` into Pi's main window to orchestrate a wave (add `--plan` to confirm the plan in chat first). Bare `/troop` shows status when a wave is active or help when idle. |
| `/troop configure [show\|set\|unset\|reset]` | Pick models for all roles or override `scout`, `worker`, and `verifier` individually (saved globally in `~/.pi/agent/troop.json`). |
| `/troop status [taskRef] [--logs [n]]` | Show current wave progress, phases, task states, budget, single-task details, or recent logs. |
| `/troop diff [taskRef]` | View the wave's integrated diff or a single task's diff. |
| `/troop undo` | Safely roll back the last landed wave (refuses cleanly with a `git revert` command if `HEAD` moved or your working tree is dirty). |
| `/troop stop [--force]` | Stop an active wave immediately (`--force` also removes temporary worktrees and branches; alias: `/troop exit`). |
| `/troop help` | Show a compact command overview. |

## Model Configuration

`pi-troop` works out of the box with sensible defaults — the only setting you ever need to configure is which models to use. Run `/troop configure` for an interactive picker, or set models directly:

```bash
/troop configure set model anthropic/claude-sonnet-4:medium
/troop configure set verifier.model anthropic/claude-opus-4:high
/troop configure show
```

Settings are stored globally in `~/.pi/agent/troop.json` (overridable via `PI_TROOP_GLOBAL_CONFIG`).

See the full [Command, Tool & Configuration Reference](https://github.com/shettyh/pi-troop/blob/main/docs/reference.md) for complete documentation of configuration options, verification and landing guarantees, orchestrator tools, and storage paths.

## Development

```bash
npm install
npm run typecheck
npm test
npm run bench:smoke
```

For synthetic benchmarks, planning evaluations (`scout-eval`), and head-to-head A/B comparisons (`compare`), see [`bench/README.md`](https://github.com/shettyh/pi-troop/blob/main/bench/README.md).

## License

Licensed under the [Apache License, Version 2.0](https://github.com/shettyh/pi-troop/blob/main/LICENSE).
