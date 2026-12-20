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
import {
  TroopController,
  type CreateFromPlanInput,
} from "../src/controller.ts";
import { getRepoMemoryPath, readRepoMemory } from "../src/repo-memory.ts";
import { FakeRunnerAdapter } from "../src/runner/fake.ts";
import type {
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

    const plan: CreateFromPlanInput = {
      goal: "Build semantic auth & cli modules",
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
    };

    const recordedSpawns: SpawnRequest[] = [];
    let cliAttempts = 0;
    let authVerifierCalls = 0;

    const runner = new FakeRunnerAdapter({
      onSpawn: async (req, handle) => {
        recordedSpawns.push(req);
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

    const controller = await TroopController.createFromPlan(plan, {
      repoRoot,
      worktreeManager: wm,
      runner,
      verifierRetryBackoffMs: 0,
      config: {
        verifierPolicy: "always",
        finalAdversarialReview: false,
        perMergeVerifyCommands: ['node -e "process.exit(0)"'],
        roleModels: {
          "troop-worker": { model: "base-worker", thinking: "medium" },
        },
        complexityModels: {
          low: { model: "fast-mini", thinking: "low" },
          high: { model: "deep-pro", thinking: "high" },
        },
      },
    });
    controllersToClose.push(controller);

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
    // Dynamic escalation after verifier_rejected promotes medium -> hard (deep-pro)
    assert.equal(cliSpawn2.model, "deep-pro");
    assert.equal(cliSpawn2.thinking, "high");

    // Verify attempt telemetry & worker_spawned audit metadata recorded tier/model/escalation
    assert.equal(storedCli.attempts.length, 2);
    assert.equal(storedCli.attempts[0]!.difficulty, "medium");
    assert.equal(storedCli.attempts[0]!.modelUsed, "base-worker");
    assert.equal(storedCli.attempts[0]!.thinkingUsed, "medium");
    assert.equal(storedCli.attempts[1]!.difficulty, "hard");
    assert.equal(storedCli.attempts[1]!.modelUsed, "deep-pro");
    assert.equal(storedCli.attempts[1]!.thinkingUsed, "high");

    const spawnedEvents = controller.store
      .readEvents()
      .filter(
        (e): e is Extract<TroopEvent, { type: "worker_spawned" }> =>
          e.type === "worker_spawned",
      );
    const cliSpawn2Event = spawnedEvents.find(
      (e) => e.taskId === "cli" && e.attempt === 2,
    );
    assert.ok(cliSpawn2Event);
    assert.equal(cliSpawn2Event.difficulty, "hard");
    assert.equal(cliSpawn2Event.escalatedFrom, "medium");
    assert.equal(cliSpawn2Event.model, "deep-pro");
    assert.equal(cliSpawn2Event.thinking, "high");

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

    const plan: CreateFromPlanInput = {
      goal: "Docs and token verification",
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
    };

    const verifierSpawns: SpawnRequest[] = [];
    const runner = new FakeRunnerAdapter({
      onSpawn: async (req, handle) => {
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

    const controller = await TroopController.createFromPlan(plan, {
      repoRoot,
      worktreeManager: wm,
      runner,
      verifierRetryBackoffMs: 0,
      config: {
        verifierPolicy: "adaptive",
        finalAdversarialReview: false,
        perMergeVerifyCommands: ['node -e "process.exit(0)"'],
      },
    });
    controllersToClose.push(controller);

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
    const offCtrl = await TroopController.createFromPlan(
      { ...plan, goal: "Off policy check", tasks: [plan.tasks[1]] },
      {
        repoRoot: offRepo.repoRoot,
        worktreeManager: offWm,
        runner: offRunner,
        config: {
          verifierPolicy: "off",
          perMergeVerifyCommands: ['node -e "process.exit(0)"'],
        },
      },
    );
    controllersToClose.push(offCtrl);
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
    const finalOnlyCtrl = await TroopController.createFromPlan(
      {
        ...plan,
        goal: "Off per-task + final review only",
        tasks: [plan.tasks[1]],
      },
      {
        repoRoot: finalOnlyRepo.repoRoot,
        worktreeManager: finalOnlyWm,
        runner: finalOnlyRunner,
        config: {
          verifierPolicy: "off",
          finalAdversarialReview: true,
          perMergeVerifyCommands: ['node -e "process.exit(0)"'],
        },
      },
    );
    controllersToClose.push(finalOnlyCtrl);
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

    const initialPlan: CreateFromPlanInput = {
      goal: "Build parser + handler with holistic final review",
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
    };

    let finalReviewCount = 0;
    const finalVerifierPrompts: string[] = [];

    const runner = new FakeRunnerAdapter({
      onSpawn: async (req, handle) => {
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

    const controller = await TroopController.createFromPlan(initialPlan, {
      repoRoot,
      worktreeManager: wm,
      runner,
      verifierRetryBackoffMs: 0,
      config: {
        verifierPolicy: "adaptive",
        finalAdversarialReview: true,
        maxAutoRemediations: 2,
        perMergeVerifyCommands: ['node -e "process.exit(0)"'],
        finalVerifyCommands: ['node -e "process.exit(0)"'],
      },
    });
    controllersToClose.push(controller);

    const paused = await controller.waitUntilSettled();
    assert.equal(paused.status, "paused");
    assert.equal(paused.pauseReason, "final_verify_failed");
    assert.equal(
      runner.requests.filter((r) => r.agent === "troop-scout").length,
      0,
    );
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
    const stagCtrl = await TroopController.createFromPlan(
      {
        ...initialPlan,
        goal: "Test final review stagnation breaker",
        tasks: [initialPlan.tasks[0]],
      },
      {
        repoRoot: stagRepo.repoRoot,
        worktreeManager: stagWm,
        runner: stagRunner,
        verifierRetryBackoffMs: 0,
        config: {
          verifierPolicy: "off",
          finalAdversarialReview: true,
          maxAutoRemediations: 3,
          perMergeVerifyCommands: ['node -e "process.exit(0)"'],
          finalVerifyCommands: ['node -e "process.exit(0)"'],
        },
      },
    );
    controllersToClose.push(stagCtrl);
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

    const plan: CreateFromPlanInput = {
      goal: "Final review retry test",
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
    };

    const finalLabels: string[] = [];
    let finalCalls = 0;
    let sawSchemaFeedback = false;

    const runner = new FakeRunnerAdapter({
      onSpawn: async (req, handle) => {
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

    const controller = await TroopController.createFromPlan(plan, {
      repoRoot,
      worktreeManager: wm,
      runner,
      verifierRetryBackoffMs: 0,
      config: {
        verifierPolicy: "adaptive",
        finalAdversarialReview: true,
        maxVerifierRetries: 1,
        perMergeVerifyCommands: ['node -e "process.exit(0)"'],
      },
    });
    controllersToClose.push(controller);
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
        if (req.agent === "troop-verifier") {
          handle.complete({ structuredOutput: { broken: true } });
          return;
        }
        writeRelFile(req.cwd, "src/feature.ts", "export const feature = 2;\n");
        handle.complete({ output: "Done" });
      },
    });
    const failCtrl = await TroopController.createFromPlan(
      { ...plan, goal: "Final review fail-closed test" },
      {
        repoRoot: failRepo.repoRoot,
        worktreeManager: failWm,
        runner: failRunner,
        verifierRetryBackoffMs: 0,
        config: {
          verifierPolicy: "adaptive",
          finalAdversarialReview: true,
          maxVerifierRetries: 1,
          perMergeVerifyCommands: ['node -e "process.exit(0)"'],
        },
      },
    );
    controllersToClose.push(failCtrl);
    const failSettled = await failCtrl.waitUntilSettled();
    assert.equal(failSettled.status, "paused");
    assert.equal(failSettled.pauseReason, "verifier_error");
  });

  it("5. persists RepoMemory (.pi/troop/memory.json) cleanly on completion without dirtying git", async () => {
    const { repoRoot, cacheRoot } = initTempGitRepo();
    const wm = await WorktreeManager.create(repoRoot, { cacheRoot });

    const plan: CreateFromPlanInput = {
      goal: "Add helper utility",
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
    };

    const runner = new FakeRunnerAdapter({
      onSpawn: async (req, handle) => {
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

    const controller = await TroopController.createFromPlan(plan, {
      repoRoot,
      worktreeManager: wm,
      runner,
      config: {
        verifierPolicy: "off",
        finalAdversarialReview: false,
        perMergeVerifyCommands: ['node -e "process.exit(0)"'],
        finalVerifyCommands: ['node -e "process.exit(0)"'],
      },
    });
    controllersToClose.push(controller);

    const settled = await controller.waitUntilSettled();
    assert.equal(settled.status, "completed");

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
  });

  it("6. routes final adversarial review contract_gap escalation to contract_amendment (and keeps upstream_bug on auto-remediation)", async () => {
    const { repoRoot, cacheRoot } = initTempGitRepo();
    const wm = await WorktreeManager.create(repoRoot, { cacheRoot });

    const plan: CreateFromPlanInput = {
      goal: "Test final contract_gap escalation",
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
    };

    const runner = new FakeRunnerAdapter({
      onSpawn: async (req, handle) => {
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

    const controller = await TroopController.createFromPlan(plan, {
      repoRoot,
      worktreeManager: wm,
      runner,
      verifierRetryBackoffMs: 0,
      config: {
        verifierPolicy: "adaptive",
        finalAdversarialReview: true,
        maxAutoRemediations: 2,
        perMergeVerifyCommands: ['node -e "process.exit(0)"'],
      },
    });
    controllersToClose.push(controller);

    const settled = await controller.waitUntilSettled();
    assert.equal(settled.status, "paused");
    assert.equal(settled.pauseReason, "contract_amendment");
    assert.equal(settled.autoRemediationsUsed ?? 0, 0);
    assert.equal(
      runner.requests.filter((r) => r.agent === "troop-scout").length,
      0,
    );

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
    const upRunner = new FakeRunnerAdapter({
      onSpawn: async (req, handle) => {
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

    const upCtrl = await TroopController.createFromPlan(
      { ...plan, goal: "Test final upstream_bug escalation" },
      {
        repoRoot: upRepo.repoRoot,
        worktreeManager: upWm,
        runner: upRunner,
        verifierRetryBackoffMs: 0,
        config: {
          verifierPolicy: "adaptive",
          finalAdversarialReview: true,
          maxAutoRemediations: 2,
          perMergeVerifyCommands: ['node -e "process.exit(0)"'],
        },
      },
    );
    controllersToClose.push(upCtrl);
    const upPaused = await upCtrl.waitUntilSettled();
    assert.equal(upPaused.status, "paused");
    assert.equal(upPaused.pauseReason, "final_verify_failed");
    assert.equal(
      upRunner.requests.filter((r) => r.agent === "troop-scout").length,
      0,
    );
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

  it("7. triggers downgraded_worker_tier review guard, skips redundant final review, and demotes slow per-merge commands in RepoMemory", async () => {
    // 7a. Downgraded easy worker editing prod without verify commands triggers per-task review,
    //     and single already-reviewed task skips redundant finalAdversarialReview!
    const { repoRoot, cacheRoot } = initTempGitRepo();
    const wm = await WorktreeManager.create(repoRoot, { cacheRoot });

    const verifierSpawns: SpawnRequest[] = [];
    const runner = new FakeRunnerAdapter({
      onSpawn: async (req, handle) => {
        if (req.agent === "troop-verifier") {
          verifierSpawns.push(req);
          handle.complete({ structuredOutput: passVerdict("Audited downgraded easy worker") });
          return;
        }
        writeRelFile(req.cwd, "src/small.ts", "export const x = 1;\n");
        handle.complete({ output: "Done" });
      },
    });

    const controller = await TroopController.createFromPlan(
      {
        goal: "Small utility on downgraded easy tier",
        contractsMarkdown: "# Contracts\nExport x.\n",
        tasks: [
          {
            id: "small",
            title: "Small util",
            description: "Add small util",
            dependsOn: [],
            ownedPaths: ["src/small.ts"],
            acceptanceCriteria: ["Exports x"],
            difficulty: "easy",
            risk: "low",
          },
        ],
      },
      {
        repoRoot,
        worktreeManager: wm,
        runner,
        verifierRetryBackoffMs: 0,
        config: {
          verifierPolicy: "adaptive",
          finalAdversarialReview: true,
          perMergeVerifyCommands: [],
          workerTierModels: {
            easy: { model: "anthropic/claude-haiku-4" },
          },
        },
      },
    );
    controllersToClose.push(controller);

    const settled = await controller.waitUntilSettled();
    assert.equal(settled.status, "completed");

    // Per-task verifier ran due to downgraded_worker_tier, and redundant final review was skipped!
    assert.equal(verifierSpawns.length, 1);
    assert.equal(verifierSpawns[0]!.label, "review small");
    const skipFinalEvent = controller.store
      .readEvents()
      .find(
        (e) =>
          e.type === "recovery_action" &&
          e.action === "final_verifier_skipped",
      );
    assert.ok(skipFinalEvent);
    assert.equal(
      (skipFinalEvent as Extract<TroopEvent, { type: "recovery_action" }>).details,
      "single_task_already_reviewed",
    );

    // 7b. Docs-only wave also skips redundant finalAdversarialReview
    const docsRepo = initTempGitRepo();
    const docsWm = await WorktreeManager.create(docsRepo.repoRoot, {
      cacheRoot: docsRepo.cacheRoot,
    });
    const docsVerifierSpawns: SpawnRequest[] = [];
    const docsRunner = new FakeRunnerAdapter({
      onSpawn: async (req, handle) => {
        if (req.agent === "troop-verifier") {
          docsVerifierSpawns.push(req);
          handle.complete({ structuredOutput: passVerdict() });
          return;
        }
        writeRelFile(req.cwd, "docs/guide.md", "# Docs\nUpdated.\n");
        handle.complete({ output: "Done" });
      },
    });
    const docsCtrl = await TroopController.createFromPlan(
      {
        goal: "Update docs",
        contractsMarkdown: "# Contracts\nUpdate docs/guide.md.\n",
        tasks: [
          {
            id: "docs-1",
            title: "Docs update",
            description: "Update guide",
            dependsOn: [],
            ownedPaths: ["docs/guide.md"],
            acceptanceCriteria: ["Guide updated"],
          },
        ],
      },
      {
        repoRoot: docsRepo.repoRoot,
        worktreeManager: docsWm,
        runner: docsRunner,
        config: {
          verifierPolicy: "adaptive",
          finalAdversarialReview: true,
        },
      },
    );
    controllersToClose.push(docsCtrl);
    const docsSettled = await docsCtrl.waitUntilSettled();
    assert.equal(docsSettled.status, "completed");
    assert.equal(docsVerifierSpawns.length, 0);

    // 7c. Merge lane records the actual spawned attempt tier/model even if steering notes
    //     or DAG fan-out mutate mid-flight (before the worker finishes)!
    const midRepo = initTempGitRepo();
    const midWm = await WorktreeManager.create(midRepo.repoRoot, {
      cacheRoot: midRepo.cacheRoot,
    });
    let releaseWorker!: () => void;
    const workerStarted = new Promise<void>((resolve) => {
      releaseWorker = resolve;
    });
    let finishWorker!: () => void;
    const waitFinish = new Promise<void>((resolve) => {
      finishWorker = resolve;
    });
    const midRunner = new FakeRunnerAdapter({
      onSpawn: async (req, handle) => {
        if (req.agent === "troop-verifier") {
          handle.complete({ structuredOutput: passVerdict() });
          return;
        }
        const taskId = req.nodeId.split(":")[0];
        if (taskId === "leaf") {
          releaseWorker();
          await waitFinish;
          writeRelFile(req.cwd, "src/leaf.ts", "export const leaf = 1;\n");
          handle.complete({ output: "Done leaf" });
          return;
        }
        writeRelFile(req.cwd, `src/${taskId}.ts`, `export const ${taskId.replace(/-/g, "_")} = 1;\n`);
        handle.complete({ output: `Done ${taskId}` });
      },
    });

    const midCtrl = await TroopController.createFromPlan(
      {
        goal: "Preserve spawned routing across mid-flight mutations",
        contractsMarkdown: "# Contracts\nExport leaf.\n",
        tasks: [
          {
            id: "leaf",
            title: "Leaf helper",
            description: "Add leaf helper",
            dependsOn: [],
            ownedPaths: ["src/leaf.ts"],
            acceptanceCriteria: ["Exports leaf"],
            difficulty: "easy",
            risk: "low",
          },
        ],
      },
      {
        repoRoot: midRepo.repoRoot,
        worktreeManager: midWm,
        runner: midRunner,
        config: {
          verifierPolicy: "adaptive",
          finalAdversarialReview: false,
          workerTierModels: {
            easy: { model: "fast/haiku" },
            medium: { model: "mid/sonnet" },
            hard: { model: "deep/opus", thinking: "high" },
          },
        },
      },
    );
    controllersToClose.push(midCtrl);

    await workerStarted;
    // Mutate DAG mid-flight (add 3 downstream tasks depending on "leaf" -> fan-out >= 3
    // would classify "leaf" as medium/hard if recomputed in merge lane!)
    const mutRes = await midCtrl.mutateDag({
      addTasks: [
        {
          id: "dep-1",
          title: "Dep 1",
          description: "Dep 1",
          dependsOn: ["leaf"],
          ownedPaths: ["src/dep-1.ts"],
          acceptanceCriteria: ["ok"],
        },
        {
          id: "dep-2",
          title: "Dep 2",
          description: "Dep 2",
          dependsOn: ["leaf"],
          ownedPaths: ["src/dep-2.ts"],
          acceptanceCriteria: ["ok"],
        },
        {
          id: "dep-3",
          title: "Dep 3",
          description: "Dep 3",
          dependsOn: ["leaf"],
          ownedPaths: ["src/dep-3.ts"],
          acceptanceCriteria: ["ok"],
        },
      ],
    });
    assert.equal(mutRes.ok, true);
    finishWorker();

    const midSettled = await midCtrl.waitUntilSettled();
    assert.equal(midSettled.status, "completed");
    const leafTask = midCtrl.store.getTask("leaf")!;
    assert.equal(leafTask.attempts.length, 1);
    assert.equal(leafTask.attempts[0]!.difficulty, "easy");
    assert.equal(leafTask.attempts[0]!.modelUsed, "fast/haiku");
  });

  it("8. threads execution-grounded verify summaries into per-task & final verifier prompts and passes finalAdversarialReviewEnabled into review gate", async () => {
    // 8a. With finalAdversarialReview: false, a contract-mentioned leaf file + tests
    //     triggers per-task review (finalAdversarialReviewEnabled=false) and receives
    //     Step 3 passing verify command summaries in its prompt.
    const perTaskRepo = initTempGitRepo();
    const perTaskWm = await WorktreeManager.create(perTaskRepo.repoRoot, {
      cacheRoot: perTaskRepo.cacheRoot,
    });
    const perTaskVerifierPrompts: string[] = [];
    const perTaskRunner = new FakeRunnerAdapter({
      onSpawn: async (req, handle) => {
        if (req.agent === "troop-verifier") {
          perTaskVerifierPrompts.push(req.task);
          handle.complete({ structuredOutput: passVerdict() });
          return;
        }
        writeRelFile(
          req.cwd,
          "src/widget.ts",
          "export function formatWidget(name: string): string { return `widget:${name}`; }\n",
        );
        writeRelFile(
          req.cwd,
          "test/widget.test.ts",
          "export const ok = true;\n",
        );
        handle.complete({ output: "Done widget" });
      },
    });

    const widgetPlan: CreateFromPlanInput = {
      goal: "Add widget helper",
      contractsMarkdown:
        "# Contracts\n- `src/widget.ts` exports `formatWidget(name: string): string`\n",
      tasks: [
        {
          id: "widget",
          title: "Widget formatter",
          description: "Implement widget formatter and tests",
          dependsOn: [],
          ownedPaths: ["src/widget.ts", "test/widget.test.ts"],
          acceptanceCriteria: ["Exports formatWidget"],
          complexity: "low",
          risk: "low",
        },
      ],
    };

    const perTaskCtrl = await TroopController.createFromPlan(widgetPlan, {
      repoRoot: perTaskRepo.repoRoot,
      worktreeManager: perTaskWm,
      runner: perTaskRunner,
      verifierRetryBackoffMs: 0,
      config: {
        verifierPolicy: "adaptive",
        finalAdversarialReview: false,
        perMergeVerifyCommands: ['node -e "console.log(\'pass 7\')"'],
      },
    });
    controllersToClose.push(perTaskCtrl);
    const perTaskSettled = await perTaskCtrl.waitUntilSettled();
    assert.equal(perTaskSettled.status, "completed");
    assert.equal(perTaskVerifierPrompts.length, 1);
    assert.match(
      perTaskVerifierPrompts[0]!,
      /## Deterministic Verification Already Passed \(Controller-Executed\)/,
    );
    assert.match(perTaskVerifierPrompts[0]!, /exit 0 \(\d+ms\) — pass 7/);

    // 8b. With finalAdversarialReview: true, finalAdversarialReviewEnabled=true is
    //     passed to evaluatePerTaskReviewGate, so the clean leaf task with tests is
    //     skipped per-task and reviewed holistically at final review with passing
    //     finalVerifyCommands summaries threaded into the final verifier prompt.
    const finalRepo = initTempGitRepo();
    const finalWm = await WorktreeManager.create(finalRepo.repoRoot, {
      cacheRoot: finalRepo.cacheRoot,
    });
    const finalSpawns: SpawnRequest[] = [];
    const finalRunner = new FakeRunnerAdapter({
      onSpawn: async (req, handle) => {
        if (req.agent === "troop-verifier") {
          finalSpawns.push(req);
          handle.complete({ structuredOutput: passVerdict("Holistic ok") });
          return;
        }
        writeRelFile(
          req.cwd,
          "src/widget.ts",
          "export function formatWidget(name: string): string { return `widget:${name}`; }\n",
        );
        writeRelFile(
          req.cwd,
          "test/widget.test.ts",
          "export const ok = true;\n",
        );
        handle.complete({ output: "Done widget" });
      },
    });

    const finalCtrl = await TroopController.createFromPlan(widgetPlan, {
      repoRoot: finalRepo.repoRoot,
      worktreeManager: finalWm,
      runner: finalRunner,
      verifierRetryBackoffMs: 0,
      config: {
        verifierPolicy: "adaptive",
        finalAdversarialReview: true,
        perMergeVerifyCommands: ['node -e "console.log(\'pass 7\')"'],
        finalVerifyCommands: ['node -e "console.log(\'pass 18\')"'],
      },
    });
    controllersToClose.push(finalCtrl);
    const finalSettled = await finalCtrl.waitUntilSettled();
    assert.equal(finalSettled.status, "completed");

    // Per-task review was skipped because finalAdversarialReviewEnabled=true deferred the leaf task
    const skippedEvents = finalCtrl.store
      .readEvents()
      .filter(
        (e): e is Extract<TroopEvent, { type: "verifier_skipped" }> =>
          e.type === "verifier_skipped",
      );
    assert.equal(skippedEvents.length, 1);
    assert.equal(skippedEvents[0]!.taskId, "widget");
    assert.deepEqual(skippedEvents[0]!.reasons, ["low_risk_clean_pass"]);

    // Final adversarial verifier ran once and received finalVerifyCommands summary
    assert.equal(finalSpawns.length, 1);
    assert.equal(finalSpawns[0]!.label, "review final");
    assert.match(
      finalSpawns[0]!.task,
      /## Deterministic Verification Already Passed \(Controller-Executed\)/,
    );
    assert.match(finalSpawns[0]!.task, /exit 0 \(\d+ms\) — pass 18/);
  });
});
