import { execFileSync } from "node:child_process";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
  TROOP_SUBCOMMAND_SPECS,
  formatAuditLogs,
  formatHelpText,
  formatPauseReasonMessage,
  formatStatusReport,
  formatTaskInspection,
  parseTroopCommand,
  type TroopStatusSnapshotLike,
} from "../src/cli-format.ts";
import { resolvePreferredWorkerExecutionMode } from "../src/config.ts";
import {
  TroopController,
  type CreateFromPlanInput,
  type TroopControllerOptions,
} from "../src/controller.ts";
import { TroopLifecycleCoordinator } from "../src/extension/completion.ts";
import { handleConfigureCommand } from "../src/extension/configure-ui.ts";
import { registerTroopOrchestratorHooksAndTools } from "../src/extension/orchestrator-tools.ts";
import { mergeBudgetState } from "../src/extension/scout-tool.ts";
import { registerTroopScrollbackRenderers } from "../src/extension/scrollback.ts";
import {
  formatError,
  type PiTroopExtensionDeps,
  type TroopControllerLike,
} from "../src/extension/types.ts";
import { createTroopWidgetFactory } from "../src/extension/widget.ts";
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
import { resolveTaskByRef } from "../src/task-lookup.ts";
import type { BudgetState, RunConfig, RunnerAdapter } from "../src/types.ts";
import { DEFAULT_RUN_CONFIG } from "../src/user-config.ts";
import type { DiffStatAndPatchResult } from "../src/worktree.ts";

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

