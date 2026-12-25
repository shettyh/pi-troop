import { randomUUID } from "node:crypto";
import { countFailedAttempts } from "../dag.ts";
import {
  VERIFIER_VERDICT_JSON_SCHEMA,
  buildFinalVerifierPrompt,
  buildVerifierPrompt,
  selectRetryFailureContext,
  validateFinalVerifierVerdict,
  validateVerifierVerdict,
} from "../prompts.ts";
import type { PassedVerifyCommandSummary } from "../prompts/builders.ts";
import { arbitrateAttemptProposalsOnIntegrate } from "../proposals.ts";
import { readRepoMemory } from "../repo-memory.ts";
import {
  evaluateFinalReviewSkip,
  evaluatePerTaskReviewGate,
  isDocsOnlyPath,
  isTestFilePath,
  selectReviewLenses,
  type DiffFileNumstat,
} from "../review-policy.ts";
import {
  computeUsedDowngradedTier,
  resolveWorkerRoutingForAttempt,
} from "../routing-policy.ts";
import { isRunTerminal } from "../store.ts";
import {
  formatFinalReviewSpawnLabel,
  formatVerifierSpawnLabel,
} from "../task-lookup.ts";
import type {
  AttemptOutcome,
  IntegratedFileStat,
  IntegratedSymbolSummary,
  IntegratedTaskDigest,
  PauseReason,
  ReviewLens,
  RunConfig,
  SwarmRun,
  TaskNode,
  VerifierEscalation,
  VerifierPolicy,
  VerifierVerdict,
  WorkerDifficulty,
} from "../types.ts";
import type { RunVerifyCommandsResult } from "../worktree.ts";
import {
  getVerifyResetConfig,
  nextAttemptNumber,
  nowIso,
  toDelegationToolBudget,
  type ActiveWorkerMeta,
  type ControllerHost,
} from "./types.ts";
import {
  checkCeilingsLocked,
  recordWorkerBounceLocked,
  resetStaleContractTaskInTx,
  verifyPinnedContractsLocked,
  type WorkerBounceOptions,
} from "./worker-lifecycle.ts";

const MAX_VERIFIER_BACKOFF_MS = 2_000;
const ANSI_ESCAPE_RE = /\x1b\[[0-9;]*m/g;
const MAX_VERIFY_SUMMARY_LINE_CHARS = 140;
export const INTEGRATED_DIGEST_MAX_BYTES = 1536;
export const INTEGRATED_DIGEST_MAX_SYMBOLS = 25;
export const INTEGRATED_DIGEST_MAX_FILES = 25;
const INTEGRATED_DIGEST_MAX_SIGNATURE_CHARS = 120;
const INTEGRATED_DIGEST_DIFF_SCAN_MAX_BYTES = 256 * 1024;
const VERIFY_MISSING_BINARY_OUTPUT_RE =
  /\bcommand not found\b|\bnot recognized as an internal or external command\b|\b(?:sh|bash|zsh|dash|ash|ksh):\s*(?:\d+:\s*)?[^:\n]+:\s*not found\b|\b(?:spawn|execFile)(?:Sync)?\b[^\n]*\bENOENT\b|\bENOENT\b[^\n]*\b(?:spawn|execFile)(?:Sync)?\b/i;

/**
 * Detects runtime missing-binary / environment setup errors in a failed
 * verification command (POSIX exit 127, shell `command not found` / `not found`,
 * Windows `not recognized as an internal or external command`, or `ENOENT`
 * while spawning the command). Intentionally ignores ordinary test/runtime
 * file-not-found (`ENOENT: no such file or directory, open ...`) failures so
 * real worker bugs continue through normal `verify_cmd_failed` retries.
 */
export function detectVerifyMissingBinaryError(
  failedCommand: NonNullable<RunVerifyCommandsResult["failedCommand"]> | undefined,
): { reason: string } | null {
  if (!failedCommand || failedCommand.aborted) return null;
  if (failedCommand.exitCode === 127) {
    return { reason: "exit 127 (command not found)" };
  }
  const combinedOutput = [
    failedCommand.stderr.trim(),
    failedCommand.stdout.trim(),
  ]
    .filter(Boolean)
    .join("\n");
  const match = VERIFY_MISSING_BINARY_OUTPUT_RE.exec(combinedOutput);
  if (match) {
    return { reason: match[0] };
  }
  return null;
}

function extractVerifyOutputSummary(
  stdout: string,
  stderr: string,
): string | undefined {
  const cleanLines = (text: string): string[] =>
    text
      .replace(ANSI_ESCAPE_RE, "")
      .split(/\r?\n/)
      .map((line) => line.replace(/\s+/g, " ").trim())
      .filter((line) => line.length > 0);

  const lines = cleanLines(stdout);
  const candidateLines = lines.length > 0 ? lines : cleanLines(stderr);
  if (candidateLines.length === 0) return undefined;

  const tail = candidateLines.slice(-12);
  let tapTests: string | undefined;
  let tapPass: string | undefined;
  let tapFail: string | undefined;
  for (const line of tail) {
    const m = /^#\s*(tests|pass|fail)\s+(\d+)\b/i.exec(line);
    if (!m) continue;
    const key = m[1]!.toLowerCase();
    if (key === "tests") tapTests = m[2];
    else if (key === "pass") tapPass = m[2];
    else if (key === "fail") tapFail = m[2];
  }

  const chosen =
    tapTests !== undefined && tapPass !== undefined
      ? `tests ${tapTests}, pass ${tapPass}${tapFail !== undefined ? `, fail ${tapFail}` : ""}`
      : candidateLines[candidateLines.length - 1]!;

  return chosen.length > MAX_VERIFY_SUMMARY_LINE_CHARS
    ? `${chosen.slice(0, MAX_VERIFY_SUMMARY_LINE_CHARS - 3)}...`
    : chosen;
}

export function summarizePassedVerifyCommands(
  result: RunVerifyCommandsResult | undefined,
): PassedVerifyCommandSummary[] {
  if (!result || !result.ok) return [];
  const summaries: PassedVerifyCommandSummary[] = [];
  for (const cmdRes of result.results) {
    if (cmdRes.exitCode !== 0) continue;
    const summary = extractVerifyOutputSummary(cmdRes.stdout, cmdRes.stderr);
    summaries.push({
      command: cmdRes.command,
      durationMs: cmdRes.durationMs,
      ...(summary !== undefined ? { summary } : {}),
    });
  }
  return summaries;
}

function resolveEffectiveVerifierPolicy(
  config: Pick<RunConfig, "verifierPolicy" | "requireFreshVerifier">,
): VerifierPolicy {
  return config.verifierPolicy ?? (config.requireFreshVerifier ? "always" : "off");
}

function highestTier<T extends "low" | "medium" | "high">(
  tasks: readonly TaskNode[],
  pick: (task: TaskNode) => T | undefined,
): T | undefined {
  let rank = 0;
  for (const t of tasks) {
    const val = pick(t);
    if (val === "high") return "high" as T;
    if (val === "medium") rank = Math.max(rank, 2);
    else if (val === "low") rank = Math.max(rank, 1);
  }
  if (rank === 2) return "medium" as T;
  if (rank === 1) return "low" as T;
  return undefined;
}

function highestDifficulty(
  tasks: readonly TaskNode[],
): WorkerDifficulty | undefined {
  let rank = 0;
  for (const t of tasks) {
    const lastAttemptDiff =
      t.attempts.length > 0
        ? t.attempts[t.attempts.length - 1]?.difficulty
        : undefined;
    const val = lastAttemptDiff ?? t.difficulty;
    if (val === "hard") return "hard";
    if (val === "medium") rank = Math.max(rank, 2);
    else if (val === "easy") rank = Math.max(rank, 1);
  }
  if (rank === 2) return "medium";
  if (rank === 1) return "easy";
  return undefined;
}

async function resetStaleVerifyingTaskLocked(
  host: ControllerHost,
  args: {
    task: TaskNode;
    attemptNum: number;
    staleFromVersion: number;
    expectedIntegrationSha: string;
    summary: string;
    note: string;
  },
): Promise<void> {
  await host.worktree.rollbackWorkerWorktree(
    host.runId,
    args.task.id,
    args.expectedIntegrationSha,
  );
  host.store.transaction(() => {
    resetStaleContractTaskInTx(
      host.store,
      args.task,
      args.attemptNum,
      args.staleFromVersion,
      args.expectedIntegrationSha,
      args.summary,
      args.note,
      nowIso(),
    );
    host.applyRecomputedStates();
  });
  host.appendAudit({
    type: "attempt_recorded",
    taskId: args.task.id,
    attempt: args.attemptNum,
    outcome: "contract_blocked",
    summary: args.summary,
    verifiedIntegrationSha: args.expectedIntegrationSha,
  });
  if (args.task.leaseHeld) {
    host.appendAudit({
      type: "lease_released",
      taskId: args.task.id,
      ownedPaths: [...args.task.ownedPaths],
      reason: "stale_contract_version",
    });
  }
  host.emitStateChange();
}

function formatFinalReviewFailureDiagnostic(
  verdict: VerifierVerdict,
  lenses: readonly ReviewLens[],
): string {
  const lines: string[] = [];
  if (verdict.blockers.length > 0) {
    for (const b of verdict.blockers) {
      const loc = b.line !== undefined ? `${b.path}:${b.line}` : b.path;
      lines.push(
        `- [${b.category}] ${loc}: ${b.description}\n  Required fix: ${b.requiredFix}`,
      );
    }
  }
  if (verdict.escalation) {
    const esc = verdict.escalation;
    const extra = [
      esc.upstreamTaskId ? `upstreamTaskId=${esc.upstreamTaskId}` : "",
      esc.affectedPaths?.length
        ? `affectedPaths=${esc.affectedPaths.join(", ")}`
        : "",
    ]
      .filter(Boolean)
      .join(", ");
    lines.push(
      `- [escalation:${esc.kind}] ${esc.summary}${extra ? ` (${extra})` : ""}`,
    );
  }
  const errorText =
    lines.join("\n") || "Final adversarial review rejected the integrated diff.";
  const lensTag = lenses.length > 0 ? ` (lenses: ${lenses.join(", ")})` : "";
  return `Final adversarial review failed${lensTag}:\n${errorText}`;
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<boolean> {
  if (ms <= 0 || signal.aborted) {
    return Promise.resolve(!signal.aborted);
  }
  return new Promise<boolean>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);
    timer.unref?.();
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export interface ExtractIntegratedTaskDigestInput {
  diffPatch: string;
  numstat?: readonly DiffFileNumstat[];
  maxBytes?: number;
  maxSymbols?: number;
  maxFiles?: number;
}

const TS_JS_EXT_RE = /\.(?:d\.(?:[cm]?ts)|[cm]?ts|tsx|[cm]?js|jsx)$/i;
const PYTHON_EXT_RE = /\.pyi?$/i;
const GO_EXT_RE = /\.go$/i;
const RUST_EXT_RE = /\.rs$/i;

const TS_JS_EXPORT_DECL_RE =
  /^\s{0,2}(export\s+(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(?:type|interface|class|function|const|let|var|enum|namespace)\s+[A-Za-z_$][\w$]*.*)$/;
const TS_JS_EXPORT_REEXPORT_RE =
  /^\s{0,2}(export\s+(?:type\s+)?(?:\{[^}]+\}|\*(?:\s+as\s+[A-Za-z_$][\w$]*)?)(?:\s+from\s+["'][^"']+["'])?)\s*;?$/;
const PYTHON_EXPORT_DECL_RE =
  /^((?:async\s+)?def\s+[A-Za-z][\w]*\b.*|class\s+[A-Za-z][\w]*\b.*)$/;
const GO_EXPORT_DECL_RE =
  /^(func\s+(?:\([^)]*\)\s*)?[A-Z][\w]*\s*(?:\[[^\]]*\])?\s*\(.*|type\s+[A-Z][\w]*\b.*)$/;
const RUST_EXPORT_DECL_RE =
  /^\s{0,4}(pub(?:\([^)]*\))?\s+(?:async\s+)?(?:unsafe\s+)?(?:const\s+)?(?:extern\s+(?:"[^"]*"\s+)?)?(?:fn|struct|enum|trait|type)\s+[A-Za-z_][\w]*\b.*)$/;

function normalizeDigestPath(raw: string): string {
  return raw
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\.\//, "")
    .replace(/\/+/g, "/");
}

function unquoteDigestPath(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed
      .slice(1, -1)
      .replace(/\\"/g, '"')
      .replace(/\\\\/g, "\\");
  }
  return trimmed;
}

function stripTrailingInlineComment(line: string, marker: "//" | "#"): string {
  let inSingle = false;
  let inDouble = false;
  let inBacktick = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (inSingle) {
      if (ch === "\\" && i + 1 < line.length) i++;
      else if (ch === "'") inSingle = false;
      continue;
    }
    if (inDouble) {
      if (ch === "\\" && i + 1 < line.length) i++;
      else if (ch === '"') inDouble = false;
      continue;
    }
    if (inBacktick) {
      if (ch === "\\" && i + 1 < line.length) i++;
      else if (ch === "`") inBacktick = false;
      continue;
    }
    if (ch === "'") inSingle = true;
    else if (ch === '"') inDouble = true;
    else if (ch === "`") inBacktick = true;
    else if (marker === "//" && ch === "/" && line[i + 1] === "/") {
      return line.slice(0, i);
    } else if (marker === "#" && ch === "#") {
      return line.slice(0, i);
    }
  }
  return line;
}

function clampSignature(sig: string): string {
  const collapsed = sig.replace(/\s+/g, " ").trim().replace(/;+$/, "").trim();
  if (collapsed.length <= INTEGRATED_DIGEST_MAX_SIGNATURE_CHARS) {
    return collapsed;
  }
  return `${collapsed.slice(0, INTEGRATED_DIGEST_MAX_SIGNATURE_CHARS - 3).trimEnd()}...`;
}

function findTopLevelOpenBraceIndex(sig: string): number {
  let parenDepth = 0;
  let bracketDepth = 0;
  let angleDepth = 0;
  let inSingle = false;
  let inDouble = false;
  let inBacktick = false;
  for (let i = 0; i < sig.length; i++) {
    const ch = sig[i]!;
    if (inSingle) {
      if (ch === "\\" && i + 1 < sig.length) i++;
      else if (ch === "'") inSingle = false;
      continue;
    }
    if (inDouble) {
      if (ch === "\\" && i + 1 < sig.length) i++;
      else if (ch === '"') inDouble = false;
      continue;
    }
    if (inBacktick) {
      if (ch === "\\" && i + 1 < sig.length) i++;
      else if (ch === "`") inBacktick = false;
      continue;
    }
    if (ch === "'") inSingle = true;
    else if (ch === '"') inDouble = true;
    else if (ch === "`") inBacktick = true;
    else if (ch === "=" && sig[i + 1] === ">") i++;
    else if (ch === "(") parenDepth++;
    else if (ch === ")" && parenDepth > 0) parenDepth--;
    else if (ch === "[") bracketDepth++;
    else if (ch === "]" && bracketDepth > 0) bracketDepth--;
    else if (ch === "<") angleDepth++;
    else if (ch === ">" && angleDepth > 0) angleDepth--;
    else if (
      ch === "{" &&
      parenDepth === 0 &&
      bracketDepth === 0 &&
      angleDepth === 0
    ) {
      return i;
    }
  }
  return -1;
}

function stripPythonHeaderColonAndBody(sig: string): string {
  let parenDepth = 0;
  let bracketDepth = 0;
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < sig.length; i++) {
    const ch = sig[i]!;
    if (inSingle) {
      if (ch === "\\" && i + 1 < sig.length) i++;
      else if (ch === "'") inSingle = false;
      continue;
    }
    if (inDouble) {
      if (ch === "\\" && i + 1 < sig.length) i++;
      else if (ch === '"') inDouble = false;
      continue;
    }
    if (ch === "'") inSingle = true;
    else if (ch === '"') inDouble = true;
    else if (ch === "(") parenDepth++;
    else if (ch === ")" && parenDepth > 0) parenDepth--;
    else if (ch === "[") bracketDepth++;
    else if (ch === "]" && bracketDepth > 0) bracketDepth--;
    else if (ch === ":" && parenDepth === 0 && bracketDepth === 0) {
      return sig.slice(0, i).trim();
    }
  }
  return sig.trim();
}

