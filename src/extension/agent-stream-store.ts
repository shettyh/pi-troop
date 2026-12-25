import { replaceControlCharacters } from "@earendil-works/pi-tui";
import {
  extractTaskFailureReason,
  formatAdvisorModeLabel,
  resolveTaskRoutingInfo,
  type TroopStatusSnapshotLike,
} from "../cli/format.ts";
import type {
  AdvisorConsultationMode,
  AgentTelemetryEvent,
  AttemptOutcome,
  BlackboardEntry,
  BlackboardEntryKind,
  BlackboardEntryStatus,
  RunnerEvent,
  TaskComplexity,
  TaskInspection,
  TaskNode,
  TaskStatus,
  VerifierVerdict,
  WorkerDifficulty,
} from "../types.ts";
import { stripTerminalEscapes } from "./widget.ts";

export type AgentStreamRole =
  | "scout"
  | "worker"
  | "verifier"
  | "final_verifier"
  | "advisor";

export type AgentStreamStatus =
  | "queued"
  | "running"
  | "completed"
  | "failed"
  | "stopped";

export type AgentStreamEntryKind =
  | "status"
  | "action"
  | "output"
  | "verify"
  | "verdict"
  | "steer"
  | "error";

export type AgentTier = "easy" | "medium" | "hard";

export interface AgentStreamEntry {
  ts: string;
  kind: AgentStreamEntryKind;
  text: string;
  toolName?: string;
}

export interface HydratedDependencyInfo {
  id: string;
  status?: TaskStatus;
  title?: string;
}

export interface HydratedAttemptSummary {
  attempt: number;
  outcome: AttemptOutcome;
  summary: string;
  difficulty?: WorkerDifficulty;
  modelUsed?: string;
  thinkingUsed?: string;
  startedAt: string;
  endedAt: string;
  verdict?: VerifierVerdict;
}

export interface HydratedBlackboardNote {
  id: string;
  taskId: string;
  kind: BlackboardEntryKind;
  status: BlackboardEntryStatus;
  summary: string;
  paths?: string[];
  createdAt: string;
}

export interface HydratedTaskContext {
  kind: "worker" | "verifier" | "final_verifier";
  taskId?: string;
  title: string;
  phase?: string;
  status: string;
  description?: string;
  ownedPaths: string[];
  dependsOn: HydratedDependencyInfo[];
  acceptanceCriteria: string[];
  verifyCommands?: string[];
  difficulty?: WorkerDifficulty;
  complexity?: TaskComplexity;
  escalatedFrom?: WorkerDifficulty;
  modelUsed?: string;
  thinkingUsed?: string;
  failureReason?: string;
  steeringNotes: string[];
  attempts: HydratedAttemptSummary[];
  blackboard: HydratedBlackboardNote[];
  activeAction?: string;
  activeToolName?: string;
  activeRecentOutput?: string;
  stalled?: boolean;
  lastDiagnostic?: string;
  hydratedAt: string;
}

export interface AgentStreamMeta {
  agentNodeId: string;
  role: AgentStreamRole;
  label: string;
  taskId?: string;
  taskStatus?: TaskStatus;
  scoutId?: string;
  requestId?: string;
  advisorMode?: AdvisorConsultationMode;
  attempt?: number;
  model?: string;
  thinking?: string;
  tier?: AgentTier;
  escalatedFrom?: AgentTier;
  status: AgentStreamStatus;
  startedAt: string;
  endedAt?: string;
  lastActivityAt: string;
  currentAction?: string;
  toolName?: string;
  stalled?: boolean;
  error?: string;
  estimatedCostUsd?: number;
}

export interface AgentStreamSnapshot {
  meta: AgentStreamMeta;
  entries: readonly AgentStreamEntry[];
  hydratedContext?: HydratedTaskContext;
  truncatedCount: number;
  totalBytes: number;
}

export interface AgentStreamStoreOptions {
  maxEntriesPerAgent?: number;
  maxBytesPerAgent?: number;
}

export interface VerifyCommandStreamInput {
  command: string;
  exitCode: number;
  durationMs?: number;
  outputSnippet?: string;
  dirtyPaths?: readonly string[];
  ts?: string;
}

export const DEFAULT_MAX_STREAM_ENTRIES = 300;
export const DEFAULT_MAX_STREAM_BYTES = 64 * 1024;
const MAX_SINGLE_ENTRY_BYTES = 8 * 1024;

export function scoutAgentNodeId(scoutId: string): string {
  return `scout:${scoutId}`;
}

export function workerAgentNodeId(taskId: string): string {
  return `worker:${taskId}`;
}

export function verifierAgentNodeId(taskId: string): string {
  return `verifier:${taskId}`;
}

export function advisorAgentNodeId(id: string): string {
  return id.startsWith("advisor:") ? id : `advisor:${id}`;
}

export const FINAL_VERIFIER_AGENT_NODE_ID = "verifier:final";

export function normalizeTierLabel(
  raw: string | undefined,
): AgentTier | undefined {
  if (!raw) return undefined;
  const lower = raw.trim().toLowerCase();
  if (lower === "easy" || lower === "low") return "easy";
  if (lower === "medium" || lower === "med") return "medium";
  if (lower === "hard" || lower === "high") return "hard";
  return undefined;
}

function sanitizeMultilineText(raw: string): string {
  const noEsc = stripTerminalEscapes(raw).replace(/\r\n?/g, "\n");
  return noEsc
    .split("\n")
    .map((line) => replaceControlCharacters(line).trimEnd())
    .join("\n")
    .trim();
}

function sanitizeSingleLineText(raw: string): string {
  return replaceControlCharacters(stripTerminalEscapes(raw))
    .replace(/\s+/g, " ")
    .trim();
}

function clampEntryBytes(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) {
    return text;
  }
  const budget = Math.max(4, maxBytes - 3);
  let low = 0;
  let high = text.length;
  while (low < high) {
    const mid = (low + high + 1) >> 1;
    if (Buffer.byteLength(text.slice(0, mid), "utf8") <= budget) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }
  return `${text.slice(0, low).trimEnd()}…`;
}

function entryByteSize(entry: AgentStreamEntry): number {
  return (
    Buffer.byteLength(entry.text, "utf8") +
    Buffer.byteLength(entry.ts, "utf8") +
    (entry.toolName ? Buffer.byteLength(entry.toolName, "utf8") : 0) +
    16
  );
}

/**
 * Computes only the newly revealed lines when `pi-subagents` emits successive
 * `recentOutput` snapshots (prefix growth, rolling tail window, or exact repeat).
 */
