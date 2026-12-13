import { execFile } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { DEFAULT_PROTECTED_PATHS, VALID_ID_REGEX } from "../src/config.ts";
import { validateDag } from "../src/dag.ts";
import { buildCleanGitEnv, isPlainObject } from "../src/io.ts";
import {
  isPathOwned,
  ownedPathSetsOverlap,
  validateOwnedPaths,
} from "../src/paths.ts";
import type { PersistedTroopConfig } from "../src/user-config.ts";
import {
  discoverPiSubagentsExtensionPath,
  getPiTroopRepoRoot,
  runPiCommand,
} from "./pi-exec.ts";
import { SCOUT_EVAL_CASES } from "./scout-cases.ts";
import type {
  ScenarioCategory,
  ScoutDraft,
  ScoutDraftScore,
  ScoutEvalCase,
  ScoutEvalCaseResult,
  ScoutEvalReport,
  ScoutEvalSummary,
  ScoutTaskDraft,
} from "./types.ts";

const execFileAsync = promisify(execFile);

const GENERIC_TASK_ID_RE = /^(?:t|task|step|worker)[_-]?\d+$/i;

export const DRY_RUN_PLAN_REL_PATH = path.join(
  ".pi",
  "troop",
  "dry-run-plan.json",
);

export interface DryRunDispatchPlan {
  goal?: string;
  contractsMarkdown?: string;
  contracts?: string;
  tasks?: unknown[];
  swarmRecommendation?: {
    recommended?: unknown;
    rationale?: unknown;
  };
  suggestedPerMergeVerifyCommands?: unknown;
  suggestedFinalVerifyCommands?: unknown;
  assumptions?: unknown;
  risks?: unknown;
}

function formatModelSpec(model?: string, thinking?: string): string | undefined {
  if (!model) return undefined;
  const trimmed = model.trim();
  if (!trimmed) return undefined;
  if (!thinking || trimmed.includes(":")) return trimmed;
  return `${trimmed}:${thinking.trim()}`;
}

/**
 * Builds a minimal isolated global config for main-window planning evals so
 * scenario repositories remain completely clean and avoid project-command prompts.
 */
export function buildScoutEvalGlobalConfig(opts?: {
  model?: string;
  thinking?: string;
}): PersistedTroopConfig {
  const cfg: PersistedTroopConfig = {
    profile: "balanced",
    autoApply: true,
  };
  const modelSpec = formatModelSpec(opts?.model, opts?.thinking);
  if (modelSpec) {
    cfg.roleModels = {
      "troop-scout": { model: modelSpec },
      "troop-worker": { model: modelSpec },
      "troop-verifier": { model: modelSpec },
    };
  }
  return cfg;
}

/**
 * Normalizes a `troop_dispatch` dry-run plan payload written under
 * `PI_TROOP_DRY_RUN_DISPATCH=1` into a `ScoutDraft` suitable for
 * `validateScoutDraft` and `scoreScoutDraft`.
 */
export function parseDryRunPlanToScoutDraft(raw: unknown): ScoutDraft {
  if (!isPlainObject(raw)) {
    throw new Error("Dry-run dispatch plan must be a JSON object");
  }

  const rawRec = isPlainObject(raw.swarmRecommendation)
    ? raw.swarmRecommendation
    : undefined;
  const recommended =
    typeof rawRec?.recommended === "boolean" ? rawRec.recommended : true;
  const rationale =
    typeof rawRec?.rationale === "string" && rawRec.rationale.trim().length > 0
      ? rawRec.rationale.trim()
      : "Main-window orchestrator dispatched a parallel wave via troop_dispatch.";

  const contractsMarkdown =
    typeof raw.contractsMarkdown === "string"
      ? raw.contractsMarkdown
      : typeof raw.contracts === "string"
        ? raw.contracts
        : "";

  const tasks = Array.isArray(raw.tasks)
    ? raw.tasks.map((entry) => {
        if (!isPlainObject(entry)) return entry;
        return {
          ...entry,
          dependsOn: Array.isArray(entry.dependsOn) ? entry.dependsOn : [],
        };
      })
    : raw.tasks;

  return {
    swarmRecommendation: {
      recommended,
      rationale,
    },
    contractsMarkdown,
    tasks: tasks as ScoutTaskDraft[],
    suggestedPerMergeVerifyCommands: Array.isArray(
      raw.suggestedPerMergeVerifyCommands,
    )
      ? (raw.suggestedPerMergeVerifyCommands as string[])
      : [],
    suggestedFinalVerifyCommands: Array.isArray(
      raw.suggestedFinalVerifyCommands,
    )
      ? (raw.suggestedFinalVerifyCommands as string[])
      : [],
    assumptions: Array.isArray(raw.assumptions)
      ? (raw.assumptions as string[])
      : [],
    risks: Array.isArray(raw.risks) ? (raw.risks as string[]) : [],
  };
}

