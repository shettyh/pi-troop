import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  formatFinalReviewSpawnLabel,
  formatShortRoleLabel,
  formatVerifierSpawnLabel,
  formatWorkerSpawnLabel,
  resolveTaskByRef,
} from "../src/task-lookup.ts";

describe("resolveTaskByRef", () => {
  const tasks = [
    { id: "auth-api", title: "Implement auth middleware" },
    { id: "auth-ui", title: "Build login screen" },
    { id: "author-bio", title: "Update author profile card" },
    { id: "billing", title: "Stripe webhook handler" },
  ] as const;

  it("matches exact task ID first even when it is a prefix of other IDs", () => {
    const withExact = [
      { id: "auth", title: "Core auth" },
      { id: "auth-api", title: "Auth API" },
    ];
    const res = resolveTaskByRef(withExact, "auth");
    assert.deepEqual(res, { ok: true, task: withExact[0] });
  });

  it("matches case-insensitive task ID", () => {
    const res = resolveTaskByRef(tasks, "  AUTH-API ");
    assert.deepEqual(res, { ok: true, task: tasks[0] });
  });

  it("matches unique ID prefix and reports disambiguation when ambiguous", () => {
    const unique = resolveTaskByRef(tasks, "bill");
    assert.deepEqual(unique, { ok: true, task: tasks[3] });

    const uniquePrefix = resolveTaskByRef(tasks, "auth-u");
    assert.deepEqual(uniquePrefix, { ok: true, task: tasks[1] });

    const ambiguous = resolveTaskByRef(tasks, "auth");
    assert.equal(ambiguous.ok, false);
    if (!ambiguous.ok) {
      assert.match(ambiguous.error, /ambiguous/i);
      assert.match(ambiguous.error, /auth-api/);
      assert.match(ambiguous.error, /auth-ui/);
      assert.match(ambiguous.error, /author-bio/);
      assert.deepEqual(
        ambiguous.candidates?.map((c) => c.id),
        ["auth-api", "auth-ui", "author-bio"],
      );
    }
  });

  it("matches unique title word ahead of substring, and falls back to unique substring", () => {
    // "auth" is a prefix of IDs above, so test title word vs substring with IDs that don't start with "auth"
    const titleTasks = [
      { id: "t1", title: "Add auth middleware" },
      { id: "t2", title: "Update author profile" },
      { id: "t3", title: "Stripe webhook handler" },
    ];

    // Word match resolves t1 ("auth") cleanly without colliding with "author"
    const wordHit = resolveTaskByRef(titleTasks, "AUTH");
    assert.deepEqual(wordHit, { ok: true, task: titleTasks[0] });

    // Substring match falls back cleanly when no whole-word match exists
    const subHit = resolveTaskByRef(titleTasks, "webh");
    assert.deepEqual(subHit, { ok: true, task: titleTasks[2] });

    // Ambiguous title word match lists matching IDs
    const dupWordTasks = [
      { id: "t1", title: "Add auth middleware" },
      { id: "t2", title: "Add auth routes" },
    ];
    const ambigWord = resolveTaskByRef(dupWordTasks, "auth");
    assert.equal(ambigWord.ok, false);
    if (!ambigWord.ok) {
      assert.match(ambigWord.error, /ambiguous/i);
      assert.match(ambigWord.error, /t1/);
      assert.match(ambigWord.error, /t2/);
      assert.deepEqual(
        ambigWord.candidates?.map((c) => c.id),
        ["t1", "t2"],
      );
    }

    // Ambiguous title substring match lists matching IDs
    const dupSubTasks = [
      { id: "t1", title: "Configure webhook retry" },
      { id: "t2", title: "Inspect webhooks queue" },
    ];
    const ambigSub = resolveTaskByRef(dupSubTasks, "webh");
    assert.equal(ambigSub.ok, false);
    if (!ambigSub.ok) {
      assert.match(ambigSub.error, /ambiguous/i);
      assert.deepEqual(
        ambigSub.candidates?.map((c) => c.id),
        ["t1", "t2"],
      );
    }
  });

  it("returns clear not-found and empty-ref errors listing available task IDs", () => {
    const missing = resolveTaskByRef(tasks, "nonexistent");
    assert.equal(missing.ok, false);
    if (!missing.ok) {
      assert.match(missing.error, /not found/i);
      assert.match(missing.error, /auth-api/);
      assert.match(missing.error, /billing/);
      assert.equal(missing.candidates, undefined);
    }

    const emptyRef = resolveTaskByRef(tasks, "   ");
    assert.equal(emptyRef.ok, false);
    if (!emptyRef.ok) {
      assert.match(emptyRef.error, /empty/i);
      assert.match(emptyRef.error, /auth-api/);
    }

    const emptyTasks = resolveTaskByRef([], "auth");
    assert.equal(emptyTasks.ok, false);
    if (!emptyTasks.ok) {
      assert.match(emptyTasks.error, /no tasks available/i);
    }
  });
});

describe("role and spawn label formatters", () => {
  it("formats short role labels", () => {
    assert.equal(formatShortRoleLabel("troop-scout"), "scout");
    assert.equal(formatShortRoleLabel("troop-worker"), "worker");
    assert.equal(formatShortRoleLabel("troop-verifier"), "review");
    assert.equal(formatShortRoleLabel("troop-advisor"), "advisor");
  });

  it("formats worker spawn labels", () => {
    assert.equal(formatWorkerSpawnLabel("auth-api", 1), "auth-api");
    assert.equal(formatWorkerSpawnLabel("auth-api", 2), "auth-api #2");
    assert.equal(formatWorkerSpawnLabel("auth-api", 3), "auth-api #3");
  });

  it("formats verifier spawn labels", () => {
    assert.equal(formatVerifierSpawnLabel("auth-api", 1), "review auth-api");
    assert.equal(formatVerifierSpawnLabel("auth-api", 1, 0), "review auth-api");
    assert.equal(
      formatVerifierSpawnLabel("auth-api", 2),
      "review auth-api #2",
    );
    assert.equal(
      formatVerifierSpawnLabel("auth-api", 1, 1),
      "review auth-api (retry 1)",
    );
    assert.equal(
      formatVerifierSpawnLabel("auth-api", 2, 1),
      "review auth-api #2 (retry 1)",
    );
  });

  it("formats final review spawn labels", () => {
    assert.equal(formatFinalReviewSpawnLabel(), "review final");
    assert.equal(formatFinalReviewSpawnLabel(0), "review final");
    assert.equal(formatFinalReviewSpawnLabel(1), "review final (retry 1)");
    assert.equal(formatFinalReviewSpawnLabel(2), "review final (retry 2)");
  });
});
