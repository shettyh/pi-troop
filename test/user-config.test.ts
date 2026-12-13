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
  getPersistedConfigValue,
  isConfigurableKey,
  isValidThinkingLevel,
  loadEffectiveConfig,
  loadGlobalConfig,
  parseModelThinkingSpec,
  resolveConfigurableKey,
  resolveGlobalConfigPath,
  resolveRoleModels,
  saveGlobalConfig,
  setPersistedConfigKey,
  unsetPersistedConfigKey,
  validatePersistedConfig,
  type PersistedTroopConfig,
  type UserConfigOptions,
} from "../src/user-config.ts";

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
      "verifier.model": "default",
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
    assert.deepEqual(eff.sources, {
      model: "global",
      "scout.model": "global",
      "worker.model": "default",
      "verifier.model": "global",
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
      "verifier.model",
    ]);
    assert.deepEqual([...MODEL_SLOTS], ["default", "scout", "worker", "verifier"]);
    assert.equal(isConfigurableKey("model"), true);
    assert.equal(isConfigurableKey("default.model"), false);
    assert.equal(resolveConfigurableKey("default.model"), "model");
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
    assert.equal(DEFAULT_RUN_CONFIG.maxAutoRemediations, 2);
    assert.equal(DEFAULT_RUN_CONFIG.maxAutoAmendments, 1);
    assert.equal(DEFAULT_RUN_CONFIG.maxConcurrency, 4);
    assert.equal(DEFAULT_RUN_CONFIG.autoApply, true);
    assert.equal(DEFAULT_RUN_CONFIG.maxBudgetUsd, undefined);

    assert.equal(bare.verifierPolicy, "adaptive");
    assert.equal(bare.finalAdversarialReview, true);
    assert.equal(bare.requireFreshVerifier, true);
    assert.equal(bare.proposalPolicy, "auto_admit");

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
  });
});
