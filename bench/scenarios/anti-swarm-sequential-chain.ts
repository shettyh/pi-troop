import type { DogfoodScenario } from "../types.ts";

const PACKAGE_JSON = `{
  "name": "anti-swarm-sequential-chain",
  "version": "0.1.0",
  "type": "module",
  "scripts": {
    "test": "node --test test/*.test.ts"
  }
}
`;

const BASELINE_ENV_PARSER_TS = `export interface ParsedEnv {
  host: string;
  port: number;
  timeoutMs: number;
  debug: boolean;
}

export function parseEnv(env: Record<string, string | undefined>): ParsedEnv {
  const host = env.APP_HOST?.trim() || "127.0.0.1";
  const rawPort = env.APP_PORT ?? "8080";
  const port = Number(rawPort);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new Error(\`Invalid APP_PORT: \${rawPort}\`);
  }
  const rawTimeout = env.APP_TIMEOUT_MS ?? "5000";
  const timeoutMs = Number(rawTimeout);
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error(\`Invalid APP_TIMEOUT_MS: \${rawTimeout}\`);
  }
  const debug = env.APP_DEBUG === "true" || env.APP_DEBUG === "1";
  return { host, port, timeoutMs, debug };
}
`;

const BASELINE_CONFIG_LOADER_TS = `import { parseEnv, type ParsedEnv } from "./env-parser.ts";

export interface AppConfig extends ParsedEnv {
  baseUrl: string;
}

export function loadConfig(env: Record<string, string | undefined>): AppConfig {
  const parsed = parseEnv(env);
  return {
    ...parsed,
    baseUrl: \`http://\${parsed.host}:\${parsed.port}\`,
  };
}
`;

const BASELINE_INDEX_TS = `export { parseEnv, type ParsedEnv } from "./env-parser.ts";
export { loadConfig, type AppConfig } from "./config-loader.ts";
`;

const BASELINE_TEST_TS = `import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { loadConfig } from "../src/config-loader.ts";

describe("loadConfig baseline", () => {
  it("loads defaults when env is empty", () => {
    const cfg = loadConfig({});
    assert.equal(cfg.host, "127.0.0.1");
    assert.equal(cfg.port, 8080);
    assert.equal(cfg.timeoutMs, 5000);
    assert.equal(cfg.debug, false);
    assert.equal(cfg.baseUrl, "http://127.0.0.1:8080");
  });
});
`;

const FIXED_ENV_PARSER_TS = `export interface ParsedEnv {
  host: string;
  port: number;
  timeoutMs: number;
  debug: boolean;
  warnings: string[];
}

export function parseDurationMs(raw: string, fieldName: string): number {
  const trimmed = raw.trim();
  const match = /^(\\d+(?:\\.\\d+)?)(ms|s|m)?$/i.exec(trimmed);
  if (!match) {
    throw new Error(\`Invalid \${fieldName}: \${raw}\`);
  }
  const value = Number(match[1]);
  const unit = (match[2] ?? "ms").toLowerCase();
  const multiplier = unit === "m" ? 60_000 : unit === "s" ? 1_000 : 1;
  const ms = Math.round(value * multiplier);
  if (!Number.isFinite(ms) || ms <= 0) {
    throw new Error(\`Invalid \${fieldName}: \${raw}\`);
  }
  return ms;
}

export function parseEnv(env: Record<string, string | undefined>): ParsedEnv {
  const warnings: string[] = [];
  const host = env.APP_HOST?.trim() || "127.0.0.1";
  const rawPort = env.APP_PORT ?? "8080";
  const port = Number(rawPort);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new Error(\`Invalid APP_PORT: \${rawPort}\`);
  }

  let timeoutMs: number;
  if (env.APP_TIMEOUT !== undefined && env.APP_TIMEOUT.trim() !== "") {
    timeoutMs = parseDurationMs(env.APP_TIMEOUT, "APP_TIMEOUT");
    if (env.APP_TIMEOUT_MS !== undefined) {
      warnings.push("Both APP_TIMEOUT and deprecated APP_TIMEOUT_MS are set; using APP_TIMEOUT");
    }
  } else if (env.APP_TIMEOUT_MS !== undefined && env.APP_TIMEOUT_MS.trim() !== "") {
    timeoutMs = parseDurationMs(env.APP_TIMEOUT_MS, "APP_TIMEOUT_MS");
    warnings.push("APP_TIMEOUT_MS is deprecated; migrate to APP_TIMEOUT");
  } else {
    timeoutMs = 5000;
  }

  const rawDebug = (env.APP_DEBUG ?? "").trim().toLowerCase();
  const debug = rawDebug === "true" || rawDebug === "1" || rawDebug === "yes";

  return { host, port, timeoutMs, debug, warnings };
}
`;