export function diffIncrementalOutputLines(
  previousSnapshot: string | undefined,
  nextSnapshot: string,
): string[] {
  const cleanNext = sanitizeMultilineText(nextSnapshot);
  if (!cleanNext) return [];
  if (!previousSnapshot) {
    return cleanNext
      .split("\n")
      .map((line) => line.trimEnd())
      .filter((line) => line.trim().length > 0);
  }
  if (cleanNext === previousSnapshot) {
    return [];
  }

  // Fast path: pure append onto previous snapshot.
  if (cleanNext.startsWith(previousSnapshot)) {
    const suffix = cleanNext.slice(previousSnapshot.length).trim();
    if (!suffix) return [];
    return suffix
      .split("\n")
      .map((line) => line.trimEnd())
      .filter((line) => line.trim().length > 0);
  }

  const prevLines = previousSnapshot
    .split("\n")
    .map((line) => line.trimEnd())
    .filter((line) => line.trim().length > 0);
  const nextLines = cleanNext
    .split("\n")
    .map((line) => line.trimEnd())
    .filter((line) => line.trim().length > 0);

  if (nextLines.length === 0) return [];
  if (prevLines.length === 0) return nextLines;

  // Rolling-window suffix/prefix overlap: find the largest k where the last k
  // lines of prevLines equal the first k lines of nextLines.
  const maxOverlap = Math.min(prevLines.length, nextLines.length);
  for (let overlap = maxOverlap; overlap >= 1; overlap--) {
    let matches = true;
    const prevStart = prevLines.length - overlap;
    for (let i = 0; i < overlap; i++) {
      if (prevLines[prevStart + i] !== nextLines[i]) {
        matches = false;
        break;
      }
    }
    if (matches) {
      return nextLines.slice(overlap);
    }
  }

  // If next is a strict suffix of prev (snapshot shrunk slightly without new lines), skip.
  if (nextLines.length <= prevLines.length) {
    const prevTail = prevLines.slice(prevLines.length - nextLines.length);
    if (prevTail.every((line, idx) => line === nextLines[idx])) {
      return [];
    }
  }

  return nextLines;
}

interface AgentBuffer {
  meta: AgentStreamMeta;
  entries: AgentStreamEntry[];
  entrySizes: number[];
  totalBytes: number;
  truncatedCount: number;
  hydratedContext?: HydratedTaskContext;
  hydratedContextSignature?: string;
  lastOutputSnapshot?: string;
  lastActionSignature?: string;
}

export type AgentStreamUpdateListener = (agentNodeId: string) => void;

export class AgentStreamStore {
  private readonly maxEntries: number;
  private readonly maxBytes: number;
  private readonly buffers = new Map<string, AgentBuffer>();
  private readonly listeners = new Set<AgentStreamUpdateListener>();

  constructor(options?: AgentStreamStoreOptions) {
    this.maxEntries = Math.max(
      1,
      Math.floor(options?.maxEntriesPerAgent ?? DEFAULT_MAX_STREAM_ENTRIES),
    );
    this.maxBytes = Math.max(
      256,
      Math.floor(options?.maxBytesPerAgent ?? DEFAULT_MAX_STREAM_BYTES),
    );
  }

