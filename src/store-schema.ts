import type { DatabaseSync } from "node:sqlite";
import {
  normalizeWorkerDifficulty,
  resolveRunConfig,
  type RunConfigInput,
} from "./config.ts";
import type {
  AdvisorAdvice,
  AdvisorConsultationMode,
  AdvisorRecord,
  AdvisorRecordStatus,
  AttemptOutcome,
  BlackboardEntry,
  BlackboardEntryKind,
  BlackboardEntryStatus,
  BudgetState,
  IntegratedFileStat,
  IntegratedSymbolSummary,
  IntegratedTaskDigest,
  PauseReason,
  ProposalStatus,
  ProposedTask,
  RunStatus,
  RunUsage,
  SwarmRun,
  TaskAttempt,
  TaskNode,
  TaskStatus,
  VerifierVerdict,
  WorkerDifficulty,
} from "./types.ts";

export const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,
  schema_version INTEGER NOT NULL,
  goal TEXT NOT NULL,
  base_commit TEXT NOT NULL,
  integration_branch TEXT NOT NULL,
  expected_integration_sha TEXT NOT NULL,
  contract_version INTEGER NOT NULL,
  contract_sha256 TEXT NOT NULL,
  status TEXT NOT NULL,
  pause_reason TEXT,
  last_escalated_task_id TEXT,
  target_branch TEXT,
  pre_apply_head_sha TEXT,
  applied_head_sha TEXT,
  auto_remediations_used INTEGER NOT NULL DEFAULT 0,
  auto_amendments_used INTEGER NOT NULL DEFAULT 0,
  advisor_calls_used INTEGER NOT NULL DEFAULT 0,
  last_failure_signature TEXT,
  config_json TEXT NOT NULL,
  budget_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  ord INTEGER NOT NULL,
  title TEXT NOT NULL,
  phase TEXT,
  description TEXT NOT NULL,
  depends_on_json TEXT NOT NULL,
  owned_paths_json TEXT NOT NULL,
  acceptance_criteria_json TEXT NOT NULL,
  verify_commands_json TEXT,
  skip_per_merge_verify INTEGER NOT NULL DEFAULT 0,
  skip_verifier INTEGER NOT NULL DEFAULT 0,
  complexity TEXT,
  difficulty TEXT,
  risk TEXT,
  proposal_depth INTEGER NOT NULL DEFAULT 0,
  lease_held INTEGER NOT NULL DEFAULT 0,
  unblock_dependents_on_skip INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL,
  active_contract_version INTEGER,
  integrated_contract_version INTEGER,
  retry_reset_attempt INTEGER,
  pending_spawn_request_id TEXT,
  active_run_id TEXT,
  attempt_base_sha TEXT,
  worktree_path TEXT,
  worktree_branch TEXT,
  candidate_commit_sha TEXT,
  retry_context_json TEXT,
  steering_notes_json TEXT,
  integrated_digest_json TEXT
);

CREATE TABLE IF NOT EXISTS attempts (
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  attempt INTEGER NOT NULL,
  run_id TEXT,
  contract_version INTEGER NOT NULL,
  base_integration_sha TEXT NOT NULL,
  attempt_base_sha TEXT NOT NULL,
  verified_integration_sha TEXT,
  worker_head_sha TEXT,
  outcome TEXT NOT NULL,
  summary TEXT NOT NULL,
  verdict_json TEXT,
  difficulty TEXT,
  model_used TEXT,
  thinking_used TEXT,
  usage_json TEXT,
  started_at TEXT NOT NULL,
  ended_at TEXT NOT NULL,
  PRIMARY KEY (task_id, attempt)
);

