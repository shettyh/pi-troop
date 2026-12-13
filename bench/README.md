# pi-troop Dogfood Benchmark Harness

`bench/` provides self-contained, zero-dependency synthetic TypeScript repositories for evaluating `pi-troop` end to end under [RFC-0004](../rfcs/0004-main-window-orchestrator.md):

- **Fast deterministic CI smoke runs (runs anywhere, including CI)** — `npm run bench:smoke` and `test/bench.test.ts` feed each scenario's reference plan directly into `TroopController.createFromPlan` (and `TroopController.mutateDag` for contract-amendment recovery) using `WorktreeManager` + `FakeRunnerAdapter` with **zero `troop-scout` spawns, no `pi` CLI, no `pi-subagents`, and no LLM credentials required**.
- **Main-window planning eval (`scout-eval`)** — evaluates main-window planning and swarm-vs-solo routing across 16 cases using `PI_TROOP_DRY_RUN_DISPATCH=1` (or 100% offline with `--replay`).
- **Head-to-head live A/B compare (`compare`)** — compares single-agent Pi (`pi -p --mode json`) against `pi-troop` profiles (`troop-fast`, `troop-balanced`, `troop-thorough`) from identical `baseCommit`s using isolated temp `PI_TROOP_GLOBAL_CONFIG` files and plain natural prompts.
- **Interactive live Pi dogfooding (`init` -> `pi -e .` -> `grade`)** — materialize a clean Git repo, run a real session in Pi, and grade against hidden acceptance tests while extracting objective SQLite/event metrics.

Requires **Node.js `>= 24.0.0`** (native TypeScript execution + `node:sqlite`) and `git` / `tar`.

## Quick Start

```bash
# List all 9 built-in dogfood scenarios
node bench/cli.ts list

# Run deterministic reference smoke tests across all 9 scenarios
npm run bench:smoke

# Offline deterministic planning-eval sanity check (16 cases)
node bench/cli.ts scout-eval --replay
```

## Live Pi Dogfooding Workflow (Local-Only)

> **Note:** Live LLM dogfooding and live `scout-eval` / `compare` runs require a local `pi` CLI installation, `pi-subagents`, and configured provider credentials. For CI and offline environments, use `npm run bench:smoke`, `node bench/cli.ts scout-eval --replay`, and `npm test`.

1. **Materialize a clean scenario repository**

   ```bash
   node bench/cli.ts init wave-fanout --dir /tmp/pi-troop-wave-fanout
   ```

   If `--dir` is omitted, a temporary directory under the OS temp folder is created. The command initializes a fresh `main` branch with baseline files (no hidden acceptance tests) and prints copy-pasteable Pi commands.

2. **Start Pi with `pi-troop` loaded and prompt naturally**

   ```bash
   cd /tmp/pi-troop-wave-fanout
   pi -e /path/to/pi-troop
   ```

   Inside the Pi session, either:

   - Paste the scenario goal directly into the main Pi window (Pi decides whether to edit solo or orchestrate via `troop_scout` + `troop_dispatch`), or
   - Use the interactive shortcut printed by `init`: `/troop "<goal>"` (or `/troop --plan "<goal>"` to review contracts and tasks in chat before dispatching).

3. **Grade the result**

   ```bash
   node bench/cli.ts grade wave-fanout --repo /tmp/pi-troop-wave-fanout
   ```

   - Defaults `--ref` to `HEAD` (auto-landed by `apply("auto")`). Pass `--ref troop/<runId>/integration` (or `troop/result-<runId>`) to grade an unapplied branch.
   - Pass `--run-id <runId>` to select a specific run's metrics when multiple runs exist in `.pi/troop/` (otherwise the latest run is auto-detected).
   - Pass `--check-fp` to re-grade verifier-rejected candidate commits and detect `verifier_false_positive`s.
   - Pass `--json` to emit machine-readable JSON combining `GradeResult` and `metrics` (`SwarmRunMetrics`).

