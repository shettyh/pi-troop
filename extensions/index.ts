import { execFileSync } from "node:child_process";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
  TROOP_SUBCOMMAND_SPECS,
  formatHelpText,
  formatPauseReasonMessage,
  formatStatusReport,
  parseTroopCommand,
  type TroopStatusSnapshotLike,
} from "../src/cli-format.ts";
import {
  DEFAULT_RUN_CONFIG,
  resolvePreferredWorkerExecutionMode,
} from "../src/config.ts";
import {
  TroopController,
  type CreateFromPlanInput,
  type TroopControllerOptions,
} from "../src/controller.ts";
import type {
  ConsultAdvisorInput,
  ConsultAdvisorResult,
} from "../src/controller/controller.ts";
import { TroopLifecycleCoordinator } from "../src/extension/completion.ts";
import { handleConfigureCommand } from "../src/extension/configure-ui.ts";
import { registerTroopOrchestratorHooksAndTools } from "../src/extension/orchestrator-tools.ts";
import { mergeBudgetState } from "../src/extension/scout-tool.ts";
import {
  registerTroopScrollbackRenderers,
  TROOP_WAKEUP_MESSAGE_TYPE,
} from "../src/extension/scrollback.ts";
import {
  formatError,
  type PiTroopExtensionDeps,
  type TroopControllerLike,
} from "../src/extension/types.ts";
import { TroopTreeController } from "../src/extension/tree-controller.ts";
import { buildCleanGitEnv } from "../src/io.ts";
import {
  FleetRunsPublisher,
  PiSubagentsAdapter,
  SUBAGENT_RPC_READY_EVENT,
  registerTroopRuntimeRoles,
  resolveFleetSessionId,
  type RuntimeRolesRegistrationResult,
} from "../src/runner/pi-subagents.ts";
import { listRuns } from "../src/store.ts";
import type {
  BudgetState,
  ModelThinkingSpec,
  RunConfig,
  RunnerAdapter,
} from "../src/types.ts";

export type { PiTroopExtensionDeps, TroopControllerLike };

const WIDGET_KEY = "pi-troop";
const DEFAULT_SESSION_START_RETRY_DELAYS_MS: readonly number[] = [250, 1000];

function isTransientSessionStartRpcError(err: unknown): boolean {
  if (err && typeof err === "object") {
    const code = (err as { code?: unknown }).code;
    if (
      code === "no_active_session" ||
      code === "rpc_unavailable" ||
      code === "not_ready"
    ) {
      return true;
    }
  }
  const msg = formatError(err).toLowerCase();
  return (
    msg.includes("no active extension context for subagent rpc") ||
    msg.includes("no_active_session") ||
    msg.includes("subagent rpc") ||
    (msg.includes("pi-subagents") && msg.includes("not ready"))
  );
}

