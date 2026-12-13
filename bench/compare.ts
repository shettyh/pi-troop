import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { buildCleanGitEnv } from "../src/io.ts";
import type { TroopProfile } from "../src/types.ts";
import type { PersistedTroopConfig } from "../src/user-config.ts";
import { createEmptyBucketCounts } from "./attribution.ts";
import {
  discoverPiSubagentsExtensionPath,
  getPiTroopRepoRoot,
  runPiCommand,
} from "./pi-exec.ts";
import {
  enrichMetricsWithFalsePositiveCheck,
  extractRunMetrics,
  findLatestRunId,
  gradeScenarioRepo,
  materializeScenarioRepo,
} from "./runner.ts";
import { DOGFOOD_SCENARIOS } from "./scenarios/index.ts";
import type {
  CompareArm,
  CompareArmRunResult,
  CompareArmSummary,
  CompareReport,
  CompareScenarioRow,
  DogfoodScenario,
  MastFailureBucket,
  SwarmRunMetrics,
} from "./types.ts";

const execFileAsync = promisify(execFile);

export const VALID_COMPARE_ARMS: readonly CompareArm[] = Object.freeze([
  "single",
  "troop-fast",
  "troop-balanced",
  "troop-thorough",
]);

export function parseCompareArms(raw?: string): CompareArm[] {
  if (!raw || raw.trim().length === 0) {
    return ["single", "troop-balanced"];
  }
  const tokens = raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (tokens.length === 0) {
    return ["single", "troop-balanced"];
  }
  const seen = new Set<CompareArm>();
  const out: CompareArm[] = [];
  for (const token of tokens) {
    if (!(VALID_COMPARE_ARMS as readonly string[]).includes(token)) {
      throw new Error(
        `Invalid compare arm "${token}". Valid arms: ${VALID_COMPARE_ARMS.join(", ")}`,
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

function profileForArm(arm: CompareArm): TroopProfile | undefined {
  switch (arm) {
    case "troop-fast":
      return "fast";
    case "troop-balanced":
      return "balanced";
    case "troop-thorough":
      return "thorough";
    case "single":
      return undefined;
  }
}

function formatModelSpec(model?: string, thinking?: string): string | undefined {
  if (!model) return undefined;
  const trimmed = model.trim();
  if (!trimmed) return undefined;
  if (!thinking || trimmed.includes(":")) return trimmed;
  return `${trimmed}:${thinking.trim()}`;
}

/**
 * Builds an isolated global config JSON object for a `pi-troop` compare arm,
 * passed via `PI_TROOP_GLOBAL_CONFIG` so the materialized scenario repo stays
 * 100% clean and avoids untrusted project-command prompts.
 */
export function buildArmGlobalConfig(
  profile: TroopProfile,
  opts: Pick<
    CompareArmExecutionOptions,
    "model" | "thinking" | "maxBudgetUsd" | "concurrency"
  > = {},
): PersistedTroopConfig {
  const cfg: PersistedTroopConfig = {
    profile,
    autoApply: true,
  };
  if (opts.maxBudgetUsd !== undefined) {
    cfg.maxBudgetUsd = opts.maxBudgetUsd;
  }
  if (opts.concurrency !== undefined) {
    cfg.maxConcurrency = opts.concurrency;
  }
  const modelSpec = formatModelSpec(opts.model, opts.thinking);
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
  maxBudgetUsd?: number;
  concurrency?: number;
  forceSwarm?: boolean;
  checkFalsePositives?: boolean;
  piSubagentsPath?: string;
  keepRepos?: boolean;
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
  const { repoRoot, baseCommit } = await materializeScenarioRepo(scenario);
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

      return {
        scenarioId: scenario.id,
        arm,
        passed: grade.passed,
        durationMs: res.durationMs,
        inputTokens: res.parsed.inputTokens,
        outputTokens: res.parsed.outputTokens,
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

    // Troop arm (`troop-fast` | `troop-balanced` | `troop-thorough`)
    const profile = profileForArm(arm)!;
    const piTroopRoot = getPiTroopRepoRoot();
    const piSubagentsPath = discoverPiSubagentsExtensionPath(
      opts.piSubagentsPath,
    );

    const tempCfgDir = mkdtempSync(path.join(tmpdir(), "pi-troop-compare-cfg-"));
    const tempConfigPath = path.join(tempCfgDir, "troop.json");

    let res: Awaited<ReturnType<typeof runPiCommand>>;
    try {
      writeFileSync(
        tempConfigPath,
        `${JSON.stringify(buildArmGlobalConfig(profile, opts), null, 2)}\n`,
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
          PI_TROOP_TRUST_PROJECT_COMMANDS: "1",
        },
      });
    } finally {
      rmSync(tempCfgDir, { recursive: true, force: true });
    }

    const latestRunId = findLatestRunId(repoRoot);
    let metrics: SwarmRunMetrics | undefined;
    if (latestRunId) {
      try {
        metrics = extractRunMetrics(repoRoot, latestRunId);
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
    if (headSha !== baseCommit) {
      gradeRef = "HEAD";
    } else if (
      latestRunId &&
      (await gitRefExists(repoRoot, `troop/${latestRunId}/integration`))
    ) {
      gradeRef = `troop/${latestRunId}/integration`;
    } else {
      await commitDirtyWorkingTreeIfNeeded(repoRoot, arm);
      gradeRef = "HEAD";
    }

    const grade = await gradeScenarioRepo(scenario, repoRoot, gradeRef);

    const inputTokens =
      (metrics?.budget.inputTokens ?? 0) + res.parsed.inputTokens;
    const outputTokens =
      (metrics?.budget.outputTokens ?? 0) + res.parsed.outputTokens;
    const estimatedCostUsd = Number(
      (
        (metrics?.budget.estimatedCostUsd ?? 0) + res.parsed.estimatedCostUsd
      ).toFixed(6),
    );
    const humanInterventions = metrics?.status === "paused" ? 1 : 0;
    const singleAgentFastPath = !latestRunId;

    return {
      scenarioId: scenario.id,
      arm,
      passed: grade.passed,
      durationMs: res.durationMs,
      inputTokens,
      outputTokens,
      estimatedCostUsd,
      ...(res.parsed.turns > 0 ? { turns: res.parsed.turns } : {}),
      exitCode: res.exitCode,
      grade,
      ...(metrics ? { metrics } : {}),
      humanInterventions,
      singleAgentFastPath,
      ...(res.timedOut
        ? { error: `Timed out after ${opts.timeoutMs ?? 900_000}ms` }
        : res.parsed.errorMessage && !grade.passed
          ? { error: `Provider error: ${res.parsed.errorMessage.slice(0, 300)}` }
          : !metrics && !grade.passed && res.exitCode !== 0
            ? { error: res.stderr.trim().slice(0, 300) || `pi exited ${res.exitCode}` }
            : {}),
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
    const totalEstimatedCostUsd = runs.reduce(
      (a, b) => a + b.estimatedCostUsd,
      0,
    );
    const totalHumanInterventions = runs.reduce(
      (a, b) => a + b.humanInterventions,
      0,
    );
    const fastPathCount = runs.filter((r) => r.singleAgentFastPath).length;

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
      avgDurationMs: total > 0 ? Math.round(totalDurationMs / total) : 0,
      medianDurationMs: median(durations),
      totalDurationMs,
      totalInputTokens,
      totalOutputTokens,
      totalEstimatedCostUsd: Number(totalEstimatedCostUsd.toFixed(6)),
      totalHumanInterventions,
      fastPathCount,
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

  const arms: CompareArm[] =
    options.arms && options.arms.length > 0
      ? [...options.arms]
      : ["single", "troop-balanced"];
  const executor = options.executor ?? executeLiveCompareArm;

  const rows: CompareScenarioRow[] = [];
  const totalRuns = scenarios.length * arms.length;
  let completed = 0;

  for (const scenario of scenarios) {
    const row: CompareScenarioRow = {
      scenarioId: scenario.id,
      title: scenario.title,
      category: scenario.category ?? "parallel",
      arms: {},
    };
    for (const arm of arms) {
      let result: CompareArmRunResult;
      try {
        result = await executor(scenario, arm, options);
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
    checkFalsePositives: options.checkFalsePositives === true,
    summaries: summarizeCompareReport(arms, rows),
    scenarios: rows,
  };
}

function fmtDur(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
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
    "",
    "## Arm Summary",
    "",
    "| Arm | Pass@1 | Avg Time | Median Time | Speedup vs Single | Tokens (in/out) | Est. Cost | Cost Ratio | Interventions | Fast-Path | MAST Attribution |",
    "| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |",
  ];

  for (const s of report.summaries) {
    const passStr = `${s.passed}/${s.total} (${(s.passRate * 100).toFixed(0)}%)`;
    const speedup =
      s.speedupVsSingle !== undefined ? `${s.speedupVsSingle.toFixed(2)}x` : "-";
    const costRatio =
      s.costRatioVsSingle !== undefined
        ? `${s.costRatioVsSingle.toFixed(2)}x`
        : "-";
    const tokStr = `${s.totalInputTokens}/${s.totalOutputTokens}`;
    lines.push(
      `| \`${s.arm}\` | ${passStr} | ${fmtDur(s.avgDurationMs)} | ${fmtDur(s.medianDurationMs)} | ${speedup} | ${tokStr} | $${s.totalEstimatedCostUsd.toFixed(4)} | ${costRatio} | ${s.totalHumanInterventions} | ${s.fastPathCount} | ${fmtAttributionCompact(s.attributionByBucket)} |`,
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
      const extras: string[] = [
        fmtDur(r.durationMs),
        `$${r.estimatedCostUsd.toFixed(4)}`,
      ];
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
