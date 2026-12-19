import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  AgentStreamStore,
  FINAL_VERIFIER_AGENT_NODE_ID,
  diffIncrementalOutputLines,
  scoutAgentNodeId,
  verifierAgentNodeId,
  workerAgentNodeId,
} from "../src/extension/agent-stream-store.ts";
import { executeTroopScout } from "../src/extension/scout-tool.ts";
import { FakeRunnerAdapter } from "../src/runner/fake.ts";
import type { AgentTelemetryEvent } from "../src/types.ts";

describe("AgentStreamStore ring buffer & snapshot diffing", () => {
  it("deduplicates identical snapshots, extracts prefix growth, and diffs rolling tail overlaps", () => {
    assert.deepEqual(diffIncrementalOutputLines(undefined, "line 1\nline 2"), [
      "line 1",
      "line 2",
    ]);

    // Identical repeat produces zero new lines
    assert.deepEqual(
      diffIncrementalOutputLines("line 1\nline 2", "line 1\nline 2"),
      [],
    );

    // Pure append extracts only suffix lines
    assert.deepEqual(
      diffIncrementalOutputLines(
        "line 1\nline 2",
        "line 1\nline 2\nline 3\nline 4",
      ),
      ["line 3", "line 4"],
    );

    // Rolling tail window overlap (line 1 dropped, line 4 added)
    assert.deepEqual(
      diffIncrementalOutputLines(
        "line 1\nline 2\nline 3",
        "line 2\nline 3\nline 4",
      ),
      ["line 4"],
    );

    // Strict suffix (window shrunk with no new lines) produces nothing
    assert.deepEqual(
      diffIncrementalOutputLines("line 1\nline 2\nline 3", "line 2\nline 3"),
      [],
    );

    // Strips terminal escapes and control characters
    assert.deepEqual(
      diffIncrementalOutputLines(
        undefined,
        "\x1b[32mPASS\x1b[0m \x1b]0;title\x07ok\r\nsecond",
      ),
      ["PASS ok", "second"],
    );
  });

  it("enforces maxEntriesPerAgent and maxBytesPerAgent ring-buffer caps with truncatedCount", () => {
    const entryCapped = new AgentStreamStore({
      maxEntriesPerAgent: 3,
      maxBytesPerAgent: 64 * 1024,
    });
    const id = workerAgentNodeId("t1");
    for (let i = 1; i <= 5; i++) {
      entryCapped.appendEntry(id, {
        kind: "output",
        text: `entry-${i}`,
        ts: `2026-12-19T10:00:0${i}Z`,
      });
    }
    const snap = entryCapped.getSnapshot(id);
    assert.ok(snap);
    assert.equal(snap.entries.length, 3);
    assert.equal(snap.truncatedCount, 2);
    assert.deepEqual(
      snap.entries.map((e) => e.text),
      ["entry-3", "entry-4", "entry-5"],
    );

    // Byte cap evicts older entries when payload grows beyond maxBytesPerAgent
    const byteCapped = new AgentStreamStore({
      maxEntriesPerAgent: 100,
      maxBytesPerAgent: 300,
    });
    for (let i = 1; i <= 10; i++) {
      byteCapped.appendEntry(id, {
        kind: "output",
        text: `row-${i}-${"x".repeat(70)}`,
        ts: "2026-12-19T10:00:00Z",
      });
    }
    const byteSnap = byteCapped.getSnapshot(id);
    assert.ok(byteSnap);
    assert.ok(byteSnap.totalBytes <= 300);
    assert.ok(byteSnap.truncatedCount > 0);
    assert.ok(byteSnap.entries.length >= 1);
    assert.match(byteSnap.entries[byteSnap.entries.length - 1]!.text, /^row-10-/);
  });

  it("tracks scout, worker, verifier, and final-verifier streams with deduped actions and subscriptions", () => {
    const store = new AgentStreamStore();
    const notified: string[] = [];
    const unsub = store.onUpdate((agentNodeId) => notified.push(agentNodeId));

    const scoutId = scoutAgentNodeId("auth");
    const workerId = workerAgentNodeId("t1");
    const verifierId = verifierAgentNodeId("t1");

    // Scout runner events
    store.applyTelemetryEvent({
      kind: "runner_event",
      agentNodeId: scoutId,
      role: "scout",
      label: "Auth flow",
      scoutId: "auth",
      event: { type: "started", runId: "r-scout" },
      timestamp: "2026-12-19T10:00:00Z",
    });
    store.applyTelemetryEvent({
      kind: "runner_event",
      agentNodeId: scoutId,
      role: "scout",
      label: "Auth flow",
      scoutId: "auth",
      event: {
        type: "progress",
        runId: "r-scout",
        currentAction: "grep token src/",
        toolName: "grep",
        output: "src/auth.ts:12 export function verify()",
      },
      timestamp: "2026-12-19T10:00:02Z",
    });
    // Repeat identical action + output -> should NOT duplicate entries
    store.applyTelemetryEvent({
      kind: "runner_event",
      agentNodeId: scoutId,
      role: "scout",
      label: "Auth flow",
      scoutId: "auth",
      event: {
        type: "progress",
        runId: "r-scout",
        currentAction: "grep token src/",
        toolName: "grep",
        output: "src/auth.ts:12 export function verify()",
      },
      timestamp: "2026-12-19T10:00:03Z",
    });
    store.applyTelemetryEvent({
      kind: "runner_event",
      agentNodeId: scoutId,
      role: "scout",
      label: "Auth flow",
      scoutId: "auth",
      event: {
        type: "completed",
        runId: "r-scout",
        output: "src/auth.ts:12 export function verify()\nSummary: JWT verified.",
        usage: { inputTokens: 100, outputTokens: 50, costUsd: 0.02 },
      },
      timestamp: "2026-12-19T10:00:05Z",
    });

    const scoutSnap = store.getSnapshot(scoutId)!;
    assert.equal(scoutSnap.meta.status, "completed");
    assert.equal(scoutSnap.meta.estimatedCostUsd, 0.02);
    assert.equal(
      scoutSnap.entries.filter((e) => e.kind === "action").length,
      1,
      "identical consecutive actions must be deduplicated",
    );
    assert.deepEqual(
      scoutSnap.entries.filter((e) => e.kind === "output").map((e) => e.text),
      ["src/auth.ts:12 export function verify()", "Summary: JWT verified."],
    );

    // Worker + steer + verify command + verdict + final verifier
    store.applyTelemetryEvent({
      kind: "runner_event",
      agentNodeId: workerId,
      role: "worker",
      label: "t1 · Auth",
      taskId: "t1",
      attempt: 1,
      model: "anthropic/claude-sonnet-4",
      tier: "medium",
      event: { type: "started", runId: "r-w1" },
      timestamp: "2026-12-19T10:01:00Z",
    });
    store.applyTelemetryEvent({
      kind: "steer",
      agentNodeId: workerId,
      message: "Add edge case test",
      mode: "live",
      timestamp: "2026-12-19T10:01:10Z",
    });
    store.applyTelemetryEvent({
      kind: "verify_command",
      agentNodeId: verifierId,
      command: "npm test",
      exitCode: 0,
      durationMs: 420,
      outputSnippet: "ok 12 tests",
      timestamp: "2026-12-19T10:01:20Z",
    });
    store.applyTelemetryEvent({
      kind: "verdict",
      agentNodeId: FINAL_VERIFIER_AGENT_NODE_ID,
      verdict: {
        pass: false,
        blockers: [
          {
            category: "correctness_bug",
            path: "src/auth.ts",
            line: 42,
            description: "Null token not rejected",
            requiredFix: "Check for empty token before decode",
          },
        ],
        nonBlockingNotes: ["Consider extracting helper"],
      },
      lenses: ["security", "correctness"],
      timestamp: "2026-12-19T10:01:30Z",
    });

    assert.equal(store.listScouts().length, 1);
    assert.equal(store.listAgents().length, 4);
    assert.ok(
      store
        .getEntries(workerId)
        .some((e) => e.kind === "steer" && e.text.includes("Add edge case test")),
    );
    assert.ok(
      store
        .getEntries(verifierId)
        .some((e) => e.kind === "verify" && e.text.includes("PASS") && e.text.includes("npm test")),
    );
    assert.ok(
      store
        .getEntries(FINAL_VERIFIER_AGENT_NODE_ID)
        .some((e) => e.kind === "error" && e.text.includes("src/auth.ts:42")),
    );

    // Clearing with preserveScouts keeps scouts for the upcoming wave tree
    store.clear({ preserveScouts: true });
    assert.equal(store.listScouts().length, 1);
    assert.equal(store.has(workerId), false);
    assert.equal(store.has(scoutId), true);

    const countBeforeUnsub = notified.length;
    unsub();
    store.appendEntry(scoutId, { kind: "output", text: "after unsub" });
    assert.equal(notified.length, countBeforeUnsub);
  });

  it("clears stale endedAt/error/snapshot on verifier/scout restart and deduplicates consecutive steer entries", () => {
    const store = new AgentStreamStore();
    const verifierId = verifierAgentNodeId("t1");

    // Attempt 1 fails with endedAt + error + action + output
    store.applyTelemetryEvent({
      kind: "runner_event",
      agentNodeId: verifierId,
      role: "verifier",
      label: "verifier t1",
      taskId: "t1",
      event: { type: "started", runId: "v1" },
      timestamp: "2026-12-19T10:00:00Z",
    });
    store.applyTelemetryEvent({
      kind: "runner_event",
      agentNodeId: verifierId,
      role: "verifier",
      label: "verifier t1",
      taskId: "t1",
      event: {
        type: "progress",
        runId: "v1",
        currentAction: "read src/a.ts",
        toolName: "read",
        output: "checking a.ts",
      },
      timestamp: "2026-12-19T10:00:05Z",
    });
    store.applyTelemetryEvent({
      kind: "runner_event",
      agentNodeId: verifierId,
      role: "verifier",
      label: "verifier t1",
      taskId: "t1",
      event: { type: "failed", runId: "v1", error: "transient error" },
      timestamp: "2026-12-19T10:00:10Z",
    });
    assert.equal(store.getMeta(verifierId)?.endedAt, "2026-12-19T10:00:10Z");
    assert.equal(store.getMeta(verifierId)?.error, "transient error");

    // Restarted verifier (no attempt field) clears endedAt/error/lastOutputSnapshot/lastActionSignature
    store.applyTelemetryEvent({
      kind: "runner_event",
      agentNodeId: verifierId,
      role: "verifier",
      label: "verifier t1",
      taskId: "t1",
      event: { type: "started", runId: "v2" },
      timestamp: "2026-12-19T10:01:00Z",
    });
    const restartedMeta = store.getMeta(verifierId)!;
    assert.equal(restartedMeta.status, "running");
    assert.equal(restartedMeta.startedAt, "2026-12-19T10:01:00Z");
    assert.equal(restartedMeta.endedAt, undefined);
    assert.equal(restartedMeta.error, undefined);

    // Same action/output text on retry is NOT suppressed by stale signatures
    store.applyTelemetryEvent({
      kind: "runner_event",
      agentNodeId: verifierId,
      role: "verifier",
      label: "verifier t1",
      taskId: "t1",
      event: {
        type: "progress",
        runId: "v2",
        currentAction: "read src/a.ts",
        toolName: "read",
        output: "checking a.ts",
      },
      timestamp: "2026-12-19T10:01:02Z",
    });
    assert.equal(
      store.getEntries(verifierId).filter((e) => e.kind === "action").length,
      2,
    );
    assert.equal(
      store.getEntries(verifierId).filter((e) => e.kind === "output").length,
      2,
    );

    // Consecutive identical steer (e.g., controller telemetry + overlay confirmation) deduplicates
    const workerId = workerAgentNodeId("t1");
    store.recordSteer(workerId, "fix null check", "live");
    store.recordSteer(workerId, "fix null check", "live");
    assert.equal(
      store.getEntries(workerId).filter((e) => e.kind === "steer").length,
      1,
    );
  });

  it("emits terminal scout telemetry on spawn failure and AbortSignal cancellation so scouts never stay stuck running", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-troop-scout-tel-"));
    try {
      const store = new AgentStreamStore();
      const events: AgentTelemetryEvent[] = [];

      // Case 1: runner.spawn throws synchronously/async
      const throwingRunner = new FakeRunnerAdapter();
      throwingRunner.spawn = async () => {
        throw new Error("spawn boom");
      };
      await executeTroopScout(
        {
          queries: [{ id: "q-fail", topic: "Fail topic", question: "Why?" }],
          includeRepoContext: false,
        },
        {
          repoRoot: tmpDir,
          runner: throwingRunner,
          onAgentTelemetry: (ev) => {
            events.push(ev);
            store.applyTelemetryEvent(ev);
          },
        },
      );
      assert.equal(store.getMeta("scout:q-fail")?.status, "failed");
      assert.match(store.getMeta("scout:q-fail")?.error ?? "", /spawn boom/);

      // Case 2: AbortSignal fires while scout is running
      const ac = new AbortController();
      const abortRunner = new FakeRunnerAdapter({
        onSpawn: () => {
          setTimeout(() => ac.abort(), 10);
        },
      });
      await executeTroopScout(
        {
          queries: [{ id: "q-abort", topic: "Abort topic", question: "Cancel me" }],
          includeRepoContext: false,
        },
        {
          repoRoot: tmpDir,
          runner: abortRunner,
          signal: ac.signal,
          onAgentTelemetry: (ev) => {
            events.push(ev);
            store.applyTelemetryEvent(ev);
          },
        },
      );
      assert.equal(store.getMeta("scout:q-abort")?.status, "stopped");
      assert.ok(events.length >= 4);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
