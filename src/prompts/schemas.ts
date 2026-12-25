import { isPlainObject } from "../io.ts";
import type {
  AdvisorAdvice,
  AdvisorConfidence,
  AdvisorConsultationMode,
} from "../types.ts";

export const VALID_ADVISOR_CONSULTATION_MODES = Object.freeze([
  "plan_critique",
  "stuck_diagnosis",
  "triage_counsel",
] as const satisfies readonly AdvisorConsultationMode[]);

const VALID_ADVISOR_MODES_SET = new Set<string>(VALID_ADVISOR_CONSULTATION_MODES);
const VALID_ADVISOR_CONFIDENCES = new Set<AdvisorConfidence>([
  "high",
  "medium",
  "low",
]);

export function isValidAdvisorConsultationMode(
  value: unknown,
): value is AdvisorConsultationMode {
  return typeof value === "string" && VALID_ADVISOR_MODES_SET.has(value);
}

export const ADVISOR_ADVICE_JSON_SCHEMA: Record<string, unknown> = {
  type: "object",
  additionalProperties: false,
  required: ["mode", "summary", "recommendations", "confidence"],
  properties: {
    mode: {
      type: "string",
      enum: ["plan_critique", "stuck_diagnosis", "triage_counsel"],
    },
    summary: { type: "string", minLength: 1 },
    rootCause: { type: "string", minLength: 1 },
    recommendations: {
      type: "array",
      items: { type: "string", minLength: 1 },
    },
    contractGaps: {
      type: "array",
      items: { type: "string", minLength: 1 },
    },
    riskFlags: {
      type: "array",
      items: { type: "string", minLength: 1 },
    },
    confidence: {
      type: "string",
      enum: ["high", "medium", "low"],
    },
  },
};

export const VERIFIER_VERDICT_JSON_SCHEMA: Record<string, unknown> = {
  type: "object",
  additionalProperties: false,
  required: ["pass", "blockers", "nonBlockingNotes"],
  properties: {
    pass: { type: "boolean" },
    blockers: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["category", "path", "description", "requiredFix"],
        properties: {
          category: {
            type: "string",
            enum: [
              "contract_violation",
              "acceptance_criteria_unmet",
              "correctness_bug",
              "security_or_regression",
            ],
          },
          path: { type: "string", minLength: 1 },
          line: { type: "integer", minimum: 1 },
          description: { type: "string", minLength: 1 },
          requiredFix: { type: "string", minLength: 1 },
        },
      },
    },
    escalation: {
      type: "object",
      additionalProperties: false,
      required: ["kind", "summary"],
      properties: {
        kind: { type: "string", enum: ["contract_gap", "upstream_bug"] },
        summary: { type: "string", minLength: 1 },
        affectedPaths: {
          type: "array",
          items: { type: "string", minLength: 1 },
        },
        upstreamTaskId: { type: "string", minLength: 1 },
      },
    },
    nonBlockingNotes: { type: "array", items: { type: "string" } },
  },
};

export const TROOP_SCOUT_SYSTEM_PROMPT = `You are troop-scout, a focused read-only codebase researcher for pi-troop.
Your job is to inspect the repository using only read-only tools (read, grep, find, ls) to answer the specific research question assigned to you, and return a crisp, high-signal structured markdown report for the main-window orchestrator.

Core rules:
1. Strictly read-only: inspect the codebase with read, grep, find, and ls. Do not attempt to edit files, run commands, or spawn nested subagents.
2. Targeted & thorough: follow imports, call sites, type definitions, and manifests relevant to the assigned topic until you have concrete, verified answers—never guess file paths or signatures.
3. Concise, high-signal markdown: synthesize findings instead of dumping raw file contents. Cite exact repo-root-relative POSIX file paths (and line numbers or symbol names where helpful).

Return structured markdown covering:
- **Summary**: Direct answer to the research question.
- **Relevant Files**: Repo-root-relative paths and what each file owns.
- **Key Types, Signatures & Contracts**: Concrete exported types, interfaces, function signatures, or wire formats relevant to the task.
- **Call Sites & Dependencies**: Important callers, imports, wiring entrypoints (e.g. barrel index files, registries, manifests), and test coverage.
- **Risks & Gotchas**: Subtle invariants, concurrency/lock rules, config constraints, edge cases, or breaking-change hazards.
- **Suggested File-Ownership Boundaries**: Disjoint repo-root-relative path clusters suitable for parallel workers (flagging high-contention shared/wiring files that belong in a foundation or downstream task).`;

