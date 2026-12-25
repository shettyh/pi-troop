import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  DEFAULT_RUN_CONFIG,
  resolveRunConfig,
  resolveWorkerModelForTask,
} from "../src/config.ts";
import {
  CONFIGURABLE_KEYS,
  MODEL_SLOTS,
  RETIRED_PERSISTED_KEYS,
  VALID_THINKING_LEVELS,
  detectSuggestedFinalVerifyCommands,
  detectSuggestedVerifyCommands,
  getPersistedConfigValue,
  isConfigurableKey,
  isValidThinkingLevel,
  loadEffectiveConfig,
  loadGlobalConfig,
  parseModelThinkingSpec,
  resolveConfigurableKey,
  resolveGlobalConfigPath,
  resolveRoleModels,
  resolveWorkerTierModels,
  saveGlobalConfig,
  setPersistedConfigKey,
  unsetPersistedConfigKey,
  validatePersistedConfig,
  type PersistedTroopConfig,
  type UserConfigOptions,
} from "../src/user-config.ts";
import { visibleWidth } from "@earendil-works/pi-tui";
import {
  TroopModelsOverlayComponent,
  loadEffectiveConfigWithWarnings,
  runModelsOverlay,
} from "../src/extension/configure-ui.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix = "pi-troop-config-test-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("user-config paths & atomic global load/save", () => {
  it("resolves ~/.pi/agent/troop.json by default and honors PI_TROOP_GLOBAL_CONFIG", () => {
    const fakeHome = makeTempDir("home-");
    assert.equal(
      resolveGlobalConfigPath({ homeDir: fakeHome, env: {} }),
      path.join(fakeHome, ".pi", "agent", "troop.json"),
    );

    const customGlobal = path.join(fakeHome, "custom", "troop.json");
    assert.equal(
      resolveGlobalConfigPath({
        homeDir: fakeHome,
        env: { PI_TROOP_GLOBAL_CONFIG: `  ${customGlobal}  ` },
      }),
      path.resolve(customGlobal),
    );
  });

  it("returns empty config when global file is absent and persists atomically with 0600 mode", () => {
    const fakeHome = makeTempDir("home-");
    const opts: UserConfigOptions = { homeDir: fakeHome, env: {} };

    assert.deepEqual(loadGlobalConfig(opts), {});
    const emptyEff = loadEffectiveConfig(opts);
    assert.equal(emptyEff.globalConfigExists, false);
    assert.deepEqual(emptyEff.globalConfig, {});
    assert.deepEqual(emptyEff.overrides, {});
    assert.deepEqual(emptyEff.warnings, []);
    assert.equal(emptyEff.config.roleModels, undefined);
    assert.deepEqual(emptyEff.sources, {
      model: "default",
      "scout.model": "default",
      "worker.model": "default",
      "worker.easy": "default",
      "worker.medium": "default",
      "worker.hard": "default",
      "verifier.model": "default",
      "advisor.model": "default",
    });

    const savedPath = saveGlobalConfig(
      {
        models: {
          default: "anthropic/claude-sonnet-4:HIGH",
          verifier: "openai/gpt-5:medium",
        },
      },
      opts,
    );
    assert.equal(savedPath, path.join(fakeHome, ".pi", "agent", "troop.json"));
    assert.equal(fs.existsSync(savedPath), true);
    if (process.platform !== "win32") {
      assert.equal(fs.statSync(savedPath).mode & 0o777, 0o600);
    }

    const rawDisk = JSON.parse(fs.readFileSync(savedPath, "utf8")) as Record<
      string,
      unknown
    >;
    assert.deepEqual(rawDisk, {
      models: {
        default: "anthropic/claude-sonnet-4:high",
        verifier: "openai/gpt-5:medium",
      },
    });
    assert.deepEqual(loadGlobalConfig(opts), rawDisk);

    // Saving empty models normalizes to {}
    saveGlobalConfig({ models: {} }, opts);
    assert.deepEqual(JSON.parse(fs.readFileSync(savedPath, "utf8")), {});
  });

  it("throws informative errors on malformed JSON or non-object files", () => {
    const fakeHome = makeTempDir("home-");
    const opts: UserConfigOptions = { homeDir: fakeHome, env: {} };
    const cfgPath = resolveGlobalConfigPath(opts);
    fs.mkdirSync(path.dirname(cfgPath), { recursive: true });

    fs.writeFileSync(cfgPath, "{ bad json", "utf8");
    assert.throws(() => loadGlobalConfig(opts), /Malformed JSON in global config/);

    fs.writeFileSync(cfgPath, "[]", "utf8");
    assert.throws(() => loadGlobalConfig(opts), /Config must be a JSON object/);
  });
});

