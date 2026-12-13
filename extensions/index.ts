import { execFileSync } from "node:child_process";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
  TROOP_SUBCOMMAND_SPECS,
  formatAuditLogs,
  formatContractReviewSummary,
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
  type TroopControllerOptions,
} from "../src/controller.ts";
import {
  TroopLifecycleCoordinator,
  applyAutoWithFallback,
  resolveAppliedStrategy,
} from "../src/extension/completion.ts";
import {
  handleConfigureCommand,
  resolveRunEffectiveOverrides,
  resolveRunEffectiveOverridesWithTrust,
} from "../src/extension/configure-ui.ts";
import {
  buildFollowupContext,
  computeLockedActiveTools,
  isTroopActiveStatus,
  isTroopLockableStatus,
  registerTroopOrchestratorHooksAndTools,
  resolveUnappliedCompletedBranch,
} from "../src/extension/orchestrator-tools.ts";
import {
  runContractAmendmentGate,
  runContractReviewGate,
  runProposalsInteractiveLoop,
} from "../src/extension/review-flows.ts";
import {
  emitTroopMilestone,
  emitTroopWakeup,
  registerTroopScrollbackRenderers,
} from "../src/extension/scrollback.ts";
import {
  clipStrict,
  extractSessionContextForScout,
  sanitizeSingleLine,
} from "../src/extension/session-context.ts";
import { buildSingleAgentHandoffMessage } from "../src/extension/single-agent.ts";
import { createTroopWidgetFactory } from "../src/extension/widget.ts";
import {
  formatError,
  type ApplyIntegrationModeWithAuto,
  type ApplyIntegrationResultLike,
  type ExtensionFlowHooks,
  type PiTroopExtensionDeps,
  type TroopCompletionSummaryLike,
  type TroopControllerLike,
} from "../src/extension/types.ts";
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
import type { RunConfig, RunnerAdapter, ScoutDraft } from "../src/types.ts";
import {
  DEFAULT_RUN_CONFIG,
  loadEffectiveConfig,
  profilePlansByDefault,
} from "../src/user-config.ts";
import type { DiffStatAndPatchResult } from "../src/worktree.ts";

export type { PiTroopExtensionDeps, TroopControllerLike };

