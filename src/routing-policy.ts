import {
  complexityToDifficulty,
  difficultyToComplexity,
  normalizeWorkerDifficulty,
} from "./config.ts";
import { patternsOverlap } from "./paths.ts";
import type { RepoMemory } from "./repo-memory.ts";
import {
  isContractPath,
  isDocsOnlyPath,
  isFileReferencedInContracts,
  isSensitivePath,
  isTestFilePath,
} from "./review-policy.ts";
import type {
  RoleModelOverride,
  RunConfig,
  TaskAttempt,
  TaskNode,
  WorkerDifficulty,
} from "./types.ts";

export interface TaskDifficultyClassificationInput {
  task: Pick<
    TaskNode,
    | "id"
    | "ownedPaths"
    | "dependsOn"
    | "acceptanceCriteria"
    | "complexity"
    | "difficulty"
    | "risk"
    | "skipPerMergeVerify"
    | "proposalDepth"
    | "steeringNotes"
  >;
  allTasks?: readonly Pick<TaskNode, "id" | "dependsOn" | "status">[];
  contractsMarkdown?: string;
  contractVersion?: number;
  repoMemory?: RepoMemory | null;
  caseInsensitive?: boolean;
}

export interface TaskDifficultyClassificationResult {
  tier: WorkerDifficulty;
  baseTier: WorkerDifficulty;
  reasons: string[];
}

export interface WorkerRoutingInput extends TaskDifficultyClassificationInput {
  config: Pick<RunConfig, "roleModels" | "workerTierModels" | "complexityModels">;
  attempts?: readonly TaskAttempt[];
  retryResetAttempt?: number;
}

export interface WorkerRoutingDecision {
  difficulty: WorkerDifficulty;
  baseDifficulty: WorkerDifficulty;
  escalatedFrom?: WorkerDifficulty;
  model?: string;
  thinking?: string;
  usedDowngradedTier: boolean;
  reasons: string[];
}

const DIFFICULTY_ORDER: readonly WorkerDifficulty[] = ["easy", "medium", "hard"];

const CORE_CONTRACT_PATH_RE =
  /(?:^|[/_.-])(?:schema|schemas|protocol|protocols|contract|contracts)(?:[/_.-]|$)/i;

const TRANSIENT_INFRA_ERROR_RE =
  /\b(?:econnreset|econnrefused|etimedout|epipe|enotfound|rate[\s_-]*limit|429|502|503|504|overloaded|temporarily unavailable|network error|socket hang up|worker spawn failed)\b/i;

function tierToRank(tier: WorkerDifficulty): 0 | 1 | 2 {
  if (tier === "easy") return 0;
  if (tier === "hard") return 2;
  return 1;
}

function rankToTier(rank: number): WorkerDifficulty {
  if (rank <= 0) return "easy";
  if (rank >= 2) return "hard";
  return "medium";
}

function isCoreContractPath(filePath: string): boolean {
  const cleaned = filePath
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\.\//, "")
    .replace(/\/?\*\*?$/, "");
  if (!cleaned || isDocsOnlyPath(cleaned) || isTestFilePath(cleaned)) {
    return false;
  }
  return CORE_CONTRACT_PATH_RE.test(cleaned);
}

function hasGlobWildcard(pattern: string): boolean {
  return /[*?[\]{}]/.test(pattern);
}

function ownedPathsOverlapAny(
  ownedPaths: readonly string[],
  targetPaths: readonly string[],
  caseInsensitive?: boolean,
): boolean {
  if (ownedPaths.length === 0 || targetPaths.length === 0) return false;
  const opts = caseInsensitive ? { caseInsensitive } : undefined;
  for (const owned of ownedPaths) {
    for (const target of targetPaths) {
      if (patternsOverlap(owned, target, opts)) {
        return true;
      }
    }
  }
  return false;
}

function specsEqual(
  a: RoleModelOverride | undefined,
  b: RoleModelOverride | undefined,
): boolean {
  return (a?.model ?? undefined) === (b?.model ?? undefined) &&
    (a?.thinking ?? undefined) === (b?.thinking ?? undefined);
}

/**
 * Resolves the effective worker model/thinking for a specific difficulty tier
 * using the graceful inheritance chain:
 *   `workerTierModels[tier]` (or legacy `complexityModels[complexity]`)
 *   -> `roleModels["troop-worker"]` (which already resolves `worker.default ?? models.default`)
 *   -> `undefined` (inherit active Pi session model & thinking).
 */