describe("models-only schema, default fallback & role overrides", () => {
  it("applies models.default to all roles and lets role overrides replace the full spec", () => {
    const fakeHome = makeTempDir("home-");
    const opts: UserConfigOptions = { homeDir: fakeHome, env: {} };

    saveGlobalConfig(
      {
        models: {
          default: "anthropic/claude-sonnet-4:high",
          scout: "anthropic/claude-haiku-4",
          verifier: "openai/gpt-5:xhigh",
        },
      },
      opts,
    );

    const eff = loadEffectiveConfig(opts);
    assert.equal(eff.globalConfigExists, true);
    assert.deepEqual(eff.warnings, []);
    assert.deepEqual(eff.config.roleModels, {
      "troop-scout": { model: "anthropic/claude-haiku-4" },
      "troop-worker": { model: "anthropic/claude-sonnet-4", thinking: "high" },
      "troop-verifier": { model: "openai/gpt-5", thinking: "xhigh" },
    });
    assert.equal(eff.config.advisorModel, undefined);
    assert.deepEqual(eff.sources, {
      model: "global",
      "scout.model": "global",
      "worker.model": "default",
      "worker.easy": "default",
      "worker.medium": "default",
      "worker.hard": "default",
      "verifier.model": "global",
      "advisor.model": "default",
    });
  });

  it("leaves thinking undefined when no :thinking suffix is configured (inherits Pi session default)", () => {
    const resolved = resolveRoleModels({
      default: "openai/gpt-5",
      verifier: "anthropic/claude-opus-4:high",
    });
    assert.deepEqual(resolved, {
      "troop-scout": { model: "openai/gpt-5" },
      "troop-worker": { model: "openai/gpt-5" },
      "troop-verifier": { model: "anthropic/claude-opus-4", thinking: "high" },
    });
    assert.equal("thinking" in resolved!["troop-scout"]!, false);
    assert.equal("thinking" in resolved!["troop-worker"]!, false);
    assert.equal(resolveRoleModels(undefined), undefined);
    assert.equal(resolveRoleModels({}), undefined);
  });

  it("only populates explicitly configured roles when models.default is unset", () => {
    const resolved = resolveRoleModels({ verifier: "openai/gpt-5:medium" });
    assert.equal(resolved?.["troop-scout"], undefined);
    assert.equal(resolved?.["troop-worker"], undefined);
    assert.deepEqual(resolved, {
      "troop-verifier": { model: "openai/gpt-5", thinking: "medium" },
    });
  });
});

describe("backwards-compatible legacy reads & strict validation", () => {
  it("migrates legacy roleModels into models and ignores retired keys with warnings", () => {
    const fakeHome = makeTempDir("home-");
    const opts: UserConfigOptions = { homeDir: fakeHome, env: {} };
    const cfgPath = resolveGlobalConfigPath(opts);
    fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        $schema: "https://example.com/troop.schema.json",
        profile: "thorough",
        maxConcurrency: 2,
        maxBudgetUsd: 10,
        autoApply: false,
        verifierPolicy: "always",
        finalAdversarialReview: false,
        requireFreshVerifier: true,
        complexityModels: { high: { model: "anthropic/claude-opus-4:high" } },
        proposalPolicy: "human_gate",
        maxAutoRemediations: 1,
        maxAutoAmendments: 0,
        scoutToolBudget: { hard: 25 },
        verifierToolBudget: { hard: 30 },
        subagentTimeoutMs: 60000,
        worktreeNodeModulesMode: "symlink",
        preserveVerifyCachePaths: [".cache"],
        protectedPaths: ["secrets/**"],
        worktreeSetupCommand: "npm ci",
        perMergeVerifyCommands: ["npm run lint"],
        finalVerifyCommands: ["npm test"],
        trustedProjectCommands: { "/tmp/repo": "deadbeef" },
        workerExecutionMode: "rpc_detached",
        maxTotalSpawns: 12,
        stallTimeoutMs: 120000,
        maxProposedTasksPerRun: 4,
        maxProposalDepth: 1,
        roleModels: {
          "troop-scout": { model: "anthropic/claude-haiku-4:low" },
          "troop-worker": { model: "anthropic/claude-sonnet-4", thinking: "high" },
          "troop-verifier": { thinking: "medium" },
        },
      }),
      "utf8",
    );

    const eff = loadEffectiveConfig(opts);
    assert.deepEqual(eff.globalConfig, {
      models: {
        scout: "anthropic/claude-haiku-4:low",
        worker: "anthropic/claude-sonnet-4:high",
      },
    });
    assert.deepEqual(eff.config.roleModels, {
      "troop-scout": { model: "anthropic/claude-haiku-4", thinking: "low" },
      "troop-worker": { model: "anthropic/claude-sonnet-4", thinking: "high" },
    });
    // Baked-in balanced defaults are unaffected by ignored legacy keys
    assert.equal(eff.config.maxConcurrency, 4);
    assert.equal(eff.config.autoApply, true);
    assert.equal(eff.config.verifierPolicy, "adaptive");
    assert.equal(eff.config.finalAdversarialReview, true);
    assert.equal(eff.config.proposalPolicy, "auto_admit");
    assert.equal(eff.config.maxBudgetUsd, undefined);

    // 26 retired keys + 1 thinking-only warning + 1 roleModels migration warning
    assert.equal(eff.warnings.length, RETIRED_PERSISTED_KEYS.size + 2);
    assert.ok(eff.warnings.some((w) => w.includes('Ignored retired config key "profile"')));
    assert.ok(eff.warnings.some((w) => w.includes('Ignored "roleModels.troop-verifier.thinking"')));
    assert.ok(eff.warnings.some((w) => w.includes('Migrated legacy "roleModels" to "models"')));

    // Re-saving rewrites the file cleanly in models-only format
    saveGlobalConfig(eff.globalConfig, opts);
    const reloaded = loadEffectiveConfig(opts);
    assert.deepEqual(reloaded.warnings, []);
    assert.deepEqual(reloaded.globalConfig, eff.globalConfig);
  });

  it("lets explicit models.<slot> take precedence over legacy roleModels in the same file", () => {
    const warnings: string[] = [];
    const validated = validatePersistedConfig(
      {
        models: { worker: "openai/gpt-5:xhigh" },
        roleModels: {
          "troop-worker": { model: "old/worker:low" },
          "troop-scout": { model: "anthropic/claude-haiku-4" },
        },
      },
      { warnings },
    );
    assert.deepEqual(validated, {
      models: {
        worker: "openai/gpt-5:xhigh",
        scout: "anthropic/claude-haiku-4",
      },
    });
    assert.equal(warnings.length, 1);
  });

  it("rejects unknown top-level keys, unknown model slots, and invalid model values", () => {
    assert.throws(
      () => validatePersistedConfig({ modles: { default: "openai/gpt-5" } }),
      /Unknown config key "modles"/,
    );
    assert.throws(
      () => validatePersistedConfig({ models: "openai/gpt-5" }),
      /Invalid "models": expected an object/,
    );
    assert.throws(
      () => validatePersistedConfig({ models: { planner: "openai/gpt-5" } }),
      /Unknown model slot "planner"/,
    );
    assert.throws(
      () => validatePersistedConfig({ models: { default: "" } }),
      /Invalid "models\.default"/,
    );
    assert.throws(
      () => validatePersistedConfig({ models: { worker: 42 } }),
      /Invalid "models\.worker"/,
    );
    assert.throws(
      () => validatePersistedConfig({ models: { scout: ":high" } }),
      /missing model name/,
    );
    assert.throws(
      () => validatePersistedConfig({ roleModels: "bad" }),
      /Invalid "roleModels": expected an object/,
    );
    assert.throws(
      () => validatePersistedConfig({ roleModels: { "troop-boss": { model: "x" } } }),
      /Invalid role "troop-boss"/,
    );
    assert.throws(
      () =>
        validatePersistedConfig({
          roleModels: { "troop-worker": "bad" },
        }),
      /Invalid "roleModels\.troop-worker": expected an object/,
    );
    assert.throws(
      () =>
        validatePersistedConfig({
          roleModels: { "troop-worker": { model: "" } },
        }),
      /Invalid "roleModels\.troop-worker\.model"/,
    );
    assert.throws(
      () =>
        validatePersistedConfig({
          roleModels: { "troop-worker": { model: "openai/gpt-5", thinking: "turbo" } },
        }),
      /Invalid "roleModels\.troop-worker\.thinking"/,
    );
    assert.throws(
      () =>
        validatePersistedConfig({
          roleModels: { "troop-worker": { model: "openai/gpt-5:high", thinking: "turbo" } },
        }),
      /Invalid "roleModels\.troop-worker\.thinking"/,
    );

    // Empty roleModels, shadowed entries, and redundant thinking all emit warnings cleanly
    const emptyRoleWarnings: string[] = [];
    assert.deepEqual(validatePersistedConfig({ roleModels: {} }, { warnings: emptyRoleWarnings }), {});
    assert.ok(emptyRoleWarnings.some((w) => w.includes('Ignored legacy "roleModels"')));

    const shadowedWarnings: string[] = [];
    assert.deepEqual(
      validatePersistedConfig(
        {
          models: { worker: "openai/gpt-5:high" },
          roleModels: { "troop-worker": { model: "old/model:low", thinking: "medium" } },
        },
        { warnings: shadowedWarnings },
      ),
      { models: { worker: "openai/gpt-5:high" } },
    );
    assert.ok(shadowedWarnings.some((w) => w.includes('Ignored separate "roleModels.troop-worker.thinking"')));
    assert.ok(shadowedWarnings.some((w) => w.includes('Ignored legacy "roleModels"')));
  });
});