const WIDGET_KEY = "pi-troop";
const DEFAULT_SESSION_START_RETRY_DELAYS_MS: readonly number[] = [250, 1000];
const MAX_FOLLOWUP_PRIOR_RUN_CHARS = 1200;
const MAX_FOLLOWUP_SESSION_CONTEXT_CHARS = 3500;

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
    startScout: async (goal, opts) => {
      const res = await TroopController.startScout(goal, opts);
      return {
        controller: res.controller as unknown as TroopControllerLike,
        draft: res.draft,
      };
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

function formatApplyResult(res: ApplyIntegrationResultLike): string {
  if (!res.ok) {
    return (
      res.error ?? `Failed to apply integration branch (mode: ${res.mode}).`
    );
  }
  const strategy = resolveAppliedStrategy(res);
  const details: string[] = [];
  const branch = res.targetBranch ?? res.branchName;
  if (branch) details.push(`branch: ${branch}`);
  const head = res.appliedHeadSha ?? res.headSha;
  if (head) details.push(`head: ${head.slice(0, 8)}`);
  if (res.fallbackReason) details.push(res.fallbackReason);
  const suffix = details.length > 0 ? ` (${details.join(", ")})` : "";
  return `Applied integration branch via ${strategy}${suffix}.`;
}

function requireContractReviewDraft(
  ctx: ExtensionCommandContext,
  ctrl: TroopControllerLike,
  verb: "review" | "approve",
): ScoutDraft | null {
  const snap = ctrl.getSnapshot();
  if (snap.run.status !== "contract_review") {
    ctx.ui.notify(
      `Cannot ${verb} contracts: run ${snap.run.id} is "${snap.run.status}" (expected "contract_review").`,
      "error",
    );
    return null;
  }
  const draft = ctrl.getDraft?.();
  if (!draft) {
    ctx.ui.notify(
      `Cannot ${verb} contracts: no persisted draft found for run ${snap.run.id}. Run /troop abort to discard this run.`,
      "error",
    );
    return null;
  }
  return draft;
}

/**
 * Auto-selects the worker execution mode from runner capability (RFC-0003:
 * the `workerExecutionMode` knob is retired): `rpc_detached` when pi-subagents
 * advertises `suppressNotify`, otherwise the controller default (delegation).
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
    const runDeclinedProjectCommands = new Set<string>();
    let toolLockEngaged = false;
    let savedOriginalTools: string[] | null = null;

    function engageToolLock(): void {
      const wasEngaged = toolLockEngaged;
      toolLockEngaged = true;
      if (savedOriginalTools !== null) {
        return;
      }
      if (
        typeof pi.getActiveTools !== "function" ||
        typeof pi.setActiveTools !== "function"
      ) {
        return;
      }
      try {
        const current = pi.getActiveTools();
        if (!Array.isArray(current)) return;
        const snapshot = [...current];
        const locked = computeLockedActiveTools(snapshot);
        pi.setActiveTools(locked);
        savedOriginalTools = snapshot;
      } catch {
        // Keep toolLockEngaged = true so the tool_call guardrail remains active.
        if (!wasEngaged) {
          savedOriginalTools = null;
        }
      }
    }

    function releaseToolLock(): void {
      const toRestore = savedOriginalTools;
      toolLockEngaged = false;
      savedOriginalTools = null;
      if (toRestore !== null && typeof pi.setActiveTools === "function") {
        try {
          pi.setActiveTools([...toRestore]);
        } catch {
          // Ignore restore errors during shutdown or mock runtimes.
        }
      }
    }

    function syncToolLockForSnapshot(
      snapshot: TroopStatusSnapshotLike | null,
    ): void {
      if (!snapshot || snapshot.run.status === "aborted") {
        releaseToolLock();
      } else if (
        isTroopActiveStatus(snapshot.run.status) ||
        (toolLockEngaged && isTroopLockableStatus(snapshot.run.status))
      ) {
        engageToolLock();
      }
    }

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
      runDeclinedProjectCommands.delete(runId);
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
      releaseToolLock();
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
      // Clear legacy footer status so it never duplicates or clips below the footer.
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

    const flowHooks: ExtensionFlowHooks = {
      refreshWidget: (ctx, snapshot) => refreshWidget(ctx, snapshot),
      syncAndRefresh: (ctx, snapshot) => {
        if (snapshot && snapshot.run.status === "running") {
          lifecycle.notifyPlanStarted(snapshot);
        } else {
          lifecycle.syncBaseline(snapshot, { markTerminalHandled: false });
        }
        syncToolLockForSnapshot(snapshot);
        refreshWidget(ctx, snapshot);
      },
      clearController: (ctx, opts) => {
        clearControllerRef(ctx, opts);
      },
      onRunSettled: async (ctx, ctrl) => {
        const finalSnap = ctrl.getSnapshot();
        if (
          finalSnap.run.status === "completed" ||
          finalSnap.run.status === "failed"
        ) {
          await lifecycle.handleTerminal(ctrl, finalSnap, ctx, {
            autoApplyOverride: runAutoApplyOverrides.get(finalSnap.run.id),
          });
          return;
        }
        refreshWidget(ctx, finalSnap);
        ctx.ui.notify(formatStatusReport(finalSnap), "warning");
      },
      handoffToSingleAgent: (
        ctx,
        { runId, goal, draft, automatic, omitSuggestedCommands },
      ) => {
        const rationale = sanitizeSingleLine(draft.swarmRecommendation.rationale);
        emitTroopMilestone(pi, {
          runId,
          kind: "single_agent_routed",
          title: automatic
            ? "Routed to single-agent fast-path"
            : "Switched to single-agent mode",
          ...(rationale ? { detail: rationale } : {}),
          integratedCount: 0,
          totalTasks: draft.tasks.length,
        });
        emitTroopWakeup(
          pi,
          ctx,
          buildSingleAgentHandoffMessage(goal, draft, {
            omitSuggestedCommands: omitSuggestedCommands === true,
          }),
          {
            runId,
            goal,
            status: "single_agent_routed",
            integratedCount: 0,
            totalTasks: draft.tasks.length,
            failedCount: 0,
          },
        );
      },
    };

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
          if (snapshot.run.status === "aborted") {
            releaseToolLock();
          } else if (
            controller &&
            (isTroopActiveStatus(snapshot.run.status) ||
              (toolLockEngaged && isTroopLockableStatus(snapshot.run.status)))
          ) {
            engageToolLock();
          }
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
      runDeclinedProjectCommands.clear();
      lifecycle.reset();
      releaseToolLock();
      activeCtx = null;
    }

    async function ensureController(
      ctx: ExtensionContext,
      opts?: { allowTerminal?: boolean; silent?: boolean },
    ): Promise<TroopControllerLike | null> {
      if (controller) return controller;
      ensureSessionServices(ctx);
      const repoRoot = deps.resolveRepoRoot(ctx.cwd);
      if (!repoRoot || !runner) {
        if (!opts?.silent) {
          ctx.ui.notify(
            "No active pi-troop run (not inside a Git repository).",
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
      const openedActive = Boolean(opened);
      if (!opened && opts?.allowTerminal) {
        opened = await deps.openLatestRun(openOpts);
      }
      if (!opened) {
        if (!opts?.silent) {
          ctx.ui.notify(
            opts?.allowTerminal
              ? 'No pi-troop runs found in this repository. Start one with /troop "<goal>".'
              : 'No active pi-troop run. Start one with /troop "<goal>".',
            "warning",
          );
        }
        return null;
      }
      clearPendingStartupReconcile();
      controller = opened;
      const snap = controller.getSnapshot();
      lifecycle.syncBaseline(snap);
      if (openedActive && isTroopLockableStatus(snap.run.status)) {
        engageToolLock();
      }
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
          if (isTroopLockableStatus(snap.run.status)) {
            engageToolLock();
          }
          refreshWidget(ctx, snap);
          if (
            snap.run.status === "paused" &&
            snap.run.pauseReason === "recovered"
          ) {
            ctx.ui.notify(
              `Recovered pi-troop run ${snap.run.id} (paused). Run /troop status or /troop resume.`,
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
          `pi-troop failed to reconcile active run: ${formatError(err)}`,
          "error",
        );
      }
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
          `Could not undo run ${snap.run.id}: ${res.error ?? "preconditions not met"}.${manual}`,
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
        `Stopped pi-troop run ${snap.run.id}${force ? " (cleaned worktrees & branches)" : ""}.`,
        "warning",
      );
    }

    async function executeApply(
      ctx: ExtensionContext,
      ctrl: TroopControllerLike,
      requestedMode?: ApplyIntegrationModeWithAuto,
      requestedBranchName?: string,
    ): Promise<void> {
      let mode = requestedMode;
      let branchName = requestedBranchName;
      if (!mode) {
        if (ctx.hasUI) {
          const selected = await ctx.ui.select("Apply integration branch", [
            "auto",
            "ff",
            "merge",
            "cherry-pick",
            "branch",
          ]);
          if (!selected) return;
          mode = selected as ApplyIntegrationModeWithAuto;
        } else {
          mode = "ff";
        }
      }
      if (mode === "branch" && !branchName && ctx.hasUI) {
        const entered = await ctx.ui.input(
          "Target branch name",
          "review/troop-result",
        );
        if (!entered || !entered.trim()) return;
        branchName = entered.trim();
      }

      const res =
        mode === "auto"
          ? await applyAutoWithFallback(ctrl)
          : await ctrl.apply(mode, branchName);
      const freshSnap = ctrl.getSnapshot();

      if (res.ok) {
        const strategy = resolveAppliedStrategy(res);
        if (
          strategy === "ff" ||
          strategy === "merge" ||
          strategy === "cherry-pick"
        ) {
          lifecycle.setLandingState({
            runId: freshSnap.run.id,
            status: "applied",
            strategyUsed: strategy,
            targetBranch:
              res.targetBranch ?? res.branchName ?? freshSnap.run.targetBranch,
            preApplyHeadSha:
              res.preApplyHeadSha ??
              freshSnap.run.preApplyHeadSha ??
              freshSnap.run.baseCommit,
            appliedHeadSha:
              res.appliedHeadSha ??
              res.headSha ??
              freshSnap.run.appliedHeadSha ??
              freshSnap.run.expectedIntegrationSha,
          });
        } else if (strategy === "branch") {
          lifecycle.setLandingState({
            runId: freshSnap.run.id,
            status: "fallback_branch",
            strategyUsed: "branch",
            branchName:
              res.branchName ?? branchName ?? freshSnap.run.integrationBranch,
            fallbackReason: res.fallbackReason,
            appliedHeadSha: res.appliedHeadSha ?? res.headSha,
          });
        }
        refreshWidget(ctx, freshSnap);
      } else {
        const prevLanding = lifecycle.getLandingState();
        const alreadyApplied =
          prevLanding?.runId === freshSnap.run.id &&
          prevLanding.status === "applied";
        if (!alreadyApplied) {
          lifecycle.setLandingState({
            runId: freshSnap.run.id,
            status: "failed",
            error:
              res.error ??
              `Failed to apply integration branch (mode: ${res.mode}).`,
            branchName: freshSnap.run.integrationBranch,
          });
        }
        refreshWidget(ctx, freshSnap);
      }

      ctx.ui.notify(formatApplyResult(res), res.ok ? "info" : "error");
    }

    async function startFollowupRun(
      ctx: ExtensionContext,
      message: string,
    ): Promise<{
      runId: string;
      status: string;
      taskCount: number;
      stackedOnBranch?: string;
    }> {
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

      const prevCtrl = controller;
      const prevWarm = lifecycle.getWarmSnapshot();
      const prevSnap = prevCtrl ? prevCtrl.getSnapshot() : prevWarm;
      const prevLanding = lifecycle.getLandingState();

      if (prevCtrl) {
        const prevStatus = prevCtrl.getSnapshot().run.status;
        if (
          prevStatus !== "completed" &&
          prevStatus !== "failed" &&
          prevStatus !== "aborted"
        ) {
          throw new Error(
            `Cannot start a follow-up swarm while run ${prevCtrl.getSnapshot().run.id} is "${prevStatus}". Steer the active run or stop it first.`,
          );
        }
      }

      // Collect warm follow-up context and any unapplied review/integration branch
      // BEFORE tearing down the previous controller.
      const stackedBaseRef = resolveUnappliedCompletedBranch(
        prevSnap,
        prevLanding,
      );

      let prevSummary: TroopCompletionSummaryLike | undefined;
      if (
        prevCtrl &&
        prevSnap &&
        prevSnap.run.status !== "aborted" &&
        typeof prevCtrl.getCompletionSummary === "function"
      ) {
        try {
          prevSummary = await prevCtrl.getCompletionSummary();
        } catch {
          // Best-effort warm summary; fall back to snapshot fields.
        }
      }

      const followupContext =
        prevSnap && prevSnap.run.status !== "aborted"
          ? buildFollowupContext(prevSnap, prevSummary, stackedBaseRef)
          : undefined;

      // Enforce two-tier untrusted project shell command trust checks before tearing down warm state.
      const mergedConfig = await resolveRunEffectiveOverrides(
        ctx,
        repoRoot,
        {},
        deps.userConfigOpts,
      );

      // Tear down previous terminal controller (shutdown() does not delete git branches,
      // so stackedBaseRef stays intact for Wave 2 to resolve baseCommit).
      if (prevCtrl) {
        const prevRunId = getRunIdSafe(prevCtrl);
        cleanupRunMetadata(prevRunId);
        try {
          await prevCtrl.shutdown?.();
        } catch {
          // Best-effort shutdown before starting follow-up wave.
        }
        controller = null;
        lifecycle.clearWarmState();
        refreshWidget(ctx, null);
      } else if (lifecycle.getWarmSnapshot() || lifecycle.getLandingState()) {
        lifecycle.clearWarmState();
        refreshWidget(ctx, null);
      }

      const prevGoal = prevSnap?.run.goal ?? prevWarm?.run.goal;
      const goal = prevGoal
        ? `Follow-up to "${prevGoal}": ${message}`
        : message;

      const recentChatContext = extractSessionContextForScout(ctx, {
        maxChars: 1800,
        maxMessages: 6,
      });
      const followupSessionContextParts: string[] = [];
      if (!followupContext && prevWarm) {
        const sanitizedGoal = sanitizeSingleLine(prevWarm.run.goal);
        const taskSummary = prevWarm.tasks
          .slice(0, 12)
          .map(
            (t) =>
              `${sanitizeSingleLine(t.id)} [${sanitizeSingleLine(t.status)}] ${sanitizeSingleLine(t.title)}`,
          )
          .join("; ");
        const priorRunHeader = clipStrict(
          `Prior run (${sanitizeSingleLine(prevWarm.run.id)}, ${sanitizeSingleLine(prevWarm.run.status)}): ${sanitizedGoal}${taskSummary ? `\nPrior tasks: ${taskSummary}` : ""}`,
          MAX_FOLLOWUP_PRIOR_RUN_CHARS,
        );
        if (priorRunHeader) {
          followupSessionContextParts.push(priorRunHeader);
        }
      }
      if (recentChatContext) {
        followupSessionContextParts.push(recentChatContext);
      }
      const followupSessionContext =
        followupSessionContextParts.length > 0
          ? clipStrict(
              followupSessionContextParts.join("\n\n"),
              MAX_FOLLOWUP_SESSION_CONTEXT_CHARS,
            )
          : undefined;

      let startedCtrl: TroopControllerLike;
      let draft: ScoutDraft;
      engageToolLock();
      try {
        const res = await deps.startScout(goal, {
          repoRoot,
          cwd: ctx.cwd,
          runner,
          config: withAutoWorkerExecutionMode(mergedConfig, runner),
          ...(stackedBaseRef ? { baseRef: stackedBaseRef } : {}),
          ...(followupContext ? { followupContext } : {}),
          ...(followupSessionContext
            ? { sessionContext: followupSessionContext }
            : {}),
          ...makeControllerCallbacks(),
        });
        startedCtrl = res.controller;
        draft = res.draft;
      } catch (err) {
        if (!controller && !lifecycle.getWarmSnapshot()) {
          releaseToolLock();
        }
        throw err;
      }
      clearPendingStartupReconcile();
      controller = startedCtrl;
      const initialSnap = startedCtrl.getSnapshot();
      lifecycle.beginNewRun(initialSnap.run.id);
      runAutoApplyOverrides.set(
        initialSnap.run.id,
        mergedConfig.autoApply ?? DEFAULT_RUN_CONFIG.autoApply,
      );
      lifecycle.syncBaseline(initialSnap);
      syncToolLockForSnapshot(initialSnap);
      refreshWidget(ctx, initialSnap);

      try {
        await startedCtrl.approveAndFreeze(draft);
      } catch (err) {
        try {
          await startedCtrl.abort();
        } catch {
          // Best-effort abort of failed contract freeze.
        }
        try {
          await startedCtrl.clean({ deleteBranches: true });
        } catch {
          // Best-effort cleanup of scout draft artifacts.
        }
        await shutdownAndClearController(ctx, startedCtrl);
        throw err;
      }
      const startedSnap = startedCtrl.getSnapshot();
      lifecycle.notifyPlanStarted(startedSnap);
      syncToolLockForSnapshot(startedSnap);
      refreshWidget(ctx, startedSnap);
      return {
        runId: startedSnap.run.id,
        status: startedSnap.run.status,
        taskCount: startedSnap.tasks.length,
        ...(stackedBaseRef ? { stackedOnBranch: stackedBaseRef } : {}),
      };
    }

    registerTroopOrchestratorHooksAndTools(pi, {
      getActiveOrWarmSnapshot: () => {
        if (controller) {
          return controller.getSnapshot();
        }
        return lifecycle.getWarmSnapshot();
      },
      getLandingState: () => lifecycle.getLandingState(),
      recordLandingState: (state) => lifecycle.setLandingState(state),
      isTroopSessionLocked: () => toolLockEngaged,
      getController: (ctx, opts) => {
        activeCtx = ctx;
        return ensureController(ctx, { ...opts, silent: true });
      },
      refreshWidget: (ctx, snapshot) => refreshWidget(ctx, snapshot),
      syncAndRefresh: (ctx, snapshot) => {
        if (snapshot && snapshot.run.status === "running") {
          lifecycle.notifyPlanStarted(snapshot);
        } else {
          lifecycle.syncBaseline(snapshot, { markTerminalHandled: false });
        }
        syncToolLockForSnapshot(snapshot);
        refreshWidget(ctx, snapshot);
      },
      clearController: (ctx) => {
        clearControllerRef(ctx);
      },
      startFollowupRun,
      emitUndoMilestone: (runId, res) =>
        lifecycle.emitUndoMilestone(runId, res),
    });

    async function resumeIfStillPaused(
      ctx: ExtensionCommandContext,
      ctrl: TroopControllerLike,
    ): Promise<void> {
      const snap = ctrl.getSnapshot();
      if (snap.run.status !== "paused") {
        refreshWidget(ctx, snap);
        return;
      }
      try {
        await ctrl.resume({});
        refreshWidget(ctx, ctrl.getSnapshot());
        ctx.ui.notify(`Resumed run ${snap.run.id}.`, "info");
      } catch (err) {
        refreshWidget(ctx, ctrl.getSnapshot());
        ctx.ui.notify(
          `Run ${snap.run.id} is still paused: ${formatError(err)}`,
          "warning",
        );
      }
    }

    async function runBareTroopHub(ctx: ExtensionCommandContext): Promise<void> {
      if (!ctx.hasUI) {
        ctx.ui.notify(formatHelpText(), "info");
        return;
      }
      const ctrl = await ensureController(ctx, {
        allowTerminal: true,
        silent: true,
      });
      if (!ctrl) {
        ctx.ui.notify(formatHelpText(), "info");
        return;
      }

      const snap = ctrl.getSnapshot();
      const { run } = snap;
      const landing = lifecycle.getLandingState();
      const pendingProposals = snap.pendingProposalsCount ?? 0;
      const pendingBlockers = snap.pendingContractBlockersCount ?? 0;
      const failedTask = snap.tasks.find((t) => t.status === "failed");
      const actions = new Map<string, () => Promise<void>>();
      const add = (label: string, fn: () => Promise<void>) => {
        actions.set(label, fn);
      };

      if (run.status === "contract_review") {
        add("Review contracts", async () => {
          const draft = requireContractReviewDraft(ctx, ctrl, "review");
          if (!draft) return;
          const hubRepoRoot = deps.resolveRepoRoot(ctx.cwd);
          const omitSuggestedCommands =
            runDeclinedProjectCommands.has(run.id) ||
            Boolean(
              hubRepoRoot &&
                loadEffectiveConfig(hubRepoRoot, deps.userConfigOpts)
                  .untrustedProjectShellCommands,
            );
          await runContractReviewGate(
            ctx,
            ctrl,
            draft,
            {
              mode: "plan",
              yes: false,
              autoApply: run.config.autoApply,
              omitSuggestedCommands,
            },
            flowHooks,
          );
        });
      }

      if (run.status === "paused") {
        const reason = run.pauseReason;
        if (reason === "budget_exceeded") {
          const cap = run.config.maxBudgetUsd ?? run.budget.estimatedCostUsd;
          for (const inc of [5, 10]) {
            add(`+$${inc} & Resume`, async () => {
              await ctrl.resume({
                maxBudgetUsd: Math.round((cap + inc) * 100) / 100,
              });
              refreshWidget(ctx, ctrl.getSnapshot());
              ctx.ui.notify(
                `Raised budget cap to $${(cap + inc).toFixed(2)} and resumed run ${run.id}.`,
                "info",
              );
            });
          }
        }
        if (reason === "proposal_review" || pendingProposals > 0) {
          add("Review proposals", async () => {
            await runProposalsInteractiveLoop(ctx, ctrl, flowHooks);
            const after = ctrl.getSnapshot();
            if ((after.pendingProposalsCount ?? 0) === 0) {
              await resumeIfStillPaused(ctx, ctrl);
            }
          });
        }
        if (reason === "contract_amendment" || pendingBlockers > 0) {
          add("Review contract amendment", async () => {
            await runContractAmendmentGate(
              ctx,
              ctrl,
              { manual: false },
              flowHooks,
            );
            const after = ctrl.getSnapshot();
            if ((after.pendingContractBlockersCount ?? 0) === 0) {
              await resumeIfStillPaused(ctx, ctrl);
            }
          });
        }
        if (failedTask && reason !== "integrity_error") {
          add(`Retry ${failedTask.id} with hint`, async () => {
            const hint = await ctx.ui.input(
              `Hint for retrying ${failedTask.id} (optional)`,
              "What should the worker do differently?",
            );
            if (hint === undefined) return;
            const trimmed = hint.trim();
            await ctrl.retryTask(
              failedTask.id,
              trimmed.length > 0 ? { hint: trimmed } : undefined,
            );
            ctx.ui.notify(
              `Task ${failedTask.id} reset and queued for retry.`,
              "info",
            );
            await resumeIfStillPaused(ctx, ctrl);
          });
          add(`Skip ${failedTask.id} & continue`, async () => {
            await ctrl.skipTask(failedTask.id, { unblockDependents: false });
            ctx.ui.notify(`Skipped task ${failedTask.id}.`, "info");
            await resumeIfStillPaused(ctx, ctrl);
          });
        }
        if (
          reason === "final_verify_failed" ||
          reason === "verifier_escalation"
        ) {
          add("Diagnose & remediate", async () => {
            ctx.ui.notify("Running read-only scout diagnosis...", "info");
            const draft = await ctrl.diagnose();
            ctx.ui.notify(formatContractReviewSummary(draft), "info");
            const ok = await ctx.ui.confirm(
              "Apply remediation tasks & resume?",
              `Add ${draft.tasks.length} remediation task(s) from diagnosis and resume the run?`,
            );
            if (!ok) return;
            const added = await ctrl.applyDiagnosis(draft);
            ctx.ui.notify(
              `Added ${added.length} remediation task(s).`,
              "info",
            );
            await resumeIfStillPaused(ctx, ctrl);
          });
        }
      }

      add("Status", async () => {
        refreshWidget(ctx, snap);
        ctx.ui.notify(formatStatusReport(snap), "info");
      });
      add("Diff", async () => {
        const diffOut = await ctrl.diff();
        ctx.ui.notify(formatDiffResult(diffOut), "info");
      });
      if (run.status === "paused") {
        add("Logs", async () => {
          const events = ctrl.getRecentAuditEvents(20);
          ctx.ui.notify(formatAuditLogs(events, { runId: run.id }), "info");
        });
        if (run.pauseReason !== "integrity_error") {
          add("Resume", async () => {
            await ctrl.resume({});
            refreshWidget(ctx, ctrl.getSnapshot());
            ctx.ui.notify(`Resumed run ${run.id}.`, "info");
          });
        }
      } else if (
        run.status === "running" ||
        run.status === "verifying_final"
      ) {
        if (pendingProposals > 0) {
          add("Review proposals", async () => {
            await runProposalsInteractiveLoop(ctx, ctrl, flowHooks);
          });
        }
        add("Pause", async () => {
          await ctrl.pause({ stopActive: false, reason: "user" });
          refreshWidget(ctx, ctrl.getSnapshot());
          ctx.ui.notify(
            `Pausing run ${run.id} (draining active workers).`,
            "info",
          );
        });
      }
      if (run.status === "completed") {
        const isApplied =
          (landing?.runId === run.id && landing.status === "applied") ||
          Boolean(run.appliedHeadSha);
        if (isApplied) {
          add("Undo", () => executeUndo(ctx, ctrl));
        } else {
          add("Apply", () => executeApply(ctx, ctrl, "auto"));
        }
      }
      if (run.status !== "aborted") {
        add("Stop", () => executeStop(ctx, ctrl, false));
      }
      add("Configure", () =>
        handleConfigureCommand(
          ctx,
          { kind: "configure", action: "wizard" },
          deps.resolveRepoRoot(ctx.cwd),
          deps.userConfigOpts,
        ),
      );
      add("Help", async () => {
        ctx.ui.notify(formatHelpText(), "info");
      });

      const title =
        run.status === "paused"
          ? `pi-troop [${run.id}] ${formatPauseReasonMessage(run.pauseReason, snap)}`
          : `pi-troop [${run.id}: ${run.status}]`;
      const choice = await ctx.ui.select(title, [...actions.keys()]);
      if (!choice) return;
      await actions.get(choice)?.();
    }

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
      description: "Orchestrate and inspect pi-troop contract-first swarms",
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
        if (trimmedArgs.length === 0) {
          try {
            await runBareTroopHub(ctx);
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
          ctx.ui.notify(formatHelpText({ all: cmd.all }), "info");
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

        ensureSessionServices(ctx);

        try {
          if (cmd.kind === "plan" || cmd.kind === "run") {
            const repoRoot = deps.resolveRepoRoot(ctx.cwd);
            if (!repoRoot) {
              ctx.ui.notify(
                "pi-troop requires a Git repository (could not resolve repo root from cwd).",
                "error",
              );
              return;
            }
            if (!rolesReg?.ok || !runner) {
              ctx.ui.notify(
                `pi-troop cannot start: ${rolesReg?.error?.message ?? "pi-subagents runtime roles unavailable"}`,
                "error",
              );
              return;
            }

            const {
              overrides: mergedConfig,
              projectCommandsDeclined,
            } = await resolveRunEffectiveOverridesWithTrust(
              ctx,
              repoRoot,
              cmd.configOverrides,
              deps.userConfigOpts,
              { trustProjectCommands: cmd.trustProjectCommands === true },
            );

            if (controller) {
              const prevStatus = controller.getSnapshot().run.status;
              if (
                prevStatus === "completed" ||
                prevStatus === "failed" ||
                prevStatus === "aborted"
              ) {
                await shutdownAndClearController(ctx, controller);
              }
            } else if (
              lifecycle.getWarmSnapshot() ||
              lifecycle.getLandingState()
            ) {
              lifecycle.clearWarmState();
              refreshWidget(ctx, null);
            }
            // `thorough` (planByDefault) gates interactive goal runs on contract
            // review unless --yes was passed explicitly. Headless runs never gate.
            const mode: "plan" | "run" =
              cmd.kind === "run" &&
              ctx.hasUI &&
              cmd.yes &&
              cmd.explicitYes !== true &&
              profilePlansByDefault(mergedConfig.profile)
                ? "plan"
                : cmd.kind;

            ctx.ui.notify("Scouting repository...", "info");
            const sessionContext = extractSessionContextForScout(ctx);
            let startedCtrl: TroopControllerLike;
            let draft: ScoutDraft;
            engageToolLock();
            try {
              const res = await deps.startScout(cmd.goal, {
                repoRoot,
                cwd: ctx.cwd,
                runner,
                config: withAutoWorkerExecutionMode(mergedConfig, runner),
                ...(sessionContext ? { sessionContext } : {}),
                ...makeControllerCallbacks(),
              });
              startedCtrl = res.controller;
              draft = res.draft;
            } catch (err) {
              if (!controller && !lifecycle.getWarmSnapshot()) {
                releaseToolLock();
              }
              throw err;
            }
            clearPendingStartupReconcile();
            controller = startedCtrl;
            const startedSnap = startedCtrl.getSnapshot();
            lifecycle.beginNewRun(startedSnap.run.id);
            runAutoApplyOverrides.set(
              startedSnap.run.id,
              mergedConfig.autoApply ?? DEFAULT_RUN_CONFIG.autoApply,
            );
            if (projectCommandsDeclined) {
              runDeclinedProjectCommands.add(startedSnap.run.id);
            }
            flowHooks.syncAndRefresh(ctx, startedSnap);

            await runContractReviewGate(
              ctx,
              startedCtrl,
              draft,
              {
                mode,
                yes: mode === "run" && cmd.kind === "run" ? cmd.yes : false,
                autoApply:
                  mergedConfig.autoApply ?? DEFAULT_RUN_CONFIG.autoApply,
                forceSwarm: cmd.forceSwarm === true,
                omitSuggestedCommands: projectCommandsDeclined,
              },
              flowHooks,
            );
            return;
          }

          const allowTerminal =
            cmd.kind === "status" ||
            cmd.kind === "diff" ||
            cmd.kind === "apply" ||
            cmd.kind === "undo" ||
            cmd.kind === "stop" ||
            cmd.kind === "clean";
          const ctrl = await ensureController(ctx, {
            allowTerminal,
            ...(cmd.kind === "stop" &&
            (toolLockEngaged || lifecycle.getWarmSnapshot())
              ? { silent: true }
              : {}),
          });
          if (!ctrl) {
            if (
              cmd.kind === "stop" &&
              (toolLockEngaged || lifecycle.getWarmSnapshot())
            ) {
              flowHooks.clearController(ctx);
              ctx.ui.notify(
                "Exited pi-troop session and restored default tools.",
                "info",
              );
            }
            return;
          }

          switch (cmd.kind) {
            case "approve": {
              const draft = requireContractReviewDraft(ctx, ctrl, "approve");
              if (!draft) break;
              try {
                await ctrl.approveAndFreeze(draft);
              } catch (err) {
                refreshWidget(ctx, ctrl.getSnapshot());
                ctx.ui.notify(
                  ctx.hasUI
                    ? `Contract freeze failed: ${formatError(err)}. Run bare /troop to review/edit the draft, or /troop abort.`
                    : `Contract freeze failed: ${formatError(err)}. Run /troop abort to discard the draft.`,
                  "error",
                );
                break;
              }
              const nextSnap = ctrl.getSnapshot();
              flowHooks.syncAndRefresh(ctx, nextSnap);
              ctx.ui.notify(
                `Swarm ${nextSnap.run.id} approved and running. Milestones will stream into chat and changes will auto-apply on completion.`,
                "info",
              );
              break;
            }

            case "status": {
              const snap = ctrl.getSnapshot();
              if (cmd.taskId !== undefined) {
                const resolved = resolveTaskByRef(snap.tasks, cmd.taskId);
                if (!resolved.ok) {
                  ctx.ui.notify(resolved.error, "error");
                  break;
                }
                const inspection = ctrl.inspectTask(resolved.task.id);
                ctx.ui.notify(formatTaskInspection(inspection), "info");
                break;
              }
              if (cmd.logs) {
                const events = ctrl.getRecentAuditEvents(cmd.limit);
                ctx.ui.notify(
                  formatAuditLogs(events, {
                    runId: snap.run.id,
                    limit: cmd.limit,
                  }),
                  "info",
                );
                break;
              }
              refreshWidget(ctx, snap);
              ctx.ui.notify(formatStatusReport(snap), "info");
              break;
            }

            case "diff": {
              let resolvedTaskId: string | undefined;
              if (cmd.taskId !== undefined) {
                const resolved = resolveTaskByRef(
                  ctrl.getSnapshot().tasks,
                  cmd.taskId,
                );
                if (!resolved.ok) {
                  ctx.ui.notify(resolved.error, "error");
                  break;
                }
                resolvedTaskId = resolved.task.id;
              }
              const diffOut = await ctrl.diff(resolvedTaskId);
              ctx.ui.notify(formatDiffResult(diffOut), "info");
              break;
            }

            case "apply": {
              await executeApply(ctx, ctrl, cmd.mode, cmd.branchName);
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

            case "pause": {
              await ctrl.pause({ stopActive: cmd.stopActive, reason: "user" });
              const snap = ctrl.getSnapshot();
              refreshWidget(ctx, snap);
              ctx.ui.notify(
                cmd.stopActive
                  ? `Paused run ${snap.run.id} (active workers stopped).`
                  : `Pausing run ${snap.run.id} (draining active workers).`,
                "info",
              );
              break;
            }

            case "resume": {
              await ctrl.resume({
                maxBudgetUsd: cmd.maxBudgetUsd,
                maxTotalSpawns: cmd.maxTotalSpawns,
                ...(cmd.worktreeSetupCommand !== undefined
                  ? { worktreeSetupCommand: cmd.worktreeSetupCommand }
                  : {}),
              });
              const snap = ctrl.getSnapshot();
              refreshWidget(ctx, snap);
              ctx.ui.notify(`Resumed run ${snap.run.id}.`, "info");
              break;
            }

            case "abort": {
              if (ctx.hasUI) {
                const ok = await ctx.ui.confirm(
                  "Abort swarm run?",
                  `Abort pi-troop run ${ctrl.getSnapshot().run.id}?`,
                );
                if (!ok) return;
              }
              await ctrl.abort();
              await shutdownAndClearController(ctx, ctrl);
              ctx.ui.notify("Swarm run aborted.", "warning");
              break;
            }

            case "clean": {
              await ctrl.clean({ deleteBranches: cmd.deleteBranches });
              await shutdownAndClearController(ctx, ctrl);
              ctx.ui.notify(
                `Cleaned up run worktrees${cmd.deleteBranches ? " and branches" : ""}.`,
                "info",
              );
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

export default function piTroop(pi: ExtensionAPI): void {
  createPiTroopExtension()(pi);
}