export function resolveWorkerModelForTier(
  config: Pick<RunConfig, "roleModels" | "workerTierModels" | "complexityModels">,
  tier: WorkerDifficulty,
): RoleModelOverride | undefined {
  const tierOverride = config.workerTierModels?.[tier];
  if (tierOverride?.model !== undefined) {
    return { ...tierOverride };
  }

  const base = config.roleModels?.["troop-worker"];
  const legacyComplexity = difficultyToComplexity(tier);
  const legacyOverride = config.complexityModels?.[legacyComplexity];
  if (
    legacyOverride &&
    (legacyOverride.model !== undefined || legacyOverride.thinking !== undefined)
  ) {
    const merged: RoleModelOverride = {};
    const model = legacyOverride.model ?? base?.model;
    const thinking = legacyOverride.thinking ?? base?.thinking;
    if (model !== undefined) merged.model = model;
    if (thinking !== undefined) merged.thinking = thinking;
    if (merged.model !== undefined || merged.thinking !== undefined) {
      return merged;
    }
  }

  return base ? { ...base } : undefined;
}

/**
 * Pure, deterministic task difficulty classifier combining orchestrator prior,
 * path sensitivity, scope breadth, DAG topology, and cross-run RepoMemory.
 * Never downgrades an explicit `hard` prior; promotes underestimated tasks when
 * structural risk signals fire.
 */
export function classifyTaskDifficulty(
  input: TaskDifficultyClassificationInput,
): TaskDifficultyClassificationResult {
  const { task, allTasks, contractsMarkdown, contractVersion, repoMemory } =
    input;
  const reasons: string[] = [];

  const explicitPrior = normalizeWorkerDifficulty(
    task.difficulty ?? task.complexity,
  );
  const ownedPaths = task.ownedPaths ?? [];
  const dependsOn = task.dependsOn ?? [];
  const acceptanceCriteria = task.acceptanceCriteria ?? [];

  let fanOut = 0;
  if (allTasks && allTasks.length > 0) {
    for (const other of allTasks) {
      if (other.id === task.id || other.status === "skipped") continue;
      if (other.dependsOn.includes(task.id)) {
        fanOut++;
      }
    }
  }
  const fanIn = dependsOn.length;

  const allDocsOnly =
    ownedPaths.length > 0 && ownedPaths.every((p) => isDocsOnlyPath(p));
  const allTestOrDocs =
    ownedPaths.length > 0 &&
    ownedPaths.every((p) => isDocsOnlyPath(p) || isTestFilePath(p));
  const touchesSensitive = ownedPaths.some((p) => isSensitivePath(p));
  const touchesContractPath = ownedPaths.some((p) => isContractPath(p));
  const touchesCoreContractPath = ownedPaths.some((p) => isCoreContractPath(p));
  const touchesContractReferenced = ownedPaths.some(
    (p) =>
      !isDocsOnlyPath(p) &&
      !isTestFilePath(p) &&
      isFileReferencedInContracts(p, contractsMarkdown),
  );
  const hasRecursiveProdGlob = ownedPaths.some(
    (p) => !isDocsOnlyPath(p) && !isTestFilePath(p) && p.includes("**"),
  );

  // 1. Establish starting baseline from explicit prior or structural shape.
  let rank: number;
  if (explicitPrior !== undefined) {
    rank = tierToRank(explicitPrior);
    reasons.push(`orchestrator_prior_${explicitPrior}`);
  } else if (
    (allDocsOnly || (allTestOrDocs && ownedPaths.length <= 2)) &&
    fanOut === 0 &&
    fanIn === 0
  ) {
    rank = 0;
    reasons.push(allDocsOnly ? "docs_only_scope" : "isolated_test_scope");
  } else if (
    ownedPaths.length === 1 &&
    !hasGlobWildcard(ownedPaths[0]!) &&
    fanOut === 0 &&
    fanIn === 0 &&
    acceptanceCriteria.length <= 2 &&
    !touchesSensitive &&
    !touchesContractPath &&
    !touchesContractReferenced
  ) {
    rank = 0;
    reasons.push("small_isolated_leaf");
  } else {
    rank = 1;
    reasons.push("default_medium");
  }

  const baseTier = rankToTier(rank);
  const raiseFloor = (minRank: 1 | 2, reason: string): void => {
    if (rank < minRank) {
      rank = minRank;
    }
    if (!reasons.includes(reason)) {
      reasons.push(reason);
    }
  };

  // 2. Risk & breaking refactor overrides (always promote to hard).
  if (task.risk === "high") {
    raiseFloor(2, "high_risk_task");
  }
  if (task.skipPerMergeVerify === true) {
    raiseFloor(2, "breaking_refactor_skip_verify");
  }

  // 3. Path & contract sensitivity.
  if (touchesSensitive) {
    raiseFloor(2, "sensitive_path");
  }
  if (touchesCoreContractPath) {
    raiseFloor(2, "contract_schema_path");
  } else if (touchesContractReferenced) {
    if (fanOut >= 3 || (task.risk === "medium" && explicitPrior !== "easy")) {
      raiseFloor(2, "contract_surface_high_impact");
    } else if (explicitPrior !== "easy" || task.risk !== "low") {
      raiseFloor(1, "contract_referenced_path");
    }
  } else if (touchesContractPath) {
    if (fanOut >= 3) {
      raiseFloor(2, "contract_foundation_fanout");
    } else if (explicitPrior === undefined) {
      raiseFloor(1, "contract_path");
    }
  }

  // 4. Owned-path breadth.
  if (ownedPaths.length > 8) {
    raiseFloor(2, "very_broad_owned_paths");
  } else if (ownedPaths.length > 4 || hasRecursiveProdGlob) {
    raiseFloor(1, "broad_owned_paths");
  }

  // 5. DAG topology & mid-flight signals.
  if (fanOut >= 3) {
    raiseFloor(
      touchesContractPath || touchesContractReferenced ? 2 : 1,
      "high_dag_fanout",
    );
  }
  if (fanIn >= 2) {
    raiseFloor(1, "high_dag_fanin");
  }
  if ((contractVersion ?? 1) > 1) {
    raiseFloor(1, "amended_contract");
  }
  if ((task.proposalDepth ?? 0) > 0) {
    raiseFloor(1, "proposed_followup_task");
  }
  if ((task.steeringNotes?.length ?? 0) > 0) {
    raiseFloor(1, "steered_task");
  }

  // 6. Cross-run RepoMemory signals (hot wiring files & friction lessons).
  if (repoMemory) {
    if (
      ownedPathsOverlapAny(
        ownedPaths,
        repoMemory.hotWiringFiles,
        input.caseInsensitive,
      )
    ) {
      raiseFloor(1, "repo_memory_hot_wiring");
    }

    const lessonPaths = repoMemory.recentLessons
      .filter(
        (l) =>
          (l.kind === "scope_violation" ||
            l.kind === "remediation" ||
            l.kind === "contract_amendment") &&
          Array.isArray(l.paths) &&
          l.paths.length > 0,
      )
      .flatMap((l) => l.paths ?? []);

    if (ownedPathsOverlapAny(ownedPaths, lessonPaths, input.caseInsensitive)) {
      rank = Math.min(2, rank + 1);
      reasons.push("repo_memory_friction_lesson");
    }
  }

  // Never downgrade an explicit hard prior.
  if (explicitPrior === "hard" && rank < 2) {
    rank = 2;
  }

  return {
    tier: rankToTier(rank),
    baseTier,
    reasons,
  };
}