function extractSymbolSignatureFromAddedLine(
  filePath: string,
  rawLine: string,
): string | null {
  if (TS_JS_EXT_RE.test(filePath)) {
    const clean = stripTrailingInlineComment(rawLine, "//").trimEnd();
    const reexportMatch = TS_JS_EXPORT_REEXPORT_RE.exec(clean);
    if (reexportMatch) {
      return clampSignature(reexportMatch[1]!);
    }
    const declMatch = TS_JS_EXPORT_DECL_RE.exec(clean);
    if (!declMatch) return null;
    let sig = declMatch[1]!.replace(/\s+/g, " ").trim();
    if (/\b(?:function|class|enum|namespace|interface)\b/.test(sig)) {
      const braceIdx = findTopLevelOpenBraceIndex(sig);
      if (braceIdx !== -1) sig = sig.slice(0, braceIdx).trim();
    } else if (/\b(?:const|let|var)\b/.test(sig)) {
      const arrowBodyIdx = sig.indexOf("=>");
      if (arrowBodyIdx !== -1) {
        sig = sig.slice(0, arrowBodyIdx + 2).trim();
      } else {
        const eqIdx = sig.indexOf("=");
        if (eqIdx !== -1) {
          const rhs = sig.slice(eqIdx + 1).trim();
          if (
            rhs.length === 0 ||
            rhs.startsWith("{") ||
            rhs.startsWith("[") ||
            rhs.startsWith("(") ||
            rhs.startsWith("new ") ||
            rhs.startsWith("function") ||
            rhs.startsWith("async ") ||
            sig.length > 80
          ) {
            sig = sig.slice(0, eqIdx).trim();
          }
        }
      }
    } else if (/\btype\b/.test(sig)) {
      if (sig.endsWith("=")) {
        sig = sig.slice(0, -1).trim();
      } else if (sig.endsWith("{")) {
        sig = sig.slice(0, -1).trim();
      }
    }
    return sig.length > 0 ? clampSignature(sig) : null;
  }

  if (PYTHON_EXT_RE.test(filePath)) {
    const clean = stripTrailingInlineComment(rawLine, "#").trimEnd();
    const match = PYTHON_EXPORT_DECL_RE.exec(clean);
    if (!match) return null;
    const sig = stripPythonHeaderColonAndBody(match[1]!);
    return sig.length > 0 ? clampSignature(sig) : null;
  }

  if (GO_EXT_RE.test(filePath)) {
    const clean = stripTrailingInlineComment(rawLine, "//").trimEnd();
    const match = GO_EXPORT_DECL_RE.exec(clean);
    if (!match) return null;
    let sig = match[1]!.trim();
    const braceIdx = findTopLevelOpenBraceIndex(sig);
    if (braceIdx !== -1) sig = sig.slice(0, braceIdx).trim();
    return sig.length > 0 ? clampSignature(sig) : null;
  }

  if (RUST_EXT_RE.test(filePath)) {
    const clean = stripTrailingInlineComment(rawLine, "//").trimEnd();
    const match = RUST_EXPORT_DECL_RE.exec(clean);
    if (!match) return null;
    let sig = match[1]!.trim();
    const braceIdx = findTopLevelOpenBraceIndex(sig);
    if (braceIdx !== -1) sig = sig.slice(0, braceIdx).trim();
    return sig.length > 0 ? clampSignature(sig) : null;
  }

  return null;
}

function parsePatchFilesForDigest(diffPatch: string): Array<{
  path: string;
  previousPath?: string;
  addedLines: number;
  deletedLines: number;
  isBinary: boolean;
  addedContentLines: string[];
}> {
  if (!diffPatch || diffPatch.trim().length === 0) return [];
  const lines = diffPatch.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
  const out: Array<{
    path: string;
    previousPath?: string;
    addedLines: number;
    deletedLines: number;
    isBinary: boolean;
    addedContentLines: string[];
  }> = [];

  let current: {
    aPath?: string;
    bPath?: string;
    renameTo?: string;
    addedLines: number;
    deletedLines: number;
    isBinary: boolean;
    inHunk: boolean;
    addedContentLines: string[];
  } | null = null;

  const flush = (): void => {
    if (!current) return;
    const resolved =
      current.renameTo && current.renameTo !== "/dev/null"
        ? current.renameTo
        : current.bPath && current.bPath !== "/dev/null"
          ? current.bPath
          : current.aPath && current.aPath !== "/dev/null"
            ? current.aPath
            : undefined;
    if (resolved) {
      const previousPath =
        current.aPath &&
        current.aPath !== "/dev/null" &&
        current.aPath !== resolved
          ? current.aPath
          : undefined;
      out.push({
        path: resolved,
        ...(previousPath ? { previousPath } : {}),
        addedLines: current.addedLines,
        deletedLines: current.deletedLines,
        isBinary: current.isBinary,
        addedContentLines: current.addedContentLines,
      });
    }
    current = null;
  };

  const cleanHeader = (raw: string, prefix: "a" | "b"): string | undefined => {
    const withoutTab = raw.split("\t")[0] ?? "";
    const unq = unquoteDigestPath(withoutTab);
    if (!unq) return undefined;
    if (unq === "/dev/null") return "/dev/null";
    const stripped = unq.startsWith(`${prefix}/`) ? unq.slice(2) : unq;
    const norm = normalizeDigestPath(stripped);
    return norm.length > 0 ? norm : undefined;
  };

  for (const line of lines) {
    if (line.startsWith("diff --git ")) {
      flush();
      current = {
        addedLines: 0,
        deletedLines: 0,
        isBinary: false,
        inHunk: false,
        addedContentLines: [],
      };
      const rest = line.slice("diff --git ".length).trim();
      const bIdx = rest.lastIndexOf(" b/");
      if (bIdx !== -1) {
        current.aPath = cleanHeader(rest.slice(0, bIdx), "a");
        current.bPath = cleanHeader(rest.slice(bIdx + 1), "b");
      }
      continue;
    }
    if (
      line === "GIT binary patch" ||
      (line.startsWith("Binary files ") && line.endsWith(" differ"))
    ) {
      if (!current) {
        current = {
          addedLines: 0,
          deletedLines: 0,
          isBinary: true,
          inHunk: false,
          addedContentLines: [],
        };
      }
      current.isBinary = true;
      current.inHunk = false;
      continue;
    }
    if (line.startsWith("@@ ")) {
      if (!current) {
        current = {
          addedLines: 0,
          deletedLines: 0,
          isBinary: false,
          inHunk: true,
          addedContentLines: [],
        };
      }
      current.inHunk = true;
      continue;
    }
    if (!current || !current.inHunk) {
      if (line.startsWith("rename from ")) {
        if (current) {
          current.aPath = normalizeDigestPath(
            unquoteDigestPath(line.slice("rename from ".length)),
          );
        }
        continue;
      }
      if (line.startsWith("rename to ")) {
        if (current) {
          current.renameTo = normalizeDigestPath(
            unquoteDigestPath(line.slice("rename to ".length)),
          );
        }
        continue;
      }
      if (line.startsWith("--- ")) {
        if (!current) {
          current = {
            addedLines: 0,
            deletedLines: 0,
            isBinary: false,
            inHunk: false,
            addedContentLines: [],
          };
        }
        current.aPath = cleanHeader(line.slice(4), "a");
        continue;
      }
      if (line.startsWith("+++ ")) {
        if (!current) {
          current = {
            addedLines: 0,
            deletedLines: 0,
            isBinary: false,
            inHunk: false,
            addedContentLines: [],
          };
        }
        current.bPath = cleanHeader(line.slice(4), "b");
        continue;
      }
      continue;
    }

    if (current.isBinary) continue;
    if (line.startsWith("+")) {
      current.addedLines += 1;
      current.addedContentLines.push(line.slice(1));
    } else if (line.startsWith("-")) {
      current.deletedLines += 1;
    }
  }
  flush();
  return out;
}

