import { isPlainObject } from "../io.ts";
import { isPathOwned, type PathMatchOptions } from "../paths.ts";
import type {
  VerifierBlocker,
  VerifierBlockerCategory,
  VerifierEscalation,
  VerifierVerdict,
} from "../types.ts";

export type ValidationResult<T> =
  | { ok: true; value: T }
  | { ok: false; errors: string[] };

const VALID_VERIFIER_CATEGORIES = new Set<VerifierBlockerCategory>([
  "contract_violation",
  "acceptance_criteria_unmet",
  "correctness_bug",
  "security_or_regression",
]);

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function requireNonEmptyString(
  value: unknown,
  fieldName: string,
  errors: string[],
): string {
  if (isNonEmptyString(value)) return value;
  errors.push(`${fieldName} must be a non-empty string`);
  return "";
}

function validateStringArray(
  value: unknown,
  fieldName: string,
  errors: string[],
  opts?: { allowEmptyStrings?: boolean; minItems?: number },
): string[] {
  if (!Array.isArray(value)) {
    errors.push(`${fieldName} must be an array of strings`);
    return [];
  }
  if (opts?.minItems !== undefined && value.length < opts.minItems) {
    errors.push(`${fieldName} must contain at least ${opts.minItems} item(s)`);
  }
  const out: string[] = [];
  for (let i = 0; i < value.length; i++) {
    const item = value[i];
    if (typeof item !== "string") {
      errors.push(`${fieldName}[${i}] must be a string`);
      continue;
    }
    if (!opts?.allowEmptyStrings && item.trim().length === 0) {
      errors.push(`${fieldName}[${i}] must be a non-empty string`);
      continue;
    }
    out.push(item);
  }
  return out;
}

const WINDOWS_DRIVE_PREFIX_RE = /^[a-zA-Z]:/;
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

function isCanonicalRepoRelativePosixPath(filePath: string): boolean {
  if (typeof filePath !== "string" || filePath.length === 0) return false;
  if (filePath !== filePath.trim()) return false;
  if (CONTROL_CHAR_RE.test(filePath)) return false;
  if (filePath.includes("\\")) return false;
  if (filePath.startsWith("/") || filePath.endsWith("/")) return false;
  if (filePath.startsWith("~") || WINDOWS_DRIVE_PREFIX_RE.test(filePath)) {
    return false;
  }
  const segments = filePath.split("/");
  for (const seg of segments) {
    if (seg.length === 0 || seg === "." || seg === "..") {
      return false;
    }
  }
  return true;
}

