import type {
  ContractAmendmentDraft,
  ScoutDraft,
  ScoutTaskDraft,
} from "../types.ts";

interface MarkedSectionSpec<K extends string> {
  key: K;
  startMarker: string;
  endMarker: string;
  optional?: boolean;
}

function serializeMarkedSections(
  sections: ReadonlyArray<{
    startMarker: string;
    endMarker: string;
    body: string;
  }>,
): string {
  const lines: string[] = [];
  for (let i = 0; i < sections.length; i++) {
    if (i > 0) lines.push("");
    const sec = sections[i];
    lines.push(sec.startMarker, sec.body.trimEnd(), sec.endMarker);
  }
  lines.push("");
  return lines.join("\n");
}

function extractMarkedSections<K extends string>(
  text: string,
  specs: readonly MarkedSectionSpec<K>[],
):
  | { kind: "none" }
  | { kind: "ok"; sections: Partial<Record<K, string>> }
  | { kind: "error"; error: string } {
  const rawLines = text.split("\n");
  const normalizedLines = rawLines.map((line) =>
    line.endsWith("\r") ? line.slice(0, -1) : line,
  );

  const located = specs.map((spec) => {
    const starts: number[] = [];
    const ends: number[] = [];
    for (let i = 0; i < normalizedLines.length; i++) {
      const line = normalizedLines[i];
      if (line === spec.startMarker) starts.push(i);
      if (line === spec.endMarker) ends.push(i);
    }
    return { spec, starts, ends };
  });

  if (located.every((l) => l.starts.length === 0 && l.ends.length === 0)) {
    return { kind: "none" };
  }

  const spans: Array<{
    spec: MarkedSectionSpec<K>;
    startLine: number;
    endLine: number;
  }> = [];

  for (const { spec, starts, ends } of located) {
    if (spec.optional && starts.length === 0 && ends.length === 0) {
      continue;
    }
    if (starts.length > 1 || ends.length > 1) {
      return {
        kind: "error",
        error: `Duplicate ${spec.startMarker} / ${spec.endMarker} markers`,
      };
    }
    if (starts.length !== 1 || ends.length !== 1 || ends[0]! <= starts[0]!) {
      return {
        kind: "error",
        error: `Missing or malformed ${spec.startMarker} / ${spec.endMarker} markers`,
      };
    }
    spans.push({ spec, startLine: starts[0]!, endLine: ends[0]! });
  }

  const orderedSpans = [...spans].sort((a, b) => a.startLine - b.startLine);
  for (let i = 1; i < orderedSpans.length; i++) {
    const prev = orderedSpans[i - 1]!;
    const curr = orderedSpans[i]!;
    if (curr.startLine <= prev.endLine) {
      return {
        kind: "error",
        error: `Overlapping ${prev.spec.startMarker} and ${curr.spec.startMarker} sections`,
      };
    }
  }

  const sections: Partial<Record<K, string>> = {};
  for (const { spec, startLine, endLine } of spans) {
    sections[spec.key] = rawLines
      .slice(startLine + 1, endLine)
      .join("\n")
      .trim();
  }
  return { kind: "ok", sections };
}