/**
 * Deterministically extracts a compact, byte-bounded `IntegratedTaskDigest`
 * from an integrated task's diff (`--numstat` + added exported symbol signatures)
 * with zero extra LLM calls.
 */
export function extractIntegratedTaskDigest(
  input: ExtractIntegratedTaskDigestInput,
): IntegratedTaskDigest {
  const maxBytes = Math.max(
    64,
    Math.floor(input.maxBytes ?? INTEGRATED_DIGEST_MAX_BYTES),
  );
  const maxSymbols = Math.max(
    0,
    Math.floor(input.maxSymbols ?? INTEGRATED_DIGEST_MAX_SYMBOLS),
  );
  const maxFiles = Math.max(
    0,
    Math.floor(input.maxFiles ?? INTEGRATED_DIGEST_MAX_FILES),
  );

  const patchSections = parsePatchFilesForDigest(input.diffPatch);

  // 1. Build canonical file stats list (prefer authoritative --numstat when provided)
  const rawFiles: IntegratedFileStat[] = [];
  const seenFilePaths = new Set<string>();
  if (input.numstat && input.numstat.length > 0) {
    for (const entry of input.numstat) {
      const normPath = normalizeDigestPath(entry.path);
      if (!normPath || seenFilePaths.has(normPath)) continue;
      seenFilePaths.add(normPath);
      const stat: IntegratedFileStat = {
        path: normPath,
        addedLines: Math.max(0, Math.floor(entry.addedLines)),
        deletedLines: Math.max(0, Math.floor(entry.deletedLines)),
      };
      if (entry.previousPath) {
        const normPrev = normalizeDigestPath(entry.previousPath);
        if (normPrev && normPrev !== normPath) {
          stat.previousPath = normPrev;
        }
      }
      if (entry.isBinary) {
        stat.isBinary = true;
      }
      rawFiles.push(stat);
    }
  } else {
    for (const section of patchSections) {
      if (seenFilePaths.has(section.path)) continue;
      seenFilePaths.add(section.path);
      const stat: IntegratedFileStat = {
        path: section.path,
        addedLines: section.addedLines,
        deletedLines: section.deletedLines,
      };
      if (section.previousPath) {
        stat.previousPath = section.previousPath;
      }
      if (section.isBinary) {
        stat.isBinary = true;
      }
      rawFiles.push(stat);
    }
  }

  // 2. Deterministically extract exported symbol signatures from added non-test/non-docs lines
  const rawSymbols: IntegratedSymbolSummary[] = [];
  const seenSymbolKeys = new Set<string>();
  for (const section of patchSections) {
    if (
      section.isBinary ||
      isDocsOnlyPath(section.path) ||
      isTestFilePath(section.path)
    ) {
      continue;
    }
    for (const addedLine of section.addedContentLines) {
      const signature = extractSymbolSignatureFromAddedLine(
        section.path,
        addedLine,
      );
      if (!signature) continue;
      const dedupeKey = `${section.path}\0${signature}`;
      if (seenSymbolKeys.has(dedupeKey)) continue;
      seenSymbolKeys.add(dedupeKey);
      rawSymbols.push({ file: section.path, signature });
    }
  }

  // 3. Enforce strict file count, symbol count, and serialized UTF-8 byte budget
  const buildCandidate = (
    files: IntegratedFileStat[],
    symbols: IntegratedSymbolSummary[],
  ): IntegratedTaskDigest => {
    const truncatedFilesCount = rawFiles.length - files.length;
    const truncatedSymbolsCount = rawSymbols.length - symbols.length;
    const digest: IntegratedTaskDigest = {
      changedFiles: files,
      exportedSymbols: symbols,
    };
    if (truncatedFilesCount > 0) {
      digest.truncatedFilesCount = truncatedFilesCount;
    }
    if (truncatedSymbolsCount > 0) {
      digest.truncatedSymbolsCount = truncatedSymbolsCount;
    }
    return digest;
  };

  const fits = (
    files: IntegratedFileStat[],
    symbols: IntegratedSymbolSummary[],
  ): boolean =>
    Buffer.byteLength(
      JSON.stringify(buildCandidate(files, symbols)),
      "utf8",
    ) <= maxBytes;

  const selectedFiles: IntegratedFileStat[] = [];
  const selectedSymbols: IntegratedSymbolSummary[] = [];

  // Reserve room for exported symbols when both files and symbols are present
  const fileByteSoftLimit =
    rawSymbols.length > 0 && maxSymbols > 0
      ? Math.max(128, Math.floor(maxBytes * 0.55))
      : maxBytes;

  for (const file of rawFiles) {
    if (selectedFiles.length >= maxFiles) break;
    const nextFiles = [...selectedFiles, file];
    const nextBytes = Buffer.byteLength(
      JSON.stringify(buildCandidate(nextFiles, selectedSymbols)),
      "utf8",
    );
    if (nextBytes > maxBytes) break;
    if (selectedFiles.length > 0 && nextBytes > fileByteSoftLimit) break;
    selectedFiles.push(file);
  }

  for (const sym of rawSymbols) {
    if (selectedSymbols.length >= maxSymbols) break;
    const nextSymbols = [...selectedSymbols, sym];
    if (!fits(selectedFiles, nextSymbols)) break;
    selectedSymbols.push(sym);
  }

  // If room remains after symbols, backfill any skipped files up to maxFiles/maxBytes
  if (selectedFiles.length < Math.min(rawFiles.length, maxFiles)) {
    for (let i = selectedFiles.length; i < Math.min(rawFiles.length, maxFiles); i++) {
      const nextFiles = [...selectedFiles, rawFiles[i]!];
      if (!fits(nextFiles, selectedSymbols)) break;
      selectedFiles.push(rawFiles[i]!);
    }
  }

  return buildCandidate(selectedFiles, selectedSymbols);
}

/**
 * Shared post-CAS SQLite commit & pruning routine for both Step 5 integration
 * and split-brain cold-start recovery.
 */
export async function commitIntegratedTask(
  host: ControllerHost,
  args: {
    task: TaskNode;
    attemptNum: number;
    runId: string | undefined;
    contractVersion: number;
    baseIntegrationSha: string;
    attemptBaseSha: string;
    expectedIntegrationSha: string;
    newIntegrationSha: string;
    workerHeadSha: string | undefined;
    summary: string;
    verdict?: VerifierVerdict;
    diffText?: string;
    integratedDigest?: IntegratedTaskDigest;
    difficulty?: WorkerDifficulty;
    modelUsed?: string;
    thinkingUsed?: string;
    startedAt: string;
    mode: "live" | "recovery";
  },
): Promise<void> {
  const { task, attemptNum } = args;

  let resolvedDigest: IntegratedTaskDigest | undefined = args.integratedDigest;
  if (!resolvedDigest) {
    try {
      if (args.expectedIntegrationSha !== args.newIntegrationSha) {
        const diffInfo = await host.worktree.diffStatAndPatch(
          args.expectedIntegrationSha,
          args.newIntegrationSha,
          INTEGRATED_DIGEST_DIFF_SCAN_MAX_BYTES,
        );
        const extracted = extractIntegratedTaskDigest({
          diffPatch: diffInfo.patch || args.diffText || "",
          numstat: diffInfo.numstat,
        });
        if (
          extracted.changedFiles.length > 0 ||
          extracted.exportedSymbols.length > 0
        ) {
          resolvedDigest = extracted;
        }
      } else if (args.diffText && args.diffText.trim().length > 0) {
        const extracted = extractIntegratedTaskDigest({
          diffPatch: args.diffText,
        });
        if (
          extracted.changedFiles.length > 0 ||
          extracted.exportedSymbols.length > 0
        ) {
          resolvedDigest = extracted;
        }
      }
    } catch {
      if (args.diffText && args.diffText.trim().length > 0) {
        try {
          const fallback = extractIntegratedTaskDigest({
            diffPatch: args.diffText,
          });
          if (
            fallback.changedFiles.length > 0 ||
            fallback.exportedSymbols.length > 0
          ) {
            resolvedDigest = fallback;
          }
        } catch {
          // Best-effort digest extraction must never block Step 5 integration.
        }
      }
    }
  }

  const commit = () => {
    const currentRun = host.requireRun();
    const pinned = host.getPinned();
    const protectedPaths =
      pinned?.protectedPaths ?? currentRun.config.protectedPaths;
    const now = nowIso();

    const result = host.store.transaction(() => {
      host.store.recordAttempt(task.id, {
        attempt: attemptNum,
        runId: args.runId,
        contractVersion: args.contractVersion,
        baseIntegrationSha: args.baseIntegrationSha,
        attemptBaseSha: args.attemptBaseSha,
        verifiedIntegrationSha: args.newIntegrationSha,
        workerHeadSha: args.workerHeadSha,
        outcome: "integrated",
        summary: args.summary,
        verdict: args.verdict,
        ...(args.difficulty !== undefined
          ? { difficulty: args.difficulty }
          : {}),
        ...(args.modelUsed !== undefined ? { modelUsed: args.modelUsed } : {}),
        ...(args.thinkingUsed !== undefined
          ? { thinkingUsed: args.thinkingUsed }
          : {}),
        startedAt: args.startedAt,
        endedAt: now,
      });
      host.store.updateRun({ expectedIntegrationSha: args.newIntegrationSha });
      host.store.updateTask(task.id, {
        status: "integrated",
        leaseHeld: false,
        candidateCommitSha: null,
        activeRunId: null,
        pendingSpawnRequestId: null,
        integratedContractVersion: args.contractVersion,
        ...(resolvedDigest !== undefined
          ? { integratedDigest: resolvedDigest }
          : {}),
      });
      const committedCount = host.store.commitAttemptBlackboard(
        task.id,
        attemptNum,
      );
      host.store.setTaskRetryContext(task.id, null);
      if (host.store.getLastEscalatedTaskId() === task.id) {
        host.store.setLastEscalatedTaskId(null);
      }
      const arbitration = arbitrateAttemptProposalsOnIntegrate(
        host.store,
        host.runId,
        task.id,
        attemptNum,
        {
          proposalPolicy: currentRun.config.proposalPolicy,
          maxProposalDepth: currentRun.config.maxProposalDepth,
          maxProposedTasksPerRun: currentRun.config.maxProposedTasksPerRun,
          protectedPaths: [...protectedPaths],
        },
        { caseInsensitive: host.worktree.caseInsensitive },
      );
      host.applyRecomputedStates();
      return { committedCount, arbitration };
    });

    if (pinned) {
      pinned.expectedIntegrationSha = args.newIntegrationSha;
    }
    host.finalizeProposalArbitrationSideEffects(result.arbitration);

    if (args.mode === "live") {
      host.appendAudit({
        type: "integration_advanced",
        taskId: task.id,
        previousSha: args.expectedIntegrationSha,
        newSha: args.newIntegrationSha,
      });
      host.appendAudit({
        type: "attempt_recorded",
        taskId: task.id,
        attempt: attemptNum,
        outcome: "integrated",
        summary: "Integrated cleanly",
        workerHeadSha: args.workerHeadSha,
        verifiedIntegrationSha: args.newIntegrationSha,
      });
      if (result.committedCount > 0) {
        host.appendAudit({
          type: "blackboard_status_changed",
          taskId: task.id,
          attempt: attemptNum,
          from: "provisional",
          to: "committed",
          count: result.committedCount,
        });
      }
      host.appendAudit({
        type: "lease_released",
        taskId: task.id,
        ownedPaths: [...task.ownedPaths],
        reason: "integrated",
      });
      host.appendAudit({
        type: "task_status_changed",
        taskId: task.id,
        from: "verifying",
        to: "integrated",
      });
      host.emitStateChange();
    }
  };

  if (args.mode === "live") {
    await host.withLock(async () => {
      commit();
    });
  } else {
    commit();
  }

  await host.worktree.pruneWorkerWorktree(host.runId, task.id, true);
  await host.worktree.pruneTaskAttemptRefs(host.runId, task.id);

  if (args.mode === "recovery") {
    host.appendAudit({
      type: "recovery_action",
      action: "split_brain_cas_completed",
      taskId: task.id,
      details: args.newIntegrationSha,
    });
  }
}

