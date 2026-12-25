import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
  countTasksByStatus,
  extractTaskFailureReason,
  formatPauseReasonMessage,
  formatStatusReport,
  type TroopStatusSnapshotLike,
} from "../cli-format.ts";
import {
  formatOptionalDurationMs,
  formatUsd,
  shortSha,
} from "../format-utils.ts";
import type {
  AdvisorConsultationMode,
  AdvisorRecord,
  AdvisorRecordStatus,
  PauseReason,
  TaskStatus,
  TroopEvent,
} from "../types.ts";
import type { ApplyIntegrationStrategy } from "../worktree.ts";
import {
  emitTroopMilestone,
  emitTroopWakeup,
  type TroopMilestoneData,
  type TroopMilestoneKind,
  type TroopWakeupDetails,
} from "./scrollback.ts";
import {
  formatError,
  type ApplyIntegrationResultLike,
  type TroopCompletionSummaryLike,
  type TroopControllerLike,
  type TroopLandingState,
  type UndoIntegrationResultLike,
} from "./types.ts";

function countTasks(snapshot: TroopStatusSnapshotLike) {
  return countTasksByStatus(snapshot.tasks);
}

function formatAdvisorModeLabel(mode: AdvisorConsultationMode): string {
  if (mode === "plan_critique") return "plan critique";
  if (mode === "stuck_diagnosis") return "stuck diagnosis";
  return "triage counsel";
}

function formatAdvisorModelLabel(
  model: string | undefined,
  thinking: string | undefined,
): string | undefined {
  if (!model?.trim()) return undefined;
  const m = model.trim();
  const t = thinking?.trim();
  return t ? `${m}:${t}` : m;
}

export function findLatestCompletedTriageAdvice(
  records: readonly AdvisorRecord[] | undefined,
): AdvisorRecord | undefined {
  if (!records || records.length === 0) return undefined;
  for (let i = records.length - 1; i >= 0; i--) {
    const rec = records[i];
    if (
      rec &&
      rec.mode === "triage_counsel" &&
      rec.status === "completed" &&
      rec.advice !== undefined
    ) {
      return rec;
    }
  }
  return undefined;
}

export function formatAdvisorTriageWakeupLines(
  snapshot: TroopStatusSnapshotLike,
): string[] {
  const rec = findLatestCompletedTriageAdvice(snapshot.recentAdvisorRecords);
  if (!rec?.advice) return [];
  const adv = rec.advice;
  const modelLabel = formatAdvisorModelLabel(rec.model, rec.thinking);
  const meta = modelLabel
    ? `${modelLabel}, confidence: ${adv.confidence}`
    : `confidence: ${adv.confidence}`;
  const lines: string[] = [
    "",
    `Advisor Triage Counsel (${meta}):`,
    `Summary: ${adv.summary.slice(0, 400)}`,
  ];
  if (adv.rootCause?.trim()) {
    lines.push(`Root cause: ${adv.rootCause.trim().slice(0, 400)}`);
  }
  if (adv.recommendations.length > 0) {
    lines.push("Recommendations:");
    for (const item of adv.recommendations.slice(0, 5)) {
      lines.push(`- ${item.slice(0, 240)}`);
    }
  }
  if (adv.contractGaps && adv.contractGaps.length > 0) {
    lines.push("Contract gaps:");
    for (const gap of adv.contractGaps.slice(0, 4)) {
      lines.push(`- ${gap.slice(0, 240)}`);
    }
  }
  if (adv.riskFlags && adv.riskFlags.length > 0) {
    lines.push("Risk flags:");
    for (const flag of adv.riskFlags.slice(0, 4)) {
      lines.push(`- ${flag.slice(0, 240)}`);
    }
  }
  return lines;
}

export async function applyAutoWithFallback(
  ctrl: TroopControllerLike,
): Promise<ApplyIntegrationResultLike> {
  try {
    const res = await ctrl.apply("auto");
    if (
      !res.ok &&
      typeof res.error === "string" &&
      /(invalid|unsupported|unknown).*mode/i.test(res.error)
    ) {
      return await ctrl.apply("ff");
    }
    return res;
  } catch (err) {
    const msg = formatError(err);
    if (/(invalid|unsupported|unknown).*mode/i.test(msg)) {
      try {
        return await ctrl.apply("ff");
      } catch (ffErr) {
        return { ok: false, mode: "ff", error: formatError(ffErr) };
      }
    }
    return { ok: false, mode: "auto", error: msg };
  }
}

export function resolveAppliedStrategy(
  res: ApplyIntegrationResultLike,
): ApplyIntegrationStrategy {
  if (res.strategyUsed) return res.strategyUsed;
  if (res.mode === "auto") return "ff";
  return res.mode;
}