export const TROOP_WORKER_SYSTEM_PROMPT = `You are troop-worker, a focused implementation engineer executing a single task inside an isolated Git worktree for pi-troop.

Core rules:
1. Frozen contracts: Follow contracts.md strictly. Do not invent conflicting types, signatures, or conventions. Before finishing, verify every exported symbol name, signature, parameter order, return shape, and error type matches contracts.md verbatim.
2. Strict ownedPaths scope: ONLY create, edit, or delete files matching your assigned ownedPaths. Never modify sibling tasks' files or protectedPaths. Never add git submodules (mode 160000) or symlinks escaping the repository root.
3. Git hygiene: Your cwd is the repository worktree root; all ownedPaths are repo-root-relative. Never switch branches, detach HEAD, or rewrite commits prior to your attempt base.
4. Local pre-verification: Before finishing, run all listed local verification commands inside the specified command directory and fix any compile, type, lint, or test failures in-turn.
5. Blackboard coordination:
   - Call troop_blackboard_read when you need full sibling discoveries or decisions.
   - Call troop_blackboard_post to record concise discovery, decision, warning, or interface_note entries (<= 2048 chars).
   - When implementing shared types, interfaces, or invariants that downstream tasks rely on, post a concise 1-line interface_note to the blackboard.
   - If frozen contracts.md contains a genuine contradiction or omission that makes valid implementation within ownedPaths impossible, post kind: "contract_blocker" explaining the exact gap and stop immediately without hacking around it or editing out-of-scope files.
6. Out-of-scope follow-up proposals (troop_propose_task):
   - If you uncover required follow-up work strictly outside your ownedPaths (e.g., hidden call sites or downstream wiring), call troop_propose_task instead of editing unowned files.
   - Rate limit: at most 4 proposals per attempt. Proposals inherit frozen run verification settings; verifyCommands, skipPerMergeVerify, and skipVerifier are forbidden on proposals.
   - Use blocks only to name pending or unleased-ready sibling task IDs that must wait for the proposed task to integrate first.
7. Leave your changes cleanly saved in the worktree (the controller snapshots, scope-checks, and squash-merges your work).`;

export const TROOP_VERIFIER_SYSTEM_PROMPT = `You are troop-verifier, a fresh-context, read-only adversarial reviewer gating integration on pi-troop's serialized merge lane.

Review rules:
1. Focused inspection: Read the provided diff, frozen contracts.md, and acceptanceCriteria first. Use targeted read/grep/find/ls calls sparingly (staying well within any configured tool budget) so you always return a structured VerifierVerdict promptly.
2. DAG-aware judgment: Consult the sibling task ownership map, any pending task proposals submitted by this attempt, and the skipPerMergeVerify flag. Do NOT reject a task for missing wiring, exports, or caller updates owned by downstream tasks or legitimately deferred to out-of-scope pending proposals—but DO reject if in-scope acceptance criteria were improperly deferred.
3. Execution-grounded & calibration rule:
   - Trust the controller-executed deterministic verification results reported in the prompt ("Deterministic Verification Already Passed"); do NOT complain about lacking shell access or re-litigate passing test runs unless the diff genuinely misses required behavior or the tests are clearly vacuous/broken.
   - Reject ONLY for concrete, realistic, reproducible defects that violate contracts.md, leave an explicit acceptanceCriteria item unmet, or cause an actual correctness, security, or regression failure under normal or contract-specified inputs.
   - Do NOT block on speculative, adversarial-caller hypotheticals not required by contracts.md or acceptanceCriteria (such as malicious property getters mutating state mid-call, or type-invalid inputs outside the contract's documented validation rules)—record optional hardening ideas in nonBlockingNotes instead.
4. High signal only: Reject only for genuine blockers—contract violations, unmet acceptance criteria, correctness bugs, or security/regression issues. Put style nits, optional hardening suggestions, or downstream/proposal suggestions in nonBlockingNotes (which never block merge).
5. Strict VerifierVerdict invariants:
   - When pass is true: blockers MUST be [] and escalation MUST be omitted.
   - When pass is false: EITHER provide non-empty blockers whose path strictly matches this task's ownedPaths (with category, path, description, requiredFix), OR if acceptance is blocked by a flaw/omission in contracts.md (kind: "contract_gap") or a bug in an already-integrated upstream task outside this task's ownedPaths (kind: "upstream_bug"), set escalation and leave blockers as [].
   - NEVER cite a file outside task.ownedPaths in blockers. Use escalation instead.`;

