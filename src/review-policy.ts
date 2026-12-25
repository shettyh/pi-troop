import type {
  ReviewLens,
  TaskComplexity,
  TaskNode,
  TaskRisk,
  VerifierPolicy,
  WorkerDifficulty,
} from "./types.ts";

export type {
  ReviewLens,
  TaskComplexity,
  TaskRisk,
  VerifierPolicy,
  WorkerDifficulty,
};

export interface DiffFileNumstat {
  path: string;
  previousPath?: string;
  addedLines: number;
  deletedLines: number;
  isBinary?: boolean;
}

export interface DiffReviewMetrics {
  changedFiles: string[];
  addedLines: number;
  deletedLines: number;
  totalChangedLines: number;
  hasProdChanges: boolean;
  hasTestChanges: boolean;
}

export interface SelectReviewLensesInput {
  changedFiles: readonly string[];
  numstat?: readonly DiffFileNumstat[];
  diffText: string;
  diffTruncated?: boolean;
  ownedPaths?: readonly string[];
  taskRisk?: TaskRisk;
  taskComplexity?: TaskComplexity;
  taskDifficulty?: WorkerDifficulty;
  contractsMarkdown?: string;
  acceptanceCriteria?: readonly string[];
  hasProdChanges?: boolean;
  hasTestChanges?: boolean;
  isFinalReview?: boolean;
}

export interface PerTaskReviewGateInput {
  policy: VerifierPolicy;
  taskSkipVerifier?: boolean;
  taskSkipPerMergeVerify?: boolean;
  taskRisk?: TaskRisk;
  taskComplexity?: TaskComplexity;
  taskDifficulty?: WorkerDifficulty;
  usedDowngradedTier?: boolean;
  finalAdversarialReviewEnabled?: boolean;
  taskOwnedPaths: readonly string[];
  taskAcceptanceCriteria?: readonly string[];
  perMergeVerifyCommandsRan: number;
  perMergeVerifyPassed?: boolean;
  priorFailedAttemptCount: number;
  steeringNotesCount: number;
  contractVersion: number;
  pendingProposalsCount: number;
  diffText: string;
  contractsMarkdown?: string;
}

export interface PerTaskReviewGateDecision {
  shouldReview: boolean;
  reasons: string[];
  lenses: ReviewLens[];
  metrics: DiffReviewMetrics;
}

interface ParsedDiffFileSection {
  path: string;
  previousPaths: string[];
  isBinary: boolean;
  isNewFile: boolean;
  isDeletedFile: boolean;
  addedLines: number;
  deletedLines: number;
  changedContentLines: string[];
  addedContentLines: string[];
  deletedContentLines: string[];
  addedHunks: string[][];
}

interface ParsedDiffDetails {
  sections: ParsedDiffFileSection[];
  orphanAddedLines: number;
  orphanDeletedLines: number;
  orphanChangedContentLines: string[];
}

const MAX_REVIEW_LENSES = 3;
const TEST_GAP_MIN_CHANGED_LINES = 25;
const NO_VERIFY_MIN_CHANGED_LINES = 20;
const LARGE_DIFF_PROD_LINES = 120;
const LARGE_DIFF_FILE_COUNT = 4;
const LARGE_DIFF_DELETED_LINES = 60;
const PROD_WITHOUT_TESTS_MIN_LINES = 30;

const LENS_PRIORITY: readonly ReviewLens[] = [
  "security",
  "concurrency",
  "contracts",
  "test_gaps",
  "correctness",
];

const GENERIC_CONTRACT_BASENAMES = new Set([
  "index.ts",
  "index.tsx",
  "index.js",
  "index.mjs",
  "index.cjs",
  "main.ts",
  "main.js",
  "mod.ts",
  "mod.rs",
  "lib.rs",
  "init.py",
  "__init__.py",
  "readme.md",
  "package.json",
]);

const DOCS_DIR_RE = /(?:^|\/)docs\//i;
const DOCS_TEXT_EXT_RE = /\.(?:md|mdx|txt|rst|adoc)$/i;
const DOCS_ASSET_EXT_RE = /\.(?:png|jpe?g|gif|svg|webp|pdf)$/i;
const DOCS_EXTENSIONLESS_BASENAME_RE = /^(?:readme|license|changelog)$/i;
const LICENSE_BASENAME_RE = /^license(?:[-_][a-z0-9-]+)?$/i;

const TEST_DIR_RE = /(?:^|\/)(?:test|tests|__tests__)\//i;
const TEST_FILENAME_RE = /(?:\.(?:test|spec)\.[^/]+|_test\.[^/]+)$/i;

const SENSITIVE_PATH_RE =
  /(?:^|[/_.-])(?:auth|authn|authz|oauth|security|secret|secrets|crypto|cipher|sql|sqlite|migration|migrations|ipc|socket|sockets|exec|shell|spawn|lock|locks|mutex|queue|merge|pipeline|recovery|config|trust|permission|permissions|sandbox|protected)(?:[/_.-]|$)|\.sql$/i;

const SECURITY_PATH_RE =
  /(?:^|[/_.-])(?:auth|authn|authz|oauth|token|secret|secrets|crypto|cipher|password|passwd|jwt|cookie|cookies|sql|sqlite|migration|migrations|exec|spawn|shell|trust|permission|permissions|protected|sandbox|symlink|ipc|socket|sockets|security)(?:[/_.-]|$)|\.sql$/i;