describe("parseModelThinkingSpec & key mutation helpers", () => {
  it("parses provider/model[:thinking], inherit/none, preserves non-thinking colons, and rejects malformed specs", () => {
    assert.deepEqual(parseModelThinkingSpec("anthropic/claude-sonnet-4"), {
      model: "anthropic/claude-sonnet-4",
    });
    assert.deepEqual(parseModelThinkingSpec("openai/gpt-5:HIGH"), {
      model: "openai/gpt-5",
      thinking: "high",
    });
    assert.deepEqual(parseModelThinkingSpec("ollama/qwen2.5:32b"), {
      model: "ollama/qwen2.5:32b",
    });
    assert.deepEqual(parseModelThinkingSpec("ollama/qwen2.5:32b:medium"), {
      model: "ollama/qwen2.5:32b",
      thinking: "medium",
    });
    assert.deepEqual(parseModelThinkingSpec("inherit"), { clear: true });
    assert.deepEqual(parseModelThinkingSpec("NONE"), { clear: true });

    assert.throws(() => parseModelThinkingSpec("   "), /cannot be empty/);
    assert.throws(() => parseModelThinkingSpec(":high"), /missing model name/);
    assert.throws(() => parseModelThinkingSpec("inherit:high"), /cannot attach ":high" to "inherit"/);
    assert.throws(() => parseModelThinkingSpec("NONE:low"), /cannot attach ":low" to "NONE"/);
    assert.throws(() => parseModelThinkingSpec("openai/gpt-5 high"), /must not contain whitespace/);
    assert.throws(() => parseModelThinkingSpec("openai/gpt 5:high"), /must not contain whitespace/);

    for (const lvl of VALID_THINKING_LEVELS) {
      assert.equal(isValidThinkingLevel(lvl), true);
      assert.equal(isValidThinkingLevel(lvl.toUpperCase()), true);
    }
    assert.equal(isValidThinkingLevel("turbo"), false);
  });

  it("supports set/unset/get for model, default.model alias, and role keys", () => {
    assert.deepEqual([...CONFIGURABLE_KEYS], [
      "model",
      "scout.model",
      "worker.model",
      "worker.easy",
      "worker.medium",
      "worker.hard",
      "verifier.model",
      "advisor.model",
    ]);
    assert.deepEqual([...MODEL_SLOTS], [
      "default",
      "scout",
      "worker",
      "verifier",
      "advisor",
    ]);
    assert.equal(isConfigurableKey("model"), true);
    assert.equal(isConfigurableKey("advisor.model"), true);
    assert.equal(isConfigurableKey("default.model"), false);
    assert.equal(resolveConfigurableKey("default.model"), "model");
    assert.equal(resolveConfigurableKey("advisor"), "advisor.model");
    assert.equal(resolveConfigurableKey("worker.model"), "worker.model");
    assert.equal(resolveConfigurableKey("profile"), null);

    let cfg: PersistedTroopConfig = {};
    cfg = setPersistedConfigKey(cfg, "model", "anthropic/claude-sonnet-4:medium");
    assert.equal(getPersistedConfigValue(cfg, "model"), "anthropic/claude-sonnet-4:medium");
    assert.equal(
      getPersistedConfigValue(cfg, "default.model"),
      "anthropic/claude-sonnet-4:medium",
    );

    cfg = setPersistedConfigKey(cfg, "default.model", "openai/gpt-5:HIGH");
    assert.equal(getPersistedConfigValue(cfg, "model"), "openai/gpt-5:high");

    cfg = setPersistedConfigKey(cfg, "scout.model", "anthropic/claude-haiku-4");
    cfg = setPersistedConfigKey(cfg, "worker.model", "anthropic/claude-sonnet-4:high");
    cfg = setPersistedConfigKey(cfg, "verifier.model", "openai/gpt-5:xhigh");
    assert.deepEqual(cfg, {
      models: {
        default: "openai/gpt-5:high",
        scout: "anthropic/claude-haiku-4",
        worker: "anthropic/claude-sonnet-4:high",
        verifier: "openai/gpt-5:xhigh",
      },
    });

    // Clearing via inherit/none and unset
    cfg = setPersistedConfigKey(cfg, "scout.model", "inherit");
    cfg = setPersistedConfigKey(cfg, "worker.model", "none");
    cfg = unsetPersistedConfigKey(cfg, "verifier.model");
    cfg = unsetPersistedConfigKey(cfg, "default.model");
    assert.deepEqual(cfg, {});

    // Retired keys and unknown keys fail with clear hints
    assert.throws(
      () => setPersistedConfigKey({}, "profile", "fast"),
      /Config key "profile" was retired/,
    );
    assert.throws(
      () => setPersistedConfigKey({}, "maxConcurrency", "2"),
      /Config key "maxConcurrency" was retired/,
    );
    assert.throws(
      () => setPersistedConfigKey({}, "scout.thinking", "high"),
      /Config key "scout\.thinking" was retired/,
    );
    assert.throws(
      () => unsetPersistedConfigKey({}, "unknownKey"),
      /Unknown config key "unknownKey"/,
    );
  });
});

