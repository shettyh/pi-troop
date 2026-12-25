import { existsSync, mkdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  VALID_THINKING_LEVELS,
  isValidThinkingLevel,
  type ThinkingLevelValue,
} from "../src/user-config.ts";
import {
  formatCompareMarkdown,
  parseArmConfigArgs,
  parseCompareArms,
  runCompare,
} from "./compare.ts";
import {
  enrichMetricsWithFalsePositiveCheck,
  extractRunMetrics,
  findLatestRunId,
  gradeScenarioRepo,
  materializeScenarioRepo,
  runReferenceSmoke,
} from "./runner.ts";
import { DOGFOOD_SCENARIOS, getScenarioById } from "./scenarios/index.ts";
import {
  formatScoutEvalMarkdown,
  runScoutEval,
} from "./scout-eval.ts";
import type {
  GradeResult,
  ReferenceSmokeResult,
  ScenarioCategory,
  SwarmRunMetrics,
} from "./types.ts";

export interface CliIO {
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
}

const VALID_CATEGORIES = new Set<ScenarioCategory>([
  "parallel",
  "refactor",
  "trap",
  "anti_swarm",
  "large_repo",
]);

function getRepoPackageRoot(): string {
  const thisFile = fileURLToPath(import.meta.url);
  return path.resolve(path.dirname(thisFile), "..");
}

function shellQuote(value: string): string {
  if (/^[A-Za-z0-9_./:-]+$/.test(value)) {
    return value;
  }
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  return `${(ms / 1000).toFixed(2)}s`;
}

function formatHelpText(): string {
  return [
    "pi-troop dogfood & live eval benchmark CLI",
    "",
    "Usage:",
    "  node bench/cli.ts list [--json]",
    "  node bench/cli.ts init <scenarioId> [--dir <path>] [--json]",
    "  node bench/cli.ts grade <scenarioId> --repo <path> [--ref <ref>] [--run-id <runId>] [--check-fp] [--json]",
    "  node bench/cli.ts smoke [scenarioId] [--json]",
    "  node bench/cli.ts scout-eval [--replay] [--case <id1,id2>] [--category <cat1,cat2>] [--model <m>] [--thinking <t>] [--concurrency <n>] [--timeout <ms>] [--pi-subagents <path>] [--out <path>] [--json]",
    "  node bench/cli.ts compare [scenarioId1,scenarioId2] [--arms single,troop] [--arm-config <name>=<path-or-json>]... [--model <m>] [--thinking <t>] [--timeout <ms>] [--force-swarm] [--check-fp] [--pi-subagents <path>] [--keep-repos] [--out <path>] [--json]",
    "  node bench/cli.ts help",
    "",
  ].join("\n");
}

function formatAvailableScenarioIds(): string {
  return DOGFOOD_SCENARIOS.map((s) => s.id).join(", ");
}

function writeReportPair(
  outArg: string,
  defaultBasename: string,
  jsonPayload: unknown,
  markdownText: string,
): { jsonPath: string; mdPath: string } {
  const resolved = path.resolve(outArg);
  let jsonPath: string;
  let mdPath: string;

  if (resolved.endsWith(".json")) {
    jsonPath = resolved;
    mdPath = `${resolved.slice(0, -5)}.md`;
  } else if (resolved.endsWith(".md")) {
    mdPath = resolved;
    jsonPath = `${resolved.slice(0, -3)}.json`;
  } else if (existsSync(resolved) && statSync(resolved).isDirectory()) {
    jsonPath = path.join(resolved, `${defaultBasename}.json`);
    mdPath = path.join(resolved, `${defaultBasename}.md`);
  } else {
    mkdirSync(resolved, { recursive: true });
    jsonPath = path.join(resolved, `${defaultBasename}.json`);
    mdPath = path.join(resolved, `${defaultBasename}.md`);
  }

  mkdirSync(path.dirname(jsonPath), { recursive: true });
  mkdirSync(path.dirname(mdPath), { recursive: true });
  writeFileSync(jsonPath, `${JSON.stringify(jsonPayload, null, 2)}\n`, "utf8");
  writeFileSync(mdPath, markdownText, "utf8");
  return { jsonPath, mdPath };
}