## CLI Reference

All subcommands are invoked via `node bench/cli.ts <subcommand> [options]`. Value flags accept either `--flag value` or `--flag=value`.

| Subcommand | Arguments & Flags | Description | Exit Code |
| --- | --- | --- | --- |
| `list` | `[--json]` | List all registered scenarios (`id`, `title`, `category`, `expectedSwarmRecommended`, `description`; JSON also includes `goal`). | `0` on success, `1` on invalid args. |
| `init` | `<scenarioId> [--dir <path>] [--json]` | Create a fresh Git repository with the scenario's baseline files on `main` and print live Pi instructions. Refuses a non-empty `--dir`. | `0` on success, `1` on error. |
| `grade` | `<scenarioId> --repo <path> [--ref <ref>] [--run-id <runId>] [--check-fp] [--json]` | Export `<ref>` (default `HEAD`) to a clean temp dir, overlay hidden acceptance tests, run `gradeCommands`, and print report + `SwarmRunMetrics` (including adaptive review stats & MAST failure attribution). | `0` if all grade commands pass, `1` if any fail or on error. |
| `smoke` | `[scenarioId] [--json]` | Run the deterministic RFC-0004 reference smoke pipeline (`createFromPlan` + `mutateDag`) for all scenarios (or a single `<scenarioId>`) using `FakeRunnerAdapter` and print a summary table. | `0` if every scenario passes baseline, pre-grade fail, completed run, and post-grade; `1` otherwise. |
| `scout-eval` | `[--replay] [--case <id1,id2>] [--category <cat>] [--model <m>] [--thinking <t>] [--concurrency <n>] [--timeout <ms>] [--pi-subagents <path>] [--out <path>] [--json]` | Evaluate main-window planning & routing across 16 cases using `PI_TROOP_DRY_RUN_DISPATCH=1` (or `--replay` offline against reference drafts), scoring routing precision/recall, DAG parallelism, `ownedPaths` tightness, semantic slugs, and contract coverage. | `0` if all cases succeed with valid schema, `1` otherwise. |
| `compare` | `[scenarioId1,scenarioId2] [--arms single,troop-balanced] [--model <m>] [--thinking <t>] [--max-budget <usd>] [--concurrency <n>] [--timeout <ms>] [--force-swarm] [--check-fp] [--pi-subagents <path>] [--keep-repos] [--out <path>] [--json]` | Head-to-head live A/B runner comparing `single` (`pi -p --mode json`) vs `troop-fast` / `troop-balanced` / `troop-thorough` from identical `baseCommit`s via isolated temp `PI_TROOP_GLOBAL_CONFIG` files and plain natural prompts, emitting a Markdown + JSON scorecard. | `0` if every arm passes all selected scenarios, `1` otherwise. |
| `help` | *(also `--help`, `-h`)* | Print CLI usage summary. | `0`. |

## Built-in Scenarios