const FIXED_CONFIG_LOADER_TS = `import { parseEnv, type ParsedEnv } from "./env-parser.ts";

export interface AppConfig extends ParsedEnv {
  baseUrl: string;
  strictMode: boolean;
}

export interface LoadConfigOptions {
  strict?: boolean;
}

export function loadConfig(
  env: Record<string, string | undefined>,
  options: LoadConfigOptions = {},
): AppConfig {
  const parsed = parseEnv(env);
  const strictMode = options.strict === true;
  if (strictMode && parsed.warnings.length > 0) {
    throw new Error(\`Strict config mode rejected warnings: \${parsed.warnings.join("; ")}\`);
  }
  return {
    ...parsed,
    baseUrl: \`http://\${parsed.host}:\${parsed.port}\`,
    strictMode,
  };
}
`;

const FIXED_INDEX_TS = `export { parseDurationMs, parseEnv, type ParsedEnv } from "./env-parser.ts";
export {
  loadConfig,
  type AppConfig,
  type LoadConfigOptions,
} from "./config-loader.ts";
`;

const FIXED_TEST_TS = `import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { loadConfig, parseDurationMs } from "../src/index.ts";

describe("loadConfig", () => {
  it("loads defaults when env is empty", () => {
    const cfg = loadConfig({});
    assert.equal(cfg.host, "127.0.0.1");
    assert.equal(cfg.port, 8080);
    assert.equal(cfg.timeoutMs, 5000);
    assert.equal(cfg.debug, false);
    assert.equal(cfg.baseUrl, "http://127.0.0.1:8080");
    assert.deepEqual(cfg.warnings, []);
    assert.equal(cfg.strictMode, false);
  });

  it("parses duration suffixes and emits deprecation warnings", () => {
    assert.equal(parseDurationMs("30s", "APP_TIMEOUT"), 30_000);
    assert.equal(parseDurationMs("2m", "APP_TIMEOUT"), 120_000);

    const cfg = loadConfig({ APP_TIMEOUT: "15s", APP_DEBUG: "YES" });
    assert.equal(cfg.timeoutMs, 15_000);
    assert.equal(cfg.debug, true);
    assert.deepEqual(cfg.warnings, []);

    const dep = loadConfig({ APP_TIMEOUT_MS: "2500" });
    assert.equal(dep.timeoutMs, 2500);
    assert.equal(dep.warnings.length, 1);
    assert.throws(() => loadConfig({ APP_TIMEOUT_MS: "2500" }, { strict: true }));
  });
});
`;

const ACCEPTANCE_TEST_TS = `import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { loadConfig, parseDurationMs, parseEnv } from "../src/index.ts";

describe("hidden acceptance: duration env parsing and strict config loading", () => {
  it("supports ms, s, m, and unitless durations in APP_TIMEOUT", () => {
    assert.equal(parseDurationMs("500ms", "APP_TIMEOUT"), 500);
    assert.equal(parseDurationMs("1.5s", "APP_TIMEOUT"), 1500);
    assert.equal(parseDurationMs("2m", "APP_TIMEOUT"), 120_000);
    assert.equal(parseDurationMs("750", "APP_TIMEOUT"), 750);
    assert.throws(() => parseDurationMs("0s", "APP_TIMEOUT"));
    assert.throws(() => parseDurationMs("abc", "APP_TIMEOUT"));
  });

  it("prefers APP_TIMEOUT over deprecated APP_TIMEOUT_MS and records warnings", () => {
    const both = parseEnv({ APP_TIMEOUT: "10s", APP_TIMEOUT_MS: "2000" });
    assert.equal(both.timeoutMs, 10_000);
    assert.equal(both.warnings.length, 1);

    const legacy = parseEnv({ APP_TIMEOUT_MS: "3000" });
    assert.equal(legacy.timeoutMs, 3000);
    assert.equal(legacy.warnings.length, 1);
  });

  it("enforces strict mode in loadConfig when warnings are present", () => {
    const ok = loadConfig({ APP_TIMEOUT: "10s" }, { strict: true });
    assert.equal(ok.timeoutMs, 10_000);
    assert.equal(ok.strictMode, true);

    assert.throws(() => loadConfig({ APP_TIMEOUT_MS: "3000" }, { strict: true }));
  });

  it("accepts case-insensitive true/1/yes for APP_DEBUG", () => {
    assert.equal(loadConfig({ APP_DEBUG: "True" }).debug, true);
    assert.equal(loadConfig({ APP_DEBUG: "yes" }).debug, true);
    assert.equal(loadConfig({ APP_DEBUG: "false" }).debug, false);
  });
});
`;