describe("resolveRunConfig balanced defaults & verifierPolicy resolution", () => {
  it("bakes balanced defaults into DEFAULT_RUN_CONFIG and resolveRunConfig()", () => {
    const bare = resolveRunConfig();
    assert.equal(DEFAULT_RUN_CONFIG.verifierPolicy, "adaptive");
    assert.equal(DEFAULT_RUN_CONFIG.finalAdversarialReview, true);
    assert.equal(DEFAULT_RUN_CONFIG.requireFreshVerifier, true);
    assert.equal(DEFAULT_RUN_CONFIG.proposalPolicy, "auto_admit");
    assert.equal(DEFAULT_RUN_CONFIG.maxAutoRemediations, 5);
    assert.equal(DEFAULT_RUN_CONFIG.maxAutoAmendments, 3);
    assert.equal(DEFAULT_RUN_CONFIG.maxConcurrency, 4);
    assert.equal(DEFAULT_RUN_CONFIG.autoApply, true);
    assert.equal(DEFAULT_RUN_CONFIG.maxBudgetUsd, undefined);
    assert.deepEqual(DEFAULT_RUN_CONFIG.scoutToolBudget, { soft: 20, hard: 25 });
    assert.deepEqual(DEFAULT_RUN_CONFIG.verifierToolBudget, { soft: 20, hard: 25 });

    assert.equal(bare.verifierPolicy, "adaptive");
    assert.equal(bare.finalAdversarialReview, true);
    assert.equal(bare.requireFreshVerifier, true);
    assert.equal(bare.proposalPolicy, "auto_admit");
    assert.deepEqual(bare.scoutToolBudget, { soft: 20, hard: 25 });
    assert.deepEqual(bare.verifierToolBudget, { soft: 20, hard: 25 });

    // Legacy requireFreshVerifier: false coerces both per-task & final review off
    const legacyOff = resolveRunConfig({ requireFreshVerifier: false });
    assert.equal(legacyOff.verifierPolicy, "off");
    assert.equal(legacyOff.requireFreshVerifier, false);
    assert.equal(legacyOff.finalAdversarialReview, false);

    // Spreading a resolved config with requireFreshVerifier: false also coerces off
    const spreadOff = resolveRunConfig({ ...bare, requireFreshVerifier: false });
    assert.equal(spreadOff.verifierPolicy, "off");
    assert.equal(spreadOff.requireFreshVerifier, false);
    assert.equal(spreadOff.finalAdversarialReview, false);

    // Explicit verifierPolicy: "off" defaults finalAdversarialReview to false
    const policyOff = resolveRunConfig({ verifierPolicy: "off" });
    assert.equal(policyOff.verifierPolicy, "off");
    assert.equal(policyOff.requireFreshVerifier, false);
    assert.equal(policyOff.finalAdversarialReview, false);

    // Explicit verifierPolicy: "off" + finalAdversarialReview: true is preserved on re-resolve
    const offButFinalOn = resolveRunConfig({
      verifierPolicy: "off",
      finalAdversarialReview: true,
    });
    assert.equal(offButFinalOn.verifierPolicy, "off");
    assert.equal(offButFinalOn.requireFreshVerifier, false);
    assert.equal(offButFinalOn.finalAdversarialReview, true);
    assert.equal(resolveRunConfig(offButFinalOn).finalAdversarialReview, true);

    // Validation errors
    assert.throws(
      () => resolveRunConfig({ verifierPolicy: "nope" as never }),
      /Invalid verifierPolicy/,
    );
    assert.throws(
      () =>
        resolveRunConfig({
          verifierPolicy: "nope" as never,
          requireFreshVerifier: false,
        }),
      /Invalid verifierPolicy/,
    );
    assert.throws(
      () => resolveRunConfig({ finalAdversarialReview: "yes" as never }),
      /Invalid finalAdversarialReview/,
    );
    assert.throws(
      () => resolveRunConfig({ complexityModels: { huge: { model: "x" } } as never }),
      /Invalid complexity "huge"/,
    );
  });

  it("merges internal complexityModels over roleModels['troop-worker'] in resolveWorkerModelForTask", () => {
    const cfg = resolveRunConfig({
      roleModels: {
        "troop-worker": { model: "openai/gpt-5", thinking: "medium" },
      },
      complexityModels: {
        low: { model: "anthropic/claude-haiku-4" },
        medium: { thinking: "high" },
        high: { model: "anthropic/claude-opus-4", thinking: "xhigh" },
      },
    });
    assert.deepEqual(resolveWorkerModelForTask(cfg, { complexity: "low" }), {
      model: "anthropic/claude-haiku-4",
      thinking: "medium",
    });
    assert.deepEqual(resolveWorkerModelForTask(cfg, { complexity: "medium" }), {
      model: "openai/gpt-5",
      thinking: "high",
    });
    assert.deepEqual(resolveWorkerModelForTask(cfg, { complexity: "high" }), {
      model: "anthropic/claude-opus-4",
      thinking: "xhigh",
    });
    assert.deepEqual(resolveWorkerModelForTask(cfg, {}), {
      model: "openai/gpt-5",
      thinking: "medium",
    });
  });
});