  onUpdate(listener: AgentStreamUpdateListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private notify(agentNodeId: string): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(agentNodeId);
      } catch {
        // Stream UI subscribers must never disrupt telemetry recording.
      }
    }
  }

  private ensureBuffer(
    agentNodeId: string,
    hint?: Partial<AgentStreamMeta>,
  ): AgentBuffer {
    const existing = this.buffers.get(agentNodeId);
    const now = hint?.lastActivityAt ?? new Date().toISOString();
    if (existing) {
      this.mergeMeta(existing.meta, hint, now);
      return existing;
    }

    const inferred = inferRoleFromNodeId(agentNodeId);
    const resolvedRole = hint?.role ?? inferred.role;
    const resolvedAdvisorMode = hint?.advisorMode ?? inferred.advisorMode;
    const defaultLabel =
      resolvedRole === "advisor" && resolvedAdvisorMode && !hint?.label
        ? `advisor (${formatAdvisorModeLabel(resolvedAdvisorMode)})`
        : inferred.label;
    const meta: AgentStreamMeta = {
      agentNodeId,
      role: resolvedRole,
      label: hint?.label ? sanitizeSingleLineText(hint.label) : defaultLabel,
      ...(hint?.taskId !== undefined
        ? { taskId: hint.taskId }
        : inferred.taskId !== undefined
          ? { taskId: inferred.taskId }
          : {}),
      ...(hint?.taskStatus !== undefined
        ? { taskStatus: hint.taskStatus }
        : {}),
      ...(hint?.scoutId !== undefined
        ? { scoutId: hint.scoutId }
        : inferred.scoutId !== undefined
          ? { scoutId: inferred.scoutId }
          : {}),
      ...(hint?.requestId !== undefined
        ? { requestId: hint.requestId }
        : inferred.requestId !== undefined
          ? { requestId: inferred.requestId }
          : {}),
      ...(hint?.advisorMode !== undefined
        ? { advisorMode: hint.advisorMode }
        : inferred.advisorMode !== undefined
          ? { advisorMode: inferred.advisorMode }
          : {}),
      ...(hint?.attempt !== undefined ? { attempt: hint.attempt } : {}),
      ...(hint?.model ? { model: sanitizeSingleLineText(hint.model) } : {}),
      ...(hint?.thinking
        ? { thinking: sanitizeSingleLineText(hint.thinking) }
        : {}),
      ...(hint?.tier ? { tier: hint.tier } : {}),
      ...(hint?.escalatedFrom ? { escalatedFrom: hint.escalatedFrom } : {}),
      status: hint?.status ?? "running",
      startedAt: hint?.startedAt ?? now,
      ...(hint?.endedAt !== undefined ? { endedAt: hint.endedAt } : {}),
      lastActivityAt: now,
      ...(hint?.currentAction
        ? { currentAction: sanitizeSingleLineText(hint.currentAction) }
        : {}),
      ...(hint?.toolName
        ? { toolName: sanitizeSingleLineText(hint.toolName) }
        : {}),
      ...(hint?.stalled !== undefined ? { stalled: hint.stalled } : {}),
      ...(hint?.error ? { error: sanitizeSingleLineText(hint.error) } : {}),
      ...(hint?.estimatedCostUsd !== undefined
        ? { estimatedCostUsd: hint.estimatedCostUsd }
        : {}),
    };

    const buf: AgentBuffer = {
      meta,
      entries: [],
      entrySizes: [],
      totalBytes: 0,
      truncatedCount: 0,
    };
    this.buffers.set(agentNodeId, buf);
    return buf;
  }

  private mergeMeta(
    target: AgentStreamMeta,
    patch: Partial<AgentStreamMeta> | undefined,
    fallbackTs: string,
  ): void {
    if (!patch) return;
    if (patch.role !== undefined) target.role = patch.role;
    if (patch.label !== undefined && patch.label.trim().length > 0) {
      target.label = sanitizeSingleLineText(patch.label);
    }
    if (patch.taskId !== undefined) target.taskId = patch.taskId;
    if (patch.taskStatus !== undefined) target.taskStatus = patch.taskStatus;
    if (patch.scoutId !== undefined) target.scoutId = patch.scoutId;
    if (patch.requestId !== undefined) target.requestId = patch.requestId;
    if (patch.advisorMode !== undefined) target.advisorMode = patch.advisorMode;
    if (patch.attempt !== undefined) target.attempt = patch.attempt;
    if (patch.model !== undefined) {
      const clean = sanitizeSingleLineText(patch.model);
      target.model = clean || undefined;
    }
    if (patch.thinking !== undefined) {
      const clean = sanitizeSingleLineText(patch.thinking);
      target.thinking = clean || undefined;
    }
    if (patch.tier !== undefined) target.tier = patch.tier;
    if (patch.escalatedFrom !== undefined) {
      target.escalatedFrom = patch.escalatedFrom;
    }
    if (patch.status !== undefined) target.status = patch.status;
    if (patch.startedAt !== undefined) target.startedAt = patch.startedAt;
    if ("endedAt" in patch) target.endedAt = patch.endedAt;
    target.lastActivityAt = patch.lastActivityAt ?? fallbackTs;
    if (patch.currentAction !== undefined) {
      const clean = sanitizeSingleLineText(patch.currentAction);
      target.currentAction = clean || undefined;
    }
    if (patch.toolName !== undefined) {
      const clean = sanitizeSingleLineText(patch.toolName);
      target.toolName = clean || undefined;
    }
    if (patch.stalled !== undefined) target.stalled = patch.stalled;
    if (patch.error !== undefined) {
      const clean = sanitizeSingleLineText(patch.error);
      target.error = clean || undefined;
    }
    if (patch.estimatedCostUsd !== undefined) {
      target.estimatedCostUsd = patch.estimatedCostUsd;
    }
  }

  private pushEntry(buf: AgentBuffer, entry: AgentStreamEntry): void {
    const perEntryLimit = Math.min(MAX_SINGLE_ENTRY_BYTES, this.maxBytes);
    const clampedText = clampEntryBytes(entry.text, perEntryLimit);
    const normalized: AgentStreamEntry = {
      ts: entry.ts,
      kind: entry.kind,
      text: clampedText,
      ...(entry.toolName ? { toolName: entry.toolName } : {}),
    };
    const size = entryByteSize(normalized);

    buf.entries.push(normalized);
    buf.entrySizes.push(size);
    buf.totalBytes += size;

    while (
      buf.entries.length > this.maxEntries ||
      (buf.entries.length > 1 && buf.totalBytes > this.maxBytes)
    ) {
      buf.entries.shift();
      const removedSize = buf.entrySizes.shift() ?? 0;
      buf.totalBytes = Math.max(0, buf.totalBytes - removedSize);
      buf.truncatedCount += 1;
    }
  }

  upsertAgent(
    agentNodeId: string,
    patch: Partial<AgentStreamMeta>,
    opts?: { resetOnNewAttempt?: boolean },
  ): AgentStreamMeta {
    const existing = this.buffers.get(agentNodeId);
    const now = patch.lastActivityAt ?? new Date().toISOString();
    if (existing && opts?.resetOnNewAttempt) {
      const isNewAttempt =
        patch.attempt !== undefined &&
        existing.meta.attempt !== undefined &&
        patch.attempt > existing.meta.attempt;
      const isRestartAfterTerminal =
        patch.status === "running" &&
        (existing.meta.status === "completed" ||
          existing.meta.status === "failed" ||
          existing.meta.status === "stopped" ||
          existing.meta.endedAt !== undefined);
      if (isNewAttempt || isRestartAfterTerminal) {
        existing.lastOutputSnapshot = undefined;
        existing.lastActionSignature = undefined;
        existing.meta.endedAt = undefined;
        existing.meta.error = undefined;
        existing.meta.stalled = false;
        existing.meta.currentAction = undefined;
        existing.meta.toolName = undefined;
        this.pushEntry(existing, {
          ts: now,
          kind: "status",
          text: isNewAttempt
            ? `── Attempt #${patch.attempt} started ──`
            : "── Restarted ──",
        });
      }
    }
    const buf = this.ensureBuffer(agentNodeId, patch);
    this.notify(agentNodeId);
    return { ...buf.meta };
  }

  appendEntry(
    agentNodeId: string,
    entry: Omit<AgentStreamEntry, "ts"> & { ts?: string },
    metaHint?: Partial<AgentStreamMeta>,
  ): boolean {
    const cleanText =
      entry.kind === "output" || entry.kind === "verify"
        ? sanitizeMultilineText(entry.text)
        : sanitizeSingleLineText(entry.text);
    if (!cleanText) return false;
    const ts = entry.ts ?? new Date().toISOString();
    const buf = this.ensureBuffer(agentNodeId, {
      ...metaHint,
      lastActivityAt: ts,
    });
    this.pushEntry(buf, {
      ts,
      kind: entry.kind,
      text: cleanText,
      ...(entry.toolName
        ? { toolName: sanitizeSingleLineText(entry.toolName) }
        : {}),
    });
    this.notify(agentNodeId);
    return true;
  }

  appendAction(
    agentNodeId: string,
    action: string,
    toolName?: string,
    ts = new Date().toISOString(),
    metaHint?: Partial<AgentStreamMeta>,
  ): boolean {
    const cleanAction = sanitizeSingleLineText(action);
    if (!cleanAction) return false;
    const cleanTool = toolName ? sanitizeSingleLineText(toolName) : undefined;
    const buf = this.ensureBuffer(agentNodeId, {
      ...metaHint,
      currentAction: cleanAction,
      ...(cleanTool ? { toolName: cleanTool } : {}),
      stalled: false,
      lastActivityAt: ts,
    });
    const sig = `${cleanTool ?? ""}\0${cleanAction}`;
    if (buf.lastActionSignature === sig) {
      return false;
    }
    buf.lastActionSignature = sig;
    this.pushEntry(buf, {
      ts,
      kind: "action",
      text: cleanAction,
      ...(cleanTool ? { toolName: cleanTool } : {}),
    });
    this.notify(agentNodeId);
    return true;
  }

  appendOutputSnapshot(
    agentNodeId: string,
    rawOutput: string,
    ts = new Date().toISOString(),
    metaHint?: Partial<AgentStreamMeta>,
  ): number {
    const cleanNext = sanitizeMultilineText(rawOutput);
    if (!cleanNext) return 0;
    const buf = this.ensureBuffer(agentNodeId, {
      ...metaHint,
      lastActivityAt: ts,
    });
    const newLines = diffIncrementalOutputLines(
      buf.lastOutputSnapshot,
      cleanNext,
    );
    buf.lastOutputSnapshot = cleanNext;
    if (newLines.length === 0) {
      return 0;
    }
    for (const line of newLines) {
      this.pushEntry(buf, {
        ts,
        kind: "output",
        text: line,
      });
    }
    this.notify(agentNodeId);
    return newLines.length;
  }

  recordRunnerEvent(
    agentNodeId: string,
    event: RunnerEvent,
    metaHint?: Partial<AgentStreamMeta>,
    ts = new Date().toISOString(),
  ): void {
    const costPatch =
      event.usage && Number.isFinite(event.usage.costUsd)
        ? { estimatedCostUsd: event.usage.costUsd }
        : {};

    if (event.type === "started") {
      const buf = this.ensureBuffer(agentNodeId, {
        ...metaHint,
        status: "running",
        stalled: false,
        lastActivityAt: ts,
      });
      if (buf.entries.length === 0) {
        const suffix = buf.meta.model ? ` (${buf.meta.model})` : "";
        this.pushEntry(buf, {
          ts,
          kind: "status",
          text: `Started ${buf.meta.label}${suffix}`,
        });
      }
      this.notify(agentNodeId);
      return;
    }

    if (event.type === "progress") {
      let changed = false;
      const buf = this.ensureBuffer(agentNodeId, {
        ...metaHint,
        ...costPatch,
        status: "running",
        stalled: false,
        lastActivityAt: ts,
      });

      if (event.currentAction && event.currentAction.trim().length > 0) {
        const cleanAction = sanitizeSingleLineText(event.currentAction);
        const cleanTool = event.toolName
          ? sanitizeSingleLineText(event.toolName)
          : undefined;
        buf.meta.currentAction = cleanAction;
        if (cleanTool) buf.meta.toolName = cleanTool;
        const sig = `${cleanTool ?? ""}\0${cleanAction}`;
        if (buf.lastActionSignature !== sig) {
          buf.lastActionSignature = sig;
          this.pushEntry(buf, {
            ts,
            kind: "action",
            text: cleanAction,
            ...(cleanTool ? { toolName: cleanTool } : {}),
          });
          changed = true;
        }
      }

      if (event.output && event.output.trim().length > 0) {
        const cleanOutput = sanitizeMultilineText(event.output);
        // Avoid duplicating an output line identical to the current action label.
        const isEchoOfAction =
          buf.meta.currentAction !== undefined &&
          cleanOutput === buf.meta.currentAction;
        if (cleanOutput && !isEchoOfAction) {
          const newLines = diffIncrementalOutputLines(
            buf.lastOutputSnapshot,
            cleanOutput,
          );
          buf.lastOutputSnapshot = cleanOutput;
          for (const line of newLines) {
            this.pushEntry(buf, { ts, kind: "output", text: line });
            changed = true;
          }
        }
      }

      if (changed) {
        this.notify(agentNodeId);
      }
      return;
    }

    // Terminal runner events: completed | failed | stopped
    const terminalStatus: AgentStreamStatus =
      event.type === "completed"
        ? "completed"
        : event.type === "stopped"
          ? "stopped"
          : "failed";
    const buf = this.ensureBuffer(agentNodeId, {
      ...metaHint,
      ...costPatch,
      status: terminalStatus,
      endedAt: ts,
      stalled: false,
      lastActivityAt: ts,
      ...(event.error ? { error: event.error } : {}),
    });

    if (event.output && event.output.trim().length > 0) {
      const cleanOutput = sanitizeMultilineText(event.output);
      if (cleanOutput) {
        const newLines = diffIncrementalOutputLines(
          buf.lastOutputSnapshot,
          cleanOutput,
        );
        buf.lastOutputSnapshot = cleanOutput;
        for (const line of newLines) {
          this.pushEntry(buf, { ts, kind: "output", text: line });
        }
      }
    }

    if (event.type === "completed") {
      this.pushEntry(buf, {
        ts,
        kind: "status",
        text: "Completed",
      });
    } else if (event.type === "stopped") {
      this.pushEntry(buf, {
        ts,
        kind: "status",
        text: event.error
          ? `Stopped: ${sanitizeSingleLineText(event.error)}`
          : "Stopped",
      });
    } else {
      this.pushEntry(buf, {
        ts,
        kind: "error",
        text: event.error
          ? `Failed: ${sanitizeSingleLineText(event.error)}`
          : "Failed",
      });
    }

    this.notify(agentNodeId);
  }

  recordVerifyCommand(
    agentNodeId: string,
    input: VerifyCommandStreamInput,
    metaHint?: Partial<AgentStreamMeta>,
  ): void {
    const ts = input.ts ?? new Date().toISOString();
    const buf = this.ensureBuffer(agentNodeId, {
      ...metaHint,
      lastActivityAt: ts,
    });
    const ok = input.exitCode === 0;
    const durPart =
      input.durationMs !== undefined ? ` (${Math.round(input.durationMs)}ms)` : "";
    const statusWord = ok ? "PASS" : `EXIT ${input.exitCode}`;
    this.pushEntry(buf, {
      ts,
      kind: ok ? "verify" : "error",
      text: `verify [${statusWord}] ${sanitizeSingleLineText(input.command)}${durPart}`,
    });
    if (input.dirtyPaths && input.dirtyPaths.length > 0) {
      this.pushEntry(buf, {
        ts,
        kind: "error",
        text: `dirty paths left by verify: ${input.dirtyPaths.join(", ")}`,
      });
    }
    if (input.outputSnippet && input.outputSnippet.trim().length > 0) {
      const lines = sanitizeMultilineText(input.outputSnippet)
        .split("\n")
        .filter((line) => line.trim().length > 0)
        .slice(-24);
      for (const line of lines) {
        this.pushEntry(buf, { ts, kind: "verify", text: line });
      }
    }
    this.notify(agentNodeId);
  }

  recordVerdict(
    agentNodeId: string,
    verdict: VerifierVerdict,
    opts?: { ts?: string; lenses?: readonly string[]; metaHint?: Partial<AgentStreamMeta> },
  ): void {
    const ts = opts?.ts ?? new Date().toISOString();
    const buf = this.ensureBuffer(agentNodeId, {
      ...opts?.metaHint,
      status: verdict.pass ? "completed" : "failed",
      endedAt: ts,
      lastActivityAt: ts,
    });
    const lensPart =
      opts?.lenses && opts.lenses.length > 0
        ? ` [${opts.lenses.join(", ")}]`
        : "";
    this.pushEntry(buf, {
      ts,
      kind: verdict.pass ? "verdict" : "error",
      text: verdict.pass
        ? `Verdict: PASS${lensPart}`
        : `Verdict: REJECTED (${verdict.blockers.length} blocker${verdict.blockers.length === 1 ? "" : "s"})${lensPart}`,
    });
    for (const blocker of verdict.blockers) {
      const loc =
        blocker.line !== undefined
          ? `${blocker.path}:${blocker.line}`
          : blocker.path;
      this.pushEntry(buf, {
        ts,
        kind: "error",
        text: `[${blocker.category}] ${loc} — ${sanitizeSingleLineText(blocker.description)} (fix: ${sanitizeSingleLineText(blocker.requiredFix)})`,
      });
    }
    if (verdict.escalation) {
      this.pushEntry(buf, {
        ts,
        kind: "error",
        text: `Escalation (${verdict.escalation.kind}): ${sanitizeSingleLineText(verdict.escalation.summary)}`,
      });
    }
    for (const note of verdict.nonBlockingNotes.slice(0, 6)) {
      const clean = sanitizeSingleLineText(note);
      if (clean) {
        this.pushEntry(buf, { ts, kind: "verdict", text: `note: ${clean}` });
      }
    }
    this.notify(agentNodeId);
  }

  recordSteer(
    agentNodeId: string,
    message: string,
    mode?: string,
    ts = new Date().toISOString(),
  ): void {
    const clean = sanitizeSingleLineText(message);
    if (!clean) return;
    const buf = this.ensureBuffer(agentNodeId, { lastActivityAt: ts });
    const modeTag = mode ? ` (${mode})` : "";
    const text = `Steer${modeTag}: ${clean}`;
    // Avoid duplicate steer entries when both controller audit telemetry
    // (`worker_steered`) and local overlay confirmation record the same steer.
    const last = buf.entries[buf.entries.length - 1];
    if (
      last &&
      last.kind === "steer" &&
      (last.text === text || last.text.endsWith(`: ${clean}`))
    ) {
      return;
    }
    this.pushEntry(buf, {
      ts,
      kind: "steer",
      text,
    });
    this.notify(agentNodeId);
  }

  applyTelemetryEvent(ev: AgentTelemetryEvent): void {
    switch (ev.kind) {
      case "runner_event": {
        const metaHint: Partial<AgentStreamMeta> = {
          role: ev.role,
          ...(ev.label ? { label: ev.label } : {}),
          ...(ev.taskId ? { taskId: ev.taskId } : {}),
          ...(ev.scoutId ? { scoutId: ev.scoutId } : {}),
          ...(ev.event.requestId ? { requestId: ev.event.requestId } : {}),
          ...(ev.advisorMode ? { advisorMode: ev.advisorMode } : {}),
          ...(ev.attempt !== undefined ? { attempt: ev.attempt } : {}),
          ...(ev.model ? { model: ev.model } : {}),
          ...(ev.thinking ? { thinking: ev.thinking } : {}),
          ...(ev.tier ? { tier: ev.tier } : {}),
          ...(ev.escalatedFrom ? { escalatedFrom: ev.escalatedFrom } : {}),
        };
        if (ev.event.type === "started") {
          this.upsertAgent(
            ev.agentNodeId,
            {
              ...metaHint,
              ...(ev.role === "worker" ? { taskStatus: "running" as const } : {}),
              status: "running",
              startedAt: ev.timestamp,
              lastActivityAt: ev.timestamp,
            },
            { resetOnNewAttempt: true },
          );
        }
        this.recordRunnerEvent(ev.agentNodeId, ev.event, metaHint, ev.timestamp);
        break;
      }
      case "stalled":
        this.markStalled(ev.agentNodeId, ev.stalled, ev.timestamp);
        break;
      case "verify_command":
        this.recordVerifyCommand(ev.agentNodeId, {
          command: ev.command,
          exitCode: ev.exitCode,
          durationMs: ev.durationMs,
          outputSnippet: ev.outputSnippet,
          dirtyPaths: ev.dirtyPaths,
          ts: ev.timestamp,
        });
        break;
      case "verdict":
        this.recordVerdict(ev.agentNodeId, ev.verdict, {
          ts: ev.timestamp,
          lenses: ev.lenses,
        });
        break;
      case "steer":
        this.recordSteer(ev.agentNodeId, ev.message, ev.mode, ev.timestamp);
        break;
    }
  }

  markStalled(agentNodeId: string, stalled: boolean, ts = new Date().toISOString()): void {
    const buf = this.buffers.get(agentNodeId);
    if (!buf) return;
    buf.meta.stalled = stalled;
    if (stalled) {
      this.pushEntry(buf, {
        ts,
        kind: "error",
        text: "Watchdog flagged agent as stalled",
      });
    }
    this.notify(agentNodeId);
  }

  has(agentNodeId: string): boolean {
    return this.buffers.has(agentNodeId);
  }

  getMeta(agentNodeId: string): AgentStreamMeta | undefined {
    const buf = this.buffers.get(agentNodeId);
    return buf ? { ...buf.meta } : undefined;
  }

  getEntries(agentNodeId: string): readonly AgentStreamEntry[] {
    const buf = this.buffers.get(agentNodeId);
    return buf ? [...buf.entries] : [];
  }

  setHydratedContext(
    agentNodeId: string,
    context: HydratedTaskContext | undefined,
    metaHint?: Partial<AgentStreamMeta>,
  ): boolean {
    const existing = this.buffers.get(agentNodeId);
    const prevMetaSig = existing ? JSON.stringify(existing.meta) : "";
    const prevCtxSig = existing?.hydratedContextSignature ?? "";

    const buf = this.ensureBuffer(agentNodeId, metaHint);
    const nextCtxSig = context
      ? JSON.stringify({ ...context, hydratedAt: "" })
      : "";
    buf.hydratedContext = context ? cloneHydratedTaskContext(context) : undefined;
    buf.hydratedContextSignature = nextCtxSig;

    const nextMetaSig = JSON.stringify(buf.meta);
    const changed = !existing || prevMetaSig !== nextMetaSig || prevCtxSig !== nextCtxSig;
    if (changed) {
      this.notify(agentNodeId);
    }
    return changed;
  }

  /**
   * Hydrates agent metadata and persisted read-only task/verifier/advisor context
   * from a controller snapshot (and optional full SQLite `TaskInspection`), so
   * pending, queued, verifying, blocked, failed, completed, and post-`/reload`
   * tasks show structured details instead of blank stream views without disturbing
   * any live buffered stream entries.
   */
  hydrateFromSnapshot(
    agentNodeId: string,
    snapshot: TroopStatusSnapshotLike,
    opts?: { taskInspection?: TaskInspection | null },
  ): boolean {
    const hydratedAt = new Date().toISOString();

    if (agentNodeId.startsWith("worker:")) {
      const taskId = agentNodeId.slice("worker:".length);
      const task =
        opts?.taskInspection?.task ??
        snapshot.tasks.find((t) => t.id === taskId);
      if (!task) return false;

      const existing = this.buffers.get(agentNodeId);
      const act =
        opts?.taskInspection?.activeActivity ??
        snapshot.activeWorkerActivities?.[taskId];
      const lastAttempt =
        task.attempts.length > 0
          ? task.attempts[task.attempts.length - 1]
          : undefined;
      const routing = resolveTaskRoutingInfo(task, act);
      const failureReason =
        task.status === "failed" || task.status === "blocked"
          ? extractTaskFailureReason(task, snapshot.tasks)
          : undefined;
      const streamStatus = mapTaskStatusToStreamStatus(task.status);

      const startedAt =
        act?.startedAt ??
        (existing?.meta.startedAt ? existing.meta.startedAt : undefined) ??
        lastAttempt?.startedAt ??
        "";
      const endedAt =
        task.status === "running"
          ? undefined
          : (lastAttempt?.endedAt ?? existing?.meta.endedAt);

      const taskById = new Map(snapshot.tasks.map((t) => [t.id, t]));
      const dependsOn: HydratedDependencyInfo[] = task.dependsOn.map((depId) => {
        const dep = taskById.get(depId);
        return {
          id: depId,
          ...(dep ? { status: dep.status, title: sanitizeSingleLineText(dep.title) } : {}),
        };
      });

      const relevantBlackboard = collectRelevantBlackboardEntries(
        task,
        opts?.taskInspection?.blackboard,
        snapshot.recentBlackboard,
      );

      const context: HydratedTaskContext = {
        kind: "worker",
        taskId: task.id,
        title: sanitizeSingleLineText(task.title),
        ...(task.phase?.trim()
          ? { phase: sanitizeSingleLineText(task.phase) }
          : {}),
        status: task.status,
        ...(task.description?.trim()
          ? { description: sanitizeMultilineText(task.description) }
          : {}),
        ownedPaths: [...task.ownedPaths],
        dependsOn,
        acceptanceCriteria: task.acceptanceCriteria
          .map((c) => sanitizeSingleLineText(c))
          .filter((c) => c.length > 0),
        ...(task.verifyCommands && task.verifyCommands.length > 0
          ? { verifyCommands: [...task.verifyCommands] }
          : {}),
        ...(routing.difficulty ? { difficulty: routing.difficulty } : {}),
        ...(task.complexity ? { complexity: task.complexity } : {}),
        ...(routing.escalatedFrom
          ? { escalatedFrom: routing.escalatedFrom }
          : {}),
        ...(routing.modelUsed ? { modelUsed: routing.modelUsed } : {}),
        ...(routing.thinkingUsed ? { thinkingUsed: routing.thinkingUsed } : {}),
        ...(failureReason
          ? { failureReason: sanitizeSingleLineText(failureReason) }
          : {}),
        steeringNotes: (task.steeringNotes ?? [])
          .map((note) => sanitizeSingleLineText(note))
          .filter((note) => note.length > 0),
        attempts: task.attempts.map((att) => ({
          attempt: att.attempt,
          outcome: att.outcome,
          summary: sanitizeMultilineText(att.summary),
          ...(att.difficulty ? { difficulty: att.difficulty } : {}),
          ...(att.modelUsed ? { modelUsed: att.modelUsed } : {}),
          ...(att.thinkingUsed ? { thinkingUsed: att.thinkingUsed } : {}),
          startedAt: att.startedAt,
          endedAt: att.endedAt,
          ...(att.verdict ? { verdict: att.verdict } : {}),
        })),
        blackboard: relevantBlackboard,
        ...(act?.currentAction
          ? { activeAction: sanitizeSingleLineText(act.currentAction) }
          : {}),
        ...(act?.toolName
          ? { activeToolName: sanitizeSingleLineText(act.toolName) }
          : {}),
        ...(act?.recentOutput
          ? { activeRecentOutput: sanitizeMultilineText(act.recentOutput) }
          : {}),
        ...(act?.stalled !== undefined ? { stalled: act.stalled } : {}),
        ...(snapshot.lastDiagnostic?.trim() &&
        (task.status === "failed" || task.status === "blocked")
          ? { lastDiagnostic: sanitizeSingleLineText(snapshot.lastDiagnostic) }
          : {}),
        hydratedAt,
      };

      const metaPatch: Partial<AgentStreamMeta> = {
        role: "worker",
        label: task.title ? `${task.id} · ${task.title}` : task.id,
        taskId: task.id,
        taskStatus: task.status,
        status: streamStatus,
        startedAt,
        endedAt,
        lastActivityAt:
          act?.lastActivityAt ??
          existing?.meta.lastActivityAt ??
          lastAttempt?.endedAt ??
          snapshot.run.updatedAt,
        ...(act?.attempt !== undefined
          ? { attempt: act.attempt }
          : lastAttempt?.attempt !== undefined
            ? { attempt: lastAttempt.attempt }
            : {}),
        ...(routing.modelUsed ? { model: routing.modelUsed } : {}),
        ...(routing.thinkingUsed ? { thinking: routing.thinkingUsed } : {}),
        ...(routing.difficulty ? { tier: routing.difficulty } : {}),
        ...(routing.escalatedFrom
          ? { escalatedFrom: routing.escalatedFrom }
          : {}),
        ...(act?.currentAction
          ? { currentAction: act.currentAction }
          : {}),
        ...(act?.toolName ? { toolName: act.toolName } : {}),
        ...(act?.stalled !== undefined ? { stalled: act.stalled } : {}),
        error: failureReason ?? "",
      };

      return this.setHydratedContext(agentNodeId, context, metaPatch);
    }

    if (agentNodeId.startsWith("verifier:")) {
      const target = agentNodeId.slice("verifier:".length);
      if (target === "final") {
        const fv = snapshot.activeVerifierActivities?.final;
        const existing = this.buffers.get(agentNodeId);
        const status: AgentStreamStatus =
          snapshot.run.status === "verifying_final" || fv
            ? "running"
            : snapshot.run.status === "failed"
              ? "failed"
              : "completed";
        const context: HydratedTaskContext = {
          kind: "final_verifier",
          title: "Final verification",
          status: snapshot.run.status,
          ownedPaths: [],
          dependsOn: [],
          acceptanceCriteria: [],
          ...(snapshot.run.config.finalVerifyCommands.length > 0
            ? { verifyCommands: [...snapshot.run.config.finalVerifyCommands] }
            : {}),
          ...(fv?.model ? { modelUsed: fv.model } : {}),
          steeringNotes: [],
          attempts: [],
          blackboard: [],
          ...(fv?.currentAction
            ? { activeAction: sanitizeSingleLineText(fv.currentAction) }
            : {}),
          ...(fv?.toolName
            ? { activeToolName: sanitizeSingleLineText(fv.toolName) }
            : {}),
          ...(fv?.recentOutput
            ? { activeRecentOutput: sanitizeMultilineText(fv.recentOutput) }
            : {}),
          ...(fv?.stalled !== undefined ? { stalled: fv.stalled } : {}),
          ...(snapshot.lastDiagnostic?.trim()
            ? { lastDiagnostic: sanitizeSingleLineText(snapshot.lastDiagnostic) }
            : {}),
          hydratedAt,
        };
        return this.setHydratedContext(agentNodeId, context, {
          role: "final_verifier",
          label: "final-verify",
          status,
          startedAt: fv?.startedAt ?? existing?.meta.startedAt ?? "",
          lastActivityAt:
            fv?.lastActivityAt ??
            existing?.meta.lastActivityAt ??
            snapshot.run.updatedAt,
          ...(fv?.model ? { model: fv.model } : {}),
          ...(fv?.currentAction ? { currentAction: fv.currentAction } : {}),
          ...(fv?.toolName ? { toolName: fv.toolName } : {}),
          ...(fv?.stalled !== undefined ? { stalled: fv.stalled } : {}),
        });
      }

      const task =
        opts?.taskInspection?.task ??
        snapshot.tasks.find((t) => t.id === target);
      const vAct = snapshot.activeVerifierActivities?.[target];
      const existing = this.buffers.get(agentNodeId);
      const lastAttempt =
        task && task.attempts.length > 0
          ? task.attempts[task.attempts.length - 1]
          : undefined;
      const status: AgentStreamStatus =
        task?.status === "verifying" || vAct
          ? "running"
          : lastAttempt?.verdict?.pass === false
            ? "failed"
            : "completed";
      const verifyCommands =
        task?.verifyCommands && task.verifyCommands.length > 0
          ? [...task.verifyCommands]
          : [...snapshot.run.config.perMergeVerifyCommands];
      const context: HydratedTaskContext = {
        kind: "verifier",
        taskId: target,
        title: task?.title ? sanitizeSingleLineText(task.title) : target,
        ...(task?.phase?.trim()
          ? { phase: sanitizeSingleLineText(task.phase) }
          : {}),
        status: task?.status ?? status,
        ownedPaths: task ? [...task.ownedPaths] : [],
        dependsOn: [],
        acceptanceCriteria: task
          ? task.acceptanceCriteria
              .map((c) => sanitizeSingleLineText(c))
              .filter((c) => c.length > 0)
          : [],
        ...(verifyCommands.length > 0 ? { verifyCommands } : {}),
        ...(vAct?.model ? { modelUsed: vAct.model } : {}),
        steeringNotes: [],
        attempts: (task?.attempts ?? [])
          .filter((att) => att.verdict !== undefined || att.outcome === "verify_cmd_failed")
          .map((att) => ({
            attempt: att.attempt,
            outcome: att.outcome,
            summary: sanitizeMultilineText(att.summary),
            ...(att.difficulty ? { difficulty: att.difficulty } : {}),
            ...(att.modelUsed ? { modelUsed: att.modelUsed } : {}),
            ...(att.thinkingUsed ? { thinkingUsed: att.thinkingUsed } : {}),
            startedAt: att.startedAt,
            endedAt: att.endedAt,
            ...(att.verdict ? { verdict: att.verdict } : {}),
          })),
        blackboard: [],
        ...(vAct?.currentAction
          ? { activeAction: sanitizeSingleLineText(vAct.currentAction) }
          : {}),
        ...(vAct?.toolName
          ? { activeToolName: sanitizeSingleLineText(vAct.toolName) }
          : {}),
        ...(vAct?.recentOutput
          ? { activeRecentOutput: sanitizeMultilineText(vAct.recentOutput) }
          : {}),
        ...(vAct?.stalled !== undefined ? { stalled: vAct.stalled } : {}),
        ...(snapshot.lastDiagnostic?.trim()
          ? { lastDiagnostic: sanitizeSingleLineText(snapshot.lastDiagnostic) }
          : {}),
        hydratedAt,
      };
      return this.setHydratedContext(agentNodeId, context, {
        role: "verifier",
        label: task?.title
          ? `verifier ${target} · ${task.title}`
          : `verifier ${target}`,
        taskId: target,
        ...(task ? { taskStatus: task.status } : {}),
        status,
        startedAt:
          vAct?.startedAt ??
          existing?.meta.startedAt ??
          lastAttempt?.startedAt ??
          "",
        ...(status !== "running" && lastAttempt?.endedAt
          ? { endedAt: lastAttempt.endedAt }
          : {}),
        lastActivityAt:
          vAct?.lastActivityAt ??
          existing?.meta.lastActivityAt ??
          lastAttempt?.endedAt ??
          snapshot.run.updatedAt,
        ...(vAct?.model ? { model: vAct.model } : {}),
        ...(vAct?.currentAction ? { currentAction: vAct.currentAction } : {}),
        ...(vAct?.toolName ? { toolName: vAct.toolName } : {}),
        ...(vAct?.stalled !== undefined ? { stalled: vAct.stalled } : {}),
      });
    }

    if (agentNodeId.startsWith("advisor:")) {
      const rawId = agentNodeId.slice("advisor:".length);
      const act =
        snapshot.activeAdvisorActivities?.[agentNodeId] ??
        snapshot.activeAdvisorActivities?.[rawId] ??
        Object.values(snapshot.activeAdvisorActivities ?? {}).find(
          (a) => a.agentNodeId === agentNodeId || a.requestId === rawId,
        );
      const rec = snapshot.recentAdvisorRecords?.find(
        (r) =>
          `advisor:${r.requestId}` === agentNodeId || r.requestId === rawId,
      );
      if (act) {
        this.upsertAgent(agentNodeId, {
          role: "advisor",
          label:
            act.label ||
            (act.mode
              ? `advisor (${formatAdvisorModeLabel(act.mode)})`
              : "advisor"),
          ...(act.mode ? { advisorMode: act.mode } : {}),
          ...(act.requestId ? { requestId: act.requestId } : {}),
          ...(act.taskId ? { taskId: act.taskId } : {}),
          ...(act.model ? { model: act.model } : {}),
          ...(act.thinking ? { thinking: act.thinking } : {}),
          status: "running",
          startedAt: act.startedAt,
          lastActivityAt: act.lastActivityAt,
          ...(act.currentAction ? { currentAction: act.currentAction } : {}),
          ...(act.toolName ? { toolName: act.toolName } : {}),
          ...(act.stalled !== undefined ? { stalled: act.stalled } : {}),
        });
        return true;
      }
      if (rec) {
        const status: AgentStreamStatus =
          rec.status === "running"
            ? "running"
            : rec.status === "completed"
              ? "completed"
              : "failed";
        const hadEntries = this.getEntries(agentNodeId).length > 0;
        this.upsertAgent(agentNodeId, {
          role: "advisor",
          label: `advisor (${formatAdvisorModeLabel(rec.mode)})`,
          advisorMode: rec.mode,
          requestId: rec.requestId,
          ...(rec.taskId ? { taskId: rec.taskId } : {}),
          ...(rec.attempt !== undefined ? { attempt: rec.attempt } : {}),
          ...(rec.model ? { model: rec.model } : {}),
          ...(rec.thinking ? { thinking: rec.thinking } : {}),
          status,
          startedAt: rec.startedAt,
          ...(rec.endedAt ? { endedAt: rec.endedAt } : {}),
          lastActivityAt: rec.endedAt ?? rec.startedAt,
          ...(rec.error ? { error: rec.error } : {}),
          ...(rec.usage?.costUsd !== undefined
            ? { estimatedCostUsd: rec.usage.costUsd }
            : {}),
        });
        if (!hadEntries) {
          if (rec.advice) {
            this.appendEntry(agentNodeId, {
              ts: rec.endedAt ?? rec.startedAt,
              kind: "output",
              text: [
                `Summary (${rec.advice.confidence} confidence): ${rec.advice.summary}`,
                ...(rec.advice.rootCause
                  ? [`Root cause: ${rec.advice.rootCause}`]
                  : []),
                ...rec.advice.recommendations.map((r, i) => `${i + 1}. ${r}`),
              ].join("\n"),
            });
          } else if (rec.summary) {
            this.appendEntry(agentNodeId, {
              ts: rec.endedAt ?? rec.startedAt,
              kind: "output",
              text: rec.summary,
            });
          } else if (rec.error) {
            this.appendEntry(agentNodeId, {
              ts: rec.endedAt ?? rec.startedAt,
              kind: "error",
              text: rec.error,
            });
          }
        }
        return true;
      }
      if (!this.has(agentNodeId)) {
        this.upsertAgent(agentNodeId, { role: "advisor" });
        return true;
      }
    }

    return false;
  }

  getHydratedContext(agentNodeId: string): HydratedTaskContext | undefined {
    const buf = this.buffers.get(agentNodeId);
    return buf?.hydratedContext
      ? cloneHydratedTaskContext(buf.hydratedContext)
      : undefined;
  }

  getSnapshot(agentNodeId: string): AgentStreamSnapshot | undefined {
    const buf = this.buffers.get(agentNodeId);
    if (!buf) return undefined;
    return {
      meta: { ...buf.meta },
      entries: [...buf.entries],
      ...(buf.hydratedContext
        ? { hydratedContext: cloneHydratedTaskContext(buf.hydratedContext) }
        : {}),
      truncatedCount: buf.truncatedCount,
      totalBytes: buf.totalBytes,
    };
  }

  listAgents(): AgentStreamMeta[] {
    return [...this.buffers.values()].map((b) => ({ ...b.meta }));
  }

  listScouts(): AgentStreamMeta[] {
    return [...this.buffers.values()]
      .filter((b) => b.meta.role === "scout")
      .map((b) => ({ ...b.meta }));
  }

  listAdvisors(): AgentStreamMeta[] {
    return [...this.buffers.values()]
      .filter((b) => b.meta.role === "advisor")
      .map((b) => ({ ...b.meta }));
  }

  clear(opts?: {
    preserveScouts?: boolean;
    preserveAdvisors?: boolean;
  }): void {
    if (opts?.preserveScouts || opts?.preserveAdvisors) {
      for (const [key, buf] of [...this.buffers.entries()]) {
        const keep =
          (opts.preserveScouts && buf.meta.role === "scout") ||
          (opts.preserveAdvisors && buf.meta.role === "advisor");
        if (!keep) {
          this.buffers.delete(key);
        }
      }
      return;
    }
    this.buffers.clear();
  }
}

