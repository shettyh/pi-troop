import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  DEFAULT_RUN_CONFIG,
  DEFAULT_SCOUT_TOOL_BUDGET,
  DEFAULT_VERIFIER_TOOL_BUDGET,
  resolveRunConfig,
} from "../src/config.ts";
import {
  TroopController,
  type CreateFromPlanInput,
} from "../src/controller.ts";
import {
  INTEGRATED_DIGEST_MAX_BYTES,
  INTEGRATED_DIGEST_MAX_SYMBOLS,
  extractIntegratedTaskDigest,
} from "../src/controller/merge-pipeline.ts";
import { executeTroopScout } from "../src/extension/scout-tool.ts";
import {
  buildUpstreamDependencyHandoffsSection,
  buildWorkerPrompt,
} from "../src/prompts/builders.ts";
import {
  evaluatePerTaskReviewGate,
  isPureDeclarationDiff,
  type PerTaskReviewGateInput,
} from "../src/review-policy.ts";
import { FakeRunnerAdapter } from "../src/runner/fake.ts";
import { TroopStore, getRunDir } from "../src/store.ts";
import type {
  BlackboardEntry,
  IntegratedTaskDigest,
  SpawnRequest,
  SwarmRun,
  TaskNode,
  TroopEvent,
  VerifierVerdict,
} from "../src/types.ts";
import { WorktreeManager } from "../src/worktree.ts";

const tempDirs: string[] = [];
const controllersToClose: TroopController[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
      GIT_TERMINAL_PROMPT: "0",
    },
  }).trim();
}

function initTempGitRepo(): { repoRoot: string; cacheRoot: string } {
  const repoRoot = makeTempDir("pi-troop-cp-repo-");
  const cacheRoot = makeTempDir("pi-troop-cp-cache-");
  git(repoRoot, ["init", "-b", "main"]);
  mkdirSync(path.join(repoRoot, "src"), { recursive: true });
  writeFileSync(path.join(repoRoot, "README.md"), "# Test Repo\n", "utf8");
  writeFileSync(
    path.join(repoRoot, "src", "existing.ts"),
    "export const existing = true;\n",
    "utf8",
  );
  git(repoRoot, ["add", "."]);
  git(repoRoot, ["commit", "-m", "initial"]);
  return { repoRoot, cacheRoot };
}

function writeRelFile(root: string, relPath: string, content: string): void {
  const full = path.join(root, relPath);
  mkdirSync(path.dirname(full), { recursive: true });
  writeFileSync(full, content, "utf8");
}

function makeFileDiff(
  filePath: string,
  added: readonly string[],
  deleted: readonly string[] = [],
  opts?: { isNewFile?: boolean },
): string {
  const oldHeader = opts?.isNewFile ? "/dev/null" : `a/${filePath}`;
  const lines = [
    `diff --git a/${filePath} b/${filePath}`,
    ...(opts?.isNewFile ? ["new file mode 100644"] : []),
    `index 1111111..2222222 100644`,
    `--- ${oldHeader}`,
    `+++ b/${filePath}`,
    `@@ -${opts?.isNewFile ? 0 : 1},${opts?.isNewFile ? 0 : Math.max(1, deleted.length)} +1,${Math.max(1, added.length)} @@`,
    ...deleted.map((l) => `-${l}`),
    ...added.map((l) => `+${l}`),
  ];
  return `${lines.join("\n")}\n`;
}

function makeSampleRun(overrides: Partial<SwarmRun> = {}): SwarmRun {
  return {
    schemaVersion: 1,
    id: "20261225-cp0001",
    goal: "Critical-path handoff test",
    baseCommit: "aaa111",
    integrationBranch: "troop/20261225-cp0001/integration",
    expectedIntegrationSha: "bbb222",
    contractVersion: 1,
    contractSha256: "deadbeef",
    status: "running",
    createdAt: "2026-12-25T10:00:00Z",
    updatedAt: "2026-12-25T10:00:00Z",
    config: resolveRunConfig(),
    budget: {
      spawnsUsed: 1,
      inputTokens: 0,
      outputTokens: 0,
      estimatedCostUsd: 0,
    },
    ...overrides,
  };
}

function makeSampleTask(overrides: Partial<TaskNode> = {}): TaskNode {
  return {
    id: "t1",
    title: "Task 1",
    description: "Implement module",
    dependsOn: [],
    ownedPaths: ["src/mod.ts"],
    acceptanceCriteria: ["Works cleanly"],
    leaseHeld: false,
    status: "ready",
    attempts: [],
    ...overrides,
  };
}

function makeBaseGateInput(
  overrides: Partial<PerTaskReviewGateInput> = {},
): PerTaskReviewGateInput {
  return {
    policy: "adaptive",
    taskSkipVerifier: false,
    taskSkipPerMergeVerify: false,
    finalAdversarialReviewEnabled: true,
    taskRisk: "low",
    taskComplexity: "low",
    taskOwnedPaths: ["src/types.ts"],
    perMergeVerifyCommandsRan: 1,
    perMergeVerifyPassed: true,
    priorFailedAttemptCount: 0,
    steeringNotesCount: 0,
    contractVersion: 1,
    pendingProposalsCount: 0,
    contractsMarkdown: "# Contracts\n- `src/types.ts` defines shared domain types.\n",
    diffText: makeFileDiff(
      "src/types.ts",
      [
        "export type UserId = string;",
        "export interface User {",
        "  id: UserId;",
        "  email: string;",
        "}",
      ],
      [],
      { isNewFile: true },
    ),
    ...overrides,
  };
}

function passVerdict(note = "Looks good"): VerifierVerdict {
  return { pass: true, blockers: [], nonBlockingNotes: [note] };
}