function validateVerifierVerdictCore(
  value: unknown,
  validateBlockerPath: (pathValue: string, prefix: string, errors: string[]) => void,
): ValidationResult<VerifierVerdict> {
  const errors: string[] = [];
  if (!isPlainObject(value)) {
    return { ok: false, errors: ["VerifierVerdict must be a JSON object"] };
  }

  let pass = false;
  if (typeof value.pass !== "boolean") {
    errors.push("pass must be a boolean");
  } else {
    pass = value.pass;
  }

  const blockers: VerifierBlocker[] = [];
  if (!Array.isArray(value.blockers)) {
    errors.push("blockers must be an array");
  } else {
    for (let i = 0; i < value.blockers.length; i++) {
      const raw = value.blockers[i];
      const prefix = `blockers[${i}]`;
      if (!isPlainObject(raw)) {
        errors.push(`${prefix} must be an object`);
        continue;
      }

      const validCategory =
        typeof raw.category === "string" &&
        VALID_VERIFIER_CATEGORIES.has(raw.category as VerifierBlockerCategory);
      if (!validCategory) {
        errors.push(
          `${prefix}.category must be one of contract_violation, acceptance_criteria_unmet, correctness_bug, security_or_regression`,
        );
      }

      const pathValue = requireNonEmptyString(raw.path, `${prefix}.path`, errors);
      if (pathValue) {
        validateBlockerPath(pathValue, prefix, errors);
      }

      let line: number | undefined;
      if (raw.line !== undefined) {
        if (
          typeof raw.line !== "number" ||
          !Number.isInteger(raw.line) ||
          raw.line < 1
        ) {
          errors.push(`${prefix}.line must be a positive integer`);
        } else {
          line = raw.line;
        }
      }

      const description = requireNonEmptyString(
        raw.description,
        `${prefix}.description`,
        errors,
      );
      const requiredFix = requireNonEmptyString(
        raw.requiredFix,
        `${prefix}.requiredFix`,
        errors,
      );

      if (validCategory && pathValue && description && requiredFix) {
        const blocker: VerifierBlocker = {
          category: raw.category as VerifierBlockerCategory,
          path: pathValue,
          description,
          requiredFix,
        };
        if (line !== undefined) blocker.line = line;
        blockers.push(blocker);
      }
    }
  }

  let escalation: VerifierEscalation | undefined;
  if (value.escalation !== undefined) {
    if (!isPlainObject(value.escalation)) {
      errors.push("escalation must be an object when provided");
    } else {
      const kind = value.escalation.kind;
      const validKind = kind === "contract_gap" || kind === "upstream_bug";
      if (!validKind) {
        errors.push(
          'escalation.kind must be "contract_gap" or "upstream_bug"',
        );
      }
      const summary = requireNonEmptyString(
        value.escalation.summary,
        "escalation.summary",
        errors,
      );
      const affectedPaths =
        value.escalation.affectedPaths !== undefined
          ? validateStringArray(
              value.escalation.affectedPaths,
              "escalation.affectedPaths",
              errors,
            )
          : undefined;
      let upstreamTaskId: string | undefined;
      if (value.escalation.upstreamTaskId !== undefined) {
        upstreamTaskId = requireNonEmptyString(
          value.escalation.upstreamTaskId,
          "escalation.upstreamTaskId",
          errors,
        );
      }

      if (validKind && summary) {
        escalation = { kind, summary };
        if (affectedPaths !== undefined) {
          escalation.affectedPaths = affectedPaths;
        }
        if (upstreamTaskId !== undefined && upstreamTaskId.length > 0) {
          escalation.upstreamTaskId = upstreamTaskId;
        }
      }
    }
  }

  const nonBlockingNotes = validateStringArray(
    value.nonBlockingNotes,
    "nonBlockingNotes",
    errors,
    { allowEmptyStrings: true },
  );

  if (typeof value.pass === "boolean") {
    if (pass) {
      if (Array.isArray(value.blockers) && value.blockers.length > 0) {
        errors.push("blockers must be empty when pass is true");
      }
      if (value.escalation !== undefined) {
        errors.push("escalation must be absent when pass is true");
      }
    } else {
      const hasEscalation = value.escalation !== undefined;
      const hasBlockers =
        Array.isArray(value.blockers) && value.blockers.length > 0;
      if (!hasEscalation && !hasBlockers) {
        errors.push(
          "when pass is false, either escalation must be set or blockers must be non-empty",
        );
      }
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  const verdict: VerifierVerdict = { pass, blockers, nonBlockingNotes };
  if (escalation !== undefined) verdict.escalation = escalation;
  return { ok: true, value: verdict };
}

export function validateVerifierVerdict(
  value: unknown,
  taskOwnedPaths: readonly string[],
  opts?: PathMatchOptions,
): ValidationResult<VerifierVerdict> {
  return validateVerifierVerdictCore(value, (pathValue, prefix, errors) => {
    if (!isPathOwned(pathValue, taskOwnedPaths, opts)) {
      errors.push(
        `${prefix}.path "${pathValue}" is outside task.ownedPaths (${taskOwnedPaths.join(", ")}); use escalation for contract_gap or upstream_bug`,
      );
    }
  });
}

export function validateFinalVerifierVerdict(
  value: unknown,
): ValidationResult<VerifierVerdict> {
  return validateVerifierVerdictCore(value, (pathValue, prefix, errors) => {
    if (!isCanonicalRepoRelativePosixPath(pathValue)) {
      errors.push(
        `${prefix}.path "${pathValue}" must be a canonical repo-relative POSIX path`,
      );
    }
  });
}