async function executeVerifyCommands(
  host: ControllerHost,
  args: {
    phase: "per_merge" | "final";
    taskId?: string;
    verifyWt: string;
    run: SwarmRun;
    targetSha: string;
    taskOwnedPaths?: readonly string[];
    commands: readonly string[];
    signal: AbortSignal;
  },
): Promise<
  | { kind: "blocked"; error: string }
  | { kind: "aborted" }
  | { kind: "ran"; result: RunVerifyCommandsResult }
> {
  if (host.isClosed() || args.signal.aborted) {
    return { kind: "aborted" };
  }

  let prov;
  try {
    prov = await host.worktree.provisionWorktreeDeps(
      args.verifyWt,
      args.run.config,
      {
        baseCommit: args.run.baseCommit,
        targetSha: args.targetSha,
        taskOwnedPaths: args.taskOwnedPaths,
        signal: args.signal,
      },
    );
  } catch (err) {
    if (host.isClosed() || args.signal.aborted) {
      return { kind: "aborted" };
    }
    throw err;
  }
  if (host.isClosed() || args.signal.aborted) {
    return { kind: "aborted" };
  }
  if (prov.strategy === "blocked") {
    return {
      kind: "blocked",
      error:
        prov.error ??
        (args.phase === "final"
          ? "Dependency provisioning blocked in verifying_final"
          : "Dependency provisioning blocked in <verifyWt>"),
    };
  }

  const verifyRes = await host.worktree.runVerifyCommands(
    args.verifyWt,
    args.commands,
    { signal: args.signal },
  );

  for (const cmdRes of verifyRes.results) {
    host.appendAudit({
      type: "verify_command_finished",
      phase: args.phase,
      ...(args.taskId !== undefined ? { taskId: args.taskId } : {}),
      command: cmdRes.command,
      exitCode: cmdRes.exitCode,
      durationMs: cmdRes.durationMs,
      outputSnippet: (cmdRes.stderr || cmdRes.stdout).slice(0, 2000),
      dirtyPaths:
        verifyRes.dirtyPaths.length > 0 ? verifyRes.dirtyPaths : undefined,
    });
  }

  if (host.isClosed() || args.signal.aborted) {
    return { kind: "aborted" };
  }

  return { kind: "ran", result: verifyRes };
}