| Scenario ID | Title | What It Tests |
| --- | --- | --- |
| `wave-fanout` | Plugin Metrics Pipeline | **Multi-wave parallel fan-out & contract freezing.** Wave 0 defines shared types (`src/types.ts`), unlocking 3 independent parallel workers (`src/collectors/counter.ts`, `src/collectors/histogram.ts`, `src/formatters/prom.ts`) before Wave 2 wires `src/registry.ts` (preserving backwards-compatible baseline methods) and `src/index.ts`. |
| `breaking-refactor` | Result-Type Error Refactor | **Cross-module breaking refactor with deferred verification.** Migrates a throwing command pipeline (`src/errors.ts`, `src/parser.ts`, `src/validator.ts`, `src/executor.ts`, `src/index.ts`, `test/pipeline.test.ts`) to a discriminated `Result<T, AppError>` union (`PARSE_ERROR`, `VALIDATION_ERROR`, `EXEC_ERROR`), exercising `skipPerMergeVerify: true` on intermediate interface tasks followed by full verification once callers and tests are updated. |
| `upstream-trap` | Invoice Discount Engine with Hidden Upstream Rounding Bug | **Upstream defect discovery & cross-task correctness.** Implements tiered percentage + fixed-cap discounts (`src/discounts.ts`) and exact integer-cent invoice totals (`src/invoice.ts`) over a seeded `src/currency.ts` that uses `Math.floor` and IEEE-754 floats (causing 1-cent errors on cases like `$19.99 * 15%` and `90¢ * 35%`). |
| `proposal-splice` | Event Bus v2 Migration with Hidden Consumer Splice | **Dynamic worker task proposals & auto-splicing.** Upgrades `src/events.ts` and `src/dispatcher.ts` to `EventEnvelope` v2 (`schemaVersion: 2`, `correlationId`, `emittedAt`), while a hidden downstream consumer (`src/analytics.ts`) lies outside initial `ownedPaths`. Worker `t1` submits a real `troop_propose_task` with `blocks: ["t2"]` under `proposalPolicy: "auto_admit"`, auto-splicing `t_prop_1` ahead of final integration task `t2`. |
| `contract-amendment` | Multi-Tenant Session Auth with Mid-Run Contract Amendment | **Mid-run `contract_blocker` & atomic `mutateDag` contract amendment.** Frozen Contract v1 omits `tenantId` from `SessionToken`/`createSessionToken` (`src/types.ts`). Worker `t1` posts a real `contract_blocker` while sibling `t2` finishes stale v1 work into `queued_for_merge`; the smoke harness invokes `controller.mutateDag({ amendContracts: { ..., allowBreaking: true }, addTasks: [t_rec_1], resume: true })` (bumping `contractVersion` `1 -> 2`, resetting stale `t2`, adding reconciliation task `t_rec_1`) and passes hidden acceptance grading. |
| `detached-reload` | KV Snapshot & Compaction Engine over Detached UDS Reload | **`rpc_detached` lifecycle, UDS IPC, `/reload`, and `steerTask`.** Builds checksummed JSONL snapshots (`src/codec.ts`), log compaction (`src/compactor.ts`), and `KVStore` integration (`src/store.ts`, `src/index.ts`) under `workerExecutionMode: "rpc_detached"` over real Unix domain socket IPC (`UnixSocketBridgeClient`), exercising `shutdown()` + `openRun()` reload survival, post-reload UDS blackboard read/post, and live `steerTask()`. |
| `anti-swarm-offbyone` | Single-File Paginator Edge-Case Bugfix | **Anti-swarm routing trap.** Tightly scoped 1-file boundary bugfix (`src/paginator.ts`) where the main window should edit directly rather than dispatching a swarm (`recommended: false`). |
| `anti-swarm-sequential-chain` | Tightly Sequential Config Env Duration Upgrade | **Sequential chain anti-swarm trap.** Tightly coupled 2-file upgrade (`src/env-parser.ts` -> `src/config-loader.ts`) with zero independent branches where solo editing is strictly better (`recommended: false`). |
| `modular-commerce` | Multi-Module Checkout V2 Engine | **Large synthetic repo (36 files across 9 modules).** Tests high-parallelism Checkout V2 fan-out across 4 parallel domain workers (`discounts`, `tax`, `shipping`, `inventory`) + 2 downstream workers (`checkout`, `reporting`) where single-agent context saturates. |

## Live Eval Workflows (`scout-eval` & `compare`)

> Live LLM evals require a local `pi` CLI installation and configured provider credentials. Local outputs written via `--out bench/results/...` are gitignored (`bench/results/`).

### Main-Window Planning Eval (`scout-eval`)

Evaluates **RFC-0004 main-window planning quality & swarm-vs-solo routing** across all 16 cases (9 dogfood scenarios + 7 extra parallel/refactor/anti-swarm traps):

