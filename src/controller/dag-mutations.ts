import {
  DEFAULT_PROTECTED_PATHS,
  VALID_TASK_COMPLEXITIES,
  VALID_TASK_RISKS,
  VALID_WORKER_DIFFICULTIES,
  assertValidId,
  isValidTaskComplexity,
  isValidTaskRisk,
  isValidWorkerDifficulty,
  normalizeWorkerDifficulty,
} from "../config.ts";
import {
  computeTopologicalDepths,
  findConcurrentOwnedPathConflicts,
  validateDag,
  type ConcurrentOwnedPathConflict,
} from "../dag.ts";
import { computeUnifiedDiff } from "../diff-util.ts";
import {
  ownedPathSetsOverlap,
  validateOwnedPaths,
  type PathMatchOptions,
} from "../paths.ts";
import {
  admitProposalInTransaction,
  allocateProposalTaskId,
  validateProposalStage1,
} from "../proposals.ts";
import { isRunTerminal, type UpdateRunPatch, type UpdateTaskPatch } from "../store.ts";
import { resolveTaskByRef } from "../task-lookup.ts";
import type {
  PauseReason,
  ProposedTask,
  SteerTaskResult,
  TaskComplexity,
  TaskNode,
  TaskRisk,
  TaskStatus,
  WorkerDifficulty,
} from "../types.ts";
import { taskBranch } from "../worktree.ts";
import {
  nextAttemptNumber,
  nowIso,
  type ControllerHost,
  type CreateFromPlanTaskInput,
  type MutateDagAddTaskInput,
  type MutateDagInput,
  type MutateDagResult,
} from "./types.ts";
import {
  checkCeilingsLocked,
  resetStaleContractTaskInTx,
  verifyPinnedContractsLocked,
} from "./worker-lifecycle.ts";

export const TRIAGEABLE_PAUSE_REASONS: ReadonlySet<PauseReason> = new Set([
  "final_verify_failed",
  "task_failed",
  "verifier_escalation",
  "contract_amendment",
  "proposal_review",
  "verifier_error",
]);

const MUTABLE_UPDATE_STATUSES: ReadonlySet<TaskStatus> = new Set([
  "pending",
  "ready",
  "blocked",
  "failed",
]);

const IN_FLIGHT_STEERABLE_UPDATE_STATUSES: ReadonlySet<TaskStatus> = new Set([
  "running",
  "queued_for_merge",
  "verifying",
]);

const STEERABLE_STATUSES: ReadonlySet<TaskStatus> = new Set([
  "running",
  "queued_for_merge",
  "verifying",
  "pending",
  "ready",
  "blocked",
  "failed",
]);

export interface NormalizedPlanTask {
  id: string;
  title: string;
  phase?: string;
  description: string;
  ownedPaths: string[];
  dependsOn: string[];
  acceptanceCriteria: string[];
  complexity?: TaskComplexity;
  difficulty?: WorkerDifficulty;
  risk?: TaskRisk;
  skipPerMergeVerify?: boolean;
  beforeTaskIds?: string[];
}

export function dedupeStrings(items: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    if (!seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  return out;
}

export function validatePlanTaskInput(
  raw: CreateFromPlanTaskInput | MutateDagAddTaskInput,
  label: string,
): NormalizedPlanTask {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`${label} must be a task object`);
  }

  // Fail-closed security invariant: never accept arbitrary verifyCommands or skipVerifier.
  const rawRecord = raw as unknown as Record<string, unknown>;
  if ("verifyCommands" in rawRecord && rawRecord.verifyCommands !== undefined) {
    throw new Error(
      `${label}: forbidden field "verifyCommands" is not allowed in plan/DAG mutations`,
    );
  }
  if ("skipVerifier" in rawRecord && rawRecord.skipVerifier !== undefined) {
    throw new Error(
      `${label}: forbidden field "skipVerifier" is not allowed in plan/DAG mutations`,
    );
  }

  if (typeof raw.id !== "string" || raw.id.trim().length === 0) {
    throw new Error(`${label}: "id" must be a non-empty string`);
  }
  const id = raw.id.trim();
  assertValidId(id, "taskId");

  if (typeof raw.title !== "string" || raw.title.trim().length === 0) {
    throw new Error(`Task "${id}": "title" must be a non-empty string`);
  }
  if (typeof raw.description !== "string" || raw.description.trim().length === 0) {
    throw new Error(`Task "${id}": "description" must be a non-empty string`);
  }

  let phase: string | undefined;
  if (raw.phase !== undefined) {
    if (typeof raw.phase !== "string") {
      throw new Error(`Task "${id}": "phase" must be a string when provided`);
    }
    const trimmedPhase = raw.phase.trim();
    if (trimmedPhase.length > 0) {
      phase = trimmedPhase;
    }
  }

  if (!Array.isArray(raw.ownedPaths) || raw.ownedPaths.length === 0) {
    throw new Error(
      `Task "${id}": "ownedPaths" must be a non-empty array of path patterns`,
    );
  }
  for (const p of raw.ownedPaths) {
    if (typeof p !== "string" || p.trim().length === 0) {
      throw new Error(
        `Task "${id}": every entry in "ownedPaths" must be a non-empty string`,
      );
    }
  }
  const ownedPaths = dedupeStrings(raw.ownedPaths);

  let dependsOn: string[] = [];
  if (raw.dependsOn !== undefined) {
    if (!Array.isArray(raw.dependsOn)) {
      throw new Error(`Task "${id}": "dependsOn" must be an array of task IDs`);
    }
    for (const dep of raw.dependsOn) {
      if (typeof dep !== "string" || dep.trim().length === 0) {
        throw new Error(
          `Task "${id}": every entry in "dependsOn" must be a non-empty string`,
        );
      }
    }
    dependsOn = dedupeStrings(raw.dependsOn.map((d) => d.trim()));
  }

  if (
    !Array.isArray(raw.acceptanceCriteria) ||
    raw.acceptanceCriteria.length === 0
  ) {
    throw new Error(
      `Task "${id}": "acceptanceCriteria" must be a non-empty array of strings`,
    );
  }
  const acceptanceCriteria: string[] = [];
  for (const crit of raw.acceptanceCriteria) {
    if (typeof crit !== "string" || crit.trim().length === 0) {
      throw new Error(
        `Task "${id}": every entry in "acceptanceCriteria" must be a non-empty string`,
      );
    }
    acceptanceCriteria.push(crit.trim());
  }

  if (raw.complexity !== undefined && !isValidTaskComplexity(raw.complexity)) {
    throw new Error(
      `Task "${id}": invalid complexity "${String(raw.complexity)}" (expected one of ${VALID_TASK_COMPLEXITIES.join(", ")})`,
    );
  }
  let normalizedDifficulty: WorkerDifficulty | undefined;
  if (raw.difficulty !== undefined) {
    const parsed = normalizeWorkerDifficulty(raw.difficulty);
    if (!parsed) {
      throw new Error(
        `Task "${id}": invalid difficulty "${String(raw.difficulty)}" (expected one of ${VALID_WORKER_DIFFICULTIES.join(", ")})`,
      );
    }
    normalizedDifficulty = parsed;
  }
  if (raw.risk !== undefined && !isValidTaskRisk(raw.risk)) {
    throw new Error(
      `Task "${id}": invalid risk "${String(raw.risk)}" (expected one of ${VALID_TASK_RISKS.join(", ")})`,
    );
  }
  if (
    raw.skipPerMergeVerify !== undefined &&
    typeof raw.skipPerMergeVerify !== "boolean"
  ) {
    throw new Error(
      `Task "${id}": "skipPerMergeVerify" must be a boolean when provided`,
    );
  }

  let beforeTaskIds: string[] | undefined;
  if ("beforeTaskIds" in raw && raw.beforeTaskIds !== undefined) {
    if (!Array.isArray(raw.beforeTaskIds)) {
      throw new Error(
        `Task "${id}": "beforeTaskIds" must be an array of task IDs`,
      );
    }
    for (const b of raw.beforeTaskIds) {
      if (typeof b !== "string" || b.trim().length === 0) {
        throw new Error(
          `Task "${id}": every entry in "beforeTaskIds" must be a non-empty string`,
        );
      }
    }
    beforeTaskIds = dedupeStrings(raw.beforeTaskIds.map((b) => b.trim()));
  }

  return {
    id,
    title: raw.title.trim(),
    ...(phase !== undefined ? { phase } : {}),
    description: raw.description.trim(),
    ownedPaths,
    dependsOn,
    acceptanceCriteria,
    ...(raw.complexity !== undefined ? { complexity: raw.complexity } : {}),
    ...(normalizedDifficulty !== undefined
      ? { difficulty: normalizedDifficulty }
      : {}),
    ...(raw.risk !== undefined ? { risk: raw.risk } : {}),
    ...(raw.skipPerMergeVerify ? { skipPerMergeVerify: true } : {}),
    ...(beforeTaskIds && beforeTaskIds.length > 0 ? { beforeTaskIds } : {}),
  };
}