function formatDiffResult(res: DiffStatAndPatchResult): string {
  const parts: string[] = [];
  if (res.stat.trim()) parts.push(res.stat.trim());
  if (res.patch.trim()) parts.push(res.patch.trim());
  if (res.truncated) parts.push("... [diff truncated]");
  return parts.join("\n\n") || "(no diff)";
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

function buildGoalShortcutPrompt(goal: string, plan: boolean): string {
  if (plan) {
    return [
      `Use pi-troop to plan and orchestrate the following goal: ${goal}`,
      "",
      "Use `troop_scout` as needed for parallel read-only codebase research, then present the proposed contracts summary, phases, task DAG, and disjoint `ownedPaths` in chat and wait for my confirmation before calling `troop_dispatch`.",
    ].join("\n");
  }
  return [
    `Use pi-troop to orchestrate the following goal: ${goal}`,
    "",
    "Use `troop_scout` as needed for parallel read-only codebase research, then design the contracts and disjoint-ownership task DAG and call `troop_dispatch` (or edit directly if the change is small/coupled).",
  ].join("\n");
}

export function createPiTroopExtension(
  overrides?: Partial<PiTroopExtensionDeps>,
): (pi: ExtensionAPI) => void {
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
    let lastAgentTurnMessageType: string | undefined;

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
      refreshWidget(ctx, null);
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

    function refreshWidget(
      ctx: ExtensionContext | null,
      snapshot: TroopStatusSnapshotLike | null,
    ): void {
      if (!ctx || !ctx.hasUI) return;
      if (!snapshot || snapshot.run.status === "aborted") {
        ctx.ui.setWidget(WIDGET_KEY, undefined, { placement: "belowEditor" });
        ctx.ui.setStatus(WIDGET_KEY, undefined);
        return;
      }
      const landing = lifecycle.getLandingState();
      const effectiveLanding =
        landing && landing.runId === snapshot.run.id ? landing : null;
      ctx.ui.setWidget(
        WIDGET_KEY,
        createTroopWidgetFactory(snapshot, { landing: effectiveLanding }),
        { placement: "belowEditor" },
      );
      ctx.ui.setStatus(WIDGET_KEY, undefined);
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
      "onStateChange" | "onAlert"
    > {
      return {
        onStateChange: (snapshot) => {
          lifecycle.handleStateChange(controller, snapshot, activeCtx);
        },
        onAlert: (message, level) => {
          activeCtx?.ui.notify(message, level);
        },
      };
    }

    function ensureSessionServices(ctx: ExtensionContext): void {
      ensureRpcReadySubscription();
      tryRegisterRoles();
      if (!fleetPublisher) {
        const sessionId = resolveFleetSessionId(ctx.sessionManager);
        fleetPublisher = deps.createFleetPublisher(sessionId);
      }
      if (!runner) {
        runner = deps.createRunner(pi, {
          isAvailable: () => Boolean(rolesReg?.ok),
          fleetPublisher,
        });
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
      if (uiCtx?.hasUI) {
        uiCtx.ui.setWidget(WIDGET_KEY, undefined, { placement: "belowEditor" });
        uiCtx.ui.setStatus(WIDGET_KEY, undefined);
      }
      runAutoApplyOverrides.clear();
      preDispatchScoutBudget = null;
      lastAgentTurnMessageType = undefined;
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
      const openOpts: TroopControllerOptions = {
        repoRoot,
        cwd: ctx.cwd,
        runner,
        ...makeControllerCallbacks(),
      };
      let opened = await deps.openActive(openOpts);
      if (!opened && opts?.allowTerminal) {
        opened = await deps.openLatestRun(openOpts);
      }
      if (!opened) {
        if (!opts?.silent) {
          ctx.ui.notify(
            opts?.allowTerminal
              ? 'No pi-troop waves found in this repository. Ask Pi to dispatch a wave or run /troop "<goal>".'
              : 'No active pi-troop wave. Ask Pi to dispatch a wave or run /troop "<goal>".',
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
        const opened = await deps.openActive({
          repoRoot,
          cwd: ctx.cwd,
          runner,
          ...makeControllerCallbacks(),
        });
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
              `Recovered pi-troop wave ${snap.run.id} (paused). Run /troop status or ask Pi to resume.`,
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
        startedCtrl = await deps.createFromPlan(plan, {
          repoRoot,
          cwd: ctx.cwd,
          runner,
          config: withAutoWorkerExecutionMode(opts.config, runner),
          ...(opts.baseRef ? { baseRef: opts.baseRef } : {}),
          ...(initialBudget ? { initialBudget } : {}),
          ...makeControllerCallbacks(),
        });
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

    async function executeUndo(
      ctx: ExtensionContext,
      ctrl: TroopControllerLike,
    ): Promise<void> {
      const snap = ctrl.getSnapshot();
      if (typeof ctrl.undo !== "function") {
        ctx.ui.notify(
          "Undo is not supported by this controller instance.",
          "error",
        );
        return;
      }
      const res = await ctrl.undo();
      if (!res.ok) {
        const manual = res.manualCommand
          ? `\nManual command: ${res.manualCommand}`
          : "";
        ctx.ui.notify(
          `Could not undo wave ${snap.run.id}: ${res.error ?? "preconditions not met"}.${manual}`,
          "warning",
        );
        return;
      }
      const freshSnap = ctrl.getSnapshot();
      lifecycle.emitUndoMilestone(freshSnap.run.id, res);
      refreshWidget(ctx, freshSnap);
      const fromShort = res.revertedFromSha?.slice(0, 8) ?? "unknown";
      const toShort = res.restoredHeadSha?.slice(0, 8) ?? "unknown";
      ctx.ui.notify(
        `Reverted swarm wave ${freshSnap.run.id}${res.branchName ? ` on ${res.branchName}` : ""} (${fromShort} -> ${toShort}).`,
        "info",
      );
    }

    async function executeStop(
      ctx: ExtensionContext,
      ctrl: TroopControllerLike,
      force: boolean,
    ): Promise<void> {
      const snap = ctrl.getSnapshot();
      const isTerminal =
        snap.run.status === "completed" ||
        snap.run.status === "failed" ||
        snap.run.status === "aborted";
      if (!isTerminal) {
        await ctrl.abort();
      }
      if (force) {
        try {
          await ctrl.clean({ deleteBranches: true });
        } catch {
          // Best-effort forced cleanup.
        }
      }
      await shutdownAndClearController(ctx, ctrl);
      ctx.ui.notify(
        `Stopped pi-troop wave ${snap.run.id}${force ? " (cleaned worktrees & branches)" : ""}.`,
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
      suppressWakeupForRunId: (runId) =>
        lifecycle.suppressWakeupForRunId(runId),
      handleTerminal: (ctrl, snapshot, ctx, opts) =>
        lifecycle.handleTerminal(ctrl, snapshot, ctx, opts),
      clearHandledPauseKey: () => lifecycle.clearHandledPauseKey(),
      emitPlanUpdatedMilestone: (runId, title, detail, counts) =>
        lifecycle.emitPlanUpdatedMilestone(runId, title, detail, counts),
      recordTurnOrigin: (messageType) => {
        lastAgentTurnMessageType = messageType;
      },
      isAutonomousTurn: (ctx) => {
        if (!ctx.hasUI) return true;
        return lastAgentTurnMessageType === "custom";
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

    pi.registerCommand("troop", {
      description: "Inspect or control pi-troop waves (or prompt Pi to orchestrate a goal)",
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
        const trimmedArgs = args.trim();

        // Bare /troop: show active wave status when active, or help when idle (no modal hub).
        if (trimmedArgs.length === 0) {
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

        const cmd = parseTroopCommand(trimmedArgs);

        if (cmd.kind === "error") {
          ctx.ui.notify(cmd.message, "error");
          return;
        }

        if (cmd.kind === "help") {
          ctx.ui.notify(formatHelpText(), "info");
          return;
        }

        if (cmd.kind === "configure") {
          try {
            await handleConfigureCommand(
              ctx,
              cmd,
              deps.resolveRepoRoot(ctx.cwd),
              deps.userConfigOpts,
            );
          } catch (err) {
            ctx.ui.notify(
              `pi-troop configure error: ${formatError(err)}`,
              "error",
            );
          }
          return;
        }

        if (cmd.kind === "goal") {
          if (!ctx.hasUI) {
            ctx.ui.notify(
              'In headless mode, pass your goal directly as the `pi -p` prompt instead of `/troop "<goal>"`. Pi will invoke `troop_scout` and `troop_dispatch` directly.',
              "error",
            );
            return;
          }
          const prompt = buildGoalShortcutPrompt(cmd.goal, cmd.plan);
          if (typeof pi.sendUserMessage === "function") {
            pi.sendUserMessage(prompt, { deliverAs: "followUp" });
          } else {
            ctx.ui.notify(
              "pi.sendUserMessage is unavailable in this Pi runtime; send your goal directly in chat.",
              "error",
            );
          }
          return;
        }

        ensureSessionServices(ctx);

        try {
          const allowTerminal =
            cmd.kind === "status" ||
            cmd.kind === "diff" ||
            cmd.kind === "undo" ||
            cmd.kind === "stop";
          const ctrl = await ensureController(ctx, {
            allowTerminal,
            ...(cmd.kind === "stop" && lifecycle.getWarmSnapshot()
              ? { silent: true }
              : {}),
          });
          if (!ctrl) {
            if (cmd.kind === "stop" && lifecycle.getWarmSnapshot()) {
              clearControllerRef(ctx);
              ctx.ui.notify("Cleared warm pi-troop wave state.", "info");
            }
            return;
          }

          switch (cmd.kind) {
            case "status": {
              const snap = ctrl.getSnapshot();
              if (snap.run.status !== "aborted" && snap.run.status !== "failed") {
                refreshWidget(ctx, snap);
              }
              if (cmd.logs) {
                const limit = cmd.limit ?? 20;
                const events = ctrl.getRecentAuditEvents(limit);
                ctx.ui.notify(
                  formatAuditLogs(events, { runId: snap.run.id, limit }),
                  "info",
                );
                break;
              }
              if (cmd.taskId) {
                const lookup = resolveTaskByRef(snap.tasks, cmd.taskId);
                if (!lookup.ok) {
                  ctx.ui.notify(lookup.error, "error");
                  break;
                }
                const inspection = ctrl.inspectTask(lookup.task.id);
                ctx.ui.notify(formatTaskInspection(inspection), "info");
                break;
              }
              ctx.ui.notify(formatStatusReport(snap), "info");
              break;
            }

            case "diff": {
              const snap = ctrl.getSnapshot();
              let taskId: string | undefined;
              if (cmd.taskId) {
                const lookup = resolveTaskByRef(snap.tasks, cmd.taskId);
                if (!lookup.ok) {
                  ctx.ui.notify(lookup.error, "error");
                  break;
                }
                taskId = lookup.task.id;
              }
              const diffOut = await ctrl.diff(taskId);
              ctx.ui.notify(formatDiffResult(diffOut), "info");
              break;
            }

            case "undo": {
              await executeUndo(ctx, ctrl);
              break;
            }

            case "stop": {
              await executeStop(ctx, ctrl, cmd.force);
              break;
            }
          }
        } catch (err) {
          ctx.ui.notify(`pi-troop error: ${formatError(err)}`, "error");
        }
      },
    });
  };
}

export default createPiTroopExtension();
