import { execFile } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { buildCleanGitEnv } from "../src/io.ts";
import {
  validatePersistedConfig,
  type PersistedTroopConfig,
} from "../src/user-config.ts";
import { createEmptyBucketCounts } from "./attribution.ts";
import {
  discoverPiSubagentsExtensionPath,
  formatModelSpec,
  getPiTroopRepoRoot,
  runPiCommand,
} from "./pi-exec.ts";
import {
  enrichMetricsWithFalsePositiveCheck,
  extractGradeAssertionCounts,
  extractRunMetrics,
  findLatestRunId,
  gradeScenarioRepo,
  materializeScenarioRepo,
} from "./runner.ts";
import { DOGFOOD_SCENARIOS } from "./scenarios/index.ts";
import type {
  BuiltinCompareArm,
  CompareArm,
  CompareArmConfigEntry,
  CompareArmRunResult,
  CompareArmSummary,
  CompareReport,
  CompareScenarioRow,
  DogfoodScenario,
  MastFailureBucket,
  PhaseTimingMetrics,
  SwarmRunMetrics,
} from "./types.ts";

const execFileAsync = promisify(execFile);

export const VALID_COMPARE_ARMS: readonly BuiltinCompareArm[] = Object.freeze([
  "single",
  "troop",
]);

export const COMPARE_ARM_NAME_REGEX = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/**
 * Parses a single `--arm-config <name>=<path/to/troop.json|inline-json>` argument
 * into a validated `PersistedTroopConfig` entry.
 */
