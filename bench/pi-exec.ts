import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildCleanGitEnv } from "../src/io.ts";

export interface PiJsonUsageSummary {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  estimatedCostUsd: number;
  turns: number;
  assistantText: string;
  eventCount: number;
  errorMessage?: string;
}

export interface RunPiCommandOptions {
  cwd: string;
  args: readonly string[];
  timeoutMs?: number;
  piBinary?: string;
  env?: NodeJS.ProcessEnv;
}

export interface RunPiCommandResult {
  exitCode: number;
  durationMs: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  parsed: PiJsonUsageSummary;
}

export function getPiTroopRepoRoot(): string {
  const thisFile = fileURLToPath(import.meta.url);
  return path.resolve(path.dirname(thisFile), "..");
}

/**
 * Attempts to locate an installed `pi-subagents` extension directory so live
 * `compare` runs can pass `--no-extensions -e <pi-subagents> -e <local-pi-troop>`
 * and guarantee we evaluate the local workspace build without conflicting with
 * any globally installed `pi-troop` package.
 */
export function discoverPiSubagentsExtensionPath(
  explicitPath?: string,
): string | undefined {
  if (explicitPath) {
    const resolved = path.resolve(explicitPath);
    if (existsSync(resolved)) return resolved;
    throw new Error(
      `Explicit --pi-subagents path does not exist: ${resolved}`,
    );
  }

  const agentDir =
    process.env.PI_CODING_AGENT_DIR?.trim() ||
    path.join(homedir(), ".pi", "agent");
  const candidates = [
    path.join(agentDir, "npm", "node_modules", "pi-subagents"),
    path.join(agentDir, "extensions", "pi-subagents"),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

function toFiniteNonNegative(val: unknown): number {
  return typeof val === "number" && Number.isFinite(val) && val >= 0 ? val : 0;
}

function extractTextFromContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    const obj = block as Record<string, unknown>;
    if (obj.type === "text" && typeof obj.text === "string") {
      parts.push(obj.text);
    }
  }
  return parts.join("\n");
}

function extractUsageRecord(
  rawUsage: unknown,
): {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  costUsd: number;
} | null {
  if (!rawUsage || typeof rawUsage !== "object") return null;
  const u = rawUsage as Record<string, unknown>;
  const input = toFiniteNonNegative(u.input ?? u.inputTokens ?? u.input_tokens);
  const output = toFiniteNonNegative(
    u.output ?? u.outputTokens ?? u.output_tokens,
  );
  const cacheRead = toFiniteNonNegative(
    u.cacheRead ?? u.cacheReadTokens ?? u.cache_read_input_tokens,
  );
  const cacheWrite = toFiniteNonNegative(
    u.cacheWrite ?? u.cacheWriteTokens ?? u.cache_creation_input_tokens,
  );

  let costUsd = 0;
  if (typeof u.costUsd === "number") {
    costUsd = toFiniteNonNegative(u.costUsd);
  } else if (typeof u.cost === "number") {
    costUsd = toFiniteNonNegative(u.cost);
  } else if (u.cost && typeof u.cost === "object") {
    const c = u.cost as Record<string, unknown>;
    costUsd = toFiniteNonNegative(c.total ?? c.totalUsd);
  }

  if (
    input === 0 &&
    output === 0 &&
    cacheRead === 0 &&
    cacheWrite === 0 &&
    costUsd === 0
  ) {
    return null;
  }
  return { input, output, cacheRead, cacheWrite, costUsd };
}

/**
 * Parses Pi `--mode json` JSONL output to aggregate token/cost usage across
 * assistant messages and extract the final assistant response text.
 */
