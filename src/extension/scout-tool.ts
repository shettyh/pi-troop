import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { validateToolBudget } from "../config.ts";
import { toDelegationToolBudget } from "../controller/types.ts";
import { formatUsd } from "../format-utils.ts";
import { buildCleanGitEnv } from "../io.ts";
import { buildScoutResearchPrompt } from "../prompts/builders.ts";
import {
  SLOW_PER_MERGE_COMMAND_MS,
  formatRepoMemoryForScoutPrompt,
  readRepoMemory,
} from "../repo-memory.ts";
import type {
  AgentTelemetryEvent,
  BudgetState,
  RunUsage,
  RunnerAdapter,
  RunnerEvent,
  SpawnRequest,
  ToolBudget,
} from "../types.ts";
import {
  detectSuggestedVerifyCommands,
  loadEffectiveConfig,
  type EffectiveConfigResult,
  type UserConfigOptions,
} from "../user-config.ts";
import { formatError } from "./types.ts";

export interface TroopScoutQueryInput {
  id?: string;
  topic: string;
  question: string;
  focusPaths?: string[];
}

export interface TroopScoutInput {
  queries: TroopScoutQueryInput[];
  includeRepoContext?: boolean;
}

export interface TroopScoutQueryOutcome {
  id: string;
  topic: string;
  ok: boolean;
  findings?: string;
  error?: string;
  skippedReason?: "maxBudgetUsd";
  usage?: RunUsage;
  runId?: string;
}

export interface TroopScoutProgressUpdate {
  content: Array<{ type: "text"; text: string }>;
  details: {
    ownerRunId: string;
    total: number;
    completed: number;
    failed: number;
    running: string[];
  };
}

export interface ExecuteTroopScoutOptions {
  repoRoot: string;
  cwd?: string;
  runner: RunnerAdapter;
  activeRunId?: string;
  activeGoal?: string;
  hasUI?: boolean;
  currentRunCostUsd?: number;
  maxBudgetUsd?: number;
  scoutToolBudget?: ToolBudget | null;
  userConfigOpts?: UserConfigOptions;
  signal?: AbortSignal;
  onUpdate?: (update: TroopScoutProgressUpdate) => void;
  onAgentTelemetry?: (event: AgentTelemetryEvent) => void;
}

export interface TroopScoutResult {
  ok: boolean;
  aborted: boolean;
  ownerRunId: string;
  results: TroopScoutQueryOutcome[];
  usageDelta: BudgetState;
  repoContext?: string;
  text: string;
}

const MAX_DIRTY_PATHS_SHOWN = 8;
const MAX_REPO_MEMORY_FOOTER_CHARS = 1800;

function computeSubdirPrefix(
  repoRoot: string,
  cwd: string | undefined,
): string | undefined {
  if (!cwd) return undefined;
  const rel = path.relative(path.resolve(repoRoot), path.resolve(cwd));
  if (!rel || rel === "." || rel.startsWith("..") || path.isAbsolute(rel)) {
    return undefined;
  }
  return rel.split(path.sep).join("/");
}