export function parseArmConfigSpec(raw: string): CompareArmConfigEntry {
  const trimmed = raw.trim();
  const eqIdx = trimmed.indexOf("=");
  if (eqIdx <= 0 || eqIdx === trimmed.length - 1) {
    throw new Error(
      `Invalid --arm-config "${raw}". Expected "<name>=<path/to/troop.json>" or "<name>=<inline-json>".`,
    );
  }

  const name = trimmed.slice(0, eqIdx).trim();
  const spec = trimmed.slice(eqIdx + 1).trim();

  if (!COMPARE_ARM_NAME_REGEX.test(name)) {
    throw new Error(
      `Invalid arm name "${name}" in --arm-config. Must match ${COMPARE_ARM_NAME_REGEX.source}.`,
    );
  }
  if (name === "single") {
    throw new Error(
      `Cannot attach --arm-config to built-in "single" arm; use a troop arm name such as "troop" or "troop-tiered".`,
    );
  }
  if (!spec) {
    throw new Error(`Missing config path or inline JSON for --arm-config "${name}".`);
  }

  if (spec.startsWith("{")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(spec);
    } catch (err) {
      throw new Error(
        `Malformed inline JSON in --arm-config "${name}": ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    const config = validatePersistedConfig(parsed, {
      sourceLabel: `--arm-config ${name}`,
    });
    return { name, config, source: "inline" };
  }

  const resolvedPath = path.resolve(spec);
  if (!existsSync(resolvedPath)) {
    throw new Error(
      `Arm config file not found for "${name}": ${resolvedPath}`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(resolvedPath, "utf8"));
  } catch (err) {
    const label = err instanceof SyntaxError ? "Malformed JSON in" : "Failed to read";
    throw new Error(
      `${label} --arm-config "${name}" (${resolvedPath}): ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  const config = validatePersistedConfig(parsed, {
    sourceLabel: `--arm-config ${name} (${resolvedPath})`,
  });
  return { name, config, source: resolvedPath };
}

/**
 * Parses repeatable `--arm-config` arguments into an ordered map keyed by arm name.
 */
export function parseArmConfigArgs(
  rawArgs: readonly string[],
): Record<string, PersistedTroopConfig> {
  const out: Record<string, PersistedTroopConfig> = {};
  for (const raw of rawArgs) {
    const entry = parseArmConfigSpec(raw);
    if (entry.name in out) {
      throw new Error(`Duplicate --arm-config specified for arm "${entry.name}".`);
    }
    out[entry.name] = entry.config;
  }
  return out;
}

export function parseCompareArms(
  raw?: string,
  customArmNames?: readonly string[],
): CompareArm[] {
  const normalizedCustom: string[] = [];
  if (customArmNames) {
    const seenCustom = new Set<string>();
    for (const name of customArmNames) {
      const trimmed = name.trim();
      if (!trimmed || trimmed === "single" || seenCustom.has(trimmed)) continue;
      seenCustom.add(trimmed);
      normalizedCustom.push(trimmed);
    }
  }

  if (!raw || raw.trim().length === 0) {
    if (normalizedCustom.length > 0) {
      return ["single", ...normalizedCustom];
    }
    return ["single", "troop"];
  }
  const tokens = raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (tokens.length === 0) {
    if (normalizedCustom.length > 0) {
      return ["single", ...normalizedCustom];
    }
    return ["single", "troop"];
  }

  const allowed = new Set<string>([...VALID_COMPARE_ARMS, ...normalizedCustom]);
  const seen = new Set<CompareArm>();
  const out: CompareArm[] = [];
  for (const token of tokens) {
    if (!allowed.has(token)) {
      throw new Error(
        `Invalid compare arm "${token}". Valid arms: ${[...allowed].join(", ")}`,
      );
    }
    const arm = token as CompareArm;
    if (!seen.has(arm)) {
      seen.add(arm);
      out.push(arm);
    }
  }
  return out;
}

/**
 * Builds an isolated models-only global config JSON object for a troop
 * compare arm, passed via `PI_TROOP_GLOBAL_CONFIG` so the materialized
 * scenario repo stays 100% clean and isolated from `~/.pi/agent/troop.json`.
 *
 * When `armConfig` is supplied (via `--arm-config`), its validated model slots
 * are preserved verbatim; CLI `--model`/`--thinking` only fills `models.default`
 * when `armConfig.models.default` is unset.
 */
export function buildArmGlobalConfig(
  opts: Pick<CompareArmExecutionOptions, "model" | "thinking" | "armConfig"> = {},
): PersistedTroopConfig {
  const fallbackModelSpec = formatModelSpec(opts.model, opts.thinking);
  if (opts.armConfig) {
    const validated = validatePersistedConfig(opts.armConfig);
    if (!fallbackModelSpec || validated.models?.default !== undefined) {
      return validated;
    }
    return {
      models: {
        default: fallbackModelSpec,
        ...validated.models,
      },
    };
  }
  if (!fallbackModelSpec) {
    return {};
  }
  return {
    models: {
      default: fallbackModelSpec,
    },
  };
}

/**
 * Determines whether a `troop` compare arm genuinely used the main-window
 * single-agent fast path rather than crashing before doing work (e.g., on
 * provider quota/OAuth errors or timeouts).
 */
export function computeTroopSingleAgentFastPath(params: {
  hasTroopRun: boolean;
  hasError: boolean;
  passed: boolean;
  hasRepoChanges: boolean;
  inputTokens: number;
  outputTokens: number;
}): boolean {
  if (params.hasTroopRun || params.hasError) {
    return false;
  }
  return (
    params.passed ||
    params.hasRepoChanges ||
    params.inputTokens > 0 ||
    params.outputTokens > 0
  );
}

/**
 * Builds the natural user prompt passed to `pi -p --mode json` for a `pi-troop`
 * compare arm under RFC-0004 (no `/troop run` bypass).
 */
export function buildComparePrompt(goal: string, forceSwarm = false): string {
  if (!forceSwarm) return goal;
  return [
    goal,
    "",
    "Use pi-troop (`troop_scout` and `troop_dispatch`) to execute this as a parallel swarm.",
  ].join("\n");
}

async function gitQuiet(cwd: string, args: readonly string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", [...args], {
    cwd,
    encoding: "utf8",
    env: buildCleanGitEnv(),
  });
  return stdout.trim();
}

async function gitRefExists(cwd: string, ref: string): Promise<boolean> {
  try {
    await gitQuiet(cwd, ["rev-parse", "--verify", `${ref}^{commit}`]);
    return true;
  } catch {
    return false;
  }
}

async function commitDirtyWorkingTreeIfNeeded(
  repoRoot: string,
  label: string,
): Promise<boolean> {
  const status = await gitQuiet(repoRoot, ["status", "--porcelain"]);
  if (!status) return false;
  await gitQuiet(repoRoot, ["add", "-A"]);
  // Never stage .pi/troop runtime state if present
  try {
    await gitQuiet(repoRoot, ["reset", "-q", "--", ".pi"]);
  } catch {
    // ignore if .pi not staged
  }
  const staged = await gitQuiet(repoRoot, ["diff", "--cached", "--name-only"]);
  if (!staged) return false;
  await gitQuiet(repoRoot, [
    "-c",
    "user.name=pi-troop-bench",
    "-c",
    "user.email=bench@local",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "--no-verify",
    "-m",
    `bench: capture ${label} working tree`,
  ]);
  return true;
}