function parsePositiveIntFlag(raw: string | undefined, name: string): number | undefined {
  if (raw === undefined) return undefined;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`${name} must be a positive integer (got "${raw}")`);
  }
  return parsed;
}

function parseThinkingFlag(raw: string | undefined): ThinkingLevelValue | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!isValidThinkingLevel(trimmed)) {
    throw new Error(
      `Invalid --thinking level "${raw}". Valid levels: ${VALID_THINKING_LEVELS.join(", ")}`,
    );
  }
  return trimmed.toLowerCase() as ThinkingLevelValue;
}

function formatMetricsLines(metrics: SwarmRunMetrics): string[] {
  const outcomes = Object.entries(metrics.attemptsByOutcome)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${v}`)
    .join(", ");

  const rev = metrics.review;
  const attr = metrics.attribution;
  const bucketParts = Object.entries(attr.byBucket)
    .filter(([, count]) => count > 0)
    .map(([k, v]) => `${k}=${v}`)
    .join(", ");

  const tok = metrics.tokens;
  const cachePart =
    tok.cacheReadTokens > 0 || tok.cacheWriteTokens > 0
      ? ` (+${tok.cacheReadTokens}cacheRead/+${tok.cacheWriteTokens}cacheWrite, total=${tok.totalTokens})`
      : "";
  const turnsPart = tok.turns > 0 ? `, turns=${tok.turns}` : "";
  const p = metrics.phases;
  const outsidePart =
    p.outsideControllerMs !== undefined
      ? `, outside=${formatDuration(p.outsideControllerMs)}`
      : "";

  const lines = [
    `Run Metrics (${metrics.runId}):`,
    `  Status:    ${metrics.status}`,
    `  Tasks:     ${metrics.tasksIntegrated}/${metrics.tasksTotal} integrated (failed=${metrics.tasksFailed}, skipped=${metrics.tasksSkipped})`,
    `  Attempts:  ${metrics.totalAttempts}${outcomes ? ` (${outcomes})` : ""}`,
    `  Review:    policy=${rev.verifierPolicy ?? "default"}, verifiers=${rev.verifiersRun} run / ${rev.verifiersSkipped} skipped, final=${rev.finalReviewRun ? (rev.finalReviewPassed ? "pass" : "fail") : "off"}, autoRemediations=${rev.autoRemediationsUsed}, fastPath=${rev.singleAgentFastPath}`,
    `  MAST Attr: ${attr.totalFailures} failure(s)${bucketParts ? ` (${bucketParts})` : ""}${attr.falsePositiveChecks > 0 ? ` [fpChecks=${attr.falsePositiveChecks}, fpConfirmed=${attr.falsePositivesConfirmed}]` : ""}`,
    `  Stalls:    ${metrics.stallDetections}`,
    `  Budget:    spawns=${metrics.budget.spawnsUsed}, tokens=${tok.inputTokens}in/${tok.outputTokens}out${cachePart}${turnsPart}, cost=$${metrics.budget.estimatedCostUsd.toFixed(4)}`,
    `  Phases:    scout=${formatDuration(p.scoutMs)}, wave=${formatDuration(p.waveMs)}, mergeWait=${formatDuration(p.mergeWaitMs)}, verifyCmd=${formatDuration(p.verifyCmdMs)}, verifier=${formatDuration(p.verifierMs)}, finalReview=${formatDuration(p.finalReviewMs)}${outsidePart}`,
    `  Duration:  ${formatDuration(metrics.durationMs)}`,
  ];

  return lines;
}

function formatGradeReport(
  title: string,
  repoRoot: string,
  grade: GradeResult,
  metrics?: SwarmRunMetrics,
): string {
  const lines: string[] = [
    `Grade: ${grade.passed ? "PASS" : "FAIL"} — ${grade.scenarioId} (${title})`,
    `  Repo:      ${repoRoot}`,
    `  Ref:       ${grade.ref} (${grade.commitSha.slice(0, 12)})`,
    `  Duration:  ${formatDuration(grade.durationMs)}`,
    "",
    "Commands:",
  ];

  for (const cmd of grade.commands) {
    const tag = cmd.exitCode === 0 ? "PASS" : "FAIL";
    lines.push(
      `  [${tag}] ${cmd.command} (exit ${cmd.exitCode}, ${formatDuration(cmd.durationMs)})`,
    );
    if (cmd.exitCode !== 0) {
      const stderrTrim = cmd.stderr.trim();
      const stdoutTrim = cmd.stdout.trim();
      if (stderrTrim) {
        lines.push("    stderr:");
        for (const l of stderrTrim.split("\n").slice(0, 20)) {
          lines.push(`      ${l}`);
        }
      }
      if (stdoutTrim) {
        lines.push("    stdout:");
        for (const l of stdoutTrim.split("\n").slice(0, 20)) {
          lines.push(`      ${l}`);
        }
      }
    }
  }

  if (metrics) {
    lines.push("");
    lines.push(...formatMetricsLines(metrics));
  }

  lines.push("");
  return lines.join("\n");
}

function isSmokeResultPassing(res: ReferenceSmokeResult): boolean {
  return (
    res.baselinePassed &&
    res.preGradeFailed &&
    res.runStatus === "completed" &&
    res.postGrade.passed
  );
}

function formatSmokeTable(results: readonly ReferenceSmokeResult[]): string {
  const headers = [
    "Scenario",
    "Baseline",
    "Pre-Grade",
    "Run",
    "Post-Grade",
    "Tasks",
    "Duration",
  ];
  const rows = results.map((r) => [
    r.scenarioId,
    r.baselinePassed ? "PASS" : "FAIL",
    r.preGradeFailed ? "FAIL (ok)" : "PASS (bad)",
    r.runStatus,
    r.postGrade.passed ? "PASS" : "FAIL",
    `${r.metrics.tasksIntegrated}/${r.metrics.tasksTotal}`,
    formatDuration(r.metrics.durationMs + r.postGrade.durationMs),
  ]);

  const widths = headers.map((h, i) =>
    Math.max(h.length, ...rows.map((row) => row[i]!.length)),
  );
  const formatRow = (cols: readonly string[]) =>
    cols.map((c, i) => c.padEnd(widths[i]!)).join("  ");

  const lines: string[] = [
    formatRow(headers),
    widths.map((w) => "-".repeat(w)).join("  "),
    ...rows.map(formatRow),
  ];

  const failures = results.filter((r) => !isSmokeResultPassing(r));
  if (failures.length > 0) {
    lines.push("");
    lines.push("Failures:");
    for (const f of failures) {
      lines.push(
        `  - ${f.scenarioId}: baselinePassed=${f.baselinePassed}, preGradeFailed=${f.preGradeFailed}, runStatus=${f.runStatus}, postGradePassed=${f.postGrade.passed}`,
      );
      for (const cmd of f.postGrade.commands) {
        if (cmd.exitCode !== 0) {
          lines.push(`      [${cmd.exitCode}] ${cmd.command}`);
          const detail = (cmd.stderr.trim() || cmd.stdout.trim())
            .split("\n")
            .slice(0, 12)
            .join("\n      ");
          if (detail) lines.push(`      ${detail}`);
        }
      }
    }
  }

  lines.push("");
  return lines.join("\n");
}

function parseFlags(
  args: readonly string[],
  valueFlags: ReadonlySet<string>,
  boolFlags: ReadonlySet<string>,
  repeatableFlags?: ReadonlySet<string>,
): {
  positionals: string[];
  values: Map<string, string>;
  booleans: Set<string>;
  repeated: Map<string, string[]>;
} {
  const positionals: string[] = [];
  const values = new Map<string, string>();
  const booleans = new Set<string>();
  const repeated = new Map<string, string[]>();

  for (let i = 0; i < args.length; i++) {
    const token = args[i]!;
    if (token.startsWith("--")) {
      const eqIdx = token.indexOf("=");
      const flagName = eqIdx >= 0 ? token.slice(0, eqIdx) : token;
      if (boolFlags.has(flagName)) {
        if (eqIdx >= 0) {
          throw new Error(`Flag ${flagName} does not take a value`);
        }
        booleans.add(flagName);
        continue;
      }
      if (repeatableFlags?.has(flagName)) {
        let value: string;
        if (eqIdx >= 0) {
          value = token.slice(eqIdx + 1);
        } else {
          if (i + 1 >= args.length) {
            throw new Error(`Missing value for flag ${flagName}`);
          }
          value = args[++i]!;
        }
        const list = repeated.get(flagName) ?? [];
        list.push(value);
        repeated.set(flagName, list);
        continue;
      }
      if (valueFlags.has(flagName)) {
        let value: string;
        if (eqIdx >= 0) {
          value = token.slice(eqIdx + 1);
        } else {
          if (i + 1 >= args.length) {
            throw new Error(`Missing value for flag ${flagName}`);
          }
          value = args[++i]!;
        }
        values.set(flagName, value);
        continue;
      }
      throw new Error(`Unknown flag "${flagName}"`);
    }
    positionals.push(token);
  }

  return { positionals, values, booleans, repeated };
}

export async function runCli(
  argv: readonly string[],
  io?: CliIO,
): Promise<number> {
  const writeOut = io?.stdout ?? ((text: string) => process.stdout.write(text));
  const writeErr = io?.stderr ?? ((text: string) => process.stderr.write(text));

  const [subcommand, ...rest] = argv;
  if (!subcommand) {
    writeErr(formatHelpText());
    return 1;
  }

  if (subcommand === "help" || subcommand === "--help" || subcommand === "-h") {
    writeOut(formatHelpText());
    return 0;
  }

  try {
    switch (subcommand) {
      case "list": {
        const parsed = parseFlags(rest, new Set(), new Set(["--json"]));
        if (parsed.positionals.length > 0) {
          writeErr(`Unexpected arguments for list: ${parsed.positionals.join(" ")}\n`);
          return 1;
        }
        if (parsed.booleans.has("--json")) {
          const payload = DOGFOOD_SCENARIOS.map((s) => ({
            id: s.id,
            title: s.title,
            category: s.category ?? "parallel",
            expectedSwarmRecommended: s.expectedSwarmRecommended ?? true,
            description: s.description,
            goal: s.goal,
          }));
          writeOut(`${JSON.stringify(payload, null, 2)}\n`);
          return 0;
        }
        const lines: string[] = [];
        for (const s of DOGFOOD_SCENARIOS) {
          const cat = s.category ?? "parallel";
          const route = (s.expectedSwarmRecommended ?? true) ? "swarm" : "single";
          lines.push(`${s.id} [${cat} | expect:${route}] — ${s.title}`);
          lines.push(`  ${s.description}`);
        }
        writeOut(`${lines.join("\n")}\n`);
        return 0;
      }

      case "init": {
        const parsed = parseFlags(
          rest,
          new Set(["--dir"]),
          new Set(["--json"]),
        );
        const scenarioId = parsed.positionals[0];
        if (!scenarioId || parsed.positionals.length > 1) {
          writeErr(
            "Usage: node bench/cli.ts init <scenarioId> [--dir <path>] [--json]\n",
          );
          return 1;
        }
        const scenario = getScenarioById(scenarioId);
        if (!scenario) {
          writeErr(
            `Unknown scenario "${scenarioId}". Available scenarios: ${formatAvailableScenarioIds()}\n`,
          );
          return 1;
        }

        const dirArg = parsed.values.get("--dir");
        const { repoRoot, baseCommit } = await materializeScenarioRepo(
          scenario,
          dirArg,
        );

        const piTroopRoot = getRepoPackageRoot();
        const cliPath = path.join(piTroopRoot, "bench", "cli.ts");
        const singleLineGoal = scenario.goal.replace(/\s*\n\s*/g, " ").trim();
        const escapedGoal = singleLineGoal
          .replace(/\\/g, "\\\\")
          .replace(/"/g, '\\"');
        const troopCommand = `/troop "${escapedGoal}"`;
        const gradeCommand = `node ${shellQuote(cliPath)} grade ${scenario.id} --repo ${shellQuote(repoRoot)}`;

        if (parsed.booleans.has("--json")) {
          writeOut(
            `${JSON.stringify(
              {
                scenarioId: scenario.id,
                title: scenario.title,
                repoRoot,
                baseCommit,
                goal: scenario.goal,
                troopCommand,
                gradeCommand,
              },
              null,
              2,
            )}\n`,
          );
          return 0;
        }

        const lines = [
          `Initialized scenario "${scenario.id}" (${scenario.title})`,
          `  Repo:        ${repoRoot}`,
          `  Base commit: ${baseCommit}`,
          "",
          "Live Pi dogfooding instructions:",
          `  1. cd ${shellQuote(repoRoot)}`,
          `  2. pi -e ${shellQuote(piTroopRoot)}`,
          `  3. Paste the goal directly in Pi, or use the interactive shortcut:`,
          `     ${troopCommand}`,
          "  4. Grade HEAD (after auto-apply) or pass --ref troop/<runId>/integration:",
          `     ${gradeCommand}`,
          "",
        ];
        writeOut(lines.join("\n"));
        return 0;
      }

      case "grade": {
        const parsed = parseFlags(
          rest,
          new Set(["--repo", "--ref", "--run-id"]),
          new Set(["--json", "--check-fp"]),
        );
        const scenarioId = parsed.positionals[0];
        if (!scenarioId || parsed.positionals.length > 1) {
          writeErr(
            "Usage: node bench/cli.ts grade <scenarioId> --repo <path> [--ref <ref>] [--run-id <runId>] [--check-fp] [--json]\n",
          );
          return 1;
        }
        const scenario = getScenarioById(scenarioId);
        if (!scenario) {
          writeErr(
            `Unknown scenario "${scenarioId}". Available scenarios: ${formatAvailableScenarioIds()}\n`,
          );
          return 1;
        }

        const repoArg = parsed.values.get("--repo");
        if (!repoArg) {
          writeErr("Missing required --repo <path> option\n");
          return 1;
        }
        const repoRoot = path.resolve(repoArg);
        if (!existsSync(repoRoot)) {
          writeErr(`Repository path does not exist: ${repoRoot}\n`);
          return 1;
        }

        const explicitRunId = parsed.values.get("--run-id");
        const detectedRunId = explicitRunId ?? findLatestRunId(repoRoot);
        let metrics: SwarmRunMetrics | undefined;
        if (explicitRunId !== undefined) {
          metrics = extractRunMetrics(repoRoot, explicitRunId);
        } else if (detectedRunId !== undefined) {
          try {
            metrics = extractRunMetrics(repoRoot, detectedRunId);
          } catch {
            metrics = undefined;
          }
        }

        if (metrics && parsed.booleans.has("--check-fp")) {
          metrics = await enrichMetricsWithFalsePositiveCheck(
            scenario,
            repoRoot,
            metrics,
          );
        }

        const ref = parsed.values.get("--ref") ?? "HEAD";
        const grade = await gradeScenarioRepo(scenario, repoRoot, ref);

        if (parsed.booleans.has("--json")) {
          const payload = metrics ? { ...grade, metrics } : { ...grade };
          writeOut(`${JSON.stringify(payload, null, 2)}\n`);
        } else {
          writeOut(formatGradeReport(scenario.title, repoRoot, grade, metrics));
        }

        return grade.passed ? 0 : 1;
      }

      case "smoke": {
        const parsed = parseFlags(rest, new Set(), new Set(["--json"]));
        if (parsed.positionals.length > 1) {
          writeErr("Usage: node bench/cli.ts smoke [scenarioId] [--json]\n");
          return 1;
        }

        let scenarios = [...DOGFOOD_SCENARIOS];
        const scenarioId = parsed.positionals[0];
        if (scenarioId !== undefined) {
          const found = getScenarioById(scenarioId);
          if (!found) {
            writeErr(
              `Unknown scenario "${scenarioId}". Available scenarios: ${formatAvailableScenarioIds()}\n`,
            );
            return 1;
          }
          scenarios = [found];
        }

        const results: ReferenceSmokeResult[] = [];
        for (const scenario of scenarios) {
          results.push(await runReferenceSmoke(scenario));
        }

        const allPassed = results.every(isSmokeResultPassing);
        if (parsed.booleans.has("--json")) {
          writeOut(
            `${JSON.stringify({ passed: allPassed, results }, null, 2)}\n`,
          );
        } else {
          writeOut(formatSmokeTable(results));
        }

        return allPassed ? 0 : 1;
      }

      case "scout-eval": {
        const parsed = parseFlags(
          rest,
          new Set([
            "--case",
            "--category",
            "--model",
            "--thinking",
            "--concurrency",
            "--timeout",
            "--pi-subagents",
            "--out",
          ]),
          new Set(["--replay", "--json"]),
        );
        if (parsed.positionals.length > 0) {
          writeErr(
            `Unexpected positional arguments for scout-eval: ${parsed.positionals.join(" ")} (use --case <id1,id2>)\n`,
          );
          return 1;
        }

        const caseIds = parsed.values
          .get("--case")
          ?.split(",")
          .map((s) => s.trim())
          .filter(Boolean);
        const rawCats = parsed.values
          .get("--category")
          ?.split(",")
          .map((s) => s.trim())
          .filter(Boolean);
        let categories: ScenarioCategory[] | undefined;
        if (rawCats && rawCats.length > 0) {
          categories = [];
          for (const cat of rawCats) {
            if (!VALID_CATEGORIES.has(cat as ScenarioCategory)) {
              writeErr(
                `Invalid category "${cat}". Valid categories: ${[...VALID_CATEGORIES].join(", ")}\n`,
              );
              return 1;
            }
            categories.push(cat as ScenarioCategory);
          }
        }

        const thinking = parseThinkingFlag(parsed.values.get("--thinking"));
        const concurrency = parsePositiveIntFlag(
          parsed.values.get("--concurrency"),
          "--concurrency",
        );
        const timeoutMs = parsePositiveIntFlag(
          parsed.values.get("--timeout"),
          "--timeout",
        );
        const mode = parsed.booleans.has("--replay") ? "replay" : "live";
        const jsonMode = parsed.booleans.has("--json");

        const report = await runScoutEval({
          mode,
          ...(caseIds && caseIds.length > 0 ? { caseIds } : {}),
          ...(categories ? { categories } : {}),
          ...(parsed.values.get("--model")
            ? { model: parsed.values.get("--model") }
            : {}),
          ...(thinking ? { thinking } : {}),
          ...(concurrency !== undefined ? { concurrency } : {}),
          ...(timeoutMs !== undefined ? { timeoutMs } : {}),
          ...(parsed.values.get("--pi-subagents")
            ? { piSubagentsPath: parsed.values.get("--pi-subagents") }
            : {}),
          onCaseFinished: (res, done, total) => {
            if (!jsonMode && mode === "live") {
              const status = res.score
                ? `score=${res.score.compositeScore} route=${res.score.routingCorrect ? "OK" : "MISS"}`
                : `ERROR: ${res.error}`;
              writeErr(`[scout-eval ${done}/${total}] ${res.caseId}: ${status}\n`);
            }
          },
        });

        const markdown = formatScoutEvalMarkdown(report);
        const outArg = parsed.values.get("--out");
        if (outArg) {
          const paths = writeReportPair(outArg, "scout-eval", report, markdown);
          if (!jsonMode) {
            writeErr(`Saved reports: ${paths.jsonPath}, ${paths.mdPath}\n`);
          }
        }

        if (jsonMode) {
          writeOut(`${JSON.stringify(report, null, 2)}\n`);
        } else {
          writeOut(markdown);
        }

        return report.summary.errorCases === 0 &&
          report.summary.schemaValidRate === 1
          ? 0
          : 1;
      }

      case "compare": {
        const parsed = parseFlags(
          rest,
          new Set([
            "--arms",
            "--model",
            "--thinking",
            "--timeout",
            "--pi-subagents",
            "--out",
          ]),
          new Set(["--force-swarm", "--check-fp", "--keep-repos", "--json"]),
          new Set(["--arm-config"]),
        );
        if (parsed.positionals.length > 1) {
          writeErr(
            "Usage: node bench/cli.ts compare [scenarioId1,scenarioId2] [--arms single,troop] [--arm-config <name>=<path-or-json>]... [--model <m>] [--out <path>] [--json]\n",
          );
          return 1;
        }

        const scenarioIds = parsed.positionals[0]
          ?.split(",")
          .map((s) => s.trim())
          .filter(Boolean);
        const armConfigs = parseArmConfigArgs(
          parsed.repeated.get("--arm-config") ?? [],
        );
        const customArmNames = Object.keys(armConfigs);
        const arms = parseCompareArms(
          parsed.values.get("--arms"),
          customArmNames,
        );
        const thinking = parseThinkingFlag(parsed.values.get("--thinking"));
        const timeoutMs = parsePositiveIntFlag(
          parsed.values.get("--timeout"),
          "--timeout",
        );
        const jsonMode = parsed.booleans.has("--json");

        const report = await runCompare({
          ...(scenarioIds && scenarioIds.length > 0 ? { scenarioIds } : {}),
          arms,
          ...(customArmNames.length > 0 ? { armConfigs } : {}),
          ...(parsed.values.get("--model")
            ? { model: parsed.values.get("--model") }
            : {}),
          ...(thinking ? { thinking } : {}),
          ...(timeoutMs !== undefined ? { timeoutMs } : {}),
          ...(parsed.values.get("--pi-subagents")
            ? { piSubagentsPath: parsed.values.get("--pi-subagents") }
            : {}),
          forceSwarm: parsed.booleans.has("--force-swarm"),
          checkFalsePositives: parsed.booleans.has("--check-fp"),
          keepRepos: parsed.booleans.has("--keep-repos"),
          onArmFinished: (res, done, total) => {
            if (!jsonMode) {
              const assertPart =
                res.assertionsPassed !== undefined &&
                res.assertionsTotal !== undefined
                  ? ` (${res.assertionsPassed}/${res.assertionsTotal})`
                  : "";
              writeErr(
                `[compare ${done}/${total}] ${res.scenarioId} (${res.arm}): ${res.passed ? "PASS" : "FAIL"}${assertPart} in ${formatDuration(res.durationMs)} ($${res.estimatedCostUsd.toFixed(4)})\n`,
              );
            }
          },
        });

        const markdown = formatCompareMarkdown(report);
        const outArg = parsed.values.get("--out");
        if (outArg) {
          const paths = writeReportPair(outArg, "compare", report, markdown);
          if (!jsonMode) {
            writeErr(`Saved reports: ${paths.jsonPath}, ${paths.mdPath}\n`);
          }
        }

        if (jsonMode) {
          writeOut(`${JSON.stringify(report, null, 2)}\n`);
        } else {
          writeOut(markdown);
        }

        const allPassed = report.summaries.every(
          (s) => s.total > 0 && s.passed === s.total,
        );
        return allPassed ? 0 : 1;
      }

      default:
        writeErr(
          `Unknown subcommand "${subcommand}".\n\n${formatHelpText()}`,
        );
        return 1;
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    writeErr(`Error: ${msg}\n`);
    return 1;
  }
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return (
      realpathSync(path.resolve(entry)) ===
      realpathSync(fileURLToPath(import.meta.url))
    );
  } catch {
    return pathToFileURL(path.resolve(entry)).href === import.meta.url;
  }
}

if (isMainModule()) {
  runCli(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (err) => {
      const msg = err instanceof Error ? err.message : String(err);
      process.stderr.write(`Fatal error: ${msg}\n`);
      process.exitCode = 1;
    },
  );
}