function mapTaskStatusToStreamStatus(status: TaskStatus): AgentStreamStatus {
  switch (status) {
    case "running":
      return "running";
    case "integrated":
      return "completed";
    case "failed":
      return "failed";
    case "skipped":
      return "stopped";
    case "pending":
    case "ready":
    case "queued_for_merge":
    case "verifying":
    case "blocked":
    default:
      return "queued";
  }
}

function collectRelevantBlackboardEntries(
  task: TaskNode,
  taskBlackboard: readonly BlackboardEntry[] | undefined,
  recentBlackboard: readonly BlackboardEntry[] | undefined,
): HydratedBlackboardNote[] {
  const depSet = new Set(task.dependsOn);
  const ownedSet = new Set(task.ownedPaths);
  const byId = new Map<string, BlackboardEntry>();

  const consider = (entry: BlackboardEntry, forceInclude: boolean): void => {
    if (entry.status === "discarded") return;
    const isOwn = entry.taskId === task.id;
    const isDep = depSet.has(entry.taskId);
    const touchesOwned =
      entry.paths !== undefined &&
      entry.paths.some((p) => ownedSet.has(p));
    if (!forceInclude && !isOwn && !isDep && !touchesOwned) return;
    byId.set(entry.id, entry);
  };

  if (taskBlackboard) {
    for (const entry of taskBlackboard) {
      consider(entry, true);
    }
  }
  if (recentBlackboard) {
    for (const entry of recentBlackboard) {
      consider(entry, false);
    }
  }

  return [...byId.values()]
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
    .slice(-8)
    .map((entry) => ({
      id: entry.id,
      taskId: entry.taskId,
      kind: entry.kind,
      status: entry.status,
      summary: sanitizeMultilineText(entry.summary),
      ...(entry.paths && entry.paths.length > 0
        ? { paths: [...entry.paths] }
        : {}),
      createdAt: entry.createdAt,
    }));
}