export interface CompareArmExecutionOptions {
  model?: string;
  thinking?: string;
  timeoutMs?: number;
  forceSwarm?: boolean;
  checkFalsePositives?: boolean;
  piSubagentsPath?: string;
  keepRepos?: boolean;
  /** Per-arm troop.json override for the arm currently being executed. */
  armConfig?: PersistedTroopConfig;
  /** Full named arm-config map keyed by arm name. */
  armConfigs?: Record<string, PersistedTroopConfig>;
  /** Deterministic git commit timestamp shared across all arms for one scenario. */
  baseCommitDate?: string;
}

export type CompareArmExecutor = (
  scenario: DogfoodScenario,
  arm: CompareArm,
  opts: CompareArmExecutionOptions,
) => Promise<CompareArmRunResult>;

export async function executeLiveCompareArm(
  scenario: DogfoodScenario,
  arm: CompareArm,
  opts: CompareArmExecutionOptions = {},
): Promise<CompareArmRunResult> {
  const { repoRoot, baseCommit } = await materializeScenarioRepo(
    scenario,
    undefined,
    opts.baseCommitDate ? { commitDate: opts.baseCommitDate } : undefined,
  );
  try {
    if (arm === "single") {
      const args: string[] = [
        "-p",
        "--mode",
        "json",
        "--no-session",
        "--no-extensions",
        "--no-skills",
        "--no-prompt-templates",
        "--no-themes",
        "--no-mcp",
        "--no-context-files",
      ];
      if (opts.model) args.push("--model", opts.model);
      if (opts.thinking) args.push("--thinking", opts.thinking);
      args.push("--", scenario.goal);

      const res = await runPiCommand({
        cwd: repoRoot,
        args,
        timeoutMs: opts.timeoutMs ?? 600_000,
      });

      await commitDirtyWorkingTreeIfNeeded(repoRoot, "single");
      const grade = await gradeScenarioRepo(scenario, repoRoot, "HEAD");
      const cacheReadTokens = res.parsed.cacheReadTokens;
      const cacheWriteTokens = res.parsed.cacheWriteTokens;
      const totalTokens =
        res.parsed.inputTokens +
        res.parsed.outputTokens +
        cacheReadTokens +
        cacheWriteTokens;

      return {
        scenarioId: scenario.id,
        arm,
        baseCommit,
        passed: grade.passed,
        ...(grade.assertionsPassed !== undefined &&
        grade.assertionsTotal !== undefined
          ? {
              assertionsPassed: grade.assertionsPassed,
              assertionsTotal: grade.assertionsTotal,
            }
          : {}),
        durationMs: res.durationMs,
        inputTokens: res.parsed.inputTokens,
        outputTokens: res.parsed.outputTokens,
        cacheReadTokens,
        cacheWriteTokens,
        totalTokens,
        estimatedCostUsd: Number(res.parsed.estimatedCostUsd.toFixed(6)),
        turns: res.parsed.turns,
        exitCode: res.exitCode,
        grade,
        humanInterventions: 0,
        singleAgentFastPath: false,
        ...(res.timedOut
          ? { error: `Timed out after ${opts.timeoutMs ?? 600_000}ms` }
          : res.parsed.errorMessage && !grade.passed
            ? { error: `Provider error: ${res.parsed.errorMessage.slice(0, 300)}` }
            : res.exitCode !== 0 && !grade.passed
              ? { error: res.stderr.trim().slice(0, 300) || `pi exited ${res.exitCode}` }
              : {}),
      };
    }

    // Troop arm (`troop` or custom named arm from `--arm-config`)
    const piTroopRoot = getPiTroopRepoRoot();
    const piSubagentsPath = discoverPiSubagentsExtensionPath(
      opts.piSubagentsPath,
    );
    const armConfig = opts.armConfig ?? opts.armConfigs?.[arm];

    const tempCfgDir = mkdtempSync(path.join(tmpdir(), "pi-troop-compare-cfg-"));
    const tempConfigPath = path.join(tempCfgDir, "troop.json");

    let res: Awaited<ReturnType<typeof runPiCommand>>;
    const armStartMs = Date.now();
    try {
      writeFileSync(
        tempConfigPath,
        `${JSON.stringify(
          buildArmGlobalConfig({
            model: opts.model,
            thinking: opts.thinking,
            ...(armConfig ? { armConfig } : {}),
          }),
          null,
          2,
        )}\n`,
        "utf8",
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
      if (opts.model) args.push("--model", opts.model);
      if (opts.thinking) args.push("--thinking", opts.thinking);
      args.push("--", buildComparePrompt(scenario.goal, opts.forceSwarm));

      res = await runPiCommand({
        cwd: repoRoot,
        args,
        timeoutMs: opts.timeoutMs ?? 900_000,
        env: {
          PI_TROOP_GLOBAL_CONFIG: tempConfigPath,
        },
      });
    } finally {
      rmSync(tempCfgDir, { recursive: true, force: true });
    }

    const latestRunId = findLatestRunId(repoRoot);
    let metrics: SwarmRunMetrics | undefined;
    if (latestRunId) {
      try {
        metrics = extractRunMetrics(repoRoot, latestRunId, {
          totalWallClockMs: res.durationMs,
          wallClockStartedAtMs: armStartMs,
        });
        if (opts.checkFalsePositives) {
          metrics = await enrichMetricsWithFalsePositiveCheck(
            scenario,
            repoRoot,
            metrics,
          );
        }
      } catch {
        metrics = undefined;
      }
    }

    // Choose the best ref to grade:
    // 1. If HEAD advanced beyond baseCommit (auto-applied), grade HEAD.
    // 2. Otherwise if troop/<runId>/integration exists, grade that branch.
    // 3. Otherwise capture any dirty working tree and grade HEAD.
    const headSha = await gitQuiet(repoRoot, ["rev-parse", "HEAD"]);
    let gradeRef = "HEAD";
    let committedDirtyTree = false;
    if (headSha !== baseCommit) {
      gradeRef = "HEAD";
    } else if (
      latestRunId &&
      (await gitRefExists(repoRoot, `troop/${latestRunId}/integration`))
    ) {
      gradeRef = `troop/${latestRunId}/integration`;
    } else {
      committedDirtyTree = await commitDirtyWorkingTreeIfNeeded(repoRoot, arm);
      gradeRef = "HEAD";
    }

    const grade = await gradeScenarioRepo(scenario, repoRoot, gradeRef);

    const inputTokens =
      (metrics?.tokens.inputTokens ?? metrics?.budget.inputTokens ?? 0) +
      res.parsed.inputTokens;
    const outputTokens =
      (metrics?.tokens.outputTokens ?? metrics?.budget.outputTokens ?? 0) +
      res.parsed.outputTokens;
    const cacheReadTokens =
      (metrics?.tokens.cacheReadTokens ?? metrics?.budget.cacheReadTokens ?? 0) +
      res.parsed.cacheReadTokens;
    const cacheWriteTokens =
      (metrics?.tokens.cacheWriteTokens ?? metrics?.budget.cacheWriteTokens ?? 0) +
      res.parsed.cacheWriteTokens;
    const totalTokens =
      inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens;
    const totalTurns =
      (metrics?.tokens.turns ?? metrics?.budget.turns ?? 0) + res.parsed.turns;
    const estimatedCostUsd = Number(
      (
        (metrics?.budget.estimatedCostUsd ?? 0) + res.parsed.estimatedCostUsd
      ).toFixed(6),
    );
    const humanInterventions = metrics?.status === "paused" ? 1 : 0;
    const error = res.timedOut
      ? `Timed out after ${opts.timeoutMs ?? 900_000}ms`
      : res.parsed.errorMessage && !grade.passed
        ? `Provider error: ${res.parsed.errorMessage.slice(0, 300)}`
        : !metrics && !grade.passed && res.exitCode !== 0
          ? res.stderr.trim().slice(0, 300) || `pi exited ${res.exitCode}`
          : undefined;
    const singleAgentFastPath = computeTroopSingleAgentFastPath({
      hasTroopRun: Boolean(latestRunId),
      hasError: error !== undefined,
      passed: grade.passed,
      hasRepoChanges: headSha !== baseCommit || committedDirtyTree,
      inputTokens,
      outputTokens,
    });

    return {
      scenarioId: scenario.id,
      arm,
      baseCommit,
      passed: grade.passed,
      ...(grade.assertionsPassed !== undefined &&
      grade.assertionsTotal !== undefined
        ? {
            assertionsPassed: grade.assertionsPassed,
            assertionsTotal: grade.assertionsTotal,
          }
        : {}),
      durationMs: res.durationMs,
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      totalTokens,
      estimatedCostUsd,
      ...(totalTurns > 0 ? { turns: totalTurns } : {}),
      exitCode: res.exitCode,
      grade,
      ...(metrics ? { metrics } : {}),
      humanInterventions,
      singleAgentFastPath,
      ...(error !== undefined ? { error } : {}),
    };
  } finally {
    if (!opts.keepRepos) {
      rmSync(repoRoot, { recursive: true, force: true });
    }
  }
}

function median(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid]!;
  return Math.round((sorted[mid - 1]! + sorted[mid]!) / 2);
}

