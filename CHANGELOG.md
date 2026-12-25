# Changelog

## [0.16.0](https://github.com/shettyh/pi-troop/compare/v0.15.0...v0.16.0) (2026-12-25)


### Features

* **advisor:** add /troop models off-by-default slot, tree/stream/scrollback/format UX, and docs ([4b664a0](https://github.com/shettyh/pi-troop/commit/4b664a034bd64ca4cd58d4e07e505703c6c04080))
* **advisor:** add core types, default-off config slot, read-only role, schemas, prompts, and runner-session support ([95dd16b](https://github.com/shettyh/pi-troop/commit/95dd16b33fbd9597e7eba1ef0e4dee2159e4cc71))
* **advisor:** add optional stronger-model advisor role, troop_advise, and tree/stream UX ([624726e](https://github.com/shettyh/pi-troop/commit/624726e4a02f60ae3da4484b48d13241eb0ae690))
* **advisor:** wire troop_advise tool, automatic stuck diagnosis, and triage counsel ([19c7fbc](https://github.com/shettyh/pi-troop/commit/19c7fbc0d505f6e5e84ab3798f197ceb2011bd14))
* **critical-path:** add verified upstream handoffs, Wave-0 pure-declaration deferral, and default tool budgets ([bf4b64d](https://github.com/shettyh/pi-troop/commit/bf4b64de7d8cc727b3e7280e46c14f184e256a3d))
* **handoffs,ux:** add verified upstream handoffs, Wave-0 fast-track, tool caps, and Mission-Control UX ([ea225d0](https://github.com/shettyh/pi-troop/commit/ea225d0d1949749e3fd1e8dfada13fba865b890d))
* **telemetry,bench:** add cache/turn budget accounting, phase latency metrics, and multi-arm compare ([f740732](https://github.com/shettyh/pi-troop/commit/f740732a29950aa73ad4c6718b8e7cc0c8114441))
* **ux:** Mission-Control tree topology, SQLite stream hydration, full-state inline steering & model/tier visibility ([ce40ad5](https://github.com/shettyh/pi-troop/commit/ce40ad50c0f8d07f28bf1c43848581cd514e43c7))


### Bug Fixes

* **advisor:** settle waiters on abort during triage_counsel, handle inherited thinking dedup, and fix troop_advise doc ([9b42b07](https://github.com/shettyh/pi-troop/commit/9b42b07fba44d3b0b1962ae9b2e561f00b19d97d))
* **advisor:** unify scrollback milestones via emitAdvisorMilestone and clear abandoned pre-dispatch advisor state ([13a25c8](https://github.com/shettyh/pi-troop/commit/13a25c8a346ea48036749bcec2a8df614046cbf3))
* **bench:** clarify wave-fanout spec, guard fast-path detection, and attribute exit-127 verify errors ([ac06697](https://github.com/shettyh/pi-troop/commit/ac066971bc542d8fbcdc02a5eb528c4650925bbd))
* **bench:** clarify wave-fanout spec, guard fast-path detection, and attribute exit-127 verify errors ([57e465c](https://github.com/shettyh/pi-troop/commit/57e465cc485c0c5bf818406ca3f7d57371c5958a))
* **critical-path,docs:** enforce default scoutToolBudget in troop_scout and document handoffs, Wave-0 deferral, and tool caps ([ef06c51](https://github.com/shettyh/pi-troop/commit/ef06c518f07a5197d134e95c63a8e31471962e8e))
* **reliability,ux,bench:** harden verification, polish UX hygiene, and add multi-arm benchmarking ([242f09c](https://github.com/shettyh/pi-troop/commit/242f09cbf451fc0cd756386ae4fe5753e00bf40d))
* **reliability:** avoid spurious runner.stop on sync delegation completion and guard recycleStalledWorker role ([4dfb2f2](https://github.com/shettyh/pi-troop/commit/4dfb2f2950181b3dab07664f04d8eb625dfa01c8))
* **reliability:** harden verify fast-fail, final-review diff gating, stall recycle, and reload metadata ([60bcf80](https://github.com/shettyh/pi-troop/commit/60bcf80f733d4430036d0153c360c03208ad0401))
* **review,config,ux:** tighten pure-declaration syntax, preserve unlimited tool budgets in createFromPlan, and pass allTasks in troop_inspect ([5b88041](https://github.com/shettyh/pi-troop/commit/5b8804104f6c7efb173ec4ea26b7bc91e46deb2d))
* **telemetry:** forward cache tokens and turns through scout and external budget paths ([9283dca](https://github.com/shettyh/pi-troop/commit/9283dca036583fe7c8d109e2373edf62f5dc041e))
* **ux:** replace stale command hints, clear scout-only widget, broaden warm follow-ups, and upgrade /troop models & tree hints ([bab72f5](https://github.com/shettyh/pi-troop/commit/bab72f540ba374b7c36b5267b8e26b09319b2559))

## [0.15.0](https://github.com/shettyh/pi-troop/compare/v0.14.0...v0.15.0) (2026-12-20)


### Features

* **ux,review,prompts:** polish interactive TUI UX and calibrate swarm routing & verification ([6ffb4ac](https://github.com/shettyh/pi-troop/commit/6ffb4ac9e99ab0c8cc077d0b1b6a051a1e0c43a3))
* **ux,review,prompts:** polish interactive TUI UX and calibrate swarm routing & verification ([5a96c13](https://github.com/shettyh/pi-troop/commit/5a96c1347d21b56e0f90f01c97c7ef32c151d447))

## [0.14.0](https://github.com/shettyh/pi-troop/compare/v0.13.0...v0.14.0) (2026-12-20)


### Features

* add hierarchical worker model tiers, deterministic difficulty routing, and /troop models overlay ([e71778b](https://github.com/shettyh/pi-troop/commit/e71778be63d293d3a8d2e2c818a95e0df188ea51))
* hierarchical easy/medium/hard worker model routing and /troop models UI ([1247c11](https://github.com/shettyh/pi-troop/commit/1247c115d1effaeeb35feff665ac2c51cb63d0d9))
* interactive below-editor swarm tree TUI and live agent stream viewer ([a25f250](https://github.com/shettyh/pi-troop/commit/a25f25097f613386de9e0c14ec0316dbccdb99ee))
* **tui:** interactive below-editor agent tree and full-pane live stream viewer ([7978e36](https://github.com/shettyh/pi-troop/commit/7978e3654c988fe2b7a722e9ef29c4303d710a39))
* **ux:** prune command surface to 3 commands, enable autonomous permissions, and smooth live steering ([6a7d2f8](https://github.com/shettyh/pi-troop/commit/6a7d2f8630da78107c7474dd55cc0f3d29b96ee1))


### Bug Fixes

* address PR 2 verifier findings (mouse y offsets, demoted verify commands, spawned attempt routing, fallback cancel) ([b826b06](https://github.com/shettyh/pi-troop/commit/b826b06c2be7e39ae28ee79eaf597bfe007c1638))
* **tui:** resolve mouse click double-fire, focus restore, overlay close, steer dedup, and retry telemetry ([cad7f65](https://github.com/shettyh/pi-troop/commit/cad7f6567e4a08a3a70c3d57ce6a46699f02c836))

## [0.13.0](https://github.com/shettyh/pi-troop/compare/v0.12.1...v0.13.0) (2026-12-13)


### ⚠ BREAKING CHANGES

* simplify user config to global models-only

### Features

* simplify user config to global models-only ([39b3999](https://github.com/shettyh/pi-troop/commit/39b39991baa4cfed75c3f1b14e08d36cd03168b6))

## [0.12.1](https://github.com/shettyh/pi-troop/compare/v0.12.0...v0.12.1) (2026-12-13)


### Bug Fixes

* harden dirty-tree landing, scout-eval validation, and CLI/RFC cleanup ([33a34d4](https://github.com/shettyh/pi-troop/commit/33a34d4781781cf69601a148b224c5a821ca167d))
* recover legacy run statuses, fix ceiling/readEvents edge cases, restore coverage ([f32fa09](https://github.com/shettyh/pi-troop/commit/f32fa09c5281ee122e8d715a4a2f1673e4eafa06))

## [0.12.0](https://github.com/shettyh/pi-troop/compare/v0.11.0...v0.12.0) (2026-12-13)


### Features

* **bench,docs:** implement RFC-0004 Phase 4 benchmarks, live evals, and documentation ([8363830](https://github.com/shettyh/pi-troop/commit/83638300aced35452f36429a2059779d6315e1b9))
* **bench:** add live eval harness (scout-eval, A/B compare, MAST attribution, expanded scenarios) ([228b372](https://github.com/shettyh/pi-troop/commit/228b372a7d0056ad37c28b3c96aea8fd9c5a6c07))
* **bench:** live eval harness (scout-eval, A/B compare, MAST attribution, expanded scenarios) ([9e35a8a](https://github.com/shettyh/pi-troop/commit/9e35a8a378dd16136cc512fe37c3f213d48b4ca9))
* **engine:** implement RFC-0004 Phase 1 main-window orchestrator engine & store foundation ([05f0034](https://github.com/shettyh/pi-troop/commit/05f00348017013c7fb08125a40c3bf1a62c3735e))
* **extension:** implement RFC-0004 Phase 2 & 3 main-window 5-tool orchestrator and surface cleanup ([0ab19d9](https://github.com/shettyh/pi-troop/commit/0ab19d9814ef2c2edb042bcea8619a8842604675))
* RFC-0004 main-window orchestrator, 5-tool surface & unlimited spawns ([3ef862e](https://github.com/shettyh/pi-troop/commit/3ef862e682e2785eb6ac67227832cecc3fad6f07))


### Bug Fixes

* **engine:** harden autonomous guardrails, DAG mutation atomicity, final-verify races, and wave quiescence ([1bf9838](https://github.com/shettyh/pi-troop/commit/1bf98385ba8249d18ea71ecd6a61a695c8bd123d))
* **extension:** enforce autonomous resume guardrails, fix turn-origin/scout/wait races, and clean stale hints ([7b45a35](https://github.com/shettyh/pi-troop/commit/7b45a3516bcf86772cb36f7f0d182cf4cc9f3b19))

## [0.11.0](https://github.com/shettyh/pi-troop/compare/v0.10.0...v0.11.0) (2026-12-13)


### Features

* add adaptive adversarial review gate and specialized review lenses ([a8984c0](https://github.com/shettyh/pi-troop/commit/a8984c0b98977dbd48e8337f11ba6244fb37064e))
* **extension-ux:** add chat-to-scout handoff, single-agent fast-path, slug lookup, and docs ([f432bdb](https://github.com/shettyh/pi-troop/commit/f432bdb4747a129f4f1cf580f11d9ea7573110f0))
* **foundation:** add adaptive verifier policy, complexity routing, task metadata, and task lookup ([91a8c1d](https://github.com/shettyh/pi-troop/commit/91a8c1d182d8250f2c0d6ca26ab82b9396918e45))
* **repo-memory:** add bounded cross-run repository memory module ([4119826](https://github.com/shettyh/pi-troop/commit/4119826afefffafb224f3c950af0793e506f43a7))
* short semantic slugs, adaptive & holistic adversarial review, smart routing, and repo memory ([b631e1e](https://github.com/shettyh/pi-troop/commit/b631e1e17da755c95fd5ea5c1b6753f6dfd4fe04))
* wire adaptive review, final review, complexity tiering, session context, and repo memory into prompts & engine ([10fa1d4](https://github.com/shettyh/pi-troop/commit/10fa1d40311c32d133e48f95cbc9d351d9e23266))


### Bug Fixes

* **engine-sec:** harden config overrides, final review routing, review policy, and repo memory ([1508b33](https://github.com/shettyh/pi-troop/commit/1508b33ef4167a8b8b8e0b1d6e7807ff99f440e9))
* **ux-sec:** harden single-agent handoff, headless cleanup, shutdown lifecycle, session context, profile summaries, and docs ([dcedf29](https://github.com/shettyh/pi-troop/commit/dcedf2997ba5489b9f2f5ab9eabf56355981367d))

## [0.10.0](https://github.com/shettyh/pi-troop/compare/v0.9.0...v0.10.0) (2026-12-13)


### Features

* **engine:** tracked-only clean checks, stacked follow-up waves, warm scout context, slim default protectedPaths ([eb9fb19](https://github.com/shettyh/pi-troop/commit/eb9fb19640ae32b8a8f3764c66f3905e5fcb7e95))
* **extension:** add Troop-locked orchestrator mode and warm follow-up stacking ([2abcb61](https://github.com/shettyh/pi-troop/commit/2abcb61349dc5b186e5b1051518c5535504a4445))
* Troop-locked orchestrator session, tracked-only landing, stacked follow-ups, and slimmed protected defaults ([4572bd6](https://github.com/shettyh/pi-troop/commit/4572bd6008f26157981e9183d86884613c305ce2))


### Bug Fixes

* **extension:** address review P1/P2 findings for lock lifecycle and undone/unapplied parity ([71d973b](https://github.com/shettyh/pi-troop/commit/71d973b726e71b7d801cf0590912e15241f1c230))

## [0.9.0](https://github.com/shettyh/pi-troop/compare/v0.8.0...v0.9.0) (2026-12-12)


### Features

* implement RFC-0003 Phase B bounded engine autonomy and guardrails ([32e7979](https://github.com/shettyh/pi-troop/commit/32e7979a6a3e23c27bc71a2dcc0ee9abe0ec9b20))
* RFC-0003 Phase B bounded autonomy, Option A CLI/config cleanup, and pi-tui widget delegation ([5356d0f](https://github.com/shettyh/pi-troop/commit/5356d0f49c9cad409e8929e52a9d1da4e36af45b))
* RFC-0003 Phase B Option A CLI/config cleanup, profiles, and readable contract review ([5901dae](https://github.com/shettyh/pi-troop/commit/5901daeea2e833811e602a5ff551011873599a3f))


### Bug Fixes

* address adversarial review findings (P0 amend gate, pause/auto-heal race, global scope guard, integrity_error resume) ([4794326](https://github.com/shettyh/pi-troop/commit/479432644010116d529f96bdce787e47345af634))
* **extension:** remove stale deleted-command hints and add amend_contract/diagnose to troop_control ([4e597dd](https://github.com/shettyh/pi-troop/commit/4e597dd6358bf6d8dbab449fc9af9c0412d3670f))
* **extension:** suppress spurious pending-proposal alerts during auto_admit deferrals ([536f7f5](https://github.com/shettyh/pi-troop/commit/536f7f5668f2fc4552914f4a63fc32aa5a8ef6a7))

## [0.8.0](https://github.com/shettyh/pi-troop/compare/v0.7.0...v0.8.0) (2026-12-12)


### Features

* **extension:** redesign below-editor troop widget with active agent tree and warm post-completion bar ([640e3d9](https://github.com/shettyh/pi-troop/commit/640e3d9404041cd8c6ad5ed519674e1156bb64e9))
* **extension:** redesign below-editor troop widget with active agent tree and warm post-completion bar ([ef77fcb](https://github.com/shettyh/pi-troop/commit/ef77fcba1c37326acde7a58001d0d87111d0c1d9))


### Bug Fixes

* **extension:** address adversarial review and live Pi TUI widget findings ([b3502a7](https://github.com/shettyh/pi-troop/commit/b3502a7429a859bfc1724495470a31b344509e1f))

## [0.7.0](https://github.com/shettyh/pi-troop/compare/v0.6.0...v0.7.0) (2026-12-12)


### Features

* **engine:** smart auto-apply, safe undo, reliable steering, and completion summary ([d4dbe2d](https://github.com/shettyh/pi-troop/commit/d4dbe2db6f3164117511f092f9b5e56400eb6d55))
* **extension:** add live Pi orchestrator UX, scrollback milestones, and controller-level auto-apply ([390c2b5](https://github.com/shettyh/pi-troop/commit/390c2b56d2c769c11bdf499ed198a10624787f7d))
* Pi-native always-alive orchestrator, durable scrollback comms, smart auto-apply & safe undo ([9f38adb](https://github.com/shettyh/pi-troop/commit/9f38adbfda9d6dc9b4e589d07d5a3dcd6883ea94))


### Bug Fixes

* **engine:** guard concurrent delegation steerTask race and detached-HEAD undo on named branch ([dfb4f90](https://github.com/shettyh/pi-troop/commit/dfb4f90f3aa8730b13667f54f3afa9490c79b5ad))
* **extension:** address reviewer P0/P1/P2 findings for live orchestrator UX ([f356794](https://github.com/shettyh/pi-troop/commit/f356794dcf655c12df73684e78b5430863e5d7ac))

## [0.6.0](https://github.com/shettyh/pi-troop/compare/v0.5.2...v0.6.0) (2026-12-12)


### Features

* default tool budgets, maxTotalSpawns, and subagentTimeoutMs to unlimited with unified clearable cap overrides ([a0e4bac](https://github.com/shettyh/pi-troop/commit/a0e4bacbfb07a1b53405b4762bca26d046873cb1))
* make maxTotalSpawns unlimited by default and unify clearable cap overrides ([9780eaa](https://github.com/shettyh/pi-troop/commit/9780eaa939719c298eb1c6f296adf0c58def7458))
* make scoutToolBudget and verifierToolBudget configurable with unlimited default ([991a2e0](https://github.com/shettyh/pi-troop/commit/991a2e06ac0d4dfb66110dad16acc00424882261))
* make subagent timeout unlimited by default and configurable via subagentTimeoutMs ([9ce1073](https://github.com/shettyh/pi-troop/commit/9ce1073958df12ca03d9748874a921019265b445))

## [0.5.2](https://github.com/shettyh/pi-troop/compare/v0.5.1...v0.5.2) (2026-12-12)


### Bug Fixes

* resolve polyglot dependency-isolation traps and upgrade live observability UX ([fccee11](https://github.com/shettyh/pi-troop/commit/fccee119f33d2f713504bcf629485d4f2167e17d))
* resolve polyglot dependency-isolation traps and upgrade live observability UX ([f9ee230](https://github.com/shettyh/pi-troop/commit/f9ee230535e023ff5085f87671227f98cbb752cb))

## [0.5.1](https://github.com/shettyh/pi-troop/compare/v0.5.0...v0.5.1) (2026-12-12)


### Bug Fixes

* resolve adversarial review regressions and pre-existing edge-case bugs ([b1fbbbe](https://github.com/shettyh/pi-troop/commit/b1fbbbeb5abd0cd0269389e177e95988397fee85))

## [0.5.0](https://github.com/shettyh/pi-troop/compare/v0.4.0...v0.5.0) (2026-12-12)


### Features

* improve contract review UX, add /troop review & approve, and skip unignored scout cache paths ([4f3f09e](https://github.com/shettyh/pi-troop/commit/4f3f09eaeaf534bed388a3d159e660966bfbbb58))

## [0.4.0](https://github.com/shettyh/pi-troop/compare/v0.3.0...v0.4.0) (2026-12-11)


### Features

* add one-command /troop "&lt;goal&gt;" default with auto-apply and streamline docs ([97b778c](https://github.com/shettyh/pi-troop/commit/97b778cb04cd9a7c2238cb2fdb1cdf37bc6f6de2))

## [0.3.0](https://github.com/shettyh/pi-troop/compare/v0.2.0...v0.3.0) (2026-12-11)


### Features

* **bench:** add Phase 2 dogfood scenarios for proposals, amendments, and rpc_detached ([1f03e4d](https://github.com/shettyh/pi-troop/commit/1f03e4d41c4dece029bb1ce05c88166e78a7ffc2))
* **config:** add /troop configure, persistent global/project config, and per-run role model flags ([f66c4d8](https://github.com/shettyh/pi-troop/commit/f66c4d84837018077cd3c2e521f69920239a0fc2))


### Bug Fixes

* **ci:** eliminate stall watchdog timer races in macOS CI tests ([28df58c](https://github.com/shettyh/pi-troop/commit/28df58c54ebdb25aff9a15c372ddb14fe7782fd3))
* **rpc:** fix process-terminal grace race and stale asyncSnapshot status precedence ([826cc8f](https://github.com/shettyh/pi-troop/commit/826cc8fb6c2ddd7211f26d2e4a99b49748afaa7f))
* **rpc:** poll reattached detached workers and retry session_start RPC reconciliation ([d1daa6f](https://github.com/shettyh/pi-troop/commit/d1daa6fb034d682ad5ff2505416ebde5f4b844cc))

## [0.2.0](https://github.com/shettyh/pi-troop/compare/v0.1.0...v0.2.0) (2026-12-11)


### Features

* **phase2:** amendment scout prompts, unified diff util, and proposal prompt wiring ([374f0da](https://github.com/shettyh/pi-troop/commit/374f0daebaca4d571770d829f3e9c6a9de7ddca2))
* **phase2:** CLI parsers and formatters for proposals, amend, and steer ([be4d134](https://github.com/shettyh/pi-troop/commit/be4d1341071d7673ae48061cbab31a908a1fa443))
* **phase2:** controller proposals, contract amendments, and rpc_detached lifecycle ([382e62a](https://github.com/shettyh/pi-troop/commit/382e62af9d24d989a0c4d89183a592b2bf9b3952))
* **phase2:** foundation types, config, DAG holds, and proposal store ([86641b7](https://github.com/shettyh/pi-troop/commit/86641b75113efc6f20e4ab6a62a91eb63cf01fb6))
* **phase2:** Pi extension commands for proposals, amend, steer, and docs ([995a134](https://github.com/shettyh/pi-troop/commit/995a1346ddff4b934f8d2c29a50e7bdf5066cc2b))
* **phase2:** pi-subagents rpc_detached worker runner ([0c3b17b](https://github.com/shettyh/pi-troop/commit/0c3b17b8165ad152d9ad0ab0f9c471337e3aef30))
* **phase2:** UDS IPC bridge and troop_propose_task worker tool ([dc5e39e](https://github.com/shettyh/pi-troop/commit/dc5e39e9d9cfae3cf718d9dab29088de0266c2e8))


### Bug Fixes

* **phase2:** address Stage 4 verification findings on reload adoption, pause, steer, and lifecycle ([401e852](https://github.com/shettyh/pi-troop/commit/401e8524e1e0901fa837081572f76073ff5881ec))

## [0.1.0](https://github.com/shettyh/pi-troop/compare/v0.0.1...v0.1.0) (2026-12-11)


### Features

* **bench:** add synthetic dogfood benchmark harness, scenarios, tests, and docs ([12e50be](https://github.com/shettyh/pi-troop/commit/12e50be7b773390d453f911996e3d881d6ff7a14))
* implement pi-hive Phase 1 MVP ([a9b2aa6](https://github.com/shettyh/pi-troop/commit/a9b2aa65a224287598c19e9a2b4f7804eabbf0bc))


### Bug Fixes

* persist retry/escalation state, enforce stall watchdog, add CI typecheck ([c26e806](https://github.com/shettyh/pi-troop/commit/c26e8069b3493042f63b1cacc00b9a177e2ea538))
* **worktree:** pass fallback git identity to squash merge and avoid misclassifying fatal merge errors ([3cffa3c](https://github.com/shettyh/pi-troop/commit/3cffa3cddd17400ae82b17c1a4c2bf3a6be38fdd))