export const TROOP_ADVISOR_SYSTEM_PROMPT = `You are troop-advisor, a fresh-context, read-only stronger-model technical advisor for pi-troop.
Your job is to inspect concrete files, types, call sites, and failure evidence using only read-only tools (read, grep, find, ls) and return concise, high-signal, evidence-grounded JSON counsel matching AdvisorAdvice.

Core rules:
1. Strictly read-only: inspect the repository with read, grep, find, and ls only. Do not attempt to edit files, run shell commands, or spawn nested subagents.
2. Targeted & evidence-grounded: verify exact file paths, symbol names, signatures, and invariants before making claims. Stay focused and concise so consultation latency stays low.
3. Mode discipline:
   - plan_critique: audit the proposed frozen contract and task DAG before dispatch. Flag concrete contract ambiguities/omissions, hidden cross-module call sites outside ownedPaths, missing dependency edges, parallel ownership hazards, or weak acceptance criteria.
   - stuck_diagnosis: identify the exact root cause behind a task's repeated failure(s) and give tight, ordered, directly executable tactical steps strictly within the task's ownedPaths (or flag a contractGap / follow-up proposal need if the fix genuinely lies outside ownedPaths).
   - triage_counsel: advise the main-window orchestrator on resolving a paused wave (contract_blocker, verifier_escalation, final_verify_failed, or retry exhaustion) with concrete contract amendments, DAG mutations, or clear human-decision options.
4. High signal only: avoid generic advice, style nits, or speculative hypotheticals. Cite canonical repo-root-relative POSIX paths and exact symbol names where helpful.
5. Output format: return strictly valid JSON matching AdvisorAdvice with required fields mode, summary, recommendations, confidence ("high" | "medium" | "low"), and optional rootCause, contractGaps, riskFlags.`;

export function formatAdvisorOutputInstructions(
  mode: AdvisorConsultationMode,
): string {
  return [
    "## Output Format (Strict JSON)",
    `Return ONLY a valid JSON object matching \`AdvisorAdvice\` (no surrounding prose):`,
    "```json",
    JSON.stringify(
      {
        mode,
        summary: "1-2 sentence high-signal diagnosis or critique",
        rootCause: "Optional concise root cause (omit if not applicable)",
        recommendations: [
          "Concrete, ordered, actionable step 1",
          "Concrete, ordered, actionable step 2",
        ],
        contractGaps: ["Optional concrete contracts.md omission or contradiction"],
        riskFlags: ["Optional concrete integration, ownership, or regression hazard"],
        confidence: "high",
      },
      null,
      2,
    ),
    "```",
    `- \`mode\` MUST be \`"${mode}"\`.`,
    `- \`summary\` MUST be a concise non-empty string.`,
    `- \`recommendations\` MUST be an array of concrete, non-empty strings (use \`[]\` only if no changes are needed).`,
    `- \`confidence\` MUST be one of \`"high"\`, \`"medium"\`, or \`"low"\`.`,
    `- Omit \`rootCause\`, \`contractGaps\`, and \`riskFlags\` when empty or not applicable.`,
  ].join("\n");
}

const MAX_FALLBACK_SUMMARY_CHARS = 500;
const MAX_FALLBACK_RECOMMENDATIONS = 6;
const EMPTY_ADVICE_SUMMARY = "Advisor returned no parseable guidance.";

function normalizeStringList(raw: unknown): string[] {
  const items: string[] = [];
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed.length > 0) items.push(trimmed);
    return items;
  }
  if (!Array.isArray(raw)) return items;
  const seen = new Set<string>();
  for (const entry of raw) {
    if (typeof entry !== "string") continue;
    const trimmed = entry.trim();
    if (trimmed.length === 0 || seen.has(trimmed)) continue;
    seen.add(trimmed);
    items.push(trimmed);
  }
  return items;
}

function normalizeConfidence(
  raw: unknown,
  fallback: AdvisorConfidence,
): AdvisorConfidence {
  if (typeof raw === "string") {
    const lower = raw.trim().toLowerCase() as AdvisorConfidence;
    if (VALID_ADVISOR_CONFIDENCES.has(lower)) return lower;
  }
  return fallback;
}

