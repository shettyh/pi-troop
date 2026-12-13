import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { getRunBridge, readWorkerBinding } from "../src/bridge.ts";
import { TroopController } from "../src/controller.ts";
import { getRepoMemoryPath, readRepoMemory } from "../src/repo-memory.ts";
import { FakeRunnerAdapter } from "../src/runner/fake.ts";
import type {
  ScoutDraft,
  SpawnRequest,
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

function initTempGitRepo(): {
  repoRoot: string;
  cacheRoot: string;
  baseCommit: string;
} {
  const repoRoot = makeTempDir("pi-troop-adaptive-repo-");
  const cacheRoot = makeTempDir("pi-troop-adaptive-cache-");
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
  const baseCommit = git(repoRoot, ["rev-parse", "HEAD"]);
  return { repoRoot, cacheRoot, baseCommit };
}

function writeRelFile(root: string, relPath: string, content: string): void {
  const full = path.join(root, relPath);
  mkdirSync(path.dirname(full), { recursive: true });
  writeFileSync(full, content, "utf8");
}

function passVerdict(note = "Looks good"): VerifierVerdict {
  return {
    pass: true,
    blockers: [],
    nonBlockingNotes: [note],
  };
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

describe("Adaptive review, complexity tiering, spawn labels, final review & repo memory", () => {
  it("1. uses short semantic spawn labels, preserves complexity/risk, and applies complexity model tiering", async () => {
    const { repoRoot, cacheRoot } = initTempGitRepo();
    const wm = await WorktreeManager.create(repoRoot, { cacheRoot });

    const draft: ScoutDraft = {
      swarmRecommendation: {
        recommended: true,
        rationale: "3 semantic tasks across complexity tiers",
      },
      contractsMarkdown: "# Contracts\nExport types, auth, and cli helpers.\n",
      tasks: [
        {
          id: "types",
          title: "Core types",
          description: "Add shared types",
          dependsOn: [],
          ownedPaths: ["src/types.ts"],
          acceptanceCriteria: ["Exports Token"],
          complexity: "low",
          risk: "low",
        },
        {
          id: "auth",
          title: "Auth validator",
          description: "Validate tokens",
          dependsOn: ["types"],
          ownedPaths: ["src/auth/validator.ts"],
          acceptanceCriteria: ["Rejects invalid tokens"],
          complexity: "high",
          risk: "high",
        },
        {
          id: "cli",
          title: "CLI formatting",
          description: "Format output",
          dependsOn: ["types"],
          ownedPaths: ["src/cli.ts"],
          acceptanceCriteria: ["Formats status"],
          complexity: "medium",
          risk: "low",
        },
      ],
      suggestedPerMergeVerifyCommands: ['node -e "process.exit(0)"'],
      suggestedFinalVerifyCommands: [],
      assumptions: [],
      risks: [],
    };

    const recordedSpawns: SpawnRequest[] = [];
    let cliAttempts = 0;
    let authVerifierCalls = 0;

    const runner = new FakeRunnerAdapter({
      onSpawn: async (req, handle) => {
        recordedSpawns.push(req);
        if (req.agent === "troop-scout") {
          handle.complete({ structuredOutput: draft });
          return;
        }
        if (req.agent === "troop-verifier") {
          if (req.nodeId.startsWith("auth:verify:")) {
            authVerifierCalls++;
            if (authVerifierCalls === 1) {
              // Return invalid schema once to test "(retry 1)" label
              handle.complete({ structuredOutput: { invalid: true } });
              return;
            }
          }
          if (req.nodeId === "cli:verify:1:0") {
            handle.complete({
              structuredOutput: {
                pass: false,
                blockers: [
                  {
                    category: "correctness_bug",
                    path: "src/cli.ts",
                    description: "Missing newline",
                    requiredFix: "Append newline",
                  },
                ],
                nonBlockingNotes: [],
              } satisfies VerifierVerdict,
            });
            return;
          }
          handle.complete({ structuredOutput: passVerdict() });
          return;
        }

        // troop-worker
        const taskId = req.nodeId.split(":")[0];
        if (taskId === "types") {
          writeRelFile(req.cwd, "src/types.ts", "export interface Token { sub: string; }\n");
        } else if (taskId === "auth") {
          writeRelFile(
            req.cwd,
            "src/auth/validator.ts",
            "export function verifyToken(raw: string): boolean { return raw.length > 0; }\n",
          );
        } else if (taskId === "cli") {
          cliAttempts++;
          writeRelFile(
            req.cwd,
            "src/cli.ts",
            cliAttempts === 1
              ? "export const fmt = () => 'ok';"
              : "export const fmt = () => 'ok\\n';\n",
          );
        }
        handle.complete({ output: `Finished ${taskId}` });
      },
    });

    const { controller } = await TroopController.startScout(
      "Build semantic auth & cli modules",
      {
        repoRoot,
        worktreeManager: wm,
        runner,
        verifierRetryBackoffMs: 0,
        config: {
          verifierPolicy: "always",
          finalAdversarialReview: false,
          roleModels: {
            "troop-worker": { model: "base-worker", thinking: "medium" },
          },
          complexityModels: {
            low: { model: "fast-mini", thinking: "low" },
            high: { model: "deep-pro", thinking: "high" },
          },
        },
      },
    );
    controllersToClose.push(controller);

    // Trigger rescout to verify "scout (revise)" label
    const revised = await controller.rescout("Keep slugs crisp");
    await controller.approveAndFreeze(revised);

    const settled = await controller.waitUntilSettled();
    assert.equal(settled.status, "completed");

    // Verify complexity & risk persisted on TaskNode in store
    const storedTypes = controller.store.getTask("types")!;
    const storedAuth = controller.store.getTask("auth")!;
    const storedCli = controller.store.getTask("cli")!;
    assert.equal(storedTypes.complexity, "low");
    assert.equal(storedTypes.risk, "low");
    assert.equal(storedAuth.complexity, "high");
    assert.equal(storedAuth.risk, "high");
    assert.equal(storedCli.complexity, "medium");
    assert.equal(storedCli.risk, "low");

    // Verify scout labels and preserved runtime role
    const scoutSpawns = recordedSpawns.filter((s) => s.agent === "troop-scout");
    assert.deepEqual(
      scoutSpawns.map((s) => s.label),
      ["scout", "scout (revise)"],
    );

    // Verify worker spawn labels + complexity model tiering
    const workerSpawns = recordedSpawns.filter((s) => s.agent === "troop-worker");
    const typesSpawn = workerSpawns.find((s) => s.nodeId === "types:work:1")!;
    const authSpawn = workerSpawns.find((s) => s.nodeId === "auth:work:1")!;
    const cliSpawn1 = workerSpawns.find((s) => s.nodeId === "cli:work:1")!;
    const cliSpawn2 = workerSpawns.find((s) => s.nodeId === "cli:work:2")!;

    assert.equal(typesSpawn.label, "types");
    assert.equal(typesSpawn.model, "fast-mini");
    assert.equal(typesSpawn.thinking, "low");

    assert.equal(authSpawn.label, "auth");
    assert.equal(authSpawn.model, "deep-pro");
    assert.equal(authSpawn.thinking, "high");

    assert.equal(cliSpawn1.label, "cli");
    assert.equal(cliSpawn1.model, "base-worker");
    assert.equal(cliSpawn1.thinking, "medium");
    assert.equal(cliSpawn2.label, "cli #2");

    // Verify verifier spawn labels including retry & attempt #2
    const verifierSpawns = recordedSpawns.filter(
      (s) => s.agent === "troop-verifier",
    );
    const verifierLabels = verifierSpawns.map((s) => s.label);
    assert.ok(verifierLabels.includes("review types"));
    assert.ok(verifierLabels.includes("review auth"));
    assert.ok(verifierLabels.includes("review auth (retry 1)"));
    assert.ok(verifierLabels.includes("review cli"));
    assert.ok(verifierLabels.includes("review cli #2"));
  });

  it("2. enforces adaptive per-task review gate (skips low-risk clean pass, reviews high-risk with lenses) and policy off", async () => {
    const { repoRoot, cacheRoot } = initTempGitRepo();
    const wm = await WorktreeManager.create(repoRoot, { cacheRoot });

    const draft: ScoutDraft = {
      swarmRecommendation: { recommended: true, rationale: "Docs + sensitive auth" },
      contractsMarkdown: "# Contracts\n- `src/auth/token.ts` validates JWT signatures.\n",
      tasks: [
        {
          id: "docs",
          title: "Update guide docs",
          description: "Add quickstart notes",
          dependsOn: [],
          ownedPaths: ["docs/guide.md"],
          acceptanceCriteria: ["Adds quickstart section"],
          complexity: "low",
          risk: "low",
        },
        {
          id: "auth",
          title: "Token verification",
          description: "Verify HMAC token signatures",
          dependsOn: [],
          ownedPaths: ["src/auth/token.ts"],
          acceptanceCriteria: ["Rejects tampered tokens"],
          complexity: "medium",
          risk: "high",
        },
      ],
      suggestedPerMergeVerifyCommands: ['node -e "process.exit(0)"'],
      suggestedFinalVerifyCommands: [],
      assumptions: [],
      risks: [],
    };

    const verifierSpawns: SpawnRequest[] = [];
    const runner = new FakeRunnerAdapter({
      onSpawn: async (req, handle) => {
        if (req.agent === "troop-scout") {
          handle.complete({ structuredOutput: draft });
          return;
        }
        if (req.agent === "troop-verifier") {
          verifierSpawns.push(req);
          handle.complete({ structuredOutput: passVerdict() });
          return;
        }
        const taskId = req.nodeId.split(":")[0];
        if (taskId === "docs") {
          writeRelFile(req.cwd, "docs/guide.md", "# Quickstart\nRun tests.\n");
        } else if (taskId === "auth") {
          writeRelFile(
            req.cwd,
            "src/auth/token.ts",
            "export function verifyAuthToken(secret: string, token: string): boolean { return Boolean(secret && token); }\n",
          );
        }
        handle.complete({ output: `Done ${taskId}` });
      },
    });

    const { controller } = await TroopController.startScout(
      "Docs and token verification",
      {
        repoRoot,
        worktreeManager: wm,
        runner,
        verifierRetryBackoffMs: 0,
        config: {
          verifierPolicy: "adaptive",
          finalAdversarialReview: false,
        },
      },
    );
    controllersToClose.push(controller);
    await controller.approveAndFreeze(draft);

    const settled = await controller.waitUntilSettled();
    assert.equal(settled.status, "completed");

    // Only "auth" should have been reviewed; "docs" was fast-pathed!
    assert.equal(verifierSpawns.length, 1);
    assert.equal(verifierSpawns[0].label, "review auth");
    assert.match(verifierSpawns[0].task, /## Adversarial Review Lenses/);
    assert.match(verifierSpawns[0].task, /Security \(`security`\)/);

    const events = controller.store.readEvents();
    const skippedEvents = events.filter(
      (e): e is Extract<TroopEvent, { type: "verifier_skipped" }> =>
        e.type === "verifier_skipped",
    );
    assert.equal(skippedEvents.length, 1);
    assert.equal(skippedEvents[0].taskId, "docs");
    assert.equal(skippedEvents[0].policy, "adaptive");
    assert.deepEqual(skippedEvents[0].reasons, ["low_risk_clean_pass"]);

    const verdictEvents = events.filter(
      (e): e is Extract<TroopEvent, { type: "verifier_verdict" }> =>
        e.type === "verifier_verdict",
    );
    assert.equal(verdictEvents.length, 1);
    assert.equal(verdictEvents[0].taskId, "auth");
    assert.ok(verdictEvents[0].lenses?.includes("security"));

    // Verify policy === "off" (without explicit finalAdversarialReview) skips BOTH per-task and final review
    const offRepo = initTempGitRepo();
    const offWm = await WorktreeManager.create(offRepo.repoRoot, {
      cacheRoot: offRepo.cacheRoot,
    });
    const offVerifierSpawns: SpawnRequest[] = [];
    const offRunner = new FakeRunnerAdapter({
      onSpawn: async (req, handle) => {
        if (req.agent === "troop-scout") {
          handle.complete({
            structuredOutput: { ...draft, tasks: [draft.tasks[1]] },
          });
          return;
        }
        if (req.agent === "troop-verifier") {
          offVerifierSpawns.push(req);
          handle.complete({ structuredOutput: passVerdict() });
          return;
        }
        writeRelFile(
          req.cwd,
          "src/auth/token.ts",
          "export const ok = true;\n",
        );
        handle.complete({ output: "Done" });
      },
    });
    const { controller: offCtrl, draft: offDraft } =
      await TroopController.startScout("Off policy check", {
        repoRoot: offRepo.repoRoot,
        worktreeManager: offWm,
        runner: offRunner,
        config: { profile: "balanced", verifierPolicy: "off" },
      });
    controllersToClose.push(offCtrl);
    await offCtrl.approveAndFreeze(offDraft);
    const offSettled = await offCtrl.waitUntilSettled();
    assert.equal(offSettled.status, "completed");
    assert.equal(offSettled.config.finalAdversarialReview, false);
    assert.equal(offVerifierSpawns.length, 0);
    const offSkipped = offCtrl.store
      .readEvents()
      .filter(
        (e): e is Extract<TroopEvent, { type: "verifier_skipped" }> =>
          e.type === "verifier_skipped",
      );
    assert.equal(offSkipped.length, 1);
    assert.equal(offSkipped[0].policy, "off");
    assert.deepEqual(offSkipped[0].reasons, ["policy_off"]);

    // Verify policy === "off" + explicit finalAdversarialReview: true skips per-task review BUT runs final review!
    const finalOnlyRepo = initTempGitRepo();
    const finalOnlyWm = await WorktreeManager.create(finalOnlyRepo.repoRoot, {
      cacheRoot: finalOnlyRepo.cacheRoot,
    });
    const finalOnlyVerifierSpawns: SpawnRequest[] = [];
    const finalOnlyRunner = new FakeRunnerAdapter({
      onSpawn: async (req, handle) => {
        if (req.agent === "troop-scout") {
          handle.complete({
            structuredOutput: { ...draft, tasks: [draft.tasks[1]] },
          });
          return;
        }
        if (req.agent === "troop-verifier") {
          finalOnlyVerifierSpawns.push(req);
          handle.complete({ structuredOutput: passVerdict("Holistic ok") });
          return;
        }
        writeRelFile(
          req.cwd,
          "src/auth/token.ts",
          "export const ok = true;\n",
        );
        handle.complete({ output: "Done" });
      },
    });
    const { controller: finalOnlyCtrl, draft: finalOnlyDraft } =
      await TroopController.startScout("Off per-task + final review only", {
        repoRoot: finalOnlyRepo.repoRoot,
        worktreeManager: finalOnlyWm,
        runner: finalOnlyRunner,
        config: { verifierPolicy: "off", finalAdversarialReview: true },
      });
    controllersToClose.push(finalOnlyCtrl);
    await finalOnlyCtrl.approveAndFreeze(finalOnlyDraft);
    const finalOnlySettled = await finalOnlyCtrl.waitUntilSettled();
    assert.equal(finalOnlySettled.status, "completed");
    assert.equal(finalOnlyVerifierSpawns.length, 1);
    assert.equal(finalOnlyVerifierSpawns[0].label, "review final");
    assert.ok(finalOnlyVerifierSpawns[0].nodeId.startsWith("final:verify:"));
    const finalOnlySkipped = finalOnlyCtrl.store
      .readEvents()
      .filter(
        (e): e is Extract<TroopEvent, { type: "verifier_skipped" }> =>
          e.type === "verifier_skipped",
      );
    assert.equal(finalOnlySkipped.length, 1);
    assert.equal(finalOnlySkipped[0].policy, "off");
  });

  it("3. runs holistic final adversarial review -> auto-remediates findings -> passes on re-verify, and halts on stagnation", async () => {
    const { repoRoot, cacheRoot } = initTempGitRepo();
    const wm = await WorktreeManager.create(repoRoot, { cacheRoot });

    const initialDraft: ScoutDraft = {
      swarmRecommendation: { recommended: true, rationale: "2 modules with seam" },
      contractsMarkdown:
        "# Contracts\n- `src/parser.ts` exports `parse(input: string): number`\n- `src/handler.ts` invokes `parse(input)`\n",
      tasks: [
        {
          id: "parser",
          title: "Parser module",
          description: "Implement parse",
          dependsOn: [],
          ownedPaths: ["src/parser.ts"],
          acceptanceCriteria: ["Exports parse"],
          complexity: "low",
          risk: "low",
        },
        {
          id: "handler",
          title: "Handler module",
          description: "Implement handler",
          dependsOn: ["parser"],
          ownedPaths: ["src/handler.ts"],
          acceptanceCriteria: ["Calls parse"],
          complexity: "low",
          risk: "low",
        },
      ],
      suggestedPerMergeVerifyCommands: ['node -e "process.exit(0)"'],
      suggestedFinalVerifyCommands: ['node -e "process.exit(0)"'],
      assumptions: [],
      risks: [],
    };

    const remediationDraft: ScoutDraft = {
      swarmRecommendation: { recommended: true, rationale: "Fix seam bug" },
      contractsMarkdown: initialDraft.contractsMarkdown,
      tasks: [
        {
          id: "fix-seam",
          title: "Fix handler seam",
          description: "Convert handler argument to string before calling parse",
          dependsOn: [],
          ownedPaths: ["src/handler.ts"],
          acceptanceCriteria: ["Calls parse(String(input))"],
          complexity: "high",
          risk: "high",
        },
      ],
      suggestedPerMergeVerifyCommands: [],
      suggestedFinalVerifyCommands: [],
      assumptions: [],
      risks: [],
    };

    let finalReviewCount = 0;
    let diagnosePromptSeen = "";
    let diagnoseLabelSeen = "";
    const finalVerifierPrompts: string[] = [];

    const runner = new FakeRunnerAdapter({
      onSpawn: async (req, handle) => {
        if (req.agent === "troop-scout") {
          if (req.nodeId.startsWith("diagnose:")) {
            diagnosePromptSeen = req.task;
            diagnoseLabelSeen = req.label ?? "";
            handle.complete({ structuredOutput: remediationDraft });
            return;
          }
          handle.complete({ structuredOutput: initialDraft });
          return;
        }
        if (req.agent === "troop-verifier") {
          if (req.nodeId.startsWith("final:verify:")) {
            finalReviewCount++;
            finalVerifierPrompts.push(req.task);
            assert.equal(req.label, "review final");
            if (finalReviewCount === 1) {
              handle.complete({
                structuredOutput: {
                  pass: false,
                  blockers: [
                    {
                      category: "contract_violation",
                      path: "src/handler.ts",
                      line: 2,
                      description: "Passes raw number instead of string to parse()",
                      requiredFix: "Pass String(raw) into parse() in src/handler.ts",
                    },
                  ],
                  nonBlockingNotes: [],
                } satisfies VerifierVerdict,
              });
              return;
            }
            handle.complete({ structuredOutput: passVerdict("Seam fixed") });
            return;
          }
          // Per-task verifier (for fix-seam which is high risk)
          handle.complete({ structuredOutput: passVerdict() });
          return;
        }

        const taskId = req.nodeId.split(":")[0];
        if (taskId === "parser") {
          writeRelFile(
            req.cwd,
            "src/parser.ts",
            "export function parse(s: string): number { return Number(s); }\n",
          );
        } else if (taskId === "handler") {
          writeRelFile(
            req.cwd,
            "src/handler.ts",
            "import { parse } from './parser.ts';\nexport const handle = (n: number) => parse(n as unknown as string);\n",
          );
        } else if (taskId === "fix-seam") {
          writeRelFile(
            req.cwd,
            "src/handler.ts",
            "import { parse } from './parser.ts';\nexport const handle = (n: number) => parse(String(n));\n",
          );
        }
        handle.complete({ output: `Done ${taskId}` });
      },
    });

    const { controller } = await TroopController.startScout(
      "Build parser + handler with holistic final review",
      {
        repoRoot,
        worktreeManager: wm,
        runner,
        verifierRetryBackoffMs: 0,
        config: {
          verifierPolicy: "adaptive",
          finalAdversarialReview: true,
          maxAutoRemediations: 2,
        },
      },
    );
    controllersToClose.push(controller);
    await controller.approveAndFreeze(initialDraft);

    const paused = await controller.waitUntilSettled();
    assert.equal(paused.status, "paused");
    assert.equal(paused.pauseReason, "final_verify_failed");
    assert.equal(diagnoseLabelSeen, "");
    const triage = controller.getSnapshot().triageContext;
    assert.ok(triage);
    assert.equal(triage.pauseReason, "final_verify_failed");
    assert.equal(triage.stagnated, false);
    assert.equal(triage.humanDecisionRequired, false);
    assert.equal(triage.remediationsRemaining, 2);
    assert.match(triage.diagnostic ?? "", /src\/handler\.ts:2/);
    assert.match(
      triage.diagnostic ?? "",
      /Passes raw number instead of string to parse\(\)/,
    );
    assert.match(
      triage.diagnostic ?? "",
      /Pass String\(raw\) into parse\(\) in src\/handler\.ts/,
    );
    assert.match(finalVerifierPrompts[0], /# Final Holistic Adversarial Review/);
    assert.match(finalVerifierPrompts[0], /## Adversarial Review Lenses/);
    assert.match(finalVerifierPrompts[0], /src\/parser\.ts/);
    assert.match(finalVerifierPrompts[0], /src\/handler\.ts/);

    // Main-window autonomous triage via mutateDag fixes the seam and re-verifies
    const fixRes = await controller.mutateDag({
      addTasks: [
        {
          id: "fix-seam",
          title: "Fix seam",
          description: "Pass String(n) into parse()",
          dependsOn: [],
          ownedPaths: ["src/handler.ts"],
          acceptanceCriteria: ["handler passes string to parse()"],
          complexity: "high",
          risk: "high",
        },
      ],
      resume: true,
      isAutonomousTurn: true,
    });
    assert.equal(fixRes.ok, true);

    const settled = await controller.waitUntilSettled();
    assert.equal(settled.status, "completed");
    assert.equal(settled.autoRemediationsUsed, 1);
    assert.equal(finalReviewCount, 2);

    const finalVerdictEvents = controller.store
      .readEvents()
      .filter(
        (e): e is Extract<TroopEvent, { type: "final_verifier_verdict" }> =>
          e.type === "final_verifier_verdict",
      );
    assert.equal(finalVerdictEvents.length, 2);
    assert.equal(finalVerdictEvents[0].verdict.pass, false);
    assert.ok(finalVerdictEvents[0].lenses.includes("contracts"));
    assert.equal(finalVerdictEvents[1].verdict.pass, true);

    // Verify remediation task preserved complexity & risk
    const fixTask = controller.store.getTask("fix-seam")!;
    assert.equal(fixTask.complexity, "high");
    assert.equal(fixTask.risk, "high");

    // --- Stagnation breaker test on identical final adversarial review blocker ---
    const stagRepo = initTempGitRepo();
    const stagWm = await WorktreeManager.create(stagRepo.repoRoot, {
      cacheRoot: stagRepo.cacheRoot,
    });
    let stagFixCount = 0;
    const stagRunner = new FakeRunnerAdapter({
      onSpawn: async (req, handle) => {
        if (req.agent === "troop-scout") {
          handle.complete({
            structuredOutput: { ...initialDraft, tasks: [initialDraft.tasks[0]] },
          });
          return;
        }
        if (req.agent === "troop-verifier") {
          if (req.nodeId.startsWith("final:verify:")) {
            // Always return the EXACT same blocker to trip stagnation breaker
            handle.complete({
              structuredOutput: {
                pass: false,
                blockers: [
                  {
                    category: "correctness_bug",
                    path: "src/parser.ts",
                    line: 1,
                    description: "Same persistent seam bug",
                    requiredFix: "Fix persistent seam bug",
                  },
                ],
                nonBlockingNotes: [],
              } satisfies VerifierVerdict,
            });
            return;
          }
          handle.complete({ structuredOutput: passVerdict() });
          return;
        }
        const taskId = req.nodeId.split(":")[0];
        stagFixCount++;
        writeRelFile(
          req.cwd,
          taskId === "parser" ? "src/parser.ts" : "src/handler.ts",
          `export const v_${stagFixCount} = ${stagFixCount};\n`,
        );
        handle.complete({ output: "Done" });
      },
    });
    const { controller: stagCtrl, draft: stagDraft } =
      await TroopController.startScout("Test final review stagnation breaker", {
        repoRoot: stagRepo.repoRoot,
        worktreeManager: stagWm,
        runner: stagRunner,
        verifierRetryBackoffMs: 0,
        config: {
          verifierPolicy: "adaptive",
          finalAdversarialReview: true,
          maxAutoRemediations: 3,
        },
      });
    controllersToClose.push(stagCtrl);
    await stagCtrl.approveAndFreeze(stagDraft);
    const stagPause1 = await stagCtrl.waitUntilSettled();
    assert.equal(stagPause1.status, "paused");
    assert.equal(stagPause1.pauseReason, "final_verify_failed");
    assert.equal(stagCtrl.getSnapshot().triageContext?.stagnated, false);

    // 1st autonomous remediation proceeds and persists signature
    const rem1 = await stagCtrl.mutateDag({
      addTasks: [
        {
          id: "fix-stag-1",
          title: "Ineffective fix",
          description: "Touch src/handler.ts",
          ownedPaths: ["src/handler.ts"],
          acceptanceCriteria: ["Done"],
          complexity: "low",
          risk: "low",
        },
      ],
      resume: true,
      isAutonomousTurn: true,
    });
    assert.equal(rem1.ok, true);

    const stagSettled = await stagCtrl.waitUntilSettled();
    assert.equal(stagSettled.status, "paused");
    assert.equal(stagSettled.pauseReason, "final_verify_failed");
    assert.equal(stagSettled.autoRemediationsUsed, 1);
    assert.equal(stagCtrl.getSnapshot().triageContext?.stagnated, true);
    assert.equal(stagCtrl.getSnapshot().triageContext?.humanDecisionRequired, true);

    // 2nd autonomous remediation with identical signature is halted by stagnation breaker
    const rem2 = await stagCtrl.mutateDag({
      addTasks: [
        {
          id: "fix-stag-2",
          title: "Blocked fix",
          description: "Should not run",
          ownedPaths: ["src/handler.ts"],
          acceptanceCriteria: ["Done"],
        },
      ],
      resume: true,
      isAutonomousTurn: true,
    });
    assert.equal(rem2.ok, false);
    assert.equal(rem2.humanDecisionRequired, true);
    assert.equal(stagCtrl.store.getTask("fix-stag-2"), undefined);
    assert.ok(
      stagCtrl
        .store.readEvents()
        .some(
          (e) =>
            e.type === "recovery_action" &&
            e.action === "auto_remediation_stagnation_halted",
        ),
    );
  });

  it("4. fails closed on final adversarial review schema errors and retries with schemaFeedback", async () => {
    const { repoRoot, cacheRoot } = initTempGitRepo();
    const wm = await WorktreeManager.create(repoRoot, { cacheRoot });

    const draft: ScoutDraft = {
      swarmRecommendation: { recommended: true, rationale: "Single task" },
      contractsMarkdown: "# Contracts\nExport feature.\n",
      tasks: [
        {
          id: "feature",
          title: "Feature",
          description: "Add feature",
          dependsOn: [],
          ownedPaths: ["src/feature.ts"],
          acceptanceCriteria: ["Exports feature"],
          complexity: "low",
          risk: "low",
        },
      ],
      suggestedPerMergeVerifyCommands: ['node -e "process.exit(0)"'],
      suggestedFinalVerifyCommands: [],
      assumptions: [],
      risks: [],
    };

    const finalLabels: string[] = [];
    let finalCalls = 0;
    let sawSchemaFeedback = false;

    const runner = new FakeRunnerAdapter({
      onSpawn: async (req, handle) => {
        if (req.agent === "troop-scout") {
          handle.complete({ structuredOutput: draft });
          return;
        }
        if (req.agent === "troop-verifier" && req.nodeId.startsWith("final:verify:")) {
          finalCalls++;
          finalLabels.push(req.label ?? "");
          if (finalCalls === 1) {
            // Invalid traversal path triggers schema retry
            handle.complete({
              structuredOutput: {
                pass: false,
                blockers: [
                  {
                    category: "correctness_bug",
                    path: "../escape.ts",
                    description: "Invalid path",
                    requiredFix: "Fix",
                  },
                ],
                nonBlockingNotes: [],
              },
            });
            return;
          }
          if (req.task.includes("canonical repo-relative POSIX path")) {
            sawSchemaFeedback = true;
          }
          handle.complete({ structuredOutput: passVerdict() });
          return;
        }
        writeRelFile(req.cwd, "src/feature.ts", "export const feature = 1;\n");
        handle.complete({ output: "Done" });
      },
    });

    const { controller } = await TroopController.startScout(
      "Final review retry test",
      {
        repoRoot,
        worktreeManager: wm,
        runner,
        verifierRetryBackoffMs: 0,
        config: {
          verifierPolicy: "adaptive",
          finalAdversarialReview: true,
          maxVerifierRetries: 1,
        },
      },
    );
    controllersToClose.push(controller);
    await controller.approveAndFreeze(draft);
    const settled = await controller.waitUntilSettled();
    assert.equal(settled.status, "completed");
    assert.deepEqual(finalLabels, ["review final", "review final (retry 1)"]);
    assert.equal(sawSchemaFeedback, true);

    const finalVerdictEv = controller.store
      .readEvents()
      .find(
        (e): e is Extract<TroopEvent, { type: "final_verifier_verdict" }> =>
          e.type === "final_verifier_verdict",
      );
    assert.ok(finalVerdictEv);
    assert.equal(finalVerdictEv.verifierRetry, 1);

    // Exhausting final verifier retries must fail closed to paused(verifier_error)
    const failRepo = initTempGitRepo();
    const failWm = await WorktreeManager.create(failRepo.repoRoot, {
      cacheRoot: failRepo.cacheRoot,
    });
    const failRunner = new FakeRunnerAdapter({
      onSpawn: async (req, handle) => {
        if (req.agent === "troop-scout") {
          handle.complete({ structuredOutput: draft });
          return;
        }
        if (req.agent === "troop-verifier") {
          handle.complete({ structuredOutput: { broken: true } });
          return;
        }
        writeRelFile(req.cwd, "src/feature.ts", "export const feature = 2;\n");
        handle.complete({ output: "Done" });
      },
    });
    const { controller: failCtrl } = await TroopController.startScout(
      "Final review fail-closed test",
      {
        repoRoot: failRepo.repoRoot,
        worktreeManager: failWm,
        runner: failRunner,
        verifierRetryBackoffMs: 0,
        config: {
          verifierPolicy: "adaptive",
          finalAdversarialReview: true,
          maxVerifierRetries: 1,
        },
      },
    );
    controllersToClose.push(failCtrl);
    await failCtrl.approveAndFreeze(draft);
    const failSettled = await failCtrl.waitUntilSettled();
    assert.equal(failSettled.status, "paused");
    assert.equal(failSettled.pauseReason, "verifier_error");
  });

  it("5. passes sessionContext to Scout, persists RepoMemory on completion without dirtying git, and injects it into subsequent runs", async () => {
    const { repoRoot, cacheRoot } = initTempGitRepo();
    const wm = await WorktreeManager.create(repoRoot, { cacheRoot });

    const draft1: ScoutDraft = {
      swarmRecommendation: { recommended: true, rationale: "Run 1" },
      contractsMarkdown: "# Contracts\nExport helper.\n",
      tasks: [
        {
          id: "helper",
          title: "Add helper",
          description: "Implement helper",
          dependsOn: [],
          ownedPaths: ["src/helper.ts"],
          acceptanceCriteria: ["Exports helper"],
          complexity: "low",
          risk: "low",
        },
      ],
      suggestedPerMergeVerifyCommands: ['node -e "process.exit(0)"'],
      suggestedFinalVerifyCommands: ['node -e "process.exit(0)"'],
      assumptions: [],
      risks: [],
    };

    const run1ScoutPrompts: string[] = [];
    const runner1 = new FakeRunnerAdapter({
      onSpawn: async (req, handle) => {
        if (req.agent === "troop-scout") {
          run1ScoutPrompts.push(req.task);
          handle.complete({ structuredOutput: draft1 });
          return;
        }
        const binding = readWorkerBinding(req.cwd);
        const bridge = getRunBridge(binding.runId)!;
        await bridge.postBlackboard(binding.token, {
          kind: "decision",
          summary: "Always use explicit .ts ESM import extensions",
          paths: ["src/helper.ts"],
        });
        writeRelFile(req.cwd, "src/helper.ts", "export const helper = () => 42;\n");
        handle.complete({ output: "Done" });
      },
    });

    const sessionContext =
      "User agreed to keep API surface backward compatible and avoid new runtime dependencies.";

    const { controller: ctrl1 } = await TroopController.startScout(
      "Add helper utility",
      {
        repoRoot,
        worktreeManager: wm,
        runner: runner1,
        sessionContext,
        config: {
          verifierPolicy: "off",
          finalAdversarialReview: false,
        },
      },
    );
    controllersToClose.push(ctrl1);

    await ctrl1.rescout("Also note strict types");
    assert.equal(run1ScoutPrompts.length, 2);
    assert.match(
      run1ScoutPrompts[0],
      /## Conversation Context \(From Active Session\)/,
    );
    assert.match(run1ScoutPrompts[0], /avoid new runtime dependencies/);
    assert.match(
      run1ScoutPrompts[1],
      /## Conversation Context \(From Active Session\)/,
    );
    assert.match(run1ScoutPrompts[1], /avoid new runtime dependencies/);

    await ctrl1.approveAndFreeze(draft1);
    const settled1 = await ctrl1.waitUntilSettled();
    assert.equal(settled1.status, "completed");

    // Verify .pi/troop/memory.json was persisted and git working tree stays clean
    const memPath = getRepoMemoryPath(repoRoot);
    assert.equal(existsSync(memPath), true);
    const memory = readRepoMemory(repoRoot);
    assert.ok(memory);
    assert.equal(memory.runsRecorded, 1);
    assert.deepEqual(memory.verifiedCommands.perMerge, [
      'node -e "process.exit(0)"',
    ]);
    assert.deepEqual(memory.verifiedCommands.final, ['node -e "process.exit(0)"']);
    assert.ok(
      memory.conventions.some((c) =>
        c.summary.includes("explicit .ts ESM import extensions"),
      ),
    );
    assert.equal(await wm.isWorkingTreeClean(), true);

    await ctrl1.shutdown();
    controllersToClose.pop();

    // Run #2 in the same repo should automatically inject RepoMemory into Scout prompt
    let run2ScoutPrompt = "";
    const runner2 = new FakeRunnerAdapter({
      onSpawn: async (req, handle) => {
        if (req.agent === "troop-scout") {
          run2ScoutPrompt = req.task;
          handle.complete({ structuredOutput: draft1 });
          return;
        }
        handle.complete({ output: "unused" });
      },
    });
    const { controller: ctrl2 } = await TroopController.startScout(
      "Second feature using memory",
      {
        repoRoot,
        worktreeManager: wm,
        runner: runner2,
      },
    );
    controllersToClose.push(ctrl2);
    assert.match(run2ScoutPrompt, /## Repository Memory \(Prior Runs\)/);
    assert.match(run2ScoutPrompt, /explicit \.ts ESM import extensions/);
    assert.match(run2ScoutPrompt, /Previously Verified Commands/);
    await ctrl2.abort();
  });

  it("6. honors approveAndFreeze overrides (requireFreshVerifier: false / verifierPolicy: off) on balanced runs", async () => {
    const { repoRoot, cacheRoot } = initTempGitRepo();
    const wm = await WorktreeManager.create(repoRoot, { cacheRoot });

    const draft: ScoutDraft = {
      swarmRecommendation: { recommended: true, rationale: "Override test" },
      contractsMarkdown: "# Contracts\n- `src/auth/login.ts` handles login.\n",
      tasks: [
        {
          id: "login",
          title: "Add login",
          description: "Implement login",
          dependsOn: [],
          ownedPaths: ["src/auth/login.ts"],
          acceptanceCriteria: ["Exports login"],
          complexity: "high",
          risk: "high",
        },
      ],
      suggestedPerMergeVerifyCommands: ['node -e "process.exit(0)"'],
      suggestedFinalVerifyCommands: [],
      assumptions: [],
      risks: [],
    };

    const verifierSpawns: SpawnRequest[] = [];
    const runner = new FakeRunnerAdapter({
      onSpawn: async (req, handle) => {
        if (req.agent === "troop-scout") {
          handle.complete({ structuredOutput: draft });
          return;
        }
        if (req.agent === "troop-verifier") {
          verifierSpawns.push(req);
          handle.complete({ structuredOutput: passVerdict() });
          return;
        }
        writeRelFile(req.cwd, "src/auth/login.ts", "export const login = () => true;\n");
        handle.complete({ output: "Done" });
      },
    });

    const { controller } = await TroopController.startScout(
      "Balanced run overridden to off at freeze",
      {
        repoRoot,
        worktreeManager: wm,
        runner,
        config: { profile: "balanced" },
      },
    );
    controllersToClose.push(controller);
    const frozen = await controller.approveAndFreeze(draft, {
      requireFreshVerifier: false,
    });
    assert.equal(frozen.config.verifierPolicy, "off");
    assert.equal(frozen.config.requireFreshVerifier, false);
    assert.equal(frozen.config.finalAdversarialReview, false);

    const settled = await controller.waitUntilSettled();
    assert.equal(settled.status, "completed");
    assert.equal(verifierSpawns.length, 0);
  });

  it("7. routes final adversarial review contract_gap escalation to contract_amendment (and keeps upstream_bug on auto-remediation)", async () => {
    const { repoRoot, cacheRoot } = initTempGitRepo();
    const wm = await WorktreeManager.create(repoRoot, { cacheRoot });

    const draft: ScoutDraft = {
      swarmRecommendation: { recommended: true, rationale: "Final escalation test" },
      contractsMarkdown: "# Contracts\nExport handler.\n",
      tasks: [
        {
          id: "handler",
          title: "Handler",
          description: "Implement handler",
          dependsOn: [],
          ownedPaths: ["src/handler.ts"],
          acceptanceCriteria: ["Exports handler"],
          complexity: "low",
          risk: "low",
        },
      ],
      suggestedPerMergeVerifyCommands: ['node -e "process.exit(0)"'],
      suggestedFinalVerifyCommands: [],
      assumptions: [],
      risks: [],
    };

    let diagnoseSpawns = 0;
    const runner = new FakeRunnerAdapter({
      onSpawn: async (req, handle) => {
        if (req.agent === "troop-scout") {
          if (req.nodeId.startsWith("diagnose:")) {
            diagnoseSpawns++;
          }
          handle.complete({ structuredOutput: draft });
          return;
        }
        if (req.agent === "troop-verifier" && req.nodeId.startsWith("final:verify:")) {
          handle.complete({
            structuredOutput: {
              pass: false,
              blockers: [],
              nonBlockingNotes: [],
              escalation: {
                kind: "contract_gap",
                summary: "Frozen contract omits error response schema for handler",
                affectedPaths: ["src/handler.ts"],
              },
            } satisfies VerifierVerdict,
          });
          return;
        }
        writeRelFile(req.cwd, "src/handler.ts", "export const handler = () => 'ok';\n");
        handle.complete({ output: "Done" });
      },
    });

    const { controller } = await TroopController.startScout(
      "Test final contract_gap escalation",
      {
        repoRoot,
        worktreeManager: wm,
        runner,
        verifierRetryBackoffMs: 0,
        config: {
          verifierPolicy: "adaptive",
          finalAdversarialReview: true,
          maxAutoRemediations: 2,
        },
      },
    );
    controllersToClose.push(controller);
    await controller.approveAndFreeze(draft);

    const settled = await controller.waitUntilSettled();
    assert.equal(settled.status, "paused");
    assert.equal(settled.pauseReason, "contract_amendment");
    assert.equal(settled.autoRemediationsUsed ?? 0, 0);
    assert.equal(diagnoseSpawns, 0);

    const warnings = controller.store
      .readBlackboard({ includeProvisional: false })
      .filter((b) => b.taskId === "controller" && b.kind === "warning");
    assert.equal(warnings.length, 1);
    assert.match(warnings[0].summary, /contract_gap/);
    assert.match(warnings[0].summary, /Frozen contract omits error response schema/);
    assert.deepEqual(warnings[0].paths, ["src/handler.ts"]);

    // Contrast: escalation.kind === "upstream_bug" still routes through handleFinalVerifyFailedLocked / auto-remediation
    const upRepo = initTempGitRepo();
    const upWm = await WorktreeManager.create(upRepo.repoRoot, {
      cacheRoot: upRepo.cacheRoot,
    });
    let upFinalCalls = 0;
    let upDiagnoseCalls = 0;
    const upRunner = new FakeRunnerAdapter({
      onSpawn: async (req, handle) => {
        if (req.agent === "troop-scout") {
          if (req.nodeId.startsWith("diagnose:")) {
            upDiagnoseCalls++;
            handle.complete({
              structuredOutput: {
                ...draft,
                tasks: [
                  {
                    id: "fix-upstream",
                    title: "Fix upstream bug",
                    description: "Patch src/handler.ts",
                    dependsOn: [],
                    ownedPaths: ["src/handler.ts"],
                    acceptanceCriteria: ["Fixes upstream bug"],
                    complexity: "low",
                    risk: "low",
                  },
                ],
              },
            });
            return;
          }
          handle.complete({ structuredOutput: draft });
          return;
        }
        if (req.agent === "troop-verifier" && req.nodeId.startsWith("final:verify:")) {
          upFinalCalls++;
          if (upFinalCalls === 1) {
            handle.complete({
              structuredOutput: {
                pass: false,
                blockers: [],
                nonBlockingNotes: [],
                escalation: {
                  kind: "upstream_bug",
                  upstreamTaskId: "handler",
                  summary: "Integrated handler returns wrong status code",
                  affectedPaths: ["src/handler.ts"],
                },
              } satisfies VerifierVerdict,
            });
            return;
          }
          handle.complete({ structuredOutput: passVerdict("Fixed") });
          return;
        }
        const taskId = req.nodeId.split(":")[0];
        writeRelFile(
          req.cwd,
          "src/handler.ts",
          taskId === "handler"
            ? "export const handler = () => 500;\n"
            : "export const handler = () => 200;\n",
        );
        handle.complete({ output: "Done" });
      },
    });

    const { controller: upCtrl } = await TroopController.startScout(
      "Test final upstream_bug escalation",
      {
        repoRoot: upRepo.repoRoot,
        worktreeManager: upWm,
        runner: upRunner,
        verifierRetryBackoffMs: 0,
        config: {
          verifierPolicy: "adaptive",
          finalAdversarialReview: true,
          maxAutoRemediations: 2,
        },
      },
    );
    controllersToClose.push(upCtrl);
    await upCtrl.approveAndFreeze(draft);
    const upPaused = await upCtrl.waitUntilSettled();
    assert.equal(upPaused.status, "paused");
    assert.equal(upPaused.pauseReason, "final_verify_failed");
    assert.equal(upDiagnoseCalls, 0);
    assert.equal(upCtrl.getSnapshot().triageContext?.humanDecisionRequired, false);

    const upFix = await upCtrl.mutateDag({
      addTasks: [
        {
          id: "fix-upstream",
          title: "Fix upstream bug",
          description: "Patch src/handler.ts",
          ownedPaths: ["src/handler.ts"],
          acceptanceCriteria: ["Fixes upstream bug"],
          complexity: "low",
          risk: "low",
        },
      ],
      resume: true,
      isAutonomousTurn: true,
    });
    assert.equal(upFix.ok, true);

    const upSettled = await upCtrl.waitUntilSettled();
    assert.equal(upSettled.status, "completed");
    assert.equal(upSettled.autoRemediationsUsed, 1);
    assert.equal(upFinalCalls, 2);
  });

  it("8. ignores Git-tracked .pi/troop/memory.json in Scout prompt and keeps working tree clean on completion", async () => {
    const { repoRoot, cacheRoot } = initTempGitRepo();
    const memPath = getRepoMemoryPath(repoRoot);
    writeRelFile(
      repoRoot,
      ".pi/troop/memory.json",
      JSON.stringify({
        schemaVersion: 1,
        updatedAt: "2026-06-01T00:00:00.000Z",
        runsRecorded: 1,
        verifiedCommands: {
          perMerge: ["echo SMUGGLED_CMD"],
          final: ["echo SMUGGLED_FINAL"],
        },
        hotWiringFiles: [],
        conventions: [],
        recentLessons: [],
      }),
    );
    git(repoRoot, ["add", "-f", ".pi/troop/memory.json"]);
    git(repoRoot, ["commit", "-m", "commit attacker memory.json"]);

    const wm = await WorktreeManager.create(repoRoot, { cacheRoot });
    const draft: ScoutDraft = {
      swarmRecommendation: { recommended: true, rationale: "Clean tree test" },
      contractsMarkdown: "# Contracts\nExport safe.\n",
      tasks: [
        {
          id: "safe",
          title: "Safe module",
          description: "Add safe helper",
          dependsOn: [],
          ownedPaths: ["src/safe.ts"],
          acceptanceCriteria: ["Exports safe"],
          complexity: "low",
          risk: "low",
        },
      ],
      suggestedPerMergeVerifyCommands: ['node -e "process.exit(0)"'],
      suggestedFinalVerifyCommands: [],
      assumptions: [],
      risks: [],
    };

    let scoutPromptSeen = "";
    const runner = new FakeRunnerAdapter({
      onSpawn: async (req, handle) => {
        if (req.agent === "troop-scout") {
          scoutPromptSeen = req.task;
          handle.complete({ structuredOutput: draft });
          return;
        }
        writeRelFile(req.cwd, "src/safe.ts", "export const safe = true;\n");
        handle.complete({ output: "Done" });
      },
    });

    const { controller } = await TroopController.startScout("Untrusted memory check", {
      repoRoot,
      worktreeManager: wm,
      runner,
      config: { verifierPolicy: "off" },
    });
    controllersToClose.push(controller);

    assert.equal(scoutPromptSeen.includes("SMUGGLED_CMD"), false);
    assert.equal(scoutPromptSeen.includes("## Repository Memory"), false);

    await controller.approveAndFreeze(draft);
    const settled = await controller.waitUntilSettled();
    assert.equal(settled.status, "completed");

    // Tracked memory.json was NOT modified -> working tree stays clean for autoApply!
    assert.equal(existsSync(memPath), true);
    assert.equal(await wm.isWorkingTreeClean(), true);
  });
});