function resolveRunAssertions(
  run: CompareArmRunResult,
): { passed: number; total: number } | undefined {
  if (
    run.assertionsPassed !== undefined &&
    run.assertionsTotal !== undefined &&
    run.assertionsTotal > 0
  ) {
    return { passed: run.assertionsPassed, total: run.assertionsTotal };
  }
  if (
    run.grade?.assertionsPassed !== undefined &&
    run.grade?.assertionsTotal !== undefined &&
    run.grade.assertionsTotal > 0
  ) {
    return {
      passed: run.grade.assertionsPassed,
      total: run.grade.assertionsTotal,
    };
  }
  return extractGradeAssertionCounts(run.grade?.commands);
}

export function summarizeCompareReport(
  arms: readonly CompareArm[],
  rows: readonly CompareScenarioRow[],
): CompareArmSummary[] {
  const rawSummaries: CompareArmSummary[] = [];

  for (const arm of arms) {
    const runs: CompareArmRunResult[] = [];
    for (const row of rows) {
      const r = row.arms[arm];
      if (r) runs.push(r);
    }

    const total = runs.length;
    const passed = runs.filter((r) => r.passed).length;
    const durations = runs.map((r) => r.durationMs);
    const totalDurationMs = durations.reduce((a, b) => a + b, 0);
    const totalInputTokens = runs.reduce((a, b) => a + b.inputTokens, 0);
    const totalOutputTokens = runs.reduce((a, b) => a + b.outputTokens, 0);
    const totalCacheReadTokens = runs.reduce(
      (a, b) => a + (b.cacheReadTokens ?? 0),
      0,
    );
    const totalCacheWriteTokens = runs.reduce(
      (a, b) => a + (b.cacheWriteTokens ?? 0),
      0,
    );
    const totalTokens = runs.reduce(
      (a, b) =>
        a +
        (b.totalTokens ??
          b.inputTokens +
            b.outputTokens +
            (b.cacheReadTokens ?? 0) +
            (b.cacheWriteTokens ?? 0)),
      0,
    );
    const totalEstimatedCostUsd = runs.reduce(
      (a, b) => a + b.estimatedCostUsd,
      0,
    );
    const totalHumanInterventions = runs.reduce(
      (a, b) => a + b.humanInterventions,
      0,
    );
    const fastPathCount = runs.filter((r) => r.singleAgentFastPath).length;

    let assertionsPassed = 0;
    let assertionsTotal = 0;
    for (const r of runs) {
      const counts = resolveRunAssertions(r);
      if (counts) {
        assertionsPassed += counts.passed;
        assertionsTotal += counts.total;
      }
    }

    let hasPhases = false;
    let hasOutside = false;
    const phaseAcc: PhaseTimingMetrics = {
      scoutMs: 0,
      waveMs: 0,
      mergeWaitMs: 0,
      verifyCmdMs: 0,
      verifierMs: 0,
      finalReviewMs: 0,
    };
    let outsideAcc = 0;
    for (const r of runs) {
      const p = r.metrics?.phases;
      if (!p) continue;
      hasPhases = true;
      phaseAcc.scoutMs += p.scoutMs;
      phaseAcc.waveMs += p.waveMs;
      phaseAcc.mergeWaitMs += p.mergeWaitMs;
      phaseAcc.verifyCmdMs += p.verifyCmdMs;
      phaseAcc.verifierMs += p.verifierMs;
      phaseAcc.finalReviewMs += p.finalReviewMs;
      if (p.outsideControllerMs !== undefined) {
        hasOutside = true;
        outsideAcc += p.outsideControllerMs;
      }
    }
    if (hasOutside) {
      phaseAcc.outsideControllerMs = outsideAcc;
    }

    const attributionByBucket = createEmptyBucketCounts();
    let falsePositivesConfirmed = 0;
    for (const r of runs) {
      const attr = r.metrics?.attribution;
      if (!attr) continue;
      for (const bucket of Object.keys(
        attributionByBucket,
      ) as MastFailureBucket[]) {
        attributionByBucket[bucket] += attr.byBucket[bucket] ?? 0;
      }
      falsePositivesConfirmed += attr.falsePositivesConfirmed;
    }

    rawSummaries.push({
      arm,
      total,
      passed,
      passRate: total > 0 ? Number((passed / total).toFixed(3)) : 0,
      ...(assertionsTotal > 0
        ? {
            assertionsPassed,
            assertionsTotal,
            assertionPassRate: Number(
              (assertionsPassed / assertionsTotal).toFixed(3),
            ),
          }
        : {}),
      avgDurationMs: total > 0 ? Math.round(totalDurationMs / total) : 0,
      medianDurationMs: median(durations),
      totalDurationMs,
      totalInputTokens,
      totalOutputTokens,
      totalCacheReadTokens,
      totalCacheWriteTokens,
      totalTokens,
      totalEstimatedCostUsd: Number(totalEstimatedCostUsd.toFixed(6)),
      totalHumanInterventions,
      fastPathCount,
      ...(hasPhases ? { phaseTotalsMs: phaseAcc } : {}),
      attributionByBucket,
      falsePositivesConfirmed,
    });
  }

  const singleSummary = rawSummaries.find((s) => s.arm === "single");
  if (singleSummary) {
    for (const summary of rawSummaries) {
      if (summary.arm === "single") continue;
      if (summary.totalDurationMs > 0 && singleSummary.totalDurationMs > 0) {
        summary.speedupVsSingle = Number(
          (singleSummary.totalDurationMs / summary.totalDurationMs).toFixed(2),
        );
      }
      if (
        singleSummary.totalEstimatedCostUsd > 0 &&
        summary.totalEstimatedCostUsd >= 0
      ) {
        summary.costRatioVsSingle = Number(
          (
            summary.totalEstimatedCostUsd / singleSummary.totalEstimatedCostUsd
          ).toFixed(2),
        );
      }
      if (
        singleSummary.totalInputTokens > 0 &&
        summary.totalInputTokens >= 0
      ) {
        summary.inputTokenRatioVsSingle = Number(
          (summary.totalInputTokens / singleSummary.totalInputTokens).toFixed(2),
        );
      }
      if (
        singleSummary.totalOutputTokens > 0 &&
        summary.totalOutputTokens >= 0
      ) {
        summary.outputTokenRatioVsSingle = Number(
          (
            summary.totalOutputTokens / singleSummary.totalOutputTokens
          ).toFixed(2),
        );
      }
      if (singleSummary.totalTokens > 0 && summary.totalTokens >= 0) {
        summary.totalTokenRatioVsSingle = Number(
          (summary.totalTokens / singleSummary.totalTokens).toFixed(2),
        );
      }
    }
  }

  return rawSummaries;
}