function isSemanticWorkerError(summary: string): boolean {
  if (!summary || summary.trim().length === 0) return true;
  return !TRANSIENT_INFRA_ERROR_RE.test(summary);
}

function isStallRecycleInterrupt(summary: string): boolean {
  return /\bstalled\b/i.test(summary);
}

export function escalateDifficultyForAttempts(
  baseTier: WorkerDifficulty,
  attempts: readonly TaskAttempt[],
  config: Pick<RunConfig, "roleModels" | "workerTierModels" | "complexityModels">,
  retryResetAttempt?: number,
): {
  tier: WorkerDifficulty;
  escalatedFrom?: WorkerDifficulty;
  reasons: string[];
} {
  const resetAfter = retryResetAttempt ?? 0;
  const relevant = attempts.filter((a) => a.attempt > resetAfter);
  if (relevant.length === 0) {
    return { tier: baseTier, reasons: [] };
  }

  let currentRank: number = tierToRank(baseTier);
  let verifyCmdFailCount = 0;
  let scopeViolationCount = 0;
  const reasons: string[] = [];

  const promoteStep = (
    targetMinRank: number,
    reason: string,
    failedAttempt: TaskAttempt,
  ): void => {
    const prevTier = rankToTier(currentRank);
    if (targetMinRank <= currentRank) return;

    let nextRank = Math.min(2, targetMinRank);
    reasons.push(reason);

    // Skip-duplicate promotion: if nextRank lands on "medium" whose resolved
    // (model, thinking) is identical to what just failed, jump straight to "hard"
    // when "hard" resolves to a distinct spec.
    if (nextRank === 1) {
      const prevSpec: RoleModelOverride | undefined =
        failedAttempt.modelUsed !== undefined ||
        failedAttempt.thinkingUsed !== undefined
          ? {
              ...(failedAttempt.modelUsed !== undefined
                ? { model: failedAttempt.modelUsed }
                : {}),
              ...(failedAttempt.thinkingUsed !== undefined
                ? { thinking: failedAttempt.thinkingUsed }
                : {}),
            }
          : resolveWorkerModelForTier(config, failedAttempt.difficulty ?? prevTier);
      const mediumSpec = resolveWorkerModelForTier(config, "medium");
      const hardSpec = resolveWorkerModelForTier(config, "hard");
      if (specsEqual(mediumSpec, prevSpec) && !specsEqual(hardSpec, prevSpec)) {
        nextRank = 2;
        reasons.push("skip_duplicate_tier_spec");
      }
    }

    currentRank = nextRank;
  };

  for (const attempt of relevant) {
    switch (attempt.outcome) {
      case "verifier_rejected":
        promoteStep(currentRank + 1, "escalate_verifier_rejected", attempt);
        break;
      case "rebase_conflict":
        promoteStep(currentRank + 1, "escalate_rebase_conflict", attempt);
        break;
      case "verify_cmd_failed":
        verifyCmdFailCount += 1;
        if (verifyCmdFailCount === 1 && currentRank === 0) {
          promoteStep(1, "escalate_verify_cmd_failed", attempt);
        } else if (verifyCmdFailCount >= 2) {
          promoteStep(2, "escalate_verify_cmd_failed_repeat", attempt);
        }
        break;
      case "worker_error":
        if (isSemanticWorkerError(attempt.summary)) {
          promoteStep(currentRank + 1, "escalate_worker_error", attempt);
        }
        break;
      case "scope_violation":
        scopeViolationCount += 1;
        if (scopeViolationCount >= 2) {
          promoteStep(currentRank + 1, "escalate_scope_violation_repeat", attempt);
        }
        break;
      case "interrupted":
        if (isStallRecycleInterrupt(attempt.summary)) {
          promoteStep(currentRank + 1, "escalate_stall_recycle", attempt);
        }
        break;
      default:
        break;
    }
  }

  const finalTier = rankToTier(currentRank);
  return {
    tier: finalTier,
    ...(finalTier !== baseTier ? { escalatedFrom: baseTier } : {}),
    reasons,
  };
}