CREATE TABLE IF NOT EXISTS blackboard (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  task_id TEXT NOT NULL,
  attempt INTEGER,
  status TEXT NOT NULL,
  kind TEXT NOT NULL,
  summary TEXT NOT NULL,
  paths_json TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_blackboard_task_attempt
  ON blackboard(task_id, attempt);

CREATE TABLE IF NOT EXISTS active_tokens (
  token TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  attempt INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  revoked_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_active_tokens_task
  ON active_tokens(task_id, attempt);

CREATE TABLE IF NOT EXISTS proposals (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  proposed_by_task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  proposed_by_attempt INTEGER NOT NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  depends_on_json TEXT NOT NULL,
  blocks_json TEXT,
  owned_paths_json TEXT NOT NULL,
  acceptance_criteria_json TEXT NOT NULL,
  rationale TEXT NOT NULL,
  status TEXT NOT NULL,
  rejection_reason TEXT,
  admitted_task_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_proposals_task_attempt
  ON proposals(proposed_by_task_id, proposed_by_attempt);

CREATE INDEX IF NOT EXISTS idx_proposals_status
  ON proposals(status);

CREATE TABLE IF NOT EXISTS proposal_holds (
  proposal_id TEXT NOT NULL REFERENCES proposals(id) ON DELETE CASCADE,
  target_task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  PRIMARY KEY (proposal_id, target_task_id)
);

CREATE INDEX IF NOT EXISTS idx_proposal_holds_target
  ON proposal_holds(target_task_id);

CREATE TABLE IF NOT EXISTS advisor_records (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  request_id TEXT NOT NULL UNIQUE,
  mode TEXT NOT NULL,
  task_id TEXT,
  attempt INTEGER,
  status TEXT NOT NULL,
  model TEXT,
  thinking TEXT,
  started_at TEXT NOT NULL,
  ended_at TEXT,
  duration_ms INTEGER,
  advice_json TEXT,
  summary TEXT,
  error TEXT,
  usage_json TEXT
);

CREATE INDEX IF NOT EXISTS idx_advisor_records_task
  ON advisor_records(task_id, attempt);
`;

export interface RunRow {
  id: string;
  schema_version: number;
  goal: string;
  base_commit: string;
  integration_branch: string;
  expected_integration_sha: string;
  contract_version: number;
  contract_sha256: string;
  status: string;
  pause_reason: string | null;
  target_branch?: string | null;
  pre_apply_head_sha?: string | null;
  applied_head_sha?: string | null;
  auto_remediations_used?: number | null;
  auto_amendments_used?: number | null;
  advisor_calls_used?: number | null;
  last_failure_signature?: string | null;
  config_json: string;
  budget_json: string;
  created_at: string;
  updated_at: string;
}

export interface TaskRow {
  id: string;
  ord: number;
  title: string;
  phase?: string | null;
  description: string;
  depends_on_json: string;
  owned_paths_json: string;
  acceptance_criteria_json: string;
  verify_commands_json: string | null;
  skip_per_merge_verify: number;
  skip_verifier: number;
  complexity?: string | null;
  difficulty?: string | null;
  risk?: string | null;
  proposal_depth: number;
  lease_held: number;
  unblock_dependents_on_skip: number;
  status: string;
  active_contract_version: number | null;
  integrated_contract_version: number | null;
  retry_reset_attempt: number | null;
  pending_spawn_request_id: string | null;
  active_run_id: string | null;
  attempt_base_sha: string | null;
  worktree_path: string | null;
  worktree_branch: string | null;
  candidate_commit_sha: string | null;
  steering_notes_json?: string | null;
  integrated_digest_json?: string | null;
}

export interface AttemptRow {
  task_id: string;
  attempt: number;
  run_id: string | null;
  contract_version: number;
  base_integration_sha: string;
  attempt_base_sha: string;
  verified_integration_sha: string | null;
  worker_head_sha: string | null;
  outcome: string;
  summary: string;
  verdict_json: string | null;
  difficulty?: string | null;
  model_used?: string | null;
  thinking_used?: string | null;
  usage_json?: string | null;
  started_at: string;
  ended_at: string;
}

export interface BlackboardRow {
  seq: number;
  id: string;
  task_id: string;
  attempt: number | null;
  status: string;
  kind: string;
  summary: string;
  paths_json: string | null;
  created_at: string;
}

export interface ProposalRow {
  seq: number;
  id: string;
  proposed_by_task_id: string;
  proposed_by_attempt: number;
  title: string;
  description: string;
  depends_on_json: string;
  blocks_json: string | null;
  owned_paths_json: string;
  acceptance_criteria_json: string;
  rationale: string;
  status: string;
  rejection_reason: string | null;
  admitted_task_id: string | null;
  created_at: string;
  updated_at: string;
}

export interface AdvisorRecordRow {
  seq: number;
  request_id: string;
  mode: string;
  task_id: string | null;
  attempt: number | null;
  status: string;
  model: string | null;
  thinking: string | null;
  started_at: string;
  ended_at: string | null;
  duration_ms: number | null;
  advice_json: string | null;
  summary: string | null;
  error: string | null;
  usage_json: string | null;
}

export function ensureAdditiveColumns(db: DatabaseSync): void {
  const existingByTable = new Map<string, Set<string>>();
  const ensureColumn = (table: string, column: string, definition: string) => {
    let existing = existingByTable.get(table);
    if (!existing) {
      const cols = db
        .prepare(`PRAGMA table_info(${table})`)
        .all() as unknown as Array<{ name: string }>;
      existing = new Set(cols.map((c) => c.name));
      existingByTable.set(table, existing);
    }
    if (!existing.has(column)) {
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
      existing.add(column);
    }
  };
  ensureColumn("runs", "last_escalated_task_id", "TEXT");
  ensureColumn("runs", "target_branch", "TEXT");
  ensureColumn("runs", "pre_apply_head_sha", "TEXT");
  ensureColumn("runs", "applied_head_sha", "TEXT");
  ensureColumn("runs", "auto_remediations_used", "INTEGER NOT NULL DEFAULT 0");
  ensureColumn("runs", "auto_amendments_used", "INTEGER NOT NULL DEFAULT 0");
  ensureColumn("runs", "advisor_calls_used", "INTEGER NOT NULL DEFAULT 0");
  ensureColumn("runs", "last_failure_signature", "TEXT");
  ensureColumn("tasks", "retry_context_json", "TEXT");
  ensureColumn("tasks", "steering_notes_json", "TEXT");
  ensureColumn("tasks", "integrated_digest_json", "TEXT");
  ensureColumn("tasks", "complexity", "TEXT");
  ensureColumn("tasks", "difficulty", "TEXT");
  ensureColumn("tasks", "risk", "TEXT");
  ensureColumn("tasks", "phase", "TEXT");
  ensureColumn("attempts", "difficulty", "TEXT");
  ensureColumn("attempts", "model_used", "TEXT");
  ensureColumn("attempts", "thinking_used", "TEXT");
  ensureColumn("attempts", "usage_json", "TEXT");
}

function normalizePersistedBudget(raw: unknown): BudgetState {
  const obj =
    typeof raw === "object" && raw !== null && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : {};
  const finiteNonNeg = (v: unknown): number =>
    typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0;

  const budget: BudgetState = {
    spawnsUsed: Math.floor(finiteNonNeg(obj.spawnsUsed)),
    inputTokens: Math.floor(finiteNonNeg(obj.inputTokens)),
    outputTokens: Math.floor(finiteNonNeg(obj.outputTokens)),
    estimatedCostUsd: finiteNonNeg(obj.estimatedCostUsd),
  };
  if (
    typeof obj.cacheReadTokens === "number" &&
    Number.isFinite(obj.cacheReadTokens) &&
    obj.cacheReadTokens >= 0
  ) {
    budget.cacheReadTokens = Math.floor(obj.cacheReadTokens);
  }
  if (
    typeof obj.cacheWriteTokens === "number" &&
    Number.isFinite(obj.cacheWriteTokens) &&
    obj.cacheWriteTokens >= 0
  ) {
    budget.cacheWriteTokens = Math.floor(obj.cacheWriteTokens);
  }
  if (
    typeof obj.turns === "number" &&
    Number.isFinite(obj.turns) &&
    obj.turns >= 0
  ) {
    budget.turns = Math.floor(obj.turns);
  }
  return budget;
}

function normalizePersistedRunUsage(raw: unknown): RunUsage | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return undefined;
  }
  const obj = raw as Record<string, unknown>;
  const finiteNonNeg = (v: unknown): number =>
    typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0;
  const usage: RunUsage = {
    inputTokens: Math.floor(finiteNonNeg(obj.inputTokens)),
    outputTokens: Math.floor(finiteNonNeg(obj.outputTokens)),
    costUsd: finiteNonNeg(obj.costUsd),
  };
  if (
    typeof obj.cacheReadTokens === "number" &&
    Number.isFinite(obj.cacheReadTokens) &&
    obj.cacheReadTokens >= 0
  ) {
    usage.cacheReadTokens = Math.floor(obj.cacheReadTokens);
  }
  if (
    typeof obj.cacheWriteTokens === "number" &&
    Number.isFinite(obj.cacheWriteTokens) &&
    obj.cacheWriteTokens >= 0
  ) {
    usage.cacheWriteTokens = Math.floor(obj.cacheWriteTokens);
  }
  if (
    typeof obj.turns === "number" &&
    Number.isFinite(obj.turns) &&
    obj.turns >= 0
  ) {
    usage.turns = Math.floor(obj.turns);
  }
  return usage;
}

export function rowToSwarmRun(row: RunRow): SwarmRun {
  if (row.schema_version !== 1) {
    throw new Error(
      `Unsupported pi-troop schemaVersion ${row.schema_version} for run "${row.id}"`,
    );
  }
  const run: SwarmRun = {
    schemaVersion: 1,
    id: row.id,
    goal: row.goal,
    baseCommit: row.base_commit,
    integrationBranch: row.integration_branch,
    expectedIntegrationSha: row.expected_integration_sha,
    contractVersion: row.contract_version,
    contractSha256: row.contract_sha256,
    status: row.status as RunStatus,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    config: resolveRunConfig(JSON.parse(row.config_json) as RunConfigInput),
    budget: normalizePersistedBudget(JSON.parse(row.budget_json)),
  };
  if (row.pause_reason !== null) {
    run.pauseReason = row.pause_reason as PauseReason;
  }
  if (typeof row.target_branch === "string" && row.target_branch.length > 0) {
    run.targetBranch = row.target_branch;
  }
  if (
    typeof row.pre_apply_head_sha === "string" &&
    row.pre_apply_head_sha.length > 0
  ) {
    run.preApplyHeadSha = row.pre_apply_head_sha;
  }
  if (
    typeof row.applied_head_sha === "string" &&
    row.applied_head_sha.length > 0
  ) {
    run.appliedHeadSha = row.applied_head_sha;
  }
  run.autoRemediationsUsed =
    typeof row.auto_remediations_used === "number" &&
    Number.isFinite(row.auto_remediations_used)
      ? row.auto_remediations_used
      : 0;
  run.autoAmendmentsUsed =
    typeof row.auto_amendments_used === "number" &&
    Number.isFinite(row.auto_amendments_used)
      ? row.auto_amendments_used
      : 0;
  run.advisorCallsUsed =
    typeof row.advisor_calls_used === "number" &&
    Number.isFinite(row.advisor_calls_used) &&
    row.advisor_calls_used >= 0
      ? Math.floor(row.advisor_calls_used)
      : 0;
  if (
    typeof row.last_failure_signature === "string" &&
    row.last_failure_signature.length > 0
  ) {
    run.lastFailureSignature = row.last_failure_signature;
  }
  return run;
}

export function rowToAttempt(row: AttemptRow): TaskAttempt {
  const attempt: TaskAttempt = {
    attempt: row.attempt,
    contractVersion: row.contract_version,
    baseIntegrationSha: row.base_integration_sha,
    attemptBaseSha: row.attempt_base_sha,
    outcome: row.outcome as AttemptOutcome,
    summary: row.summary,
    startedAt: row.started_at,
    endedAt: row.ended_at,
  };
  if (row.run_id !== null) attempt.runId = row.run_id;
  if (row.verified_integration_sha !== null) {
    attempt.verifiedIntegrationSha = row.verified_integration_sha;
  }
  if (row.worker_head_sha !== null) attempt.workerHeadSha = row.worker_head_sha;
  if (row.verdict_json !== null) {
    attempt.verdict = JSON.parse(row.verdict_json) as VerifierVerdict;
  }
  const normalizedDifficulty = normalizeWorkerDifficulty(row.difficulty);
  if (normalizedDifficulty) {
    attempt.difficulty = normalizedDifficulty;
  }
  if (typeof row.model_used === "string" && row.model_used.length > 0) {
    attempt.modelUsed = row.model_used;
  }
  if (typeof row.thinking_used === "string" && row.thinking_used.length > 0) {
    attempt.thinkingUsed = row.thinking_used;
  }
  if (typeof row.usage_json === "string" && row.usage_json.length > 0) {
    const parsedUsage = normalizePersistedRunUsage(JSON.parse(row.usage_json));
    if (parsedUsage) {
      attempt.usage = parsedUsage;
    }
  }
  return attempt;
}

function normalizePersistedIntegratedDigest(
  raw: unknown,
): IntegratedTaskDigest | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return undefined;
  }
  const obj = raw as Record<string, unknown>;
  const safeNonNegInt = (v: unknown): number =>
    typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0;

  const changedFiles: IntegratedFileStat[] = [];
  if (Array.isArray(obj.changedFiles)) {
    for (const item of obj.changedFiles) {
      if (typeof item !== "object" || item === null || Array.isArray(item)) {
        continue;
      }
      const rec = item as Record<string, unknown>;
      if (typeof rec.path !== "string" || rec.path.trim().length === 0) {
        continue;
      }
      const stat: IntegratedFileStat = {
        path: rec.path.trim(),
        addedLines: safeNonNegInt(rec.addedLines),
        deletedLines: safeNonNegInt(rec.deletedLines),
      };
      if (
        typeof rec.previousPath === "string" &&
        rec.previousPath.trim().length > 0
      ) {
        stat.previousPath = rec.previousPath.trim();
      }
      if (rec.isBinary === true) {
        stat.isBinary = true;
      }
      changedFiles.push(stat);
    }
  }

  const exportedSymbols: IntegratedSymbolSummary[] = [];
  if (Array.isArray(obj.exportedSymbols)) {
    for (const item of obj.exportedSymbols) {
      if (typeof item !== "object" || item === null || Array.isArray(item)) {
        continue;
      }
      const rec = item as Record<string, unknown>;
      if (
        typeof rec.file !== "string" ||
        rec.file.trim().length === 0 ||
        typeof rec.signature !== "string" ||
        rec.signature.trim().length === 0
      ) {
        continue;
      }
      exportedSymbols.push({
        file: rec.file.trim(),
        signature: rec.signature.trim(),
      });
    }
  }

  const digest: IntegratedTaskDigest = {
    changedFiles,
    exportedSymbols,
  };
  if (
    typeof obj.truncatedFilesCount === "number" &&
    Number.isFinite(obj.truncatedFilesCount) &&
    obj.truncatedFilesCount > 0
  ) {
    digest.truncatedFilesCount = Math.floor(obj.truncatedFilesCount);
  }
  if (
    typeof obj.truncatedSymbolsCount === "number" &&
    Number.isFinite(obj.truncatedSymbolsCount) &&
    obj.truncatedSymbolsCount > 0
  ) {
    digest.truncatedSymbolsCount = Math.floor(obj.truncatedSymbolsCount);
  }
  return digest;
}

export function rowToTaskNode(row: TaskRow, attempts: TaskAttempt[]): TaskNode {
  const node: TaskNode = {
    id: row.id,
    title: row.title,
    description: row.description,
    dependsOn: JSON.parse(row.depends_on_json) as string[],
    ownedPaths: JSON.parse(row.owned_paths_json) as string[],
    acceptanceCriteria: JSON.parse(row.acceptance_criteria_json) as string[],
    proposalDepth: row.proposal_depth,
    leaseHeld: row.lease_held !== 0,
    status: row.status as TaskStatus,
    attempts,
  };
  if (typeof row.phase === "string" && row.phase.length > 0) {
    node.phase = row.phase;
  }
  if (row.verify_commands_json !== null) {
    node.verifyCommands = JSON.parse(row.verify_commands_json) as string[];
  }
  if (row.skip_per_merge_verify !== 0) node.skipPerMergeVerify = true;
  if (row.skip_verifier !== 0) node.skipVerifier = true;
  if (
    row.complexity === "low" ||
    row.complexity === "medium" ||
    row.complexity === "high"
  ) {
    node.complexity = row.complexity;
  }
  const normalizedTaskDifficulty = normalizeWorkerDifficulty(row.difficulty);
  if (normalizedTaskDifficulty) {
    node.difficulty = normalizedTaskDifficulty;
  }
  if (row.risk === "low" || row.risk === "medium" || row.risk === "high") {
    node.risk = row.risk;
  }
  if (row.unblock_dependents_on_skip !== 0) node.unblockDependentsOnSkip = true;
  if (row.active_contract_version !== null) {
    node.activeContractVersion = row.active_contract_version;
  }
  if (row.integrated_contract_version !== null) {
    node.integratedContractVersion = row.integrated_contract_version;
  }
  if (row.retry_reset_attempt !== null) {
    node.retryResetAttempt = row.retry_reset_attempt;
  }
  if (row.pending_spawn_request_id !== null) {
    node.pendingSpawnRequestId = row.pending_spawn_request_id;
  }
  if (row.active_run_id !== null) node.activeRunId = row.active_run_id;
  if (row.attempt_base_sha !== null) node.attemptBaseSha = row.attempt_base_sha;
  if (row.worktree_path !== null) node.worktreePath = row.worktree_path;
  if (row.worktree_branch !== null) node.worktreeBranch = row.worktree_branch;
  if (row.candidate_commit_sha !== null) {
    node.candidateCommitSha = row.candidate_commit_sha;
  }
  if (
    typeof row.steering_notes_json === "string" &&
    row.steering_notes_json.length > 0
  ) {
    const parsed: unknown = JSON.parse(row.steering_notes_json);
    if (Array.isArray(parsed)) {
      const notes = parsed.filter((v): v is string => typeof v === "string");
      if (notes.length > 0) {
        node.steeringNotes = notes;
      }
    }
  }
  if (
    typeof row.integrated_digest_json === "string" &&
    row.integrated_digest_json.length > 0
  ) {
    try {
      const parsedDigest = normalizePersistedIntegratedDigest(
        JSON.parse(row.integrated_digest_json),
      );
      if (parsedDigest) {
        node.integratedDigest = parsedDigest;
      }
    } catch {
      // Ignore corrupted integrated digest JSON on read.
    }
  }
  return node;
}

export function rowToBlackboardEntry(row: BlackboardRow): BlackboardEntry {
  const entry: BlackboardEntry = {
    id: row.id,
    taskId: row.task_id,
    status: row.status as BlackboardEntryStatus,
    kind: row.kind as BlackboardEntryKind,
    summary: row.summary,
    createdAt: row.created_at,
  };
  if (row.attempt !== null) entry.attempt = row.attempt;
  if (row.paths_json !== null) {
    entry.paths = JSON.parse(row.paths_json) as string[];
  }
  return entry;
}

export function rowToProposedTask(row: ProposalRow): ProposedTask {
  const proposal: ProposedTask = {
    id: row.id,
    proposedByTaskId: row.proposed_by_task_id,
    proposedByAttempt: row.proposed_by_attempt,
    title: row.title,
    description: row.description,
    dependsOn: JSON.parse(row.depends_on_json) as string[],
    ownedPaths: JSON.parse(row.owned_paths_json) as string[],
    acceptanceCriteria: JSON.parse(row.acceptance_criteria_json) as string[],
    rationale: row.rationale,
    status: row.status as ProposalStatus,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
  if (row.blocks_json !== null) {
    proposal.blocks = JSON.parse(row.blocks_json) as string[];
  }
  if (row.rejection_reason !== null) {
    proposal.rejectionReason = row.rejection_reason;
  }
  if (row.admitted_task_id !== null) {
    proposal.admittedTaskId = row.admitted_task_id;
  }
  return proposal;
}

export function rowToAdvisorRecord(row: AdvisorRecordRow): AdvisorRecord {
  const record: AdvisorRecord = {
    requestId: row.request_id,
    mode: row.mode as AdvisorConsultationMode,
    status: row.status as AdvisorRecordStatus,
    startedAt: row.started_at,
  };
  if (typeof row.task_id === "string" && row.task_id.length > 0) {
    record.taskId = row.task_id;
  }
  if (typeof row.attempt === "number" && Number.isFinite(row.attempt)) {
    record.attempt = Math.floor(row.attempt);
  }
  if (typeof row.model === "string" && row.model.length > 0) {
    record.model = row.model;
  }
  if (typeof row.thinking === "string" && row.thinking.length > 0) {
    record.thinking = row.thinking;
  }
  if (typeof row.ended_at === "string" && row.ended_at.length > 0) {
    record.endedAt = row.ended_at;
  }
  if (
    typeof row.duration_ms === "number" &&
    Number.isFinite(row.duration_ms) &&
    row.duration_ms >= 0
  ) {
    record.durationMs = Math.floor(row.duration_ms);
  }
  if (typeof row.advice_json === "string" && row.advice_json.length > 0) {
    try {
      record.advice = JSON.parse(row.advice_json) as AdvisorAdvice;
    } catch {
      // Ignore corrupted advice JSON on read.
    }
  }
  if (typeof row.summary === "string" && row.summary.length > 0) {
    record.summary = row.summary;
  }
  if (typeof row.error === "string" && row.error.length > 0) {
    record.error = row.error;
  }
  if (typeof row.usage_json === "string" && row.usage_json.length > 0) {
    try {
      const parsedUsage = normalizePersistedRunUsage(JSON.parse(row.usage_json));
      if (parsedUsage) {
        record.usage = parsedUsage;
      }
    } catch {
      // Ignore corrupted usage JSON on read.
    }
  }
  return record;
}
