import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  evaluateFinalReviewSkip,
  evaluatePerTaskReviewGate,
  formatReviewLensesForPrompt,
  isContractPath,
  isDocsOnlyPath,
  isFileReferencedInContracts,
  isProdFilePath,
  isSensitivePath,
  isTestFilePath,
  parseDiffReviewMetrics,
  selectReviewLenses,
  type PerTaskReviewGateInput,
} from "../src/review-policy.ts";

function makeFileDiff(
  filePath: string,
  added: readonly string[],
  deleted: readonly string[] = [],
): string {
  const lines = [
    `diff --git a/${filePath} b/${filePath}`,
    `index 1111111..2222222 100644`,
    `--- a/${filePath}`,
    `+++ b/${filePath}`,
    `@@ -1,${Math.max(1, deleted.length)} +1,${Math.max(1, added.length)} @@`,
    ...deleted.map((l) => `-${l}`),
    ...added.map((l) => `+${l}`),
  ];
  return `${lines.join("\n")}\n`;
}

function makeRepeatedLines(count: number, prefix = "const v"): string[] {
  return Array.from({ length: count }, (_, idx) => `${prefix}${idx} = ${idx};`);
}

function makeBaseAdaptiveInput(
  overrides: Partial<PerTaskReviewGateInput> = {},
): PerTaskReviewGateInput {
  const cleanDiff = [
    makeFileDiff("src/math.ts", ["const sum = a + b;", "return sum;"], ["return a + b;"]),
    makeFileDiff("test/math.test.ts", ["assert.equal(add(1, 2), 3);"]),
  ].join("");

  return {
    policy: "adaptive",
    taskSkipVerifier: false,
    taskSkipPerMergeVerify: false,
    taskRisk: "low",
    taskComplexity: "low",
    taskOwnedPaths: ["src/math.ts", "test/math.test.ts"],
    perMergeVerifyCommandsRan: 1,
    priorFailedAttemptCount: 0,
    steeringNotesCount: 0,
    contractVersion: 1,
    pendingProposalsCount: 0,
    diffText: cleanDiff,
    ...overrides,
  };
}

describe("path classification helpers", () => {
  it("classifies test, docs-only, and production file paths cleanly", () => {
    const testPaths = [
      "test/foo.ts",
      "tests/integration/bar.ts",
      "src/__tests__/baz.ts",
      "src/utils.test.ts",
      "src/utils.spec.tsx",
      "pkg/worker_test.go",
      "services/api_test.py",
    ];
    for (const p of testPaths) {
      assert.equal(isTestFilePath(p), true, `expected test: ${p}`);
      assert.equal(isProdFilePath(p), false, `expected non-prod: ${p}`);
      assert.equal(isDocsOnlyPath(p), false, `expected non-docs: ${p}`);
    }

    const docsPaths = [
      "README.md",
      "CHANGELOG.md",
      "notes.txt",
      "docs/architecture.md",
      "docs/guide.mdx",
      "docs/api.rst",
      "docs/spec.adoc",
      "docs/diagram.svg",
      "docs/img/flow.png",
      "docs/img/photo.jpeg",
      "docs/manual.pdf",
      "docs/README",
      "docs/LICENSE",
      "docs/CHANGELOG",
      "LICENSE",
      "LICENSE.txt",
      "LICENSE-APACHE",
      "test/README.md",
    ];
    for (const p of docsPaths) {
      assert.equal(isDocsOnlyPath(p), true, `expected docs: ${p}`);
      assert.equal(isProdFilePath(p), false, `expected non-prod: ${p}`);
      assert.equal(isTestFilePath(p), false, `expected non-test: ${p}`);
    }

    const prodPaths = [
      "src/app.ts",
      "src/format-utils.ts",
      "package.json",
      "extensions/index.ts",
      "src/testing-helpers/format.ts",
      "src/docs/auth.ts",
      "docs/scripts/deploy.sh",
      "docs/docusaurus.config.js",
      "docs/README.ts",
      "docs/LICENSE.sh",
    ];
    for (const p of prodPaths) {
      assert.equal(isProdFilePath(p), true, `expected prod: ${p}`);
      assert.equal(isTestFilePath(p), false, `expected non-test: ${p}`);
      assert.equal(isDocsOnlyPath(p), false, `expected non-docs: ${p}`);
    }
    assert.equal(isSensitivePath("src/docs/auth.ts"), true);
    assert.equal(isSensitivePath("docs/docusaurus.config.js"), true);
  });

  it("identifies sensitive and contract paths while ignoring docs-only and test paths", () => {
    const sensitive = [
      "src/auth/login.ts",
      "src/auth.ts",
      "src/auth/**",
      "src/security/policy.ts",
      "src/crypto/hash.ts",
      "db/migrations/001_init.sql",
      "src/store-sql.ts",
      "src/ipc-bridge.ts",
      "src/net/socket.ts",
      "src/runner/exec.ts",
      "src/shell-runner.ts",
      "src/lock.ts",
      "src/merge-queue.ts",
      "src/merge/pipeline.ts",
      "src/controller/merge-pipeline.ts",
      "src/controller/recovery.ts",
      "src/config.ts",
      "src/user-config.ts",
      "src/trust.ts",
    ];
    for (const p of sensitive) {
      assert.equal(isSensitivePath(p), true, `expected sensitive: ${p}`);
    }

    const nonSensitive = [
      "src/math.ts",
      "src/format-utils.ts",
      "src/review-policy.ts",
      "test/math.test.ts",
      "test/pipeline.test.ts",
      "test/auth.test.ts",
      "tests/security/lock.spec.ts",
      "src/auth/login.test.ts",
      "docs/security.md",
      "README.md",
    ];
    for (const p of nonSensitive) {
      assert.equal(isSensitivePath(p), false, `expected non-sensitive: ${p}`);
    }

    assert.equal(isContractPath("src/types.ts"), true);
    assert.equal(isContractPath("src/schemas.ts"), true);
    assert.equal(isContractPath("test/types.test.ts"), false);
    assert.equal(isContractPath("test/schema.test.ts"), false);
  });
});