describe("detectSuggestedFinalVerifyCommands", () => {
  it("detects package.json (npm/pnpm/yarn/bun), Cargo.toml, go.mod, pyproject.toml, and Makefile", () => {
    const npmRepo = makeTempDir("npm-");
    fs.writeFileSync(
      path.join(npmRepo, "package.json"),
      JSON.stringify({
        scripts: {
          typecheck: "tsc --noEmit",
          lint: "eslint .",
          test: "node --test",
        },
      }),
    );
    assert.deepEqual(detectSuggestedFinalVerifyCommands(npmRepo), [
      "npm run typecheck",
      "npm run lint",
      "npm test",
    ]);

    const pnpmRepo = makeTempDir("pnpm-");
    fs.writeFileSync(path.join(pnpmRepo, "pnpm-lock.yaml"), "lockfileVersion: 9\n");
    fs.writeFileSync(
      path.join(pnpmRepo, "package.json"),
      JSON.stringify({ scripts: { test: "vitest run" } }),
    );
    assert.deepEqual(detectSuggestedFinalVerifyCommands(pnpmRepo), ["pnpm test"]);

    const goRepo = makeTempDir("go-");
    fs.writeFileSync(path.join(goRepo, "go.mod"), "module example.com/app\n");
    assert.deepEqual(detectSuggestedFinalVerifyCommands(goRepo), ["go test ./..."]);

    const rustRepo = makeTempDir("rust-");
    fs.writeFileSync(path.join(rustRepo, "Cargo.toml"), "[package]\nname = \"app\"\n");
    assert.deepEqual(detectSuggestedFinalVerifyCommands(rustRepo), ["cargo test"]);

    const pyRepo = makeTempDir("py-");
    fs.writeFileSync(
      path.join(pyRepo, "pyproject.toml"),
      "[tool.pytest.ini_options]\n",
    );
    assert.deepEqual(detectSuggestedFinalVerifyCommands(pyRepo), [
      "python -m pytest",
    ]);

    const makeRepo = makeTempDir("make-");
    fs.writeFileSync(path.join(makeRepo, "Makefile"), "test:\n\techo ok\n");
    assert.deepEqual(detectSuggestedFinalVerifyCommands(makeRepo), ["make test"]);

    const emptyRepo = makeTempDir("empty-");
    assert.deepEqual(detectSuggestedFinalVerifyCommands(emptyRepo), []);

    assert.deepEqual(detectSuggestedVerifyCommands(npmRepo), {
      perMerge: ["npm run typecheck", "npm run lint"],
      final: ["npm run typecheck", "npm run lint", "npm test"],
    });
    assert.deepEqual(detectSuggestedVerifyCommands(pnpmRepo), {
      perMerge: [],
      final: ["pnpm test"],
    });
  });
});