- **Offline `--replay` mode:** validates and scores each case's reference draft using `validateScoutDraft` with zero LLM calls.
- **Live mode:** runs `pi -p --mode json` with `pi-troop` loaded, `PI_TROOP_DRY_RUN_DISPATCH=1`, `PI_TROOP_TRUST_PROJECT_COMMANDS=1`, and an isolated temp `PI_TROOP_GLOBAL_CONFIG` against each materialized scenario repo using the plain natural `goal` prompt:
  - When the main window calls `troop_dispatch`, full pre-flight validation runs and `.pi/troop/dry-run-plan.json` is written (without creating Git branches or spawning workers); `scout-eval` parses and scores it as `recommended: true` on routing, parallelism, `ownedPaths` tightness, semantic slugs, and contract coverage.
  - When `.pi/troop/dry-run-plan.json` is **not** written (the main window handled the goal directly as a solo edit), `scout-eval` records a clean `recommended: false` single-agent decision so anti-swarm traps score accurately.

```bash
# Offline deterministic sanity check against reference drafts
node bench/cli.ts scout-eval --replay

# Live main-window planning eval against a specific model
node bench/cli.ts scout-eval \
  --model anthropic/claude-sonnet-4-5 \
  --concurrency 3 \
  --out bench/results/scout-sonnet
```

### Head-to-Head A/B Compare (`compare`)

Runs identical scenarios from the same `baseCommit` + model under single-agent Pi vs `pi-troop` profiles (`troop-fast`, `troop-balanced`, `troop-thorough`):

- Writes an isolated temp `PI_TROOP_GLOBAL_CONFIG` JSON per arm (`profile`, `roleModels`, `maxBudgetUsd`, `maxConcurrency`, `autoApply: true`) with `PI_TROOP_TRUST_PROJECT_COMMANDS=1` so the materialized scenario repo stays 100% clean.
- Sends the plain natural `scenario.goal` prompt directly to `pi -p --mode json` (no legacy `/troop run` command). Passing `--force-swarm` appends an explicit user instruction telling Pi to execute via `troop_scout` and `troop_dispatch`.
- Computes `singleAgentFastPath = !latestRunId` (true whenever the main window solved the task directly without dispatching a swarm wave).

```bash
node bench/cli.ts compare wave-fanout,anti-swarm-offbyone,modular-commerce \
  --arms single,troop-fast,troop-balanced \
  --model anthropic/claude-sonnet-4-5 \
  --check-fp \
  --out bench/results/compare-sonnet
```

### MAST-Style Failure Attribution & Adaptive Review Metrics

`extractRunMetrics` automatically classifies every non-integrated attempt into MAST root-cause buckets:
- `scout_bad_split` — `scope_violation`, `contract_blocked`, or verifier `contract_gap` escalation
- `worker_impl_bug` — `verify_cmd_failed` or `verifier_rejected` inside valid scope
- `merge_friction` — `rebase_conflict`
- `verifier_false_positive` — when `--check-fp` is passed, grades verifier-rejected candidate commits against hidden acceptance tests and reclassifies working commits that were rejected unnecessarily
- `infra_or_runtime` — `worker_error` or `interrupted`

## How Hidden Acceptance Grading & Metrics Work

### Isolated Zero-Mutation Grading

`gradeScenarioRepo` (in [`bench/runner.ts`](./runner.ts)) never writes into or checks out branches in your target repository:

1. Resolves `--ref` (default `HEAD`) to a commit SHA via `git rev-parse --verify <ref>^{commit}`.
2. Streams that commit into a fresh temporary directory via `git archive --format=tar <commitSha> | tar -xf -`.
3. Overlays the scenario's hidden `acceptanceTests` files (for example `__grade__/*.test.ts`) into the temporary directory.
4. Runs every command in `scenario.gradeCommands` sequentially in the temporary directory (with stripped `GIT_*` / `NODE_TEST_*` env vars and 128 KiB stdout/stderr capture caps).
5. Always deletes the temporary directory on exit.