afterEach(async () => {
  while (controllersToClose.length > 0) {
    const ctrl = controllersToClose.pop()!;
    await ctrl.shutdown();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("extractIntegratedTaskDigest", () => {
  it("extracts numstat file counts and exported TS/JS, Python, Go, and Rust symbol signatures deterministically", () => {
    const diffPatch = [
      makeFileDiff(
        "src/types.ts",
        [
          "export type OrderId = string;",
          "export interface Order { // primary order entity",
          "  id: OrderId;",
          "}",
          "export enum Priority {",
          "  Low = 'low',",
          "  High = 'high',",
          "}",
          "export const enum Flags { None = 0, Urgent = 1 }",
          "export async function createOrder(opts: { id: OrderId; qty: number }): Promise<Order> {",
          "  return { id: opts.id };",
          "}",
          "export class OrderService {",
          "  run() {}",
          "}",
          "export const DEFAULT_LIMIT = 50;",
          "export const formatOrder = (o: Order): string => {",
          "  return o.id;",
          "};",
          'export * from "./shared.ts";',
          "const internalHelper = () => 1;",
        ],
        [],
        { isNewFile: true },
      ),
      makeFileDiff(
        "pkg/parser.py",
        [
          "def parse_token(raw: str) -> dict: # public parser",
          "    return {'raw': raw}",
          "async def fetch_profile(user_id: str) -> dict:",
          "    return {}",
          "class TokenValidator(BaseValidator):",
          "    def check(self, tok: str) -> bool:",
          "        return True",
          "def _private_helper():",
          "    pass",
        ],
        [],
        { isNewFile: true },
      ),
      makeFileDiff(
        "internal/store.go",
        [
          "package internal",
          "type StoreConfig struct {",
          "  Path string",
          "}",
          "func NewStore(cfg StoreConfig) (*Store, error) {",
          "  return nil, nil",
          "}",
          "func (s *Store) GetItem(id string) (*Item, error) {",
          "  return nil, nil",
          "}",
          "func MapSlice[T any, U any](in []T, fn func(T) U) []U {",
          "  return nil",
          "}",
          "func internalHelper() {}",
          "type hidden struct{}",
        ],
        [],
        { isNewFile: true },
      ),
      makeFileDiff(
        "crates/core/lib.rs",
        [
          "pub struct Session {",
          "  pub id: String,",
          "}",
          "pub enum SessionState {",
          "  Active,",
          "}",
          "pub trait Authenticator: Send + Sync {",
          "  fn verify(&self) -> bool;",
          "}",
          "pub type SessionId = String;",
          "pub async fn start_session(id: SessionId) -> Result<Session, Error> {",
          "  todo!()",
          "}",
          "pub(crate) fn crate_helper() -> bool {",
          "  true",
          "}",
          "fn private_fn() {}",
        ],
        [],
        { isNewFile: true },
      ),
      makeFileDiff(
        "test/types.test.ts",
        ["export function testOnlyHelper() { return true; }"],
        [],
        { isNewFile: true },
      ),
      makeFileDiff("docs/guide.md", ["# Guide"], [], { isNewFile: true }),
    ].join("");

    const digest = extractIntegratedTaskDigest({
      diffPatch,
      numstat: [
        { path: "src/types.ts", addedLines: 21, deletedLines: 0 },
        { path: "pkg/parser.py", addedLines: 9, deletedLines: 0 },
        { path: "internal/store.go", addedLines: 15, deletedLines: 0 },
        { path: "crates/core/lib.rs", addedLines: 17, deletedLines: 0 },
        { path: "test/types.test.ts", addedLines: 1, deletedLines: 0 },
        { path: "docs/guide.md", addedLines: 1, deletedLines: 0 },
        {
          path: "assets/icon.png",
          addedLines: 0,
          deletedLines: 0,
          isBinary: true,
        },
        {
          path: "src/renamed.ts",
          previousPath: "src/old.ts",
          addedLines: 3,
          deletedLines: 2,
        },
      ],
      maxBytes: 4096,
    });

    assert.equal(digest.changedFiles.length, 8);
    assert.deepEqual(digest.changedFiles[0], {
      path: "src/types.ts",
      addedLines: 21,
      deletedLines: 0,
    });
    assert.deepEqual(digest.changedFiles[6], {
      path: "assets/icon.png",
      addedLines: 0,
      deletedLines: 0,
      isBinary: true,
    });
    assert.deepEqual(digest.changedFiles[7], {
      path: "src/renamed.ts",
      previousPath: "src/old.ts",
      addedLines: 3,
      deletedLines: 2,
    });

    const sigsByFile = new Map<string, string[]>();
    for (const sym of digest.exportedSymbols) {
      const list = sigsByFile.get(sym.file) ?? [];
      list.push(sym.signature);
      sigsByFile.set(sym.file, list);
    }

    // TS/JS exports
    assert.deepEqual(sigsByFile.get("src/types.ts"), [
      "export type OrderId = string",
      "export interface Order",
      "export enum Priority",
      "export const enum Flags",
      "export async function createOrder(opts: { id: OrderId; qty: number }): Promise<Order>",
      "export class OrderService",
      "export const DEFAULT_LIMIT = 50",
      "export const formatOrder = (o: Order): string =>",
      'export * from "./shared.ts"',
    ]);

    // Python top-level public defs/classes only
    assert.deepEqual(sigsByFile.get("pkg/parser.py"), [
      "def parse_token(raw: str) -> dict",
      "async def fetch_profile(user_id: str) -> dict",
      "class TokenValidator(BaseValidator)",
    ]);

    // Go exported funcs/methods/generics/types only
    assert.deepEqual(sigsByFile.get("internal/store.go"), [
      "type StoreConfig struct",
      "func NewStore(cfg StoreConfig) (*Store, error)",
      "func (s *Store) GetItem(id string) (*Item, error)",
      "func MapSlice[T any, U any](in []T, fn func(T) U) []U",
    ]);

    // Rust pub items only
    assert.deepEqual(sigsByFile.get("crates/core/lib.rs"), [
      "pub struct Session",
      "pub enum SessionState",
      "pub trait Authenticator: Send + Sync",
      "pub type SessionId = String",
      "pub async fn start_session(id: SessionId) -> Result<Session, Error>",
      "pub(crate) fn crate_helper() -> bool",
    ]);

    // Test & docs files are excluded from exportedSymbols
    assert.equal(sigsByFile.has("test/types.test.ts"), false);
    assert.equal(sigsByFile.has("docs/guide.md"), false);
  });

  it("enforces strict default byte (<= 1.5 KiB) and symbol (<= 25) caps and records truncation counts", () => {
    const manyExports = Array.from(
      { length: 40 },
      (_, i) =>
        `export function computeVeryDescriptiveMetricValueNumber${i}(inputRecord: Record<string, unknown>): Promise<number> {`,
    );
    const diffPatch = makeFileDiff("src/metrics.ts", manyExports, [], {
      isNewFile: true,
    });

    const digest = extractIntegratedTaskDigest({ diffPatch });
    const serializedBytes = Buffer.byteLength(JSON.stringify(digest), "utf8");
    assert.ok(
      serializedBytes <= INTEGRATED_DIGEST_MAX_BYTES,
      `expected <= ${INTEGRATED_DIGEST_MAX_BYTES} bytes, got ${serializedBytes}`,
    );
    assert.ok(digest.exportedSymbols.length <= INTEGRATED_DIGEST_MAX_SYMBOLS);
    assert.ok(digest.exportedSymbols.length > 0);
    assert.equal(
      digest.exportedSymbols.length + (digest.truncatedSymbolsCount ?? 0),
      40,
    );

    // Custom tight symbol cap
    const tightCap = extractIntegratedTaskDigest({
      diffPatch,
      maxSymbols: 5,
      maxBytes: 4096,
    });
    assert.equal(tightCap.exportedSymbols.length, 5);
    assert.equal(tightCap.truncatedSymbolsCount, 35);
    assert.equal(tightCap.changedFiles.length, 1);
    assert.deepEqual(tightCap.changedFiles[0], {
      path: "src/metrics.ts",
      addedLines: 40,
      deletedLines: 0,
    });
  });
});

describe("SQLite integratedDigest migration and persistence", () => {
  it("persists integratedDigest across TroopStore reload and migrates legacy DBs without integrated_digest_json", () => {
    const repo = makeTempDir("pi-troop-digest-store-");
    const runId = "digest-migration";

    const digest: IntegratedTaskDigest = {
      changedFiles: [
        { path: "src/types.ts", addedLines: 24, deletedLines: 0 },
        { path: "test/types.test.ts", addedLines: 10, deletedLines: 0 },
      ],
      exportedSymbols: [
        { file: "src/types.ts", signature: "export interface User" },
        { file: "src/types.ts", signature: "export type UserId = string" },
      ],
      truncatedSymbolsCount: 2,
    };

    const store1 = new TroopStore(repo, runId);
    try {
      store1.createRun({ goal: "Persist digest", baseCommit: "abc123" });
      store1.insertTasks([
        {
          id: "t0",
          title: "Foundation types",
          description: "Define shared types",
          dependsOn: [],
          ownedPaths: ["src/types.ts"],
          acceptanceCriteria: ["Exports User"],
        },
      ]);
      store1.updateTask("t0", {
        status: "integrated",
        integratedDigest: digest,
      });
      assert.deepEqual(store1.getTask("t0")?.integratedDigest, digest);
    } finally {
      store1.close();
    }

    // Reopen store (simulates /reload)
    const store2 = new TroopStore(repo, runId);
    try {
      assert.deepEqual(store2.getTask("t0")?.integratedDigest, digest);
      // Clearing digest via null works cleanly
      store2.updateTask("t0", { integratedDigest: null });
      assert.equal(store2.getTask("t0")?.integratedDigest, undefined);
    } finally {
      store2.close();
    }

    // Simulate a legacy DB missing the `integrated_digest_json` column
    const legacyRunId = "legacy-no-digest-col";
    const legacyDir = getRunDir(repo, legacyRunId);
    mkdirSync(legacyDir, { recursive: true });
    const legacyDbPath = path.join(legacyDir, "state.sqlite");
    const rawDb = new DatabaseSync(legacyDbPath);
    try {
      rawDb.exec(`
        CREATE TABLE runs (
          id TEXT PRIMARY KEY,
          schema_version INTEGER NOT NULL,
          goal TEXT NOT NULL,
          base_commit TEXT NOT NULL,
          integration_branch TEXT NOT NULL,
          expected_integration_sha TEXT NOT NULL,
          contract_version INTEGER NOT NULL,
          contract_sha256 TEXT NOT NULL,
          status TEXT NOT NULL,
          pause_reason TEXT,
          config_json TEXT NOT NULL,
          budget_json TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE tasks (
          id TEXT PRIMARY KEY,
          ord INTEGER NOT NULL,
          title TEXT NOT NULL,
          description TEXT NOT NULL,
          depends_on_json TEXT NOT NULL,
          owned_paths_json TEXT NOT NULL,
          acceptance_criteria_json TEXT NOT NULL,
          verify_commands_json TEXT,
          skip_per_merge_verify INTEGER NOT NULL DEFAULT 0,
          skip_verifier INTEGER NOT NULL DEFAULT 0,
          proposal_depth INTEGER NOT NULL DEFAULT 0,
          lease_held INTEGER NOT NULL DEFAULT 0,
          unblock_dependents_on_skip INTEGER NOT NULL DEFAULT 0,
          status TEXT NOT NULL,
          active_contract_version INTEGER,
          integrated_contract_version INTEGER,
          retry_reset_attempt INTEGER,
          pending_spawn_request_id TEXT,
          active_run_id TEXT,
          attempt_base_sha TEXT,
          worktree_path TEXT,
          worktree_branch TEXT,
          candidate_commit_sha TEXT
        );
        CREATE TABLE attempts (
          task_id TEXT NOT NULL,
          attempt INTEGER NOT NULL,
          run_id TEXT,
          contract_version INTEGER NOT NULL,
          base_integration_sha TEXT NOT NULL,
          attempt_base_sha TEXT NOT NULL,
          verified_integration_sha TEXT,
          worker_head_sha TEXT,
          outcome TEXT NOT NULL,
          summary TEXT NOT NULL,
          verdict_json TEXT,
          started_at TEXT NOT NULL,
          ended_at TEXT NOT NULL,
          PRIMARY KEY (task_id, attempt)
        );
      `);
      rawDb
        .prepare(
          `INSERT INTO runs VALUES (?, 1, 'Legacy', 'abc', 'troop/legacy/integration', 'abc', 1, 'hash', 'paused', 'user', '{}', '{"spawnsUsed":0,"inputTokens":0,"outputTokens":0,"estimatedCostUsd":0}', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`,
        )
        .run(legacyRunId);
      rawDb
        .prepare(
          `INSERT INTO tasks (id, ord, title, description, depends_on_json, owned_paths_json, acceptance_criteria_json, status) VALUES ('t0', 0, 'Legacy task', 'Desc', '[]', '["src/a.ts"]', '["ok"]', 'integrated')`,
        )
        .run();
    } finally {
      rawDb.close();
    }

    const migrated = new TroopStore(repo, legacyRunId);
    try {
      const task = migrated.getTask("t0")!;
      assert.equal(task.id, "t0");
      assert.equal(task.integratedDigest, undefined);
      migrated.updateTask("t0", { integratedDigest: digest });
      assert.deepEqual(migrated.getTask("t0")?.integratedDigest, digest);
    } finally {
      migrated.close();
    }

    // Corrupted JSON in integrated_digest_json degrades gracefully to undefined
    const corruptDb = new DatabaseSync(legacyDbPath);
    try {
      corruptDb
        .prepare("UPDATE tasks SET integrated_digest_json = ? WHERE id = 't0'")
        .run("{not-valid-json");
    } finally {
      corruptDb.close();
    }
    const afterCorrupt = new TroopStore(repo, legacyRunId);
    try {
      assert.equal(afterCorrupt.getTask("t0")?.integratedDigest, undefined);
    } finally {
      afterCorrupt.close();
    }
  });
});

describe("buildUpstreamDependencyHandoffsSection & buildWorkerPrompt", () => {
  it("injects Verified integrated changes automatically with 0 manual blackboard notes and combines cleanly with blackboard notes", () => {
    const run = makeSampleRun();
    const digest: IntegratedTaskDigest = {
      changedFiles: [
        { path: "src/types.ts", addedLines: 32, deletedLines: 0 },
        { path: "src/schema.ts", addedLines: 14, deletedLines: 2 },
      ],
      exportedSymbols: [
        { file: "src/types.ts", signature: "export interface Order" },
        { file: "src/types.ts", signature: "export type OrderId = string" },
        {
          file: "src/schema.ts",
          signature: "export function validateOrder(v: unknown): Order",
        },
      ],
    };

    const parent = makeSampleTask({
      id: "t0",
      title: "Core order types",
      status: "integrated",
      ownedPaths: ["src/types.ts", "src/schema.ts"],
      integratedDigest: digest,
    });
    const downstream = makeSampleTask({
      id: "t1",
      title: "Order service",
      dependsOn: ["t0"],
      ownedPaths: ["src/service.ts"],
    });

    // Zero manual blackboard notes -> verified integrated changes STILL injected!
    const promptZeroNotes = buildWorkerPrompt({
      run,
      task: downstream,
      contractsMarkdown: "# Contract v1",
      allTasks: [parent, downstream],
      blackboardEntries: [],
    });

    const handoffIdx = promptZeroNotes.indexOf("## Upstream Dependency Handoffs");
    const siblingIdx = promptZeroNotes.indexOf("## Sibling Task Ownership Map");
    assert.ok(handoffIdx > 0 && siblingIdx > handoffIdx);
    const handoffSlice = promptZeroNotes.slice(handoffIdx, siblingIdx);
    assert.match(
      handoffSlice,
      /Verified integrated changes: `src\/types\.ts` \(\+32\/-0\), `src\/schema\.ts` \(\+14\/-2\)/,
    );
    assert.match(
      handoffSlice,
      /`src\/types\.ts`: `export interface Order`, `export type OrderId = string`/,
    );
    assert.match(
      handoffSlice,
      /`src\/schema\.ts`: `export function validateOrder\(v: unknown\): Order`/,
    );

    // Combined with committed blackboard notes
    const notes: BlackboardEntry[] = [
      {
        id: "bb-1",
        taskId: "t0",
        status: "committed",
        kind: "interface_note",
        summary: "OrderId is always prefixed with ord_",
        paths: ["src/types.ts"],
        createdAt: "2026-12-25T10:01:00Z",
      },
    ];
    const combinedSection = buildUpstreamDependencyHandoffsSection(
      downstream,
      [parent, downstream],
      notes,
    );
    assert.ok(combinedSection);
    assert.match(combinedSection, /Verified integrated changes:/);
    assert.match(combinedSection, /\(interface_note\) OrderId is always prefixed with ord_/);

    // KV-cache prefix stability: adding retryContext keeps everything through Task Proposals identical
    const retryPrompt = buildWorkerPrompt({
      run,
      task: downstream,
      contractsMarkdown: "# Contract v1",
      allTasks: [parent, downstream],
      blackboardEntries: [],
      retryContext: {
        lastFailedAttempt: {
          attempt: 1,
          contractVersion: 1,
          baseIntegrationSha: "aaa111",
          attemptBaseSha: "bbb222",
          outcome: "verify_cmd_failed",
          summary: "Type error in src/service.ts",
          startedAt: "2026-12-25T10:02:00Z",
          endedAt: "2026-12-25T10:03:00Z",
        },
      },
    });
    assert.equal(retryPrompt.startsWith(promptZeroNotes), true);
  });
});

describe("isPureDeclarationDiff & Wave-0 pure-declaration review deferral", () => {
  it("identifies pure TypeScript declaration diffs accurately and rejects runtime logic, functions, classes, and contract-breaking edits", () => {
    const pureWave0 = makeFileDiff(
      "src/types.ts",
      [
        "/** Domain models */",
        'import type { EventEmitter } from "node:events";',
        "",
        "export type MetricId = string",
        "export type MetricKind =",
        '  | "counter"',
        '  | "gauge"',
        "export interface MetricPoint<T = number> {",
        "  id: MetricId;",
        "  kind: MetricKind;",
        "  value: T;",
        "  onFlush?: (point: MetricPoint<T>) => Promise<void>;",
        "}",
        "export enum FlushMode {",
        '  Immediate = "immediate",',
        '  Batched = "batched",',
        "}",
        "export const enum BitMask {",
        "  None = 0,",
        "  Read = 1 << 0,",
        "  Write = 1 << 1,",
        "}",
        "export type { EventEmitter };",
        'export type * from "./shared-types.ts";',
        'export { type MetricId as PublicMetricId } from "./ids.ts";',
      ],
      [],
      { isNewFile: true },
    );
    assert.equal(isPureDeclarationDiff(pureWave0, ["src/types.ts"]), true);

    // Non-.d.ts type-only named imports are pure
    const typeOnlyImport = makeFileDiff(
      "src/types.ts",
      [
        'import { type Foo, type Bar as Baz } from "./foo.ts";',
        "export interface Composite { foo: Foo; baz: Baz; }",
      ],
      [],
      { isNewFile: true },
    );
    assert.equal(isPureDeclarationDiff(typeOnlyImport, ["src/types.ts"]), true);

    // Ambient .d.ts with declare namespace & bare re-exports is pure
    const ambientDts = makeFileDiff(
      "src/ambient.d.ts",
      [
        'import { ExistingType } from "./existing.js";',
        'export * from "./shared.js";',
        'export { ExistingType } from "./existing.js";',
        "declare namespace Metrics {",
        "  export interface Registry {",
        "    get(name: string): number | undefined;",
        "  }",
        "}",
      ],
      [],
      { isNewFile: true },
    );
    assert.equal(isPureDeclarationDiff(ambientDts, ["src/ambient.d.ts"]), true);

    // Pure types + paired test file -> still pure for all non-test prod files
    const pureWithTest = [
      pureWave0,
      makeFileDiff("test/types.test.ts", ["assert.equal(FlushMode.Immediate, 'immediate');"]),
    ].join("");
    assert.equal(
      isPureDeclarationDiff(pureWithTest, ["src/types.ts", "test/types.test.ts"]),
      true,
    );

    // Runtime functions, classes, const/let/var, control flow -> NEVER pure
    const runtimeCases: Array<[string, string]> = [
      [
        "exported function",
        makeFileDiff("src/types.ts", [
          "export interface User { id: string; }",
          "export function isUser(v: unknown): boolean { return Boolean(v); }",
        ]),
      ],
      [
        "exported class",
        makeFileDiff("src/types.ts", ["export class UserModel { id = ''; }"]),
      ],
      [
        "runtime const",
        makeFileDiff("src/types.ts", ["export const DEFAULT_ID = 'abc';"]),
      ],
      [
        "control flow",
        makeFileDiff("src/types.ts", [
          "export type Mode = 'a' | 'b';",
          "if (true) { console.log('side effect'); }",
        ]),
      ],
      [
        "enum with runtime call",
        makeFileDiff("src/types.ts", ["export enum Bad { Val = computeValue() }"]),
      ],
      [
        "bare side-effect import",
        makeFileDiff("src/types.ts", [
          'import "./polyfill.ts";',
          "export interface Foo { a: string; }",
        ]),
      ],
      [
        "bare local value export",
        makeFileDiff("src/types.ts", ["export { add, sub };"]),
      ],
      [
        "runtime barrel export * from in .ts",
        makeFileDiff("src/index.ts", ['export * from "./server.ts";'], [], {
          isNewFile: true,
        }),
      ],
      [
        "runtime value re-export export { val } from in .ts",
        makeFileDiff(
          "src/index.ts",
          ['export { createApp } from "./app.ts";'],
          [],
          { isNewFile: true },
        ),
      ],
      [
        "runtime value import import { val } from in .ts",
        makeFileDiff(
          "src/types.ts",
          [
            'import { createApp } from "./app.ts";',
            "export interface AppWrapper { id: string; }",
          ],
          [],
          { isNewFile: true },
        ),
      ],
      [
        "empty named side-effect import in .ts",
        makeFileDiff(
          "src/types.ts",
          ['import {} from "./polyfill.ts";', "export interface X { a: number; }"],
          [],
          { isNewFile: true },
        ),
      ],
      [
        "contract-breaking deletion/edit",
        makeFileDiff("src/types.ts", ["export interface User { id: number; }"], [
          "export interface User { id: string; }",
        ]),
      ],
      [
        "partial interface property edit",
        makeFileDiff("src/types.ts", ["  requiredField: string;"]),
      ],
      [
        "non-TypeScript JS file",
        makeFileDiff("src/types.js", ['export * from "./runtime.js";']),
      ],
      [
        "renamed declaration file",
        [
          "diff --git a/src/old-types.ts b/src/types.ts",
          "similarity index 100%",
          "rename from src/old-types.ts",
          "rename to src/types.ts",
        ].join("\n"),
      ],
      [
        "docs/tests only (no prod declaration files)",
        makeFileDiff("test/types.test.ts", ["export interface T { a: number; }"]),
      ],
    ];

    for (const [label, diff] of runtimeCases) {
      assert.equal(
        isPureDeclarationDiff(diff),
        false,
        `expected isPureDeclarationDiff=false for ${label}`,
      );
    }

    // Truncated diff missing a prod file listed in changedFiles fails closed
    assert.equal(
      isPureDeclarationDiff(pureWave0, ["src/types.ts", "src/runtime.ts"]),
      false,
    );
  });

  it("defers verified Wave-0 pure-declaration tasks to final review while strictly gating runtime, unverified, and risky diffs", () => {
    // 1. Clean Wave-0 pure declaration task (even >30 lines without tests, and even downgraded easy tier) -> deferred!
    const largePureTypes = makeFileDiff(
      "src/types.ts",
      [
        "export interface CoreConfig {",
        ...Array.from({ length: 40 }, (_, i) => `  field${i}: string;`),
        "}",
      ],
      [],
      { isNewFile: true },
    );
    const deferred = evaluatePerTaskReviewGate(
      makeBaseGateInput({
        diffText: largePureTypes,
        usedDowngradedTier: true,
        taskDifficulty: "easy",
      }),
    );
    assert.equal(deferred.shouldReview, false);
    assert.deepEqual(deferred.reasons, ["pure_type_declarations_deferred_to_final"]);
    assert.deepEqual(deferred.lenses, []);

    // 2. Unverified (perMergeVerifyCommandsRan === 0) -> MUST NOT defer
    const unverified = evaluatePerTaskReviewGate(
      makeBaseGateInput({ perMergeVerifyCommandsRan: 0 }),
    );
    assert.equal(unverified.shouldReview, true);
    assert.ok(unverified.reasons.includes("contract_surface_change"));

    // 3. Explicit perMergeVerifyPassed === false -> MUST NOT defer
    const failedVerify = evaluatePerTaskReviewGate(
      makeBaseGateInput({ perMergeVerifyPassed: false }),
    );
    assert.equal(failedVerify.shouldReview, true);
    assert.ok(failedVerify.reasons.includes("contract_surface_change"));

    // 4. taskSkipPerMergeVerify === true -> MUST NOT defer
    const skippedVerify = evaluatePerTaskReviewGate(
      makeBaseGateInput({ taskSkipPerMergeVerify: true }),
    );
    assert.equal(skippedVerify.shouldReview, true);
    assert.ok(skippedVerify.reasons.includes("skip_per_merge_verify"));

    // 5. finalAdversarialReviewEnabled === false -> MUST NOT defer
    const noFinalReview = evaluatePerTaskReviewGate(
      makeBaseGateInput({ finalAdversarialReviewEnabled: false }),
    );
    assert.equal(noFinalReview.shouldReview, true);
    assert.ok(noFinalReview.reasons.includes("contract_surface_change"));

    // 6. Exported runtime function in src/types.ts -> MUST NOT defer
    const withFunction = evaluatePerTaskReviewGate(
      makeBaseGateInput({
        diffText: makeFileDiff(
          "src/types.ts",
          [
            "export interface User { id: string; }",
            "export function makeUser(id: string): User { return { id }; }",
          ],
          [],
          { isNewFile: true },
        ),
      }),
    );
    assert.equal(withFunction.shouldReview, true);
    assert.ok(withFunction.reasons.includes("contract_surface_change"));

    // 7. Sensitive path (src/auth/types.ts) -> MUST NOT defer even when pure declarations
    const sensitiveTypes = evaluatePerTaskReviewGate(
      makeBaseGateInput({
        taskOwnedPaths: ["src/auth/types.ts"],
        diffText: makeFileDiff(
          "src/auth/types.ts",
          ["export interface AuthToken { sub: string; }"],
          [],
          { isNewFile: true },
        ),
      }),
    );
    assert.equal(sensitiveTypes.shouldReview, true);
    assert.ok(sensitiveTypes.reasons.includes("sensitive_path"));

    // 8. policy === "always" -> NEVER defers
    const policyAlways = evaluatePerTaskReviewGate(
      makeBaseGateInput({ policy: "always" }),
    );
    assert.equal(policyAlways.shouldReview, true);
    assert.deepEqual(policyAlways.reasons, ["policy_always"]);

    // 9. Already-clean task with 0 trigger reasons keeps "low_risk_clean_pass" (not relabeled deferred)
    const alreadyClean = evaluatePerTaskReviewGate(
      makeBaseGateInput({
        contractsMarkdown: "# Contracts\nNo file references here.\n",
        diffText: makeFileDiff(
          "src/internal-helper-types.ts",
          ["interface InternalOnly { count: number; }"],
          [],
          { isNewFile: true },
        ),
      }),
    );
    assert.equal(alreadyClean.shouldReview, false);
    assert.deepEqual(alreadyClean.reasons, ["low_risk_clean_pass"]);

    // 10. Runtime barrel export * / export { createApp } in src/index.ts -> MUST NOT defer
    const runtimeBarrel = evaluatePerTaskReviewGate(
      makeBaseGateInput({
        contractsMarkdown: "# Contracts\nPublic API barrel in `src/index.ts`.\n",
        taskOwnedPaths: ["src/index.ts"],
        diffText: makeFileDiff(
          "src/index.ts",
          [
            'export * from "./server.ts";',
            'export { createApp } from "./app.ts";',
          ],
          [],
          { isNewFile: true },
        ),
      }),
    );
    assert.equal(runtimeBarrel.shouldReview, true);
    assert.ok(runtimeBarrel.reasons.includes("contract_surface_change"));
  });
});

describe("Default scout/verifier tool budget caps & explicit unlimited opt-out", () => {
  it("applies sensible default tool budgets in DEFAULT_RUN_CONFIG / resolveRunConfig and honors explicit null opt-out", () => {
    assert.deepEqual(DEFAULT_SCOUT_TOOL_BUDGET, { soft: 20, hard: 25 });
    assert.deepEqual(DEFAULT_VERIFIER_TOOL_BUDGET, { soft: 20, hard: 25 });
    assert.deepEqual(DEFAULT_RUN_CONFIG.scoutToolBudget, { soft: 20, hard: 25 });
    assert.deepEqual(DEFAULT_RUN_CONFIG.verifierToolBudget, { soft: 20, hard: 25 });

    const resolvedDefault = resolveRunConfig();
    assert.deepEqual(resolvedDefault.scoutToolBudget, { soft: 20, hard: 25 });
    assert.deepEqual(resolvedDefault.verifierToolBudget, { soft: 20, hard: 25 });

    // Explicit null opts out to unlimited and remains idempotent across re-resolution
    const unlimited = resolveRunConfig({
      scoutToolBudget: null,
      verifierToolBudget: null,
    });
    assert.equal(unlimited.scoutToolBudget, undefined);
    assert.equal(unlimited.verifierToolBudget, undefined);
    assert.equal("scoutToolBudget" in unlimited, false);
    assert.equal("verifierToolBudget" in unlimited, false);
    const reResolvedUnlimited = resolveRunConfig(unlimited);
    assert.equal(reResolvedUnlimited.scoutToolBudget, undefined);
    assert.equal(reResolvedUnlimited.verifierToolBudget, undefined);
    assert.equal("scoutToolBudget" in reResolvedUnlimited, false);
    assert.equal("verifierToolBudget" in reResolvedUnlimited, false);

    // Explicit custom override still wins
    const custom = resolveRunConfig({
      scoutToolBudget: { hard: 40 },
      verifierToolBudget: { soft: 12, hard: 18 },
    });
    assert.deepEqual(custom.scoutToolBudget, { hard: 40 });
    assert.deepEqual(custom.verifierToolBudget, { soft: 12, hard: 18 });

    // Invalid budget still throws
    assert.throws(
      () => resolveRunConfig({ verifierToolBudget: { hard: 0 } }),
      /verifierToolBudget/,
    );
  });
});

describe("End-to-end Wave-0 fast-track + controller-extracted verified upstream handoffs", () => {
  it("defers Wave-0 pure types per-task LLM review, persists integratedDigest, and injects verified changes into Wave-1 with 0 blackboard notes", async () => {
    const { repoRoot, cacheRoot } = initTempGitRepo();
    const wm = await WorktreeManager.create(repoRoot, { cacheRoot });

    const plan: CreateFromPlanInput = {
      goal: "Build Wave-0 types and Wave-1 service",
      contractsMarkdown: [
        "# Contracts",
        "- `src/types.ts` defines `UserId`, `User`, and `UserRole`.",
        "- `src/service.ts` implements `createUser`.",
      ].join("\n"),
      tasks: [
        {
          id: "types",
          title: "Core user types",
          description: "Create pure type declarations in src/types.ts",
          dependsOn: [],
          ownedPaths: ["src/types.ts"],
          acceptanceCriteria: ["Exports UserId, User, UserRole"],
          complexity: "low",
          risk: "low",
        },
        {
          id: "service",
          title: "User service",
          description: "Implement user creation using src/types.ts",
          dependsOn: ["types"],
          ownedPaths: ["src/service.ts", "test/service.test.ts"],
          acceptanceCriteria: ["Implements createUser with tests"],
          complexity: "low",
          risk: "low",
        },
      ],
    };

    const recordedSpawns: SpawnRequest[] = [];
    const runner = new FakeRunnerAdapter({
      onSpawn: async (req, handle) => {
        recordedSpawns.push(req);
        if (req.agent === "troop-verifier") {
          handle.complete({ structuredOutput: passVerdict("Final review passed") });
          return;
        }
        const taskId = req.nodeId.split(":")[0];
        if (taskId === "types") {
          // Intentionally post ZERO manual blackboard notes!
          writeRelFile(
            req.cwd,
            "src/types.ts",
            [
              "export type UserId = string;",
              "export enum UserRole {",
              '  Admin = "admin",',
              '  Member = "member",',
              "}",
              "export interface User {",
              "  id: UserId;",
              "  role: UserRole;",
              "}",
              "",
            ].join("\n"),
          );
        } else if (taskId === "service") {
          writeRelFile(
            req.cwd,
            "src/service.ts",
            [
              'import type { User, UserId, UserRole } from "./types.ts";',
              "export function createUser(id: UserId, role: UserRole): User {",
              "  return { id, role };",
              "}",
              "",
            ].join("\n"),
          );
          writeRelFile(
            req.cwd,
            "test/service.test.ts",
            "export const ok = true;\n",
          );
        }
        handle.complete({ output: `Completed ${taskId}` });
      },
    });

    const controller = await TroopController.createFromPlan(plan, {
      repoRoot,
      worktreeManager: wm,
      runner,
      verifierRetryBackoffMs: 0,
      config: {
        verifierPolicy: "adaptive",
        finalAdversarialReview: true,
        perMergeVerifyCommands: ['node -e "process.exit(0)"'],
        finalVerifyCommands: ['node -e "process.exit(0)"'],
      },
    });
    controllersToClose.push(controller);

    const settled = await controller.waitUntilSettled();
    assert.equal(settled.status, "completed");

    // 1. Wave-0 pure-declaration task skipped per-task LLM review with exact reason
    const events = controller.store.readEvents();
    const skippedEvents = events.filter(
      (e): e is Extract<TroopEvent, { type: "verifier_skipped" }> =>
        e.type === "verifier_skipped",
    );
    const typesSkipped = skippedEvents.find((e) => e.taskId === "types");
    assert.ok(typesSkipped);
    assert.deepEqual(typesSkipped.reasons, [
      "pure_type_declarations_deferred_to_final",
    ]);

    // 2. Final adversarial review ran once (0 per-task verifier calls) with bounded default toolBudget
    const verifierSpawns = recordedSpawns.filter(
      (s) => s.agent === "troop-verifier",
    );
    assert.equal(verifierSpawns.length, 1);
    assert.equal(verifierSpawns[0]!.label, "review final");
    assert.deepEqual(verifierSpawns[0]!.toolBudget, {
      soft: 20,
      hard: 25,
      block: ["read", "grep", "find", "ls"],
    });

    // 3. Wave-0 integratedDigest persisted in SQLite and survives fresh TroopStore reload
    const reopened = new TroopStore(repoRoot, controller.runId);
    try {
      const persistedTypes = reopened.getTask("types")!;
      assert.ok(persistedTypes.integratedDigest);
      assert.deepEqual(persistedTypes.integratedDigest.changedFiles, [
        { path: "src/types.ts", addedLines: 9, deletedLines: 0 },
      ]);
      assert.deepEqual(
        persistedTypes.integratedDigest.exportedSymbols.map((s) => s.signature),
        [
          "export type UserId = string",
          "export enum UserRole",
          "export interface User",
        ],
      );
    } finally {
      reopened.close();
    }

    // 4. Wave-1 worker automatically received verified upstream digest despite 0 blackboard notes
    const serviceSpawn = recordedSpawns.find(
      (s) => s.agent === "troop-worker" && s.nodeId === "service:work:1",
    );
    assert.ok(serviceSpawn);
    assert.match(serviceSpawn.task, /## Upstream Dependency Handoffs/);
    assert.match(
      serviceSpawn.task,
      /Verified integrated changes: `src\/types\.ts` \(\+9\/-0\)/,
    );
    assert.match(serviceSpawn.task, /`export type UserId = string`/);
    assert.match(serviceSpawn.task, /`export enum UserRole`/);
    assert.match(serviceSpawn.task, /`export interface User`/);
  });

  it("executeTroopScout applies DEFAULT_SCOUT_TOOL_BUDGET ({ soft: 20, hard: 25 }) and supports explicit null unlimited opt-out", async () => {
    const { repoRoot } = initTempGitRepo();
    const missingGlobalCfg = path.join(repoRoot, "..", "missing-global.json");

    const spawned: SpawnRequest[] = [];
    const runner = new FakeRunnerAdapter({
      onSpawn: (req, handle) => {
        spawned.push(req);
        handle.complete({ output: "Scout findings" });
      },
    });

    // 1. Default -> { soft: 20, hard: 25, block: ["read", "grep", "find", "ls"] }
    await executeTroopScout(
      { queries: [{ id: "q1", topic: "Default budget", question: "Inspect repo" }] },
      {
        repoRoot,
        runner,
        userConfigOpts: { env: { PI_TROOP_GLOBAL_CONFIG: missingGlobalCfg } },
      },
    );
    assert.equal(spawned.length, 1);
    assert.deepEqual(spawned[0]!.toolBudget, {
      soft: 20,
      hard: 25,
      block: ["read", "grep", "find", "ls"],
    });

    // 2. Explicit null opt-out -> toolBudget completely omitted
    await executeTroopScout(
      { queries: [{ id: "q2", topic: "Unlimited opt-out", question: "Inspect repo" }] },
      {
        repoRoot,
        runner,
        scoutToolBudget: null,
        userConfigOpts: { env: { PI_TROOP_GLOBAL_CONFIG: missingGlobalCfg } },
      },
    );
    assert.equal(spawned.length, 2);
    assert.equal("toolBudget" in spawned[1]!, false);

    // 3. Explicit custom budget override
    await executeTroopScout(
      { queries: [{ id: "q3", topic: "Custom budget", question: "Inspect repo" }] },
      {
        repoRoot,
        runner,
        scoutToolBudget: { soft: 8, hard: 12 },
        userConfigOpts: { env: { PI_TROOP_GLOBAL_CONFIG: missingGlobalCfg } },
      },
    );
    assert.equal(spawned.length, 3);
    assert.deepEqual(spawned[2]!.toolBudget, {
      soft: 8,
      hard: 12,
      block: ["read", "grep", "find", "ls"],
    });
  });

  it("preserves explicit null and pre-resolved unlimited tool budgets through TroopController.createFromPlan and SQLite reload", async () => {
    // Case A: Raw null opt-out directly in createFromPlan options
    {
      const { repoRoot, cacheRoot } = initTempGitRepo();
      const wm = await WorktreeManager.create(repoRoot, { cacheRoot });
      const verifierSpawns: SpawnRequest[] = [];
      const runner = new FakeRunnerAdapter({
        onSpawn: (req, handle) => {
          if (req.agent === "troop-worker") {
            writeRelFile(req.cwd, "src/raw.ts", "export const raw = 1;\n");
            handle.complete();
            return;
          }
          if (req.agent === "troop-verifier") {
            verifierSpawns.push(req);
            handle.complete({ structuredOutput: passVerdict() });
          }
        },
      });
      const ctrl = await TroopController.createFromPlan(
        {
          goal: "Raw null unlimited budgets",
          contractsMarkdown: "# Contracts\n",
          tasks: [
            {
              id: "t1",
              title: "Write src/raw.ts",
              description: "Write src/raw.ts",
              ownedPaths: ["src/raw.ts"],
              acceptanceCriteria: ["ok"],
            },
          ],
        },
        {
          repoRoot,
          worktreeManager: wm,
          runner,
          config: {
            scoutToolBudget: null,
            verifierToolBudget: null,
            verifierPolicy: "always",
            finalAdversarialReview: false,
          },
        },
      );
      controllersToClose.push(ctrl);
      const settled = await ctrl.waitUntilSettled();
      assert.equal(settled.status, "completed");
      assert.equal(settled.config.scoutToolBudget, undefined);
      assert.equal(settled.config.verifierToolBudget, undefined);
      assert.equal(verifierSpawns.length, 1);
      assert.equal("toolBudget" in verifierSpawns[0]!, false);

      // Reopen from SQLite (reload) -> unlimited opt-out survives!
      const reopened = new TroopStore(repoRoot, ctrl.runId);
      try {
        const reloadedRun = reopened.getRun()!;
        assert.equal(reloadedRun.config.scoutToolBudget, undefined);
        assert.equal(reloadedRun.config.verifierToolBudget, undefined);
      } finally {
        reopened.close();
      }
    }

    // Case B: Pre-resolved unlimited config (resolveRunConfig({ scoutToolBudget: null, verifierToolBudget: null }))
    {
      const { repoRoot, cacheRoot } = initTempGitRepo();
      const wm = await WorktreeManager.create(repoRoot, { cacheRoot });
      const verifierSpawns: SpawnRequest[] = [];
      const runner = new FakeRunnerAdapter({
        onSpawn: (req, handle) => {
          if (req.agent === "troop-worker") {
            writeRelFile(req.cwd, "src/pre.ts", "export const pre = 1;\n");
            handle.complete();
            return;
          }
          if (req.agent === "troop-verifier") {
            verifierSpawns.push(req);
            handle.complete({ structuredOutput: passVerdict() });
          }
        },
      });
      const preResolved = resolveRunConfig({
        scoutToolBudget: null,
        verifierToolBudget: null,
        verifierPolicy: "always",
        finalAdversarialReview: false,
      });
      const ctrl = await TroopController.createFromPlan(
        {
          goal: "Pre-resolved unlimited budgets",
          contractsMarkdown: "# Contracts\n",
          tasks: [
            {
              id: "t1",
              title: "Write src/pre.ts",
              description: "Write src/pre.ts",
              ownedPaths: ["src/pre.ts"],
              acceptanceCriteria: ["ok"],
            },
          ],
        },
        {
          repoRoot,
          worktreeManager: wm,
          runner,
          config: preResolved,
        },
      );
      controllersToClose.push(ctrl);
      const settled = await ctrl.waitUntilSettled();
      assert.equal(settled.status, "completed");
      assert.equal(settled.config.scoutToolBudget, undefined);
      assert.equal(settled.config.verifierToolBudget, undefined);
      assert.equal(verifierSpawns.length, 1);
      assert.equal("toolBudget" in verifierSpawns[0]!, false);

      const reopened = new TroopStore(repoRoot, ctrl.runId);
      try {
        const reloadedRun = reopened.getRun()!;
        assert.equal(reloadedRun.config.scoutToolBudget, undefined);
        assert.equal(reloadedRun.config.verifierToolBudget, undefined);
      } finally {
        reopened.close();
      }
    }
  });
});