describe("hierarchical worker tier config & strict no-thinking-on-inherit validation", () => {
  it("supports string or tiered worker config with graceful inheritance and canonical JSON collapsing", () => {
    const fakeHome = makeTempDir("tiered-");
    const opts: UserConfigOptions = { homeDir: fakeHome, env: {} };

    let cfg: PersistedTroopConfig = {};
    cfg = setPersistedConfigKey(cfg, "scout.model", "anthropic/claude-haiku-4");
    cfg = setPersistedConfigKey(cfg, "worker.model", "anthropic/claude-sonnet-4:medium");
    assert.deepEqual(cfg, {
      models: {
        scout: "anthropic/claude-haiku-4",
        worker: "anthropic/claude-sonnet-4:medium",
      },
    });

    // Adding a tier promotes worker string -> object with default
    cfg = setPersistedConfigKey(cfg, "worker.easy", "anthropic/claude-haiku-4");
    cfg = setPersistedConfigKey(cfg, "worker.hard", "anthropic/claude-opus-4:high");
    assert.deepEqual(cfg, {
      models: {
        scout: "anthropic/claude-haiku-4",
        worker: {
          default: "anthropic/claude-sonnet-4:medium",
          easy: "anthropic/claude-haiku-4",
          hard: "anthropic/claude-opus-4:high",
        },
      },
    });
    assert.equal(getPersistedConfigValue(cfg, "worker.easy"), "anthropic/claude-haiku-4");
    assert.equal(getPersistedConfigValue(cfg, "worker.medium"), undefined);
    assert.equal(getPersistedConfigValue(cfg, "worker.hard"), "anthropic/claude-opus-4:high");

    saveGlobalConfig(cfg, opts);
    const eff = loadEffectiveConfig(opts);
    assert.deepEqual(eff.config.roleModels, {
      "troop-scout": { model: "anthropic/claude-haiku-4" },
      "troop-worker": { model: "anthropic/claude-sonnet-4", thinking: "medium" },
    });
    assert.deepEqual(eff.config.workerTierModels, {
      easy: { model: "anthropic/claude-haiku-4" },
      hard: { model: "anthropic/claude-opus-4", thinking: "high" },
    });
    assert.equal(eff.sources["worker.easy"], "global");
    assert.equal(eff.sources["worker.medium"], "default");
    assert.equal(eff.sources["worker.hard"], "global");

    // Resolve worker tier models without worker.default -> unset tiers inherit session
    const partialTiered = resolveWorkerTierModels({
      worker: { easy: "anthropic/claude-haiku-4" },
    });
    assert.deepEqual(partialTiered, {
      easy: { model: "anthropic/claude-haiku-4" },
    });
    assert.equal(resolveRoleModels({ worker: { easy: "anthropic/claude-haiku-4" } }), undefined);

    // Unsetting all tiers collapses { default: "..." } back to a plain string
    cfg = unsetPersistedConfigKey(cfg, "worker.easy");
    cfg = unsetPersistedConfigKey(cfg, "worker.hard");
    assert.deepEqual(cfg, {
      models: {
        scout: "anthropic/claude-haiku-4",
        worker: "anthropic/claude-sonnet-4:medium",
      },
    });
  });

  it("strictly rejects standalone :thinking without an explicit model on all slots and tiers", () => {
    for (const badSpec of [":low", ":medium", ":high", ":xhigh", ":off", "inherit:high", "none:low"]) {
      assert.throws(() => validatePersistedConfig({ models: { default: badSpec } }));
      assert.throws(() => validatePersistedConfig({ models: { scout: badSpec } }));
      assert.throws(() => validatePersistedConfig({ models: { verifier: badSpec } }));
      assert.throws(() => validatePersistedConfig({ models: { worker: badSpec } }));
      assert.throws(() =>
        validatePersistedConfig({ models: { worker: { easy: badSpec } } }),
      );
      assert.throws(() =>
        validatePersistedConfig({ models: { worker: { medium: badSpec } } }),
      );
      assert.throws(() =>
        validatePersistedConfig({ models: { worker: { hard: badSpec } } }),
      );
    }

    assert.throws(
      () => validatePersistedConfig({ models: { worker: { turbo: "openai/gpt-5" } } }),
      /Unknown worker tier "turbo"/,
    );
    assert.throws(
      () => resolveRunConfig({ workerTierModels: { hard: { thinking: "high" } } }),
      /thinking requires an explicit model override/,
    );
  });
});