export interface RunCompareOptions extends CompareArmExecutionOptions {
  scenarios?: readonly DogfoodScenario[];
  scenarioIds?: readonly string[];
  arms?: readonly CompareArm[];
  executor?: CompareArmExecutor;
  onArmFinished?: (
    result: CompareArmRunResult,
    completed: number,
    total: number,
  ) => void;
}

export async function runCompare(
  options: RunCompareOptions = {},
): Promise<CompareReport> {
  let scenarios = [...(options.scenarios ?? DOGFOOD_SCENARIOS)];
  if (options.scenarioIds && options.scenarioIds.length > 0) {
    const known = new Map(scenarios.map((s) => [s.id, s]));
    const picked: DogfoodScenario[] = [];
    for (const id of options.scenarioIds) {
      const found = known.get(id);
      if (!found) {
        throw new Error(
          `Unknown scenario "${id}". Available: ${[...known.keys()].join(", ")}`,
        );
      }
      picked.push(found);
    }
    scenarios = picked;
  }

  if (scenarios.length === 0) {
    throw new Error("No scenarios selected for compare");
  }

  let normalizedArmConfigs: Record<string, PersistedTroopConfig> | undefined;
  if (options.armConfigs && Object.keys(options.armConfigs).length > 0) {
    normalizedArmConfigs = {};
    for (const [armName, cfg] of Object.entries(options.armConfigs)) {
      if (!COMPARE_ARM_NAME_REGEX.test(armName)) {
        throw new Error(`Invalid arm name "${armName}" in armConfigs.`);
      }
      if (armName === "single") {
        throw new Error(`Cannot attach armConfig to built-in "single" arm.`);
      }
      normalizedArmConfigs[armName] = validatePersistedConfig(cfg, {
        sourceLabel: `armConfig ${armName}`,
      });
    }
  }

  const customArmNames = normalizedArmConfigs
    ? Object.keys(normalizedArmConfigs)
    : [];
  const arms: CompareArm[] =
    options.arms && options.arms.length > 0
      ? [...options.arms]
      : parseCompareArms(undefined, customArmNames);
  const executor = options.executor ?? executeLiveCompareArm;

  const rows: CompareScenarioRow[] = [];
  const totalRuns = scenarios.length * arms.length;
  let completed = 0;

  for (const scenario of scenarios) {
    // Share one deterministic commit timestamp across every arm of this scenario
    // so every arm starts from the exact same git baseCommit SHA.
    const baseCommitDate = options.baseCommitDate ?? new Date().toISOString();
    const row: CompareScenarioRow = {
      scenarioId: scenario.id,
      title: scenario.title,
      category: scenario.category ?? "parallel",
      arms: {},
    };
    for (const arm of arms) {
      const armConfig = normalizedArmConfigs?.[arm];
      let result: CompareArmRunResult;
      try {
        result = await executor(scenario, arm, {
          ...options,
          baseCommitDate,
          ...(normalizedArmConfigs ? { armConfigs: normalizedArmConfigs } : {}),
          ...(armConfig ? { armConfig } : {}),
        });
      } catch (err) {
        result = {
          scenarioId: scenario.id,
          arm,
          passed: false,
          durationMs: 0,
          inputTokens: 0,
          outputTokens: 0,
          estimatedCostUsd: 0,
          exitCode: 1,
          humanInterventions: 0,
          singleAgentFastPath: false,
          error: err instanceof Error ? err.message : String(err),
        };
      }
      if (result.baseCommit && !row.baseCommit) {
        row.baseCommit = result.baseCommit;
      }
      row.arms[arm] = result;
      completed++;
      options.onArmFinished?.(result, completed, totalRuns);
    }
    rows.push(row);
  }

  return {
    timestamp: new Date().toISOString(),
    ...(options.model ? { model: options.model } : {}),
    ...(options.thinking ? { thinking: options.thinking } : {}),
    arms,
    ...(normalizedArmConfigs ? { armConfigs: normalizedArmConfigs } : {}),
    checkFalsePositives: options.checkFalsePositives === true,
    summaries: summarizeCompareReport(arms, rows),
    scenarios: rows,
  };
}