describe("parseDiffReviewMetrics", () => {
  it("handles empty and whitespace-only diffs", () => {
    assert.deepEqual(parseDiffReviewMetrics(""), {
      changedFiles: [],
      addedLines: 0,
      deletedLines: 0,
      totalChangedLines: 0,
      hasProdChanges: false,
      hasTestChanges: false,
    });
    assert.deepEqual(parseDiffReviewMetrics("   \n\t\r\n "), {
      changedFiles: [],
      addedLines: 0,
      deletedLines: 0,
      totalChangedLines: 0,
      hasProdChanges: false,
      hasTestChanges: false,
    });
  });

  it("parses standard multi-file diffs with prod, test, and docs files", () => {
    const diff = [
      makeFileDiff("src/math.ts", ["const a = 1;", "const b = 2;"], ["const a = 0;"]),
      makeFileDiff("test/math.test.ts", ["assert.equal(1, 1);"]),
      makeFileDiff("README.md", ["# Updated docs"]),
    ].join("");

    const metrics = parseDiffReviewMetrics(diff);
    assert.deepEqual(metrics, {
      changedFiles: ["src/math.ts", "test/math.test.ts", "README.md"],
      addedLines: 4,
      deletedLines: 1,
      totalChangedLines: 5,
      hasProdChanges: true,
      hasTestChanges: true,
    });
  });

  it("handles file creations and deletions without reporting /dev/null", () => {
    const diff = [
      "diff --git a/src/new-feature.ts b/src/new-feature.ts",
      "new file mode 100644",
      "index 0000000..1234567",
      "--- /dev/null",
      "+++ b/src/new-feature.ts",
      "@@ -0,0 +1,2 @@",
      "+export const a = 1;",
      "+export const b = 2;",
      "diff --git a/src/legacy.ts b/src/legacy.ts",
      "deleted file mode 100644",
      "index 1234567..0000000",
      "--- a/src/legacy.ts",
      "+++ /dev/null",
      "@@ -1,3 +0,0 @@",
      "-const x = 1;",
      "-const y = 2;",
      "-const z = 3;",
    ].join("\n");

    const metrics = parseDiffReviewMetrics(diff);
    assert.deepEqual(metrics, {
      changedFiles: ["src/new-feature.ts", "src/legacy.ts"],
      addedLines: 2,
      deletedLines: 3,
      totalChangedLines: 5,
      hasProdChanges: true,
      hasTestChanges: false,
    });
  });

  it("handles pure renames and renames with edits", () => {
    const diff = [
      "diff --git a/src/old-pure.ts b/src/new-pure.ts",
      "similarity index 100%",
      "rename from src/old-pure.ts",
      "rename to src/new-pure.ts",
      "diff --git a/src/old-edited.ts b/src/new-edited.ts",
      "similarity index 80%",
      "rename from src/old-edited.ts",
      "rename to src/new-edited.ts",
      "index 1111111..2222222 100644",
      "--- a/src/old-edited.ts",
      "+++ b/src/new-edited.ts",
      "@@ -1,2 +1,2 @@",
      "-const oldVal = 1;",
      "+const newVal = 2;",
    ].join("\n");

    const metrics = parseDiffReviewMetrics(diff);
    assert.deepEqual(metrics, {
      changedFiles: [
        "src/old-pure.ts",
        "src/new-pure.ts",
        "src/old-edited.ts",
        "src/new-edited.ts",
      ],
      addedLines: 1,
      deletedLines: 1,
      totalChangedLines: 2,
      hasProdChanges: true,
      hasTestChanges: false,
    });
  });

  it("handles binary files and GIT binary patches without counting payload lines", () => {
    const diff = [
      "diff --git a/assets/logo.png b/assets/logo.png",
      "index 1111111..2222222 100644",
      "Binary files a/assets/logo.png and b/assets/logo.png differ",
      "diff --git a/assets/added.bin b/assets/added.bin",
      "new file mode 100644",
      "Binary files /dev/null and b/assets/added.bin differ",
      "diff --git a/assets/removed.bin b/assets/removed.bin",
      "deleted file mode 100644",
      "Binary files a/assets/removed.bin and /dev/null differ",
      "diff --git a/assets/patch.bin b/assets/patch.bin",
      "index 1111111..2222222 100644",
      "GIT binary patch",
      "literal 4",
      "+not-an-added-code-line",
      "-not-a-deleted-code-line",
      "",
      "diff --git a/docs/guide.md b/docs/guide.md",
      "--- a/docs/guide.md",
      "+++ b/docs/guide.md",
      "@@ -1 +1,2 @@",
      " # Guide",
      "+Added doc line",
    ].join("\n");

    const metrics = parseDiffReviewMetrics(diff);
    assert.deepEqual(metrics.changedFiles, [
      "assets/logo.png",
      "assets/added.bin",
      "assets/removed.bin",
      "assets/patch.bin",
      "docs/guide.md",
    ]);
    assert.equal(metrics.addedLines, 1);
    assert.equal(metrics.deletedLines, 0);
    assert.equal(metrics.totalChangedLines, 1);
    assert.equal(metrics.hasProdChanges, true);
    assert.equal(metrics.hasTestChanges, false);
  });

  it("handles quoted paths, spaces in filenames, CRLF endings, non-git unified diffs, and resists hunk-header spoofing", () => {
    const gitDiffWithSpoofedHunk = [
      'diff --git "a/src/dir name/my file.ts" "b/src/dir name/my file.ts"',
      '--- "a/src/dir name/my file.ts"\t2026-01-01 00:00:00 +0000',
      '+++ "b/src/dir name/my file.ts"\t2026-01-01 00:00:01 +0000',
      "@@ -1,3 +1,3 @@",
      "--- old sql comment line",
      "+++counter;",
      "\\ No newline at end of file",
      "--- a/tests/spoofed.spec.ts",
      "+++ b/tests/spoofed.spec.ts",
    ].join("\r\n");

    const gitMetrics = parseDiffReviewMetrics(gitDiffWithSpoofedHunk);
    assert.deepEqual(gitMetrics, {
      changedFiles: ["src/dir name/my file.ts"],
      addedLines: 2,
      deletedLines: 2,
      totalChangedLines: 4,
      hasProdChanges: true,
      hasTestChanges: false,
    });

    // Non-git unified diffs without `diff --git` still split on `--- a/...` / `+++ b/...`
    const nonGitUnified = [
      "--- a/src/math.ts",
      "+++ b/src/math.ts",
      "@@ -1,1 +1,1 @@",
      "-const a = 1;",
      "+const a = 2;",
      "--- a/tests/plain.spec.ts",
      "+++ b/tests/plain.spec.ts",
      "@@ -0,0 +1,1 @@",
      "+expect(true).toBe(true);",
    ].join("\r\n");

    const nonGitMetrics = parseDiffReviewMetrics(nonGitUnified);
    assert.deepEqual(nonGitMetrics, {
      changedFiles: ["src/math.ts", "tests/plain.spec.ts"],
      addedLines: 2,
      deletedLines: 1,
      totalChangedLines: 3,
      hasProdChanges: true,
      hasTestChanges: true,
    });
  });

  it("reports hasProdChanges=false and hasTestChanges=false for docs-only diffs", () => {
    const diff = [
      makeFileDiff("README.md", ["Updated overview"]),
      makeFileDiff("docs/design.md", ["Added diagram note"]),
      makeFileDiff("LICENSE", ["Apache 2.0"]),
      makeFileDiff("notes.txt", ["Todo item"]),
    ].join("");

    const metrics = parseDiffReviewMetrics(diff);
    assert.equal(metrics.hasProdChanges, false);
    assert.equal(metrics.hasTestChanges, false);
    assert.equal(metrics.totalChangedLines, 4);
  });
});