function cloneHydratedTaskContext(ctx: HydratedTaskContext): HydratedTaskContext {
  return {
    ...ctx,
    ownedPaths: [...ctx.ownedPaths],
    dependsOn: ctx.dependsOn.map((d) => ({ ...d })),
    acceptanceCriteria: [...ctx.acceptanceCriteria],
    ...(ctx.verifyCommands ? { verifyCommands: [...ctx.verifyCommands] } : {}),
    steeringNotes: [...ctx.steeringNotes],
    attempts: ctx.attempts.map((a) => ({
      ...a,
      ...(a.verdict
        ? {
            verdict: {
              ...a.verdict,
              blockers: a.verdict.blockers.map((b) => ({ ...b })),
              ...(a.verdict.escalation
                ? { escalation: { ...a.verdict.escalation } }
                : {}),
              nonBlockingNotes: [...a.verdict.nonBlockingNotes],
            },
          }
        : {}),
    })),
    blackboard: ctx.blackboard.map((b) => ({
      ...b,
      ...(b.paths ? { paths: [...b.paths] } : {}),
    })),
  };
}

function inferAdvisorModeFromId(
  advisorId: string,
): AdvisorConsultationMode | undefined {
  const lower = advisorId.toLowerCase();
  if (lower.includes("plan_critique") || lower.includes("plan-critique")) {
    return "plan_critique";
  }
  if (lower.includes("stuck_diagnosis") || lower.includes("stuck-diagnosis")) {
    return "stuck_diagnosis";
  }
  if (lower.includes("triage_counsel") || lower.includes("triage-counsel")) {
    return "triage_counsel";
  }
  return undefined;
}