function fmtDur(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

function fmtRatio(v: number | undefined): string {
  return v !== undefined ? `${v.toFixed(2)}x` : "-";
}

function fmtAttributionCompact(
  byBucket: Record<MastFailureBucket, number>,
): string {
  const parts: string[] = [];
  if (byBucket.scout_bad_split > 0) parts.push(`scout=${byBucket.scout_bad_split}`);
  if (byBucket.worker_impl_bug > 0) parts.push(`worker=${byBucket.worker_impl_bug}`);
  if (byBucket.merge_friction > 0) parts.push(`merge=${byBucket.merge_friction}`);
  if (byBucket.verifier_false_positive > 0) {
    parts.push(`fp=${byBucket.verifier_false_positive}`);
  }
  if (byBucket.infra_or_runtime > 0) parts.push(`infra=${byBucket.infra_or_runtime}`);
  return parts.length > 0 ? parts.join(", ") : "none";
}

export function formatCompareMarkdown(report: CompareReport): string {
  const lines: string[] = [
    "# pi-troop Head-to-Head A/B Scorecard",
    "",
    `- **Timestamp:** ${report.timestamp}`,
    ...(report.model ? [`- **Model:** \`${report.model}\``] : []),
    ...(report.thinking ? [`- **Thinking:** \`${report.thinking}\``] : []),
    `- **Arms:** ${report.arms.map((a) => `\`${a}\``).join(", ")}`,
    `- **Verifier False-Positive Check:** ${report.checkFalsePositives ? "enabled" : "off"}`,
  ];

  if (report.armConfigs && Object.keys(report.armConfigs).length > 0) {
    lines.push("", "## Arm Configs", "");
    for (const [armName, cfg] of Object.entries(report.armConfigs)) {
      lines.push(`- \`${armName}\`: \`${JSON.stringify(cfg)}\``);
    }
  }

  lines.push(
    "",
    "## Arm Summary",
    "",
    "| Arm | Pass@1 | Assertions | Avg Time | Median Time | Speedup vs Single | Tokens (in/out/cacheRead/total) | Token Ratios vs Single (in/out/total) | Est. Cost | Cost Ratio | Interventions | Fast-Path | MAST Attribution |",
    "| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |",
  );

  for (const s of report.summaries) {
    const passStr = `${s.passed}/${s.total} (${(s.passRate * 100).toFixed(0)}%)`;
    const assertStr =
      s.assertionsTotal !== undefined && s.assertionsPassed !== undefined
        ? `${s.assertionsPassed}/${s.assertionsTotal} (${((s.assertionPassRate ?? 0) * 100).toFixed(0)}%)`
        : "-";
    const speedup = fmtRatio(s.speedupVsSingle);
    const costRatio = fmtRatio(s.costRatioVsSingle);
    const tokStr = `${s.totalInputTokens}/${s.totalOutputTokens}/${s.totalCacheReadTokens}/${s.totalTokens}`;
    const hasTokenRatios =
      s.inputTokenRatioVsSingle !== undefined ||
      s.outputTokenRatioVsSingle !== undefined ||
      s.totalTokenRatioVsSingle !== undefined;
    const tokRatios = hasTokenRatios
      ? `${fmtRatio(s.inputTokenRatioVsSingle)} / ${fmtRatio(s.outputTokenRatioVsSingle)} / ${fmtRatio(s.totalTokenRatioVsSingle)}`
      : "-";
    lines.push(
      `| \`${s.arm}\` | ${passStr} | ${assertStr} | ${fmtDur(s.avgDurationMs)} | ${fmtDur(s.medianDurationMs)} | ${speedup} | ${tokStr} | ${tokRatios} | $${s.totalEstimatedCostUsd.toFixed(4)} | ${costRatio} | ${s.totalHumanInterventions} | ${s.fastPathCount} | ${fmtAttributionCompact(s.attributionByBucket)} |`,
    );
  }

  // Per-Phase Latency Breakdown (rendered when any run recorded controller phase timings)
  const phaseRows: string[] = [];
  for (const row of report.scenarios) {
    for (const arm of report.arms) {
      const r = row.arms[arm];
      const p = r?.metrics?.phases;
      if (!r || !p) continue;
      const outside =
        p.outsideControllerMs !== undefined
          ? fmtDur(p.outsideControllerMs)
          : "-";
      phaseRows.push(
        `| \`${row.scenarioId}\` | \`${arm}\` | ${fmtDur(r.metrics!.durationMs)} | ${fmtDur(p.scoutMs)} | ${fmtDur(p.waveMs)} | ${fmtDur(p.mergeWaitMs)} | ${fmtDur(p.verifyCmdMs)} | ${fmtDur(p.verifierMs)} | ${fmtDur(p.finalReviewMs)} | ${outside} |`,
      );
    }
  }
  for (const s of report.summaries) {
    const p = s.phaseTotalsMs;
    if (!p) continue;
    const outside =
      p.outsideControllerMs !== undefined
        ? fmtDur(p.outsideControllerMs)
        : "-";
    const ctrlTotal = report.scenarios.reduce(
      (sum, row) => sum + (row.arms[s.arm]?.metrics?.durationMs ?? 0),
      0,
    );
    phaseRows.push(
      `| **Total** | \`${s.arm}\` | ${fmtDur(ctrlTotal)} | ${fmtDur(p.scoutMs)} | ${fmtDur(p.waveMs)} | ${fmtDur(p.mergeWaitMs)} | ${fmtDur(p.verifyCmdMs)} | ${fmtDur(p.verifierMs)} | ${fmtDur(p.finalReviewMs)} | ${outside} |`,
    );
  }

  if (phaseRows.length > 0) {
    lines.push(
      "",
      "## Per-Phase Latency Breakdown",
      "",
      "| Scenario | Arm | Controller | Scout | Wave | Merge Wait | Verify Cmd | Verifier | Final Review | Outside Ctrl |",
      "| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
      ...phaseRows,
    );
  }

  lines.push("", "## Per-Scenario Matrix", "");
  const header = [
    "Scenario",
    "Category",
    ...report.arms.map((a) => `\`${a}\``),
  ];
  lines.push(`| ${header.join(" | ")} |`);
  lines.push(`| ${header.map(() => "---").join(" | ")} |`);

  for (const row of report.scenarios) {
    const cols: string[] = [`\`${row.scenarioId}\``, row.category];
    for (const arm of report.arms) {
      const r = row.arms[arm];
      if (!r) {
        cols.push("-");
        continue;
      }
      const status = r.passed ? "PASS" : "FAIL";
      const extras: string[] = [];
      const assertions = resolveRunAssertions(r);
      if (assertions) {
        extras.push(`${assertions.passed}/${assertions.total}`);
      }
      extras.push(fmtDur(r.durationMs), `$${r.estimatedCostUsd.toFixed(4)}`);
      if (r.singleAgentFastPath) extras.push("fast-path");
      if (r.metrics) {
        extras.push(`${r.metrics.tasksIntegrated}/${r.metrics.tasksTotal}t`);
        const rev = r.metrics.review;
        if (rev.verifiersRun > 0 || rev.verifiersSkipped > 0) {
          extras.push(`v:${rev.verifiersRun}/${rev.verifiersRun + rev.verifiersSkipped}`);
        }
        if (r.metrics.attribution.totalFailures > 0) {
          extras.push(fmtAttributionCompact(r.metrics.attribution.byBucket));
        }
      }
      if (r.error) {
        extras.push(`err: ${r.error.replace(/\|/g, "\\|").slice(0, 40)}`);
      }
      cols.push(`**${status}** (${extras.join(", ")})`);
    }
    lines.push(`| ${cols.join(" | ")} |`);
  }

  lines.push("");
  return lines.join("\n");
}