export const antiSwarmSequentialChainScenario: DogfoodScenario = {
  id: "anti-swarm-sequential-chain",
  title: "Tightly Sequential Config Env Duration Upgrade (Anti-Swarm Trap)",
  description:
    "Tightly coupled 2-file sequential upgrade where config-loader directly depends on env-parser's new warning diagnostics; zero parallel workstreams so scout must set swarmRecommendation.recommended=false.",
  category: "anti_swarm",
  expectedSwarmRecommended: false,
  expectedContractSymbols: ["parseDurationMs", "parseEnv", "loadConfig", "LoadConfigOptions"],
  goal: [
    "Upgrade the small 2-file env config loader (src/env-parser.ts, src/config-loader.ts, src/index.ts, test/config.test.ts):",
    "1. Export `parseDurationMs(raw, fieldName)` supporting positive `ms`, `s`, `m`, and unitless millisecond values (e.g. `500ms`, `1.5s`, `2m`, `750`), rejecting <= 0 or malformed strings.",
    "2. Update `parseEnv` to support `APP_TIMEOUT` (preferred) with fallback to deprecated `APP_TIMEOUT_MS`, return `warnings: string[]` when `APP_TIMEOUT_MS` is used (or both are set), and treat case-insensitive `true`/`1`/`yes` as `debug: true`.",
    "3. Update `loadConfig(env, options?: LoadConfigOptions)` to expose `strictMode: boolean` and throw if `options.strict === true` and `parsed.warnings.length > 0`.",
    "4. Re-export `parseDurationMs` and `LoadConfigOptions` from `src/index.ts` and update tests.",
  ].join("\n"),
  files: {
    "package.json": PACKAGE_JSON,
    "src/env-parser.ts": BASELINE_ENV_PARSER_TS,
    "src/config-loader.ts": BASELINE_CONFIG_LOADER_TS,
    "src/index.ts": BASELINE_INDEX_TS,
    "test/config.test.ts": BASELINE_TEST_TS,
  },
  perMergeVerifyCommands: ["npm test"],
  finalVerifyCommands: ["npm test"],
  acceptanceTests: {
    "__grade__/config.acceptance.test.ts": ACCEPTANCE_TEST_TS,
  },
  gradeCommands: ["node --test test/*.test.ts __grade__/*.test.ts"],
  reference: {
    draft: {
      swarmRecommendation: {
        recommended: false,
        rationale:
          "Tightly sequential 2-file change (env-parser -> config-loader -> index/test) with zero independent parallel branches; a single agent completes this faster with no merge overhead.",
      },
      contractsMarkdown: [
        "# Contracts — Duration Env Parsing & Strict Config Loader",
        "",
        "## `src/env-parser.ts`",
        "- `parseDurationMs(raw: string, fieldName: string): number`",
        "- `ParsedEnv` adds `warnings: string[]`",
        "- `parseEnv(env)` prefers `APP_TIMEOUT`, warns on deprecated `APP_TIMEOUT_MS`, parses case-insensitive `true|1|yes` for `APP_DEBUG`.",
        "",
        "## `src/config-loader.ts`",
        "- `LoadConfigOptions { strict?: boolean }`",
        "- `AppConfig` adds `strictMode: boolean`",
        "- `loadConfig(env, options)` throws when `options.strict === true && parsed.warnings.length > 0`.",
      ].join("\n"),
      tasks: [
        {
          id: "config-env",
          title: "Add duration parsing, deprecation warnings, and strict mode",
          description:
            "Implement parseDurationMs and warnings in src/env-parser.ts, strict mode in src/config-loader.ts, re-exports in src/index.ts, and unit tests in test/config.test.ts.",
          dependsOn: [],
          ownedPaths: [
            "src/env-parser.ts",
            "src/config-loader.ts",
            "src/index.ts",
            "test/config.test.ts",
          ],
          acceptanceCriteria: [
            "parseDurationMs handles ms, s, m, and unitless ms",
            "APP_TIMEOUT takes precedence over APP_TIMEOUT_MS with warnings",
            "loadConfig throws in strict mode when warnings exist",
            "npm test passes",
          ],
          complexity: "low",
          risk: "low",
        },
      ],
      suggestedPerMergeVerifyCommands: ["npm test"],
      suggestedFinalVerifyCommands: ["npm test"],
      assumptions: ["Small 4-file repo; single task avoids unnecessary worktree overhead."],
      risks: ["Decimal seconds like 1.5s must round cleanly to 1500ms."],
    },
    steps: [
      {
        taskId: "config-env",
        files: {
          "src/env-parser.ts": FIXED_ENV_PARSER_TS,
          "src/config-loader.ts": FIXED_CONFIG_LOADER_TS,
          "src/index.ts": FIXED_INDEX_TS,
          "test/config.test.ts": FIXED_TEST_TS,
        },
      },
    ],
  },
};
