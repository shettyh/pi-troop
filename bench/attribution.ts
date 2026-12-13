import type {
  BlackboardEntry,
  SwarmRun,
  TaskAttempt,
  TaskNode,
  TroopEvent,
} from "../src/types.ts";
import type {
  AdaptiveReviewMetrics,
  AttemptAttribution,
  DogfoodScenario,
  FailureAttributionSummary,
  GradeResult,
  MastFailureBucket,
} from "./types.ts";

export const MAST_FAILURE_BUCKETS: readonly MastFailureBucket[] = Object.freeze(
  [
    "scout_bad_split",
    "worker_impl_bug",
    "merge_friction",
    "verifier_false_positive",
    "infra_or_runtime",
  ],
);

export function createEmptyBucketCounts(): Record<MastFailureBucket, number> {
  return {
    scout_bad_split: 0,
    worker_impl_bug: 0,
    merge_friction: 0,
    verifier_false_positive: 0,
    infra_or_runtime: 0,
  };
}

/**
 * Classifies a single non-integrated worker attempt into a MAST-style root-cause
 * bucket using attempt outcome, verifier escalation metadata, and blackboard
 * contract blockers.
 */
export function classifyAttemptFailure(
  task: Pick<TaskNode, "id" | "ownedPaths">,
  attempt: TaskAttempt,
  blackboardEntries: readonly BlackboardEntry[] = [],
): AttemptAttribution | null {
  if (attempt.outcome === "integrated") {
    return null;
  }

  const base: Omit<AttemptAttribution, "bucket" | "reason"> = {
    taskId: task.id,
    attempt: attempt.attempt,
    outcome: attempt.outcome,
    ...(attempt.workerHeadSha ? { workerHeadSha: attempt.workerHeadSha } : {}),
    ...(attempt.verifiedIntegrationSha
      ? { verifiedIntegrationSha: attempt.verifiedIntegrationSha }
      : {}),
  };

  switch (attempt.outcome) {
    case "scope_violation":
      return {
        ...base,
        bucket: "scout_bad_split",
        reason: `Worker modified paths outside scout-drawn ownedPaths (${attempt.summary || "scope violation"})`,
      };

    case "contract_blocked":
      return {
        ...base,
        bucket: "scout_bad_split",
        reason: `Contract blocker raised on v${attempt.contractVersion} (${attempt.summary || "contract specification gap"})`,
      };

    case "rebase_conflict":
      return {
        ...base,
        bucket: "merge_friction",
        reason: `Rebase conflict during integration (${attempt.summary || "concurrent edit overlap"})`,
      };

    case "verifier_rejected": {
      const escalation = attempt.verdict?.escalation;
      if (escalation?.kind === "contract_gap") {
        return {
          ...base,
          bucket: "scout_bad_split",
          reason: `Verifier escalated contract_gap: ${escalation.summary}`,
        };
      }
      if (escalation?.kind === "upstream_bug") {
        return {
          ...base,
          bucket: "worker_impl_bug",
          reason: `Verifier escalated upstream_bug${escalation.upstreamTaskId ? ` (${escalation.upstreamTaskId})` : ""}: ${escalation.summary}`,
        };
      }
      const hasContractBlockerPost = blackboardEntries.some(
        (e) =>
          e.taskId === task.id &&
          e.attempt === attempt.attempt &&
          e.kind === "contract_blocker",
      );
      if (hasContractBlockerPost) {
        return {
          ...base,
          bucket: "scout_bad_split",
          reason: `Verifier rejected attempt with concurrent contract_blocker on v${attempt.contractVersion}`,
        };
      }
      const blockerSummary = attempt.verdict?.blockers?.[0]
        ? `${attempt.verdict.blockers[0].category}: ${attempt.verdict.blockers[0].description}`
        : attempt.summary || "verifier rejected candidate";
      return {
        ...base,
        bucket: "worker_impl_bug",
        reason: `Verifier rejected inside valid scope (${blockerSummary})`,
      };
    }

    case "verify_cmd_failed":
      return {
        ...base,
        bucket: "worker_impl_bug",
        reason: `Verification command failed inside valid scope (${attempt.summary || "verify_cmd_failed"})`,
      };

    case "worker_error":
    case "interrupted":
      return {
        ...base,
        bucket: "infra_or_runtime",
        reason: `${attempt.outcome}: ${attempt.summary || "runner or process interruption"}`,
      };
  }
}

export function buildFailureAttribution(
  tasks: readonly TaskNode[],
  blackboardEntries: readonly BlackboardEntry[] = [],
): FailureAttributionSummary {
  const byBucket = createEmptyBucketCounts();
  const attempts: AttemptAttribution[] = [];

  for (const task of tasks) {
    for (const attempt of task.attempts) {
      const classified = classifyAttemptFailure(
        task,
        attempt,
        blackboardEntries,
      );
      if (!classified) continue;
      attempts.push(classified);
      byBucket[classified.bucket]++;
    }
  }

  return {
    totalFailures: attempts.length,
    byBucket,
    attempts,
    falsePositiveChecks: 0,
    falsePositivesConfirmed: 0,
  };
}