export function formatConcurrentConflictsError(
  conflicts: readonly ConcurrentOwnedPathConflict[],
): string {
  const details = conflicts
    .map((c) => {
      const pairs = c.overlappingPatterns
        .map((p) => `"${p.patternA}" <-> "${p.patternB}"`)
        .join(", ");
      return `("${c.taskA}" vs "${c.taskB}": ${pairs})`;
    })
    .join("; ");
  return `Concurrent ownedPaths overlap detected between tasks without a transitive dependency edge: ${details}. Either make ownedPaths disjoint or add an explicit dependsOn ordering edge.`;
}

export function validateIntermediateSkipPerMergeVerify(
  tasksToCheck: readonly Pick<NormalizedPlanTask, "id" | "skipPerMergeVerify">[],
  allTasks: readonly {
    id: string;
    dependsOn: readonly string[];
    status?: TaskStatus;
  }[],
): void {
  const hasDownstreamDependent = new Set<string>();
  for (const t of allTasks) {
    if (t.status === "skipped") continue;
    for (const dep of t.dependsOn) {
      hasDownstreamDependent.add(dep);
    }
  }
  for (const t of tasksToCheck) {
    if (t.skipPerMergeVerify && !hasDownstreamDependent.has(t.id)) {
      throw new Error(
        `Task "${t.id}" sets skipPerMergeVerify: true, which is only permitted on intermediate tasks that have at least one downstream dependent task in the DAG.`,
      );
    }
  }
}

function normalizeTextForAdditiveCheck(text: string): string {
  const normalized = text.replace(/\r\n/g, "\n");
  return normalized.endsWith("\n") ? normalized : `${normalized}\n`;
}

/**
 * Classifies a contract edit via unified diff: returns `true` if any existing
 * line is removed or modified (`-` line inside a diff hunk), or `false` if the
 * change is strictly additive (zero removed `-` lines).
 */
export function hasRemovedDiffLines(
  oldContracts: string,
  newContracts: string,
): boolean {
  const diff = computeUnifiedDiff(
    normalizeTextForAdditiveCheck(oldContracts),
    normalizeTextForAdditiveCheck(newContracts),
    { contextLines: 0 },
  );
  if (!diff) return false;
  let inHunk = false;
  for (const line of diff.split("\n")) {
    if (line.startsWith("@@ ")) {
      inHunk = true;
      continue;
    }
    if (!inHunk) continue;
    if (line.startsWith("-")) {
      return true;
    }
  }
  return false;
}

function collectNonTerminalAncestors(
  taskId: string,
  taskMap: ReadonlyMap<string, { id: string; dependsOn: readonly string[]; status: TaskStatus }>,
): Set<string> {
  const visited = new Set<string>();
  const stack = [...(taskMap.get(taskId)?.dependsOn ?? [])];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (cur === taskId || visited.has(cur)) continue;
    visited.add(cur);
    const node = taskMap.get(cur);
    if (node) {
      for (const dep of node.dependsOn) {
        if (!visited.has(dep)) stack.push(dep);
      }
    }
  }
  const nonTerminal = new Set<string>();
  for (const id of visited) {
    const node = taskMap.get(id);
    if (node && node.status !== "integrated" && node.status !== "skipped") {
      nonTerminal.add(id);
    }
  }
  return nonTerminal;
}

interface SimulatedTask {
  id: string;
  title: string;
  phase?: string;
  description: string;
  dependsOn: string[];
  ownedPaths: string[];
  acceptanceCriteria: string[];
  complexity?: TaskComplexity;
  difficulty?: WorkerDifficulty;
  risk?: TaskRisk;
  skipPerMergeVerify?: boolean;
  status: TaskStatus;
  leaseHeld: boolean;
  isNew?: boolean;
}