export async function runMergeLane(
  host: ControllerHost,
  taskId: string,
): Promise<void> {
  const startSnap = await host.withLock(async () => {
    const run = host.requireRun();
    const task = host.store.getTask(taskId);
    if (!task || task.status !== "verifying") return null;
    const allTasks = host.store.listTasks();
    const contractsMarkdown = verifyPinnedContractsLocked(host);
    const attemptNum = nextAttemptNumber(task);
    const events = host.store.readEvents({ resilient: true });
    let spawnedEvent:
      | Extract<import("../types.ts").TroopEvent, { type: "worker_spawned" }>
      | undefined;
    for (let i = events.length - 1; i >= 0; i--) {
      const ev = events[i];
      if (
        ev?.type === "worker_spawned" &&
        ev.taskId === task.id &&
        ev.attempt === attemptNum &&
        (!task.activeRunId || ev.runnerRunId === task.activeRunId)
      ) {
        spawnedEvent = ev;
        break;
      }
    }
    return {
      run,
      task,
      allTasks,
      contractsMarkdown,
      spawnedEvent,
      verifySignal: host.getVerifyAbortSignal(),
    };
  });
  if (!startSnap) return;

  const {
    run,
    task,
    allTasks,
    contractsMarkdown: initialContractsMarkdown,
    spawnedEvent,
    verifySignal,
  } = startSnap;
  const pinned = host.getPinned();
  const expectedIntegrationSha =
    pinned?.expectedIntegrationSha ?? run.expectedIntegrationSha;
  const protectedPaths = pinned?.protectedPaths ?? run.config.protectedPaths;
  const attemptNum = nextAttemptNumber(task);
  const attemptBaseSha = task.attemptBaseSha ?? expectedIntegrationSha;

  // Prefer the actual routing persisted on `worker_spawned` so mid-flight
  // steering/DAG mutations never skew recorded attempt telemetry or review gates.
  const attemptRouting =
    spawnedEvent?.difficulty !== undefined
      ? {
          difficulty: spawnedEvent.difficulty,
          escalatedFrom: spawnedEvent.escalatedFrom,
          model: spawnedEvent.model,
          thinking: spawnedEvent.thinking,
          usedDowngradedTier: computeUsedDowngradedTier(
            run.config,
            spawnedEvent.difficulty,
            spawnedEvent.model !== undefined || spawnedEvent.thinking !== undefined
              ? {
                  ...(spawnedEvent.model !== undefined
                    ? { model: spawnedEvent.model }
                    : {}),
                  ...(spawnedEvent.thinking !== undefined
                    ? { thinking: spawnedEvent.thinking }
                    : {}),
                }
              : undefined,
          ),
        }
      : resolveWorkerRoutingForAttempt({
          config: run.config,
          task,
          allTasks,
          contractsMarkdown: initialContractsMarkdown,
          contractVersion: task.activeContractVersion ?? run.contractVersion,
          repoMemory: readRepoMemory(host.repoRoot),
          attempts: task.attempts,
          retryResetAttempt: task.retryResetAttempt,
          caseInsensitive: host.worktree.caseInsensitive,
        });
  const meta: ActiveWorkerMeta = {
    taskId: task.id,
    attempt: attemptNum,
    requestId: task.pendingSpawnRequestId ?? `merge-${task.id}-${attemptNum}`,
    runnerRunId: task.activeRunId,
    startedAt: spawnedEvent?.timestamp ?? nowIso(),
    baseIntegrationSha: expectedIntegrationSha,
    attemptBaseSha,
    contractVersion: task.activeContractVersion ?? run.contractVersion,
    difficulty: attemptRouting.difficulty,
    ...(attemptRouting.escalatedFrom !== undefined
      ? { escalatedFrom: attemptRouting.escalatedFrom }
      : {}),
    ...(attemptRouting.model !== undefined
      ? { modelUsed: attemptRouting.model }
      : {}),
    ...(attemptRouting.thinking !== undefined
      ? { thinkingUsed: attemptRouting.thinking }
      : {}),
    usedDowngradedTier: attemptRouting.usedDowngradedTier,
  };

  const verifyResetConfig = getVerifyResetConfig(run, pinned);
  const resetVerifyClean = async () => {
    await host.worktree.resetVerifyWorktree(
      host.runId,
      expectedIntegrationSha,
      verifyResetConfig,
      { baseCommit: run.baseCommit },
    );
  };

  const bounceVerifyingTask = async (
    outcome: Exclude<
      AttemptOutcome,
      "integrated" | "interrupted" | "contract_blocked"
    >,
    summary: string,
    opts: WorkerBounceOptions,
  ): Promise<void> => {
    await host.withLock(async () => {
      const live = host.store.getTask(task.id);
      if (!live || live.status !== "verifying") return;
      await recordWorkerBounceLocked(
        host,
        live,
        meta,
        outcome,
        summary,
        task.activeRunId,
        {
          verifiedIntegrationSha: expectedIntegrationSha,
          keepWorktreeOnFailure: true,
          ...opts,
        },
      );
      host.emitStateChange();
    });
  };

  // Record steering note count at verification entry so mid-verify steering
  // re-queues cleanly at Step 5 instead of integrating stale code.
  const initialSteeringNotesCount = task.steeringNotes?.length ?? 0;

  // Stale-contract defense-in-depth check before Step 0.
  if (
    task.activeContractVersion !== undefined &&
    task.activeContractVersion < run.contractVersion
  ) {
    await host.withLock(async () => {
      await resetStaleVerifyingTaskLocked(host, {
        task,
        attemptNum,
        staleFromVersion: meta.contractVersion,
        expectedIntegrationSha,
        summary: `Stale contractVersion v${task.activeContractVersion} < v${run.contractVersion}`,
        note: `Contract amended to v${run.contractVersion}; prior work under v${task.activeContractVersion} was reset cleanly.`,
      });
    });
    return;
  }

  // ---- Step 0: Worker Snapshot & No-op Guard ----
  const priorRetry = selectRetryFailureContext(task, run.contractVersion);
  const lastFailedAttempt =
    priorRetry.kind === "failed_attempt" ? priorRetry.attempt : undefined;

  const snap = await host.worktree.snapshotWorkerWorktree({
    runId: host.runId,
    taskId: task.id,
    attemptBaseSha,
    expectedIntegrationSha,
    contractVersion: run.contractVersion,
    lastFailedAttempt: lastFailedAttempt
      ? {
          attemptBaseSha: lastFailedAttempt.attemptBaseSha,
          verifiedIntegrationSha: lastFailedAttempt.verifiedIntegrationSha,
          contractVersion: lastFailedAttempt.contractVersion,
        }
      : undefined,
  });

  if (!snap.ok) {
    await bounceVerifyingTask("worker_error", snap.summary, {
      workerHeadSha: snap.workerHeadSha,
      rollbackTargetSha: attemptBaseSha,
    });
    return;
  }

  if (!snap.hasDiff) {
    await bounceVerifyingTask(
      "worker_error",
      "Worker produced an empty diff relative to integration merge-base",
      {
        workerHeadSha: snap.workerHeadSha,
        rollbackTargetSha: attemptBaseSha,
      },
    );
    return;
  }

  // ---- Step 1: Strict Scope Check ----
  const scope = await host.worktree.checkScope(
    snap.mergeBaseSha,
    snap.workerHeadSha,
    task.ownedPaths,
    protectedPaths,
  );

  if (!scope.ok) {
    const ref = await host.worktree.pinAttemptRef(
      host.runId,
      task.id,
      attemptNum,
      snap.workerHeadSha,
    );
    const summary = scope.violations
      .map((v) => `${v.path} (${v.reason}): ${v.detail}`)
      .join("\n");
    await bounceVerifyingTask("scope_violation", summary, {
      workerHeadSha: snap.workerHeadSha,
      rollbackTargetSha: attemptBaseSha,
      retryContext: {
        attemptRef: ref,
        violatingPaths: scope.violations.map((v) => v.path),
      },
    });
    return;
  }

  // ---- Step 2: Candidate Squash Merge in <verifyWt> ----
  const cand = await host.worktree.createCandidateCommit({
    runId: host.runId,
    taskId: task.id,
    workerHeadSha: snap.workerHeadSha,
    expectedIntegrationSha,
    ownedPaths: task.ownedPaths,
    protectedPaths,
    config: verifyResetConfig,
    baseCommit: run.baseCommit,
  });

  if (cand.status === "conflict") {
    const ref = await host.worktree.pinAttemptRef(
      host.runId,
      task.id,
      attemptNum,
      snap.workerHeadSha,
    );
    await bounceVerifyingTask("rebase_conflict", cand.summary, {
      workerHeadSha: snap.workerHeadSha,
      rollbackTargetSha: expectedIntegrationSha,
      updateAttemptBaseSha: expectedIntegrationSha,
      retryContext: {
        attemptRef: ref,
        conflictingPaths: cand.conflictingPaths,
        conflictDiff: cand.summary,
      },
    });
    return;
  }

  if (cand.status === "empty") {
    await bounceVerifyingTask("worker_error", cand.summary, {
      workerHeadSha: snap.workerHeadSha,
      rollbackTargetSha: attemptBaseSha,
    });
    return;
  }

  if (cand.status === "scope_violation") {
    const ref = await host.worktree.pinAttemptRef(
      host.runId,
      task.id,
      attemptNum,
      snap.workerHeadSha,
    );
    await bounceVerifyingTask("scope_violation", cand.summary, {
      workerHeadSha: snap.workerHeadSha,
      rollbackTargetSha: attemptBaseSha,
      retryContext: {
        attemptRef: ref,
        violatingPaths: cand.violations.map((v) => v.path),
      },
    });
    return;
  }

  const { candidateCommitSha, diffText } = cand;
  const verifyWt = host.worktree.verifyWorktreePath(host.runId);

  // ---- Step 3: Deterministic Per-Merge Checks ----
  const pinnedFlags = pinned?.taskFlags.get(task.id);
  const taskVerifyCmds = pinnedFlags?.verifyCommands ?? task.verifyCommands ?? [];
  const skipPerMerge =
    pinnedFlags?.skipPerMergeVerify ?? Boolean(task.skipPerMergeVerify);
  const perMergeCmds = skipPerMerge
    ? []
    : (pinned?.perMergeVerifyCommands ?? run.config.perMergeVerifyCommands);
  const allStep3Cmds = [...taskVerifyCmds, ...perMergeCmds];
  let passedStep3VerifyCommands: PassedVerifyCommandSummary[] = [];

  if (allStep3Cmds.length > 0) {
    const execRes = await executeVerifyCommands(host, {
      phase: "per_merge",
      taskId: task.id,
      verifyWt,
      run,
      targetSha: candidateCommitSha,
      taskOwnedPaths: task.ownedPaths,
      commands: allStep3Cmds,
      signal: verifySignal,
    });

    if (execRes.kind === "blocked") {
      await resetVerifyClean();
      await host.withLock(async () => {
        if (host.isClosed()) return;
        const live = host.store.getTask(task.id);
        if (live && live.status === "verifying") {
          host.store.updateTask(task.id, {
            status: "queued_for_merge",
            candidateCommitSha: null,
          });
          host.appendAudit({
            type: "task_status_changed",
            taskId: task.id,
            from: "verifying",
            to: "queued_for_merge",
            reason: "Step 3 dependency provisioning blocked",
          });
        }
        const msg = execRes.error.includes("Ensure repository dependencies")
          ? `Task "${task.id}" (Step 3 verify): ${execRes.error}`
          : `Task "${task.id}" (Step 3 verify): ${execRes.error}. Fix repository dependency setup and resume to continue.`;
        host.setLastDiagnostic(msg);
        host.appendAudit({
          type: "error",
          scope: "worktree_setup",
          taskId: task.id,
          message: msg,
        });
        host.initiateDrainPauseLocked("setup_required", msg);
        host.emitStateChange();
      });
      return;
    }
    if (execRes.kind === "aborted") {
      await resetVerifyClean();
      await host.withLock(async () => {
        if (host.isClosed()) return;
        const live = host.store.getTask(task.id);
        if (!live || live.status !== "verifying") return;
        host.store.updateTask(task.id, {
          status: "queued_for_merge",
          candidateCommitSha: null,
        });
        host.appendAudit({
          type: "task_status_changed",
          taskId: task.id,
          from: "verifying",
          to: "queued_for_merge",
          reason: "Step 3 verification aborted",
        });
        host.emitStateChange();
      });
      return;
    }

    const verifyRes = execRes.result;
    if (!verifyRes.ok) {
      const failedCmd = verifyRes.failedCommand;
      const output = failedCmd
        ? [failedCmd.stdout.trim(), failedCmd.stderr.trim()]
            .filter(Boolean)
            .join("\n")
        : `Verification left unexpected dirty paths: ${verifyRes.dirtyPaths.join(", ")}`;

      const missingBinary = detectVerifyMissingBinaryError(failedCmd);
      if (missingBinary && failedCmd) {
        await resetVerifyClean();
        await host.withLock(async () => {
          if (host.isClosed()) return;
          const live = host.store.getTask(task.id);
          if (live && live.status === "verifying") {
            host.store.updateTask(task.id, {
              status: "queued_for_merge",
              candidateCommitSha: null,
            });
            host.appendAudit({
              type: "task_status_changed",
              taskId: task.id,
              from: "verifying",
              to: "queued_for_merge",
              reason: `Step 3 verification missing binary/runtime environment (${missingBinary.reason})`,
            });
          }
          const detailSuffix = output ? `:\n${output}\n` : ". ";
          const msg = `Task "${task.id}" (Step 3 verify): verification command "${failedCmd.command}" failed due to missing binary or runtime environment (${missingBinary.reason}, exit ${failedCmd.exitCode})${detailSuffix}Install missing dependencies/tools, ensure PATH or worktreeSetupCommand is configured, and resume to continue.`;
          host.setLastDiagnostic(msg);
          host.appendAudit({
            type: "error",
            scope: "worktree_setup",
            taskId: task.id,
            message: msg,
          });
          host.initiateDrainPauseLocked("setup_required", msg);
          host.emitStateChange();
        });
        return;
      }

      const summary = failedCmd
        ? `Command "${failedCmd.command}" failed (exit ${failedCmd.exitCode}):\n${output}`
        : output;

      await host.worktree.rollbackWorkerWorktree(
        host.runId,
        task.id,
        candidateCommitSha,
      );
      await resetVerifyClean();
      await bounceVerifyingTask("verify_cmd_failed", summary, {
        workerHeadSha: snap.workerHeadSha,
        updateAttemptBaseSha: candidateCommitSha,
        retryContext: {
          failedCommand: failedCmd?.command,
          exitCode: failedCmd?.exitCode,
          commandOutput: output,
          dirtyPaths: verifyRes.dirtyPaths,
          diffSummary: diffText.slice(0, 4000),
        },
      });
      return;
    }

    passedStep3VerifyCommands = summarizePassedVerifyCommands(verifyRes);
  }

  // ---- Step 4: Adaptive Per-Task Adversarial Review ----
  const effectivePolicy = resolveEffectiveVerifierPolicy(run.config);
  const taskSkipVerifier =
    pinnedFlags?.skipVerifier ?? Boolean(task.skipVerifier);

  const gateSnap = await host.withLock(async () => {
    const liveRun = host.requireRun();
    const liveTask = host.store.getTask(task.id) ?? task;
    const pendingProposalsCount = host.store.listProposals({
      status: "pending",
      taskId: task.id,
      attempt: attemptNum,
    }).length;
    const contractsMarkdown =
      effectivePolicy === "off" || taskSkipVerifier
        ? undefined
        : verifyPinnedContractsLocked(host);
    return { liveRun, liveTask, pendingProposalsCount, contractsMarkdown };
  });

  const gateDecision = evaluatePerTaskReviewGate({
    policy: effectivePolicy,
    taskSkipVerifier,
    taskSkipPerMergeVerify: skipPerMerge,
    finalAdversarialReviewEnabled: Boolean(
      gateSnap.liveRun.config.finalAdversarialReview,
    ),
    taskRisk: gateSnap.liveTask.risk,
    taskComplexity: gateSnap.liveTask.complexity,
    taskDifficulty: attemptRouting.difficulty,
    usedDowngradedTier: attemptRouting.usedDowngradedTier,
    taskOwnedPaths: gateSnap.liveTask.ownedPaths,
    taskAcceptanceCriteria: gateSnap.liveTask.acceptanceCriteria,
    perMergeVerifyCommandsRan: allStep3Cmds.length,
    perMergeVerifyPassed:
      allStep3Cmds.length > 0 &&
      passedStep3VerifyCommands.length === allStep3Cmds.length,
    priorFailedAttemptCount: countFailedAttempts(gateSnap.liveTask),
    steeringNotesCount: gateSnap.liveTask.steeringNotes?.length ?? 0,
    contractVersion: gateSnap.liveRun.contractVersion,
    pendingProposalsCount: gateSnap.pendingProposalsCount,
    diffText,
    contractsMarkdown: gateSnap.contractsMarkdown,
  });

  let finalVerdict: VerifierVerdict | undefined;

  if (!gateDecision.shouldReview) {
    host.appendAudit({
      type: "verifier_skipped",
      taskId: task.id,
      attempt: attemptNum,
      policy: effectivePolicy,
      reasons: gateDecision.reasons,
    });
  } else {
    const reviewOutcome = await runFreshVerifierStep(host, {
      task: gateSnap.liveTask,
      attemptNum,
      verifyWt,
      diffText,
      reviewLenses: gateDecision.lenses,
      passedVerifyCommands: passedStep3VerifyCommands,
      stepAbortSignal: verifySignal,
    });

    if (reviewOutcome.kind === "return_to_queue_and_pause") {
      await resetVerifyClean();
      await host.withLock(async () => {
        if (host.isClosed()) return;
        const live = host.store.getTask(task.id);
        if (!live || live.status !== "verifying") return;
        host.store.updateTask(task.id, {
          status: "queued_for_merge",
          candidateCommitSha: null,
        });
        host.appendAudit({
          type: "task_status_changed",
          taskId: task.id,
          from: "verifying",
          to: "queued_for_merge",
          reason: reviewOutcome.diagnostic,
        });
        if (reviewOutcome.pauseReason === "verifier_escalation") {
          host.store.setLastEscalatedTaskId(task.id);
          if (reviewOutcome.escalation) {
            host.recordLastEscalation({
              taskId: task.id,
              summary: reviewOutcome.escalation.summary,
            });
          }
        }
        if (reviewOutcome.diagnostic) {
          host.setLastDiagnostic(reviewOutcome.diagnostic);
        }
        if (!isRunTerminal(host.requireRun().status)) {
          host.initiateDrainPauseLocked(
            reviewOutcome.pauseReason,
            reviewOutcome.diagnostic,
          );
        }
        host.emitStateChange();
      });
      return;
    }

    if (reviewOutcome.kind === "rejected") {
      await host.worktree.rollbackWorkerWorktree(
        host.runId,
        task.id,
        candidateCommitSha,
      );
      await resetVerifyClean();
      const summary = reviewOutcome.verdict.blockers
        .map((b) => `[${b.category}] ${b.path}: ${b.description}`)
        .join("\n");
      await bounceVerifyingTask("verifier_rejected", summary, {
        workerHeadSha: snap.workerHeadSha,
        verdict: reviewOutcome.verdict,
        updateAttemptBaseSha: candidateCommitSha,
        retryContext: { diffSummary: diffText.slice(0, 4000) },
      });
      return;
    }

    finalVerdict = reviewOutcome.verdict;
  }

  // ---- Step 5: Atomic CAS Integration ----
  const step5Check = await host.withLock<{
    disposition: "proceed" | "aborted" | "stale_contract" | "steered" | "skip";
    effectiveContractVersion?: number;
    liveContractVersion?: number;
  }>(async () => {
    if (host.isClosed()) {
      return { disposition: "skip" };
    }
    const liveRun = host.requireRun();
    const live = host.store.getTask(task.id);
    if (!live || live.status !== "verifying") {
      return { disposition: "skip" };
    }
    if (verifySignal.aborted || isRunTerminal(liveRun.status)) {
      return { disposition: "aborted" };
    }
    if ((live.steeringNotes?.length ?? 0) > initialSteeringNotesCount) {
      return { disposition: "steered" };
    }
    const effectiveContractVersion =
      live.activeContractVersion ?? meta.contractVersion;
    if (effectiveContractVersion < liveRun.contractVersion) {
      return {
        disposition: "stale_contract",
        effectiveContractVersion,
        liveContractVersion: liveRun.contractVersion,
      };
    }
    host.store.updateTask(task.id, { candidateCommitSha });
    return { disposition: "proceed", effectiveContractVersion };
  });

  if (step5Check.disposition !== "proceed") {
    if (!host.isClosed()) {
      await resetVerifyClean();
    }
    if (step5Check.disposition === "steered") {
      await host.worktree.rollbackWorkerWorktree(
        host.runId,
        task.id,
        attemptBaseSha,
      );
      await host.withLock(async () => {
        if (host.isClosed()) return;
        const liveRun = host.requireRun();
        const live = host.store.getTask(task.id);
        if (!live || live.status !== "verifying") return;
        if (isRunTerminal(liveRun.status)) return;
        host.store.transaction(() => {
          host.store.discardAttemptBlackboard(task.id, attemptNum, false);
          host.store.discardAttemptProposals(
            task.id,
            attemptNum,
            "Steered during verification",
          );
          host.store.updateTask(task.id, {
            status: "ready",
            candidateCommitSha: null,
            activeRunId: null,
            pendingSpawnRequestId: null,
            leaseHeld: false,
          });
          host.applyRecomputedStates();
        });
        host.appendAudit({
          type: "task_status_changed",
          taskId: task.id,
          from: "verifying",
          to: "ready",
          reason: "Operator steering arrived during verification; re-queued cleanly",
        });
        host.emitStateChange();
      });
      return;
    }
    if (step5Check.disposition === "stale_contract") {
      await host.withLock(async () => {
        if (host.isClosed()) return;
        const liveRun = host.requireRun();
        const live = host.store.getTask(task.id);
        if (!live || live.status !== "verifying") return;
        if (isRunTerminal(liveRun.status)) return;
        const staleFromVersion =
          step5Check.effectiveContractVersion ?? meta.contractVersion;
        const liveVersion =
          step5Check.liveContractVersion ?? liveRun.contractVersion;
        await resetStaleVerifyingTaskLocked(host, {
          task: live,
          attemptNum,
          staleFromVersion,
          expectedIntegrationSha,
          summary: `Stale contractVersion v${staleFromVersion} < v${liveVersion} at Step 5 commit`,
          note: `Contract amended to v${liveVersion}; prior work under v${staleFromVersion} was reset cleanly before integration.`,
        });
      });
      return;
    }
    if (step5Check.disposition === "aborted") {
      await host.withLock(async () => {
        if (host.isClosed()) return;
        const liveRun = host.requireRun();
        const live = host.store.getTask(task.id);
        if (!live || live.status !== "verifying") return;
        if (isRunTerminal(liveRun.status)) return;
        host.store.updateTask(task.id, {
          status: "queued_for_merge",
          candidateCommitSha: null,
        });
        host.appendAudit({
          type: "task_status_changed",
          taskId: task.id,
          from: "verifying",
          to: "queued_for_merge",
          reason: "Step 5 integration aborted before CAS",
        });
        host.emitStateChange();
      });
    }
    return;
  }

  const cas = await host.worktree.advanceIntegrationRefCas(
    host.runId,
    candidateCommitSha,
    expectedIntegrationSha,
  );
  if (!cas.ok) {
    await resetVerifyClean();
    await host.withLock(async () => {
      const live = host.store.getTask(task.id);
      if (live && live.status === "verifying") {
        host.store.updateTask(task.id, {
          status: "queued_for_merge",
          candidateCommitSha: null,
        });
      }
      const errMsg =
        cas.error ?? "Integration ref diverged unexpectedly during CAS";
      host.setLastDiagnostic(errMsg);
      host.appendAudit({
        type: "error",
        scope: "cas_integration",
        taskId: task.id,
        message: errMsg,
      });
      host.initiateDrainPauseLocked("integrity_error", errMsg);
      host.emitStateChange();
    });
    return;
  }

  await commitIntegratedTask(host, {
    task,
    attemptNum,
    runId: task.activeRunId,
    contractVersion: step5Check.effectiveContractVersion ?? meta.contractVersion,
    baseIntegrationSha: meta.baseIntegrationSha,
    attemptBaseSha,
    expectedIntegrationSha,
    newIntegrationSha: candidateCommitSha,
    workerHeadSha: snap.workerHeadSha,
    summary: "Integrated cleanly onto integration branch",
    verdict: finalVerdict,
    diffText,
    difficulty: meta.difficulty,
    modelUsed: meta.modelUsed,
    thinkingUsed: meta.thinkingUsed,
    startedAt: meta.startedAt,
    mode: "live",
  });
}