function sanitizeQueryId(raw: string | undefined, fallbackIndex: number): string {
  const cleaned = (raw ?? "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned.length > 0 ? cleaned.slice(0, 32) : `q${fallbackIndex + 1}`;
}

function readGitDirtyStatus(repoRoot: string): {
  clean: boolean;
  entries: string[];
  error?: string;
} {
  try {
    const out = execFileSync("git", ["status", "--porcelain"], {
      cwd: repoRoot,
      env: buildCleanGitEnv(),
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    const entries = out
      .split(/\r?\n/)
      .map((line) => line.trimEnd())
      .filter((line) => line.length > 0);
    return { clean: entries.length === 0, entries };
  } catch (err) {
    return { clean: true, entries: [], error: formatError(err) };
  }
}

export function resolveAutoVerifyCommandsForRepo(repoRoot: string): {
  perMerge: string[];
  final: string[];
} {
  const detected = detectSuggestedVerifyCommands(repoRoot);
  const repoMemory = readRepoMemory(repoRoot);
  const slowSet = new Set(repoMemory?.verifiedCommands.slowCommands ?? []);
  const durations = repoMemory?.verifiedCommands.commandDurationsMs ?? {};
  const isSlow = (cmd: string): boolean =>
    slowSet.has(cmd) ||
    (typeof durations[cmd] === "number" &&
      durations[cmd] > SLOW_PER_MERGE_COMMAND_MS);

  const allPerMergeCandidates = Array.from(
    new Set([
      ...detected.perMerge,
      ...(repoMemory?.verifiedCommands.perMerge ?? []),
    ]),
  );
  let perMerge = allPerMergeCandidates.filter((cmd) => !isSlow(cmd));
  if (perMerge.length === 0) {
    perMerge = detected.final.filter((cmd) => !isSlow(cmd));
  }
  const demotedFromPerMerge = allPerMergeCandidates.filter(isSlow);
  const final = Array.from(
    new Set([
      ...detected.final,
      ...demotedFromPerMerge,
      ...(repoMemory?.verifiedCommands.final ?? []),
    ]),
  );
  return { perMerge, final };
}

export function buildTroopRepoContextFooter(
  repoRoot: string,
  effective: EffectiveConfigResult,
): string {
  const cfg = effective.config;
  const autoVerify = resolveAutoVerifyCommandsForRepo(repoRoot);
  const perMergeLabel =
    autoVerify.perMerge.length > 0
      ? `${autoVerify.perMerge.join(" ; ")} (auto-detected)`
      : "(none detected)";
  const finalLabel =
    autoVerify.final.length > 0
      ? `${autoVerify.final.join(" ; ")} (auto-detected)`
      : "(none detected)";

  const lines: string[] = [
    "[TROOP REPO CONTEXT]",
    `Defaults: maxConcurrency=${cfg.maxConcurrency} | autoApply=${cfg.autoApply}`,
    `Protected paths: ${cfg.protectedPaths.join(", ")}`,
    `Verify commands: perMerge=${perMergeLabel} | final=${finalLabel}`,
  ];

  // Working-tree cleanliness status
  const gitStatus = readGitDirtyStatus(repoRoot);
  if (gitStatus.error) {
    lines.push(`Working tree: unable to check git status (${gitStatus.error})`);
  } else if (gitStatus.clean) {
    lines.push("Working tree: clean (matches HEAD)");
  } else {
    const sample = gitStatus.entries.slice(0, MAX_DIRTY_PATHS_SHOWN);
    const extra =
      gitStatus.entries.length > sample.length
        ? ` (+${gitStatus.entries.length - sample.length} more)`
        : "";
    lines.push(
      `Working tree: DIRTY (${gitStatus.entries.length} uncommitted change(s): ${sample.join(", ")}${extra}) — WARNING: troop_dispatch branches from committed HEAD, so uncommitted edits will NOT be visible to workers until committed.`,
    );
  }

  // Compact repository memory summary
  const memory = readRepoMemory(repoRoot);
  const memorySummary = formatRepoMemoryForScoutPrompt(
    memory,
    MAX_REPO_MEMORY_FOOTER_CHARS,
  );
  if (memorySummary) {
    lines.push("", memorySummary);
  }

  return lines.join("\n");
}

function emptyBudgetState(): BudgetState {
  return {
    spawnsUsed: 0,
    inputTokens: 0,
    outputTokens: 0,
    estimatedCostUsd: 0,
  };
}

const isFiniteNonNeg = (v: unknown): v is number =>
  typeof v === "number" && Number.isFinite(v) && v >= 0;

const safeNonNegInt = (v: unknown): number =>
  isFiniteNonNeg(v) ? Math.floor(v) : 0;

function accumulateUsage(target: BudgetState, usage: RunUsage | undefined): void {
  if (!usage) return;
  if (Number.isFinite(usage.inputTokens) && usage.inputTokens > 0) {
    target.inputTokens += Math.floor(usage.inputTokens);
  }
  if (Number.isFinite(usage.outputTokens) && usage.outputTokens > 0) {
    target.outputTokens += Math.floor(usage.outputTokens);
  }
  if (isFiniteNonNeg(usage.cacheReadTokens)) {
    target.cacheReadTokens =
      safeNonNegInt(target.cacheReadTokens) + Math.floor(usage.cacheReadTokens);
  }
  if (isFiniteNonNeg(usage.cacheWriteTokens)) {
    target.cacheWriteTokens =
      safeNonNegInt(target.cacheWriteTokens) +
      Math.floor(usage.cacheWriteTokens);
  }
  if (isFiniteNonNeg(usage.turns)) {
    target.turns = safeNonNegInt(target.turns) + Math.floor(usage.turns);
  }
  if (Number.isFinite(usage.costUsd) && usage.costUsd > 0) {
    target.estimatedCostUsd += usage.costUsd;
  }
}

export function mergeBudgetState(
  base: BudgetState | null | undefined,
  delta: BudgetState,
): BudgetState {
  const merged: BudgetState = {
    spawnsUsed: (base?.spawnsUsed ?? 0) + delta.spawnsUsed,
    inputTokens: (base?.inputTokens ?? 0) + delta.inputTokens,
    outputTokens: (base?.outputTokens ?? 0) + delta.outputTokens,
    estimatedCostUsd: (base?.estimatedCostUsd ?? 0) + delta.estimatedCostUsd,
  };
  if (
    isFiniteNonNeg(base?.cacheReadTokens) ||
    isFiniteNonNeg(delta.cacheReadTokens)
  ) {
    merged.cacheReadTokens =
      safeNonNegInt(base?.cacheReadTokens) +
      safeNonNegInt(delta.cacheReadTokens);
  }
  if (
    isFiniteNonNeg(base?.cacheWriteTokens) ||
    isFiniteNonNeg(delta.cacheWriteTokens)
  ) {
    merged.cacheWriteTokens =
      safeNonNegInt(base?.cacheWriteTokens) +
      safeNonNegInt(delta.cacheWriteTokens);
  }
  if (isFiniteNonNeg(base?.turns) || isFiniteNonNeg(delta.turns)) {
    merged.turns = safeNonNegInt(base?.turns) + safeNonNegInt(delta.turns);
  }
  return merged;
}

function formatScoutFindingsReport(
  outcomes: readonly TroopScoutQueryOutcome[],
  aborted: boolean,
  repoContext?: string,
): string {
  const sections: string[] = [];
  const succeeded = outcomes.filter((r) => r.ok).length;
  const failed = outcomes.length - succeeded;

  const headerSuffix = aborted ? " (aborted)" : "";
  sections.push(
    `# Troop Scout Research Results (${succeeded}/${outcomes.length} succeeded${failed > 0 ? `, ${failed} failed` : ""})${headerSuffix}`,
  );

  for (const item of outcomes) {
    if (item.ok) {
      const body = item.findings?.trim() || "(no output returned)";
      sections.push(`## [${item.id}] ${item.topic}\n${body}`);
    } else if (item.skippedReason === "maxBudgetUsd") {
      sections.push(
        `## [${item.id}] ${item.topic} (SKIPPED — maxBudgetUsd)\n${item.error ?? "Skipped: maxBudgetUsd ceiling reached."}`,
      );
    } else {
      sections.push(
        `## [${item.id}] ${item.topic} (FAILED)\nError: ${item.error ?? "unknown error"}`,
      );
    }
  }

  if (repoContext) {
    sections.push(repoContext);
  }

  return sections.join("\n\n");
}

interface PendingQueryWaiter {
  requestId: string;
  queryId: string;
  topic: string;
  runId?: string;
  settled: boolean;
  telemetryTerminalEmitted?: boolean;
  resolve: (outcome: TroopScoutQueryOutcome) => void;
  onProgress?: (action?: string) => void;
}

export async function executeTroopScout(
  input: TroopScoutInput,
  opts: ExecuteTroopScoutOptions,
): Promise<TroopScoutResult> {
  if (!input || !Array.isArray(input.queries) || input.queries.length === 0) {
    throw new Error("troop_scout requires a non-empty queries array.");
  }

  const normalizedQueries: Array<{
    id: string;
    topic: string;
    question: string;
    focusPaths?: string[];
  }> = [];
  const usedIds = new Set<string>();

  for (let i = 0; i < input.queries.length; i++) {
    const q = input.queries[i];
    if (!q || typeof q !== "object") {
      throw new Error(`queries[${i}] must be an object with topic and question.`);
    }
    const topic = typeof q.topic === "string" ? q.topic.trim() : "";
    const question = typeof q.question === "string" ? q.question.trim() : "";
    if (!topic) {
      throw new Error(`queries[${i}].topic must be a non-empty string.`);
    }
    if (!question) {
      throw new Error(`queries[${i}].question must be a non-empty string.`);
    }
    let id = sanitizeQueryId(q.id, i);
    if (usedIds.has(id)) {
      let suffix = 2;
      while (usedIds.has(`${id}-${suffix}`)) suffix++;
      id = `${id}-${suffix}`;
    }
    usedIds.add(id);

    const focusPaths = Array.isArray(q.focusPaths)
      ? q.focusPaths
          .filter((p): p is string => typeof p === "string" && p.trim().length > 0)
          .map((p) => p.trim())
      : undefined;

    normalizedQueries.push({
      id,
      topic,
      question,
      ...(focusPaths && focusPaths.length > 0 ? { focusPaths } : {}),
    });
  }

  const available = await opts.runner.isAvailable();
  if (!available) {
    throw new Error(
      "troop_scout cannot run: pi-subagents runtime roles are unavailable (ensure pi-subagents >= 0.90.0 is installed and loaded).",
    );
  }

  const effective = loadEffectiveConfig(opts.userConfigOpts);
  const maxConcurrency = Math.max(1, effective.config.maxConcurrency || 4);
  const scoutModelOverride = effective.config.roleModels?.["troop-scout"];
  const resolvedScoutBudget =
    opts.scoutToolBudget === null
      ? undefined
      : opts.scoutToolBudget !== undefined
        ? validateToolBudget(opts.scoutToolBudget, "scoutToolBudget")
        : effective.config.scoutToolBudget;
  const scoutToolBudget = toDelegationToolBudget(resolvedScoutBudget);
  const subdirPrefix = computeSubdirPrefix(opts.repoRoot, opts.cwd);
  const ownerRunId =
    opts.activeRunId?.trim() || `scout-${randomBytes(4).toString("hex")}`;
  const includeRepoContext = input.includeRepoContext !== false;
  const repoContext = includeRepoContext
    ? buildTroopRepoContextFooter(opts.repoRoot, effective)
    : undefined;

  const usageDelta = emptyBudgetState();
  const effectiveMaxBudgetUsd =
    opts.maxBudgetUsd !== undefined
      ? opts.maxBudgetUsd
      : effective.config.maxBudgetUsd;
  const baseCostUsd =
    typeof opts.currentRunCostUsd === "number" &&
    Number.isFinite(opts.currentRunCostUsd) &&
    opts.currentRunCostUsd > 0
      ? opts.currentRunCostUsd
      : 0;
  const isBudgetExceeded = (): boolean =>
    effectiveMaxBudgetUsd !== undefined &&
    baseCostUsd + usageDelta.estimatedCostUsd >= effectiveMaxBudgetUsd;

  if (opts.signal?.aborted) {
    const outcomes: TroopScoutQueryOutcome[] = normalizedQueries.map((q) => ({
      id: q.id,
      topic: q.topic,
      ok: false,
      error: "Aborted before start",
    }));
    return {
      ok: false,
      aborted: true,
      ownerRunId,
      results: outcomes,
      usageDelta,
      ...(repoContext ? { repoContext } : {}),
      text: formatScoutFindingsReport(outcomes, true, repoContext),
    };
  }

  const waitersByRequestId = new Map<string, PendingQueryWaiter>();
  const waitersByRunId = new Map<string, PendingQueryWaiter>();
  const activeRunIds = new Set<string>();
  const runningTopics = new Map<string, string>();
  let completedCount = 0;
  let failedCount = 0;
  let aborted = false;

  const emitProgress = (note?: string): void => {
    if (!opts.onUpdate) return;
    const activeList = [...runningTopics.values()];
    const activeText =
      activeList.length > 0 ? ` | active: ${activeList.slice(0, 3).join(", ")}` : "";
    const suffix = note ? ` — ${note}` : "";
    opts.onUpdate({
      content: [
        {
          type: "text",
          text: `Scouting (${completedCount + failedCount}/${normalizedQueries.length} done${failedCount > 0 ? `, ${failedCount} failed` : ""})${activeText}${suffix}`,
        },
      ],
      details: {
        ownerRunId,
        total: normalizedQueries.length,
        completed: completedCount,
        failed: failedCount,
        running: activeList,
      },
    });
  };

  const settleWaiter = (
    waiter: PendingQueryWaiter,
    outcome: TroopScoutQueryOutcome,
  ): void => {
    if (waiter.settled) return;
    waiter.settled = true;
    waitersByRequestId.delete(waiter.requestId);
    if (waiter.runId) {
      waitersByRunId.delete(waiter.runId);
      activeRunIds.delete(waiter.runId);
    }
    runningTopics.delete(waiter.queryId);
    if (outcome.ok) completedCount++;
    else failedCount++;
    if (!waiter.telemetryTerminalEmitted) {
      waiter.telemetryTerminalEmitted = true;
      const isStopped =
        !outcome.ok &&
        (aborted ||
          outcome.error === "Aborted" ||
          outcome.error === "Scout query was stopped");
      opts.onAgentTelemetry?.({
        kind: "runner_event",
        agentNodeId: `scout:${waiter.queryId}`,
        role: "scout",
        label: waiter.topic,
        scoutId: waiter.queryId,
        ...(scoutModelOverride?.model
          ? { model: scoutModelOverride.model }
          : {}),
        event: {
          type: outcome.ok ? "completed" : isStopped ? "stopped" : "failed",
          runId: outcome.runId ?? waiter.runId ?? waiter.requestId,
          requestId: waiter.requestId,
          ...(outcome.findings !== undefined ? { output: outcome.findings } : {}),
          ...(outcome.error !== undefined ? { error: outcome.error } : {}),
          ...(outcome.usage !== undefined ? { usage: outcome.usage } : {}),
        },
        timestamp: new Date().toISOString(),
      });
    }
    accumulateUsage(usageDelta, outcome.usage);
    emitProgress(`${waiter.queryId}: ${outcome.ok ? "done" : "failed"}`);
    waiter.resolve(outcome);
  };

  const unsubscribe = opts.runner.onEvent((event: RunnerEvent) => {
    const waiter =
      (event.requestId ? waitersByRequestId.get(event.requestId) : undefined) ??
      waitersByRunId.get(event.runId);
    if (!waiter || waiter.settled) return;

    if (!waiter.runId && event.runId) {
      waiter.runId = event.runId;
      waitersByRunId.set(event.runId, waiter);
      activeRunIds.add(event.runId);
    }

    if (event.type === "progress") {
      opts.onAgentTelemetry?.({
        kind: "runner_event",
        agentNodeId: `scout:${waiter.queryId}`,
        role: "scout",
        label: waiter.topic,
        scoutId: waiter.queryId,
        ...(scoutModelOverride?.model
          ? { model: scoutModelOverride.model }
          : {}),
        event,
        timestamp: new Date().toISOString(),
      });
      waiter.onProgress?.(event.currentAction ?? event.toolName);
      return;
    }

    if (event.type === "completed") {
      waiter.telemetryTerminalEmitted = true;
      opts.onAgentTelemetry?.({
        kind: "runner_event",
        agentNodeId: `scout:${waiter.queryId}`,
        role: "scout",
        label: waiter.topic,
        scoutId: waiter.queryId,
        ...(scoutModelOverride?.model
          ? { model: scoutModelOverride.model }
          : {}),
        event,
        timestamp: new Date().toISOString(),
      });
      settleWaiter(waiter, {
        id: waiter.queryId,
        topic: waiter.topic,
        ok: true,
        findings: event.output ?? "",
        usage: event.usage,
        runId: waiter.runId ?? event.runId,
      });
    } else if (event.type === "failed" || event.type === "stopped") {
      waiter.telemetryTerminalEmitted = true;
      opts.onAgentTelemetry?.({
        kind: "runner_event",
        agentNodeId: `scout:${waiter.queryId}`,
        role: "scout",
        label: waiter.topic,
        scoutId: waiter.queryId,
        ...(scoutModelOverride?.model
          ? { model: scoutModelOverride.model }
          : {}),
        event,
        timestamp: new Date().toISOString(),
      });
      settleWaiter(waiter, {
        id: waiter.queryId,
        topic: waiter.topic,
        ok: false,
        error:
          event.error ||
          (event.type === "stopped"
            ? "Scout query was stopped"
            : "Scout query failed"),
        usage: event.usage,
        runId: waiter.runId ?? event.runId,
      });
    }
  });

  const onAbort = (): void => {
    aborted = true;
    for (const runId of [...activeRunIds]) {
      void opts.runner.stop(runId).catch(() => {});
    }
    for (const waiter of [...waitersByRequestId.values()]) {
      settleWaiter(waiter, {
        id: waiter.queryId,
        topic: waiter.topic,
        ok: false,
        error: "Aborted",
        runId: waiter.runId,
      });
    }
  };

  opts.signal?.addEventListener("abort", onAbort, { once: true });

  const results = new Array<TroopScoutQueryOutcome>(normalizedQueries.length);
  let nextIndex = 0;

  const runSingleQuery = async (index: number): Promise<TroopScoutQueryOutcome> => {
    const query = normalizedQueries[index]!;
    if (aborted || opts.signal?.aborted) {
      aborted = true;
      return {
        id: query.id,
        topic: query.topic,
        ok: false,
        error: "Aborted",
      };
    }

    if (isBudgetExceeded()) {
      const spent = baseCostUsd + usageDelta.estimatedCostUsd;
      failedCount++;
      emitProgress(`${query.id}: skipped (maxBudgetUsd)`);
      return {
        id: query.id,
        topic: query.topic,
        ok: false,
        skippedReason: "maxBudgetUsd",
        error: `Skipped due to maxBudgetUsd (${formatUsd(effectiveMaxBudgetUsd!)}) reached (spent ${formatUsd(spent)}).`,
      };
    }

    const requestId = `scout-${randomBytes(6).toString("hex")}`;
    const taskPrompt = buildScoutResearchPrompt({
      topic: query.topic,
      question: query.question,
      focusPaths: query.focusPaths,
      subdirPrefix,
      activeGoal: opts.activeGoal,
    });

    runningTopics.set(query.id, query.topic);
    opts.onAgentTelemetry?.({
      kind: "runner_event",
      agentNodeId: `scout:${query.id}`,
      role: "scout",
      label: query.topic,
      scoutId: query.id,
      ...(scoutModelOverride?.model ? { model: scoutModelOverride.model } : {}),
      event: {
        type: "started",
        runId: requestId,
        requestId,
        nodeId: `scout:${query.id}`,
      },
      timestamp: new Date().toISOString(),
    });
    emitProgress(`started ${query.id}`);

    let resolveWaiter!: (outcome: TroopScoutQueryOutcome) => void;
    const completionPromise = new Promise<TroopScoutQueryOutcome>((resolve) => {
      resolveWaiter = resolve;
    });

    const waiter: PendingQueryWaiter = {
      requestId,
      queryId: query.id,
      topic: query.topic,
      settled: false,
      resolve: resolveWaiter,
      onProgress: (action) => {
        if (action) emitProgress(`${query.id}: ${action}`);
      },
    };
    waitersByRequestId.set(requestId, waiter);

    // Strictly delegation mode, read-only troop-scout role, NO outputSchema; apply configured scoutToolBudget (default { soft: 20, hard: 25 }, null = unlimited).
    const spawnReq: SpawnRequest = {
      ownerRunId,
      nodeId: `scout:${query.id}`,
      requestId,
      agent: "troop-scout",
      task: taskPrompt,
      cwd: opts.repoRoot,
      context: "fresh",
      label: `scout: ${query.topic.slice(0, 60)}`,
      ...(scoutModelOverride?.model ? { model: scoutModelOverride.model } : {}),
      ...(scoutModelOverride?.thinking
        ? { thinking: scoutModelOverride.thinking }
        : {}),
      ...(scoutToolBudget !== undefined
        ? { toolBudget: scoutToolBudget }
        : {}),
      ...(effective.config.subagentTimeoutMs !== undefined
        ? { timeoutMs: effective.config.subagentTimeoutMs }
        : {}),
    };

    try {
      const { runId } = await opts.runner.spawn(spawnReq);
      usageDelta.spawnsUsed += 1;
      if (aborted || opts.signal?.aborted) {
        aborted = true;
        void opts.runner.stop(runId).catch(() => {});
        if (!waiter.settled) {
          settleWaiter(waiter, {
            id: query.id,
            topic: query.topic,
            ok: false,
            error: "Aborted",
            runId,
          });
        }
      } else if (!waiter.settled) {
        waiter.runId = runId;
        waitersByRunId.set(runId, waiter);
        activeRunIds.add(runId);
      }
    } catch (err) {
      settleWaiter(waiter, {
        id: query.id,
        topic: query.topic,
        ok: false,
        error: formatError(err),
      });
    }

    const outcome = await completionPromise;
    if (!outcome.usage && outcome.runId) {
      try {
        const st = await opts.runner.status(outcome.runId);
        if (st.usage) {
          outcome.usage = st.usage;
          accumulateUsage(usageDelta, st.usage);
        }
      } catch {
        // Best-effort status fallback for usage metrics.
      }
    }
    return outcome;
  };

  try {
    const workerCount = Math.min(maxConcurrency, normalizedQueries.length);
    const workers: Array<Promise<void>> = [];
    for (let w = 0; w < workerCount; w++) {
      workers.push(
        (async () => {
          while (true) {
            const idx = nextIndex++;
            if (idx >= normalizedQueries.length) break;
            try {
              results[idx] = await runSingleQuery(idx);
            } catch (err) {
              const q = normalizedQueries[idx]!;
              results[idx] = {
                id: q.id,
                topic: q.topic,
                ok: false,
                error: formatError(err),
              };
            }
          }
        })(),
      );
    }
    await Promise.allSettled(workers);
  } finally {
    opts.signal?.removeEventListener("abort", onAbort);
    unsubscribe();
  }

  // Ensure every slot is populated even under unexpected errors.
  for (let i = 0; i < normalizedQueries.length; i++) {
    if (!results[i]) {
      const q = normalizedQueries[i]!;
      results[i] = {
        id: q.id,
        topic: q.topic,
        ok: false,
        error: aborted ? "Aborted" : "No result returned",
      };
    }
  }

  const anySucceeded = results.some((r) => r.ok);
  const text = formatScoutFindingsReport(results, aborted, repoContext);

  return {
    ok: !aborted && anySucceeded,
    aborted,
    ownerRunId,
    results,
    usageDelta,
    ...(repoContext ? { repoContext } : {}),
    text,
  };
}
