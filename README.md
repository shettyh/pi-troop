# pi-troop

Multi-agent swarm orchestration extension for [Pi](https://pi.dev). **Your main Pi window stays the orchestrator** — start with `/troop <goal>`, watch parallel scouts, workers, and verifiers in an interactive tree right below your editor, inspect any live agent stream with `↓` + `Enter`, keep talking to steer mid-flight, and land verified changes safely.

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

Inside a Pi session in your Git repository, start a swarm with `/troop <goal>` — or just talk naturally in chat:

```text
/troop Migrate the storage layer to an async API across all adapters and update the tests
```

- **Small or sequential task?** Pi automatically takes the single-agent fast path and edits directly with its normal tools — zero worktree or merge overhead.
- **Large or parallelizable work?** Pi orchestrates the swarm while keeping your main window responsive:
  1. **Parallel read-only scouting** — Investigates multiple areas of your repository concurrently without filling your main chat with raw files, showing live scouts in the below-editor tree.
  2. **Adaptive plan approval** — Executes clear, well-scoped goals directly; pauses conversationally in chat for plan approval only on large, multi-phase, high-risk, or ambiguous goals.
  3. **Smart tiered worker routing** — Inherits your active Pi session model by default; when tiered worker models (`easy` / `medium` / `hard`) are configured in `/troop models`, the controller classifies each task deterministically and auto-escalates (`easy → medium → hard`) on failure or verifier rejection.
  4. **Interactive below-editor tree & live agent streams** — Press `↓` from an empty editor (or `Alt+T`, or click any row) to navigate the swarm tree (`↑`/`↓`), press `Enter` to open that agent's full-pane live stream, and press `Esc` or type `/back` to return to the main orchestrator.
  5. **Natural-language steering & autonomous permissions** — Keep talking (or run `/troop <steering instruction>` while a wave is active) to adjust tasks, contracts, or in-flight workers, or ask Pi to inspect status, show a diff, or undo the last wave. Permissions and worktree setup are handled automatically; Pi only pauses when genuine human input is needed.
  6. **Automated verification & smart landing** — Auto-detects fast per-merge checks (`typecheck`/`lint`) and full final verification commands, runs adaptive fresh-context code review, and lands verified changes onto your branch automatically (fast-forward, clean merge, or a non-destructive `troop/result-<runId>` review branch if tracked edits or conflicts would collide).

## Commands

Only **3 commands, 0 flags** — everything else (status, diff, steering, undo) works through natural language in chat:

| Command | Description |
| --- | --- |
| `/troop <goal>` | Start a swarm wave for `<goal>`, or steer/update the active wave if one is already running. Bare `/troop` shows active wave status or a quick usage hint. |
| `/troop models` | Open the model selection UI for `Scout`, `Verifier`, and `Workers` (`default` + `easy` / `medium` / `hard` tiers). |
| `/troop stop` | Immediately abort the active wave and clean up temporary worktrees and branches. |

## Interactive Swarm Tree & Live Agent Streams

While scouts or a wave are running, a live tree renders below Pi's editor without interfering with typing or prompt history:

- **Enter the tree:** Press `↓` when the editor is empty, press `Alt+T` anytime (even with draft text), or click any row with the mouse.
- **Navigate:** `↑`/`↓` (or `j`/`k`) moves across scouts, phase groups, workers, verifiers, and final verification; `←`/`→` folds/unfolds groups; `↑` at the top row, `Esc`, or typing any character immediately returns focus to the main editor.
- **Inspect live stream:** Press `Enter` (or click an agent row) to open its full-pane auto-tailing stream viewer. Use `↑`/`↓`/`PgUp`/`PgDn`/wheel to scroll, `f` to resume tail follow, `←`/`→` to switch between swarm agents, or type a message to steer a running worker directly.
- **Back to main:** Press `Esc` or type `/back` (or `/main`) to close the stream view and return to the main orchestrator.

## Model Configuration

By default, **all agents inherit your active Pi session model and reasoning level** — zero setup required.

Run `/troop models` to optionally override models for **Scout**, **Verifier**, or **Workers** (either a single worker model or hierarchical **Easy / Medium / Hard** tiers). Reasoning effort is only prompted and allowed when a model is explicitly overridden (and supported by that model); inherited slots always inherit cleanly from your main session.

Settings are saved globally in `~/.pi/agent/troop.json` (overridable via `PI_TROOP_GLOBAL_CONFIG`).

See the full [Command, Tool & Configuration Reference](https://github.com/shettyh/pi-troop/blob/main/docs/reference.md) for complete documentation of configuration, difficulty routing and escalation, interactive TUI controls, verification and landing guarantees, orchestrator tools, and storage paths.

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