type VerifierLoopOutcome =
  | { kind: "verdict"; verdict: VerifierVerdict; retry: number }
  | { kind: "aborted"; diagnostic: string }
  | { kind: "ceiling_blocked"; pauseReason: PauseReason; diagnostic: string }
  | { kind: "verifier_error"; diagnostic: string };

async function runVerifierRetryLoop<TContext>(
  host: ControllerHost,
  spec: {
    verifyWt: string;
    stepAbortSignal: AbortSignal;
    labelPrefix: string;
    isInterrupted: () => boolean;
    isRunEligibleLocked?: (run: SwarmRun) => boolean;
    loadContextLocked: (run: SwarmRun) => TContext;
    buildPrompt: (ctx: TContext, schemaFeedback: string | undefined) => string;
    nodeId: (retry: number) => string;
    spawnLabel: (retry: number) => string;
    validateOutput: (
      raw: unknown,
    ) =>
      | { ok: true; value: VerifierVerdict }
      | { ok: false; errors: string[] };
    recordErrorAndCheckCircuit?: (
      kind: "spawn" | "schema",
      detail: string,
    ) => string | null;
    onCleanFirstAttempt?: () => void;
    checkInterruptedAfterSpawn?: boolean;
  },
): Promise<VerifierLoopOutcome> {
  const maxRetries = Math.min(
    2,
    Math.max(0, host.requireRun().config.maxVerifierRetries),
  );
  const baseBackoffMs = host.getVerifierRetryBackoffMs();
  let schemaFeedback: string | undefined;
  let forceStructuredOutputOnlyTurn = false;

  const waitRetryBackoff = async (retry: number): Promise<boolean> => {
    const backoffMs = Math.min(
      MAX_VERIFIER_BACKOFF_MS,
      baseBackoffMs * 2 ** retry,
    );
    const okToContinue = await sleepAbortable(backoffMs, spec.stepAbortSignal);
    return okToContinue && !spec.isInterrupted();
  };

  for (let retry = 0; retry <= maxRetries; retry++) {
    if (spec.isInterrupted()) {
      return {
        kind: "aborted",
        diagnostic: `${spec.labelPrefix} interrupted`,
      };
    }

    const preCheck = await host.withLock(async () => {
      const currentRun = host.requireRun();
      if (spec.isRunEligibleLocked && !spec.isRunEligibleLocked(currentRun)) {
        return { aborted: true as const };
      }
      const ceiling = checkCeilingsLocked(currentRun);
      if (ceiling) {
        return {
          aborted: false as const,
          blocked: ceiling as PauseReason,
          effectiveMaxSpawns: currentRun.config.maxTotalSpawns,
        };
      }
      const ctx = spec.loadContextLocked(currentRun);
      host.store.addBudgetUsage(undefined, true);
      return {
        aborted: false as const,
        blocked: null,
        run: currentRun,
        ctx,
      };
    });

    if (preCheck.aborted) {
      return { kind: "aborted", diagnostic: `${spec.labelPrefix} interrupted` };
    }
    if (preCheck.blocked) {
      return {
        kind: "ceiling_blocked",
        pauseReason: preCheck.blocked,
        diagnostic:
          preCheck.blocked === "budget_exceeded"
            ? `Budget ceiling reached before spawning ${spec.labelPrefix}`
            : `Spawn ceiling reached before spawning ${spec.labelPrefix}${preCheck.effectiveMaxSpawns !== undefined ? ` (cap: ${preCheck.effectiveMaxSpawns})` : ""}`,
      };
    }

    const prompt = spec.buildPrompt(preCheck.ctx!, schemaFeedback);
    const roleModel = preCheck.run!.config.roleModels?.["troop-verifier"];
    const verifierToolBudget = forceStructuredOutputOnlyTurn
      ? { hard: 1, block: "*" as const }
      : toDelegationToolBudget(preCheck.run!.config.verifierToolBudget);
    const event = await host.sessions.runDelegation(
      {
        ownerRunId: host.runId,
        nodeId: spec.nodeId(retry),
        requestId: randomUUID(),
        agent: "troop-verifier",
        task: prompt,
        cwd: spec.verifyWt,
        context: "fresh",
        label: spec.spawnLabel(retry),
        model: roleModel?.model,
        thinking: roleModel?.thinking,
        ...(preCheck.run!.config.subagentTimeoutMs !== undefined
          ? { timeoutMs: preCheck.run!.config.subagentTimeoutMs }
          : {}),
        outputSchema: VERIFIER_VERDICT_JSON_SCHEMA,
        ...(verifierToolBudget !== undefined
          ? { toolBudget: verifierToolBudget }
          : {}),
      },
      { signal: spec.stepAbortSignal },
    );

    if (event.usage && !host.isClosed()) {
      await host.withLock(async () => {
        if (host.isClosed()) return;
        const totalBudget = host.store.addBudgetUsage(event.usage, false);
        host.appendAudit({
          type: "budget_updated",
          role: "troop-verifier",
          runnerRunId: event.runId,
          usage: event.usage!,
          totalBudget,
        });
      });
    }

    if (spec.checkInterruptedAfterSpawn && spec.isInterrupted()) {
      return { kind: "aborted", diagnostic: `${spec.labelPrefix} interrupted` };
    }

    if (event.type !== "completed") {
      if (spec.isInterrupted()) {
        return {
          kind: "aborted",
          diagnostic: `${spec.labelPrefix} stopped: ${event.error ?? event.type}`,
        };
      }
      const errText = event.error ?? "unknown error";
      const circuitDiag = spec.recordErrorAndCheckCircuit?.("spawn", errText);
      if (circuitDiag) {
        return { kind: "verifier_error", diagnostic: circuitDiag };
      }
      const hitToolBudget = /tool\s*budget|max\s*tool/i.test(errText);
      forceStructuredOutputOnlyTurn = hitToolBudget;
      schemaFeedback = hitToolBudget
        ? `Previous verifier attempt exhausted tool budget (${errText}). Do NOT call tools; emit ONLY the final VerifierVerdict JSON structured_output immediately.`
        : `Verifier run ended with "${event.type}": ${errText}`;
      if (retry < maxRetries) {
        if (!(await waitRetryBackoff(retry))) {
          return {
            kind: "aborted",
            diagnostic: `${spec.labelPrefix} interrupted during retry backoff`,
          };
        }
        continue;
      }
      return {
        kind: "verifier_error",
        diagnostic: `${spec.labelPrefix} failed after ${retry + 1} attempt(s): ${schemaFeedback}`,
      };
    }

    const validated = spec.validateOutput(event.structuredOutput);
    if (!validated.ok) {
      schemaFeedback = validated.errors.join("\n");
      const circuitDiag = spec.recordErrorAndCheckCircuit?.(
        "schema",
        schemaFeedback,
      );
      if (circuitDiag) {
        return { kind: "verifier_error", diagnostic: circuitDiag };
      }
      if (retry < maxRetries) {
        if (!(await waitRetryBackoff(retry))) {
          return {
            kind: "aborted",
            diagnostic: `${spec.labelPrefix} interrupted during retry backoff`,
          };
        }
        continue;
      }
      return {
        kind: "verifier_error",
        diagnostic: `${spec.labelPrefix} returned invalid VerifierVerdict after ${retry + 1} attempt(s):\n${schemaFeedback}`,
      };
    }

    if (spec.checkInterruptedAfterSpawn && spec.isInterrupted()) {
      return { kind: "aborted", diagnostic: `${spec.labelPrefix} interrupted` };
    }

    if (retry === 0) {
      spec.onCleanFirstAttempt?.();
    }
    return { kind: "verdict", verdict: validated.value, retry };
  }

  return {
    kind: "verifier_error",
    diagnostic: `${spec.labelPrefix} exhausted retries`,
  };
}

