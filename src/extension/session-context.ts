import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  TROOP_MILESTONE_ENTRY_TYPE,
  TROOP_WAKEUP_MESSAGE_TYPE,
} from "./scrollback.ts";

export interface ExtractSessionContextOptions {
  maxChars?: number;
  maxMessages?: number;
}

const DEFAULT_MAX_CHARS = 3500;
const DEFAULT_MAX_MESSAGES = 12;
const MAX_MENTIONED_PATHS = 20;

const IGNORED_CUSTOM_TYPES = new Set<string>([
  TROOP_MILESTONE_ENTRY_TYPE,
  TROOP_WAKEUP_MESSAGE_TYPE,
]);

// Strip ANSI/terminal escape sequences and unsafe control characters (preserving \n and \t).
const ANSI_ESCAPE_REGEX =
  /\x1b\][\s\S]*?(?:\x07|\x1b\\)|\x1b[PX^_][\s\S]*?(?:\x1b\\|\x07)|\x1b\[[0-?]*[ -/]*[@-~]|\x1b[ -/]*[@-~]|\x9b[0-?]*[ -/]*[@-~]/g;
const CONTROL_CHARS_REGEX = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g;

const URL_REGEX = /\bhttps?:\/\/[^\s)>\]"']+/gi;
const REPO_RELATIVE_PATH_REGEX =
  /(?:^|[\s`"'(\[])((?:\.\/)?(?:[a-zA-Z0-9_.-]+\/)+[a-zA-Z0-9_.-]+\.[a-zA-Z0-9]{1,10})(?=$|[\s`"')\].,:;!?#])/g;
const ROOT_CONFIG_FILE_REGEX =
  /(?:^|[\s`"'(\[])(package\.json|tsconfig\.json|Cargo\.toml|pyproject\.toml|Makefile|README\.md|CHANGELOG\.md)(?=$|[\s`"')\].,:;!?#])/g;

const DOMAIN_LIKE_TLDS = new Set([
  "com",
  "org",
  "net",
  "io",
  "dev",
  "ai",
  "app",
  "co",
  "gov",
  "edu",
]);

interface ExtractedTurn {
  role: "User" | "Assistant";
  text: string;
}

export function sanitizeControlChars(raw: string): string {
  return raw
    .replace(ANSI_ESCAPE_REGEX, "")
    .replace(CONTROL_CHARS_REGEX, "")
    .replace(/\r\n?/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function sanitizeSingleLine(raw: string): string {
  return sanitizeControlChars(raw).replace(/\s+/g, " ").trim();
}

function collapseTurnText(raw: string): string {
  return sanitizeControlChars(raw)
    .split("\n")
    .map((line) => line.replace(/[ \t]+/g, " ").trim())
    .filter((line) => line.length > 0)
    .join(" / ");
}

function extractTextFromContent(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    return "";
  }
  const parts: string[] = [];
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    const rec = block as Record<string, unknown>;
    if (rec.type === "text" && typeof rec.text === "string") {
      parts.push(rec.text);
    }
  }
  return parts.join("\n");
}

function isTroopCommandEcho(text: string): boolean {
  const trimmed = text.trim();
  return /^\/troop(?:\s|$)/i.test(trimmed);
}

function looksLikeDomainPath(candidate: string): boolean {
  const firstSegment = candidate.split("/")[0] ?? "";
  const dotIdx = firstSegment.lastIndexOf(".");
  if (dotIdx <= 0) return false;
  const tld = firstSegment.slice(dotIdx + 1).toLowerCase();
  return DOMAIN_LIKE_TLDS.has(tld);
}

function collectMentionedPaths(text: string, out: Set<string>): void {
  const withoutUrls = text.replace(URL_REGEX, " ");

  REPO_RELATIVE_PATH_REGEX.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = REPO_RELATIVE_PATH_REGEX.exec(withoutUrls)) !== null) {
    if (out.size >= MAX_MENTIONED_PATHS) return;
    const raw = match[1];
    if (!raw) continue;
    const normalized = raw.startsWith("./") ? raw.slice(2) : raw;
    const segments = normalized.split("/");
    if (
      normalized.startsWith("/") ||
      normalized.startsWith("troop/") ||
      segments.some((s) => s === "." || s === "..") ||
      looksLikeDomainPath(normalized)
    ) {
      continue;
    }
    // Reject if preceded immediately by `/` or `:` (absolute paths / scheme paths)
    const matchStart = match.index + (match[0].length - raw.length);
    if (matchStart > 0) {
      const prevChar = withoutUrls[matchStart - 1];
      if (prevChar === "/" || prevChar === ":" || prevChar === "@") {
        continue;
      }
    }
    out.add(normalized);
  }

  ROOT_CONFIG_FILE_REGEX.lastIndex = 0;
  while ((match = ROOT_CONFIG_FILE_REGEX.exec(withoutUrls)) !== null) {
    if (out.size >= MAX_MENTIONED_PATHS) return;
    const file = match[1];
    if (!file) continue;
    const matchStart = match.index + (match[0].length - file.length);
    if (matchStart > 0 && withoutUrls[matchStart - 1] === "/") {
      continue;
    }
    out.add(file);
  }
}

function readRawSessionEntries(ctx: ExtensionContext | null | undefined): unknown[] {
  if (!ctx || typeof ctx !== "object") return [];
  const sm = (
    ctx as unknown as {
      sessionManager?: {
        getBranch?: () => unknown;
        getEntries?: () => unknown;
      };
    }
  ).sessionManager;
  if (!sm || typeof sm !== "object") return [];

  if (typeof sm.getBranch === "function") {
    try {
      const branch = sm.getBranch();
      if (Array.isArray(branch)) {
        return branch;
      }
    } catch {
      // Fall through to getEntries
    }
  }
  if (typeof sm.getEntries === "function") {
    try {
      const entries = sm.getEntries();
      if (Array.isArray(entries)) {
        return entries;
      }
    } catch {
      return [];
    }
  }
  return [];
}

function extractTurnFromEntry(entry: unknown): ExtractedTurn | null {
  if (!entry || typeof entry !== "object") return null;
  const rec = entry as Record<string, unknown>;

  if (
    typeof rec.customType === "string" &&
    IGNORED_CUSTOM_TYPES.has(rec.customType)
  ) {
    return null;
  }

  if (rec.type === "custom" || rec.type === "custom_message") {
    return null;
  }

  let msg: Record<string, unknown> | null = null;
  if (rec.type === "message") {
    if (rec.message && typeof rec.message === "object") {
      msg = rec.message as Record<string, unknown>;
    }
  } else if (rec.type === undefined && typeof rec.role === "string") {
    msg = rec;
  }

  if (!msg) return null;

  if (
    typeof msg.customType === "string" &&
    IGNORED_CUSTOM_TYPES.has(msg.customType)
  ) {
    return null;
  }

  const role = msg.role;
  if (role !== "user" && role !== "assistant") {
    return null;
  }

  const rawText = extractTextFromContent(msg.content);
  const cleaned = collapseTurnText(rawText);
  if (!cleaned) return null;
  if (role === "user" && isTroopCommandEcho(cleaned)) {
    return null;
  }

  return {
    role: role === "user" ? "User" : "Assistant",
    text: cleaned,
  };
}

export function safeSlice(text: string, maxUnits: number): string {
  if (maxUnits <= 0) return "";
  if (text.length <= maxUnits) return text;
  let end = maxUnits;
  // Avoid splitting a UTF-16 surrogate pair (high surrogate 0xD800..0xDBFF at end - 1).
  const lastCode = text.charCodeAt(end - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    end -= 1;
  }
  return text.slice(0, end);
}

export function clipStrict(text: string, maxChars: number): string {
  if (maxChars <= 0) return "";
  if (text.length <= maxChars) return text;
  if (maxChars === 1) return "…";
  return `${safeSlice(text, maxChars - 1).trimEnd()}…`;
}

/**
 * Extracts a concise, strictly bounded summary of recent Pi chat turns and
 * mentioned repo-relative file paths so `troop-scout` inherits conversation
 * context without seeing raw tool dumps or internal pi-troop entries.
 */
export function extractSessionContextForScout(
  ctx: ExtensionContext,
  opts?: ExtractSessionContextOptions,
): string | undefined {
  const maxChars = Math.floor(opts?.maxChars ?? DEFAULT_MAX_CHARS);
  const maxMessages = Math.floor(opts?.maxMessages ?? DEFAULT_MAX_MESSAGES);
  if (!Number.isFinite(maxChars) || maxChars <= 0) return undefined;
  if (!Number.isFinite(maxMessages) || maxMessages <= 0) return undefined;

  const entries = readRawSessionEntries(ctx);
  if (entries.length === 0) return undefined;

  const recentTurnsReversed: ExtractedTurn[] = [];
  for (
    let i = entries.length - 1;
    i >= 0 && recentTurnsReversed.length < maxMessages;
    i--
  ) {
    const turn = extractTurnFromEntry(entries[i]);
    if (turn) recentTurnsReversed.push(turn);
  }
  if (recentTurnsReversed.length === 0) return undefined;

  const recentTurns = recentTurnsReversed.reverse();

  const mentionedPaths = new Set<string>();
  for (const turn of recentTurns) {
    collectMentionedPaths(turn.text, mentionedPaths);
  }

  const headerLines: string[] = [];
  if (mentionedPaths.size > 0) {
    headerLines.push(`Referenced files: ${[...mentionedPaths].join(", ")}`);
  }
  headerLines.push("Recent conversation:");
  const header = `${headerLines.join("\n")}\n`;

  if (header.length >= maxChars) {
    const fallback = recentTurns
      .slice(-1)
      .map((t) => `- ${t.role}: ${t.text}`)
      .join("\n");
    const clipped = clipStrict(fallback, maxChars);
    return clipped || undefined;
  }

  const bodyBudget = maxChars - header.length;
  // Cap each individual turn so no single long response crowds out recent user intent.
  const perTurnCap = Math.max(
    80,
    Math.min(700, Math.floor((bodyBudget / Math.max(1, Math.min(recentTurns.length, 6))) * 1.4)),
  );

  // Build from most recent backward so newest turns are always preserved under tight budgets.
  const keptLinesReversed: string[] = [];
  let usedChars = 0;

  for (let i = recentTurns.length - 1; i >= 0; i--) {
    const turn = recentTurns[i]!;
    const prefix = `- ${turn.role}: `;
    const newlineCost = keptLinesReversed.length > 0 ? 1 : 0;
    const remaining = bodyBudget - usedChars - newlineCost;
    if (remaining <= prefix.length + 4) {
      break;
    }
    const textBudget = Math.min(perTurnCap, remaining - prefix.length);
    const line = `${prefix}${clipStrict(turn.text, textBudget)}`;
    keptLinesReversed.push(line);
    usedChars += line.length + newlineCost;
  }

  if (keptLinesReversed.length === 0) {
    return undefined;
  }

  keptLinesReversed.reverse();
  const formatted = `${header}${keptLinesReversed.join("\n")}`;
  return clipStrict(formatted, maxChars);
}