const SECURITY_CONTENT_RE =
  /\b(?:auth|authn|authz|oauth|token|secret|secrets|crypto|cipher|hmac|password|passwd|credential|credentials|jwt|cookie|cookies|sql|child_process|execSync|execFile|execFileSync|spawn|spawnSync|shell|trust|trusted|permission|permissions|protected|protectedPaths|sandbox|symlink|lstat|realpath|realpathSync|readlink|ipc|socket|createServer)\b|path[\s_-]*traversal|\/bin\/(?:ba|z)?sh\b|(?<![.\w])exec\s*\(|\beval\s*\)?\s*\(|shell\s*:\s*true/i;

const SECURITY_CONTENT_CASE_SENSITIVE_RE =
  /\bnew\s+Function\s*\(|(?<![.\w])Function\s*\(/;

const CONTRACTS_PATH_RE =
  /(?:^|[/_.-])(?:types|schema|schemas|protocol|protocols|contract|contracts|api|public-api|interfaces)(?:[/_.-]|$)/i;

const CONTRACT_SURFACE_EXPORT_RE =
  /^\s*export\s+(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(?:(?:interface|type|class|function|enum|const|let|var)\b|\{|\*)/;

const CONCURRENCY_PATH_RE =
  /(?:^|[/_.-])(?:lock|locks|mutex|queue|cas|worktree|worker|workers|atomic|transaction|transactions|abort|signal|scheduler|scheduling|parallel|concurrency|merge|pipeline)(?:[/_.-]|$)/i;

const CONCURRENCY_CONTENT_RE =
  /\b(?:lock|withLock|mutex|semaphore|rwlock|queue|queued|cas|compareAndSwap|compare_and_swap|worktree|worker|workers|race|atomic|atomics|transaction|beginImmediate|AbortController|AbortSignal|abort|aborted|signal|wal|journal_mode|busy_timeout|parallel|concurrency|maxConcurrency|scheduler|scheduling)\b|Promise\.(?:all|race|allSettled)\b|BEGIN\s+IMMEDIATE\b/i;

const EDGE_CASE_CRITERIA_RE =
  /\b(?:edge[\s-]*cases?|error[\s-]*handling|errors?|failures?|fail(?:s|ed|ing)?|invalid|reject(?:s|ed|ion)?|retr(?:y|ies|ying)|timeouts?|boundar(?:y|ies)|fallback|recover(?:y|ing)?|empty|null|undefined|corrupt(?:ed|ion)?|malformed)\b/i;

const PURE_DECLARATION_FILE_EXT_RE = /\.(?:d\.(?:[cm]?ts)|[cm]?ts|tsx)$/i;
const AMBIENT_DTS_FILE_EXT_RE = /\.d\.[cm]?ts$/i;

const PURE_DECLARATION_DEFERRABLE_REASONS: ReadonlySet<string> = new Set([
  "contract_surface_change",
  "prod_without_tests",
  "downgraded_worker_tier",
]);

const DIFF_METADATA_PREFIXES = [
  "index ",
  "old mode ",
  "new mode ",
  "new file mode ",
  "deleted file mode ",
  "similarity index ",
  "dissimilarity index ",
  "rename from ",
  "rename to ",
  "copy from ",
  "copy to ",
];

function normalizePath(rawPath: string): string {
  return rawPath
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\.\//, "")
    .replace(/\/+/g, "/");
}

function unquoteGitPath(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    const inner = trimmed.slice(1, -1);
    const bytes: number[] = [];
    for (let i = 0; i < inner.length; i++) {
      const ch = inner[i];
      if (ch === "\\" && i + 1 < inner.length) {
        const next = inner[i + 1];
        if (next >= "0" && next <= "7") {
          const oct = inner.slice(i + 1, i + 4);
          if (/^[0-7]{3}$/.test(oct)) {
            bytes.push(Number.parseInt(oct, 8));
            i += 3;
            continue;
          }
        }
        const escaped =
          next === "n"
            ? 0x0a
            : next === "r"
              ? 0x0d
              : next === "t"
                ? 0x09
                : next === "\\"
                  ? 0x5c
                  : next === '"'
                    ? 0x22
                    : next.charCodeAt(0);
        bytes.push(escaped);
        i++;
      } else {
        const encoded = Buffer.from(ch, "utf8");
        for (const b of encoded) {
          bytes.push(b);
        }
      }
    }
    return Buffer.from(bytes).toString("utf8");
  }
  return trimmed;
}

function cleanDiffHeaderPath(
  rawHeaderValue: string,
  expectedPrefix: "a" | "b",
): string | undefined {
  // Strip optional GNU diff timestamp suffix separated by tab
  const withoutTab = rawHeaderValue.split("\t")[0] ?? "";
  const unquoted = unquoteGitPath(withoutTab);
  if (!unquoted) return undefined;
  if (unquoted === "/dev/null") return "/dev/null";
  const prefix = `${expectedPrefix}/`;
  const stripped = unquoted.startsWith(prefix)
    ? unquoted.slice(prefix.length)
    : unquoted;
  const normalized = normalizePath(stripped);
  return normalized.length > 0 ? normalized : undefined;
}

function parseDiffGitHeader(line: string): {
  aPath?: string;
  bPath?: string;
} {
  const rest = line.slice("diff --git ".length).trim();
  if (!rest) return {};

  // Parse first token (quoted or unquoted)
  if (rest.startsWith('"')) {
    let endQuote = -1;
    for (let i = 1; i < rest.length; i++) {
      if (rest[i] === "\\" && i + 1 < rest.length) {
        i++;
        continue;
      }
      if (rest[i] === '"') {
        endQuote = i;
        break;
      }
    }
    if (endQuote !== -1) {
      const left = rest.slice(0, endQuote + 1);
      const right = rest.slice(endQuote + 1).trim();
      return {
        aPath: cleanDiffHeaderPath(left, "a"),
        bPath: cleanDiffHeaderPath(right, "b"),
      };
    }
  }

  // Handle unquoted left + quoted right: a/foo "b/bar baz"
  const quotedRightIdx = rest.indexOf(' "b/');
  if (quotedRightIdx !== -1) {
    return {
      aPath: cleanDiffHeaderPath(rest.slice(0, quotedRightIdx), "a"),
      bPath: cleanDiffHeaderPath(rest.slice(quotedRightIdx + 1), "b"),
    };
  }

  // Handle unquoted a/... b/... (including paths containing spaces)
  let splitIdx = -1;
  let searchFrom = 0;
  while (searchFrom < rest.length) {
    const idx = rest.indexOf(" b/", searchFrom);
    if (idx === -1) break;
    const leftCandidate = cleanDiffHeaderPath(rest.slice(0, idx), "a");
    const rightCandidate = cleanDiffHeaderPath(rest.slice(idx + 1), "b");
    if (leftCandidate && rightCandidate && leftCandidate === rightCandidate) {
      return { aPath: leftCandidate, bPath: rightCandidate };
    }
    splitIdx = idx;
    searchFrom = idx + 1;
  }

  if (splitIdx !== -1) {
    return {
      aPath: cleanDiffHeaderPath(rest.slice(0, splitIdx), "a"),
      bPath: cleanDiffHeaderPath(rest.slice(splitIdx + 1), "b"),
    };
  }

  return {};
}

function parseBinaryFilesLine(line: string): {
  aPath?: string;
  bPath?: string;
} {
  const match = /^Binary files (.+) and (.+) differ$/.exec(line);
  if (!match) return {};
  return {
    aPath: cleanDiffHeaderPath(match[1], "a"),
    bPath: cleanDiffHeaderPath(match[2], "b"),
  };
}

function isLikelyUnifiedFileHeaderPair(
  currentLine: string,
  nextLine: string | undefined,
): boolean {
  if (!nextLine) return false;
  if (!currentLine.startsWith("--- ") || !nextLine.startsWith("+++ ")) {
    return false;
  }
  const oldVal = currentLine.slice(4).trim();
  const newVal = nextLine.slice(4).trim();
  const oldLooksLikePath =
    oldVal === "/dev/null" ||
    oldVal.startsWith("a/") ||
    oldVal.startsWith('"a/');
  const newLooksLikePath =
    newVal === "/dev/null" ||
    newVal.startsWith("b/") ||
    newVal.startsWith('"b/');
  return oldLooksLikePath && newLooksLikePath;
}

function parseDiffDetails(diffText: string): ParsedDiffDetails {
  const normalizedText = diffText.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  if (normalizedText.trim().length === 0) {
    return {
      sections: [],
      orphanAddedLines: 0,
      orphanDeletedLines: 0,
      orphanChangedContentLines: [],
    };
  }

  const lines = normalizedText.split("\n");
  const sectionMap = new Map<string, ParsedDiffFileSection>();
  const sections: ParsedDiffFileSection[] = [];

  interface MutableSection {
    aPath?: string;
    bPath?: string;
    renameTo?: string;
    isCopy: boolean;
    isBinary: boolean;
    isNewFile: boolean;
    isDeletedFile: boolean;
    addedLines: number;
    deletedLines: number;
    changedContentLines: string[];
    addedContentLines: string[];
    deletedContentLines: string[];
    addedHunks: string[][];
    currentAddedHunk: string[] | null;
    inHunk: boolean;
    inBinaryPatch: boolean;
    sawMinusHeader: boolean;
    sawPlusHeader: boolean;
  }

  let current: MutableSection | null = null;
  let sawGitDiffHeader = false;
  let orphanAddedLines = 0;
  let orphanDeletedLines = 0;
  const orphanChangedContentLines: string[] = [];

  const createEmptySection = (): MutableSection => ({
    isCopy: false,
    isBinary: false,
    isNewFile: false,
    isDeletedFile: false,
    addedLines: 0,
    deletedLines: 0,
    changedContentLines: [],
    addedContentLines: [],
    deletedContentLines: [],
    addedHunks: [],
    currentAddedHunk: null,
    inHunk: false,
    inBinaryPatch: false,
    sawMinusHeader: false,
    sawPlusHeader: false,
  });

  const flushAddedHunk = (sec: MutableSection | null): void => {
    if (sec && sec.currentAddedHunk && sec.currentAddedHunk.length > 0) {
      sec.addedHunks.push(sec.currentAddedHunk);
      sec.currentAddedHunk = null;
    }
  };

  const flushCurrent = (): void => {
    if (!current) return;
    flushAddedHunk(current);
    const resolvedPath =
      current.renameTo && current.renameTo !== "/dev/null"
        ? current.renameTo
        : current.bPath && current.bPath !== "/dev/null"
          ? current.bPath
          : current.aPath && current.aPath !== "/dev/null"
            ? current.aPath
            : undefined;
    const previousPath =
      !current.isCopy &&
      current.aPath &&
      current.aPath !== "/dev/null" &&
      resolvedPath &&
      current.aPath !== resolvedPath
        ? current.aPath
        : undefined;

    if (resolvedPath) {
      const existing = sectionMap.get(resolvedPath);
      if (existing) {
        if (previousPath && !existing.previousPaths.includes(previousPath)) {
          existing.previousPaths.push(previousPath);
        }
        existing.isBinary = existing.isBinary || current.isBinary;
        existing.isNewFile = existing.isNewFile && current.isNewFile;
        existing.isDeletedFile = existing.isDeletedFile || current.isDeletedFile;
        existing.addedLines += current.addedLines;
        existing.deletedLines += current.deletedLines;
        existing.changedContentLines.push(...current.changedContentLines);
        existing.addedContentLines.push(...current.addedContentLines);
        existing.deletedContentLines.push(...current.deletedContentLines);
        existing.addedHunks.push(...current.addedHunks);
      } else {
        const entry: ParsedDiffFileSection = {
          path: resolvedPath,
          previousPaths: previousPath ? [previousPath] : [],
          isBinary: current.isBinary,
          isNewFile: current.isNewFile,
          isDeletedFile: current.isDeletedFile,
          addedLines: current.addedLines,
          deletedLines: current.deletedLines,
          changedContentLines: [...current.changedContentLines],
          addedContentLines: [...current.addedContentLines],
          deletedContentLines: [...current.deletedContentLines],
          addedHunks: [...current.addedHunks],
        };
        sectionMap.set(resolvedPath, entry);
        sections.push(entry);
      }
    } else {
      orphanAddedLines += current.addedLines;
      orphanDeletedLines += current.deletedLines;
      orphanChangedContentLines.push(...current.changedContentLines);
    }
    current = null;
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    if (line.startsWith("diff --git ")) {
      sawGitDiffHeader = true;
      flushCurrent();
      current = createEmptySection();
      const parsed = parseDiffGitHeader(line);
      current.aPath = parsed.aPath;
      current.bPath = parsed.bPath;
      continue;
    }

    if (line === "GIT binary patch") {
      if (!current) current = createEmptySection();
      flushAddedHunk(current);
      current.inHunk = false;
      current.inBinaryPatch = true;
      current.isBinary = true;
      continue;
    }

    if (line.startsWith("Binary files ") && line.endsWith(" differ")) {
      if (!current) current = createEmptySection();
      flushAddedHunk(current);
      current.inHunk = false;
      current.inBinaryPatch = true;
      current.isBinary = true;
      const parsed = parseBinaryFilesLine(line);
      if (parsed.aPath) current.aPath = parsed.aPath;
      if (parsed.bPath) current.bPath = parsed.bPath;
      continue;
    }

    if (current?.inBinaryPatch) {
      continue;
    }

    if (line.startsWith("@@ ")) {
      if (!current) current = createEmptySection();
      flushAddedHunk(current);
      current.inHunk = true;
      continue;
    }

    if (line === "\\ No newline at end of file") {
      continue;
    }

    // Detect a new non-git unified diff file header pair even after a previous hunk
    if (
      !sawGitDiffHeader &&
      current?.inHunk &&
      isLikelyUnifiedFileHeaderPair(line, lines[i + 1])
    ) {
      flushCurrent();
      current = createEmptySection();
      current.aPath = cleanDiffHeaderPath(line.slice(4), "a");
      if (current.aPath === "/dev/null") current.isNewFile = true;
      current.sawMinusHeader = true;
      continue;
    }

    if (!current || !current.inHunk) {
      if (line.startsWith("new file mode ")) {
        if (!current) current = createEmptySection();
        current.isNewFile = true;
        continue;
      }
      if (line.startsWith("deleted file mode ")) {
        if (!current) current = createEmptySection();
        current.isDeletedFile = true;
        continue;
      }
      if (line.startsWith("rename from ")) {
        if (!current) current = createEmptySection();
        const raw = normalizePath(unquoteGitPath(line.slice("rename from ".length)));
        if (raw) current.aPath = raw;
        continue;
      }
      if (line.startsWith("rename to ")) {
        if (!current) current = createEmptySection();
        const raw = normalizePath(unquoteGitPath(line.slice("rename to ".length)));
        if (raw) current.renameTo = raw;
        continue;
      }
      if (line.startsWith("copy from ")) {
        if (!current) current = createEmptySection();
        current.isCopy = true;
        continue;
      }
      if (line.startsWith("copy to ")) {
        if (!current) current = createEmptySection();
        current.isCopy = true;
        const raw = normalizePath(unquoteGitPath(line.slice("copy to ".length)));
        if (raw) current.renameTo = raw;
        continue;
      }
      if (line.startsWith("--- ")) {
        if (
          current &&
          (current.sawMinusHeader ||
            current.sawPlusHeader ||
            current.addedLines > 0 ||
            current.deletedLines > 0)
        ) {
          flushCurrent();
        }
        if (!current) current = createEmptySection();
        current.aPath = cleanDiffHeaderPath(line.slice(4), "a");
        if (current.aPath === "/dev/null") current.isNewFile = true;
        current.sawMinusHeader = true;
        continue;
      }
      if (line.startsWith("+++ ")) {
        if (!current) current = createEmptySection();
        current.bPath = cleanDiffHeaderPath(line.slice(4), "b");
        if (current.bPath === "/dev/null") current.isDeletedFile = true;
        current.sawPlusHeader = true;
        continue;
      }
      if (DIFF_METADATA_PREFIXES.some((prefix) => line.startsWith(prefix))) {
        continue;
      }
    }

    if (line.startsWith("+")) {
      if (!current && line.startsWith("+++ ")) {
        continue;
      }
      const content = line.slice(1);
      if (current) {
        current.addedLines += 1;
        current.changedContentLines.push(content);
        current.addedContentLines.push(content);
        if (!current.currentAddedHunk) {
          current.currentAddedHunk = [];
        }
        current.currentAddedHunk.push(content);
      } else {
        orphanAddedLines += 1;
        orphanChangedContentLines.push(content);
      }
      continue;
    }

    if (line.startsWith("-")) {
      if (!current && line.startsWith("--- ")) {
        continue;
      }
      const content = line.slice(1);
      if (current) {
        flushAddedHunk(current);
        current.deletedLines += 1;
        current.changedContentLines.push(content);
        current.deletedContentLines.push(content);
      } else {
        orphanDeletedLines += 1;
        orphanChangedContentLines.push(content);
      }
      continue;
    }

    if (current?.inHunk) {
      flushAddedHunk(current);
    }
  }

  flushCurrent();

  return {
    sections,
    orphanAddedLines,
    orphanDeletedLines,
    orphanChangedContentLines,
  };
}

export function isDocsOnlyPath(filePath: string): boolean {
  const normalized = normalizePath(filePath);
  if (!normalized) return false;
  const basename = normalized.slice(normalized.lastIndexOf("/") + 1);
  if (DOCS_TEXT_EXT_RE.test(basename)) return true;
  if (LICENSE_BASENAME_RE.test(basename)) return true;
  if (DOCS_DIR_RE.test(normalized)) {
    return (
      DOCS_ASSET_EXT_RE.test(basename) ||
      DOCS_EXTENSIONLESS_BASENAME_RE.test(basename)
    );
  }
  return false;
}

export function isTestFilePath(filePath: string): boolean {
  const normalized = normalizePath(filePath);
  if (!normalized) return false;
  if (isDocsOnlyPath(normalized)) return false;
  if (TEST_DIR_RE.test(normalized)) return true;
  const basename = normalized.slice(normalized.lastIndexOf("/") + 1);
  return TEST_FILENAME_RE.test(basename);
}

export function isProdFilePath(filePath: string): boolean {
  const normalized = normalizePath(filePath);
  if (!normalized) return false;
  return !isDocsOnlyPath(normalized) && !isTestFilePath(normalized);
}

export function isSensitivePath(filePath: string): boolean {
  const normalized = normalizePath(filePath);
  if (!normalized || isDocsOnlyPath(normalized) || isTestFilePath(normalized)) {
    return false;
  }
  // Strip trailing glob syntax for ownedPaths patterns (e.g., "src/auth/**" -> "src/auth")
  const cleaned = normalized.replace(/\/?\*\*?$/, "");
  return SENSITIVE_PATH_RE.test(cleaned);
}

export function isContractPath(filePath: string): boolean {
  const normalized = normalizePath(filePath);
  if (!normalized || isDocsOnlyPath(normalized) || isTestFilePath(normalized)) {
    return false;
  }
  const cleaned = normalized.replace(/\/?\*\*?$/, "");
  return CONTRACTS_PATH_RE.test(cleaned);
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function isFileReferencedInContracts(
  filePath: string,
  contractsMarkdown: string | undefined,
): boolean {
  if (!contractsMarkdown || contractsMarkdown.trim().length === 0) {
    return false;
  }
  const normalized = normalizePath(filePath);
  if (!normalized) return false;

  const fullPathRe = new RegExp(
    `(?:^|[\\s\`"'(\\[])(?:\\.?/)?${escapeRegExp(normalized)}(?=$|[\\s\`"')\\].,:;])`,
  );
  if (fullPathRe.test(contractsMarkdown)) {
    return true;
  }

  const basename = normalized.slice(normalized.lastIndexOf("/") + 1);
  if (
    basename.includes(".") &&
    !GENERIC_CONTRACT_BASENAMES.has(basename.toLowerCase())
  ) {
    const backtickBasenameRe = new RegExp(
      `\`(?:\\.?/)?${escapeRegExp(basename)}\``,
    );
    if (backtickBasenameRe.test(contractsMarkdown)) {
      return true;
    }
  }

  return false;
}

function getSectionPaths(section: ParsedDiffFileSection): string[] {
  if (section.previousPaths.length === 0) return [section.path];
  return [...section.previousPaths, section.path];
}

function metricsFromParsedDiff(details: ParsedDiffDetails): DiffReviewMetrics {
  const changedFilesSet = new Set<string>();
  let addedLines = details.orphanAddedLines;
  let deletedLines = details.orphanDeletedLines;
  let hasProdChanges = false;
  let hasTestChanges = false;

  for (const section of details.sections) {
    addedLines += section.addedLines;
    deletedLines += section.deletedLines;
    for (const filePath of getSectionPaths(section)) {
      changedFilesSet.add(filePath);
      if (isTestFilePath(filePath)) {
        hasTestChanges = true;
      } else if (isProdFilePath(filePath)) {
        hasProdChanges = true;
      }
    }
  }

  return {
    changedFiles: Array.from(changedFilesSet),
    addedLines,
    deletedLines,
    totalChangedLines: addedLines + deletedLines,
    hasProdChanges,
    hasTestChanges,
  };
}

function computeProdDiffLineCounts(details: ParsedDiffDetails): {
  prodAddedLines: number;
  prodDeletedLines: number;
  prodChangedLines: number;
} {
  let prodAddedLines = details.orphanAddedLines;
  let prodDeletedLines = details.orphanDeletedLines;
  for (const section of details.sections) {
    if (getSectionPaths(section).some(isProdFilePath)) {
      prodAddedLines += section.addedLines;
      prodDeletedLines += section.deletedLines;
    }
  }
  return {
    prodAddedLines,
    prodDeletedLines,
    prodChangedLines: prodAddedLines + prodDeletedLines,
  };
}

function collectNumstatPaths(
  numstat: readonly DiffFileNumstat[] | undefined,
): string[] {
  if (!numstat || numstat.length === 0) return [];
  const paths: string[] = [];
  for (const entry of numstat) {
    if (entry.previousPath) {
      const normPrev = normalizePath(entry.previousPath);
      if (normPrev) paths.push(normPrev);
    }
    const normPath = normalizePath(entry.path);
    if (normPath) paths.push(normPath);
  }
  return paths;
}

function mergeUntruncatedDiffMetrics(
  parsedMetrics: DiffReviewMetrics,
  changedFiles?: readonly string[],
  numstat?: readonly DiffFileNumstat[],
): DiffReviewMetrics {
  const numstatPaths = collectNumstatPaths(numstat);
  const extraFiles = (changedFiles ?? [])
    .map(normalizePath)
    .filter((p) => p.length > 0);
  if (numstatPaths.length === 0 && extraFiles.length === 0) {
    return parsedMetrics;
  }

  const allFiles = Array.from(
    new Set([...numstatPaths, ...extraFiles, ...parsedMetrics.changedFiles]),
  );

  let addedLines = parsedMetrics.addedLines;
  let deletedLines = parsedMetrics.deletedLines;
  if (numstat && numstat.length > 0) {
    addedLines = 0;
    deletedLines = 0;
    for (const entry of numstat) {
      addedLines += entry.addedLines;
      deletedLines += entry.deletedLines;
    }
  }

  let hasProdChanges = false;
  let hasTestChanges = false;
  for (const filePath of allFiles) {
    if (isTestFilePath(filePath)) {
      hasTestChanges = true;
    } else if (isProdFilePath(filePath)) {
      hasProdChanges = true;
    }
  }

  return {
    changedFiles: allFiles,
    addedLines,
    deletedLines,
    totalChangedLines: addedLines + deletedLines,
    hasProdChanges,
    hasTestChanges,
  };
}

function computeNumstatProdChangedLines(
  numstat: readonly DiffFileNumstat[] | undefined,
): number | undefined {
  if (!numstat || numstat.length === 0) return undefined;
  let prodChangedLines = 0;
  for (const entry of numstat) {
    const paths = [
      ...(entry.previousPath ? [normalizePath(entry.previousPath)] : []),
      normalizePath(entry.path),
    ].filter((p) => p.length > 0);
    if (paths.some(isProdFilePath)) {
      prodChangedLines += entry.addedLines + entry.deletedLines;
    }
  }
  return prodChangedLines;
}

function stripTsCommentsPreservingNewlines(source: string): string | null {
  let out = "";
  let inSingle = false;
  let inDouble = false;
  let inTemplate = false;
  let inLineComment = false;
  let inBlockComment = false;

  for (let i = 0; i < source.length; i++) {
    const ch = source[i]!;
    const next = source[i + 1];

    if (inLineComment) {
      if (ch === "\n") {
        inLineComment = false;
        out += "\n";
      } else {
        out += " ";
      }
      continue;
    }

    if (inBlockComment) {
      if (ch === "*" && next === "/") {
        inBlockComment = false;
        out += "  ";
        i++;
      } else if (ch === "\n") {
        out += "\n";
      } else {
        out += " ";
      }
      continue;
    }

    if (inSingle) {
      out += ch;
      if (ch === "\\" && next !== undefined) {
        out += next;
        i++;
      } else if (ch === "'") {
        inSingle = false;
      }
      continue;
    }

    if (inDouble) {
      out += ch;
      if (ch === "\\" && next !== undefined) {
        out += next;
        i++;
      } else if (ch === '"') {
        inDouble = false;
      }
      continue;
    }

    if (inTemplate) {
      out += ch;
      if (ch === "\\" && next !== undefined) {
        out += next;
        i++;
      } else if (ch === "`") {
        inTemplate = false;
      }
      continue;
    }

    if (ch === "/" && next === "/") {
      inLineComment = true;
      out += "  ";
      i++;
      continue;
    }
    if (ch === "/" && next === "*") {
      inBlockComment = true;
      out += "  ";
      i++;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      out += ch;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      out += ch;
      continue;
    }
    if (ch === "`") {
      inTemplate = true;
      out += ch;
      continue;
    }
    out += ch;
  }

  if (inBlockComment || inSingle || inDouble || inTemplate) {
    return null;
  }
  return out;
}

function isIdentStart(ch: string | undefined): boolean {
  return ch !== undefined && /[A-Za-z_$]/.test(ch);
}

function isIdentPart(ch: string | undefined): boolean {
  return ch !== undefined && /[A-Za-z0-9_$]/.test(ch);
}

function skipWs(src: string, pos: number): number {
  let i = pos;
  while (i < src.length && /\s/.test(src[i]!)) {
    i++;
  }
  return i;
}

function matchKeywordAt(src: string, pos: number, kw: string): boolean {
  return src.startsWith(kw, pos) && !isIdentPart(src[pos + kw.length]);
}

function scanStringLiteralEnd(src: string, pos: number): number {
  const quote = src[pos];
  if (quote !== "'" && quote !== '"' && quote !== "`") return -1;
  for (let i = pos + 1; i < src.length; i++) {
    const ch = src[i]!;
    if (ch === "\\" && i + 1 < src.length) {
      i++;
      continue;
    }
    if (ch === quote) return i + 1;
  }
  return -1;
}

function scanIdentEnd(src: string, pos: number): number {
  if (!isIdentStart(src[pos])) return -1;
  let i = pos + 1;
  while (i < src.length && isIdentPart(src[i])) {
    i++;
  }
  return i;
}

function scanBalancedBlockEnd(
  src: string,
  openPos: number,
  openCh: "{" | "(" | "[",
  closeCh: "}" | ")" | "]",
): number {
  if (src[openPos] !== openCh) return -1;
  let depth = 0;
  for (let i = openPos; i < src.length; i++) {
    const ch = src[i]!;
    if (ch === "'" || ch === '"' || ch === "`") {
      const end = scanStringLiteralEnd(src, i);
      if (end === -1) return -1;
      i = end - 1;
      continue;
    }
    if (ch === openCh) depth++;
    else if (ch === closeCh) {
      depth--;
      if (depth === 0) return i + 1;
    }
  }
  return -1;
}

function scanOptionalGenericParamsEnd(src: string, pos: number): number {
  const start = skipWs(src, pos);
  if (src[start] !== "<") return pos;
  let angleDepth = 0;
  let braceDepth = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  for (let i = start; i < src.length; i++) {
    const ch = src[i]!;
    if (ch === "'" || ch === '"' || ch === "`") {
      const end = scanStringLiteralEnd(src, i);
      if (end === -1) return -1;
      i = end - 1;
      continue;
    }
    if (ch === "=" && src[i + 1] === ">") {
      i++;
      continue;
    }
    if (ch === "{") braceDepth++;
    else if (ch === "}") {
      if (braceDepth === 0) return -1;
      braceDepth--;
    } else if (ch === "(") parenDepth++;
    else if (ch === ")") {
      if (parenDepth === 0) return -1;
      parenDepth--;
    } else if (ch === "[") bracketDepth++;
    else if (ch === "]") {
      if (bracketDepth === 0) return -1;
      bracketDepth--;
    } else if (braceDepth === 0 && parenDepth === 0 && bracketDepth === 0) {
      if (ch === "<") angleDepth++;
      else if (ch === ">") {
        angleDepth--;
        if (angleDepth === 0) return i + 1;
      }
    }
  }
  return -1;
}

const SPECIFIER_ITEM_RE =
  /^(?:type\s+)?[A-Za-z_$][\w$]*(?:\s+as\s+[A-Za-z_$][\w$]*)?$/;
const TYPE_ONLY_SPECIFIER_ITEM_RE =
  /^type\s+[A-Za-z_$][\w$]*(?:\s+as\s+[A-Za-z_$][\w$]*)?$/;

function validateSpecifierList(
  inner: string,
  requireTypePrefixOnAll: boolean,
): boolean {
  const trimmed = inner.trim();
  if (trimmed.length === 0) return true;
  const parts = trimmed.split(",");
  for (let idx = 0; idx < parts.length; idx++) {
    const part = parts[idx]!.trim();
    if (part.length === 0) {
      if (idx === parts.length - 1) continue; // trailing comma
      return false;
    }
    const re = requireTypePrefixOnAll
      ? TYPE_ONLY_SPECIFIER_ITEM_RE
      : SPECIFIER_ITEM_RE;
    if (!re.test(part)) return false;
  }
  return true;
}

const PURE_ENUM_VALUE_TOKEN_RE =
  /^(?:(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|-?(?:0[xX][0-9a-fA-F_]+|0[bB][01_]+|0[oO][0-7_]+|\d[\d_]*(?:\.[\d_]+)?)|[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)|\s+|<<|>>>?|&&|\|\||[|&^+\-*/~])+$/;

const PURE_ENUM_FORBIDDEN_WORD_RE =
  /\b(?:new|await|yield|function|class|return|throw|typeof|delete|void|require|import|eval|Function)\b/;

function validatePureEnumBody(inner: string): boolean {
  const trimmed = inner.trim();
  if (trimmed.length === 0) return true;
  // Split top-level members on commas outside quotes
  const members: string[] = [];
  let start = 0;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]!;
    if (ch === "'" || ch === '"') {
      const end = scanStringLiteralEnd(trimmed, i);
      if (end === -1) return false;
      i = end - 1;
      continue;
    }
    if (ch === "," ) {
      members.push(trimmed.slice(start, i));
      start = i + 1;
    }
  }
  members.push(trimmed.slice(start));

  for (let idx = 0; idx < members.length; idx++) {
    const member = members[idx]!.trim();
    if (member.length === 0) {
      if (idx === members.length - 1) continue;
      return false;
    }
    // Find first '=' outside quotes
    let eqIdx = -1;
    for (let i = 0; i < member.length; i++) {
      const ch = member[i]!;
      if (ch === "'" || ch === '"') {
        const end = scanStringLiteralEnd(member, i);
        if (end === -1) return false;
        i = end - 1;
        continue;
      }
      if (ch === "=") {
        eqIdx = i;
        break;
      }
    }
    const keyPart = (eqIdx === -1 ? member : member.slice(0, eqIdx)).trim();
    const isValidKey =
      /^[A-Za-z_$][\w$]*$/.test(keyPart) ||
      /^"(?:\\.|[^"\\])*"$/.test(keyPart) ||
      /^'(?:\\.|[^'\\])*'$/.test(keyPart);
    if (!isValidKey) return false;
    if (eqIdx !== -1) {
      const valPart = member.slice(eqIdx + 1).trim();
      if (valPart.length === 0) return false;
      if (/[(){}[\];`=>]/.test(valPart)) return false;
      if (PURE_ENUM_FORBIDDEN_WORD_RE.test(valPart)) return false;
      if (!PURE_ENUM_VALUE_TOKEN_RE.test(valPart)) return false;
    }
  }
  return true;
}

const TYPE_ALIAS_CONTINUATION_TAIL_RE =
  /(?:=>|[=|&?:,(<[{]|\b(?:extends|keyof|typeof|readonly|infer|is|in|unique|asserts))$/;
const TYPE_ALIAS_CONTINUATION_HEAD_RE =
  /^(?:[|&?:=,.\[]|\bextends\b)/;

function scanTypeAliasRhsEnd(src: string, rhsStart: number): number {
  let braceDepth = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  let sawContent = false;
  let lastNonWsEnd = rhsStart;

  for (let i = rhsStart; i < src.length; i++) {
    const ch = src[i]!;
    if (ch === "'" || ch === '"' || ch === "`") {
      const end = scanStringLiteralEnd(src, i);
      if (end === -1) return -1;
      sawContent = true;
      lastNonWsEnd = end;
      i = end - 1;
      continue;
    }
    if (ch === "{") {
      braceDepth++;
      sawContent = true;
      lastNonWsEnd = i + 1;
      continue;
    }
    if (ch === "}") {
      if (braceDepth === 0) return -1;
      braceDepth--;
      sawContent = true;
      lastNonWsEnd = i + 1;
      continue;
    }
    if (ch === "(") {
      parenDepth++;
      sawContent = true;
      lastNonWsEnd = i + 1;
      continue;
    }
    if (ch === ")") {
      if (parenDepth === 0) return -1;
      parenDepth--;
      sawContent = true;
      lastNonWsEnd = i + 1;
      continue;
    }
    if (ch === "[") {
      bracketDepth++;
      sawContent = true;
      lastNonWsEnd = i + 1;
      continue;
    }
    if (ch === "]") {
      if (bracketDepth === 0) return -1;
      bracketDepth--;
      sawContent = true;
      lastNonWsEnd = i + 1;
      continue;
    }
    if (braceDepth === 0 && parenDepth === 0 && bracketDepth === 0) {
      if (ch === ";") {
        return sawContent ? i + 1 : -1;
      }
      if (ch === "\n" && sawContent) {
        const beforeText = src.slice(rhsStart, lastNonWsEnd).trimEnd();
        const nextPos = skipWs(src, i + 1);
        if (nextPos >= src.length) {
          return nextPos;
        }
        const afterPreview = src.slice(nextPos, nextPos + 32);
        const tailContinues = TYPE_ALIAS_CONTINUATION_TAIL_RE.test(beforeText);
        const headContinues = TYPE_ALIAS_CONTINUATION_HEAD_RE.test(afterPreview);
        if (!tailContinues && !headContinues) {
          return nextPos;
        }
      }
    }
    if (!/\s/.test(ch)) {
      sawContent = true;
      lastNonWsEnd = i + 1;
    }
  }

  if (!sawContent || braceDepth !== 0 || parenDepth !== 0 || bracketDepth !== 0) {
    return -1;
  }
  return src.length;
}

function areHunkLinesPureDeclarations(
  lines: readonly string[],
  isAmbientDts: boolean,
): { valid: boolean; sawDeclaration: boolean } {
  const stripped = stripTsCommentsPreservingNewlines(lines.join("\n"));
  if (stripped === null) {
    return { valid: false, sawDeclaration: false };
  }

  let pos = 0;
  let sawDeclaration = false;

  while (pos < stripped.length) {
    pos = skipWs(stripped, pos);
    while (pos < stripped.length && stripped[pos] === ";") {
      pos = skipWs(stripped, pos + 1);
    }
    if (pos >= stripped.length) break;

    // 1. import statements (type imports or named imports with `from "..."` only)
    if (matchKeywordAt(stripped, pos, "import")) {
      let cur = skipWs(stripped, pos + "import".length);
      if (matchKeywordAt(stripped, cur, "type")) {
        cur = skipWs(stripped, cur + "type".length);
        // Accept `import type Foo from "..."`, `import type * as Foo from "..."`, `import type { ... } from "..."`
        if (stripped[cur] === "{") {
          const closePos = scanBalancedBlockEnd(stripped, cur, "{", "}");
          if (closePos === -1) return { valid: false, sawDeclaration: false };
          if (!validateSpecifierList(stripped.slice(cur + 1, closePos - 1), false)) {
            return { valid: false, sawDeclaration: false };
          }
          cur = skipWs(stripped, closePos);
        } else if (stripped[cur] === "*") {
          cur = skipWs(stripped, cur + 1);
          if (!matchKeywordAt(stripped, cur, "as")) {
            return { valid: false, sawDeclaration: false };
          }
          cur = skipWs(stripped, cur + 2);
          const idEnd = scanIdentEnd(stripped, cur);
          if (idEnd === -1) return { valid: false, sawDeclaration: false };
          cur = skipWs(stripped, idEnd);
        } else {
          const idEnd = scanIdentEnd(stripped, cur);
          if (idEnd === -1) return { valid: false, sawDeclaration: false };
          cur = skipWs(stripped, idEnd);
          if (stripped[cur] === ",") {
            cur = skipWs(stripped, cur + 1);
            if (stripped[cur] === "{") {
              const closePos = scanBalancedBlockEnd(stripped, cur, "{", "}");
              if (closePos === -1) return { valid: false, sawDeclaration: false };
              if (!validateSpecifierList(stripped.slice(cur + 1, closePos - 1), false)) {
                return { valid: false, sawDeclaration: false };
              }
              cur = skipWs(stripped, closePos);
            } else {
              return { valid: false, sawDeclaration: false };
            }
          }
        }
      } else if (stripped[cur] === "{") {
        // Named import: in non-.d.ts files every specifier must carry explicit `type`
        // (e.g. `import { type Foo, type Bar } from "..."`) so runtime value imports
        // cannot bypass per-task review.
        const closePos = scanBalancedBlockEnd(stripped, cur, "{", "}");
        if (closePos === -1) return { valid: false, sawDeclaration: false };
        const inner = stripped.slice(cur + 1, closePos - 1);
        if (!isAmbientDts && inner.trim().length === 0) {
          return { valid: false, sawDeclaration: false };
        }
        if (!validateSpecifierList(inner, !isAmbientDts)) {
          return { valid: false, sawDeclaration: false };
        }
        cur = skipWs(stripped, closePos);
      } else {
        return { valid: false, sawDeclaration: false };
      }

      if (!matchKeywordAt(stripped, cur, "from")) {
        return { valid: false, sawDeclaration: false };
      }
      cur = skipWs(stripped, cur + "from".length);
      if (stripped[cur] !== "'" && stripped[cur] !== '"') {
        return { valid: false, sawDeclaration: false };
      }
      const strEnd = scanStringLiteralEnd(stripped, cur);
      if (strEnd === -1) return { valid: false, sawDeclaration: false };
      pos = strEnd;
      continue;
    }

    let cur = pos;
    let hasExport = false;
    let hasDeclare = false;
    if (matchKeywordAt(stripped, cur, "export")) {
      hasExport = true;
      cur = skipWs(stripped, cur + "export".length);
    }
    if (matchKeywordAt(stripped, cur, "declare")) {
      hasDeclare = true;
      cur = skipWs(stripped, cur + "declare".length);
    }

    // 2. Pure export re-exports (`export type { ... }`, `export type * from ...`, `export * from ...`, `export { ... } from ...`)
    if (hasExport && !hasDeclare) {
      // `export type { ... } (from "...")?` or `export type * (as X)? from "..."`
      if (matchKeywordAt(stripped, cur, "type")) {
        const afterType = skipWs(stripped, cur + "type".length);
        if (stripped[afterType] === "{") {
          const closePos = scanBalancedBlockEnd(stripped, afterType, "{", "}");
          if (closePos === -1) return { valid: false, sawDeclaration: false };
          if (!validateSpecifierList(stripped.slice(afterType + 1, closePos - 1), false)) {
            return { valid: false, sawDeclaration: false };
          }
          let next = skipWs(stripped, closePos);
          if (matchKeywordAt(stripped, next, "from")) {
            next = skipWs(stripped, next + "from".length);
            if (stripped[next] !== "'" && stripped[next] !== '"') {
              return { valid: false, sawDeclaration: false };
            }
            const strEnd = scanStringLiteralEnd(stripped, next);
            if (strEnd === -1) return { valid: false, sawDeclaration: false };
            pos = strEnd;
          } else {
            pos = closePos;
          }
          sawDeclaration = true;
          continue;
        }
        if (stripped[afterType] === "*") {
          let next = skipWs(stripped, afterType + 1);
          if (matchKeywordAt(stripped, next, "as")) {
            next = skipWs(stripped, next + 2);
            const idEnd = scanIdentEnd(stripped, next);
            if (idEnd === -1) return { valid: false, sawDeclaration: false };
            next = skipWs(stripped, idEnd);
          }
          if (!matchKeywordAt(stripped, next, "from")) {
            return { valid: false, sawDeclaration: false };
          }
          next = skipWs(stripped, next + "from".length);
          if (stripped[next] !== "'" && stripped[next] !== '"') {
            return { valid: false, sawDeclaration: false };
          }
          const strEnd = scanStringLiteralEnd(stripped, next);
          if (strEnd === -1) return { valid: false, sawDeclaration: false };
          pos = strEnd;
          sawDeclaration = true;
          continue;
        }
      }

      // `export * (as X)? from "..."` — ambient `.d.ts` only (runtime barrel in `.ts` must use `export type *`)
      if (isAmbientDts && stripped[cur] === "*") {
        let next = skipWs(stripped, cur + 1);
        if (matchKeywordAt(stripped, next, "as")) {
          next = skipWs(stripped, next + 2);
          const idEnd = scanIdentEnd(stripped, next);
          if (idEnd === -1) return { valid: false, sawDeclaration: false };
          next = skipWs(stripped, idEnd);
        }
        if (!matchKeywordAt(stripped, next, "from")) {
          return { valid: false, sawDeclaration: false };
        }
        next = skipWs(stripped, next + "from".length);
        if (stripped[next] !== "'" && stripped[next] !== '"') {
          return { valid: false, sawDeclaration: false };
        }
        const strEnd = scanStringLiteralEnd(stripped, next);
        if (strEnd === -1) return { valid: false, sawDeclaration: false };
        pos = strEnd;
        sawDeclaration = true;
        continue;
      }

      // `export { ... } from "..."` or `export { type A, type B }`
      if (stripped[cur] === "{") {
        const closePos = scanBalancedBlockEnd(stripped, cur, "{", "}");
        if (closePos === -1) return { valid: false, sawDeclaration: false };
        const inner = stripped.slice(cur + 1, closePos - 1);
        let next = skipWs(stripped, closePos);
        if (matchKeywordAt(stripped, next, "from")) {
          if (!isAmbientDts && inner.trim().length === 0) {
            return { valid: false, sawDeclaration: false };
          }
          if (!validateSpecifierList(inner, !isAmbientDts)) {
            return { valid: false, sawDeclaration: false };
          }
          next = skipWs(stripped, next + "from".length);
          if (stripped[next] !== "'" && stripped[next] !== '"') {
            return { valid: false, sawDeclaration: false };
          }
          const strEnd = scanStringLiteralEnd(stripped, next);
          if (strEnd === -1) return { valid: false, sawDeclaration: false };
          pos = strEnd;
        } else {
          // Without `from`, every exported specifier must be `type ...` so local runtime bindings cannot leak
          if (!validateSpecifierList(inner, true) || inner.trim().length === 0) {
            return { valid: false, sawDeclaration: false };
          }
          pos = closePos;
        }
        sawDeclaration = true;
        continue;
      }
    }

    // 3. `interface` declaration
    if (matchKeywordAt(stripped, cur, "interface")) {
      cur = skipWs(stripped, cur + "interface".length);
      const idEnd = scanIdentEnd(stripped, cur);
      if (idEnd === -1) return { valid: false, sawDeclaration: false };
      cur = scanOptionalGenericParamsEnd(stripped, idEnd);
      if (cur === -1) return { valid: false, sawDeclaration: false };
      // Scan optional `extends ...` up to `{`
      let bracePos = -1;
      let angleDepth = 0;
      let parenDepth = 0;
      let bracketDepth = 0;
      for (let i = cur; i < stripped.length; i++) {
        const ch = stripped[i]!;
        if (ch === "'" || ch === '"' || ch === "`") {
          const end = scanStringLiteralEnd(stripped, i);
          if (end === -1) return { valid: false, sawDeclaration: false };
          i = end - 1;
          continue;
        }
        if (ch === "=" && stripped[i + 1] === ">") {
          i++;
          continue;
        }
        if (ch === "(") parenDepth++;
        else if (ch === ")") {
          if (parenDepth === 0) return { valid: false, sawDeclaration: false };
          parenDepth--;
        } else if (ch === "[") bracketDepth++;
        else if (ch === "]") {
          if (bracketDepth === 0) return { valid: false, sawDeclaration: false };
          bracketDepth--;
        } else if (ch === "<") angleDepth++;
        else if (ch === ">" && angleDepth > 0) angleDepth--;
        else if (
          ch === "{" &&
          angleDepth === 0 &&
          parenDepth === 0 &&
          bracketDepth === 0
        ) {
          bracePos = i;
          break;
        } else if (
          ch === ";" &&
          angleDepth === 0 &&
          parenDepth === 0 &&
          bracketDepth === 0
        ) {
          return { valid: false, sawDeclaration: false };
        }
      }
      if (bracePos === -1) return { valid: false, sawDeclaration: false };
      const closePos = scanBalancedBlockEnd(stripped, bracePos, "{", "}");
      if (closePos === -1) return { valid: false, sawDeclaration: false };
      pos = closePos;
      sawDeclaration = true;
      continue;
    }

    // 4. `type` alias declaration
    if (matchKeywordAt(stripped, cur, "type")) {
      cur = skipWs(stripped, cur + "type".length);
      const idEnd = scanIdentEnd(stripped, cur);
      if (idEnd === -1) return { valid: false, sawDeclaration: false };
      cur = scanOptionalGenericParamsEnd(stripped, idEnd);
      if (cur === -1) return { valid: false, sawDeclaration: false };
      cur = skipWs(stripped, cur);
      if (stripped[cur] !== "=" || stripped[cur + 1] === "=") {
        return { valid: false, sawDeclaration: false };
      }
      const rhsEnd = scanTypeAliasRhsEnd(stripped, cur + 1);
      if (rhsEnd === -1) return { valid: false, sawDeclaration: false };
      pos = rhsEnd;
      sawDeclaration = true;
      continue;
    }

    // 5. `enum` / `const enum` declaration (pure constant members only)
    let isConstEnum = false;
    if (matchKeywordAt(stripped, cur, "const")) {
      const afterConst = skipWs(stripped, cur + "const".length);
      if (matchKeywordAt(stripped, afterConst, "enum")) {
        isConstEnum = true;
        cur = afterConst;
      } else {
        // Runtime `const` declaration -> rejected!
        return { valid: false, sawDeclaration: false };
      }
    }
    if (isConstEnum || matchKeywordAt(stripped, cur, "enum")) {
      cur = skipWs(stripped, cur + "enum".length);
      const idEnd = scanIdentEnd(stripped, cur);
      if (idEnd === -1) return { valid: false, sawDeclaration: false };
      cur = skipWs(stripped, idEnd);
      if (stripped[cur] !== "{") return { valid: false, sawDeclaration: false };
      const closePos = scanBalancedBlockEnd(stripped, cur, "{", "}");
      if (closePos === -1) return { valid: false, sawDeclaration: false };
      if (!validatePureEnumBody(stripped.slice(cur + 1, closePos - 1))) {
        return { valid: false, sawDeclaration: false };
      }
      pos = closePos;
      sawDeclaration = true;
      continue;
    }

    // 6. Ambient `.d.ts` namespace / module blocks containing pure declarations only
    if (
      isAmbientDts &&
      hasDeclare &&
      (matchKeywordAt(stripped, cur, "namespace") ||
        matchKeywordAt(stripped, cur, "module"))
    ) {
      const kw = matchKeywordAt(stripped, cur, "namespace")
        ? "namespace"
        : "module";
      cur = skipWs(stripped, cur + kw.length);
      if (kw === "module" && (stripped[cur] === "'" || stripped[cur] === '"')) {
        const strEnd = scanStringLiteralEnd(stripped, cur);
        if (strEnd === -1) return { valid: false, sawDeclaration: false };
        cur = skipWs(stripped, strEnd);
      } else {
        let idEnd = scanIdentEnd(stripped, cur);
        if (idEnd === -1) return { valid: false, sawDeclaration: false };
        cur = idEnd;
        while (stripped[cur] === ".") {
          idEnd = scanIdentEnd(stripped, cur + 1);
          if (idEnd === -1) return { valid: false, sawDeclaration: false };
          cur = idEnd;
        }
        cur = skipWs(stripped, cur);
      }
      if (stripped[cur] !== "{") return { valid: false, sawDeclaration: false };
      const closePos = scanBalancedBlockEnd(stripped, cur, "{", "}");
      if (closePos === -1) return { valid: false, sawDeclaration: false };
      const innerRes = areHunkLinesPureDeclarations(
        [stripped.slice(cur + 1, closePos - 1)],
        true,
      );
      if (!innerRes.valid) return { valid: false, sawDeclaration: false };
      pos = closePos;
      sawDeclaration = true;
      continue;
    }

    // Any other top-level statement (function, class, const/let/var, control flow,
    // runtime expressions, partial property edits) is NOT a pure declaration!
    return { valid: false, sawDeclaration: false };
  }

  return { valid: true, sawDeclaration };
}

function isPureDeclarationDiffFromDetails(
  details: ParsedDiffDetails,
  changedFiles?: readonly string[],
): boolean {
  if (details.orphanAddedLines > 0 || details.orphanDeletedLines > 0) {
    return false;
  }

  const prodSections = details.sections.filter((section) =>
    getSectionPaths(section).some(isProdFilePath),
  );
  if (prodSections.length === 0) {
    return false;
  }

  // Fail closed if caller supplied a file inventory with prod files absent from the patch (e.g., truncated diff).
  if (changedFiles && changedFiles.length > 0) {
    const parsedProdPaths = new Set<string>();
    for (const section of prodSections) {
      for (const p of getSectionPaths(section)) {
        if (isProdFilePath(p)) parsedProdPaths.add(p);
      }
    }
    for (const rawFile of changedFiles) {
      const norm = normalizePath(rawFile);
      if (norm && isProdFilePath(norm) && !parsedProdPaths.has(norm)) {
        return false;
      }
    }
  }

  let sawAnyDeclaration = false;

  for (const section of prodSections) {
    if (
      section.isBinary ||
      section.isDeletedFile ||
      section.previousPaths.length > 0
    ) {
      return false;
    }
    if (!PURE_DECLARATION_FILE_EXT_RE.test(section.path)) {
      return false;
    }

    // Reject any deleted non-comment code lines (guards against contract-breaking edits/removals).
    if (section.deletedContentLines.length > 0) {
      const strippedDeleted = stripTsCommentsPreservingNewlines(
        section.deletedContentLines.join("\n"),
      );
      if (strippedDeleted === null || strippedDeleted.trim().length > 0) {
        return false;
      }
    }

    if (section.addedHunks.length === 0) {
      return false;
    }

    const isAmbientDts = AMBIENT_DTS_FILE_EXT_RE.test(section.path);
    for (const hunk of section.addedHunks) {
      const check = areHunkLinesPureDeclarations(hunk, isAmbientDts);
      if (!check.valid) {
        return false;
      }
      if (check.sawDeclaration) {
        sawAnyDeclaration = true;
      }
    }
  }

  return sawAnyDeclaration;
}

/**
 * Deterministically checks whether every changed non-test, non-docs file in a
 * unified diff consists solely of additive pure TypeScript type/interface/enum/
 * type-alias/export-type declarations with zero runtime executable logic and
 * zero contract-breaking deletions or renames.
 */
export function isPureDeclarationDiff(
  diffPatch: string,
  changedFiles?: readonly string[],
): boolean {
  if (!diffPatch || diffPatch.trim().length === 0) {
    return false;
  }
  const details = parseDiffDetails(diffPatch);
  return isPureDeclarationDiffFromDetails(details, changedFiles);
}

export function parseDiffReviewMetrics(diffText: string): DiffReviewMetrics {
  return metricsFromParsedDiff(parseDiffDetails(diffText));
}

function selectReviewLensesWithDetails(
  input: SelectReviewLensesInput,
  parsedDetails: ParsedDiffDetails,
): ReviewLens[] {
  const parsedMetrics = metricsFromParsedDiff(parsedDetails);
  const numstatPaths = collectNumstatPaths(input.numstat);

  const allChangedFiles = Array.from(
    new Set([
      ...numstatPaths,
      ...input.changedFiles.map(normalizePath).filter((p) => p.length > 0),
      ...parsedMetrics.changedFiles,
    ]),
  );
  const ownedPaths = (input.ownedPaths ?? [])
    .map(normalizePath)
    .filter((p) => p.length > 0);
  const allRelevantPaths = [...allChangedFiles, ...ownedPaths];

  const hasProdChanges =
    input.hasProdChanges ??
    (allChangedFiles.length > 0
      ? allChangedFiles.some(isProdFilePath)
      : parsedMetrics.hasProdChanges);
  const hasTestChanges =
    input.hasTestChanges ??
    (allChangedFiles.length > 0
      ? allChangedFiles.some(isTestFilePath)
      : parsedMetrics.hasTestChanges);

  const changedContentLines = [
    ...parsedDetails.sections.flatMap((s) => s.changedContentLines),
    ...parsedDetails.orphanChangedContentLines,
  ];
  const contentTextForMatching =
    changedContentLines.length > 0
      ? changedContentLines.join("\n")
      : input.diffText;
  const fullDiffAndChanged =
    input.diffText.trim().length > 0 ? input.diffText : contentTextForMatching;

  const prodContentLines =
    parsedDetails.sections.length > 0
      ? [
          ...parsedDetails.sections
            .filter((s) => getSectionPaths(s).some(isProdFilePath))
            .flatMap((s) => s.changedContentLines),
          ...parsedDetails.orphanChangedContentLines,
        ]
      : changedContentLines;
  const prodContentText =
    parsedDetails.sections.length > 0
      ? prodContentLines.join("\n")
      : fullDiffAndChanged;

  const prodLines = computeProdDiffLineCounts(parsedDetails);

  const matched = new Set<ReviewLens>();

  // 1. Security lens
  const hasSecurityPath = allRelevantPaths.some(
    (p) =>
      !isDocsOnlyPath(p) &&
      !isTestFilePath(p) &&
      SECURITY_PATH_RE.test(p.replace(/\/?\*\*?$/, "")),
  );
  const hasSecurityContent =
    SECURITY_CONTENT_RE.test(prodContentText) ||
    SECURITY_CONTENT_CASE_SENSITIVE_RE.test(prodContentText);
  if (hasSecurityPath || hasSecurityContent) {
    matched.add("security");
  }

  // 2. Contracts lens
  const hasContractsPath = allRelevantPaths.some(
    (p) =>
      !isDocsOnlyPath(p) &&
      !isTestFilePath(p) &&
      CONTRACTS_PATH_RE.test(p.replace(/\/?\*\*?$/, "")),
  );
  const hasExportChange =
    parsedDetails.sections.length > 0
      ? prodContentLines.some((line) => CONTRACT_SURFACE_EXPORT_RE.test(line))
      : changedContentLines.length > 0
        ? changedContentLines.some((line) =>
            CONTRACT_SURFACE_EXPORT_RE.test(line),
          )
        : CONTRACT_SURFACE_EXPORT_RE.test(input.diffText);
  const touchesContractMentionedFile = allChangedFiles.some(
    (file) =>
      isProdFilePath(file) &&
      isFileReferencedInContracts(file, input.contractsMarkdown),
  );
  if (
    input.isFinalReview === true ||
    hasContractsPath ||
    hasExportChange ||
    touchesContractMentionedFile
  ) {
    matched.add("contracts");
  }

  // 3. Concurrency lens
  const hasConcurrencyPath = allRelevantPaths.some(
    (p) =>
      !isDocsOnlyPath(p) &&
      !isTestFilePath(p) &&
      CONCURRENCY_PATH_RE.test(p.replace(/\/?\*\*?$/, "")),
  );
  const hasConcurrencyContent = CONCURRENCY_CONTENT_RE.test(prodContentText);
  if (hasConcurrencyPath || hasConcurrencyContent) {
    matched.add("concurrency");
  }

  // 4. Test gaps lens
  const numstatProdChangedLines = computeNumstatProdChangedLines(input.numstat);
  const effectiveProdChangedLines =
    numstatProdChangedLines ?? prodLines.prodChangedLines;
  const hasEdgeCaseCriteriaWithoutTests =
    !hasTestChanges &&
    (input.acceptanceCriteria ?? []).some((criterion) =>
      EDGE_CASE_CRITERIA_RE.test(criterion),
    );
  const hasNonTrivialProdWithoutTests =
    hasProdChanges &&
    !hasTestChanges &&
    (effectiveProdChangedLines >= TEST_GAP_MIN_CHANGED_LINES ||
      (input.diffTruncated === true && numstatProdChangedLines === undefined));
  const isRiskyFinalReview =
    input.isFinalReview === true &&
    (input.taskRisk === "high" || input.taskRisk === "medium");
  if (
    hasNonTrivialProdWithoutTests ||
    isRiskyFinalReview ||
    hasEdgeCaseCriteriaWithoutTests
  ) {
    matched.add("test_gaps");
  }

  // 5. Correctness lens (fallback if none fired, or high risk/complexity/difficulty/final review)
  if (
    matched.size === 0 ||
    input.taskComplexity === "high" ||
    input.taskDifficulty === "hard" ||
    input.taskRisk === "high" ||
    input.isFinalReview === true
  ) {
    matched.add("correctness");
  }

  return LENS_PRIORITY.filter((lens) => matched.has(lens)).slice(
    0,
    MAX_REVIEW_LENSES,
  );
}

export function selectReviewLenses(input: SelectReviewLensesInput): ReviewLens[] {
  const parsedDetails = parseDiffDetails(input.diffText);
  return selectReviewLensesWithDetails(input, parsedDetails);
}

const LENS_PROMPT_GUIDANCE: Record<ReviewLens, string> = {
  security:
    "- **Security (`security`)**: Hunt for injection (shell/SQL), unvalidated trust-boundary inputs, path traversal or symlink escapes, auth/permission bypasses, secret leaks, and unsafe dynamic execution (`eval`/`Function`).",
  contracts:
    "- **Contracts (`contracts`)**: Verify exported types, signatures, schemas, and protocol invariants match the frozen contract; block on breaking surface drift or caller/callee mismatches.",
  concurrency:
    "- **Concurrency (`concurrency`)**: Hunt for race conditions, lock/CAS/transaction hazards, stale-state assumptions, unhandled `AbortSignal` cancellation, and leaked workers or file handles.",
  test_gaps:
    "- **Test Gaps (`test_gaps`)**: Flag untested production paths, missing error/boundary/edge-case coverage, or unverified acceptance criteria that can silently regress.",
  correctness:
    "- **Correctness (`correctness`)**: Hunt for logic defects, boundary/off-by-one bugs, swallowed errors, invalid state transitions, and unfulfilled acceptance criteria.",
};

export function formatReviewLensesForPrompt(
  lenses: readonly ReviewLens[],
): string {
  const uniqueLenses = Array.from(new Set(lenses));
  if (uniqueLenses.length === 0) return "";

  const bullets = uniqueLenses.map((lens) => LENS_PROMPT_GUIDANCE[lens]);
  return [
    "## Adversarial Review Lenses",
    "Focus your audit on the lenses below. Report concrete, reproducible blockers only; put nits or non-blocking suggestions in `nonBlockingNotes`.",
    ...bullets,
  ].join("\n");
}

function hasContractSurfaceChange(
  details: ParsedDiffDetails,
  metrics: DiffReviewMetrics,
  contractsMarkdown: string | undefined,
  opts?: { deferLeafMentionedFiles?: boolean },
): boolean {
  if (!metrics.hasProdChanges) {
    return false;
  }
  const hasContracts = Boolean(contractsMarkdown?.trim());
  const deferLeafMentionedFiles = opts?.deferLeafMentionedFiles === true;
  for (const section of details.sections) {
    const prodPaths = getSectionPaths(section).filter(isProdFilePath);
    if (prodPaths.length === 0) continue;
    const isContractFile = prodPaths.some((p) => CONTRACTS_PATH_RE.test(p));
    const isRenamed = section.previousPaths.length > 0;
    const isReferencedInContracts =
      hasContracts &&
      prodPaths.some((p) => isFileReferencedInContracts(p, contractsMarkdown));

    // 1. Any prod file matching CONTRACTS_PATH_RE with export changes or contract reference.
    if (
      isContractFile &&
      (isReferencedInContracts ||
        section.changedContentLines.some((line) =>
          CONTRACT_SURFACE_EXPORT_RE.test(line),
        ))
    ) {
      return true;
    }

    // 2. Any renamed prod file referenced in contractsMarkdown.
    if (isRenamed && isReferencedInContracts) {
      return true;
    }

    // 3. Any prod file referenced in contractsMarkdown unless deferred to holistic final review.
    if (!deferLeafMentionedFiles && isReferencedInContracts) {
      return true;
    }
  }
  return false;
}

export function evaluatePerTaskReviewGate(
  input: PerTaskReviewGateInput,
): PerTaskReviewGateDecision {
  const parsedDetails = parseDiffDetails(input.diffText);
  const metrics = metricsFromParsedDiff(parsedDetails);

  if (input.policy === "off" || input.taskSkipVerifier === true) {
    return {
      shouldReview: false,
      reasons: [input.policy === "off" ? "policy_off" : "task_skip_verifier"],
      lenses: [],
      metrics,
    };
  }

  const lensInput: SelectReviewLensesInput = {
    changedFiles: metrics.changedFiles,
    diffText: input.diffText,
    ownedPaths: input.taskOwnedPaths,
    taskRisk: input.taskRisk,
    taskComplexity: input.taskComplexity,
    taskDifficulty: input.taskDifficulty,
    contractsMarkdown: input.contractsMarkdown,
    acceptanceCriteria: input.taskAcceptanceCriteria,
    hasProdChanges: metrics.hasProdChanges,
    hasTestChanges: metrics.hasTestChanges,
    isFinalReview: false,
  };

  if (input.policy === "always") {
    return {
      shouldReview: true,
      reasons: ["policy_always"],
      lenses: selectReviewLensesWithDetails(lensInput, parsedDetails),
      metrics,
    };
  }

  // policy === "adaptive"
  const prodLines = computeProdDiffLineCounts(parsedDetails);
  const reasons: string[] = [];

  if (input.taskRisk === "high") {
    reasons.push("high_risk_task");
  }

  if (input.taskComplexity === "high" || input.taskDifficulty === "hard") {
    reasons.push("high_complexity_task");
  }

  if (
    input.usedDowngradedTier === true &&
    metrics.hasProdChanges &&
    (input.perMergeVerifyCommandsRan === 0 ||
      prodLines.prodChangedLines > PROD_WITHOUT_TESTS_MIN_LINES)
  ) {
    reasons.push("downgraded_worker_tier");
  }

  const touchesSensitivePath =
    metrics.changedFiles.some(isSensitivePath) ||
    input.taskOwnedPaths.some(isSensitivePath);
  if (touchesSensitivePath) {
    reasons.push("sensitive_path");
  }

  if (input.taskSkipPerMergeVerify === true) {
    reasons.push("skip_per_merge_verify");
  }

  if (
    input.perMergeVerifyCommandsRan === 0 &&
    metrics.hasProdChanges &&
    metrics.totalChangedLines > NO_VERIFY_MIN_CHANGED_LINES
  ) {
    reasons.push("no_deterministic_verify");
  }

  if (
    prodLines.prodChangedLines > LARGE_DIFF_PROD_LINES ||
    metrics.changedFiles.length > LARGE_DIFF_FILE_COUNT ||
    prodLines.prodDeletedLines > LARGE_DIFF_DELETED_LINES
  ) {
    reasons.push("large_diff");
  }

  if (
    metrics.hasProdChanges &&
    !metrics.hasTestChanges &&
    prodLines.prodChangedLines > PROD_WITHOUT_TESTS_MIN_LINES
  ) {
    reasons.push("prod_without_tests");
  }

  if (input.priorFailedAttemptCount > 0) {
    reasons.push("prior_failure_history");
  }

  if (input.steeringNotesCount > 0) {
    reasons.push("steered_mid_flight");
  }

  if (input.contractVersion > 1) {
    reasons.push("amended_contract");
  }

  if (input.pendingProposalsCount > 0) {
    reasons.push("pending_proposals");
  }

  const deferLeafMentionedFiles =
    input.finalAdversarialReviewEnabled === true &&
    input.perMergeVerifyCommandsRan > 0 &&
    metrics.hasTestChanges;
  if (
    hasContractSurfaceChange(parsedDetails, metrics, input.contractsMarkdown, {
      deferLeafMentionedFiles,
    })
  ) {
    reasons.push("contract_surface_change");
  }

  const perMergeVerifyClean =
    input.taskSkipPerMergeVerify !== true &&
    input.perMergeVerifyCommandsRan > 0 &&
    input.perMergeVerifyPassed !== false;
  if (
    reasons.length > 0 &&
    input.finalAdversarialReviewEnabled === true &&
    perMergeVerifyClean &&
    metrics.hasProdChanges &&
    reasons.every((reason) => PURE_DECLARATION_DEFERRABLE_REASONS.has(reason)) &&
    isPureDeclarationDiffFromDetails(parsedDetails, metrics.changedFiles)
  ) {
    return {
      shouldReview: false,
      reasons: ["pure_type_declarations_deferred_to_final"],
      lenses: [],
      metrics,
    };
  }

  if (reasons.length > 0) {
    return {
      shouldReview: true,
      reasons,
      lenses: selectReviewLensesWithDetails(lensInput, parsedDetails),
      metrics,
    };
  }

  return {
    shouldReview: false,
    reasons: ["low_risk_clean_pass"],
    lenses: [],
    metrics,
  };
}

export interface FinalReviewSkipInput {
  tasks: readonly Pick<TaskNode, "id" | "status" | "attempts">[];
  contractVersion: number;
  diffText: string;
  changedFiles?: readonly string[];
  numstat?: readonly DiffFileNumstat[];
  diffTruncated?: boolean;
}

export interface FinalReviewSkipDecision {
  shouldSkip: boolean;
  reason?: "docs_or_tests_only" | "single_task_already_reviewed";
  metrics: DiffReviewMetrics;
}

/**
 * Determines whether holistic `finalAdversarialReview` is redundant for a run:
 * - Only docs or tests changed across the entire integrated diff (verified from
 *   full untruncated `numstat`/`changedFiles` when provided, and never skipping
 *   on a truncated patch without full file inventory), OR
 * - A single integrated task already passed fresh per-task adversarial review
 *   with no subsequent contract amendments (`contractVersion === 1`).
 */
export function evaluateFinalReviewSkip(
  input: FinalReviewSkipInput,
): FinalReviewSkipDecision {
  const parsedMetrics = parseDiffReviewMetrics(input.diffText);
  const metrics = mergeUntruncatedDiffMetrics(
    parsedMetrics,
    input.changedFiles,
    input.numstat,
  );
  const hasUntruncatedFileInventory =
    (input.numstat !== undefined && input.numstat.length > 0) ||
    (input.changedFiles !== undefined && input.changedFiles.length > 0);
  const canTrustDocsOrTestsOnly =
    input.diffTruncated !== true || hasUntruncatedFileInventory;

  if (!metrics.hasProdChanges && canTrustDocsOrTestsOnly) {
    return {
      shouldSkip: true,
      reason: "docs_or_tests_only",
      metrics,
    };
  }

  const integratedTasks = input.tasks.filter((t) => t.status === "integrated");
  if (integratedTasks.length === 1 && input.contractVersion === 1) {
    const solo = integratedTasks[0]!;
    const integratedAttempt = [...solo.attempts]
      .reverse()
      .find((a) => a.outcome === "integrated");
    if (integratedAttempt?.verdict?.pass === true) {
      return {
        shouldSkip: true,
        reason: "single_task_already_reviewed",
        metrics,
      };
    }
  }

  return { shouldSkip: false, metrics };
}