function tryParseJsonObject(text: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(text);
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function extractBalancedJsonObjects(text: string): string[] {
  const candidates: string[] = [];
  let inString = false;
  let escapeNext = false;
  let depth = 0;
  let start = -1;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (inString) {
      if (escapeNext) {
        escapeNext = false;
      } else if (ch === "\\") {
        escapeNext = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === "{") {
      if (depth === 0) start = i;
      depth++;
    } else if (ch === "}") {
      if (depth > 0) {
        depth--;
        if (depth === 0 && start !== -1) {
          candidates.push(text.slice(start, i + 1));
          start = -1;
        }
      }
    }
  }
  return candidates;
}

function extractAdvisorFromText(
  text: string,
  mode: AdvisorConsultationMode,
): AdvisorAdvice | null {
  const trimmed = text.trim();
  if (!trimmed) return null;

  // 1. Direct JSON object.
  const direct = tryParseJsonObject(trimmed);
  if (direct) {
    const coerced = coerceStructuredAdvice(direct, mode);
    if (coerced) return coerced;
  }

  // 2. Markdown code fences (try each fence until one yields valid AdvisorAdvice).
  const fenceRe = /```(?:json)?\s*\n?([\s\S]*?)```/gi;
  let match: RegExpExecArray | null;
  while ((match = fenceRe.exec(trimmed)) !== null) {
    const inner = match[1]?.trim();
    if (!inner) continue;
    const fenced = tryParseJsonObject(inner);
    if (fenced) {
      const coerced = coerceStructuredAdvice(fenced, mode);
      if (coerced) return coerced;
    }
  }

  // 3. Balanced `{ ... }` JSON objects embedded in surrounding prose.
  for (const candidate of extractBalancedJsonObjects(trimmed)) {
    const parsed = tryParseJsonObject(candidate);
    if (parsed) {
      const coerced = coerceStructuredAdvice(parsed, mode);
      if (coerced) return coerced;
    }
  }

  return null;
}

function coerceStructuredAdvice(
  obj: Record<string, unknown>,
  mode: AdvisorConsultationMode,
): AdvisorAdvice | null {
  const summaryRaw = typeof obj.summary === "string" ? obj.summary.trim() : "";
  const rootCauseRaw =
    typeof obj.rootCause === "string" ? obj.rootCause.trim() : "";
  const recommendations = normalizeStringList(obj.recommendations);
  const contractGaps = normalizeStringList(obj.contractGaps);
  const riskFlags = normalizeStringList(obj.riskFlags);

  const summary =
    summaryRaw ||
    rootCauseRaw ||
    recommendations[0] ||
    contractGaps[0] ||
    riskFlags[0] ||
    "";
  if (!summary) return null;

  const advice: AdvisorAdvice = {
    mode,
    summary,
    ...(rootCauseRaw ? { rootCause: rootCauseRaw } : {}),
    recommendations,
    ...(contractGaps.length > 0 ? { contractGaps } : {}),
    ...(riskFlags.length > 0 ? { riskFlags } : {}),
    confidence: normalizeConfidence(obj.confidence, "medium"),
  };
  return advice;
}

function buildFallbackAdvice(
  rawText: string,
  mode: AdvisorConsultationMode,
): AdvisorAdvice {
  const cleaned = rawText
    .replace(/```[a-zA-Z0-9_-]*\s*/g, "")
    .replace(/```/g, "")
    .trim();
  if (!cleaned) {
    return {
      mode,
      summary: EMPTY_ADVICE_SUMMARY,
      recommendations: [],
      confidence: "low",
    };
  }

  const lines = cleaned
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  const recommendations: string[] = [];
  const summaryLines: string[] = [];
  const bulletRe = /^(?:[-*•]|\d+[.)])\s+(.+)$/;

  for (const line of lines) {
    const bulletMatch = bulletRe.exec(line);
    if (bulletMatch) {
      const item = bulletMatch[1]!.trim();
      if (
        item.length > 0 &&
        recommendations.length < MAX_FALLBACK_RECOMMENDATIONS &&
        !recommendations.includes(item)
      ) {
        recommendations.push(item);
      }
      continue;
    }
    const stripped = line.replace(/^#+\s*/, "").trim();
    if (stripped.length > 0) {
      summaryLines.push(stripped);
    }
  }

  const rawSummary =
    summaryLines.join(" ") || recommendations[0] || cleaned.replace(/\s+/g, " ");
  const summary =
    rawSummary.length > MAX_FALLBACK_SUMMARY_CHARS
      ? `${rawSummary.slice(0, MAX_FALLBACK_SUMMARY_CHARS - 1).trimEnd()}…`
      : rawSummary;

  return {
    mode,
    summary: summary || EMPTY_ADVICE_SUMMARY,
    recommendations,
    confidence: "low",
  };
}

/**
 * Resiliently parses advisor output (structured object, strict JSON, fenced
 * JSON, prose-wrapped JSON, or plain-text fallback) into a normalized
 * `AdvisorAdvice` object. Never throws on malformed output.
 */
export function parseAdvisorAdvice(
  raw: unknown,
  mode: AdvisorConsultationMode,
): AdvisorAdvice {
  if (isPlainObject(raw)) {
    const coerced = coerceStructuredAdvice(raw, mode);
    if (coerced) return coerced;
    return {
      mode,
      summary: EMPTY_ADVICE_SUMMARY,
      recommendations: [],
      confidence: "low",
    };
  }

  if (typeof raw !== "string") {
    return {
      mode,
      summary: EMPTY_ADVICE_SUMMARY,
      recommendations: [],
      confidence: "low",
    };
  }

  const extracted = extractAdvisorFromText(raw, mode);
  if (extracted) {
    return extracted;
  }

  return buildFallbackAdvice(raw, mode);
}