function parseJsonSection(
  raw: string,
  label: string,
): { ok: true; value: unknown } | { ok: false; error: string } {
  try {
    return { ok: true, value: JSON.parse(raw) };
  } catch (err) {
    return {
      ok: false,
      error: `Invalid ${label} JSON: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

/**
 * Applies a raw `contracts.md` edit (pure markdown from `$EDITOR`) to a scout
 * draft. Task and verification changes go through conversational feedback
 * (`[Revise with feedback]`) instead of a fragile composite JSON codec.
 */
export function parseEditedContractsMarkdown(
  text: string,
  baseDraft: ScoutDraft,
): { ok: true; draft: ScoutDraft; changed: boolean } | { ok: false; error: string } {
  const normalized = text.replace(/\r\n/g, "\n").trim();
  if (!normalized) {
    return { ok: false, error: "Edited contracts.md cannot be empty" };
  }
  const changed = normalized !== baseDraft.contractsMarkdown.trim();
  return {
    ok: true,
    changed,
    draft: changed
      ? { ...baseDraft, contractsMarkdown: normalized }
      : baseDraft,
  };
}

const AMENDMENT_SECTIONS: readonly MarkedSectionSpec<
  "summary" | "contracts" | "tasks"
>[] = [
  {
    key: "summary",
    startMarker: "<!-- pi-troop:amendment:summary:start -->",
    endMarker: "<!-- pi-troop:amendment:summary:end -->",
  },
  {
    key: "contracts",
    startMarker: "<!-- pi-troop:amendment:contracts:start -->",
    endMarker: "<!-- pi-troop:amendment:contracts:end -->",
  },
  {
    key: "tasks",
    startMarker: "<!-- pi-troop:amendment:tasks:json:start -->",
    endMarker: "<!-- pi-troop:amendment:tasks:json:end -->",
  },
];

export function serializeAmendmentForEditor(
  draft: ContractAmendmentDraft,
): string {
  return serializeMarkedSections([
    {
      startMarker: AMENDMENT_SECTIONS[0].startMarker,
      endMarker: AMENDMENT_SECTIONS[0].endMarker,
      body: draft.summary,
    },
    {
      startMarker: AMENDMENT_SECTIONS[1].startMarker,
      endMarker: AMENDMENT_SECTIONS[1].endMarker,
      body: draft.amendedContractsMarkdown,
    },
    {
      startMarker: AMENDMENT_SECTIONS[2].startMarker,
      endMarker: AMENDMENT_SECTIONS[2].endMarker,
      body: JSON.stringify(draft.reconciliationTasks, null, 2),
    },
  ]);
}

export function parseAmendmentFromEditor(
  text: string,
  baseDraft: ContractAmendmentDraft,
): { ok: true; draft: ContractAmendmentDraft } | { ok: false; error: string } {
  const extracted = extractMarkedSections(text, AMENDMENT_SECTIONS);
  if (extracted.kind === "none") {
    // If all markers are absent (e.g. --manual raw contracts.md edit), update contracts markdown only
    const trimmed = text.trim();
    if (!trimmed) {
      return { ok: false, error: "Edited contracts.md cannot be empty" };
    }
    const nextDraft: ContractAmendmentDraft = {
      ...baseDraft,
      amendedContractsMarkdown: trimmed,
    };
    if (trimmed !== baseDraft.amendedContractsMarkdown.trim()) {
      delete nextDraft.contractsUnifiedDiff;
    }
    return { ok: true, draft: nextDraft };
  }
  if (extracted.kind === "error") {
    return { ok: false, error: extracted.error };
  }

  const summary = extracted.sections.summary || baseDraft.summary;
  const amendedContractsMarkdown = extracted.sections.contracts ?? "";
  if (!amendedContractsMarkdown) {
    return {
      ok: false,
      error: "amendedContractsMarkdown section cannot be empty",
    };
  }

  const tasksParsed = parseJsonSection(
    extracted.sections.tasks ?? "",
    "reconciliation tasks",
  );
  if (!tasksParsed.ok) return tasksParsed;
  if (!Array.isArray(tasksParsed.value)) {
    return {
      ok: false,
      error: "Reconciliation tasks section must be a JSON array",
    };
  }

  const nextDraft: ContractAmendmentDraft = {
    ...baseDraft,
    summary,
    amendedContractsMarkdown,
    reconciliationTasks: tasksParsed.value as ScoutTaskDraft[],
  };
  if (amendedContractsMarkdown !== baseDraft.amendedContractsMarkdown.trim()) {
    delete nextDraft.contractsUnifiedDiff;
  }

  return { ok: true, draft: nextDraft };
}