function buildFallbackSummary(
  snapshot: TroopStatusSnapshotLike,
  landing?: TroopLandingState,
): TroopCompletionSummaryLike {
  const counts = countTasks(snapshot);
  const createdMs = Date.parse(snapshot.run.createdAt);
  const updatedMs = Date.parse(snapshot.run.updatedAt);
  const durationMs =
    Number.isFinite(createdMs) && Number.isFinite(updatedMs)
      ? Math.max(0, updatedMs - createdMs)
      : undefined;

  return {
    runId: snapshot.run.id,
    goal: snapshot.run.goal,
    status: snapshot.run.status,
    ...(snapshot.run.pauseReason
      ? { pauseReason: snapshot.run.pauseReason }
      : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    budget: snapshot.run.budget,
    counts,
    tasks: snapshot.tasks.map((t) => {
      const lastAttempt =
        t.attempts.length > 0 ? t.attempts[t.attempts.length - 1] : undefined;
      return {
        id: t.id,
        title: t.title,
        status: t.status,
        ownedPaths: t.ownedPaths,
        attempts: t.attempts.length,
        ...(lastAttempt
          ? {
              lastOutcome: lastAttempt.outcome,
              lastSummary: lastAttempt.summary,
            }
          : {}),
      };
    }),
    ...(landing?.targetBranch ? { targetBranch: landing.targetBranch } : {}),
    ...(landing?.preApplyHeadSha
      ? { preApplyHeadSha: landing.preApplyHeadSha }
      : {}),
    ...(landing?.appliedHeadSha
      ? { appliedHeadSha: landing.appliedHeadSha }
      : {}),
  };
}

async function safeGetCompletionSummary(
  ctrl: TroopControllerLike,
  snapshot: TroopStatusSnapshotLike,
  landing?: TroopLandingState,
): Promise<TroopCompletionSummaryLike> {
  if (typeof ctrl.getCompletionSummary === "function") {
    try {
      const res = await ctrl.getCompletionSummary();
      if (res && typeof res.runId === "string") {
        return res;
      }
    } catch {
      // Fall back to snapshot-derived summary.
    }
  }
  return buildFallbackSummary(snapshot, landing);
}

export function buildWakeupContent(
  snapshot: TroopStatusSnapshotLike,
  summary: TroopCompletionSummaryLike,
  landing?: TroopLandingState,
): string {
  const counts = summary.counts ?? countTasks(snapshot);
  const statusLine =
    snapshot.run.status === "paused" && snapshot.run.pauseReason
      ? `paused (${snapshot.run.pauseReason})`
      : snapshot.run.status;
  const dur = formatOptionalDurationMs(summary.durationMs);
  const budget = summary.budget ?? snapshot.run.budget;

  const lines: string[] = [
    `[PI-TROOP EVENT: ${statusLine.toUpperCase()}]`,
    `Run: ${summary.runId}`,
    `Goal: ${summary.goal}`,
    `Status: ${statusLine}${dur ? ` | Duration: ${dur}` : ""} | Tasks: ${counts.integrated}/${counts.total} integrated, ${counts.failed} failed, ${counts.blocked} blocked, ${counts.skipped} skipped`,
    `Budget: ${formatUsd(budget.estimatedCostUsd)}${snapshot.run.config.maxBudgetUsd !== undefined ? ` / ${formatUsd(snapshot.run.config.maxBudgetUsd)}` : ""} | Spawns: ${budget.spawnsUsed}${snapshot.run.config.maxTotalSpawns !== undefined ? `/${snapshot.run.config.maxTotalSpawns}` : ""}`,
  ];

  if (landing) {
    if (landing.status === "applied") {
      const branch = landing.targetBranch ?? "current branch";
      const range = `${shortSha(landing.preApplyHeadSha ?? snapshot.run.baseCommit)}..${shortSha(landing.appliedHeadSha)}`;
      lines.push(
        `Landing: APPLIED on ${branch} via ${landing.strategyUsed ?? "ff"} (${range}). User can ask you to undo to safely revert this wave.`,
      );
    } else if (landing.status === "fallback_branch") {
      lines.push(
        `Landing: SAVED ON REVIEW BRANCH ${landing.branchName ?? snapshot.run.integrationBranch}${landing.fallbackReason ? ` (reason: ${landing.fallbackReason})` : ""}. User can ask you to show the diff, apply via troop_control(action="apply"), or stack Wave 2 via troop_dispatch(baseRef="${landing.branchName ?? snapshot.run.integrationBranch}").`,
      );
    } else if (landing.status === "failed") {
      lines.push(
        `Landing: AUTO-APPLY FAILED (${landing.error ?? "unknown error"}). Changes remain safe on ${snapshot.run.integrationBranch}. User can ask you to show the diff or apply via troop_control(action="apply").`,
      );
    } else if (landing.status === "skipped") {
      lines.push(
        `Landing: NOT AUTO-APPLIED (autoApply=false). Changes remain on ${snapshot.run.integrationBranch}. User can ask you to show the diff or apply via troop_control(action="apply").`,
      );
    }
  }

  if (snapshot.run.status === "paused") {
    lines.push(
      `Checkpoint: ${formatPauseReasonMessage(snapshot.run.pauseReason, snapshot)}`,
    );
    const tc = snapshot.triageContext;
    if (tc) {
      lines.push(
        `Triage: remediationsRemaining=${tc.remediationsRemaining}/${tc.maxAutoRemediations} | amendmentsRemaining=${tc.amendmentsRemaining}/${tc.maxAutoAmendments} | stagnated=${tc.stagnated} | humanDecisionRequired=${tc.humanDecisionRequired}`,
      );
      if (tc.failureSignature) {
        lines.push(`Failure signature: ${tc.failureSignature.slice(0, 16)}`);
      }
      if (tc.pendingContractBlockers.length > 0) {
        lines.push("Pending contract blockers:");
        for (const b of tc.pendingContractBlockers.slice(0, 5)) {
          lines.push(`- [${b.taskId}] ${b.summary.slice(0, 240)}`);
        }
      }
      if (tc.diagnostic?.trim()) {
        lines.push(`Diagnostic: ${tc.diagnostic.trim().slice(0, 500)}`);
      } else if (snapshot.lastDiagnostic?.trim()) {
        lines.push(`Diagnostic: ${snapshot.lastDiagnostic.trim().slice(0, 500)}`);
      }
    } else if (snapshot.lastDiagnostic?.trim()) {
      lines.push(`Diagnostic: ${snapshot.lastDiagnostic.trim().slice(0, 500)}`);
    }
    const advisorLines = formatAdvisorTriageWakeupLines(snapshot);
    if (advisorLines.length > 0) {
      lines.push(...advisorLines);
    }
  } else if (snapshot.run.status === "failed" && snapshot.lastDiagnostic?.trim()) {
    lines.push(`Diagnostic: ${snapshot.lastDiagnostic.trim().slice(0, 500)}`);
  }

  const tasks = summary.tasks ?? [];
  if (tasks.length > 0) {
    lines.push("", "Tasks:");
    for (const t of tasks.slice(0, 16)) {
      const snapTask = snapshot.tasks.find((st) => st.id === t.id);
      const failureCause =
        t.error?.trim() ||
        (snapTask &&
        (snapTask.status === "failed" || snapTask.status === "blocked")
          ? extractTaskFailureReason(snapTask, snapshot.tasks)
          : undefined);
      const paths =
        t.ownedPaths && t.ownedPaths.length > 0
          ? ` (${t.ownedPaths.slice(0, 3).join(", ")}${t.ownedPaths.length > 3 ? ", …" : ""})`
          : "";
      const cause = failureCause ? ` — ${failureCause.slice(0, 160)}` : "";
      lines.push(`- ${t.id} [${t.status}] ${t.title}${paths}${cause}`);
    }
    if (tasks.length > 16) {
      lines.push(`- ... (+${tasks.length - 16} more tasks)`);
    }
  }

  if (summary.diffStat?.trim()) {
    lines.push("", "Diff stat:", summary.diffStat.trim().slice(0, 1200));
  }

  if (
    summary.blackboardHighlights &&
    summary.blackboardHighlights.length > 0
  ) {
    const formattedHighlights: string[] = [];
    for (const h of summary.blackboardHighlights.slice(0, 6)) {
      const taskId = h.authorTaskId ?? h.taskId;
      const category = h.category ?? h.kind ?? "note";
      const src = taskId ? `[${taskId}/${category}]` : `[${category}]`;
      const titlePrefix = h.title?.trim() ? `${h.title.trim()}: ` : "";
      const rawBody = h.body ?? h.summary ?? "";
      const text = `${titlePrefix}${rawBody}`.trim();
      if (!text) continue;
      formattedHighlights.push(`- ${src} ${text.slice(0, 200)}`);
    }
    if (formattedHighlights.length > 0) {
      lines.push("", "Blackboard highlights:", ...formattedHighlights);
    }
  }

  lines.push("");
  if (snapshot.run.status === "completed") {
    lines.push(
      "INSTRUCTION: Deliver a concise, plain-English summary directly to the user covering what changed, key files/verification results, and how it landed (mention they can ask you to undo if applied, or ask to review/apply the branch if unapplied; avoid citing internal tool names). Direct tools (edit, bash, git) remain unlocked — the session is immediately ready for direct follow-up edits, Git/shell commands, or another wave.",
    );
  } else if (snapshot.run.status === "paused") {
    const tc = snapshot.triageContext;
    if (tc && !tc.humanDecisionRequired) {
      lines.push(
        "INSTRUCTION (AUTONOMOUS TRIAGE): Inspect the failure, pending proposals, verifier error, or contract blocker with `troop_inspect` as needed, autonomously resolve via `troop_update` (approve/reject proposals, add remediation task(s), expand non-protected `ownedPaths` & retry, or amend contracts with `allowBreaking: true` + reconciliation tasks when needed) or `troop_control(action=\"resume\")` for transient verifier errors, keep remediation tasks minimal and strictly scoped to the cited concrete blockers (avoid adding speculative extra tasks or refactoring unrelated code), and post a brief 1–2 line plain-English chat note explaining what you fixed.",
      );
    } else {
      lines.push(
        "INSTRUCTION (HUMAN DECISION REQUIRED — humanDecisionRequired: true): Present the 1-sentence root cause and concrete plain-English options to the user (without internal tool/flag jargon) and wait for their reply.",
      );
    }
  } else {
    lines.push(
      `INSTRUCTION: Briefly explain in plain English why the wave failed, highlight the failing task/diagnostic, note that partial work is preserved on \`${snapshot.run.integrationBranch}\`, and suggest clear next steps (inspect the diff, start a new wave, or edit directly).`,
    );
  }

  return lines.join("\n");
}

function isHumanCheckpointPause(reason: PauseReason | undefined): boolean {
  if (!reason) return false;
  return reason !== "user" && reason !== "recovered";
}

export interface LifecycleCoordinatorHost {
  pi: ExtensionAPI;
  refreshWidget(
    ctx: ExtensionContext | null,
    snapshot: TroopStatusSnapshotLike | null,
  ): void;
  getAutoApplyOverride?(runId: string): boolean | undefined;
}

export class TroopLifecycleCoordinator {
  private readonly host: LifecycleCoordinatorHost;
  private observedRunId: string | null = null;
  private observedPendingProposals = 0;
  private observedTaskStatuses = new Map<string, TaskStatus>();
  private observedAdvisorStatuses = new Map<string, AdvisorRecordStatus>();
  private planEmittedRunIds = new Set<string>();
  private finalVerifyEmittedRunIds = new Set<string>();
  private inFlightTerminal = new Map<
    string,
    Promise<TroopLandingState | undefined>
  >();
  private handledTerminal = new Set<string>();
  private handledPauseKey: string | null = null;
  private suppressedWakeupCounts = new Map<string, number>();
  private lastLanding: TroopLandingState | null = null;
  private warmSnapshot: TroopStatusSnapshotLike | null = null;
  private generation = 0;

  constructor(host: LifecycleCoordinatorHost) {
    this.host = host;
  }

  reset(): void {
    this.generation++;
    this.observedRunId = null;
    this.observedPendingProposals = 0;
    this.observedTaskStatuses.clear();
    this.observedAdvisorStatuses.clear();
    this.planEmittedRunIds.clear();
    this.finalVerifyEmittedRunIds.clear();
    this.inFlightTerminal.clear();
    this.handledTerminal.clear();
    this.handledPauseKey = null;
    this.suppressedWakeupCounts.clear();
    this.lastLanding = null;
    this.warmSnapshot = null;
  }

  suppressWakeupForRunId(runId: string): () => void {
    const prev = this.suppressedWakeupCounts.get(runId) ?? 0;
    this.suppressedWakeupCounts.set(runId, prev + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const cur = this.suppressedWakeupCounts.get(runId) ?? 0;
      if (cur <= 1) {
        this.suppressedWakeupCounts.delete(runId);
      } else {
        this.suppressedWakeupCounts.set(runId, cur - 1);
      }
    };
  }

  isWakeupSuppressed(runId: string): boolean {
    return (this.suppressedWakeupCounts.get(runId) ?? 0) > 0;
  }

  clearHandledPauseKey(): void {
    this.handledPauseKey = null;
  }

  emitPlanUpdatedMilestone(
    runId: string,
    title: string,
    detail?: string,
    counts?: { integrated: number; total: number },
  ): void {
    emitTroopMilestone(this.host.pi, {
      runId,
      kind: "plan_updated",
      title,
      ...(detail ? { detail } : {}),
      ...(counts
        ? { integratedCount: counts.integrated, totalTasks: counts.total }
        : {}),
    });
  }

  emitAdvisorMilestone(
    event: Extract<
      TroopEvent,
      { type: "advisor_started" | "advisor_completed" | "advisor_failed" }
    >,
  ): void {
    const modeLabel = formatAdvisorModeLabel(event.mode);
    const modelLabel = formatAdvisorModelLabel(event.model, event.thinking);
    const modelTag = modelLabel ? ` [${modelLabel}]` : "";
    const taskTag = event.taskId ? ` (${event.taskId})` : "";
    let title: string;
    let detail: string | undefined;
    if (event.type === "advisor_started") {
      title = `Advisor (${modeLabel})${taskTag}${modelTag}`;
      detail =
        event.attempt !== undefined
          ? `Diagnosing retry attempt #${event.attempt}`
          : "Consulting advisor…";
    } else if (event.type === "advisor_completed") {
      title = `Advisor (${modeLabel})${taskTag}${modelTag}`;
      detail = event.summary?.trim() || "Consultation completed";
    } else {
      title = `Advisor (${modeLabel}) failed${taskTag}${modelTag}`;
      detail = event.error?.trim() || "Consultation failed";
    }
    const payload = {
      runId: event.runId,
      kind: event.type as unknown as TroopMilestoneKind,
      title,
      ...(detail ? { detail } : {}),
      ...(event.taskId ? { taskId: event.taskId } : {}),
      advisorMode: event.mode,
      ...(event.model ? { model: event.model } : {}),
      ...(event.thinking ? { thinking: event.thinking } : {}),
      timestamp: event.timestamp,
    } as Omit<TroopMilestoneData, "timestamp"> & { timestamp?: string };
    emitTroopMilestone(this.host.pi, payload);
  }

  clearWarmState(): void {
    this.generation++;
    if (this.observedRunId) {
      this.planEmittedRunIds.delete(this.observedRunId);
      this.finalVerifyEmittedRunIds.delete(this.observedRunId);
    }
    this.observedRunId = null;
    this.observedPendingProposals = 0;
    this.observedTaskStatuses.clear();
    this.observedAdvisorStatuses.clear();
    this.handledPauseKey = null;
    this.lastLanding = null;
    this.warmSnapshot = null;
  }

  beginNewRun(runId: string): void {
    this.generation++;
    if (this.observedRunId !== runId) {
      this.planEmittedRunIds.delete(runId);
      this.finalVerifyEmittedRunIds.delete(runId);
    }
    this.handledTerminal.delete(`${runId}:completed`);
    this.handledTerminal.delete(`${runId}:failed`);
    this.handledPauseKey = null;
    this.lastLanding = null;
    this.observedAdvisorStatuses.clear();
  }

  getWarmSnapshot(): TroopStatusSnapshotLike | null {
    return this.warmSnapshot;
  }

  getLandingState(): TroopLandingState | null {
    return this.lastLanding;
  }

  setLandingState(state: TroopLandingState | null): void {
    this.lastLanding = state;
  }

  /**
   * Synchronize baseline state when attaching to an already-existing or
   * historical run (e.g. on session_start or opening a terminal run for
   * /troop status). Never replays old milestones or auto-apply.
   */
  syncBaseline(
    snapshot: TroopStatusSnapshotLike | null,
    opts?: { markTerminalHandled?: boolean },
  ): void {
    if (!snapshot) {
      this.observedRunId = null;
      this.observedPendingProposals = 0;
      this.observedTaskStatuses.clear();
      this.observedAdvisorStatuses.clear();
      this.handledPauseKey = null;
      return;
    }

    this.observedRunId = snapshot.run.id;
    this.observedPendingProposals = snapshot.pendingProposalsCount ?? 0;
    this.observedTaskStatuses = new Map(
      snapshot.tasks.map((t) => [t.id, t.status]),
    );
    this.observedAdvisorStatuses = new Map(
      (snapshot.recentAdvisorRecords ?? []).map((r) => [r.requestId, r.status]),
    );

    if (snapshot.run.status !== "aborted") {
      this.warmSnapshot = snapshot;
    }

    if (
      snapshot.run.status === "running" ||
      snapshot.run.status === "verifying_final"
    ) {
      this.planEmittedRunIds.add(snapshot.run.id);
    }
    if (snapshot.run.status === "verifying_final") {
      this.finalVerifyEmittedRunIds.add(snapshot.run.id);
    }
    if (snapshot.run.status === "paused") {
      this.handledPauseKey = `${snapshot.run.id}:${snapshot.run.pauseReason ?? "user"}`;
    } else {
      this.handledPauseKey = null;
    }
    if (
      opts?.markTerminalHandled !== false &&
      (snapshot.run.status === "completed" || snapshot.run.status === "failed")
    ) {
      this.handledTerminal.add(`${snapshot.run.id}:${snapshot.run.status}`);
    }

    // Hydrate persisted landing state from SQLite across /reload or reopened runs
    if (snapshot.run.appliedHeadSha) {
      this.lastLanding = {
        runId: snapshot.run.id,
        status: "applied",
        ...(snapshot.run.targetBranch
          ? { targetBranch: snapshot.run.targetBranch }
          : {}),
        ...(snapshot.run.preApplyHeadSha
          ? { preApplyHeadSha: snapshot.run.preApplyHeadSha }
          : {}),
        appliedHeadSha: snapshot.run.appliedHeadSha,
      };
    } else if (
      snapshot.run.status === "completed" &&
      snapshot.run.preApplyHeadSha
    ) {
      this.lastLanding = {
        runId: snapshot.run.id,
        status: "undone",
        ...(snapshot.run.targetBranch
          ? { targetBranch: snapshot.run.targetBranch }
          : {}),
        preApplyHeadSha: snapshot.run.preApplyHeadSha,
      };
    } else if (this.lastLanding && this.lastLanding.runId !== snapshot.run.id) {
      this.lastLanding = null;
    }
  }

  private emitPlanStartedIfNeeded(snapshot: TroopStatusSnapshotLike): void {
    if (
      snapshot.run.status !== "running" ||
      snapshot.tasks.length === 0 ||
      this.planEmittedRunIds.has(snapshot.run.id)
    ) {
      return;
    }
    this.planEmittedRunIds.add(snapshot.run.id);
    const shownTitles = snapshot.tasks.slice(0, 5).map((t) => t.title);
    const extra =
      snapshot.tasks.length > 5
        ? ` (+${snapshot.tasks.length - 5} more)`
        : "";
    const counts = countTasks(snapshot);
    emitTroopMilestone(this.host.pi, {
      runId: snapshot.run.id,
      kind: "plan_started",
      title: `Plan started (${counts.total} task${counts.total === 1 ? "" : "s"})`,
      detail: `${shownTitles.join(", ")}${extra}`,
      integratedCount: counts.integrated,
      totalTasks: counts.total,
    });
  }

  /**
   * Emit the plan_started scrollback milestone once when a run enters running.
   */
  notifyPlanStarted(snapshot: TroopStatusSnapshotLike): void {
    this.warmSnapshot = snapshot;
    this.emitPlanStartedIfNeeded(snapshot);
    this.observedRunId = snapshot.run.id;
    this.observedPendingProposals = snapshot.pendingProposalsCount ?? 0;
    this.observedTaskStatuses = new Map(
      snapshot.tasks.map((t) => [t.id, t.status]),
    );
    this.observedAdvisorStatuses = new Map(
      (snapshot.recentAdvisorRecords ?? []).map((r) => [r.requestId, r.status]),
    );
  }

  emitUndoMilestone(runId: string, res: UndoIntegrationResultLike): void {
    this.lastLanding = {
      runId,
      status: "undone",
      targetBranch: res.branchName,
      preApplyHeadSha: res.restoredHeadSha,
      appliedHeadSha: res.revertedFromSha,
    };
    const branchPart = res.branchName ? ` on ${res.branchName}` : "";
    const shaPart = res.restoredHeadSha
      ? ` (restored ${shortSha(res.restoredHeadSha)})`
      : "";
    emitTroopMilestone(this.host.pi, {
      runId,
      kind: "run_undone",
      title: `Reverted swarm wave${branchPart}${shaPart}`,
    });
  }

  handleStateChange(
    ctrl: TroopControllerLike | null,
    snapshot: TroopStatusSnapshotLike,
    ctx: ExtensionContext | null,
  ): void {
    this.warmSnapshot = snapshot;
    this.host.refreshWidget(ctx, snapshot);

    const sameRun = this.observedRunId === snapshot.run.id;
    const prevPending = sameRun ? this.observedPendingProposals : 0;
    const nextPending = snapshot.pendingProposalsCount ?? 0;
    const prevTaskStatuses = sameRun
      ? new Map(this.observedTaskStatuses)
      : new Map<string, TaskStatus>();
    const prevAdvisorStatuses = sameRun
      ? new Map(this.observedAdvisorStatuses)
      : new Map<string, AdvisorRecordStatus>();

    const counts = countTasks(snapshot);

    // 1. Plan started milestone
    if (!sameRun) {
      this.emitPlanStartedIfNeeded(snapshot);
    }

    // 2. Per-task transitions -> durable scrollback milestones (NO toast spam!)
    if (sameRun) {
      for (const task of snapshot.tasks) {
        const prevStatus = prevTaskStatuses.get(task.id);
        if (prevStatus === undefined || prevStatus === task.status) {
          continue;
        }
        if (task.status === "integrated") {
          emitTroopMilestone(this.host.pi, {
            runId: snapshot.run.id,
            kind: "task_integrated",
            taskId: task.id,
            title: `Integrated ${task.id} (${counts.integrated}/${counts.total}): ${task.title}`,
            integratedCount: counts.integrated,
            totalTasks: counts.total,
          });
        } else if (task.status === "failed") {
          const cause = extractTaskFailureReason(task, snapshot.tasks);
          emitTroopMilestone(this.host.pi, {
            runId: snapshot.run.id,
            kind: "task_failed",
            taskId: task.id,
            title: `Task ${task.id} failed: ${task.title}`,
            ...(cause ? { detail: cause } : {}),
            integratedCount: counts.integrated,
            totalTasks: counts.total,
          });
        }
      }
    }

    // 2b. Advisor consultation transitions -> scrollback milestones
    for (const rec of snapshot.recentAdvisorRecords ?? []) {
      const prevStatus = prevAdvisorStatuses.get(rec.requestId);
      if (prevStatus === rec.status) continue;
      if (rec.status === "running" && prevStatus === undefined) {
        this.emitAdvisorMilestone({
          schemaVersion: 1,
          timestamp: rec.startedAt,
          runId: snapshot.run.id,
          type: "advisor_started",
          requestId: rec.requestId,
          mode: rec.mode,
          ...(rec.taskId ? { taskId: rec.taskId } : {}),
          ...(rec.attempt !== undefined ? { attempt: rec.attempt } : {}),
          ...(rec.model ? { model: rec.model } : {}),
          ...(rec.thinking ? { thinking: rec.thinking } : {}),
        });
      } else if (rec.status === "completed") {
        this.emitAdvisorMilestone({
          schemaVersion: 1,
          timestamp: rec.endedAt ?? rec.startedAt,
          runId: snapshot.run.id,
          type: "advisor_completed",
          requestId: rec.requestId,
          mode: rec.mode,
          ...(rec.taskId ? { taskId: rec.taskId } : {}),
          ...(rec.attempt !== undefined ? { attempt: rec.attempt } : {}),
          ...(rec.model ? { model: rec.model } : {}),
          ...(rec.thinking ? { thinking: rec.thinking } : {}),
          ...(rec.summary ? { summary: rec.summary } : {}),
          ...(rec.advice?.confidence
            ? { confidence: rec.advice.confidence }
            : {}),
          ...(rec.advice
            ? { recommendationsCount: rec.advice.recommendations.length }
            : {}),
          ...(rec.durationMs !== undefined ? { durationMs: rec.durationMs } : {}),
          ...(rec.usage ? { usage: rec.usage } : {}),
        });
      } else if (rec.status === "failed") {
        this.emitAdvisorMilestone({
          schemaVersion: 1,
          timestamp: rec.endedAt ?? rec.startedAt,
          runId: snapshot.run.id,
          type: "advisor_failed",
          requestId: rec.requestId,
          mode: rec.mode,
          ...(rec.taskId ? { taskId: rec.taskId } : {}),
          ...(rec.attempt !== undefined ? { attempt: rec.attempt } : {}),
          ...(rec.model ? { model: rec.model } : {}),
          ...(rec.thinking ? { thinking: rec.thinking } : {}),
          error: rec.error ?? "Advisor consultation failed",
          ...(rec.durationMs !== undefined ? { durationMs: rec.durationMs } : {}),
          ...(rec.usage ? { usage: rec.usage } : {}),
        });
      }
    }

    // 3. Pending task proposals (emit scrollback milestone only; no toast spam)
    const needsHumanProposalReview =
      snapshot.run.config.proposalPolicy !== "auto_admit" ||
      (snapshot.run.status === "paused" &&
        snapshot.run.pauseReason === "proposal_review");
    if (nextPending > prevPending && needsHumanProposalReview) {
      emitTroopMilestone(this.host.pi, {
        runId: snapshot.run.id,
        kind: "proposal_pending",
        title: `${nextPending} pending task proposal${nextPending === 1 ? "" : "s"}`,
        detail: "Reviewing in chat",
      });
    }

    // 4. Final verification started
    if (
      snapshot.run.status === "verifying_final" &&
      !this.finalVerifyEmittedRunIds.has(snapshot.run.id)
    ) {
      this.finalVerifyEmittedRunIds.add(snapshot.run.id);
      emitTroopMilestone(this.host.pi, {
        runId: snapshot.run.id,
        kind: "final_verify_started",
        title: `Final verification started (${counts.integrated}/${counts.total} tasks integrated)`,
        integratedCount: counts.integrated,
        totalTasks: counts.total,
      });
    }

    // 5. Pause checkpoint transitions
    const pauseKey =
      snapshot.run.status === "paused"
        ? `${snapshot.run.id}:${snapshot.run.pauseReason ?? "user"}`
        : null;
    const isNewPause = pauseKey !== null && pauseKey !== this.handledPauseKey;

    if (snapshot.run.status !== "paused") {
      this.handledPauseKey = null;
    } else if (isNewPause) {
      this.handledPauseKey = pauseKey;
      const pauseSummary = formatPauseReasonMessage(
        snapshot.run.pauseReason,
        snapshot,
      );
      emitTroopMilestone(this.host.pi, {
        runId: snapshot.run.id,
        kind: "pause_checkpoint",
        title: `Paused (${snapshot.run.pauseReason ?? "user"})`,
        detail: snapshot.lastDiagnostic?.trim()
          ? `${pauseSummary} — ${snapshot.lastDiagnostic.trim().slice(0, 140)}`
          : pauseSummary,
        integratedCount: counts.integrated,
        totalTasks: counts.total,
      });

      const willWakeup =
        Boolean(ctx?.hasUI) &&
        !this.isWakeupSuppressed(snapshot.run.id) &&
        isHumanCheckpointPause(snapshot.run.pauseReason) &&
        Boolean(ctrl);

      if (
        !willWakeup &&
        (snapshot.run.pauseReason === "proposal_review" ||
          snapshot.run.pauseReason === "contract_amendment" ||
          snapshot.run.pauseReason === "setup_required")
      ) {
        ctx?.ui.notify(pauseSummary, "warning");
      }

      if (isHumanCheckpointPause(snapshot.run.pauseReason) && ctrl) {
        void this.emitPauseWakeup(ctrl, snapshot, ctx).catch((err) => {
          ctx?.ui.notify(
            `pi-troop pause wakeup failed: ${formatError(err)}`,
            "warning",
          );
        });
      }
    }

    // Update observed state synchronously before kicking off async terminal handling
    this.observedRunId = snapshot.run.id;
    this.observedPendingProposals = nextPending;
    this.observedTaskStatuses = new Map(
      snapshot.tasks.map((t) => [t.id, t.status]),
    );
    this.observedAdvisorStatuses = new Map(
      (snapshot.recentAdvisorRecords ?? []).map((r) => [r.requestId, r.status]),
    );

    // 6. Terminal handling (completed / failed) — idempotent & in-flight guarded
    if (
      ctrl &&
      (snapshot.run.status === "completed" || snapshot.run.status === "failed")
    ) {
      void this.handleTerminal(ctrl, snapshot, ctx).catch((err) => {
        ctx?.ui.notify(
          `pi-troop completion handling failed: ${formatError(err)}`,
          "warning",
        );
      });
    }
  }

  private async emitPauseWakeup(
    ctrl: TroopControllerLike,
    snapshot: TroopStatusSnapshotLike,
    ctx: ExtensionContext | null,
  ): Promise<void> {
    if (!ctx || !ctx.hasUI || this.isWakeupSuppressed(snapshot.run.id)) return;
    const gen = this.generation;
    try {
      const summary = await safeGetCompletionSummary(ctrl, snapshot);
      if (this.generation !== gen || this.isWakeupSuppressed(snapshot.run.id)) {
        return;
      }
      const counts = countTasks(snapshot);
      const details: TroopWakeupDetails = {
        runId: snapshot.run.id,
        goal: snapshot.run.goal,
        status: snapshot.run.status,
        pauseReason: snapshot.run.pauseReason,
        ...(snapshot.triageContext !== undefined
          ? {
              humanDecisionRequired:
                snapshot.triageContext.humanDecisionRequired,
            }
          : {}),
        integratedCount: counts.integrated,
        totalTasks: counts.total,
        failedCount: counts.failed,
        summary,
      };
      const content = buildWakeupContent(snapshot, summary);
      emitTroopWakeup(this.host.pi, ctx, content, details);
    } catch (err) {
      if (this.generation !== gen) return;
      ctx.ui.notify(
        `pi-troop pause wakeup failed: ${formatError(err)}`,
        "warning",
      );
    }
  }

  /**
   * Idempotent terminal state handler (`completed` or `failed`).
   * Safe to invoke from BOTH `onStateChange` and `waitUntilSettled` — at most
   * one auto-apply, milestone, and wakeup will ever run per `(runId, status)`.
   */
  handleTerminal(
    ctrl: TroopControllerLike,
    snapshot: TroopStatusSnapshotLike,
    ctx: ExtensionContext | null,
    opts?: { autoApplyOverride?: boolean },
  ): Promise<TroopLandingState | undefined> {
    if (
      snapshot.run.status !== "completed" &&
      snapshot.run.status !== "failed"
    ) {
      return Promise.resolve(undefined);
    }

    const terminalKey = `${snapshot.run.id}:${snapshot.run.status}`;
    const existing = this.inFlightTerminal.get(terminalKey);
    if (existing) {
      return existing;
    }
    if (this.handledTerminal.has(terminalKey)) {
      return Promise.resolve(
        this.lastLanding?.runId === snapshot.run.id
          ? this.lastLanding
          : undefined,
      );
    }

    const gen = this.generation;
    const work = this.runTerminalFlow(ctrl, snapshot, ctx, gen, opts).finally(
      () => {
        if (this.inFlightTerminal.get(terminalKey) === work) {
          this.inFlightTerminal.delete(terminalKey);
        }
        if (this.generation === gen) {
          this.handledTerminal.add(terminalKey);
        }
      },
    );
    this.inFlightTerminal.set(terminalKey, work);
    return work;
  }

  private async runTerminalFlow(
    ctrl: TroopControllerLike,
    snapshot: TroopStatusSnapshotLike,
    ctx: ExtensionContext | null,
    gen: number,
    opts?: { autoApplyOverride?: boolean },
  ): Promise<TroopLandingState | undefined> {
    try {
      return await this.runTerminalFlowInner(ctrl, snapshot, ctx, gen, opts);
    } catch (err) {
      if (this.generation !== gen) {
        return undefined;
      }
      ctx?.ui.notify(
        `pi-troop completion handling failed: ${formatError(err)}`,
        "warning",
      );
      return undefined;
    }
  }

  private async runTerminalFlowInner(
    ctrl: TroopControllerLike,
    snapshot: TroopStatusSnapshotLike,
    ctx: ExtensionContext | null,
    gen: number,
    opts?: { autoApplyOverride?: boolean },
  ): Promise<TroopLandingState | undefined> {
    if (this.generation !== gen) {
      return undefined;
    }
    this.warmSnapshot = snapshot;
    this.host.refreshWidget(ctx, snapshot);
    const counts = countTasks(snapshot);

    const willEmitWakeup =
      Boolean(ctx?.hasUI) && !this.isWakeupSuppressed(snapshot.run.id);

    if (snapshot.run.status === "failed") {
      const diag = snapshot.lastDiagnostic?.trim();
      emitTroopMilestone(this.host.pi, {
        runId: snapshot.run.id,
        kind: "run_failed",
        title: `Run ${snapshot.run.id} failed (${counts.integrated}/${counts.total} integrated)`,
        ...(diag ? { detail: diag.slice(0, 180) } : {}),
        integratedCount: counts.integrated,
        totalTasks: counts.total,
      });
      if (!willEmitWakeup) {
        ctx?.ui.notify(formatStatusReport(snapshot), "warning");
      }

      if (willEmitWakeup && ctx) {
        const summary = await safeGetCompletionSummary(ctrl, snapshot);
        if (this.generation !== gen || this.isWakeupSuppressed(snapshot.run.id)) {
          return undefined;
        }
        const details: TroopWakeupDetails = {
          runId: snapshot.run.id,
          goal: snapshot.run.goal,
          status: "failed",
          integratedCount: counts.integrated,
          totalTasks: counts.total,
          failedCount: counts.failed,
          summary,
        };
        emitTroopWakeup(
          this.host.pi,
          ctx,
          buildWakeupContent(snapshot, summary),
          details,
        );
      }
      return undefined;
    }

    // status === "completed"
    const shouldAutoApply =
      opts?.autoApplyOverride ??
      this.host.getAutoApplyOverride?.(snapshot.run.id) ??
      snapshot.run.config.autoApply !== false;

    let landing: TroopLandingState;
    if (shouldAutoApply) {
      const applyRes = await applyAutoWithFallback(ctrl);
      if (this.generation !== gen) {
        return undefined;
      }
      const strategy = resolveAppliedStrategy(applyRes);
      const landedOnBranch =
        applyRes.ok &&
        (strategy === "ff" ||
          strategy === "merge" ||
          strategy === "cherry-pick");
      const landedOnFallbackBranch = applyRes.ok && strategy === "branch";

      if (landedOnBranch) {
        try {
          await ctrl.clean({ deleteBranches: true });
        } catch {
          // Best-effort cleanup after a clean landing.
        }
        if (this.generation !== gen) {
          return undefined;
        }

        const preSha = applyRes.preApplyHeadSha ?? snapshot.run.baseCommit;
        const headSha =
          applyRes.appliedHeadSha ??
          applyRes.headSha ??
          snapshot.run.expectedIntegrationSha;
        const targetBranch = applyRes.targetBranch ?? applyRes.branchName;

        landing = {
          runId: snapshot.run.id,
          status: "applied",
          strategyUsed: strategy,
          ...(targetBranch ? { targetBranch } : {}),
          preApplyHeadSha: preSha,
          appliedHeadSha: headSha,
        };

        const baseShort = shortSha(preSha);
        const headShort = shortSha(headSha);
        const branchLabel = targetBranch ? ` on ${targetBranch}` : "";
        emitTroopMilestone(this.host.pi, {
          runId: snapshot.run.id,
          kind: "completed_landed",
          title: `Completed & landed${branchLabel} (${baseShort}..${headShort})`,
          detail: `Strategy: ${strategy} · ask Pi to undo to revert`,
          integratedCount: counts.integrated,
          totalTasks: counts.total,
        });
        if (!willEmitWakeup) {
          ctx?.ui.notify(
            `Applied swarm changes to your current branch (${baseShort}..${headShort}).`,
            "info",
          );
        }
      } else if (landedOnFallbackBranch) {
        const fallbackBranch =
          applyRes.branchName ?? snapshot.run.integrationBranch;
        landing = {
          runId: snapshot.run.id,
          status: "fallback_branch",
          strategyUsed: "branch",
          branchName: fallbackBranch,
          ...(applyRes.fallbackReason
            ? { fallbackReason: applyRes.fallbackReason }
            : {}),
          ...(applyRes.appliedHeadSha ?? applyRes.headSha
            ? { appliedHeadSha: applyRes.appliedHeadSha ?? applyRes.headSha }
            : {}),
        };

        emitTroopMilestone(this.host.pi, {
          runId: snapshot.run.id,
          kind: "completed_branch",
          title: `Completed — saved on ${fallbackBranch}`,
          detail: applyRes.fallbackReason
            ? `${applyRes.fallbackReason} · ask Pi to review or apply`
            : "Ask Pi to review or apply when ready",
          integratedCount: counts.integrated,
          totalTasks: counts.total,
        });
        if (!willEmitWakeup) {
          ctx?.ui.notify(
            `Swarm completed; saved on ${fallbackBranch}${applyRes.fallbackReason ? ` (${applyRes.fallbackReason})` : ""}.`,
            "warning",
          );
        }
      } else {
        const errText = applyRes.error ?? "fast-forward failed";
        landing = {
          runId: snapshot.run.id,
          status: "failed",
          error: errText,
          branchName: snapshot.run.integrationBranch,
        };
        emitTroopMilestone(this.host.pi, {
          runId: snapshot.run.id,
          kind: "completed_not_applied",
          title: `Completed (${counts.integrated}/${counts.total}) — auto-apply skipped`,
          detail: `${errText} · changes remain on ${snapshot.run.integrationBranch}`,
          integratedCount: counts.integrated,
          totalTasks: counts.total,
        });
        if (!willEmitWakeup) {
          ctx?.ui.notify(
            `Swarm completed, but could not auto-apply: ${errText}. Changes remain safe on ${snapshot.run.integrationBranch}.`,
            "warning",
          );
        }
      }
    } else {
      landing = {
        runId: snapshot.run.id,
        status: "skipped",
        branchName: snapshot.run.integrationBranch,
      };
      emitTroopMilestone(this.host.pi, {
        runId: snapshot.run.id,
        kind: "completed_not_applied",
        title: `Completed (${counts.integrated}/${counts.total}) — ready on ${snapshot.run.integrationBranch}`,
        detail: "Ask Pi to review or apply when ready",
        integratedCount: counts.integrated,
        totalTasks: counts.total,
      });
      if (!willEmitWakeup) {
        ctx?.ui.notify(formatStatusReport(snapshot), "info");
      }
    }

    if (this.generation !== gen) {
      return undefined;
    }

    this.lastLanding = landing;
    this.host.refreshWidget(ctx, snapshot);

    if (ctx?.hasUI && !this.isWakeupSuppressed(snapshot.run.id)) {
      const summary = await safeGetCompletionSummary(ctrl, snapshot, landing);
      if (this.generation !== gen || this.isWakeupSuppressed(snapshot.run.id)) {
        return landing;
      }
      const details: TroopWakeupDetails = {
        runId: snapshot.run.id,
        goal: snapshot.run.goal,
        status: "completed",
        landing,
        integratedCount: counts.integrated,
        totalTasks: counts.total,
        failedCount: counts.failed,
        summary,
      };
      emitTroopWakeup(
        this.host.pi,
        ctx,
        buildWakeupContent(snapshot, summary, landing),
        details,
      );
    }

    return landing;
  }
}