export async function mutateDagImpl(
  host: ControllerHost,
  mutation: MutateDagInput,
): Promise<MutateDagResult> {
  const hasAnyOp =
    mutation.amendContracts !== undefined ||
    (mutation.addTasks !== undefined && mutation.addTasks.length > 0) ||
    (mutation.updateTasks !== undefined && mutation.updateTasks.length > 0) ||
    (mutation.steerTasks !== undefined && mutation.steerTasks.length > 0) ||
    (mutation.retryTasks !== undefined && mutation.retryTasks.length > 0) ||
    (mutation.skipTaskIds !== undefined && mutation.skipTaskIds.length > 0) ||
    (mutation.approveProposals !== undefined &&
      mutation.approveProposals.length > 0) ||
    (mutation.rejectProposals !== undefined &&
      mutation.rejectProposals.length > 0) ||
    mutation.resume === true;

  if (!hasAnyOp) {
    throw new Error(
      "mutateDag requires at least one operation (amendContracts, addTasks, updateTasks, steerTasks, retryTasks, skipTaskIds, approveProposals, rejectProposals, or resume).",
    );
  }

  let finalVerifyRunIdsToStop: string[] = [];
  const postCommitWorktreeOps: Array<{
    taskId: string;
    runnerRunId?: string;
    rollbackSha: string;
  }> = [];
  let resolvedSteerTasks: Array<{ taskId: string; message: string }> = [];

  type LockOutcome =
    | { earlyReturn: MutateDagResult }
    | {
        earlyReturn?: undefined;
        result: MutateDagResult;
        shouldScheduleTick: boolean;
      };

  const lockOutcome = await host.withLock<LockOutcome>(async () => {
    const run = host.requireRun();
    if (isRunTerminal(run.status)) {
      throw new Error(
        `Cannot mutate terminal run "${host.runId}" (${run.status}). Start a new wave with troop_dispatch or edit directly.`,
      );
    }
    if (run.contractVersion < 1) {
      throw new Error(
        `Cannot mutate DAG for run "${host.runId}" before contracts are frozen (current status: "${run.status}").`,
      );
    }

    const existingTasks = host.store.listTasks();
    const existingById = new Map(existingTasks.map((t) => [t.id, t]));
    const protectedPaths =
      host.getPinned()?.protectedPaths ??
      run.config.protectedPaths ??
      DEFAULT_PROTECTED_PATHS;
    const pathOpts: PathMatchOptions = {
      caseInsensitive: host.worktree.caseInsensitive,
    };
    const expectedIntegrationSha =
      host.getPinned()?.expectedIntegrationSha ?? run.expectedIntegrationSha;

    const isTriageablePause =
      run.status === "paused" &&
      run.pauseReason !== undefined &&
      TRIAGEABLE_PAUSE_REASONS.has(run.pauseReason);
    const triage =
      run.status === "paused" && run.pauseReason !== undefined
        ? host.computeTriageContext(run, existingTasks)
        : undefined;

    // 1. Autonomous triage guardrails (no lockout for operator-directed turns).
    if (mutation.isAutonomousTurn === true) {
      if (run.status === "paused") {
        if (!isTriageablePause) {
          return {
            earlyReturn: {
              ok: false,
              humanDecisionRequired: true,
              reason: `Run is paused on "${run.pauseReason ?? "unknown"}", which requires a human decision.`,
            },
          };
        }
        const ceiling = checkCeilingsLocked(run);
        if (ceiling) {
          return {
            earlyReturn: {
              ok: false,
              humanDecisionRequired: true,
              reason:
                ceiling === "budget_exceeded"
                  ? `Budget ceiling reached ($${run.budget.estimatedCostUsd.toFixed(4)} >= $${run.config.maxBudgetUsd}).`
                  : `Spawn ceiling reached (${run.budget.spawnsUsed} >= ${run.config.maxTotalSpawns}).`,
            },
          };
        }
        if (triage?.stagnated) {
          const reason = `Identical failure signature repeated (${triage.failureSignature?.slice(0, 12)}); stagnation breaker halted autonomous remediation.`;
          host.appendAudit({
            type: "recovery_action",
            action: "auto_remediation_stagnation_halted",
            details: reason,
          });
          return {
            earlyReturn: {
              ok: false,
              humanDecisionRequired: true,
              reason,
            },
          };
        }
        if (triage && triage.remediationsRemaining <= 0) {
          return {
            earlyReturn: {
              ok: false,
              humanDecisionRequired: true,
              reason: `Auto-remediation limit reached (${triage.remediationsUsed}/${triage.maxAutoRemediations}).`,
            },
          };
        }
        if (
          mutation.amendContracts &&
          triage &&
          triage.amendmentsRemaining <= 0
        ) {
          return {
            earlyReturn: {
              ok: false,
              humanDecisionRequired: true,
              reason: `Auto-amendment limit reached (${triage.amendmentsUsed}/${triage.maxAutoAmendments}).`,
            },
          };
        }
        if (triage?.humanDecisionRequired === true) {
          const reason =
            run.pauseReason === "contract_amendment" &&
            triage.amendmentsRemaining <= 0
              ? `Auto-amendment limit reached (${triage.amendmentsUsed}/${triage.maxAutoAmendments}); human decision required before modifying or resuming.`
              : `Triage context requires a human decision for pause reason "${run.pauseReason ?? "unknown"}".`;
          return {
            earlyReturn: {
              ok: false,
              humanDecisionRequired: true,
              reason,
            },
          };
        }
      } else if (mutation.amendContracts) {
        const amendmentsUsed = run.autoAmendmentsUsed ?? 0;
        const maxAutoAmendments = run.config.maxAutoAmendments ?? 3;
        if (amendmentsUsed >= maxAutoAmendments) {
          return {
            earlyReturn: {
              ok: false,
              humanDecisionRequired: true,
              reason: `Auto-amendment limit reached (${amendmentsUsed}/${maxAutoAmendments}).`,
            },
          };
        }
      }
    }

    // 2. Resume precondition checks.
    const shouldResume = mutation.resume === true && run.status === "paused";
    if (shouldResume) {
      if (run.pauseReason === "integrity_error") {
        throw new Error(
          `Cannot resume run "${host.runId}": integration branch diverged externally (integrity_error).`,
        );
      }
      const ceiling = checkCeilingsLocked(run);
      if (ceiling === "budget_exceeded") {
        throw new Error(
          `Budget ceiling still reached ($${run.budget.estimatedCostUsd.toFixed(4)} >= $${run.config.maxBudgetUsd}). Use resume({ maxBudgetUsd }) to raise or clear the budget cap first.`,
        );
      }
      if (ceiling === "spawn_ceiling") {
        throw new Error(
          `Spawn ceiling still reached (${run.budget.spawnsUsed} >= ${run.config.maxTotalSpawns}). Use resume({ maxTotalSpawns }) to raise or clear the spawn cap first.`,
        );
      }
    }

    // 3. Deterministic amendContracts classification & gating.
    interface AmendPlan {
      previousContracts: string;
      newContracts: string;
      summary: string;
      contractsUnifiedDiff: string;
      hasRemovedLines: boolean;
      fromVersion: number;
      toVersion: number;
      whitelistedTasks: TaskNode[];
      resetTasks: TaskNode[];
      newContractSha?: string;
    }
    let amendPlan: AmendPlan | undefined;

    if (mutation.amendContracts !== undefined) {
      const amend = mutation.amendContracts;
      if (
        typeof amend.contracts !== "string" ||
        amend.contracts.trim().length === 0
      ) {
        throw new Error("amendContracts.contracts must be a non-empty string");
      }
      if (
        typeof amend.summary !== "string" ||
        amend.summary.trim().length === 0
      ) {
        throw new Error("amendContracts.summary must be a non-empty string");
      }

      const previousContracts = verifyPinnedContractsLocked(host);
      if (amend.contracts === previousContracts) {
        throw new Error(
          "amendContracts.contracts is identical to the current contracts.md",
        );
      }

      const contractsUnifiedDiff = computeUnifiedDiff(
        previousContracts,
        amend.contracts,
      );
      const removedLines = hasRemovedDiffLines(
        previousContracts,
        amend.contracts,
      );
      const integratedTasks = existingTasks.filter(
        (t) => t.status === "integrated",
      );
      const isBreaking = removedLines && integratedTasks.length > 0;

      if (removedLines && host.isMergeLaneActive()) {
        throw new Error(
          "Cannot apply breaking contract amendment while a task is actively verifying in the merge lane; wait for verification to finish or pause first.",
        );
      }

      if (isBreaking && amend.allowBreaking !== true) {
        return {
          earlyReturn: {
            ok: false,
            requiresConfirmation: true,
            humanDecisionRequired: false,
            affectedIntegratedTasks: integratedTasks.map((t) => t.id),
            contractsUnifiedDiff,
          },
        };
      }

      const fromVersion = run.contractVersion;
      const toVersion = fromVersion + 1;
      let whitelistedTasks: TaskNode[] = [];
      let resetTasks: TaskNode[] = [];

      if (!removedLines) {
        // Strictly additive: never invalidates already-integrated tasks;
        // bumps activeContractVersion on unaffected in-flight tasks.
        whitelistedTasks = existingTasks.filter(
          (t) =>
            t.status === "running" ||
            t.status === "queued_for_merge" ||
            t.status === "verifying" ||
            (t.status === "ready" && t.leaseHeld),
        );
      } else {
        const inFlight = existingTasks.filter(
          (t) =>
            t.status === "running" ||
            t.status === "queued_for_merge" ||
            (t.status === "ready" && t.leaseHeld),
        );
        const inFlightIds = new Set(inFlight.map((t) => t.id));
        const whitelistSet = new Set<string>();
        if (amend.whitelistedTaskIds !== undefined) {
          for (const rawId of amend.whitelistedTaskIds) {
            const lookup = resolveTaskByRef(existingTasks, rawId);
            if (!lookup.ok) {
              throw new Error(
                `amendContracts.whitelistedTaskIds: ${lookup.error}`,
              );
            }
            if (!inFlightIds.has(lookup.task.id)) {
              throw new Error(
                `Cannot whitelist "${lookup.task.id}": task is not in-flight (status: "${lookup.task.status}"${lookup.task.leaseHeld ? ", leaseHeld" : ""})`,
              );
            }
            whitelistSet.add(lookup.task.id);
          }
        }
        for (const t of inFlight) {
          if (whitelistSet.has(t.id)) {
            whitelistedTasks.push(t);
          } else {
            resetTasks.push(t);
          }
        }
      }

      amendPlan = {
        previousContracts,
        newContracts: amend.contracts,
        summary: amend.summary.trim(),
        contractsUnifiedDiff,
        hasRemovedLines: removedLines,
        fromVersion,
        toVersion,
        whitelistedTasks,
        resetTasks,
      };
    }

    // 4. Build simulated post-mutation DAG for complete pre-validation before any write.
    const simulatedMap = new Map<string, SimulatedTask>();
    for (const t of existingTasks) {
      simulatedMap.set(t.id, {
        id: t.id,
        title: t.title,
        phase: t.phase,
        description: t.description,
        dependsOn: [...t.dependsOn],
        ownedPaths: [...t.ownedPaths],
        acceptanceCriteria: [...t.acceptanceCriteria],
        complexity: t.complexity,
        difficulty: t.difficulty,
        risk: t.risk,
        skipPerMergeVerify: t.skipPerMergeVerify,
        status: t.status,
        leaseHeld: t.leaseHeld,
      });
    }

    if (amendPlan) {
      for (const resetTask of amendPlan.resetTasks) {
        const sim = simulatedMap.get(resetTask.id);
        if (sim) {
          sim.status = "ready";
          sim.leaseHeld = false;
        }
      }
    }

    const resolveExisting = (rawRef: string, context: string): TaskNode => {
      const lookup = resolveTaskByRef(existingTasks, rawRef);
      if (!lookup.ok) {
        throw new Error(`${context}: ${lookup.error}`);
      }
      return lookup.task;
    };

    // 4a. Validate skipTaskIds.
    const skipIdSet = new Set<string>();
    const resolvedSkips: Array<{ task: TaskNode; unblockDependents: boolean }> =
      [];
    for (const item of mutation.skipTaskIds ?? []) {
      const task = resolveExisting(item.taskId, "skipTaskIds");
      if (skipIdSet.has(task.id)) {
        throw new Error(`Duplicate task "${task.id}" in skipTaskIds`);
      }
      const allowed =
        task.status === "pending" ||
        task.status === "ready" ||
        task.status === "blocked" ||
        task.status === "failed" ||
        (task.status === "queued_for_merge" && run.status === "paused");
      if (!allowed) {
        throw new Error(
          `Cannot skip task "${task.id}" in status "${task.status}" (run status: "${run.status}")`,
        );
      }
      skipIdSet.add(task.id);
      resolvedSkips.push({
        task,
        unblockDependents: Boolean(item.unblockDependents),
      });
      const sim = simulatedMap.get(task.id)!;
      sim.status = "skipped";
      sim.leaseHeld = false;
    }

    // 4b. Validate retryTasks.
    const retryIdSet = new Set<string>();
    interface ResolvedRetry {
      task: TaskNode;
      hint?: string;
      ownedPaths?: string[];
      targetSha: string;
      staleContract: boolean;
      latestAttemptNum: number;
    }
    const resolvedRetries: ResolvedRetry[] = [];
    const targetContractVersion = amendPlan?.toVersion ?? run.contractVersion;

    for (const item of mutation.retryTasks ?? []) {
      const task = resolveExisting(item.taskId, "retryTasks");
      if (retryIdSet.has(task.id)) {
        throw new Error(`Duplicate task "${task.id}" in retryTasks`);
      }
      if (skipIdSet.has(task.id)) {
        throw new Error(
          `Task "${task.id}" cannot appear in both skipTaskIds and retryTasks`,
        );
      }
      const allowed =
        task.status === "failed" ||
        (task.status === "queued_for_merge" && run.status === "paused");
      if (!allowed) {
        throw new Error(
          `Cannot retry task "${task.id}" in status "${task.status}" (run status: "${run.status}")`,
        );
      }

      let nextOwnedPaths: string[] | undefined;
      if (item.ownedPaths !== undefined) {
        const deduped = dedupeStrings(item.ownedPaths);
        const pathCheck = validateOwnedPaths(deduped, protectedPaths, pathOpts);
        if (!pathCheck.valid) {
          throw new Error(
            `retryTasks "${task.id}" invalid ownedPaths: ${pathCheck.errors.join("; ")}`,
          );
        }
        nextOwnedPaths = deduped;
      }

      const trimmedHint = item.hint?.trim();
      const latestAttempt =
        task.attempts.length > 0
          ? task.attempts[task.attempts.length - 1]
          : undefined;
      const latestAttemptNum = latestAttempt?.attempt ?? 0;
      const staleContract =
        (task.activeContractVersion ?? 0) < targetContractVersion;
      const wasRebaseConflict = latestAttempt?.outcome === "rebase_conflict";
      const targetSha =
        staleContract || wasRebaseConflict
          ? expectedIntegrationSha
          : (task.attemptBaseSha ?? expectedIntegrationSha);

      retryIdSet.add(task.id);
      resolvedRetries.push({
        task,
        ...(trimmedHint ? { hint: trimmedHint } : {}),
        ...(nextOwnedPaths ? { ownedPaths: nextOwnedPaths } : {}),
        targetSha,
        staleContract,
        latestAttemptNum,
      });

      const sim = simulatedMap.get(task.id)!;
      sim.status = "ready";
      if (nextOwnedPaths) {
        sim.ownedPaths = [...nextOwnedPaths];
      }
      sim.leaseHeld =
        task.status === "queued_for_merge" && !staleContract
          ? task.leaseHeld
          : false;
    }

    // 4c. Validate addTasks (including intra-batch dependsOn and beforeTaskIds).
    const normalizedAddTasks: NormalizedPlanTask[] = [];
    const addedIdSet = new Set<string>();
    for (let i = 0; i < (mutation.addTasks?.length ?? 0); i++) {
      const rawTask = mutation.addTasks![i];
      const norm = validatePlanTaskInput(rawTask, `addTasks[${i}]`);
      if (existingById.has(norm.id) || addedIdSet.has(norm.id)) {
        throw new Error(`Cannot add task "${norm.id}": task ID already exists`);
      }
      if (isTriageablePause && norm.skipPerMergeVerify) {
        throw new Error(
          `Task "${norm.id}": skipPerMergeVerify: true is forbidden on tasks added while paused on a failure/remediation ("${run.pauseReason}")`,
        );
      }
      const pathCheck = validateOwnedPaths(
        norm.ownedPaths,
        protectedPaths,
        pathOpts,
      );
      if (!pathCheck.valid) {
        throw new Error(
          `addTasks "${norm.id}": ${pathCheck.errors.join("; ")}`,
        );
      }
      addedIdSet.add(norm.id);
      normalizedAddTasks.push(norm);
      simulatedMap.set(norm.id, {
        id: norm.id,
        title: norm.title,
        phase: norm.phase,
        description: norm.description,
        dependsOn: [...norm.dependsOn],
        ownedPaths: [...norm.ownedPaths],
        acceptanceCriteria: [...norm.acceptanceCriteria],
        complexity: norm.complexity,
        difficulty: norm.difficulty,
        risk: norm.risk,
        skipPerMergeVerify: norm.skipPerMergeVerify,
        status: "pending",
        leaseHeld: false,
        isNew: true,
      });
    }

    // Apply beforeTaskIds edges & enforce lease-deadlock / status guards.
    const beforeEdgesToPersist: Array<{ targetTaskId: string; newTaskId: string }> =
      [];
    for (const norm of normalizedAddTasks) {
      for (const rawBeforeId of norm.beforeTaskIds ?? []) {
        const targetSim = simulatedMap.get(rawBeforeId);
        if (!targetSim) {
          throw new Error(
            `addTasks "${norm.id}": cannot splice before unknown task "${rawBeforeId}"`,
          );
        }
        if (targetSim.id === norm.id) {
          throw new Error(
            `addTasks "${norm.id}": cannot specify itself in beforeTaskIds`,
          );
        }
        if (
          targetSim.status === "integrated" ||
          targetSim.status === "skipped" ||
          targetSim.status === "failed" ||
          targetSim.status === "running" ||
          targetSim.status === "verifying"
        ) {
          throw new Error(
            `addTasks "${norm.id}": cannot splice before task "${targetSim.id}" in status "${targetSim.status}"`,
          );
        }
        if (
          targetSim.leaseHeld &&
          ownedPathSetsOverlap(norm.ownedPaths, targetSim.ownedPaths, pathOpts)
        ) {
          throw new Error(
            `addTasks "${norm.id}": cannot splice before leased task "${targetSim.id}" with overlapping ownedPaths (would deadlock "${targetSim.id}"'s merge wait against "${norm.id}"'s lease)`,
          );
        }
        if (!targetSim.dependsOn.includes(norm.id)) {
          targetSim.dependsOn.push(norm.id);
        }
        if (!targetSim.isNew) {
          beforeEdgesToPersist.push({
            targetTaskId: targetSim.id,
            newTaskId: norm.id,
          });
        }
      }
    }

    // 4d. Validate updateTasks: allow full edits on queued/failed tasks, and
    //     gracefully convert non-structural guidance edits on in-flight
    //     (running, queued_for_merge, verifying, leased ready) tasks into
    //     steering instead of hard-rejecting them.
    const updateIdSet = new Set<string>();
    const resolvedUpdates: Array<{
      taskId: string;
      patch: UpdateTaskPatch;
    }> = [];
    const autoSteerFromUpdates: Array<{ taskId: string; message: string }> = [];

    for (const item of mutation.updateTasks ?? []) {
      const task = resolveExisting(item.taskId, "updateTasks");
      if (updateIdSet.has(task.id)) {
        throw new Error(`Duplicate task "${task.id}" in updateTasks`);
      }
      if (skipIdSet.has(task.id)) {
        throw new Error(
          `Task "${task.id}" cannot appear in both skipTaskIds and updateTasks`,
        );
      }

      const isInFlightOrLeased =
        IN_FLIGHT_STEERABLE_UPDATE_STATUSES.has(task.status) ||
        (task.status === "ready" && task.leaseHeld);
      const isTerminalTask =
        task.status === "integrated" || task.status === "skipped";

      if (isTerminalTask) {
        throw new Error(
          `Cannot edit task "${task.id}" via updateTasks in status "${task.status}". Use addTasks to add a follow-up task.`,
        );
      }

      if (!MUTABLE_UPDATE_STATUSES.has(task.status) && !isInFlightOrLeased) {
        throw new Error(
          `Cannot edit task "${task.id}" via updateTasks in status "${task.status}".`,
        );
      }

      if (
        isInFlightOrLeased &&
        (item.ownedPaths !== undefined ||
          item.dependsOn !== undefined ||
          item.addDependsOn !== undefined)
      ) {
        throw new Error(
          `Cannot change ownedPaths or dependsOn on task "${task.id}" in status "${task.status}"${task.leaseHeld ? " (lease held)" : ""}. Use steerTasks for guidance or addTasks for follow-up work.`,
        );
      }

      const sim = simulatedMap.get(task.id)!;
      const patch: UpdateTaskPatch = {};
      let hasField = false;
      const steerParts: string[] = [];

      if (item.title !== undefined) {
        if (typeof item.title !== "string" || item.title.trim().length === 0) {
          throw new Error(`updateTasks "${task.id}": title must be non-empty`);
        }
        patch.title = item.title.trim();
        sim.title = patch.title;
        hasField = true;
      }

      if ("phase" in item && item.phase !== undefined) {
        if (item.phase !== null && typeof item.phase !== "string") {
          throw new Error(
            `updateTasks "${task.id}": phase must be a string or null`,
          );
        }
        const normalizedPhase =
          item.phase === null ? null : item.phase.trim() || null;
        patch.phase = normalizedPhase;
        sim.phase = normalizedPhase ?? undefined;
        hasField = true;
      }

      if (
        item.description !== undefined ||
        item.appendDescription !== undefined
      ) {
        let nextDesc = sim.description;
        if (item.description !== undefined) {
          if (
            typeof item.description !== "string" ||
            item.description.trim().length === 0
          ) {
            throw new Error(
              `updateTasks "${task.id}": description must be non-empty`,
            );
          }
          nextDesc = item.description.trim();
          steerParts.push(`Updated task instructions: ${nextDesc}`);
        }
        if (item.appendDescription !== undefined) {
          if (
            typeof item.appendDescription !== "string" ||
            item.appendDescription.trim().length === 0
          ) {
            throw new Error(
              `updateTasks "${task.id}": appendDescription must be non-empty`,
            );
          }
          const extra = item.appendDescription.trim();
          nextDesc = `${nextDesc}\n\n${extra}`;
          steerParts.push(extra);
        }
        patch.description = nextDesc;
        sim.description = nextDesc;
        hasField = true;
      }

      if (item.ownedPaths !== undefined) {
        if (
          retryIdSet.has(task.id) &&
          resolvedRetries.find((r) => r.task.id === task.id)?.ownedPaths !==
            undefined
        ) {
          throw new Error(
            `Task "${task.id}" specifies ownedPaths in both updateTasks and retryTasks`,
          );
        }
        const deduped = dedupeStrings(item.ownedPaths);
        const pathCheck = validateOwnedPaths(deduped, protectedPaths, pathOpts);
        if (!pathCheck.valid) {
          throw new Error(
            `updateTasks "${task.id}" invalid ownedPaths: ${pathCheck.errors.join("; ")}`,
          );
        }
        patch.ownedPaths = deduped;
        sim.ownedPaths = [...deduped];
        hasField = true;
      }

      if (item.dependsOn !== undefined || item.addDependsOn !== undefined) {
        let nextDeps = [...sim.dependsOn];
        if (item.dependsOn !== undefined) {
          if (!Array.isArray(item.dependsOn)) {
            throw new Error(
              `updateTasks "${task.id}": dependsOn must be an array`,
            );
          }
          nextDeps = dedupeStrings(item.dependsOn.map((d) => d.trim()));
          // Preserve any beforeTaskIds edges added to this task in the same call.
          for (const edge of beforeEdgesToPersist) {
            if (edge.targetTaskId === task.id && !nextDeps.includes(edge.newTaskId)) {
              nextDeps.push(edge.newTaskId);
            }
          }
        }
        if (item.addDependsOn !== undefined) {
          if (!Array.isArray(item.addDependsOn)) {
            throw new Error(
              `updateTasks "${task.id}": addDependsOn must be an array`,
            );
          }
          nextDeps = dedupeStrings([
            ...nextDeps,
            ...item.addDependsOn.map((d) => d.trim()),
          ]);
        }
        patch.dependsOn = nextDeps;
        sim.dependsOn = [...nextDeps];
        hasField = true;
      }

      if (
        item.acceptanceCriteria !== undefined ||
        item.appendAcceptanceCriteria !== undefined
      ) {
        let nextCrit = [...sim.acceptanceCriteria];
        if (item.acceptanceCriteria !== undefined) {
          if (
            !Array.isArray(item.acceptanceCriteria) ||
            item.acceptanceCriteria.length === 0 ||
            item.acceptanceCriteria.some(
              (c) => typeof c !== "string" || c.trim().length === 0,
            )
          ) {
            throw new Error(
              `updateTasks "${task.id}": acceptanceCriteria must be a non-empty array of non-empty strings`,
            );
          }
          nextCrit = item.acceptanceCriteria.map((c) => c.trim());
          steerParts.push(
            `Updated acceptance criteria: ${nextCrit.join("; ")}`,
          );
        }
        if (item.appendAcceptanceCriteria !== undefined) {
          if (
            !Array.isArray(item.appendAcceptanceCriteria) ||
            item.appendAcceptanceCriteria.length === 0 ||
            item.appendAcceptanceCriteria.some(
              (c) => typeof c !== "string" || c.trim().length === 0,
            )
          ) {
            throw new Error(
              `updateTasks "${task.id}": appendAcceptanceCriteria must be a non-empty array of non-empty strings`,
            );
          }
          const added = item.appendAcceptanceCriteria.map((c) => c.trim());
          nextCrit = [...nextCrit, ...added];
          steerParts.push(`Additional acceptance criteria: ${added.join("; ")}`);
        }
        patch.acceptanceCriteria = nextCrit;
        sim.acceptanceCriteria = [...nextCrit];
        hasField = true;
      }

      if (item.complexity !== undefined) {
        if (!isValidTaskComplexity(item.complexity)) {
          throw new Error(
            `updateTasks "${task.id}": invalid complexity "${String(item.complexity)}"`,
          );
        }
        patch.complexity = item.complexity;
        sim.complexity = item.complexity;
        hasField = true;
      }

      if (item.difficulty !== undefined) {
        const parsedDiff = isValidWorkerDifficulty(item.difficulty)
          ? item.difficulty
          : normalizeWorkerDifficulty(item.difficulty);
        if (!parsedDiff) {
          throw new Error(
            `updateTasks "${task.id}": invalid difficulty "${String(item.difficulty)}"`,
          );
        }
        patch.difficulty = parsedDiff;
        sim.difficulty = parsedDiff;
        hasField = true;
      }

      if (item.risk !== undefined) {
        if (!isValidTaskRisk(item.risk)) {
          throw new Error(
            `updateTasks "${task.id}": invalid risk "${String(item.risk)}"`,
          );
        }
        patch.risk = item.risk;
        sim.risk = item.risk;
        hasField = true;
      }

      if (!hasField) {
        throw new Error(
          `updateTasks "${task.id}": at least one mutable field must be provided`,
        );
      }

      updateIdSet.add(task.id);
      resolvedUpdates.push({ taskId: task.id, patch });
      if (isInFlightOrLeased && steerParts.length > 0) {
        autoSteerFromUpdates.push({
          taskId: task.id,
          message: steerParts.join("\n"),
        });
      }
    }

    // 4e. Validate rejectProposals & approveProposals.
    const proposalSeen = new Set<string>();
    const resolvedRejects: Array<{ proposalId: string; reason: string }> = [];
    for (const item of mutation.rejectProposals ?? []) {
      if (proposalSeen.has(item.proposalId)) {
        throw new Error(`Duplicate proposal "${item.proposalId}" in mutation`);
      }
      const prop = host.store.getProposal(item.proposalId);
      if (!prop) {
        throw new Error(`Unknown proposal "${item.proposalId}"`);
      }
      if (prop.status !== "pending") {
        throw new Error(
          `Proposal "${item.proposalId}" is "${prop.status}" (only pending proposals can be rejected)`,
        );
      }
      proposalSeen.add(item.proposalId);
      resolvedRejects.push({
        proposalId: prop.id,
        reason: item.reason?.trim() || "Rejected via mutateDag",
      });
    }

    const resolvedApprovals: Array<{
      proposal: ProposedTask;
      dependsOn?: string[];
      blocks?: string[];
      ownedPaths?: string[];
    }> = [];
    let simApprovedCount = host.store.countApprovedProposals();

    for (const item of mutation.approveProposals ?? []) {
      if (proposalSeen.has(item.proposalId)) {
        throw new Error(
          `Duplicate or conflicting proposal "${item.proposalId}" in mutation`,
        );
      }
      const prop = host.store.getProposal(item.proposalId);
      if (!prop) {
        throw new Error(`Unknown proposal "${item.proposalId}"`);
      }
      if (prop.status !== "pending") {
        throw new Error(
          `Proposal "${item.proposalId}" is "${prop.status}" (only pending proposals can be approved)`,
        );
      }
      const proposer = existingById.get(prop.proposedByTaskId);
      if (!proposer || proposer.status !== "integrated") {
        throw new Error(
          `Proposal "${prop.id}" cannot be approved until proposing task "${prop.proposedByTaskId}" is integrated`,
        );
      }

      // Simulate proposal admission against current simulatedMap.
      const simTaskNodes: TaskNode[] = [...simulatedMap.values()].map((s) => ({
        id: s.id,
        title: s.title,
        phase: s.phase,
        description: s.description,
        dependsOn: [...s.dependsOn],
        ownedPaths: [...s.ownedPaths],
        acceptanceCriteria: [...s.acceptanceCriteria],
        leaseHeld: s.leaseHeld,
        status: s.status,
        proposalDepth: existingById.get(s.id)?.proposalDepth ?? 0,
        attempts: [],
      }));

      const stage1 = validateProposalStage1(prop, simTaskNodes, {
        protectedPaths: [...protectedPaths],
        maxProposalDepth: run.config.maxProposalDepth,
        maxProposedTasksPerRun: run.config.maxProposedTasksPerRun,
        approvedCount: simApprovedCount,
        proposerDepth: proposer.proposalDepth ?? 0,
        overrideDependsOn: item.dependsOn,
        overrideBlocks: item.blocks,
        overrideOwnedPaths: item.ownedPaths,
        caseInsensitive: host.worktree.caseInsensitive,
      });
      if (!stage1.valid) {
        throw new Error(
          `Cannot admit proposal "${prop.id}": ${stage1.errors.join("; ")}`,
        );
      }
      if (stage1.nonSpliceableBlocks.length > 0) {
        const details = stage1.nonSpliceableBlocks
          .map(
            (b) =>
              `${b.taskId} (${b.status}${b.leaseHeld ? ", leased" : ""})`,
          )
          .join(", ");
        throw new Error(
          `Cannot splice proposal "${prop.id}" before non-spliceable target(s): ${details}`,
        );
      }

      const allocatedId = allocateProposalTaskId(simTaskNodes);
      simulatedMap.set(allocatedId, {
        id: allocatedId,
        title: prop.title,
        description: prop.description,
        dependsOn: [...stage1.dependsOn],
        ownedPaths: [...stage1.ownedPaths],
        acceptanceCriteria: [...prop.acceptanceCriteria],
        status: "pending",
        leaseHeld: false,
        isNew: true,
      });
      for (const blockId of stage1.spliceableBlocks) {
        const target = simulatedMap.get(blockId);
        if (target && !target.dependsOn.includes(allocatedId)) {
          target.dependsOn.push(allocatedId);
        }
      }

      simApprovedCount++;
      proposalSeen.add(prop.id);
      resolvedApprovals.push({
        proposal: prop,
        dependsOn: item.dependsOn,
        blocks: item.blocks,
        ownedPaths: item.ownedPaths,
      });
    }

    // 4f. Validate steerTasks (executed post-commit outside SQLite tx).
    const steerPlan: Array<{ taskId: string; message: string }> = [
      ...autoSteerFromUpdates,
    ];
    for (const item of mutation.steerTasks ?? []) {
      const trimmed = item.message?.trim() ?? "";
      if (!trimmed) {
        throw new Error(
          `steerTasks "${item.taskId}": message must be a non-empty string`,
        );
      }
      // Resolve against simulatedMap (so newly added tasks can also be targeted if needed).
      const lookupList = [...simulatedMap.values()];
      const lookup = resolveTaskByRef(lookupList, item.taskId);
      if (!lookup.ok) {
        throw new Error(`steerTasks: ${lookup.error}`);
      }
      const sim = lookup.task;
      if (!STEERABLE_STATUSES.has(sim.status)) {
        throw new Error(
          `Cannot steer task "${sim.id}" in status "${sim.status}"`,
        );
      }
      steerPlan.push({ taskId: sim.id, message: trimmed });
    }
    resolvedSteerTasks = steerPlan;

    // 5. Full-graph post-mutation validation (acyclicity, protectedPaths, concurrent overlaps,
    //    intermediate skipPerMergeVerify, and transitive lease deadlock guard).
    const simulatedList = [...simulatedMap.values()];
    const dagCheck = validateDag(simulatedList, protectedPaths, pathOpts);
    if (!dagCheck.valid) {
      throw new Error(`Invalid DAG mutation: ${dagCheck.errors.join("; ")}`);
    }

    const conflicts = findConcurrentOwnedPathConflicts(simulatedList, pathOpts);
    if (conflicts.length > 0) {
      throw new Error(formatConcurrentConflictsError(conflicts));
    }

    validateIntermediateSkipPerMergeVerify(
      simulatedList.filter(
        (t) =>
          t.skipPerMergeVerify &&
          t.status !== "integrated" &&
          t.status !== "skipped",
      ),
      simulatedList,
    );

    // Transitive lease-deadlock guard: no leased task Q may depend (directly or
    // transitively) on a non-terminal task whose ownedPaths overlap Q's ownedPaths.
    for (const q of simulatedList) {
      if (!q.leaseHeld) continue;
      const nonTerminalAncestors = collectNonTerminalAncestors(
        q.id,
        simulatedMap,
      );
      for (const ancId of nonTerminalAncestors) {
        const anc = simulatedMap.get(ancId);
        if (
          anc &&
          ownedPathSetsOverlap(anc.ownedPaths, q.ownedPaths, pathOpts)
        ) {
          throw new Error(
            `DAG mutation would deadlock leased task "${q.id}" against non-terminal prerequisite "${anc.id}" with overlapping ownedPaths`,
          );
        }
      }
    }

    // 6. Determine verifying_final cancel-and-requeue & read-only attempt numbers for tx.
    //    NEVER mutate worktrees, abort verify, detach workers, or revoke tokens outside
    //    store.transaction() before the SQLite transaction commits!
    const introducesOrAltersWork =
      amendPlan !== undefined ||
      normalizedAddTasks.length > 0 ||
      resolvedRetries.length > 0 ||
      resolvedApprovals.length > 0 ||
      resolvedUpdates.length > 0;
    const cancelFinalVerify =
      run.status === "verifying_final" && introducesOrAltersWork;

    const resetAttemptNumbers = new Map<string, number>();
    if (amendPlan) {
      const activeActivities = host.sessions.getActiveWorkerActivities();
      for (const resetTask of amendPlan.resetTasks) {
        const attemptNum =
          resetTask.status === "running"
            ? (activeActivities[resetTask.id]?.attempt ??
              nextAttemptNumber(resetTask))
            : nextAttemptNumber(resetTask);
        resetAttemptNumbers.set(resetTask.id, attemptNum);
      }
    }

    // 8. Persist contracts.md on disk (with rollback if SQLite transaction fails).
    let contractsWritten = false;
    if (amendPlan) {
      const written = host.store.writeContracts(amendPlan.newContracts);
      amendPlan.newContractSha = written.sha256;
      contractsWritten = true;
    }

    // Sort addTasks topologically so intra-batch dependencies are inserted cleanly.
    const topo = computeTopologicalDepths(normalizedAddTasks);
    const addById = new Map(normalizedAddTasks.map((t) => [t.id, t]));
    const orderedAddTasks = topo.topologicalOrder
      .map((id) => addById.get(id)!)
      .filter(Boolean);

    const now = nowIso();
    let txOut: {
      addedTasks: TaskNode[];
      approvedProposals: Array<{ proposalId: string; task: TaskNode }>;
      rejectedProposalIds: string[];
      whitelistedTaskIds: string[];
      resetTaskIds: string[];
      resetAttemptRecords: Array<{
        taskId: string;
        attempt: number;
        ownedPaths: string[];
        hadLease: boolean;
      }>;
      resolvedBlockersCount: number;
      updatedRun: ReturnType<ControllerHost["requireRun"]>;
    };

    try {
      txOut = host.store.transaction(() => {
        let resolvedBlockersCount = 0;
        const whitelistedTaskIds: string[] = [];
        const resetTaskIds: string[] = [];
        const resetAttemptRecords: Array<{
          taskId: string;
          attempt: number;
          ownedPaths: string[];
          hadLease: boolean;
        }> = [];

        // 8a. Contract amendment
        if (amendPlan) {
          host.store.updateRun({
            contractVersion: amendPlan.toVersion,
            contractSha256: amendPlan.newContractSha!,
          });
          resolvedBlockersCount = host.store.resolveContractBlockers();
          const amendmentNote = `Contract amended v${amendPlan.fromVersion} -> v${amendPlan.toVersion}: ${amendPlan.summary}`;
          host.store.postBlackboardEntry({
            taskId: "controller",
            kind: "decision",
            status: "committed",
            summary: amendmentNote.slice(0, 2048),
          });

          for (const task of amendPlan.whitelistedTasks) {
            host.store.updateTask(task.id, {
              activeContractVersion: amendPlan.toVersion,
            });
            whitelistedTaskIds.push(task.id);
          }

          for (const task of amendPlan.resetTasks) {
            const attemptNum =
              resetAttemptNumbers.get(task.id) ?? nextAttemptNumber(task);
            if (task.status === "running") {
              host.store.revokeAttemptTokens(task.id, attemptNum);
            }
            resetStaleContractTaskInTx(
              host.store,
              task,
              attemptNum,
              amendPlan.fromVersion,
              expectedIntegrationSha,
              amendmentNote,
              amendmentNote,
              now,
            );
            resetTaskIds.push(task.id);
            resetAttemptRecords.push({
              taskId: task.id,
              attempt: attemptNum,
              ownedPaths: [...task.ownedPaths],
              hadLease: task.leaseHeld,
            });
          }
        }

        // 8b. Skips
        for (const s of resolvedSkips) {
          const nextAttemptNum = nextAttemptNumber(s.task);
          host.store.discardAttemptBlackboard(s.task.id, nextAttemptNum, false);
          host.store.discardAttemptProposals(
            s.task.id,
            nextAttemptNum,
            "Task skipped",
          );
          host.store.setTaskRetryContext(s.task.id, null);
          if (host.store.getLastEscalatedTaskId() === s.task.id) {
            host.store.setLastEscalatedTaskId(null);
          }
          host.store.updateTask(s.task.id, {
            status: "skipped",
            leaseHeld: false,
            unblockDependentsOnSkip: s.unblockDependents,
            activeRunId: null,
            pendingSpawnRequestId: null,
            candidateCommitSha: null,
          });
        }

        // 8c. Retries
        for (const r of resolvedRetries) {
          if (r.hint) {
            host.store.appendTaskSteeringNote(r.task.id, r.hint);
          }
          if (r.task.status === "queued_for_merge") {
            const nextAttemptNum = nextAttemptNumber(r.task);
            host.store.discardAttemptBlackboard(
              r.task.id,
              nextAttemptNum,
              false,
            );
            host.store.discardAttemptProposals(
              r.task.id,
              nextAttemptNum,
              "Retried via mutateDag",
            );
          }
          if (r.staleContract) {
            host.store.setTaskRetryContext(r.task.id, {
              contractAmendedNote: `Contract amended to v${targetContractVersion}; prior attempt diagnostics cleared and worktree reset to current integration.`,
            });
          }
          if (host.store.getLastEscalatedTaskId() === r.task.id) {
            host.store.setLastEscalatedTaskId(null);
          }
          host.store.updateTask(r.task.id, {
            status: "ready",
            retryResetAttempt: r.latestAttemptNum,
            attemptBaseSha: r.targetSha,
            ...(r.ownedPaths ? { ownedPaths: r.ownedPaths } : {}),
            activeContractVersion: r.staleContract
              ? null
              : r.task.activeContractVersion,
            activeRunId: null,
            pendingSpawnRequestId: null,
            candidateCommitSha: null,
            leaseHeld:
              r.task.status === "queued_for_merge" && !r.staleContract
                ? r.task.leaseHeld
                : false,
          });
        }

        // 8d. Add tasks & wire beforeTaskIds edges
        const addedTaskIds: string[] = [];
        if (orderedAddTasks.length > 0) {
          host.store.insertTasks(
            orderedAddTasks.map((t) => ({
              id: t.id,
              title: t.title,
              phase: t.phase,
              description: t.description,
              dependsOn: [...t.dependsOn],
              ownedPaths: [...t.ownedPaths],
              acceptanceCriteria: [...t.acceptanceCriteria],
              skipPerMergeVerify: t.skipPerMergeVerify,
              skipVerifier: false,
              complexity: t.complexity,
              difficulty: t.difficulty,
              risk: t.risk,
              proposalDepth: 0,
              leaseHeld: false,
              status: "pending",
              worktreeBranch: taskBranch(host.runId, t.id),
            })),
          );
          for (const t of orderedAddTasks) {
            addedTaskIds.push(t.id);
          }

          // Wire intra-batch beforeTaskIds edges
          for (const t of orderedAddTasks) {
            for (const targetId of t.beforeTaskIds ?? []) {
              const target = host.store.getTask(targetId);
              if (!target) continue;
              const nextDeps = target.dependsOn.includes(t.id)
                ? [...target.dependsOn]
                : [...target.dependsOn, t.id];
              const targetPatch: UpdateTaskPatch = { dependsOn: nextDeps };
              if (target.status === "ready") {
                targetPatch.status = "pending";
              }
              host.store.updateTask(targetId, targetPatch);
            }
          }
        }

        // 8e. Update tasks
        for (const u of resolvedUpdates) {
          host.store.updateTask(u.taskId, u.patch);
        }

        // 8f. Reject & approve proposals
        const rejectedProposalIds: string[] = [];
        for (const rj of resolvedRejects) {
          host.store.updateProposalStatus(rj.proposalId, {
            status: "rejected",
            rejectionReason: rj.reason,
          });
          rejectedProposalIds.push(rj.proposalId);
        }

        const approvedProposals: Array<{ proposalId: string; task: TaskNode }> =
          [];
        for (const ap of resolvedApprovals) {
          const out = admitProposalInTransaction(
            host.store,
            host.runId,
            ap.proposal,
            {
              protectedPaths: [...protectedPaths],
              maxProposalDepth: run.config.maxProposalDepth,
              maxProposedTasksPerRun: run.config.maxProposedTasksPerRun,
              caseInsensitive: host.worktree.caseInsensitive,
              dependsOn: ap.dependsOn,
              blocks: ap.blocks,
              ownedPaths: ap.ownedPaths,
              requireAllBlocksSpliceable: true,
            },
          );
          approvedProposals.push({
            proposalId: out.proposal.id,
            task: host.store.getTask(out.task.id)!,
          });
        }

        // 8g. Run-level status & autonomous accounting updates
        const runPatch: UpdateRunPatch = {};
        if (cancelFinalVerify) {
          runPatch.status = "running";
          runPatch.pauseReason = null;
        } else if (shouldResume) {
          runPatch.status = "running";
          runPatch.pauseReason = null;
        }

        if (mutation.isAutonomousTurn === true) {
          if (isTriageablePause && shouldResume) {
            runPatch.autoRemediationsUsed = (run.autoRemediationsUsed ?? 0) + 1;
            if (triage?.failureSignature) {
              runPatch.lastFailureSignature = triage.failureSignature;
            }
          }
          if (amendPlan) {
            runPatch.autoAmendmentsUsed = (run.autoAmendmentsUsed ?? 0) + 1;
          }
        } else if (shouldResume) {
          // Operator-directed resume clears stagnation signature.
          runPatch.lastFailureSignature = null;
        }

        if (Object.keys(runPatch).length > 0) {
          host.store.updateRun(runPatch);
        }

        host.applyRecomputedStates();

        return {
          addedTasks: addedTaskIds.map((id) => host.store.getTask(id)!),
          approvedProposals,
          rejectedProposalIds,
          whitelistedTaskIds,
          resetTaskIds,
          resetAttemptRecords,
          resolvedBlockersCount,
          updatedRun: host.requireRun(),
        };
      });
    } catch (err) {
      if (contractsWritten && amendPlan) {
        try {
          host.store.writeContracts(amendPlan.previousContracts);
        } catch {
          // Best-effort restore of contracts.md on DB rollback.
        }
      }
      throw err;
    }

    // 9. Post-tx in-memory side effects (still inside withLock):
    //    abort verifying_final, detach reset running workers, and hold tasks needing
    //    post-commit worktree rollback under stoppingTaskIds before lock release.
    if (cancelFinalVerify) {
      finalVerifyRunIdsToStop = host.abortVerifyForMutation();
    }

    const worktreeOpByTaskId = new Map<
      string,
      { taskId: string; runnerRunId?: string; rollbackSha: string }
    >();
    if (amendPlan) {
      for (const resetTask of amendPlan.resetTasks) {
        if (resetTask.status === "running") {
          const detached = host.sessions.detachActiveWorkerForTask(resetTask.id);
          const runnerRunId = resetTask.activeRunId ?? detached?.runnerRunId;
          worktreeOpByTaskId.set(resetTask.id, {
            taskId: resetTask.id,
            ...(runnerRunId ? { runnerRunId } : {}),
            rollbackSha: expectedIntegrationSha,
          });
        } else {
          worktreeOpByTaskId.set(resetTask.id, {
            taskId: resetTask.id,
            rollbackSha: expectedIntegrationSha,
          });
        }
      }
    }
    for (const r of resolvedRetries) {
      const existingOp = worktreeOpByTaskId.get(r.task.id);
      worktreeOpByTaskId.set(r.task.id, {
        taskId: r.task.id,
        ...(existingOp?.runnerRunId ? { runnerRunId: existingOp.runnerRunId } : {}),
        rollbackSha: r.targetSha,
      });
    }
    for (const op of worktreeOpByTaskId.values()) {
      postCommitWorktreeOps.push(op);
    }

    // In-memory integrity pinning, lifecycle resets, and audit events.
    if (amendPlan || shouldResume || cancelFinalVerify) {
      host.pinFromStore(txOut.updatedRun, host.store.listTasks());
    } else {
      for (const task of txOut.addedTasks) {
        host.pinTaskFlags(task);
      }
      for (const ap of txOut.approvedProposals) {
        host.pinTaskFlags({
          id: ap.task.id,
          verifyCommands: undefined,
          skipPerMergeVerify: false,
          skipVerifier: false,
        });
      }
    }

    if (shouldResume) {
      host.setPendingDrainPauseReason(null);
      host.resetVerifyAbortController();
      host.clearVerifierErrorTasks();
      host.clearLastDiagnostic();
      await host.bridgeHost.install();
    }

    if (amendPlan) {
      host.appendAudit({
        type: "contract_amended",
        fromVersion: amendPlan.fromVersion,
        toVersion: amendPlan.toVersion,
        contractSha256: amendPlan.newContractSha!,
        summary: amendPlan.summary,
        addedTaskIds: txOut.addedTasks.map((t) => t.id),
        whitelistedTaskIds: txOut.whitelistedTaskIds,
        resetTaskIds: txOut.resetTaskIds,
        resolvedBlockersCount: txOut.resolvedBlockersCount,
      });
      const amendmentNote = `Contract amended v${amendPlan.fromVersion} -> v${amendPlan.toVersion}: ${amendPlan.summary}`;
      for (const rec of txOut.resetAttemptRecords) {
        host.appendAudit({
          type: "attempt_recorded",
          taskId: rec.taskId,
          attempt: rec.attempt,
          outcome: "contract_blocked",
          summary: amendmentNote,
        });
        if (rec.hadLease) {
          host.appendAudit({
            type: "lease_released",
            taskId: rec.taskId,
            ownedPaths: rec.ownedPaths,
            reason: `contract_amended_v${amendPlan.toVersion}`,
          });
        }
      }
    }

    for (const s of resolvedSkips) {
      if (s.task.leaseHeld) {
        host.appendAudit({
          type: "lease_released",
          taskId: s.task.id,
          ownedPaths: [...s.task.ownedPaths],
          reason: "skipped",
        });
      }
      host.appendAudit({
        type: "task_status_changed",
        taskId: s.task.id,
        from: s.task.status,
        to: "skipped",
        reason: s.unblockDependents
          ? "Skipped via mutateDag (unblockDependents)"
          : "Skipped via mutateDag",
      });
    }

    for (const r of resolvedRetries) {
      host.appendAudit({
        type: "task_status_changed",
        taskId: r.task.id,
        from: r.task.status,
        to: host.store.getTask(r.task.id)?.status ?? "ready",
        reason: r.hint
          ? `Retried via mutateDag with hint (reset after attempt #${r.latestAttemptNum})`
          : `Retried via mutateDag (reset after attempt #${r.latestAttemptNum})`,
      });
    }

    for (const task of txOut.addedTasks) {
      const src = addById.get(task.id);
      host.appendAudit({
        type: "task_added",
        taskId: task.id,
        title: task.title,
        ...(src?.beforeTaskIds?.[0]
          ? { beforeTaskId: src.beforeTaskIds[0] }
          : {}),
      });
    }

    for (const ap of txOut.approvedProposals) {
      host.appendAudit({
        type: "proposal_resolved",
        proposalId: ap.proposalId,
        status: "approved",
        admittedTaskId: ap.task.id,
      });
      host.appendAudit({
        type: "task_added",
        taskId: ap.task.id,
        title: ap.task.title,
      });
    }

    for (const rj of resolvedRejects) {
      host.appendAudit({
        type: "proposal_resolved",
        proposalId: rj.proposalId,
        status: "rejected",
        rejectionReason: rj.reason,
      });
    }

    if (cancelFinalVerify) {
      host.appendAudit({
        type: "run_status_changed",
        from: "verifying_final",
        to: "running",
        reason:
          "DAG mutated during verifying_final; cancelled final verification and requeued",
      });
    } else if (shouldResume) {
      host.appendAudit({
        type: "run_status_changed",
        from: "paused",
        to: "running",
        reason: mutation.isAutonomousTurn
          ? "Resumed after autonomous main-window triage mutation"
          : "Resumed via mutateDag",
      });
    }

    host.appendAudit({
      type: "dag_mutated",
      addedTaskIds: txOut.addedTasks.map((t) => t.id),
      updatedTaskIds: resolvedUpdates.map((u) => u.taskId),
      retriedTaskIds: resolvedRetries.map((r) => r.task.id),
      skippedTaskIds: resolvedSkips.map((s) => s.task.id),
      steeredTaskIds: resolvedSteerTasks.map((s) => s.taskId),
      approvedProposalIds: txOut.approvedProposals.map((a) => a.proposalId),
      rejectedProposalIds: txOut.rejectedProposalIds,
      ...(amendPlan
        ? {
            contractVersion: amendPlan.toVersion,
            contractSummary: amendPlan.summary,
          }
        : {}),
      resumed: shouldResume,
      ...(mutation.isAutonomousTurn !== undefined
        ? { isAutonomousTurn: mutation.isAutonomousTurn }
        : {}),
    });

    host.emitStateChange();

    const result: MutateDagResult = {
      ok: true,
      run: txOut.updatedRun,
      ...(amendPlan
        ? {
            contractVersion: amendPlan.toVersion,
            contractsUnifiedDiff: amendPlan.contractsUnifiedDiff,
            resetTaskIds: txOut.resetTaskIds,
            whitelistedTaskIds: txOut.whitelistedTaskIds,
            resolvedBlockersCount: txOut.resolvedBlockersCount,
          }
        : {}),
      ...(txOut.addedTasks.length > 0 ? { addedTasks: txOut.addedTasks } : {}),
      ...(resolvedUpdates.length > 0
        ? { updatedTaskIds: resolvedUpdates.map((u) => u.taskId) }
        : {}),
      ...(resolvedRetries.length > 0
        ? { retriedTaskIds: resolvedRetries.map((r) => r.task.id) }
        : {}),
      ...(resolvedSkips.length > 0
        ? { skippedTaskIds: resolvedSkips.map((s) => s.task.id) }
        : {}),
      ...(txOut.approvedProposals.length > 0
        ? {
            approvedProposals: txOut.approvedProposals.map((a) => ({
              proposalId: a.proposalId,
              taskId: a.task.id,
            })),
          }
        : {}),
      ...(txOut.rejectedProposalIds.length > 0
        ? { rejectedProposalIds: txOut.rejectedProposalIds }
        : {}),
      resumed: shouldResume,
    };

    for (const op of postCommitWorktreeOps) {
      host.markTaskStopping(op.taskId);
    }

    return {
      result,
      shouldScheduleTick: txOut.updatedRun.status === "running",
    };
  });

  if (lockOutcome.earlyReturn) {
    return lockOutcome.earlyReturn;
  }

  // 10. Post-commit side effects OUTSIDE withLock (deadlock-free!).
  const steeredResults: SteerTaskResult[] = [];
  const steerFailures: Array<{ taskId: string; error: string }> = [];
  const warnings: string[] = [];

  try {
    for (const rId of finalVerifyRunIdsToStop) {
      try {
        await host.runner.stop(rId);
      } catch {
        // Best-effort cancellation of final:verify:* runner.
      }
    }

    for (const item of postCommitWorktreeOps) {
      try {
        if (item.runnerRunId) {
          try {
            await host.runner.stop(item.runnerRunId);
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            warnings.push(
              `Failed to stop superseded worker "${item.taskId}" (${item.runnerRunId}): ${msg}`,
            );
          }
        }
        await host.worktree.rollbackWorkerWorktree(
          host.runId,
          item.taskId,
          item.rollbackSha,
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        warnings.push(
          `Failed to roll back worktree for task "${item.taskId}": ${msg}`,
        );
        host.appendAudit({
          type: "error",
          scope: "dag_mutation_post_commit",
          taskId: item.taskId,
          message: msg,
        });
      } finally {
        host.unmarkTaskStopping(item.taskId);
      }
    }

    for (const s of resolvedSteerTasks) {
      try {
        const res = await host.steerTask(s.taskId, s.message);
        steeredResults.push(res);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        steerFailures.push({ taskId: s.taskId, error: msg });
        warnings.push(`Failed to steer task "${s.taskId}": ${msg}`);
        host.appendAudit({
          type: "error",
          scope: "dag_mutation_steer",
          taskId: s.taskId,
          message: msg,
        });
      }
    }
  } finally {
    if (lockOutcome.shouldScheduleTick && !host.isClosed()) {
      host.scheduleTick();
    }
  }

  return {
    ...lockOutcome.result,
    run: host.isClosed() ? lockOutcome.result.run : host.requireRun(),
    ...(steeredResults.length > 0 ? { steeredResults } : {}),
    ...(steerFailures.length > 0 ? { steerFailures } : {}),
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}