function formatEscalationDetail(
  header: string,
  esc: VerifierEscalation,
): string {
  return [
    `${header} (${esc.kind}): ${esc.summary}`,
    esc.upstreamTaskId ? `Upstream task: ${esc.upstreamTaskId}` : "",
    esc.affectedPaths?.length
      ? `Affected paths: ${esc.affectedPaths.join(", ")}`
      : "",
  ]
    .filter(Boolean)
    .join("\n");
}

async function runFreshVerifierStep(
  host: ControllerHost,
  args: {
    task: TaskNode;
    attemptNum: number;
    verifyWt: string;
    diffText: string;
    reviewLenses: readonly ReviewLens[];
    passedVerifyCommands?: readonly PassedVerifyCommandSummary[];
    stepAbortSignal: AbortSignal;
  },
): Promise<
  | { kind: "passed"; verdict: VerifierVerdict }
  | { kind: "rejected"; verdict: VerifierVerdict }
  | {
      kind: "return_to_queue_and_pause";
      pauseReason: PauseReason;
      diagnostic: string;
      escalation?: VerifierEscalation;
    }
> {
  const {
    task,
    attemptNum,
    verifyWt,
    diffText,
    reviewLenses,
    passedVerifyCommands,
    stepAbortSignal,
  } = args;
  const priorRejected = [...task.attempts]
    .reverse()
    .find((a) => a.outcome === "verifier_rejected" && a.verdict)?.verdict;

  const isInterrupted = () =>
    host.isClosed() ||
    stepAbortSignal.aborted ||
    host.getPendingDrainPauseReason() !== null ||
    isRunTerminal(host.requireRun().status);

  const outcome = await runVerifierRetryLoop(host, {
    verifyWt,
    stepAbortSignal,
    labelPrefix: `troop-verifier for task "${task.id}"`,
    isInterrupted,
    loadContextLocked: (currentRun) => ({
      run: currentRun,
      contractsMarkdown: verifyPinnedContractsLocked(host),
      allTasks: host.store.listTasks(),
      blackboardEntries: host.store.readBlackboard({
        callerTaskId: task.id,
        callerAttempt: attemptNum,
      }),
      pendingProposals: host.store.listProposals({
        status: "pending",
        taskId: task.id,
        attempt: attemptNum,
      }),
    }),
    buildPrompt: (ctx, schemaFeedback) =>
      buildVerifierPrompt({
        run: ctx.run,
        task,
        contractsMarkdown: ctx.contractsMarkdown,
        allTasks: ctx.allTasks,
        blackboardEntries: ctx.blackboardEntries,
        diffText,
        subdirPrefix: host.worktree.subdirPrefix,
        priorVerdict: priorRejected,
        schemaFeedback,
        pendingProposals: ctx.pendingProposals,
        reviewLenses,
        passedVerifyCommands,
      }),
    nodeId: (retry) => `${task.id}:verify:${attemptNum}:${retry}`,
    spawnLabel: (retry) => formatVerifierSpawnLabel(task.id, attemptNum, retry),
    validateOutput: (raw) =>
      validateVerifierVerdict(raw, task.ownedPaths, {
        caseInsensitive: host.worktree.caseInsensitive,
      }),
    recordErrorAndCheckCircuit: (kind, detail) => {
      const distinctErrTasks = host.recordVerifierErrorTask(task.id);
      if (distinctErrTasks < 2) return null;
      return kind === "spawn"
        ? `troop-verifier failed consecutively across ${distinctErrTasks} distinct tasks (latest "${task.id}"): ${detail}`
        : `troop-verifier returned invalid VerifierVerdict consecutively across ${distinctErrTasks} distinct tasks (latest "${task.id}"):\n${detail}`;
    },
    onCleanFirstAttempt: () => host.clearVerifierErrorTasks(),
  });

  if (outcome.kind === "aborted") {
    return {
      kind: "return_to_queue_and_pause",
      pauseReason: host.getPendingDrainPauseReason() ?? "user",
      diagnostic: outcome.diagnostic,
    };
  }
  if (outcome.kind === "ceiling_blocked") {
    return {
      kind: "return_to_queue_and_pause",
      pauseReason: outcome.pauseReason,
      diagnostic: outcome.diagnostic,
    };
  }
  if (outcome.kind === "verifier_error") {
    return {
      kind: "return_to_queue_and_pause",
      pauseReason: "verifier_error",
      diagnostic: outcome.diagnostic,
    };
  }

  const { verdict, retry } = outcome;
  host.appendAudit({
    type: "verifier_verdict",
    taskId: task.id,
    attempt: attemptNum,
    verdict,
    lenses: [...reviewLenses],
    verifierRetry: retry,
  });

  if (verdict.pass) {
    return { kind: "passed", verdict };
  }

  if (verdict.escalation) {
    const esc = verdict.escalation;
    const pauseReason: PauseReason =
      esc.kind === "contract_gap"
        ? "contract_amendment"
        : "verifier_escalation";
    const detail = formatEscalationDetail(
      `Verifier escalated task "${task.id}"`,
      esc,
    );

    await host.withLock(async () => {
      host.store.postBlackboardEntry({
        taskId: "controller",
        kind: "warning",
        summary: detail.slice(0, 2000),
        paths: esc.affectedPaths,
      });
    });

    return {
      kind: "return_to_queue_and_pause",
      pauseReason,
      diagnostic: detail,
      escalation: esc,
    };
  }

  return { kind: "rejected", verdict };
}

async function runFinalVerifierStep(
  host: ControllerHost,
  args: {
    verifyWt: string;
    diffText: string;
    diffStat?: string;
    changedFiles?: readonly string[];
    diffTruncated?: boolean;
    lenses: readonly ReviewLens[];
    passedVerifyCommands?: readonly PassedVerifyCommandSummary[];
    stepAbortSignal: AbortSignal;
  },
): Promise<
  | { kind: "passed"; verdict: VerifierVerdict }
  | { kind: "rejected"; verdict: VerifierVerdict }
  | {
      kind: "contract_gap_escalation";
      escalation: VerifierEscalation;
      diagnostic: string;
    }
  | { kind: "aborted" }
  | { kind: "ceiling_blocked"; pauseReason: PauseReason; diagnostic: string }
  | { kind: "verifier_error"; diagnostic: string }