describe("unified /troop models SettingsList overlay UI", () => {
  it("renders slots, hides [r reasoning] on inherited/non-reasoning slots, supports 1-keypress reasoning, Backspace inherit, and Reset all", async () => {
    const fakeHome = makeTempDir("models-ui-");
    const opts: UserConfigOptions = { homeDir: fakeHome, env: {} };
    let closed = false;
    let renderCount = 0;

    const overlay = new TroopModelsOverlayComponent({
      availableModels: [
        { id: "anthropic/claude-haiku-4", reasoning: false },
        { id: "anthropic/claude-opus-4", reasoning: true },
      ],
      sessionModel: "anthropic/claude-sonnet-4",
      userConfigOpts: opts,
      onRequestRender: () => {
        renderCount++;
      },
      onClose: () => {
        closed = true;
      },
    });

    // Initial render: all slots inherit session model, [r reasoning] must NOT appear
    const initialRender = overlay.render(100).join("\n");
    assert.match(initialRender, /Default \(all roles\)/);
    assert.match(initialRender, /Scout/);
    assert.match(initialRender, /Verifier/);
    assert.match(initialRender, /Workers \(default\)/);
    assert.match(initialRender, /Easy/);
    assert.match(initialRender, /Medium/);
    assert.match(initialRender, /Hard/);
    assert.match(initialRender, /Advisor \(off by default\)/);
    assert.match(initialRender, /\boff\b/);
    assert.match(initialRender, /inherit \(anthropic\/claude-sonnet-4\)/);
    assert.doesNotMatch(initialRender, /\[r reasoning\]/);
    assert.equal(overlay.canEditReasoningForSelectedSlot(), false);

    // Pressing 'r' on inherited slot is a no-op (never opens reasoning picker)
    overlay.handleInput("r");
    assert.doesNotMatch(overlay.render(100).join("\n"), /Reasoning for/);

    // Move down to Scout (row 1, after Default (all roles) at row 0) -> pick non-reasoning haiku (item index 2: Inherit, Custom, haiku)
    overlay.handleInput("\x1b[B"); // Scout
    overlay.handleInput("\r");
    overlay.handleInput("\x1b[B"); // Custom
    overlay.handleInput("\x1b[B"); // haiku (reasoning: false)
    overlay.handleInput("\r");
    // Non-reasoning model saves immediately without reasoning prompt!
    assert.equal(loadGlobalConfig(opts).models?.scout, "anthropic/claude-haiku-4");
    assert.doesNotMatch(overlay.render(100).join("\n"), /Reasoning for/);
    assert.doesNotMatch(overlay.render(100).join("\n"), /\[r reasoning\]/);

    // Move down to Verifier (row 2) -> select reasoning-capable opus -> 1-keypress 'h' for high
    overlay.handleInput("\x1b[B"); // Verifier
    overlay.handleInput("\r");
    overlay.handleInput("\x1b[B"); // Custom
    overlay.handleInput("\x1b[B"); // haiku
    overlay.handleInput("\x1b[B"); // opus (reasoning: true)
    overlay.handleInput("\r");
    assert.match(overlay.render(100).join("\n"), /Reasoning for Verifier/);
    overlay.handleInput("h"); // 1-keypress high
    assert.equal(loadGlobalConfig(opts).models?.verifier, "anthropic/claude-opus-4:high");
    assert.equal(overlay.canEditReasoningForSelectedSlot(), true);
    assert.match(overlay.render(100).join("\n"), /\[r reasoning\]/);

    // Pressing 'r' on explicitly overridden reasoning slot changes reasoning via 1-keypress 'x'
    overlay.handleInput("r");
    assert.match(overlay.render(100).join("\n"), /Reasoning for Verifier/);
    overlay.handleInput("x");
    assert.equal(loadGlobalConfig(opts).models?.verifier, "anthropic/claude-opus-4:xhigh");

    // Backspace resets Verifier (both model & reasoning) back to inherit
    overlay.handleInput("\x7f");
    assert.equal(loadGlobalConfig(opts).models?.verifier, undefined);
    assert.equal(overlay.canEditReasoningForSelectedSlot(), false);

    // Move to Workers (default) -> set opus:medium, then verify Easy shows `inherit → Workers (...)`
    overlay.handleInput("\x1b[B"); // Workers (default)
    overlay.handleInput("\r");
    overlay.handleInput("\x1b[B");
    overlay.handleInput("\x1b[B");
    overlay.handleInput("\x1b[B"); // opus
    overlay.handleInput("\r");
    overlay.handleInput("m");
    assert.match(
      overlay.render(100).join("\n"),
      /inherit → Workers \(anthropic\/claude-opus-4:medium\)/,
    );

    // Navigate to Reset all to inherit (5 rows down: Easy, Medium, Hard, Advisor, Reset)
    overlay.handleInput("\x1b[B");
    overlay.handleInput("\x1b[B");
    overlay.handleInput("\x1b[B");
    overlay.handleInput("\x1b[B");
    overlay.handleInput("\x1b[B");
    overlay.handleInput("\r");
    assert.deepEqual(loadGlobalConfig(opts), {});

    // Esc closes overlay
    overlay.handleInput("\x1b");
    assert.equal(closed, true);
    assert.ok(renderCount > 0);
  });

  it("opens via ctx.ui.custom({ overlay: true }) when in tui mode", async () => {
    const fakeHome = makeTempDir("models-custom-");
    const opts: UserConfigOptions = { homeDir: fakeHome, env: {} };
    let usedOverlay = false;

    const fakeCtx = {
      mode: "tui",
      hasUI: true,
      model: { provider: "anthropic", id: "claude-sonnet-4" },
      modelRegistry: {
        getAvailable: () => [
          { provider: "anthropic", id: "claude-haiku-4", reasoning: false },
        ],
      },
      ui: {
        custom: async (
          factory: (
            tui: { requestRender: () => void },
            theme: Record<string, unknown>,
            kb: unknown,
            done: (v: void) => void,
          ) => TroopModelsOverlayComponent,
          customOpts?: { overlay?: boolean },
        ) => {
          usedOverlay = customOpts?.overlay === true;
          let resolved = false;
          const comp = factory(
            { requestRender: () => {} },
            {},
            {},
            () => {
              resolved = true;
            },
          );
          comp.handleInput("\x1b");
          assert.equal(resolved, true);
        },
        select: async () => {
          throw new Error("should not use select fallback in tui mode");
        },
        notify: () => {},
      },
    } as never;

    await runModelsOverlay(fakeCtx, opts);
    assert.equal(usedOverlay, true);
  });

  it("adjusts mouse y offsets for bordered box chrome, ignores out-of-bounds clicks, and cancels fallback reasoning without saving", async () => {
    const fakeHome = makeTempDir("models-mouse-");
    const opts: UserConfigOptions = { homeDir: fakeHome, env: {} };

    const overlay = new TroopModelsOverlayComponent({
      availableModels: [
        { id: "anthropic/claude-haiku-4", reasoning: false },
        { id: "anthropic/claude-opus-4", reasoning: true },
      ],
      sessionModel: "anthropic/claude-sonnet-4",
      userConfigOpts: opts,
      onClose: () => {},
    });

    // Clicking top border (y=0), subtitle (y=1), divider (y=2), or footer/bottom border (y=14..16) must NOT handle or open picker
    for (const y of [0, 1, 2, 14, 15, 16]) {
      assert.equal(
        overlay.handleMouse({ type: "click", button: "left", x: 5, y } as never),
        undefined,
        `expected click at y=${y} to be ignored`,
      );
    }
    assert.doesNotMatch(overlay.render(100).join("\n"), /Select model for/);

    // Clicking y=4 (second slot row after 3-line top chrome + Default row at y=3) selects Scout (index 1) and opens model picker
    overlay.handleMouse({ type: "press", button: "left", x: 5, y: 4 } as never);
    const clickRes = overlay.handleMouse({
      type: "click",
      button: "left",
      x: 5,
      y: 4,
    } as never);
    assert.equal(clickRes?.handled, true);
    assert.equal(overlay.getSelectedSlot().id, "scout.model");
    assert.match(overlay.render(100).join("\n"), /Select model for Scout/);

    // Inside model_picker (5 header rows: top border + subtitle + divider + title + filter bar), y=3/y=4 are out of bounds and y=7 (5+2) selects haiku
    assert.equal(
      overlay.handleMouse({ type: "click", button: "left", x: 5, y: 3 } as never),
      undefined,
    );
    assert.equal(
      overlay.handleMouse({ type: "click", button: "left", x: 5, y: 4 } as never),
      undefined,
    );
    overlay.handleMouse({ type: "press", button: "left", x: 5, y: 7 } as never);
    overlay.handleMouse({ type: "click", button: "left", x: 5, y: 7 } as never);
    assert.equal(loadGlobalConfig(opts).models?.scout, "anthropic/claude-haiku-4");

    // Fallback select wizard: cancelling reasoning select (undefined) must NOT save the model
    const fallbackSelects: Array<string | undefined> = [
      "Verifier model: inherit session",
      "anthropic/claude-opus-4",
      undefined, // Esc/cancel on reasoning prompt
      "Done",
    ];
    let selIdx = 0;
    const fallbackCtx = {
      mode: "rpc",
      hasUI: true,
      modelRegistry: {
        getAvailable: () => [
          { provider: "anthropic", id: "claude-opus-4", reasoning: true },
        ],
      },
      ui: {
        select: async () => fallbackSelects[selIdx++],
        input: async () => undefined,
        confirm: async () => false,
        notify: () => {},
      },
    } as never;

    await runModelsOverlay(fallbackCtx, opts);
    assert.equal(loadGlobalConfig(opts).models?.verifier, undefined);
  });

  it("renders a full-width bordered modal box with exact width clamping, no duplicate SettingsList hint, Space picker entry, and updated /troop models warning", () => {
    const fakeHome = makeTempDir("models-box-");
    const opts: UserConfigOptions = { homeDir: fakeHome, env: {} };

    const overlay = new TroopModelsOverlayComponent({
      availableModels: [
        { id: "anthropic/claude-haiku-4", reasoning: false },
        { id: "anthropic/claude-opus-4", reasoning: true },
      ],
      sessionModel: "anthropic/claude-sonnet-4",
      userConfigOpts: opts,
      theme: {
        fg: (_token, text) => `\x1b[36m${text}\x1b[0m`,
        bold: (text) => `\x1b[1m${text}\x1b[22m`,
      },
      onClose: () => {},
    });

    const assertBoxGeometry = (lines: string[], width: number) => {
      assert.ok(lines.length >= 6);
      assert.match(lines[0]!, /┌─ .*pi-troop Models.*─+┐/);
      assert.match(lines[lines.length - 1]!, /└─+┘/);
      for (const line of lines) {
        assert.equal(
          visibleWidth(line),
          width,
          `Expected exact visible width ${width}, got ${visibleWidth(line)}: ${JSON.stringify(line)}`,
        );
      }
    };

    // Main view across multiple widths: exact width clamping + no duplicate SettingsList built-in hint
    for (const width of [40, 72, 100]) {
      const mainLines = overlay.render(width);
      assertBoxGeometry(mainLines, width);
      const joined = mainLines.join("\n");
      assert.doesNotMatch(joined, /enter\/space to change/i);
      assert.doesNotMatch(joined, /escape\/ctrl\+c to cancel/i);
      assert.match(joined, /\[Enter\/Space select\]/);
      if (width >= 72) {
        assert.match(joined, /\[Esc close\]/);
      }
    }

    // Pressing Space on main view (row 0 = Default (all roles)) opens model picker just like Enter
    overlay.handleInput(" ");
    const pickerLines = overlay.render(80);
    assertBoxGeometry(pickerLines, 80);
    assert.match(pickerLines.join("\n"), /Select model for Default \(all roles\)/);
    assert.match(pickerLines.join("\n"), /Filter:/);

    // Navigate to Custom input and verify bordered geometry there too
    overlay.handleInput("\x1b[B"); // Custom provider/model...
    overlay.handleInput("\r");
    const customLines = overlay.render(80);
    assertBoxGeometry(customLines, 80);
    assert.match(customLines.join("\n"), /Custom model for Default \(all roles\)/);

    // Back out, open picker again, pick reasoning-capable opus, verify reasoning picker box
    overlay.handleInput("\x1b");
    overlay.handleInput(" ");
    overlay.handleInput("\x1b[B"); // Custom
    overlay.handleInput("\x1b[B"); // haiku
    overlay.handleInput("\x1b[B"); // opus
    overlay.handleInput("\r");
    const reasoningLines = overlay.render(80);
    assertBoxGeometry(reasoningLines, 80);
    assert.match(reasoningLines.join("\n"), /Reasoning for Default \(all roles\)/);

    // loadEffectiveConfigWithWarnings references /troop models (not removed /troop configure show)
    const cfgPath = resolveGlobalConfigPath(opts);
    fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
    fs.writeFileSync(cfgPath, JSON.stringify({ profile: "fast" }), "utf8");
    const notices: string[] = [];
    const fakeCtx = {
      ui: {
        notify: (msg: string) => notices.push(msg),
      },
    } as never;
    loadEffectiveConfigWithWarnings(fakeCtx, opts);
    assert.equal(notices.length, 1);
    assert.match(notices[0]!, /run \/troop models for details/);
    assert.doesNotMatch(notices[0]!, /\/troop configure show/);
  });
});