describe("selectReviewLenses and formatReviewLensesForPrompt", () => {
  it("falls back to correctness when no specialized lens fires", () => {
    const diff = makeFileDiff("src/math.ts", ["const c = a + b;"]);
    const lenses = selectReviewLenses({
      changedFiles: ["src/math.ts", "test/math.test.ts"],
      diffText: diff,
      hasProdChanges: true,
      hasTestChanges: true,
      taskRisk: "low",
      taskComplexity: "low",
    });
    assert.deepEqual(lenses, ["correctness"]);
  });

  it("selects security lens on security paths and risky diff patterns without regex.exec false positives", () => {
    const authLenses = selectReviewLenses({
      changedFiles: ["src/auth/jwt.ts"],
      diffText: makeFileDiff("src/auth/jwt.ts", ["const ok = verify(sig);"]),
      hasProdChanges: true,
      hasTestChanges: true,
    });
    assert.deepEqual(authLenses, ["security"]);

    const shellLenses = selectReviewLenses({
      changedFiles: ["src/helper.ts"],
      diffText: makeFileDiff("src/helper.ts", [
        'import { spawn } from "node:child_process";',
        'spawn("sh", ["-c", cmd]);',
      ]),
      hasProdChanges: true,
      hasTestChanges: true,
    });
    assert.deepEqual(shellLenses, ["security"]);

    const dynamicCodeLenses = selectReviewLenses({
      changedFiles: ["src/expr.ts"],
      diffText: makeFileDiff("src/expr.ts", ['const fn = new Function("x", body);']),
      hasProdChanges: true,
      hasTestChanges: true,
    });
    assert.deepEqual(dynamicCodeLenses, ["security"]);

    const benignRegexLenses = selectReviewLenses({
      changedFiles: ["src/parser.ts"],
      diffText: makeFileDiff("src/parser.ts", [
        "const m = /^foo/.exec(line);",
        "function helper(x: number) { return x + 1; }",
      ]),
      hasProdChanges: true,
      hasTestChanges: true,
    });
    assert.deepEqual(benignRegexLenses, ["correctness"]);
  });

  it("selects contracts lens for public API/types files, exported symbols, contract references, and final review", () => {
    const typesFileLenses = selectReviewLenses({
      changedFiles: ["src/types.ts"],
      diffText: makeFileDiff("src/types.ts", ["// comment"]),
      hasProdChanges: true,
      hasTestChanges: true,
    });
    assert.deepEqual(typesFileLenses, ["contracts"]);

    const exportChangeLenses = selectReviewLenses({
      changedFiles: ["src/math.ts"],
      diffText: makeFileDiff("src/math.ts", ["export function add(a: number, b: number) { return a + b; }"]),
      hasProdChanges: true,
      hasTestChanges: true,
    });
    assert.deepEqual(exportChangeLenses, ["contracts"]);

    const contractRefLenses = selectReviewLenses({
      changedFiles: ["src/billing.ts"],
      diffText: makeFileDiff("src/billing.ts", ["const total = subtotal + tax;"]),
      contractsMarkdown: "## Frozen Contract\n- `src/billing.ts` computes invoice totals.",
      hasProdChanges: true,
      hasTestChanges: true,
    });
    assert.deepEqual(contractRefLenses, ["contracts"]);

    // Non-matching prefix path should not false-trigger contracts reference
    const nonMatchingContractRefLenses = selectReviewLenses({
      changedFiles: ["src/billing.ts"],
      diffText: makeFileDiff("src/billing.ts", ["const total = subtotal + tax;"]),
      contractsMarkdown: "## Frozen Contract\n- `legacy/src/billing.ts` is deprecated.",
      hasProdChanges: true,
      hasTestChanges: true,
    });
    assert.deepEqual(nonMatchingContractRefLenses, ["correctness"]);
  });

  it("selects concurrency lens for locks, queues, CAS, worktrees, abort signals, and WAL without word-substring false positives", () => {
    const concurrencyLenses = selectReviewLenses({
      changedFiles: ["src/runner.ts"],
      diffText: makeFileDiff("src/runner.ts", [
        "await withLock(async () => {",
        "  if (signal.aborted) return;",
        "  await Promise.all(jobs);",
        "});",
      ]),
      hasProdChanges: true,
      hasTestChanges: true,
    });
    assert.deepEqual(concurrencyLenses, ["concurrency"]);

    const benignWordsLenses = selectReviewLenses({
      changedFiles: ["src/formatter.ts"],
      diffText: makeFileDiff("src/formatter.ts", [
        'switch (kind) { case "walk": return "block"; }',
      ]),
      hasProdChanges: true,
      hasTestChanges: true,
    });
    assert.deepEqual(benignWordsLenses, ["correctness"]);
  });

  it("does not spuriously trigger concurrency or security lenses from test file paths or test diff content", () => {
    const testPipelineLenses = selectReviewLenses({
      changedFiles: ["src/math.ts", "test/pipeline.test.ts"],
      ownedPaths: ["src/math.ts", "test/pipeline.test.ts"],
      diffText: [
        makeFileDiff("src/math.ts", ["const total = a + b;", "return total;"]),
        makeFileDiff("test/pipeline.test.ts", [
          'it("runs synchronous pipeline worker queue check", () => {',
          "  assert.equal(add(1, 2), 3);",
          "});",
        ]),
      ].join(""),
      hasProdChanges: true,
      hasTestChanges: true,
    });
    assert.deepEqual(testPipelineLenses, ["correctness"]);

    const testAuthLenses = selectReviewLenses({
      changedFiles: ["src/math.ts", "test/auth.test.ts"],
      ownedPaths: ["src/math.ts", "test/auth.test.ts"],
      diffText: [
        makeFileDiff("src/math.ts", ["const total = a + b;"]),
        makeFileDiff("test/auth.test.ts", [
          'const fakeToken = "abc";',
          'const note = "execSync password check";',
          "assert.ok(fakeToken);",
        ]),
      ].join(""),
      hasProdChanges: true,
      hasTestChanges: true,
    });
    assert.deepEqual(testAuthLenses, ["correctness"]);

    // Raw snippet fallback without diff headers still detects concurrency/security content
    const rawSnippetLenses = selectReviewLenses({
      changedFiles: ["src/runner.ts"],
      diffText: "await withLock(() => runJob());",
      hasProdChanges: true,
      hasTestChanges: true,
    });
    assert.deepEqual(rawSnippetLenses, ["concurrency"]);
  });

  it("selects test_gaps lens for >= 25 prod lines without tests, medium/high-risk final review, or edge-case criteria without tests", () => {
    const belowThreshold = selectReviewLenses({
      changedFiles: ["src/math.ts"],
      diffText: makeFileDiff("src/math.ts", makeRepeatedLines(24)),
      hasProdChanges: true,
      hasTestChanges: false,
    });
    assert.deepEqual(belowThreshold, ["correctness"]);

    const atThreshold = selectReviewLenses({
      changedFiles: ["src/math.ts"],
      diffText: makeFileDiff("src/math.ts", makeRepeatedLines(25)),
      hasProdChanges: true,
      hasTestChanges: false,
    });
    assert.deepEqual(atThreshold, ["test_gaps"]);

    const finalMediumRisk = selectReviewLenses({
      changedFiles: ["src/math.ts", "test/math.test.ts"],
      diffText: makeFileDiff("src/math.ts", ["const a = 1;"]),
      taskRisk: "medium",
      isFinalReview: true,
    });
    assert.deepEqual(finalMediumRisk, ["contracts", "test_gaps", "correctness"]);

    const edgeCaseCriteriaNoTests = selectReviewLenses({
      changedFiles: ["src/math.ts"],
      diffText: makeFileDiff("src/math.ts", ["const a = 1;"]),
      hasProdChanges: true,
      hasTestChanges: false,
      acceptanceCriteria: ["Handles empty input and invalid timeout error handling"],
    });
    assert.deepEqual(edgeCaseCriteriaNoTests, ["test_gaps"]);

    const edgeCaseCriteriaWithTests = selectReviewLenses({
      changedFiles: ["src/math.ts", "test/math.test.ts"],
      diffText: makeFileDiff("src/math.ts", ["const a = 1;"]),
      hasProdChanges: true,
      hasTestChanges: true,
      acceptanceCriteria: ["Handles empty input and invalid timeout error handling"],
    });
    assert.deepEqual(edgeCaseCriteriaWithTests, ["correctness"]);
  });

  it("caps selected lenses deterministically to at most 3 by priority", () => {
    const diff = makeFileDiff("src/auth/types.ts", [
      "export interface AuthSession { token: string; }",
      "await withLock(() => execSync(cmd));",
      ...makeRepeatedLines(30),
    ]);

    const lenses = selectReviewLenses({
      changedFiles: ["src/auth/types.ts"],
      diffText: diff,
      taskRisk: "high",
      taskComplexity: "high",
      isFinalReview: true,
      hasProdChanges: true,
      hasTestChanges: false,
    });

    assert.equal(lenses.length, 3);
    assert.deepEqual(lenses, ["security", "concurrency", "contracts"]);
  });

  it("formats review lenses concisely for verifier prompts and deduplicates inputs", () => {
    assert.equal(formatReviewLensesForPrompt([]), "");

    const formatted = formatReviewLensesForPrompt([
      "security",
      "contracts",
      "security",
      "concurrency",
      "test_gaps",
      "correctness",
    ]);
    assert.match(formatted, /^## Adversarial Review Lenses/m);
    assert.match(formatted, /blockers only/i);
    assert.match(formatted, /nonBlockingNotes/);
    assert.match(formatted, /\*\*Security \(`security`\)\*\*/);
    assert.match(formatted, /\*\*Contracts \(`contracts`\)\*\*/);
    assert.match(formatted, /\*\*Concurrency \(`concurrency`\)\*\*/);
    assert.match(formatted, /\*\*Test Gaps \(`test_gaps`\)\*\*/);
    assert.match(formatted, /\*\*Correctness \(`correctness`\)\*\*/);

    const securityMatches = formatted.match(/\*\*Security \(`security`\)\*\*/g) ?? [];
    assert.equal(securityMatches.length, 1);
  });
});

describe("evaluatePerTaskReviewGate", () => {
  it("skips review when policy is off", () => {
    const decision = evaluatePerTaskReviewGate(
      makeBaseAdaptiveInput({
        policy: "off",
        taskRisk: "high",
        priorFailedAttemptCount: 3,
      }),
    );
    assert.equal(decision.shouldReview, false);
    assert.deepEqual(decision.reasons, ["policy_off"]);
    assert.deepEqual(decision.lenses, []);
    assert.equal(decision.metrics.changedFiles.length, 2);
  });

  it("skips review when taskSkipVerifier is true (and policy_off takes precedence over task_skip_verifier)", () => {
    const underAlways = evaluatePerTaskReviewGate(
      makeBaseAdaptiveInput({
        policy: "always",
        taskSkipVerifier: true,
      }),
    );
    assert.equal(underAlways.shouldReview, false);
    assert.deepEqual(underAlways.reasons, ["task_skip_verifier"]);
    assert.deepEqual(underAlways.lenses, []);

    const underAdaptive = evaluatePerTaskReviewGate(
      makeBaseAdaptiveInput({
        policy: "adaptive",
        taskSkipVerifier: true,
        taskRisk: "high",
      }),
    );
    assert.equal(underAdaptive.shouldReview, false);
    assert.deepEqual(underAdaptive.reasons, ["task_skip_verifier"]);
    assert.deepEqual(underAdaptive.lenses, []);

    const underOff = evaluatePerTaskReviewGate(
      makeBaseAdaptiveInput({
        policy: "off",
        taskSkipVerifier: true,
      }),
    );
    assert.equal(underOff.shouldReview, false);
    assert.deepEqual(underOff.reasons, ["policy_off"]);
  });

  it("always reviews when policy is always", () => {
    const decision = evaluatePerTaskReviewGate(
      makeBaseAdaptiveInput({
        policy: "always",
      }),
    );
    assert.equal(decision.shouldReview, true);
    assert.deepEqual(decision.reasons, ["policy_always"]);
    assert.deepEqual(decision.lenses, ["correctness"]);
  });

  it("skips low-risk clean tasks under adaptive policy (fast path)", () => {
    const decision = evaluatePerTaskReviewGate(makeBaseAdaptiveInput());
    assert.equal(decision.shouldReview, false);
    assert.deepEqual(decision.reasons, ["low_risk_clean_pass"]);
    assert.deepEqual(decision.lenses, []);
    assert.equal(decision.metrics.hasProdChanges, true);
    assert.equal(decision.metrics.hasTestChanges, true);
  });

  it("skips docs-only diffs under adaptive policy even with zero verify commands", () => {
    const decision = evaluatePerTaskReviewGate(
      makeBaseAdaptiveInput({
        taskOwnedPaths: ["README.md", "docs/guide.md"],
        perMergeVerifyCommandsRan: 0,
        diffText: makeFileDiff("docs/guide.md", makeRepeatedLines(40, "Doc line ")),
      }),
    );
    assert.equal(decision.shouldReview, false);
    assert.deepEqual(decision.reasons, ["low_risk_clean_pass"]);
    assert.deepEqual(decision.lenses, []);
  });

  it("trigger 1: high_risk_task", () => {
    const decision = evaluatePerTaskReviewGate(
      makeBaseAdaptiveInput({ taskRisk: "high" }),
    );
    assert.equal(decision.shouldReview, true);
    assert.deepEqual(decision.reasons, ["high_risk_task"]);
    assert.deepEqual(decision.lenses, ["correctness"]);
  });

  it("trigger 2: high_complexity_task", () => {
    const decision = evaluatePerTaskReviewGate(
      makeBaseAdaptiveInput({ taskComplexity: "high" }),
    );
    assert.equal(decision.shouldReview, true);
    assert.deepEqual(decision.reasons, ["high_complexity_task"]);
    assert.deepEqual(decision.lenses, ["correctness"]);
  });

  it("trigger 3: sensitive_path via changedFiles or taskOwnedPaths (excluding test paths)", () => {
    const viaChangedFile = evaluatePerTaskReviewGate(
      makeBaseAdaptiveInput({
        taskOwnedPaths: ["src/**"],
        diffText: [
          makeFileDiff("src/controller/merge-pipeline.ts", ["const x = 1;"]),
          makeFileDiff("test/math.test.ts", ["assert.ok(true);"]),
        ].join(""),
      }),
    );
    assert.equal(viaChangedFile.shouldReview, true);
    assert.deepEqual(viaChangedFile.reasons, ["sensitive_path"]);

    const viaOwnedPaths = evaluatePerTaskReviewGate(
      makeBaseAdaptiveInput({
        taskOwnedPaths: ["src/auth/**"],
      }),
    );
    assert.equal(viaOwnedPaths.shouldReview, true);
    assert.deepEqual(viaOwnedPaths.reasons, ["sensitive_path"]);
    assert.deepEqual(viaOwnedPaths.lenses, ["security"]);

    const testPathOnly = evaluatePerTaskReviewGate(
      makeBaseAdaptiveInput({
        taskOwnedPaths: ["src/math.ts", "test/pipeline.test.ts", "test/auth.test.ts"],
        diffText: [
          makeFileDiff("src/math.ts", ["const x = a + b;"]),
          makeFileDiff("test/pipeline.test.ts", ["assert.equal(add(1, 2), 3);"]),
        ].join(""),
      }),
    );
    assert.equal(testPathOnly.shouldReview, false);
    assert.deepEqual(testPathOnly.reasons, ["low_risk_clean_pass"]);
  });

  it("trigger 4: skip_per_merge_verify", () => {
    const decision = evaluatePerTaskReviewGate(
      makeBaseAdaptiveInput({ taskSkipPerMergeVerify: true }),
    );
    assert.equal(decision.shouldReview, true);
    assert.deepEqual(decision.reasons, ["skip_per_merge_verify"]);
  });

  it("trigger 5: no_deterministic_verify respects > 20 lines boundary", () => {
    const atBoundary = evaluatePerTaskReviewGate(
      makeBaseAdaptiveInput({
        perMergeVerifyCommandsRan: 0,
        diffText: [
          makeFileDiff("src/math.ts", makeRepeatedLines(19)),
          makeFileDiff("test/math.test.ts", ["assert.ok(true);"]),
        ].join(""),
      }),
    );
    assert.equal(atBoundary.metrics.totalChangedLines, 20);
    assert.equal(atBoundary.shouldReview, false);
    assert.deepEqual(atBoundary.reasons, ["low_risk_clean_pass"]);

    const aboveBoundary = evaluatePerTaskReviewGate(
      makeBaseAdaptiveInput({
        perMergeVerifyCommandsRan: 0,
        diffText: [
          makeFileDiff("src/math.ts", makeRepeatedLines(20)),
          makeFileDiff("test/math.test.ts", ["assert.ok(true);"]),
        ].join(""),
      }),
    );
    assert.equal(aboveBoundary.metrics.totalChangedLines, 21);
    assert.equal(aboveBoundary.shouldReview, true);
    assert.deepEqual(aboveBoundary.reasons, ["no_deterministic_verify"]);
  });

  it("trigger 6: large_diff respects > 120 prod lines (ignoring test lines), > 4 files, and > 60 prod deleted lines boundaries", () => {
    const atProdLineBoundaryWithLargeTests = evaluatePerTaskReviewGate(
      makeBaseAdaptiveInput({
        diffText: [
          makeFileDiff("src/math.ts", makeRepeatedLines(120)),
          makeFileDiff("test/math.test.ts", makeRepeatedLines(100, "assert.equal(1, 1); // t")),
        ].join(""),
      }),
    );
    assert.equal(atProdLineBoundaryWithLargeTests.metrics.totalChangedLines, 220);
    assert.equal(atProdLineBoundaryWithLargeTests.shouldReview, false);
    assert.deepEqual(atProdLineBoundaryWithLargeTests.reasons, ["low_risk_clean_pass"]);

    const overProdLineBoundary = evaluatePerTaskReviewGate(
      makeBaseAdaptiveInput({
        diffText: [
          makeFileDiff("src/math.ts", makeRepeatedLines(121)),
          makeFileDiff("test/math.test.ts", ["assert.ok(true);"]),
        ].join(""),
      }),
    );
    assert.equal(overProdLineBoundary.metrics.totalChangedLines, 122);
    assert.equal(overProdLineBoundary.shouldReview, true);
    assert.deepEqual(overProdLineBoundary.reasons, ["large_diff"]);

    const atFileBoundary = evaluatePerTaskReviewGate(
      makeBaseAdaptiveInput({
        diffText: [
          makeFileDiff("src/a.ts", ["const a = 1;"]),
          makeFileDiff("src/b.ts", ["const b = 1;"]),
          makeFileDiff("src/c.ts", ["const c = 1;"]),
          makeFileDiff("test/a.test.ts", ["assert.ok(true);"]),
        ].join(""),
      }),
    );
    assert.equal(atFileBoundary.metrics.changedFiles.length, 4);
    assert.equal(atFileBoundary.shouldReview, false);

    const overFileBoundary = evaluatePerTaskReviewGate(
      makeBaseAdaptiveInput({
        diffText: [
          makeFileDiff("src/a.ts", ["const a = 1;"]),
          makeFileDiff("src/b.ts", ["const b = 1;"]),
          makeFileDiff("src/c.ts", ["const c = 1;"]),
          makeFileDiff("src/d.ts", ["const d = 1;"]),
          makeFileDiff("test/a.test.ts", ["assert.ok(true);"]),
        ].join(""),
      }),
    );
    assert.equal(overFileBoundary.metrics.changedFiles.length, 5);
    assert.equal(overFileBoundary.shouldReview, true);
    assert.deepEqual(overFileBoundary.reasons, ["large_diff"]);

    const atDeleteBoundaryWithTestDeletes = evaluatePerTaskReviewGate(
      makeBaseAdaptiveInput({
        diffText: [
          makeFileDiff("src/math.ts", ["const keep = 1;"], makeRepeatedLines(60)),
          makeFileDiff("test/math.test.ts", ["assert.ok(true);"], makeRepeatedLines(80, "oldTest")),
        ].join(""),
      }),
    );
    assert.equal(atDeleteBoundaryWithTestDeletes.metrics.deletedLines, 140);
    assert.equal(atDeleteBoundaryWithTestDeletes.shouldReview, false);

    const overDeleteBoundary = evaluatePerTaskReviewGate(
      makeBaseAdaptiveInput({
        diffText: [
          makeFileDiff("src/math.ts", ["const keep = 1;"], makeRepeatedLines(61)),
          makeFileDiff("test/math.test.ts", ["assert.ok(true);"]),
        ].join(""),
      }),
    );
    assert.equal(overDeleteBoundary.metrics.deletedLines, 61);
    assert.equal(overDeleteBoundary.shouldReview, true);
    assert.deepEqual(overDeleteBoundary.reasons, ["large_diff"]);
  });

  it("trigger 7: prod_without_tests respects > 30 lines boundary", () => {
    const atBoundary = evaluatePerTaskReviewGate(
      makeBaseAdaptiveInput({
        diffText: makeFileDiff("src/math.ts", makeRepeatedLines(30)),
      }),
    );
    assert.equal(atBoundary.metrics.totalChangedLines, 30);
    assert.equal(atBoundary.shouldReview, false);

    const aboveBoundary = evaluatePerTaskReviewGate(
      makeBaseAdaptiveInput({
        diffText: makeFileDiff("src/math.ts", makeRepeatedLines(31)),
      }),
    );
    assert.equal(aboveBoundary.metrics.totalChangedLines, 31);
    assert.equal(aboveBoundary.shouldReview, true);
    assert.deepEqual(aboveBoundary.reasons, ["prod_without_tests"]);
    assert.deepEqual(aboveBoundary.lenses, ["test_gaps"]);
  });

  it("trigger 8: prior_failure_history", () => {
    const decision = evaluatePerTaskReviewGate(
      makeBaseAdaptiveInput({ priorFailedAttemptCount: 1 }),
    );
    assert.equal(decision.shouldReview, true);
    assert.deepEqual(decision.reasons, ["prior_failure_history"]);
  });

  it("trigger 9: steered_mid_flight", () => {
    const decision = evaluatePerTaskReviewGate(
      makeBaseAdaptiveInput({ steeringNotesCount: 2 }),
    );
    assert.equal(decision.shouldReview, true);
    assert.deepEqual(decision.reasons, ["steered_mid_flight"]);
  });

  it("trigger 10: amended_contract", () => {
    const decision = evaluatePerTaskReviewGate(
      makeBaseAdaptiveInput({ contractVersion: 2 }),
    );
    assert.equal(decision.shouldReview, true);
    assert.deepEqual(decision.reasons, ["amended_contract"]);
  });

  it("trigger 11: pending_proposals", () => {
    const decision = evaluatePerTaskReviewGate(
      makeBaseAdaptiveInput({ pendingProposalsCount: 1 }),
    );
    assert.equal(decision.shouldReview, true);
    assert.deepEqual(decision.reasons, ["pending_proposals"]);
  });

  it("trigger 12: contract_surface_change triggers on any prod edit to contract-referenced files, expanded exports on contract paths, and renames", () => {
    const contractsMarkdown = "## Shared Interfaces\n- `src/math.ts` exports `add` and `MathResult`.";

    // Multiline/body edit in contract-mentioned prod file -> MUST trigger (no export keyword on changed line)
    const multilineContractEdit = evaluatePerTaskReviewGate(
      makeBaseAdaptiveInput({ contractsMarkdown }),
    );
    assert.equal(multilineContractEdit.shouldReview, true);
    assert.deepEqual(multilineContractEdit.reasons, ["contract_surface_change"]);
    assert.deepEqual(multilineContractEdit.lenses, ["contracts"]);

    // Exported symbol edit in a non-contract file NOT mentioned in contractsMarkdown -> does NOT trigger
    const unmentionedExportEdit = evaluatePerTaskReviewGate(
      makeBaseAdaptiveInput({
        contractsMarkdown,
        diffText: [
          makeFileDiff("src/other.ts", ["export const FACTOR = 2;"]),
          makeFileDiff("test/other.test.ts", ["assert.equal(FACTOR, 2);"]),
        ].join(""),
      }),
    );
    assert.equal(unmentionedExportEdit.shouldReview, false);
    assert.deepEqual(unmentionedExportEdit.reasons, ["low_risk_clean_pass"]);

    // Expanded export syntax (enum/let/var/export {/export *) on a contract-path file -> triggers even without contractsMarkdown
    for (const exportLine of [
      "export interface MathResult { value: number; }",
      "export type MathOp = 'add' | 'sub';",
      "export class Calculator {}",
      "export async function compute(): Promise<number> { return 1; }",
      "export enum Mode { Fast, Safe }",
      "export const DEFAULT_PRECISION = 2;",
      "export let precision = 2;",
      "export var legacyPrecision = 2;",
      "export { add, sub };",
      'export * from "./ops.ts";',
    ]) {
      const triggered = evaluatePerTaskReviewGate(
        makeBaseAdaptiveInput({
          contractsMarkdown: undefined,
          taskOwnedPaths: ["src/types.ts", "test/math.test.ts"],
          diffText: [
            makeFileDiff("src/types.ts", [exportLine]),
            makeFileDiff("test/math.test.ts", ["assert.ok(true);"]),
          ].join(""),
        }),
      );
      assert.equal(triggered.shouldReview, true, `expected trigger for: ${exportLine}`);
      assert.deepEqual(triggered.reasons, ["contract_surface_change"]);
      assert.deepEqual(triggered.lenses, ["contracts"]);
    }

    // Renaming a sensitive or contract-referenced file to a benign/docs path preserves aPath checks
    const renameSensitiveDiff = [
      "diff --git a/src/auth/token.ts b/src/misc/helper.ts",
      "similarity index 100%",
      "rename from src/auth/token.ts",
      "rename to src/misc/helper.ts",
    ].join("\n");
    const renamedSensitive = evaluatePerTaskReviewGate(
      makeBaseAdaptiveInput({
        taskOwnedPaths: ["src/**"],
        diffText: renameSensitiveDiff,
      }),
    );
    assert.equal(renamedSensitive.shouldReview, true);
    assert.ok(renamedSensitive.reasons.includes("sensitive_path"));
    assert.ok(renamedSensitive.lenses.includes("security"));

    const renameContractToDocsDiff = [
      "diff --git a/src/math.ts b/docs/old-math.md",
      "similarity index 100%",
      "rename from src/math.ts",
      "rename to docs/old-math.md",
    ].join("\n");
    const renamedContract = evaluatePerTaskReviewGate(
      makeBaseAdaptiveInput({
        taskOwnedPaths: ["src/**", "docs/**"],
        contractsMarkdown,
        diffText: renameContractToDocsDiff,
      }),
    );
    assert.equal(renamedContract.metrics.hasProdChanges, true);
    assert.equal(renamedContract.shouldReview, true);
    assert.ok(renamedContract.reasons.includes("contract_surface_change"));
    assert.ok(renamedContract.lenses.includes("contracts"));

    // Executable code under docs/ is NOT docs-only and triggers security/sensitive_path
    const codeUnderDocs = evaluatePerTaskReviewGate(
      makeBaseAdaptiveInput({
        taskOwnedPaths: ["src/docs/auth.ts"],
        diffText: makeFileDiff("src/docs/auth.ts", ["export const bypass = true;"]),
      }),
    );
    assert.equal(codeUnderDocs.metrics.hasProdChanges, true);
    assert.equal(codeUnderDocs.shouldReview, true);
    assert.ok(codeUnderDocs.reasons.includes("sensitive_path"));
    assert.ok(codeUnderDocs.lenses.includes("security"));
  });

  it("defers leaf contract-mentioned modules when finalAdversarialReviewEnabled is true and tests + verify ran, while keeping strict triggers", () => {
    const contractsMarkdown = [
      "## Frozen Contract",
      "- `src/collectors/counter.ts` exports `incrementCounter`.",
      "- `src/types.ts` defines shared `CounterState`.",
      "- `src/schemas.ts` validates payloads.",
    ].join("\n");

    const leafDiff = [
      makeFileDiff("src/collectors/counter.ts", [
        "export function incrementCounter(n: number) {",
        "  return n + 1;",
        "}",
      ]),
      makeFileDiff("test/collectors/counter.test.ts", [
        "assert.equal(incrementCounter(1), 2);",
      ]),
    ].join("");

    // Verified + tested leaf module with finalAdversarialReviewEnabled -> fast path!
    const deferredLeaf = evaluatePerTaskReviewGate(
      makeBaseAdaptiveInput({
        finalAdversarialReviewEnabled: true,
        contractsMarkdown,
        taskOwnedPaths: [
          "src/collectors/counter.ts",
          "test/collectors/counter.test.ts",
        ],
        perMergeVerifyCommandsRan: 1,
        diffText: leafDiff,
      }),
    );
    assert.equal(deferredLeaf.shouldReview, false);
    assert.deepEqual(deferredLeaf.reasons, ["low_risk_clean_pass"]);

    // Backwards compatibility: when finalAdversarialReviewEnabled is false/omitted, still triggers
    const nonDeferredLeaf = evaluatePerTaskReviewGate(
      makeBaseAdaptiveInput({
        finalAdversarialReviewEnabled: false,
        contractsMarkdown,
        taskOwnedPaths: [
          "src/collectors/counter.ts",
          "test/collectors/counter.test.ts",
        ],
        perMergeVerifyCommandsRan: 1,
        diffText: leafDiff,
      }),
    );
    assert.equal(nonDeferredLeaf.shouldReview, true);
    assert.deepEqual(nonDeferredLeaf.reasons, ["contract_surface_change"]);

    // Unverified leaf module (perMergeVerifyCommandsRan === 0) STILL triggers
    const unverifiedLeaf = evaluatePerTaskReviewGate(
      makeBaseAdaptiveInput({
        finalAdversarialReviewEnabled: true,
        contractsMarkdown,
        taskOwnedPaths: [
          "src/collectors/counter.ts",
          "test/collectors/counter.test.ts",
        ],
        perMergeVerifyCommandsRan: 0,
        diffText: leafDiff,
      }),
    );
    assert.equal(unverifiedLeaf.shouldReview, true);
    assert.ok(unverifiedLeaf.reasons.includes("contract_surface_change"));

    // Untested leaf module (!hasTestChanges) STILL triggers
    const untestedLeaf = evaluatePerTaskReviewGate(
      makeBaseAdaptiveInput({
        finalAdversarialReviewEnabled: true,
        contractsMarkdown,
        taskOwnedPaths: ["src/collectors/counter.ts"],
        perMergeVerifyCommandsRan: 1,
        diffText: makeFileDiff("src/collectors/counter.ts", [
          "export function incrementCounter(n: number) { return n + 1; }",
        ]),
      }),
    );
    assert.equal(untestedLeaf.shouldReview, true);
    assert.ok(untestedLeaf.reasons.includes("contract_surface_change"));

    // Contract path files (src/types.ts, src/schemas.ts) STILL trigger immediately even with tests + verify
    const typesEdit = evaluatePerTaskReviewGate(
      makeBaseAdaptiveInput({
        finalAdversarialReviewEnabled: true,
        contractsMarkdown,
        taskOwnedPaths: ["src/types.ts", "test/types.test.ts"],
        perMergeVerifyCommandsRan: 1,
        diffText: [
          makeFileDiff("src/types.ts", ["  count: number;"]),
          makeFileDiff("test/types.test.ts", ["assert.ok(true);"]),
        ].join(""),
      }),
    );
    assert.equal(typesEdit.shouldReview, true);
    assert.deepEqual(typesEdit.reasons, ["contract_surface_change"]);

    const schemasEdit = evaluatePerTaskReviewGate(
      makeBaseAdaptiveInput({
        finalAdversarialReviewEnabled: true,
        contractsMarkdown,
        taskOwnedPaths: ["src/schemas.ts", "test/schemas.test.ts"],
        perMergeVerifyCommandsRan: 1,
        diffText: [
          makeFileDiff("src/schemas.ts", ["  strict: true,"]),
          makeFileDiff("test/schemas.test.ts", ["assert.ok(true);"]),
        ].join(""),
      }),
    );
    assert.equal(schemasEdit.shouldReview, true);
    assert.deepEqual(schemasEdit.reasons, ["contract_surface_change"]);

    // Renamed prod file referenced in contractsMarkdown STILL triggers even with tests + verify
    const renamedLeaf = evaluatePerTaskReviewGate(
      makeBaseAdaptiveInput({
        finalAdversarialReviewEnabled: true,
        contractsMarkdown,
        taskOwnedPaths: [
          "src/collectors/**",
          "test/collectors/counter.test.ts",
        ],
        perMergeVerifyCommandsRan: 1,
        diffText: [
          "diff --git a/src/collectors/counter.ts b/src/collectors/v2-counter.ts",
          "similarity index 100%",
          "rename from src/collectors/counter.ts",
          "rename to src/collectors/v2-counter.ts",
          makeFileDiff("test/collectors/counter.test.ts", [
            "assert.equal(incrementCounter(1), 2);",
          ]),
        ].join("\n"),
      }),
    );
    assert.equal(renamedLeaf.shouldReview, true);
    assert.ok(renamedLeaf.reasons.includes("contract_surface_change"));
  });

  it("collects all matching adaptive triggers and selects up to 3 focused lenses", () => {
    const decision = evaluatePerTaskReviewGate(
      makeBaseAdaptiveInput({
        taskRisk: "high",
        taskComplexity: "high",
        taskSkipPerMergeVerify: true,
        taskOwnedPaths: ["src/auth/session.ts"],
        perMergeVerifyCommandsRan: 0,
        priorFailedAttemptCount: 2,
        steeringNotesCount: 1,
        contractVersion: 3,
        pendingProposalsCount: 1,
        contractsMarkdown: "## Contracts\n- `src/auth/session.ts` defines `Session`.",
        diffText: makeFileDiff("src/auth/session.ts", [
          "export interface Session { token: string; }",
          "await withLock(() => verifyJwt(token));",
          ...makeRepeatedLines(125),
        ]),
      }),
    );

    assert.equal(decision.shouldReview, true);
    assert.deepEqual(decision.reasons, [
      "high_risk_task",
      "high_complexity_task",
      "sensitive_path",
      "skip_per_merge_verify",
      "no_deterministic_verify",
      "large_diff",
      "prod_without_tests",
      "prior_failure_history",
      "steered_mid_flight",
      "amended_contract",
      "pending_proposals",
      "contract_surface_change",
    ]);
    assert.deepEqual(decision.lenses, ["security", "concurrency", "contracts"]);
  });

  it("triggers high_complexity_task + correctness lens for taskDifficulty === hard and downgraded_worker_tier for easy prod edits", () => {
    const hardDiff = evaluatePerTaskReviewGate(
      makeBaseAdaptiveInput({
        taskComplexity: undefined,
        taskDifficulty: "hard",
      }),
    );
    assert.equal(hardDiff.shouldReview, true);
    assert.ok(hardDiff.reasons.includes("high_complexity_task"));
    assert.ok(hardDiff.lenses.includes("correctness"));

    // Downgraded easy worker with 0 per-merge verify commands and small prod change triggers review
    const downgradedNoVerify = evaluatePerTaskReviewGate(
      makeBaseAdaptiveInput({
        taskDifficulty: "easy",
        usedDowngradedTier: true,
        perMergeVerifyCommandsRan: 0,
      }),
    );
    assert.equal(downgradedNoVerify.shouldReview, true);
    assert.ok(downgradedNoVerify.reasons.includes("downgraded_worker_tier"));

    // Downgraded easy worker with per-merge verify ran and > 30 lines prod diff triggers review
    const downgradedLargeProd = evaluatePerTaskReviewGate(
      makeBaseAdaptiveInput({
        taskDifficulty: "easy",
        usedDowngradedTier: true,
        perMergeVerifyCommandsRan: 1,
        diffText: [
          makeFileDiff("src/math.ts", makeRepeatedLines(35)),
          makeFileDiff("test/math.test.ts", ["assert.equal(1, 1);"]),
        ].join(""),
      }),
    );
    assert.equal(downgradedLargeProd.shouldReview, true);
    assert.ok(downgradedLargeProd.reasons.includes("downgraded_worker_tier"));

    // Downgraded easy worker with verified tiny prod change + tests stays on fast path
    const downgradedTinyVerified = evaluatePerTaskReviewGate(
      makeBaseAdaptiveInput({
        taskDifficulty: "easy",
        usedDowngradedTier: true,
        perMergeVerifyCommandsRan: 1,
      }),
    );
    assert.equal(downgradedTinyVerified.shouldReview, false);

    // Downgraded easy worker on docs-only change stays on fast path
    const downgradedDocsOnly = evaluatePerTaskReviewGate(
      makeBaseAdaptiveInput({
        taskDifficulty: "easy",
        usedDowngradedTier: true,
        perMergeVerifyCommandsRan: 0,
        taskOwnedPaths: ["docs/readme.md"],
        diffText: makeFileDiff("docs/readme.md", ["# Updated"]),
      }),
    );
    assert.equal(downgradedDocsOnly.shouldReview, false);
  });

  it("evaluateFinalReviewSkip skips docs/test-only diffs and single already-reviewed v1 tasks, but keeps multi-task or unreviewed runs", () => {
    const docsSkip = evaluateFinalReviewSkip({
      tasks: [{ id: "t1", status: "integrated", attempts: [] }],
      contractVersion: 1,
      diffText: makeFileDiff("docs/guide.md", ["# Hello"]),
    });
    assert.equal(docsSkip.shouldSkip, true);
    assert.equal(docsSkip.reason, "docs_or_tests_only");

    const testOnlySkip = evaluateFinalReviewSkip({
      tasks: [{ id: "t1", status: "integrated", attempts: [] }],
      contractVersion: 1,
      diffText: makeFileDiff("test/foo.test.ts", ["assert.ok(true);"]),
    });
    assert.equal(testOnlySkip.shouldSkip, true);
    assert.equal(testOnlySkip.reason, "docs_or_tests_only");

    const soloReviewedSkip = evaluateFinalReviewSkip({
      tasks: [
        {
          id: "t1",
          status: "integrated",
          attempts: [
            {
              attempt: 1,
              contractVersion: 1,
              baseIntegrationSha: "a",
              attemptBaseSha: "a",
              outcome: "integrated",
              summary: "ok",
              verdict: { pass: true, blockers: [], nonBlockingNotes: [] },
              startedAt: "2026-12-19T00:00:00Z",
              endedAt: "2026-12-19T00:01:00Z",
            },
          ],
        },
      ],
      contractVersion: 1,
      diffText: makeFileDiff("src/app.ts", ["export const ok = true;"]),
    });
    assert.equal(soloReviewedSkip.shouldSkip, true);
    assert.equal(soloReviewedSkip.reason, "single_task_already_reviewed");

    // Amended contract v2 -> do NOT skip
    const amendedKeep = evaluateFinalReviewSkip({
      tasks: [
        {
          id: "t1",
          status: "integrated",
          attempts: [
            {
              attempt: 1,
              contractVersion: 2,
              baseIntegrationSha: "a",
              attemptBaseSha: "a",
              outcome: "integrated",
              summary: "ok",
              verdict: { pass: true, blockers: [], nonBlockingNotes: [] },
              startedAt: "2026-12-19T00:00:00Z",
              endedAt: "2026-12-19T00:01:00Z",
            },
          ],
        },
      ],
      contractVersion: 2,
      diffText: makeFileDiff("src/app.ts", ["export const ok = true;"]),
    });
    assert.equal(amendedKeep.shouldSkip, false);

    // Unreviewed solo prod task -> do NOT skip
    const unreviewedKeep = evaluateFinalReviewSkip({
      tasks: [
        {
          id: "t1",
          status: "integrated",
          attempts: [
            {
              attempt: 1,
              contractVersion: 1,
              baseIntegrationSha: "a",
              attemptBaseSha: "a",
              outcome: "integrated",
              summary: "ok",
              startedAt: "2026-12-19T00:00:00Z",
              endedAt: "2026-12-19T00:01:00Z",
            },
          ],
        },
      ],
      contractVersion: 1,
      diffText: makeFileDiff("src/app.ts", ["export const ok = true;"]),
    });
    assert.equal(unreviewedKeep.shouldSkip, false);

    // Verify exported contract helpers
    assert.equal(isContractPath("src/protocol/wire.ts"), true);
    assert.equal(isFileReferencedInContracts("src/app.ts", "See `src/app.ts`."), true);
  });

  it("evaluateFinalReviewSkip and selectReviewLenses use untruncated changedFiles/numstat and fail closed when diffTruncated without file inventory", () => {
    const docsOnlyPatch = makeFileDiff("docs/aaa-large.md", [
      "# Massive docs section",
      "Details...",
    ]);

    // 1. Prod file omitted past 64 KiB inline patch -> MUST NOT skip as docs_or_tests_only
    const hiddenProdKeep = evaluateFinalReviewSkip({
      tasks: [
        { id: "t1", status: "integrated", attempts: [] },
        { id: "t2", status: "integrated", attempts: [] },
      ],
      contractVersion: 1,
      diffText: docsOnlyPatch,
      changedFiles: ["docs/aaa-large.md", "src/auth/session.ts"],
      numstat: [
        { path: "docs/aaa-large.md", addedLines: 2000, deletedLines: 0 },
        { path: "src/auth/session.ts", addedLines: 40, deletedLines: 5 },
      ],
      diffTruncated: true,
    });
    assert.equal(hiddenProdKeep.shouldSkip, false);
    assert.equal(hiddenProdKeep.metrics.hasProdChanges, true);
    assert.equal(hiddenProdKeep.metrics.addedLines, 2040);
    assert.equal(hiddenProdKeep.metrics.deletedLines, 5);
    assert.ok(hiddenProdKeep.metrics.changedFiles.includes("src/auth/session.ts"));

    // 2. Truncated patch WITHOUT untruncated changedFiles/numstat -> fail closed (never false-skip!)
    const truncatedNoInventory = evaluateFinalReviewSkip({
      tasks: [{ id: "t1", status: "integrated", attempts: [] }],
      contractVersion: 1,
      diffText: docsOnlyPatch,
      diffTruncated: true,
    });
    assert.equal(truncatedNoInventory.shouldSkip, false);

    // 3. Truncated patch with explicit empty changedFiles -> still fail closed!
    const truncatedEmptyInventory = evaluateFinalReviewSkip({
      tasks: [{ id: "t1", status: "integrated", attempts: [] }],
      contractVersion: 1,
      diffText: docsOnlyPatch,
      changedFiles: [],
      numstat: [],
      diffTruncated: true,
    });
    assert.equal(truncatedEmptyInventory.shouldSkip, false);

    // 4. Truncated patch where full untruncated numstat proves ONLY docs/tests changed -> legitimate skip
    const genuinelyDocsOnlyLarge = evaluateFinalReviewSkip({
      tasks: [{ id: "t1", status: "integrated", attempts: [] }],
      contractVersion: 1,
      diffText: docsOnlyPatch,
      changedFiles: ["docs/aaa-large.md", "docs/bbb-appendix.md"],
      numstat: [
        { path: "docs/aaa-large.md", addedLines: 2000, deletedLines: 0 },
        { path: "docs/bbb-appendix.md", addedLines: 500, deletedLines: 0 },
      ],
      diffTruncated: true,
    });
    assert.equal(genuinelyDocsOnlyLarge.shouldSkip, true);
    assert.equal(genuinelyDocsOnlyLarge.reason, "docs_or_tests_only");

    // 5. selectReviewLenses sees security path & prod line count from untruncated numstat past 64 KiB
    const lenses = selectReviewLenses({
      changedFiles: ["docs/aaa-large.md", "src/auth/session.ts"],
      numstat: [
        { path: "docs/aaa-large.md", addedLines: 2000, deletedLines: 0 },
        { path: "src/auth/session.ts", addedLines: 35, deletedLines: 0 },
      ],
      diffText: docsOnlyPatch,
      diffTruncated: true,
      isFinalReview: true,
    });
    assert.ok(lenses.includes("security"));
    assert.ok(lenses.includes("contracts"));
  });
});