export function extractAdaptiveReviewMetrics(
  run: SwarmRun,
  tasks: readonly TaskNode[],
  events: readonly TroopEvent[],
  opts?: { scoutRecommended?: boolean },
): AdaptiveReviewMetrics {
  let verifiersRun = 0;
  let verifiersSkipped = 0;
  let verifierPassed = 0;
  let verifierRejected = 0;
  let finalReviewRun = false;
  let finalReviewPassed: boolean | undefined;

  for (const event of events) {
    if (event.type === "verifier_verdict") {
      verifiersRun++;
      if (event.verdict.pass) verifierPassed++;
      else verifierRejected++;
    } else if (event.type === "verifier_skipped") {
      verifiersSkipped++;
    } else if (event.type === "final_verifier_verdict") {
      finalReviewRun = true;
      finalReviewPassed = event.verdict.pass;
    }
  }

  // Detect headless single-agent fast-path:
  // - scout recommended single-agent (`recommended: false`) and run executed <= 1 task
  // - or aborted with 0 tasks, or consolidated single-worker task marker.
  const singleAgentFastPath =
    (opts?.scoutRecommended === false && tasks.length <= 1) ||
    (run.status === "aborted" && tasks.length === 0) ||
    (tasks.length === 1 &&
      tasks[0]!.description.startsWith(
        "Consolidated single-worker execution for goal:",
      ));

  return {
    ...(run.config.profile ? { profile: run.config.profile } : {}),
    ...(run.config.verifierPolicy
      ? { verifierPolicy: run.config.verifierPolicy }
      : {}),
    ...(run.config.finalAdversarialReview !== undefined
      ? { finalAdversarialReview: run.config.finalAdversarialReview }
      : {}),
    verifiersRun,
    verifiersSkipped,
    verifierPassed,
    verifierRejected,
    finalReviewRun,
    ...(finalReviewPassed !== undefined ? { finalReviewPassed } : {}),
    autoRemediationsUsed: run.autoRemediationsUsed ?? 0,
    autoAmendmentsUsed: run.autoAmendmentsUsed ?? 0,
    singleAgentFastPath,
  };
}

export type GradeRefFn = (
  scenario: DogfoodScenario,
  repoRoot: string,
  ref: string,
) => Promise<GradeResult>;

/**
 * Optionally inspects every `verifier_rejected` attempt that recorded a candidate
 * commit SHA (`verifiedIntegrationSha` preferred over `workerHeadSha` because it
 * contains the rebased full tree) and grades it against the scenario's hidden
 * acceptance tests. If hidden tests PASS on a verifier-rejected commit, reclassifies
 * the failure from `worker_impl_bug` to `verifier_false_positive`.
 */
export async function detectVerifierFalsePositives(
  scenario: DogfoodScenario,
  repoRoot: string,
  attribution: FailureAttributionSummary,
  gradeRef: GradeRefFn,
): Promise<FailureAttributionSummary> {
  const byBucket = createEmptyBucketCounts();
  const updatedAttempts: AttemptAttribution[] = [];
  let falsePositiveChecks = attribution.falsePositiveChecks;
  let falsePositivesConfirmed = attribution.falsePositivesConfirmed;

  for (const item of attribution.attempts) {
    let next: AttemptAttribution = { ...item };
    const candidateRef = item.verifiedIntegrationSha ?? item.workerHeadSha;

    if (
      item.outcome === "verifier_rejected" &&
      item.bucket === "worker_impl_bug" &&
      candidateRef
    ) {
      try {
        const grade = await gradeRef(scenario, repoRoot, candidateRef);
        falsePositiveChecks++;
        next.falsePositiveChecked = true;
        if (grade.passed) {
          falsePositivesConfirmed++;
          next.falsePositiveConfirmed = true;
          next.bucket = "verifier_false_positive";
          next.reason = `Verifier rejected commit ${candidateRef.slice(0, 12)} that PASSED hidden acceptance tests (${item.reason})`;
        } else {
          next.falsePositiveConfirmed = false;
        }
      } catch {
        // Candidate commit may have been garbage-collected or worktree cleaned up.
        next.falsePositiveChecked = false;
      }
    }

    updatedAttempts.push(next);
    byBucket[next.bucket]++;
  }

  return {
    totalFailures: updatedAttempts.length,
    byBucket,
    attempts: updatedAttempts,
    falsePositiveChecks,
    falsePositivesConfirmed,
  };
}