export function parsePiJsonStream(stdout: string): PiJsonUsageSummary {
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let cacheWriteTokens = 0;
  let estimatedCostUsd = 0;
  let turns = 0;
  let lastAssistantText = "";
  let lastErrorMessage: string | undefined;
  let eventCount = 0;
  let sawMessageEndUsage = false;

  const lines = stdout.split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line.startsWith("{")) continue;

    let parsed: Record<string, unknown>;
    try {
      const obj = JSON.parse(line);
      if (!obj || typeof obj !== "object" || Array.isArray(obj)) continue;
      parsed = obj as Record<string, unknown>;
    } catch {
      continue;
    }

    eventCount++;
    const type = typeof parsed.type === "string" ? parsed.type : "";

    if (type === "message_end" && parsed.message && typeof parsed.message === "object") {
      const msg = parsed.message as Record<string, unknown>;
      if (msg.role === "assistant") {
        turns++;
        if (
          msg.stopReason === "error" &&
          typeof msg.errorMessage === "string" &&
          msg.errorMessage.trim().length > 0
        ) {
          lastErrorMessage = msg.errorMessage.trim();
        }
        const text = extractTextFromContent(msg.content);
        if (text.trim().length > 0) {
          lastAssistantText = text;
        }
        const usage = extractUsageRecord(msg.usage);
        if (usage) {
          sawMessageEndUsage = true;
          inputTokens += usage.input;
          outputTokens += usage.output;
          cacheReadTokens += usage.cacheRead;
          cacheWriteTokens += usage.cacheWrite;
          estimatedCostUsd += usage.costUsd;
        }
      }
      continue;
    }

    // Fallback: some Pi versions emit final messages array on `agent_end`
    if (type === "agent_end" && Array.isArray(parsed.messages)) {
      for (const rawMsg of parsed.messages) {
        if (!rawMsg || typeof rawMsg !== "object") continue;
        const msg = rawMsg as Record<string, unknown>;
        if (msg.role !== "assistant") continue;
        if (
          msg.stopReason === "error" &&
          typeof msg.errorMessage === "string" &&
          msg.errorMessage.trim().length > 0
        ) {
          lastErrorMessage = msg.errorMessage.trim();
        }
        const text = extractTextFromContent(msg.content);
        if (text.trim().length > 0) {
          lastAssistantText = text;
        }
        if (!sawMessageEndUsage) {
          turns++;
          const usage = extractUsageRecord(msg.usage);
          if (usage) {
            inputTokens += usage.input;
            outputTokens += usage.output;
            cacheReadTokens += usage.cacheRead;
            cacheWriteTokens += usage.cacheWrite;
            estimatedCostUsd += usage.costUsd;
          }
        }
      }
      continue;
    }

    // Direct message object fallback
    if (parsed.role === "assistant") {
      const text = extractTextFromContent(parsed.content);
      if (text.trim().length > 0) {
        lastAssistantText = text;
      }
      if (!sawMessageEndUsage) {
        const usage = extractUsageRecord(parsed.usage);
        if (usage) {
          turns++;
          inputTokens += usage.input;
          outputTokens += usage.output;
          cacheReadTokens += usage.cacheRead;
          cacheWriteTokens += usage.cacheWrite;
          estimatedCostUsd += usage.costUsd;
        }
      }
    }
  }

  return {
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    estimatedCostUsd,
    turns,
    assistantText: lastAssistantText,
    eventCount,
    ...(lastErrorMessage ? { errorMessage: lastErrorMessage } : {}),
  };
}

/**
 * Extracts a JSON object from raw LLM assistant text, handling bare JSON,
 * markdown ```json fenced blocks, or surrounding prose.
 */
export function extractJsonObjectFromText(text: string): unknown {
  const trimmed = text.trim();
  if (!trimmed) {
    throw new Error("Empty assistant output; expected JSON object");
  }

  try {
    return JSON.parse(trimmed);
  } catch {
    // Try fenced code blocks (prefer last ```json block)
  }

  const fenceRegex = /```(?:json)?\s*\n([\s\S]*?)```/gi;
  const fencedCandidates: string[] = [];
  let match: RegExpExecArray | null;
  while ((match = fenceRegex.exec(trimmed)) !== null) {
    if (match[1]) fencedCandidates.push(match[1].trim());
  }
  for (let i = fencedCandidates.length - 1; i >= 0; i--) {
    try {
      return JSON.parse(fencedCandidates[i]!);
    } catch {
      // keep trying
    }
  }

  // Fallback: locate outermost balanced JSON object from first '{' to last '}'
  const firstBrace = trimmed.indexOf("{");
  const lastBrace = trimmed.lastIndexOf("}");
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    const candidate = trimmed.slice(firstBrace, lastBrace + 1);
    try {
      return JSON.parse(candidate);
    } catch {
      // fall through
    }
  }

  throw new Error(
    `Could not parse JSON object from assistant output (preview: ${trimmed.slice(0, 160)})`,
  );
}

export async function runPiCommand(
  options: RunPiCommandOptions,
): Promise<RunPiCommandResult> {
  const startMs = Date.now();
  const piBinary = options.piBinary ?? process.env.PI_BINARY ?? "pi";
  const timeoutMs = options.timeoutMs ?? 600_000;

  const baseEnv = buildCleanGitEnv(
    options.env ? { ...process.env, ...options.env } : process.env,
  );
  for (const key of Object.keys(baseEnv)) {
    if (key.startsWith("NODE_TEST_")) {
      delete baseEnv[key];
    }
  }

  return await new Promise<RunPiCommandResult>((resolve) => {
    const child = spawn(piBinary, [...options.args], {
      cwd: options.cwd,
      stdio: ["ignore", "pipe", "pipe"],
      env: baseEnv,
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let timedOut = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;

    const timeoutTimer =
      timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            child.kill("SIGTERM");
            killTimer = setTimeout(() => {
              child.kill("SIGKILL");
            }, 5_000);
          }, timeoutMs)
        : undefined;

    const clearTimers = () => {
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (killTimer) clearTimeout(killTimer);
    };

    child.stdout.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderrChunks.push(chunk));

    child.on("error", (err) => {
      clearTimers();
      const stdout = Buffer.concat(stdoutChunks).toString("utf8");
      const stderr = `${Buffer.concat(stderrChunks).toString("utf8")}\n${err.message}`.trim();
      resolve({
        exitCode: 1,
        durationMs: Date.now() - startMs,
        stdout,
        stderr,
        timedOut,
        parsed: parsePiJsonStream(stdout),
      });
    });

    child.on("close", (code) => {
      clearTimers();
      const stdout = Buffer.concat(stdoutChunks).toString("utf8");
      const stderr = Buffer.concat(stderrChunks).toString("utf8");
      resolve({
        exitCode: timedOut ? 124 : (code ?? 1),
        durationMs: Date.now() - startMs,
        stdout,
        stderr,
        timedOut,
        parsed: parsePiJsonStream(stdout),
      });
    });
  });
}