> {
  const {
    verifyWt,
    diffText,
    diffStat,
    changedFiles,
    diffTruncated,
    lenses,
    passedVerifyCommands,
    stepAbortSignal,
  } = args;
  const isInterrupted = () =>
    host.isClosed() ||
    stepAbortSignal.aborted ||
    host.getPendingDrainPauseReason() !== null ||
    host.requireRun().status !== "verifying_final";

  const outcome = await runVerifierRetryLoop(host, {
    verifyWt,
    stepAbortSignal,
    labelPrefix: "Final troop-verifier",
    isInterrupted,
    checkInterruptedAfterSpawn: true,
    isRunEligibleLocked: (currentRun) => currentRun.status === "verifying_final",
    loadContextLocked: (currentRun) => ({
      run: currentRun,
      contractsMarkdown: verifyPinnedContractsLocked(host),
      allTasks: host.store.listTasks(),
      blackboardEntries: host.store.readBlackboard({
        includeProvisional: false,
      }),
    }),
    buildPrompt: (ctx, schemaFeedback) =>
      buildFinalVerifierPrompt({
        run: ctx.run,
        tasks: ctx.allTasks,
        contractsMarkdown: ctx.contractsMarkdown,
        blackboardEntries: ctx.blackboardEntries,
        diffText,
        ...(diffStat !== undefined ? { diffStat } : {}),
        ...(changedFiles !== undefined ? { changedFiles } : {}),
        ...(diffTruncated !== undefined ? { diffTruncated } : {}),
        subdirPrefix: host.worktree.subdirPrefix,
        reviewLenses: lenses,
        schemaFeedback,
        passedVerifyCommands,
      }),
    nodeId: (retry) => `final:verify:${retry}`,
    spawnLabel: (retry) => formatFinalReviewSpawnLabel(retry),
    validateOutput: (raw) => validateFinalVerifierVerdict(raw),
  });

  if (outcome.kind === "aborted") return { kind: "aborted" };
  if (outcome.kind === "ceiling_blocked") return outcome;
  if (outcome.kind === "verifier_error") return outcome;

  const { verdict, retry } = outcome;
  host.appendAudit({
    type: "final_verifier_verdict",
    verdict,
    lenses: [...lenses],
    verifierRetry: retry,
  });

  if (verdict.pass) {
    return { kind: "passed", verdict };
  }
  if (verdict.escalation?.kind === "contract_gap") {
    const esc = verdict.escalation;
    const detail = formatEscalationDetail("Final verifier escalated", esc);

    let abortedDuringLock = false;
    await host.withLock(async () => {
      if (isInterrupted()) {
        abortedDuringLock = true;
        return;
      }
      host.store.postBlackboardEntry({
        taskId: "controller",
        kind: "warning",
        summary: detail.slice(0, 2000),
        paths: esc.affectedPaths,
      });
    });
    if (abortedDuringLock) {
      return { kind: "aborted" };
    }

    return {
      kind: "contract_gap_escalation",
      escalation: esc,
      diagnostic: detail,
    };
  }
  return { kind: "rejected", verdict };
}

export async function runFinalVerification(
  host: ControllerHost,
): Promise<void> {
  const run = host.requireRun();
  const pinned = host.getPinned();
  const verifySignal = host.getVerifyAbortSignal();
  const expectedSha =
    pinned?.expectedIntegrationSha ?? run.expectedIntegrationSha;
  const finalCmds =
    pinned?.finalVerifyCommands ?? run.config.finalVerifyCommands;
  const verifyConfig = getVerifyResetConfig(run, pinned);

  const resetVerifyClean = async () => {
    if (host.isClosed()) return;
    try {
      await host.worktree.resetVerifyWorktree(
        host.runId,
        expectedSha,
        verifyConfig,
        { baseCommit: run.baseCommit },
      );
    } catch {
      // Best-effort cleanup of <verifyWt> when aborted or closing.
    }
  };

  const pauseFinalVerificationOnAbort = async () => {
    await resetVerifyClean();
    await host.withLock(async () => {
      if (host.isClosed()) return;
      const live = host.requireRun();
      if (live.status !== "verifying_final") return;
      const reason = host.getPendingDrainPauseReason() ?? "user";
      host.setPendingDrainPauseReason(null);
      host.transitionToPausedLocked(reason);
    });
  };

  const verifyWt = await host.worktree.resetVerifyWorktree(
    host.runId,
    expectedSha,
    verifyConfig,
    { baseCommit: run.baseCommit },
  );

  if (host.isClosed() || verifySignal.aborted) {
    await pauseFinalVerificationOnAbort();
    return;
  }

  let passedFinalVerifyCommands: PassedVerifyCommandSummary[] = [];

  if (finalCmds.length > 0) {
    const execRes = await executeVerifyCommands(host, {
      phase: "final",
      verifyWt,
      run,
      targetSha: expectedSha,
      commands: finalCmds,
      signal: verifySignal,
    });

    if (execRes.kind === "blocked") {
      await resetVerifyClean();
      await host.withLock(async () => {
        if (
          host.isClosed() ||
          verifySignal.aborted ||
          host.requireRun().status !== "verifying_final"
        ) {
          return;
        }
        const msg = execRes.error.includes("Ensure repository dependencies")
          ? `Final verification: ${execRes.error}`
          : `Final verification: ${execRes.error}. Fix repository dependency setup and resume to continue.`;
        host.setLastDiagnostic(msg);
        host.appendAudit({
          type: "error",
          scope: "worktree_setup",
          message: msg,
        });
        host.emitAlert(msg, "warning");
        host.transitionToPausedLocked("setup_required");
      });
      return;
    }
    if (execRes.kind === "aborted") {
      await pauseFinalVerificationOnAbort();
      return;
    }

    const verifyRes = execRes.result;
    if (!verifyRes.ok) {
      const failed = verifyRes.failedCommand;
      const errorText = failed
        ? [failed.stdout.trim(), failed.stderr.trim()].filter(Boolean).join("\n")
        : `dirty paths: ${verifyRes.dirtyPaths.join(", ")}`;
      const missingBinary = detectVerifyMissingBinaryError(failed);
      if (missingBinary && failed) {
        await resetVerifyClean();
        await host.withLock(async () => {
          if (
            host.isClosed() ||
            verifySignal.aborted ||
            host.requireRun().status !== "verifying_final"
          ) {
            return;
          }
          const detailSuffix = errorText ? `:\n${errorText}\n` : ". ";
          const msg = `Final verification: command "${failed.command}" failed due to missing binary or runtime environment (${missingBinary.reason}, exit ${failed.exitCode})${detailSuffix}Install missing dependencies/tools, ensure PATH or worktreeSetupCommand is configured, and resume to continue.`;
          host.setLastDiagnostic(msg);
          host.appendAudit({
            type: "error",
            scope: "worktree_setup",
            message: msg,
          });
          host.emitAlert(msg, "warning");
          host.transitionToPausedLocked("setup_required");
        });
        return;
      }

      const diag = failed
        ? `Final verification command "${failed.command}" failed (exit ${failed.exitCode}):\n${errorText}`
        : `Final verification left unexpected dirty paths: ${verifyRes.dirtyPaths.join(", ")}`;
      await resetVerifyClean();
      await host.withLock(async () => {
        if (
          host.isClosed() ||
          verifySignal.aborted ||
          host.requireRun().status !== "verifying_final"
        ) {
          return;
        }
        host.handleFinalVerifyFailedLocked(diag);
      });
      return;
    }

    passedFinalVerifyCommands = summarizePassedVerifyCommands(verifyRes);
  }

  // ---- Holistic Final Adversarial Review ----
  if (run.config.finalAdversarialReview === true) {
    if (host.isClosed() || verifySignal.aborted) {
      await pauseFinalVerificationOnAbort();
      return;
    }

    const combinedDiff =
      run.baseCommit === expectedSha
        ? {
            stat: "",
            patch: "",
            truncated: false,
            changedFiles: [] as string[],
            numstat: [],
          }
        : await host.worktree.diffStatAndPatch(run.baseCommit, expectedSha);

    const combinedChangedFiles = combinedDiff.changedFiles ?? [];
    const combinedNumstat = combinedDiff.numstat ?? [];

    if (
      combinedDiff.patch.trim().length > 0 ||
      combinedChangedFiles.length > 0
    ) {
      const lensContext = await host.withLock(async () => {
        const liveRun = host.requireRun();
        const contractsMarkdown = verifyPinnedContractsLocked(host);
        const allTasks = host.store.listTasks();
        return { liveRun, contractsMarkdown, allTasks };
      });

      const skipFinal = evaluateFinalReviewSkip({
        tasks: lensContext.allTasks,
        contractVersion: lensContext.liveRun.contractVersion,
        diffText: combinedDiff.patch,
        changedFiles: combinedChangedFiles,
        numstat: combinedNumstat,
        diffTruncated: combinedDiff.truncated,
      });

      if (skipFinal.shouldSkip) {
        host.appendAudit({
          type: "recovery_action",
          action: "final_verifier_skipped",
          details: skipFinal.reason ?? "redundant_final_review",
        });
      } else {
        const lenses = selectReviewLenses({
          changedFiles: combinedChangedFiles,
          numstat: combinedNumstat,
          diffText: combinedDiff.patch,
          diffTruncated: combinedDiff.truncated,
          ownedPaths: lensContext.allTasks.flatMap((t) => t.ownedPaths),
          taskRisk: highestTier(lensContext.allTasks, (t) => t.risk),
          taskComplexity: highestTier(lensContext.allTasks, (t) => t.complexity),
          taskDifficulty: highestDifficulty(lensContext.allTasks),
          contractsMarkdown: lensContext.contractsMarkdown,
          acceptanceCriteria: lensContext.allTasks.flatMap(
            (t) => t.acceptanceCriteria,
          ),
          hasProdChanges: skipFinal.metrics.hasProdChanges,
          hasTestChanges: skipFinal.metrics.hasTestChanges,
          isFinalReview: true,
        });

        const finalOutcome = await runFinalVerifierStep(host, {
          verifyWt,
          diffText: combinedDiff.patch,
          diffStat: combinedDiff.stat,
          changedFiles: combinedChangedFiles,
          diffTruncated: combinedDiff.truncated,
          lenses,
          passedVerifyCommands: passedFinalVerifyCommands,
          stepAbortSignal: verifySignal,
        });

        if (finalOutcome.kind === "aborted") {
          await pauseFinalVerificationOnAbort();
          return;
        }

        if (
          finalOutcome.kind === "ceiling_blocked" ||
          finalOutcome.kind === "verifier_error" ||
          finalOutcome.kind === "contract_gap_escalation"
        ) {
          const pauseReason: PauseReason =
            finalOutcome.kind === "ceiling_blocked"
              ? finalOutcome.pauseReason
              : finalOutcome.kind === "verifier_error"
                ? "verifier_error"
                : "contract_amendment";
          await resetVerifyClean();
          await host.withLock(async () => {
            if (
              host.isClosed() ||
              verifySignal.aborted ||
              host.requireRun().status !== "verifying_final"
            ) {
              return;
            }
            host.setLastDiagnostic(finalOutcome.diagnostic);
            host.emitAlert(finalOutcome.diagnostic, "warning");
            host.transitionToPausedLocked(pauseReason);
          });
          return;
        }

        if (finalOutcome.kind === "rejected") {
          const diagnostic = formatFinalReviewFailureDiagnostic(
            finalOutcome.verdict,
            lenses,
          );
          await resetVerifyClean();
          await host.withLock(async () => {
            if (
              host.isClosed() ||
              verifySignal.aborted ||
              host.requireRun().status !== "verifying_final"
            ) {
              return;
            }
            host.handleFinalVerifyFailedLocked(diagnostic);
          });
          return;
        }
      }
    }
  }

  if (host.isClosed() || verifySignal.aborted) {
    await pauseFinalVerificationOnAbort();
    return;
  }

  let abortedLate = false;
  await host.withLock(async () => {
    if (host.isClosed()) return;
    const live = host.requireRun();
    if (live.status !== "verifying_final") return;
    if (verifySignal.aborted) {
      abortedLate = true;
      return;
    }
    await host.completeRunLocked();
  });
  if (abortedLate) {
    await pauseFinalVerificationOnAbort();
  }
}