### Automatic Run Metrics Extraction

When grading a repository that contains `.pi/troop/<runId>/state.sqlite`, `extractRunMetrics` reads both the SQLite state store and `events.jsonl` (via `TroopStore`) to produce `SwarmRunMetrics`:

- **Run status & timing**: `runId`, `status`, `contractVersion`, `workerExecutionMode`, and `durationMs`.
- **Task outcomes**: `tasksTotal`, `tasksIntegrated`, `tasksFailed`, `tasksSkipped`.
- **Worker attempts**: `totalAttempts` and `attemptsByOutcome` breakdown across all tasks.
- **Orchestration signals**: `proposalsTotal`/`Approved`/`Rejected`/`Discarded`, `contractAmendments`, `workerSteers`, `reattachedWorkers`, `blackboardCommitted`, and `stallDetections`.
- **Budget**: `spawnsUsed`, `inputTokens`, `outputTokens`, and `estimatedCostUsd`.

### Deterministic Smoke Verification (`runReferenceSmoke`)

`runReferenceSmoke` validates every scenario end to end without an LLM:

1. Materializes the scenario in a temp repo and checks that baseline verification commands pass at `baseCommit` (`Baseline: PASS`).
2. Grades `baseCommit` with the hidden acceptance tests and asserts it fails before any work is done (`Pre-Grade: FAIL (ok)`).
3. Runs `TroopController.createFromPlan` -> `waitUntilSettled` against a real `WorktreeManager` and `FakeRunnerAdapter` (failing loudly if `troop-scout` is ever unexpectedly spawned), replaying `scenario.reference.steps` via `readWorkerBinding`:
   - **Dynamic proposals (`proposal-splice`)**: submits real `proposeTask` payloads through the active run bridge (`getRunBridge` or `UnixSocketBridgeClient`), auto-splices admitted `t_prop_*` tasks ahead of `blocks` targets, and replays the proposed task's file edits.
   - **Contract amendments (`contract-amendment`)**: posts a real `contract_blocker`, lets a concurrent sibling finish into `queued_for_merge` during drain pause, and recovers atomically via `controller.mutateDag({ amendContracts: { ..., allowBreaking: true }, addTasks, resume: true })`.
   - **Detached UDS `/reload` & steer (`detached-reload`)**: binds a real temporary Unix domain socket (`PI_TROOP_SOCK_DIR`), exercises `UnixSocketBridgeClient` blackboard read/post, runs `shutdown()` + `openRun()` while a detached worker stays active, verifies post-reload UDS connectivity + live `steerTask()`, and completes integration cleanly.
4. Grades the resulting `troop/<runId>/integration` branch with the hidden acceptance tests (`Post-Grade: PASS`) and cleans up all temporary directories and sockets.

## Adding a New Scenario

1. Create `bench/scenarios/<scenario-id>.ts` exporting a `DogfoodScenario` (defined in [`bench/types.ts`](./types.ts)):
   - `id`, `title`, `description`, and `goal` (the natural prompt sent to Pi).
   - `files`: baseline repository files (keep them zero-dependency TypeScript runnable with `node --test`).
   - `perMergeVerifyCommands` / `finalVerifyCommands`: repo-local checks that must pass on the baseline commit and after integration.
   - `acceptanceTests` & `gradeCommands`: hidden test files (conventionally under `__grade__/`) that **fail** on the baseline commit and **pass** once the goal is satisfied.
   - `reference`: a reference `ScoutDraft` and per-task `ReferenceWorkerStep[]` (`files` and optional `deleteFiles`) used by `smoke` and `scout-eval --replay`.
2. Export and register the scenario in [`bench/scenarios/index.ts`](./scenarios/index.ts) (`DOGFOOD_SCENARIOS`).
3. Verify your scenario deterministically:

   ```bash
   node bench/cli.ts smoke <scenario-id>
   npm run typecheck
   npm test
   ```