function defaultResolveRepoRoot(cwd: string): string | null {
  try {
    const out = execFileSync("git", ["rev-parse", "--show-toplevel"], {
      cwd,
      env: buildCleanGitEnv(),
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
    return out || null;
  } catch {
    return null;
  }
}

function createDefaultDeps(): PiTroopExtensionDeps {
  return {
    resolveRepoRoot: defaultResolveRepoRoot,
    registerRoles: (pi) => registerTroopRuntimeRoles(pi),
    createFleetPublisher: (sessionId) => new FleetRunsPublisher(sessionId),
    createRunner: (pi, opts) => new PiSubagentsAdapter(pi, opts),
    createFromPlan: async (plan, opts) => {
      const ctrl = await TroopController.createFromPlan(plan, opts);
      return ctrl as unknown as TroopControllerLike;
    },
    openActive: async (opts) => {
      const ctrl = await TroopController.openActive(opts);
      return (ctrl as unknown as TroopControllerLike | null) ?? null;
    },
    openLatestRun: async (opts) => {
      const runs = listRuns(opts.repoRoot);
      if (runs.length === 0) return null;
      const ctrl = await TroopController.openRun(runs[0].id, opts);
      return ctrl as unknown as TroopControllerLike;
    },
  };
}

/**
 * Auto-selects the worker execution mode from runner capability:
 * `rpc_detached` when pi-subagents advertises `suppressNotify`, otherwise the
 * controller default (`delegation`).
 */
function withAutoWorkerExecutionMode(
  config: Partial<RunConfig>,
  runner: RunnerAdapter,
): Partial<RunConfig> {
  if (config.workerExecutionMode !== undefined) return config;
  const caps = runner as RunnerAdapter & {
    supportsRpcSuppressNotify?: () => boolean;
  };
  let supportsSuppressNotify = false;
  try {
    supportsSuppressNotify = caps.supportsRpcSuppressNotify?.() === true;
  } catch {
    supportsSuppressNotify = false;
  }
  const mode = resolvePreferredWorkerExecutionMode({ supportsSuppressNotify });
  return mode === "rpc_detached"
    ? { ...config, workerExecutionMode: mode }
    : config;
}

function resolveSessionModelSpec(
  pi: ExtensionAPI,
  ctx: ExtensionContext | null | undefined,
): ModelThinkingSpec | undefined {
  if (!ctx) return undefined;
  let model: string | undefined;
  try {
    const rec = (
      ctx as unknown as {
        model?: { provider?: unknown; id?: unknown } | string;
      }
    ).model;
    if (typeof rec === "string" && rec.trim().length > 0) {
      model = rec.trim();
    } else if (rec && typeof rec === "object") {
      const id = typeof rec.id === "string" ? rec.id.trim() : "";
      const provider =
        typeof rec.provider === "string" ? rec.provider.trim() : "";
      if (id) {
        model = provider ? `${provider}/${id}` : id;
      }
    }
  } catch {
    // Ignore unavailable session model metadata.
  }
  if (!model) return undefined;

  let thinking: string | undefined;
  try {
    const rawThinking =
      (
        pi as unknown as { getThinkingLevel?: () => unknown }
      ).getThinkingLevel?.() ??
      (ctx as unknown as { thinkingLevel?: unknown }).thinkingLevel;
    if (typeof rawThinking === "string" && rawThinking.trim().length > 0) {
      thinking = rawThinking.trim().toLowerCase();
    }
  } catch {
    // Ignore unavailable thinking level metadata.
  }

  return {
    model,
    ...(thinking !== undefined ? { thinking } : {}),
  };
}

function buildGoalShortcutPrompt(goal: string): string {
  return [
    `Use pi-troop to handle the following goal: ${goal}`,
    "",
    "- Fast path: if this is a small, single-task, or strictly sequential change (<= 3 files), edit directly with normal Pi tools without spawning scouts or worktrees.",
    "- Swarm path: use `troop_scout` as needed for parallel read-only codebase research (and optionally `troop_advise` for pre-dispatch contract/DAG critique if an advisor model is configured), then design frozen contracts and a disjoint-ownership parallel task DAG.",
    "- Plan approval: dispatch directly via `troop_dispatch` for clear, well-scoped goals; pause to present a brief plan in chat and wait for confirmation ONLY if the goal is large/multi-phase, high-risk, or architecturally ambiguous (unless the user asked to proceed directly).",
  ].join("\n");
}

function buildActiveWaveSteerPrompt(
  goal: string,
  snapshot: TroopStatusSnapshotLike,
): string {
  const statusLabel =
    snapshot.run.status === "paused" && snapshot.run.pauseReason
      ? `paused (${snapshot.run.pauseReason})`
      : snapshot.run.status;
  return [
    `Update or steer the active pi-troop wave (${snapshot.run.id}, status: ${statusLabel}, goal: "${snapshot.run.goal}") with this new request:`,
    "",
    goal,
    "",
    "Apply this directly to the active wave using `troop_update` (add/update/steer/retry/skip tasks or amend contracts) or `troop_control` rather than calling `troop_dispatch`.",
  ].join("\n");
}

function inferTurnOriginFromSessionBranch(
  ctx: ExtensionContext,
): "user" | "autonomous" | undefined {
  try {
    const branch = (
      ctx.sessionManager as unknown as {
        getBranch?: () => ReadonlyArray<{
          type?: string;
          customType?: string;
          message?: { role?: string };
        }>;
      }
    )?.getBranch?.();
    if (!Array.isArray(branch)) return undefined;
    for (let i = branch.length - 1; i >= 0; i--) {
      const entry = branch[i];
      if (!entry) continue;
      if (
        entry.type === "custom_message" &&
        entry.customType === TROOP_WAKEUP_MESSAGE_TYPE
      ) {
        return "autonomous";
      }
      if (entry.type === "message" && entry.message?.role === "user") {
        return "user";
      }
    }
  } catch {
    // Ignore sessionManager inspection errors in lightweight test mocks.
  }
  return undefined;
}

export function createPiTroopExtension(
  overrides?: Partial<PiTroopExtensionDeps>,
): (pi: ExtensionAPI) => void {
  const hasExplicitFleetPublisher = Boolean(overrides?.createFleetPublisher);
  const deps: PiTroopExtensionDeps = {
    ...createDefaultDeps(),
    ...overrides,
  };

  return function piTroop(pi: ExtensionAPI): void {
    // Detached pi-subagents children load ambient package extensions; exit immediately.
    if (process.env.PI_SUBAGENT_CHILD === "1") {
      return;
    }

    registerTroopScrollbackRenderers(pi);

    let rolesReg: RuntimeRolesRegistrationResult | null = null;
    let fleetPublisher: FleetRunsPublisher | null = null;
    let runner: (RunnerAdapter & { dispose?: () => void }) | null = null;
    let controller: TroopControllerLike | null = null;
    let activeCtx: ExtensionContext | null = null;
    let unsubscribeRpcReady: (() => void) | null = null;
    let sessionGeneration = 0;
    let pendingStartupReconcile: {
      ctx: ExtensionContext;
      repoRoot: string;
      attempt: number;
      timer: ReturnType<typeof setTimeout> | null;
      inFlight: boolean;
      sessionGen: number;
    } | null = null;
    const runAutoApplyOverrides = new Map<string, boolean>();
    let preDispatchScoutBudget: BudgetState | null = null;
    let activeTurnOrigin: "user" | "autonomous" | undefined;

    function getRunIdSafe(
      ctrl: TroopControllerLike | null,
    ): string | undefined {
      if (!ctrl) return undefined;
      try {
        return ctrl.getSnapshot().run.id;
      } catch {
        return undefined;
      }
    }

    function cleanupRunMetadata(runId: string | undefined): void {
      if (!runId) return;
      runAutoApplyOverrides.delete(runId);
    }

    function clearControllerRef(
      ctx: ExtensionContext,
      opts?: { alreadyShutDown?: boolean; runId?: string },
    ): void {
      const prev = controller;
      const prevRunId = getRunIdSafe(prev);
      cleanupRunMetadata(prevRunId);
      cleanupRunMetadata(opts?.runId);
      controller = null;
      if (prev && !opts?.alreadyShutDown) {
        try {
          void Promise.resolve(prev.shutdown?.()).catch(() => {});
        } catch {
          // Best-effort shutdown when called synchronously.
        }
      }
      lifecycle.clearWarmState();
      treeController.clearAll(ctx);
    }

    async function shutdownAndClearController(
      ctx: ExtensionContext,
      ctrl: TroopControllerLike,
    ): Promise<void> {
      const runId = getRunIdSafe(ctrl);
      try {
        await ctrl.shutdown?.();
      } catch {
        // Best-effort shutdown to release SQLite FD & runner listener.
      }
      const prev = controller;
      if (prev && prev !== ctrl) {
        try {
          await prev.shutdown?.();
        } catch {
          // Best-effort shutdown of previous controller reference.
        }
      }
      clearControllerRef(ctx, { alreadyShutDown: true, runId });
    }

    const treeController = new TroopTreeController({
      widgetKey: WIDGET_KEY,
      getSnapshot: () => {
        try {
          return controller?.getSnapshot() ?? lifecycle.getWarmSnapshot();
        } catch {
          return lifecycle.getWarmSnapshot();
        }
      },
      getTaskInspection: (taskId) => {
        if (!controller || typeof controller.inspectTask !== "function") {
          return null;
        }
        try {
          return controller.inspectTask(taskId);
        } catch {
          return null;
        }
      },
      onSteerWorker: async (taskId, message) => {
        if (!controller) {
          return { ok: false, detail: "No active wave" };
        }
        try {
          if (typeof controller.steerTask === "function") {
            const res = await controller.steerTask(taskId, message);
            refreshWidget(activeCtx, controller.getSnapshot());
            return { ok: true, detail: res.mode };
          }
          if (typeof controller.mutateDag === "function") {
            const res = await controller.mutateDag({
              steerTasks: [{ taskId, message }],
            });
            if (!res.ok) {
              return {
                ok: false,
                detail: res.reason ?? "Steer failed",
              };
            }
            refreshWidget(activeCtx, controller.getSnapshot());
            return {
              ok: true,
              detail: res.steeredResults?.[0]?.mode ?? "steered",
            };
          }
          return { ok: false, detail: "Steering unavailable" };
        } catch (err) {
          return { ok: false, detail: formatError(err) };
        }
      },
    });

    function refreshWidget(
      ctx: ExtensionContext | null,
      snapshot: TroopStatusSnapshotLike | null,
    ): void {
      if (!ctx || !ctx.hasUI) return;
      if (!snapshot || snapshot.run.status === "aborted") {
        treeController.refresh(ctx, null, null);
        return;
      }
      const landing = lifecycle.getLandingState();
      const effectiveLanding =
        landing && landing.runId === snapshot.run.id ? landing : null;
      treeController.refresh(ctx, snapshot, effectiveLanding);
    }

    const lifecycle = new TroopLifecycleCoordinator({
      pi,
      refreshWidget,
      getAutoApplyOverride: (runId) => runAutoApplyOverrides.get(runId),
    });

    function clearPendingStartupReconcile(): void {
      if (pendingStartupReconcile?.timer) {
        clearTimeout(pendingStartupReconcile.timer);
        pendingStartupReconcile.timer = null;
      }
      pendingStartupReconcile = null;
    }

    function tryRegisterRoles(): void {
      if (rolesReg?.ok) return;
      try {
        rolesReg?.dispose();
      } catch {
        // Ignore prior failed registration cleanup.
      }
      rolesReg = deps.registerRoles(pi);
    }

    function ensureRpcReadySubscription(): void {
      if (unsubscribeRpcReady) return;
      unsubscribeRpcReady = pi.events.on(SUBAGENT_RPC_READY_EVENT, () => {
        tryRegisterRoles();
        triggerPendingStartupReconcile();
      });
    }

    // Subscribe immediately so pi-troop retries role registration if loaded before pi-subagents.
    ensureRpcReadySubscription();

    function makeControllerCallbacks(): Pick<
      TroopControllerOptions,
      "onStateChange" | "onAlert" | "onAgentTelemetry"
    > {
      return {
        onStateChange: (snapshot) => {
          lifecycle.handleStateChange(controller, snapshot, activeCtx);
        },
        onAlert: (message, level) => {
          activeCtx?.ui.notify(message, level);
        },
        onAgentTelemetry: (event) => {
          treeController.handleTelemetry(activeCtx, event);
        },
      };
    }

    function ensureSessionServices(ctx: ExtensionContext): void {
      ensureRpcReadySubscription();
      tryRegisterRoles();
      if (hasExplicitFleetPublisher && !fleetPublisher) {
        const sessionId = resolveFleetSessionId(ctx.sessionManager);
        fleetPublisher = deps.createFleetPublisher(sessionId);
      }
      if (!runner) {
        const runnerOpts = {
          isAvailable: () => Boolean(rolesReg?.ok),
          ...(fleetPublisher ? { fleetPublisher } : {}),
        };
        runner = deps.createRunner(
          pi,
          runnerOpts as Parameters<PiTroopExtensionDeps["createRunner"]>[1],
        );
      }
    }

    async function teardownSession(ctx?: ExtensionContext): Promise<void> {
      sessionGeneration++;
      clearPendingStartupReconcile();
      const uiCtx = ctx ?? activeCtx;
      if (controller) {
        try {
          await controller.shutdown();
        } catch {
          // Ignore shutdown cleanup errors.
        }
        controller = null;
      }
      if (runner) {
        try {
          runner.dispose?.();
        } catch {
          // Ignore runner dispose errors.
        }
        runner = null;
      }
      if (rolesReg) {
        try {
          rolesReg.dispose();
        } catch {
          // Ignore role dispose errors.
        }
        rolesReg = null;
      }
      if (fleetPublisher) {
        try {
          fleetPublisher.dispose();
        } catch {
          // Ignore fleet cleanup errors.
        }
        fleetPublisher = null;
      }
      treeController.dispose(uiCtx);
      runAutoApplyOverrides.clear();
      preDispatchScoutBudget = null;
      activeTurnOrigin = undefined;
      lifecycle.reset();
      activeCtx = null;
    }

    async function ensureController(
      ctx: ExtensionContext,
      opts?: { allowTerminal?: boolean; silent?: boolean },
    ): Promise<TroopControllerLike | null> {
      if (controller) {
        if (!opts?.allowTerminal) {
          const st = controller.getSnapshot().run.status;
          if (st === "completed" || st === "failed" || st === "aborted") {
            return null;
          }
        }
        return controller;
      }
      ensureSessionServices(ctx);
      const repoRoot = deps.resolveRepoRoot(ctx.cwd);
      if (!repoRoot || !runner) {
        if (!opts?.silent) {
          ctx.ui.notify(
            "No active pi-troop wave (not inside a Git repository).",
            "warning",
          );
        }
        return null;
      }
      const sessionModel = resolveSessionModelSpec(pi, ctx);
      const openOpts = {
        repoRoot,
        cwd: ctx.cwd,
        runner,
        ...(sessionModel ? { sessionModel } : {}),
        ...makeControllerCallbacks(),
      } as TroopControllerOptions;
      let opened = await deps.openActive(openOpts);
      if (!opened && opts?.allowTerminal) {
        opened = await deps.openLatestRun(openOpts);
      }
      if (!opened) {
        if (!opts?.silent) {
          ctx.ui.notify(
            opts?.allowTerminal
              ? "No pi-troop waves found in this repository. Start one with /troop <goal>."
              : "No active pi-troop wave. Start one with /troop <goal>.",
            "warning",
          );
        }
        return null;
      }
      clearPendingStartupReconcile();
      controller = opened;
      const snap = controller.getSnapshot();
      lifecycle.syncBaseline(snap);
      if (snap.run.status !== "aborted" && snap.run.status !== "failed") {
        refreshWidget(ctx, snap);
      }
      return controller;
    }

    function triggerPendingStartupReconcile(): void {
      const pending = pendingStartupReconcile;
      if (!pending || pending.inFlight) return;
      if (
        pending.sessionGen !== sessionGeneration ||
        activeCtx !== pending.ctx ||
        controller !== null
      ) {
        clearPendingStartupReconcile();
        return;
      }
      if (pending.timer) {
        clearTimeout(pending.timer);
        pending.timer = null;
      }
      pending.inFlight = true;
      void reconcileActiveRunOnStart(
        pending.ctx,
        pending.repoRoot,
        pending.attempt,
        pending.sessionGen,
      );
    }

    async function reconcileActiveRunOnStart(
      ctx: ExtensionContext,
      repoRoot: string,
      attempt: number,
      sessionGen: number,
    ): Promise<void> {
      const isStale = () =>
        sessionGen !== sessionGeneration ||
        activeCtx !== ctx ||
        controller !== null;

      if (isStale() || !runner) {
        clearPendingStartupReconcile();
        return;
      }

      if (attempt > 0) {
        tryRegisterRoles();
      }

      try {
        const sessionModel = resolveSessionModelSpec(pi, ctx);
        const opened = await deps.openActive({
          repoRoot,
          cwd: ctx.cwd,
          runner,
          ...(sessionModel ? { sessionModel } : {}),
          ...makeControllerCallbacks(),
        } as TroopControllerOptions);
        if (isStale()) {
          if (opened) {
            await opened.shutdown().catch(() => {});
          }
          clearPendingStartupReconcile();
          return;
        }
        clearPendingStartupReconcile();
        if (opened) {
          controller = opened;
          const snap = opened.getSnapshot();
          lifecycle.syncBaseline(snap);
          refreshWidget(ctx, snap);
          if (
            snap.run.status === "paused" &&
            snap.run.pauseReason === "recovered"
          ) {
            ctx.ui.notify(
              `Recovered pi-troop wave ${snap.run.id} (paused). Ask Pi to resume or run /troop stop.`,
              "info",
            );
          } else if (
            snap.run.status === "paused" &&
            (snap.run.pauseReason === "proposal_review" ||
              snap.run.pauseReason === "contract_amendment" ||
              snap.run.pauseReason === "setup_required")
          ) {
            ctx.ui.notify(
              formatPauseReasonMessage(snap.run.pauseReason, snap),
              "warning",
            );
          }
        }
      } catch (err) {
        if (isStale()) {
          clearPendingStartupReconcile();
          return;
        }
        const retryDelays =
          deps.sessionStartRetryDelaysMs ??
          DEFAULT_SESSION_START_RETRY_DELAYS_MS;
        if (
          isTransientSessionStartRpcError(err) &&
          attempt < retryDelays.length
        ) {
          const delayMs = retryDelays[attempt]!;
          const nextAttempt = attempt + 1;
          clearPendingStartupReconcile();
          const timer = setTimeout(() => {
            triggerPendingStartupReconcile();
          }, delayMs);
          timer.unref?.();
          pendingStartupReconcile = {
            ctx,
            repoRoot,
            attempt: nextAttempt,
            timer,
            inFlight: false,
            sessionGen,
          };
          return;
        }
        clearPendingStartupReconcile();
        ctx.ui.notify(
          `pi-troop failed to reconcile active wave: ${formatError(err)}`,
          "error",
        );
      }
    }

    async function dispatchFromPlan(
      ctx: ExtensionContext,
      plan: CreateFromPlanInput,
      opts: {
        config: Partial<RunConfig>;
        baseRef?: string;
        autoApplyOverride?: boolean;
        wait?: boolean;
      },
    ): Promise<TroopControllerLike> {
      activeCtx = ctx;
      ensureSessionServices(ctx);
      const repoRoot = deps.resolveRepoRoot(ctx.cwd);
      if (!repoRoot) {
        throw new Error(
          "pi-troop requires a Git repository (could not resolve repo root from cwd).",
        );
      }
      if (!rolesReg?.ok || !runner) {
        throw new Error(
          rolesReg?.error?.message ??
            "pi-subagents runtime roles unavailable",
        );
      }

      if (controller) {
        const prevSnap = controller.getSnapshot();
        const prevStatus = prevSnap.run.status;
        if (
          prevStatus !== "completed" &&
          prevStatus !== "failed" &&
          prevStatus !== "aborted"
        ) {
          throw new Error(
            `Active pi-troop wave "${prevSnap.run.id}" (${prevStatus}) already exists in this repository. Use troop_update to evolve it or /troop stop first.`,
          );
        }
        await shutdownAndClearController(ctx, controller);
      } else if (lifecycle.getWarmSnapshot() || lifecycle.getLandingState()) {
        lifecycle.clearWarmState();
        refreshWidget(ctx, null);
      }

      const initialBudget = preDispatchScoutBudget
        ? { ...preDispatchScoutBudget }
        : undefined;
      preDispatchScoutBudget = null;

      let startedCtrl: TroopControllerLike;
      try {
        const sessionModel = resolveSessionModelSpec(pi, ctx);
        startedCtrl = await deps.createFromPlan(plan, {
          repoRoot,
          cwd: ctx.cwd,
          runner,
          config: withAutoWorkerExecutionMode(opts.config, runner),
          ...(opts.baseRef ? { baseRef: opts.baseRef } : {}),
          ...(initialBudget ? { initialBudget } : {}),
          ...(sessionModel ? { sessionModel } : {}),
          ...makeControllerCallbacks(),
        } as Parameters<PiTroopExtensionDeps["createFromPlan"]>[1]);
      } catch (err) {
        if (initialBudget) {
          preDispatchScoutBudget = mergeBudgetState(
            preDispatchScoutBudget,
            initialBudget,
          );
        }
        throw err;
      }

      clearPendingStartupReconcile();
      controller = startedCtrl;
      const startedSnap = startedCtrl.getSnapshot();
      treeController.beginNewRun();
      lifecycle.beginNewRun(startedSnap.run.id);
      runAutoApplyOverrides.set(
        startedSnap.run.id,
        opts.autoApplyOverride ??
          opts.config.autoApply ??
          DEFAULT_RUN_CONFIG.autoApply,
      );
      lifecycle.notifyPlanStarted(startedSnap);
      refreshWidget(ctx, startedSnap);
      if (
        opts.wait === false &&
        (startedSnap.run.status === "paused" ||
          startedSnap.run.status === "completed" ||
          startedSnap.run.status === "failed")
      ) {
        lifecycle.handleStateChange(startedCtrl, startedSnap, ctx);
      }
      return startedCtrl;
    }

    async function executeStop(
      ctx: ExtensionContext,
      ctrl: TroopControllerLike,
    ): Promise<void> {
      const snap = ctrl.getSnapshot();
      const isTerminal =
        snap.run.status === "completed" ||
        snap.run.status === "failed" ||
        snap.run.status === "aborted";
      if (!isTerminal) {
        await ctrl.abort();
      }
      try {
        await ctrl.clean({ deleteBranches: true });
      } catch {
        // Best-effort worktree & branch cleanup on stop.
      }
      await shutdownAndClearController(ctx, ctrl);
      ctx.ui.notify(
        `Stopped pi-troop wave ${snap.run.id} and cleaned up temporary worktrees.`,
        "warning",
      );
    }

    registerTroopOrchestratorHooksAndTools(pi, {
      resolveRepoRoot: (cwd) => deps.resolveRepoRoot(cwd),
      getUserConfigOpts: () => deps.userConfigOpts,
      ensureRunner: (ctx) => {
        activeCtx = ctx;
        ensureSessionServices(ctx);
        if (!rolesReg?.ok || !runner) {
          return {
            runner: null,
            rolesError:
              rolesReg?.error?.message ??
              "pi-subagents runtime roles unavailable",
          };
        }
        return { runner };
      },
      getActiveOrWarmSnapshot: () => {
        if (controller) {
          return controller.getSnapshot();
        }
        return lifecycle.getWarmSnapshot();
      },
      getLandingState: () => lifecycle.getLandingState(),
      recordLandingState: (state) => lifecycle.setLandingState(state),
      getController: (ctx, opts) => {
        activeCtx = ctx;
        return ensureController(ctx, { ...opts, silent: true });
      },
      dispatchFromPlan,
      getPreDispatchScoutCostUsd: () =>
        preDispatchScoutBudget?.estimatedCostUsd ?? 0,
      recordScoutUsage: (delta) => {
        // Pre-dispatch scout usage is accumulated and seeded into the next createFromPlan call.
        // Mid-wave scout usage is metered directly into the active controller.
        const activeSnap = controller?.getSnapshot();
        const hasActiveWave =
          activeSnap &&
          activeSnap.run.status !== "completed" &&
          activeSnap.run.status !== "failed" &&
          activeSnap.run.status !== "aborted";
        if (hasActiveWave && controller) {
          void Promise.resolve(
            controller.recordExternalBudget?.("troop-scout", delta),
          ).catch(() => {});
        } else {
          preDispatchScoutBudget = mergeBudgetState(
            preDispatchScoutBudget,
            delta,
          );
        }
      },
      onScoutTelemetry: (ctx, event) => {
        treeController.handleTelemetry(ctx, event);
      },
      consultAdvisor: async (
        ctx,
        input: ConsultAdvisorInput,
      ): Promise<ConsultAdvisorResult | null> => {
        activeCtx = ctx;
        const ctrl = await ensureController(ctx, {
          allowTerminal: false,
          silent: true,
        });
        const advisorCtrl = ctrl as
          | (TroopControllerLike & {
              consultAdvisor?: (
                req: ConsultAdvisorInput,
              ) => Promise<ConsultAdvisorResult>;
              setSessionModel?: (spec: ModelThinkingSpec | undefined) => void;
            })
          | null;
        if (!advisorCtrl || typeof advisorCtrl.consultAdvisor !== "function") {
          return null;
        }
        advisorCtrl.setSessionModel?.(resolveSessionModelSpec(pi, ctx));
        return advisorCtrl.consultAdvisor(input);
      },
      recordAdvisorUsage: (delta) => {
        const activeSnap = controller?.getSnapshot();
        const hasActiveWave =
          activeSnap &&
          activeSnap.run.status !== "completed" &&
          activeSnap.run.status !== "failed" &&
          activeSnap.run.status !== "aborted";
        if (hasActiveWave && controller) {
          void Promise.resolve(
            controller.recordExternalBudget?.("troop-advisor", delta),
          ).catch(() => {});
        } else {
          preDispatchScoutBudget = mergeBudgetState(
            preDispatchScoutBudget,
            delta,
          );
        }
      },
      onAdvisorTelemetry: (ctx, event) => {
        treeController.handleTelemetry(ctx, event);
      },
      onAdvisorEvent: (_ctx, event) => {
        lifecycle.emitAdvisorMilestone(event);
      },
      suppressWakeupForRunId: (runId) =>
        lifecycle.suppressWakeupForRunId(runId),
      handleTerminal: (ctrl, snapshot, ctx, opts) =>
        lifecycle.handleTerminal(ctrl, snapshot, ctx, opts),
      clearHandledPauseKey: () => lifecycle.clearHandledPauseKey(),
      emitPlanUpdatedMilestone: (runId, title, detail, counts) =>
        lifecycle.emitPlanUpdatedMilestone(runId, title, detail, counts),
      recordTurnOrigin: (messageType) => {
        if (messageType === "user") {
          activeTurnOrigin = "user";
        } else if (messageType === "custom") {
          activeTurnOrigin = "autonomous";
        }
      },
      resetTurnOrigin: () => {
        activeTurnOrigin = undefined;
      },
      isAutonomousTurn: (ctx) => {
        if (!ctx.hasUI) return true;
        if (activeTurnOrigin !== undefined) {
          return activeTurnOrigin === "autonomous";
        }
        return inferTurnOriginFromSessionBranch(ctx) === "autonomous";
      },
      clearWarmState: (ctx) => {
        preDispatchScoutBudget = null;
        if (controller) {
          const st = controller.getSnapshot().run.status;
          if (st === "completed" || st === "failed" || st === "aborted") {
            clearControllerRef(ctx);
            return;
          }
        }
        lifecycle.clearWarmState();
        treeController.clearAll(ctx);
      },
      refreshWidget: (ctx, snapshot) => refreshWidget(ctx, snapshot),
      syncAndRefresh: (ctx, snapshot) => {
        if (snapshot && snapshot.run.status === "running") {
          lifecycle.notifyPlanStarted(snapshot);
        } else {
          lifecycle.syncBaseline(snapshot, { markTerminalHandled: false });
        }
        refreshWidget(ctx, snapshot);
      },
      clearController: (ctx) => {
        clearControllerRef(ctx);
      },
      emitUndoMilestone: (runId, res) =>
        lifecycle.emitUndoMilestone(runId, res),
    });

    pi.on("session_start", async (_event, ctx: ExtensionContext) => {
      if (activeCtx !== null) {
        await teardownSession(activeCtx);
      }
      sessionGeneration++;
      const currentGen = sessionGeneration;
      activeCtx = ctx;
      ensureSessionServices(ctx);
      (
        treeController as {
          attachTerminalInput?: (ctx: ExtensionContext) => void;
        }
      ).attachTerminalInput?.(ctx);

      const repoRoot = deps.resolveRepoRoot(ctx.cwd);
      if (!repoRoot || !runner) return;

      await reconcileActiveRunOnStart(ctx, repoRoot, 0, currentGen);
    });

    pi.on("session_shutdown", async (_event, ctx: ExtensionContext) => {
      if (unsubscribeRpcReady) {
        try {
          unsubscribeRpcReady();
        } catch {
          // Ignore unsubscribe errors.
        }
        unsubscribeRpcReady = null;
      }
      await teardownSession(ctx);
    });

    if (typeof pi.registerShortcut === "function") {
      pi.registerShortcut("alt+t", {
        description: "Focus or toggle the pi-troop agent tree",
        handler: (ctx: ExtensionContext) => {
          activeCtx = ctx;
          treeController.focusTreeFromShortcut(ctx);
        },
      });
    }

    pi.registerCommand("troop", {
      description: "Start or steer a pi-troop swarm wave (/troop <goal>, /troop models, /troop stop)",
      getArgumentCompletions(argumentPrefix: string) {
        if (/\s/.test(argumentPrefix.trimStart())) {
          return null;
        }
        const prefix = argumentPrefix.trim().toLowerCase();
        return TROOP_SUBCOMMAND_SPECS.filter((spec) =>
          spec.name.startsWith(prefix),
        ).map((spec) => ({
          value: spec.name,
          label: spec.name,
          description: spec.description,
        }));
      },
      async handler(args: string, ctx: ExtensionCommandContext) {
        activeCtx = ctx;
        const cmd = parseTroopCommand(args);

        // Bare /troop: concise active wave summary if running, or crisp usage hint when idle.
        if (cmd.kind === "empty") {
          try {
            const ctrl = await ensureController(ctx, {
              allowTerminal: false,
              silent: true,
            });
            if (ctrl) {
              const snap = ctrl.getSnapshot();
              refreshWidget(ctx, snap);
              ctx.ui.notify(formatStatusReport(snap), "info");
            } else {
              ctx.ui.notify(formatHelpText(), "info");
            }
          } catch (err) {
            ctx.ui.notify(`pi-troop error: ${formatError(err)}`, "error");
          }
          return;
        }

        if (cmd.kind === "models") {
          try {
            await handleConfigureCommand(
              ctx,
              { kind: "configure", action: "wizard" },
              deps.userConfigOpts,
            );
          } catch (err) {
            ctx.ui.notify(
              `pi-troop models error: ${formatError(err)}`,
              "error",
            );
          }
          return;
        }

        if (cmd.kind === "goal") {
          if (!ctx.hasUI) {
            ctx.ui.notify(
              "In headless mode, pass your goal directly as the `pi -p` prompt instead of `/troop <goal>`.",
              "error",
            );
            return;
          }
          let activeSnap: TroopStatusSnapshotLike | null = null;
          try {
            const activeCtrl = await ensureController(ctx, {
              allowTerminal: false,
              silent: true,
            });
            if (activeCtrl) {
              activeSnap = activeCtrl.getSnapshot();
            }
          } catch {
            // Fall through to normal goal prompt if repo check fails.
          }

          const prompt = activeSnap
            ? buildActiveWaveSteerPrompt(cmd.goal, activeSnap)
            : buildGoalShortcutPrompt(cmd.goal);
          if (typeof pi.sendUserMessage === "function") {
            pi.sendUserMessage(prompt, {
              deliverAs: activeSnap ? "steer" : "followUp",
            });
          } else {
            ctx.ui.notify(
              "pi.sendUserMessage is unavailable in this Pi runtime; send your goal directly in chat.",
              "error",
            );
          }
          return;
        }

        // cmd.kind === "stop"
        ensureSessionServices(ctx);
        try {
          const hasWarmOrScoutState =
            Boolean(lifecycle.getWarmSnapshot()) ||
            treeController.store.listScouts().length > 0 ||
            treeController.store
              .listAgents()
              .some((agent) => agent.role === "advisor");
          const ctrl = await ensureController(ctx, {
            allowTerminal: true,
            ...(hasWarmOrScoutState ? { silent: true } : {}),
          });
          if (!ctrl) {
            if (hasWarmOrScoutState) {
              clearControllerRef(ctx);
              ctx.ui.notify("Cleared recent pi-troop wave state.", "info");
            }
            return;
          }
          await executeStop(ctx, ctrl);
        } catch (err) {
          ctx.ui.notify(`pi-troop error: ${formatError(err)}`, "error");
        }
      },
    });
  };
}

export default createPiTroopExtension();