export function computeUsedDowngradedTier(
  config: Pick<RunConfig, "roleModels" | "workerTierModels" | "complexityModels">,
  effectiveTier: WorkerDifficulty | undefined,
  resolved: RoleModelOverride | undefined,
): boolean {
  if (effectiveTier !== "easy") return false;
  const hasExplicitEasyOverride =
    config.workerTierModels?.easy?.model !== undefined ||
    config.complexityModels?.low?.model !== undefined;
  if (!hasExplicitEasyOverride) return false;
  const verifierBaseline = config.roleModels?.["troop-verifier"];
  return !specsEqual(resolved, verifierBaseline);
}

/**
 * Full routing decision for a worker attempt: classifies base difficulty,
 * applies failure-driven tier escalation with duplicate-spec skipping, resolves
 * the effective model/thinking override, and determines whether the worker is
 * running on a downgraded (cheaper) tier relative to the verifier/session baseline.
 */
export function resolveWorkerRoutingForAttempt(
  input: WorkerRoutingInput,
): WorkerRoutingDecision {
  const classification = classifyTaskDifficulty(input);
  const escalation = escalateDifficultyForAttempts(
    classification.tier,
    input.attempts ?? [],
    input.config,
    input.retryResetAttempt,
  );
  const effectiveTier = escalation.tier;
  const resolved = resolveWorkerModelForTier(input.config, effectiveTier);
  const usedDowngradedTier = computeUsedDowngradedTier(
    input.config,
    effectiveTier,
    resolved,
  );

  return {
    difficulty: effectiveTier,
    baseDifficulty: classification.tier,
    ...(escalation.escalatedFrom !== undefined
      ? { escalatedFrom: escalation.escalatedFrom }
      : {}),
    ...(resolved?.model !== undefined ? { model: resolved.model } : {}),
    ...(resolved?.thinking !== undefined ? { thinking: resolved.thinking } : {}),
    usedDowngradedTier,
    reasons: [...classification.reasons, ...escalation.reasons],
  };
}

export function isHigherDifficulty(
  a: WorkerDifficulty,
  b: WorkerDifficulty,
): boolean {
  return DIFFICULTY_ORDER.indexOf(a) > DIFFICULTY_ORDER.indexOf(b);
}

export { complexityToDifficulty, difficultyToComplexity };