function inferRoleFromNodeId(agentNodeId: string): {
  role: AgentStreamRole;
  label: string;
  taskId?: string;
  scoutId?: string;
  requestId?: string;
  advisorMode?: AdvisorConsultationMode;
} {
  if (agentNodeId === FINAL_VERIFIER_AGENT_NODE_ID) {
    return { role: "final_verifier", label: "final-verify" };
  }
  if (agentNodeId.startsWith("advisor:")) {
    const advisorId = agentNodeId.slice("advisor:".length);
    const advisorMode = inferAdvisorModeFromId(advisorId);
    const label = advisorMode
      ? `advisor (${formatAdvisorModeLabel(advisorMode)})`
      : advisorId
        ? `advisor ${advisorId}`
        : "advisor";
    return {
      role: "advisor",
      label,
      ...(advisorId ? { requestId: advisorId } : {}),
      ...(advisorMode ? { advisorMode } : {}),
    };
  }
  if (agentNodeId.startsWith("scout:")) {
    const scoutId = agentNodeId.slice("scout:".length);
    return { role: "scout", label: scoutId || "scout", scoutId };
  }
  if (agentNodeId.startsWith("verifier:")) {
    const taskId = agentNodeId.slice("verifier:".length);
    return { role: "verifier", label: `verifier ${taskId}`, taskId };
  }
  if (agentNodeId.startsWith("worker:")) {
    const taskId = agentNodeId.slice("worker:".length);
    return { role: "worker", label: taskId || "worker", taskId };
  }
  return { role: "worker", label: agentNodeId };
}