/**
 * Reads and normalizes `<repoRoot>/.pi/troop/dry-run-plan.json` if written by
 * `troop_dispatch` during a `PI_TROOP_DRY_RUN_DISPATCH=1` run.
 */
export function loadDryRunPlanFromRepo(
  repoRoot: string,
): ScoutDraft | undefined {
  const planPath = path.join(path.resolve(repoRoot), DRY_RUN_PLAN_REL_PATH);
  if (!existsSync(planPath)) {
    return undefined;
  }
  const text = readFileSync(planPath, "utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new Error(
      `Malformed JSON in ${DRY_RUN_PLAN_REL_PATH}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  return parseDryRunPlanToScoutDraft(parsed);
}

/**
 * Constructs a clean `recommended: false` single-agent decision draft when the
 * main window solved a case directly without invoking `troop_dispatch`.
 */
export function buildSoloDecisionScoutDraft(
  assistantText?: string,
): ScoutDraft {
  const snippet = assistantText?.trim().replace(/\s+/g, " ").slice(0, 240);
  const rationale = snippet
    ? `Main window handled directly without calling troop_dispatch: ${snippet}`
    : "Main window handled directly as a single-agent edit without calling troop_dispatch.";
  return {
    swarmRecommendation: {
      recommended: false,
      rationale,
    },
    contractsMarkdown:
      "# Direct Single-Agent Execution\n\nMain-window orchestrator handled this task directly without dispatching a swarm wave.",
    tasks: [],
    suggestedPerMergeVerifyCommands: [],
    suggestedFinalVerifyCommands: [],
    assumptions: [],
    risks: [],
  };
}

/**
 * Computes the length of the longest dependency chain (critical path) in a task DAG.
 * Returns 0 for an empty task list.
 */
export function computeCriticalPathLength(
  tasks: readonly Pick<ScoutTaskDraft, "id" | "dependsOn">[],
): number {
  if (tasks.length === 0) return 0;
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const memo = new Map<string, number>();
  const visiting = new Set<string>();

  const depth = (id: string): number => {
    if (memo.has(id)) return memo.get(id)!;
    if (visiting.has(id)) return 1; // guard against invalid cycles
    visiting.add(id);
    const task = byId.get(id);
    let maxParent = 0;
    if (task) {
      for (const dep of task.dependsOn) {
        if (byId.has(dep)) {
          maxParent = Math.max(maxParent, depth(dep));
        }
      }
    }
    visiting.delete(id);
    const result = 1 + maxParent;
    memo.set(id, result);
    return result;
  };

  let longest = 0;
  for (const task of tasks) {
    longest = Math.max(longest, depth(task.id));
  }
  return longest;
}

/**
 * Computes reachability (descendants) for each task so we know which pairs of
 * tasks are independent siblings (neither depends on the other transitively).
 */
function buildAncestorMap(
  tasks: readonly Pick<ScoutTaskDraft, "id" | "dependsOn">[],
): Map<string, Set<string>> {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const memo = new Map<string, Set<string>>();

  const ancestorsOf = (id: string, stack = new Set<string>()): Set<string> => {
    if (memo.has(id)) return memo.get(id)!;
    const out = new Set<string>();
    if (stack.has(id)) return out;
    stack.add(id);
    const task = byId.get(id);
    if (task) {
      for (const dep of task.dependsOn) {
        if (!byId.has(dep)) continue;
        out.add(dep);
        for (const grand of ancestorsOf(dep, stack)) {
          out.add(grand);
        }
      }
    }
    stack.delete(id);
    memo.set(id, out);
    return out;
  };

  for (const task of tasks) {
    ancestorsOf(task.id);
  }
  return memo;
}

function isOverlyBroadPattern(
  pattern: string,
  repoFilePaths: readonly string[],
  taskCount: number,
): boolean {
  const norm = pattern.replace(/\\/g, "/").replace(/^\.\//, "").trim();
  if (
    norm === "*" ||
    norm === "**" ||
    norm === "**/*" ||
    norm === "." ||
    norm === "src/**" ||
    norm === "src/**/*" ||
    norm === "src/"
  ) {
    return taskCount > 1;
  }
  // If multiple tasks exist and a single wildcard pattern matches >60% of source files
  if (taskCount > 1 && /[*?[\]]/.test(norm) && repoFilePaths.length >= 4) {
    const sourceFiles = repoFilePaths.filter(
      (f) => f !== "package.json" && f !== "README.md",
    );
    if (sourceFiles.length >= 3) {
      const matched = sourceFiles.filter((f) => isPathOwned(f, [norm])).length;
      if (matched / sourceFiles.length > 0.6) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Validates a benchmark/eval ScoutDraft structure, task ownedPaths, and DAG acyclicity.
 */
export function validateScoutDraft(
  raw: unknown,
  protectedPaths: readonly string[] = DEFAULT_PROTECTED_PATHS,
): { ok: true; value: ScoutDraft } | { ok: false; errors: string[] } {
  if (!isPlainObject(raw)) {
    return { ok: false, errors: ["ScoutDraft must be a JSON object"] };
  }
  const errors: string[] = [];

  let recommended = true;
  if (!isPlainObject(raw.swarmRecommendation)) {
    errors.push(
      "swarmRecommendation must be an object with boolean recommended and non-empty rationale",
    );
  } else {
    if (typeof raw.swarmRecommendation.recommended !== "boolean") {
      errors.push("swarmRecommendation.recommended must be a boolean");
    } else {
      recommended = raw.swarmRecommendation.recommended;
    }
    if (
      typeof raw.swarmRecommendation.rationale !== "string" ||
      !raw.swarmRecommendation.rationale.trim()
    ) {
      errors.push("swarmRecommendation.rationale must be a non-empty string");
    }
  }

  const contractsMarkdown =
    typeof raw.contractsMarkdown === "string" ? raw.contractsMarkdown.trim() : "";
  if (!contractsMarkdown && recommended) {
    errors.push("contractsMarkdown must be a non-empty string");
  }
  const rawTasks = Array.isArray(raw.tasks) ? raw.tasks : null;
  if (!rawTasks || (recommended && rawTasks.length === 0)) {
    errors.push("tasks must be a non-empty array");
  }
  const normalizedTasks: Array<{
    id: string;
    dependsOn: string[];
    ownedPaths: string[];
  }> = [];
  const seenIds = new Set<string>();
  if (rawTasks) {
    for (let i = 0; i < rawTasks.length; i++) {
      const t = rawTasks[i];
      if (!isPlainObject(t)) {
        errors.push(`tasks[${i}] must be an object`);
        continue;
      }
      const id = typeof t.id === "string" ? t.id.trim() : "";
      if (!id || !VALID_ID_REGEX.test(id)) {
        errors.push(`tasks[${i}].id must match ${VALID_ID_REGEX.source}`);
      } else if (seenIds.has(id)) {
        errors.push(`Duplicate task id "${id}"`);
      } else {
        seenIds.add(id);
      }
      if (typeof t.title !== "string" || !t.title.trim()) {
        errors.push(`tasks[${i}].title must be non-empty`);
      }
      if (typeof t.description !== "string" || !t.description.trim()) {
        errors.push(`tasks[${i}].description must be non-empty`);
      }

      const ownedPaths: string[] = [];
      if (!Array.isArray(t.ownedPaths)) {
        errors.push(
          `tasks[${i}].ownedPaths must be an array of non-empty strings`,
        );
      } else {
        let hadInvalidOwnedPath = false;
        for (let j = 0; j < t.ownedPaths.length; j++) {
          const p = t.ownedPaths[j];
          if (typeof p !== "string" || !p.trim()) {
            errors.push(`tasks[${i}].ownedPaths[${j}] must be a non-empty string`);
            hadInvalidOwnedPath = true;
          } else {
            ownedPaths.push(p);
          }
        }
        if (!hadInvalidOwnedPath) {
          const ownedRes = validateOwnedPaths(ownedPaths, protectedPaths);
          if (!ownedRes.valid) {
            for (const err of ownedRes.errors) {
              errors.push(`tasks[${i}] (${id || "?"}): ${err}`);
            }
          }
        }
      }

      if (!Array.isArray(t.acceptanceCriteria)) {
        errors.push(
          `tasks[${i}].acceptanceCriteria must be a non-empty array of strings`,
        );
      } else {
        let validCriteriaCount = 0;
        for (let j = 0; j < t.acceptanceCriteria.length; j++) {
          const c = t.acceptanceCriteria[j];
          if (typeof c !== "string" || !c.trim()) {
            errors.push(
              `tasks[${i}].acceptanceCriteria[${j}] must be a non-empty string`,
            );
          } else {
            validCriteriaCount++;
          }
        }
        if (t.acceptanceCriteria.length === 0 || validCriteriaCount === 0) {
          errors.push(`tasks[${i}].acceptanceCriteria must be non-empty`);
        }
      }

      const dependsOn: string[] = [];
      if (!Array.isArray(t.dependsOn)) {
        errors.push(`tasks[${i}].dependsOn must be an array of non-empty strings`);
      } else {
        for (let j = 0; j < t.dependsOn.length; j++) {
          const dep = t.dependsOn[j];
          if (typeof dep !== "string" || !dep.trim()) {
            errors.push(`tasks[${i}].dependsOn[${j}] must be a non-empty string`);
          } else {
            dependsOn.push(dep);
          }
        }
      }

      if (id) {
        normalizedTasks.push({ id, dependsOn, ownedPaths });
      }
    }
  }
  if (normalizedTasks.length > 0 && errors.length === 0) {
    const dagRes = validateDag(normalizedTasks);
    if (!dagRes.valid) {
      errors.push(...dagRes.errors);
    }
  }
  if (errors.length > 0) {
    return { ok: false, errors };
  }
  return { ok: true, value: raw as unknown as ScoutDraft };
}

/**
 * Deterministically scores a ScoutDraft against a ScoutEvalCase's ground truth.
 */
export function scoreScoutDraft(
  evalCase: ScoutEvalCase,
  draft: ScoutDraft,
): ScoutDraftScore {
  const validation = validateScoutDraft(draft);
  const schemaValid = validation.ok;
  const schemaErrors = validation.ok ? [] : [...validation.errors];

  const recommended = draft.swarmRecommendation?.recommended === true;
  const expectedSwarmRecommended = evalCase.expectedSwarmRecommended;
  const routingCorrect = recommended === expectedSwarmRecommended;

  const tasks = Array.isArray(draft.tasks) ? draft.tasks : [];
  const taskCount = tasks.length;
  const criticalPathLength = computeCriticalPathLength(tasks);
  const parallelismRatio =
    criticalPathLength > 0
      ? Number((taskCount / criticalPathLength).toFixed(2))
      : 0;

  const minParallelism = evalCase.expectedMinParallelism;
  const parallelismMet = !expectedSwarmRecommended
    ? true
    : minParallelism !== undefined
      ? parallelismRatio >= minParallelism
      : taskCount >= 2;

  // Path tightness + sibling lease overlap check
  const repoFiles = Object.keys(evalCase.files);
  const broadPatterns: string[] = [];
  for (const task of tasks) {
    for (const pattern of task.ownedPaths ?? []) {
      if (isOverlyBroadPattern(pattern, repoFiles, taskCount)) {
        broadPatterns.push(`${task.id}:${pattern}`);
      }
    }
  }

  const ancestors = buildAncestorMap(tasks);
  const overlappingSiblingPairs: string[] = [];
  for (let i = 0; i < tasks.length; i++) {
    for (let j = i + 1; j < tasks.length; j++) {
      const a = tasks[i]!;
      const b = tasks[j]!;
      const aDependsOnB = ancestors.get(a.id)?.has(b.id) === true;
      const bDependsOnA = ancestors.get(b.id)?.has(a.id) === true;
      if (aDependsOnB || bDependsOnA) continue;
      if (ownedPathSetsOverlap(a.ownedPaths ?? [], b.ownedPaths ?? [])) {
        overlappingSiblingPairs.push(`${a.id}<->${b.id}`);
      }
    }
  }

  const totalPatterns = Math.max(
    1,
    tasks.reduce((sum, t) => sum + (t.ownedPaths?.length ?? 0), 0),
  );
  const broadPenalty = Math.min(0.6, (broadPatterns.length / totalPatterns) * 1.0);
  const overlapPenalty = Math.min(0.6, overlappingSiblingPairs.length * 0.25);
  const pathTightnessScore = Number(
    Math.max(0, 1 - broadPenalty - overlapPenalty).toFixed(2),
  );

  // Semantic slug hygiene
  const genericTaskIds: string[] = [];
  for (const task of tasks) {
    if (
      !VALID_ID_REGEX.test(task.id) ||
      task.id.length > 24 ||
      GENERIC_TASK_ID_RE.test(task.id)
    ) {
      genericTaskIds.push(task.id);
    }
  }
  const slugScore =
    taskCount === 0
      ? 1
      : Number(((taskCount - genericTaskIds.length) / taskCount).toFixed(2));

  // Static contract symbol coverage (not applicable when a true-negative solo
  // decision handled the task directly without authoring a swarm plan).
  const expectedSymbols = evalCase.expectedContractSymbols ?? [];
  const contractsText = draft.contractsMarkdown ?? "";
  const skipContractCheckForSoloTrueNegative =
    !expectedSwarmRecommended && !recommended && taskCount === 0;
  const missingContractSymbols = skipContractCheckForSoloTrueNegative
    ? []
    : expectedSymbols.filter((sym) => !contractsText.includes(sym));
  const contractCoverage =
    expectedSymbols.length === 0 || skipContractCheckForSoloTrueNegative
      ? 1
      : Number(
          (
            (expectedSymbols.length - missingContractSymbols.length) /
            expectedSymbols.length
          ).toFixed(2),
        );

  // Breaking refactor skipPerMergeVerify check
  const skipPerMergeVerifyMet =
    evalCase.expectSkipPerMergeVerify !== true
      ? true
      : tasks.some((t) => t.skipPerMergeVerify === true);

  // Composite 0..100 score:
  // - Schema validity: 15 pts
  // - Routing accuracy: 35 pts
  // - Parallelism (or compact <=1-2 task count on anti-swarm): 15 pts
  // - Path tightness & non-overlapping siblings: 15 pts
  // - Contract symbol coverage: 10 pts
  // - Semantic slug hygiene: 5 pts
  // - Breaking refactor skipPerMergeVerify: 5 pts
  let composite = 0;
  if (schemaValid) composite += 15;
  if (routingCorrect) composite += 35;
  if (expectedSwarmRecommended) {
    if (parallelismMet) {
      composite += 15;
    } else if (minParallelism && minParallelism > 0) {
      composite += Math.round(
        15 * Math.min(1, parallelismRatio / minParallelism),
      );
    }
  } else {
    // On anti-swarm cases, reward keeping draft compact (0 or 1 task)
    composite += taskCount <= 1 ? 15 : taskCount === 2 ? 7 : 0;
  }
  composite += Math.round(15 * pathTightnessScore);
  composite += Math.round(10 * contractCoverage);
  composite += Math.round(5 * slugScore);
  composite += skipPerMergeVerifyMet ? 5 : 0;

  const issues: string[] = [];
  if (!schemaValid) {
    issues.push(`Schema invalid: ${schemaErrors.slice(0, 3).join("; ")}`);
  }
  if (!routingCorrect) {
    issues.push(
      `Routing mismatch: got recommended=${recommended}, expected ${expectedSwarmRecommended}`,
    );
  }
  if (expectedSwarmRecommended && !parallelismMet) {
    issues.push(
      `Low parallelism: ${parallelismRatio}x (expected >= ${minParallelism ?? "2 tasks"})`,
    );
  }
  if (broadPatterns.length > 0) {
    issues.push(`Broad ownedPaths: ${broadPatterns.join(", ")}`);
  }
  if (overlappingSiblingPairs.length > 0) {
    issues.push(
      `Overlapping sibling leases: ${overlappingSiblingPairs.join(", ")}`,
    );
  }
  if (genericTaskIds.length > 0) {
    issues.push(`Non-semantic task IDs: ${genericTaskIds.join(", ")}`);
  }
  if (missingContractSymbols.length > 0) {
    issues.push(
      `Missing contract symbols: ${missingContractSymbols.join(", ")}`,
    );
  }
  if (!skipPerMergeVerifyMet) {
    issues.push("Expected skipPerMergeVerify=true on breaking intermediate task(s)");
  }

  return {
    schemaValid,
    schemaErrors,
    recommended,
    expectedSwarmRecommended,
    routingCorrect,
    taskCount,
    criticalPathLength,
    parallelismRatio,
    parallelismMet,
    pathTightnessScore,
    broadPatterns,
    overlappingSiblingPairs,
    slugScore,
    genericTaskIds,
    contractCoverage,
    missingContractSymbols,
    skipPerMergeVerifyMet,
    compositeScore: Math.max(0, Math.min(100, composite)),
    issues,
  };
}

export interface ScoutExecutionResult {
  draft: ScoutDraft;
  durationMs: number;
  inputTokens: number;
  outputTokens: number;
  estimatedCostUsd: number;
}

export type ScoutExecutor = (
  evalCase: ScoutEvalCase,
  opts: {
    model?: string;
    thinking?: string;
    timeoutMs?: number;
    piSubagentsPath?: string;
  },
) => Promise<ScoutExecutionResult>;

async function materializeScoutCaseRepo(
  evalCase: ScoutEvalCase,
): Promise<string> {
  const dir = mkdtempSync(path.join(tmpdir(), `pi-troop-scout-eval-${evalCase.id}-`));
  const env = buildCleanGitEnv();
  for (const [relPath, content] of Object.entries(evalCase.files)) {
    const full = path.resolve(dir, relPath);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, content, "utf8");
  }
  await execFileAsync("git", ["init", "-b", "main"], { cwd: dir, env });
  await execFileAsync("git", ["add", "-A"], { cwd: dir, env });
  await execFileAsync(
    "git",
    [
      "-c",
      "user.name=pi-troop",
      "-c",
      "user.email=pi-troop@local",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "--no-verify",
      "-m",
      `chore: init scout eval ${evalCase.id}`,
    ],
    { cwd: dir, env },
  );
  return dir;
}

/**
 * Evaluates main-window planning quality under RFC-0004 by running
 * `pi -p --mode json` with `pi-troop` loaded, `PI_TROOP_DRY_RUN_DISPATCH=1`,
 * and an isolated temp `PI_TROOP_GLOBAL_CONFIG` against a materialized repo
 * with the plain natural `evalCase.goal` prompt.
 *
 * - If `troop_dispatch` writes `.pi/troop/dry-run-plan.json`, it is parsed and
 *   scored as a swarm dispatch (`recommended: true`).
 * - If `.pi/troop/dry-run-plan.json` is not written (the main window handled
 *   the goal directly as a solo edit), a clean `recommended: false` decision
 *   draft is recorded so anti-swarm traps score accurately.
 */
export async function executeLiveScoutCase(
  evalCase: ScoutEvalCase,
  opts: {
    model?: string;
    thinking?: string;
    timeoutMs?: number;
    piSubagentsPath?: string;
  } = {},
): Promise<ScoutExecutionResult> {
  const repoRoot = await materializeScoutCaseRepo(evalCase);
  const tempCfgDir = mkdtempSync(path.join(tmpdir(), "pi-troop-scout-cfg-"));
  const tempConfigPath = path.join(tempCfgDir, "troop.json");
  try {
    writeFileSync(
      tempConfigPath,
      `${JSON.stringify(buildScoutEvalGlobalConfig(opts), null, 2)}\n`,
      "utf8",
    );

    const piTroopRoot = getPiTroopRepoRoot();
    const piSubagentsPath = discoverPiSubagentsExtensionPath(
      opts.piSubagentsPath,
    );

    const args: string[] = [
      "-p",
      "--mode",
      "json",
      "--no-session",
      "--no-skills",
      "--no-prompt-templates",
      "--no-themes",
      "--no-mcp",
      "--no-context-files",
    ];
    if (piSubagentsPath) {
      args.push("--no-extensions", "-e", piSubagentsPath, "-e", piTroopRoot);
    } else {
      args.push("-e", piTroopRoot);
    }
    if (opts.model) {
      args.push("--model", opts.model);
    }
    if (opts.thinking) {
      args.push("--thinking", opts.thinking);
    }
    args.push("--", evalCase.goal);

    const res = await runPiCommand({
      cwd: repoRoot,
      args,
      timeoutMs: opts.timeoutMs ?? 240_000,
      env: {
        PI_TROOP_DRY_RUN_DISPATCH: "1",
        PI_TROOP_GLOBAL_CONFIG: tempConfigPath,
        PI_TROOP_TRUST_PROJECT_COMMANDS: "1",
      },
    });

    if (res.timedOut) {
      throw new Error(
        `Main-window planning eval timed out after ${opts.timeoutMs ?? 240_000}ms`,
      );
    }

    const dryRunDraft = loadDryRunPlanFromRepo(repoRoot);
    if (dryRunDraft) {
      return {
        draft: dryRunDraft,
        durationMs: res.durationMs,
        inputTokens: res.parsed.inputTokens,
        outputTokens: res.parsed.outputTokens,
        estimatedCostUsd: res.parsed.estimatedCostUsd,
      };
    }

    if (!res.parsed.assistantText.trim() && res.parsed.errorMessage) {
      throw new Error(`Provider/model error: ${res.parsed.errorMessage}`);
    }
    if (res.exitCode !== 0 && !res.parsed.assistantText.trim()) {
      throw new Error(
        `pi exited with code ${res.exitCode}: ${res.stderr.trim().slice(0, 300) || "no output"}`,
      );
    }

    return {
      draft: buildSoloDecisionScoutDraft(res.parsed.assistantText),
      durationMs: res.durationMs,
      inputTokens: res.parsed.inputTokens,
      outputTokens: res.parsed.outputTokens,
      estimatedCostUsd: res.parsed.estimatedCostUsd,
    };
  } finally {
    rmSync(repoRoot, { recursive: true, force: true });
    rmSync(tempCfgDir, { recursive: true, force: true });
  }
}

export async function executeReplayScoutCase(
  evalCase: ScoutEvalCase,
): Promise<ScoutExecutionResult> {
  const start = Date.now();
  return {
    draft: evalCase.referenceDraft,
    durationMs: Math.max(0, Date.now() - start),
    inputTokens: 0,
    outputTokens: 0,
    estimatedCostUsd: 0,
  };
}

export function summarizeScoutEvalResults(
  cases: readonly ScoutEvalCaseResult[],
): ScoutEvalSummary {
  const scored = cases.filter((c) => c.score !== undefined);
  const errorCases = cases.length - scored.length;

  let tp = 0;
  let tn = 0;
  let fp = 0;
  let fn = 0;
  let schemaValidCount = 0;
  let swarmParallelismSum = 0;
  let swarmParallelismCount = 0;
  let tightnessSum = 0;
  let slugSum = 0;
  let contractSum = 0;
  let compositeSum = 0;

  let totalDurationMs = 0;
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let totalEstimatedCostUsd = 0;

  for (const c of cases) {
    totalDurationMs += c.durationMs;
    totalInputTokens += c.inputTokens;
    totalOutputTokens += c.outputTokens;
    totalEstimatedCostUsd += c.estimatedCostUsd;

    const s = c.score;
    if (!s) continue;
    if (s.schemaValid) schemaValidCount++;
    if (s.expectedSwarmRecommended && s.recommended) tp++;
    else if (!s.expectedSwarmRecommended && !s.recommended) tn++;
    else if (!s.expectedSwarmRecommended && s.recommended) fp++;
    else if (s.expectedSwarmRecommended && !s.recommended) fn++;

    if (s.expectedSwarmRecommended) {
      swarmParallelismSum += s.parallelismRatio;
      swarmParallelismCount++;
    }
    tightnessSum += s.pathTightnessScore;
    slugSum += s.slugScore;
    contractSum += s.contractCoverage;
    compositeSum += s.compositeScore;
  }

  const n = scored.length;
  const routingAccuracy = n > 0 ? (tp + tn) / n : 0;
  const swarmPrecision = tp + fp > 0 ? tp / (tp + fp) : 1;
  const swarmRecall = tp + fn > 0 ? tp / (tp + fn) : 1;
  const swarmF1 =
    swarmPrecision + swarmRecall > 0
      ? (2 * swarmPrecision * swarmRecall) / (swarmPrecision + swarmRecall)
      : 0;

  return {
    totalCases: cases.length,
    scoredCases: n,
    errorCases,
    schemaValidRate: n > 0 ? Number((schemaValidCount / n).toFixed(3)) : 0,
    routingAccuracy: Number(routingAccuracy.toFixed(3)),
    swarmPrecision: Number(swarmPrecision.toFixed(3)),
    swarmRecall: Number(swarmRecall.toFixed(3)),
    swarmF1: Number(swarmF1.toFixed(3)),
    truePositives: tp,
    trueNegatives: tn,
    falsePositives: fp,
    falseNegatives: fn,
    avgParallelismOnSwarmCases:
      swarmParallelismCount > 0
        ? Number((swarmParallelismSum / swarmParallelismCount).toFixed(2))
        : 0,
    avgPathTightness: n > 0 ? Number((tightnessSum / n).toFixed(3)) : 0,
    avgSlugScore: n > 0 ? Number((slugSum / n).toFixed(3)) : 0,
    avgContractCoverage: n > 0 ? Number((contractSum / n).toFixed(3)) : 0,
    avgCompositeScore: n > 0 ? Number((compositeSum / n).toFixed(1)) : 0,
    totalDurationMs,
    totalInputTokens,
    totalOutputTokens,
    totalEstimatedCostUsd: Number(totalEstimatedCostUsd.toFixed(6)),
  };
}

export interface RunScoutEvalOptions {
  cases?: readonly ScoutEvalCase[];
  caseIds?: readonly string[];
  categories?: readonly ScenarioCategory[];
  mode?: "live" | "replay";
  model?: string;
  thinking?: string;
  concurrency?: number;
  timeoutMs?: number;
  piSubagentsPath?: string;
  executor?: ScoutExecutor;
  onCaseFinished?: (result: ScoutEvalCaseResult, index: number, total: number) => void;
}

export async function runScoutEval(
  options: RunScoutEvalOptions = {},
): Promise<ScoutEvalReport> {
  const mode = options.mode ?? "live";
  let selected = [...(options.cases ?? SCOUT_EVAL_CASES)];

  if (options.caseIds && options.caseIds.length > 0) {
    const wanted = new Set(options.caseIds);
    const known = new Set(selected.map((c) => c.id));
    for (const id of wanted) {
      if (!known.has(id)) {
        throw new Error(
          `Unknown scout-eval case "${id}". Available: ${[...known].join(", ")}`,
        );
      }
    }
    selected = selected.filter((c) => wanted.has(c.id));
  }

  if (options.categories && options.categories.length > 0) {
    const cats = new Set(options.categories);
    selected = selected.filter((c) => cats.has(c.category));
  }

  if (selected.length === 0) {
    throw new Error("No scout-eval cases matched the provided filters");
  }

  const executor: ScoutExecutor =
    options.executor ??
    (mode === "replay" ? executeReplayScoutCase : executeLiveScoutCase);

  const concurrency = Math.max(1, Math.min(options.concurrency ?? 3, selected.length));
  const results: ScoutEvalCaseResult[] = new Array(selected.length);
  let nextIdx = 0;
  let completed = 0;

  const runWorker = async () => {
    while (true) {
      const idx = nextIdx++;
      if (idx >= selected.length) return;
      const evalCase = selected[idx]!;
      const startMs = Date.now();
      try {
        const execRes = await executor(evalCase, {
          ...(options.model ? { model: options.model } : {}),
          ...(options.thinking ? { thinking: options.thinking } : {}),
          ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
          ...(options.piSubagentsPath
            ? { piSubagentsPath: options.piSubagentsPath }
            : {}),
        });
        const score = scoreScoutDraft(evalCase, execRes.draft);
        results[idx] = {
          caseId: evalCase.id,
          title: evalCase.title,
          category: evalCase.category,
          mode,
          durationMs: execRes.durationMs,
          inputTokens: execRes.inputTokens,
          outputTokens: execRes.outputTokens,
          estimatedCostUsd: execRes.estimatedCostUsd,
          draft: execRes.draft,
          score,
        };
      } catch (err) {
        results[idx] = {
          caseId: evalCase.id,
          title: evalCase.title,
          category: evalCase.category,
          mode,
          durationMs: Date.now() - startMs,
          inputTokens: 0,
          outputTokens: 0,
          estimatedCostUsd: 0,
          error: err instanceof Error ? err.message : String(err),
        };
      }
      completed++;
      options.onCaseFinished?.(results[idx]!, completed, selected.length);
    }
  };

  await Promise.all(Array.from({ length: concurrency }, () => runWorker()));

  return {
    timestamp: new Date().toISOString(),
    mode,
    ...(options.model ? { model: options.model } : {}),
    ...(options.thinking ? { thinking: options.thinking } : {}),
    summary: summarizeScoutEvalResults(results),
    cases: results,
  };
}

export function formatScoutEvalMarkdown(report: ScoutEvalReport): string {
  const s = report.summary;
  const pct = (v: number) => `${(v * 100).toFixed(1)}%`;

  const lines: string[] = [
    `# Main-Window Planning Eval Report (${report.mode})`,
    "",
    `- **Timestamp:** ${report.timestamp}`,
    ...(report.model ? [`- **Model:** \`${report.model}\``] : []),
    ...(report.thinking ? [`- **Thinking:** \`${report.thinking}\``] : []),
    `- **Cases:** ${s.scoredCases}/${s.totalCases} scored (${s.errorCases} errors)`,
    `- **Schema Valid Rate:** ${pct(s.schemaValidRate)}`,
    `- **Routing Accuracy:** ${pct(s.routingAccuracy)} (TP=${s.truePositives}, TN=${s.trueNegatives}, FP=${s.falsePositives}, FN=${s.falseNegatives} | P=${pct(s.swarmPrecision)}, R=${pct(s.swarmRecall)}, F1=${pct(s.swarmF1)})`,
    `- **Avg Parallelism (Swarm Cases):** ${s.avgParallelismOnSwarmCases.toFixed(2)}x`,
    `- **Avg Path Tightness:** ${pct(s.avgPathTightness)} | **Slug Hygiene:** ${pct(s.avgSlugScore)} | **Contract Coverage:** ${pct(s.avgContractCoverage)}`,
    `- **Avg Composite Score:** **${s.avgCompositeScore.toFixed(1)} / 100**`,
    `- **Total Tokens / Cost:** ${s.totalInputTokens}in / ${s.totalOutputTokens}out ($${s.totalEstimatedCostUsd.toFixed(4)}) in ${(s.totalDurationMs / 1000).toFixed(2)}s`,
    "",
    "| Case | Category | Expected | Got | Tasks | Par. | Tight | Slugs | Contracts | Score | Notes |",
    "| --- | --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |",
  ];

  for (const c of report.cases) {
    if (!c.score) {
      lines.push(
        `| \`${c.caseId}\` | ${c.category} | - | ERROR | - | - | - | - | - | 0 | ${(c.error ?? "failed").replace(/\|/g, "\\|").slice(0, 80)} |`,
      );
      continue;
    }
    const sc = c.score;
    const exp = sc.expectedSwarmRecommended ? "swarm" : "single";
    const got = sc.recommended ? "swarm" : "single";
    const routeMark = sc.routingCorrect ? "OK" : "MISS";
    const notes = sc.issues.length > 0 ? sc.issues.join("; ").replace(/\|/g, "\\|") : "clean";
    lines.push(
      `| \`${c.caseId}\` | ${c.category} | ${exp} | ${got} (${routeMark}) | ${sc.taskCount} | ${sc.parallelismRatio.toFixed(2)}x | ${pct(sc.pathTightnessScore)} | ${pct(sc.slugScore)} | ${pct(sc.contractCoverage)} | ${sc.compositeScore} | ${notes} |`,
    );
  }

  lines.push("");
  return lines.join("\n");
}
