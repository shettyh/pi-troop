# pi-troop

Multi-agent swarm orchestration for [Pi](https://pi.dev). **Your main Pi window stays the orchestrator** — parallel scouts, isolated worktree workers, and verified landing without leaving chat.

## Install

```bash
pi install npm:pi-subagents
pi install npm:pi-troop
```

Or try for one session:

```bash
pi -e npm:pi-subagents -e npm:pi-troop
```

Requires **Node.js `>= 24`**, **Git**, **Pi `>= 1.9`**, and **`pi-subagents >= 0.90`**.

## Usage

In any Git repo inside Pi, run `/troop <goal>` or chat naturally:

```text
/troop Migrate the storage layer to async across all adapters
```

- **Auto fast path** — Small tasks stay solo in Pi; parallelizable work fans out in isolated worktrees and lands safely.
- **Steer in chat** — Adjust running tasks, check status or diffs, or undo the last wave.
- **Live tree** — Press `↓` (empty editor) or `Alt+T` to browse agents, `Enter` for a live stream, `Esc` or `/back` to return.
- **Zero-config models** — Inherits your active Pi model by default; override per role or opt into a stronger read-only `Advisor` (off by default) via `/troop models`.

## Commands

3 commands, 0 flags — everything else happens in chat:

| Command | Description |
| --- | --- |
| `/troop <goal>` | Start a wave or steer the active one. Bare `/troop` shows status or usage. |
| `/troop models` | Pick models for `Default`, `Scout`, `Verifier`, `Workers` (`default`, `Easy`, `Medium`, `Hard`), and optional `Advisor` (off by default). |
| `/troop stop` | Abort the active wave and clean up worktrees and branches. |

See the **[Reference](https://github.com/shettyh/pi-troop/blob/main/docs/reference.md)** for tree controls, tiered routing, verification/landing, orchestrator tools, and storage.

## Development

```bash
npm install
npm run typecheck
npm test
npm run bench:smoke
```

Benchmarks and evals: [`bench/README.md`](https://github.com/shettyh/pi-troop/blob/main/bench/README.md).

## License

[Apache License, Version 2.0](https://github.com/shettyh/pi-troop/blob/main/LICENSE)
