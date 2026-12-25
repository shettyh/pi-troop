import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { type Component, type TUI, visibleWidth } from "@earendil-works/pi-tui";
import {
  formatAdvisorModeLabel,
  formatAuditLogs,
  formatEffectiveConfig,
  formatStatusReport,
  summarizeAuditEvent,
} from "../src/cli/format.ts";
import { DEFAULT_RUN_CONFIG, resolveRunConfig } from "../src/config.ts";
import { AgentStreamOverlayComponent } from "../src/extension/agent-stream-overlay.ts";
import {
  AgentStreamStore,
  advisorAgentNodeId,
  scoutAgentNodeId,
  workerAgentNodeId,
} from "../src/extension/agent-stream-store.ts";
import {
  MODELS_OVERLAY_SLOTS,
  TroopModelsOverlayComponent,
  formatOverlaySlotValue,
  runModelsOverlay,
} from "../src/extension/configure-ui.ts";
import {
  TROOP_MILESTONE_ENTRY_TYPE,
  buildAdvisorMilestoneData,
  emitAdvisorMilestone,
  renderMilestoneLines,
  type AdvisorTroopEvent,
} from "../src/extension/scrollback.ts";
import { TroopTreeController } from "../src/extension/tree-controller.ts";
import {
  TroopTreeWidget,
  measureVisibleWidth,
  renderTroopWidgetLines,
  type MinimalWidgetThemeLike,
} from "../src/extension/widget.ts";
import type {
  AdvisorRecord,
  SwarmRun,
  TaskNode,
  TroopEvent,
  TroopStatusSnapshot,
} from "../src/types.ts";
import {
  loadEffectiveConfig,
  loadGlobalConfig,
  saveGlobalConfig,
  type UserConfigOptions,
} from "../src/user-config.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup races.
    }
  }
});

function makeRun(overrides?: Partial<SwarmRun>): SwarmRun {
  return {
    schemaVersion: 1,
    id: "20261225-100000-adv001",
    goal: "Harden auth middleware",
    baseCommit: "1111111111111111111111111111111111111111",
    integrationBranch: "troop/run-adv001/integration",
    expectedIntegrationSha: "2222222222222222222222222222222222222222",
    contractVersion: 1,
    contractSha256: "deadbeef",
    status: "running",
    createdAt: "2026-12-25T10:00:00Z",
    updatedAt: "2026-12-25T10:02:00Z",
    config: { ...DEFAULT_RUN_CONFIG },
    budget: {
      spawnsUsed: 2,
      inputTokens: 8000,
      outputTokens: 1600,
      estimatedCostUsd: 0.25,
    },
    ...overrides,
  };
}

function makeTask(overrides?: Partial<TaskNode>): TaskNode {
  return {
    id: "t1",
    title: "Implement JWT verification",
    description: "Verify JWT signatures and claims",
    dependsOn: [],
    ownedPaths: ["src/auth.ts"],
    acceptanceCriteria: ["Rejects invalid signatures"],
    leaseHeld: false,
    status: "running",
    attempts: [],
    ...overrides,
  };
}

function makeSnapshot(
  overrides?: Partial<TroopStatusSnapshot>,
): TroopStatusSnapshot {
  return {
    run: makeRun(),
    tasks: [
      makeTask({ id: "t0", title: "Auth types", status: "integrated" }),
      makeTask({ id: "t1", title: "JWT verification", status: "running", leaseHeld: true }),
    ],
    blackboardCount: 1,
    contractsMarkdown: "# Contracts",
    activeWorkers: 1,
    mergeQueueDepth: 0,
    ...overrides,
  };
}

const mockTheme: MinimalWidgetThemeLike = {
  fg(token, text) {
    return `<${token}>${text}</${token}>`;
  },
  bold(text) {
    return `<b>${text}</b>`;
  },
};

describe("Advisor UI: /troop models slot (off by default, never inherit)", () => {
  it("displays Advisor as 'off' even when models.default is set, lets user select a model and reset to Off (disabled)", () => {
    const fakeHome = makeTempDir("advisor-models-overlay-");
    const opts: UserConfigOptions = { homeDir: fakeHome, env: {} };
    saveGlobalConfig(
      { models: { default: "anthropic/claude-sonnet-4:medium" } },
      opts,
    );

    const advisorIndex = MODELS_OVERLAY_SLOTS.findIndex(
      (s) => s.id === "advisor.model",
    );
    assert.ok(advisorIndex >= 0, "MODELS_OVERLAY_SLOTS must include advisor.model");
    const advisorSlot = MODELS_OVERLAY_SLOTS[advisorIndex]!;
    assert.equal(advisorSlot.defaultsToOff, true);
    assert.match(advisorSlot.label, /Advisor/i);

    // CRITICAL UX rule: unset advisor ALWAYS renders as "off", NEVER "inherit" or models.default
    assert.equal(
      formatOverlaySlotValue(
        { models: { default: "anthropic/claude-sonnet-4:medium" } },
        advisorSlot,
        "anthropic/claude-sonnet-4",
      ),
      "off",
    );
    assert.equal(
      formatOverlaySlotValue({}, advisorSlot, "anthropic/claude-sonnet-4"),
      "off",
    );

    const overlay = new TroopModelsOverlayComponent({
      availableModels: [
        { id: "anthropic/claude-haiku-4", reasoning: false },
        { id: "anthropic/claude-opus-4", reasoning: true },
        { id: "openai/o3", reasoning: true },
      ],
      sessionModel: "anthropic/claude-sonnet-4",
      userConfigOpts: opts,
      onClose: () => {},
    });

    // Navigate down to Advisor slot
    for (let i = 0; i < advisorIndex; i++) {
      overlay.handleInput("\x1b[B");
    }
    assert.equal(overlay.getSelectedSlot().id, "advisor.model");
    assert.equal(overlay.canEditReasoningForSelectedSlot(), false);

    // Main view shows "off", footer shows [Backspace off] (not [Backspace inherit]), and exact box width
    for (const width of [48, 80, 100]) {
      const lines = overlay.render(width);
      for (const line of lines) {
        assert.equal(visibleWidth(line), width);
      }
    }
    const mainText = overlay.render(100).join("\n");
    assert.match(mainText, /Advisor \(off by default\)\s+off/);
    assert.match(mainText, /\[Backspace off\]/);
    assert.doesNotMatch(mainText, /\[Backspace inherit\]/);
    assert.doesNotMatch(mainText, /\[r reasoning\]/);

    // Open model picker: first option MUST be "Off (disabled)", NEVER "Inherit"
    overlay.handleInput("\r");
    const pickerText = overlay.render(100).join("\n");
    assert.match(pickerText, /Select model for Advisor \(off by default\)/);
    assert.match(pickerText, /Off \(disabled\)/);
    assert.doesNotMatch(pickerText, /Inherit \(clear override\)/);
    assert.doesNotMatch(pickerText, /Inherit session model/i);

    // Pick reasoning-capable opus (index 3: Off, Custom, haiku, opus) -> 1-keypress 'h' for high
    overlay.handleInput("\x1b[B"); // Custom
    overlay.handleInput("\x1b[B"); // haiku
    overlay.handleInput("\x1b[B"); // opus
    overlay.handleInput("\r");
    assert.match(
      overlay.render(100).join("\n"),
      /Reasoning for Advisor \(off by default\)/,
    );
    overlay.handleInput("h");
    assert.equal(
      loadGlobalConfig(opts).models?.advisor,
      "anthropic/claude-opus-4:high",
    );
    assert.equal(overlay.canEditReasoningForSelectedSlot(), true);
    assert.match(
      overlay.render(100).join("\n"),
      /Advisor \(off by default\)\s+anthropic\/claude-opus-4:high/,
    );

    // Selecting "Off (disabled)" clears models.advisor cleanly (never writes "off" or "inherit")
    overlay.handleInput("\r"); // open picker
    overlay.handleInput("\r"); // item 0 = Off (disabled)
    const afterOff = loadGlobalConfig(opts);
    assert.equal(afterOff.models?.advisor, undefined);
    assert.equal("advisor" in (afterOff.models ?? {}), false);
    assert.equal(afterOff.models?.default, "anthropic/claude-sonnet-4:medium");
    assert.match(
      overlay.render(100).join("\n"),
      /Advisor \(off by default\) → off/,
    );

    // Custom input rejects "inherit", accepts explicit spec, and clears on "off"
    overlay.handleInput("\r"); // picker
    overlay.handleInput("\x1b[B"); // Custom
    overlay.handleInput("\r");
    for (const ch of "inherit") overlay.handleInput(ch);
    overlay.handleInput("\r");
    assert.match(
      overlay.render(100).join("\n"),
      /cannot inherit/i,
    );
    assert.equal(loadGlobalConfig(opts).models?.advisor, undefined);

    // Replace input with valid model:thinking
    overlay.handleInput("\x1b"); // cancel custom input
    overlay.handleInput("\r"); // picker
    overlay.handleInput("o3"); // type-to-filter matches openai/o3
    overlay.handleInput("\r"); // reasoning picker
    overlay.handleInput("m"); // medium
    assert.equal(loadGlobalConfig(opts).models?.advisor, "openai/o3:medium");

    // Backspace clears advisor back to off and keeps troop.json minimal when default is unset
    saveGlobalConfig({ models: { advisor: "openai/o3:medium" } }, opts);
    overlay.handleInput("\x7f");
    assert.deepEqual(loadGlobalConfig(opts), {});
    const rawFile = fs.readFileSync(
      path.join(fakeHome, ".pi", "agent", "troop.json"),
      "utf8",
    );
    assert.deepEqual(JSON.parse(rawFile), {});
  });

  it("handles Advisor 'off' default and 'Off (disabled)' clear option in non-TUI select fallback wizard", async () => {
    const fakeHome = makeTempDir("advisor-models-fallback-");
    const opts: UserConfigOptions = { homeDir: fakeHome, env: {} };
    saveGlobalConfig({ models: { default: "anthropic/claude-sonnet-4" } }, opts);

    const seenMenus: Array<{ prompt: string; items: string[] }> = [];
    const answers: Array<string | undefined> = [
      "Advisor model (off by default): off",
      "anthropic/claude-opus-4",
      "high",
      "Advisor model (off by default): anthropic/claude-opus-4:high",
      "Off (disabled)",
      "Done",
    ];
    let idx = 0;

    const fakeCtx = {
      mode: "rpc",
      hasUI: true,
      modelRegistry: {
        getAvailable: () => [
          { provider: "anthropic", id: "claude-opus-4", reasoning: true },
        ],
      },
      ui: {
        select: async (prompt: string, items: string[]) => {
          seenMenus.push({ prompt, items });
          return answers[idx++];
        },
        input: async () => undefined,
        confirm: async () => false,
        notify: () => {},
      },
    } as unknown as ExtensionCommandContext;

    await runModelsOverlay(fakeCtx, opts);

    // First menu shows Advisor as "off" (NOT inherit default!)
    assert.ok(
      seenMenus[0]!.items.includes("Advisor model (off by default): off"),
    );
    // Advisor slot picker offers Keep current (off) and Off (disabled), NEVER Inherit
    assert.ok(seenMenus[1]!.items.includes("Keep current (off)"));
    assert.ok(seenMenus[1]!.items.includes("Off (disabled)"));
    assert.equal(
      seenMenus[1]!.items.some((i) => /inherit/i.test(i)),
      false,
    );

    // Final persisted config has advisor deleted while default stays intact
    const saved = loadGlobalConfig(opts);
    assert.equal(saved.models?.advisor, undefined);
    assert.equal(saved.models?.default, "anthropic/claude-sonnet-4");
  });
});

describe("Advisor UI: AgentStreamStore, AgentStreamOverlayComponent & TroopTreeController", () => {
  it("supports advisor: node-id prefix, listAdvisors(), telemetry ingestion, and selective clear", () => {
    const store = new AgentStreamStore();
    assert.equal(advisorAgentNodeId("adv-1"), "advisor:adv-1");
    assert.equal(advisorAgentNodeId("advisor:adv-1"), "advisor:adv-1");

    // Infer role + mode from advisor: prefix even before explicit meta hints
    store.appendEntry("advisor:plan_critique-1", {
      kind: "output",
      text: "Check circular imports",
      ts: "2026-12-25T10:00:00Z",
    });
    const inferred = store.getMeta("advisor:plan_critique-1")!;
    assert.equal(inferred.role, "advisor");
    assert.equal(inferred.advisorMode, "plan_critique");
    assert.equal(inferred.label, "advisor (plan critique)");

    // Telemetry ingestion with explicit advisorMode, model, thinking, taskId, attempt
    const advId = advisorAgentNodeId("stuck-t2-1");
    store.applyTelemetryEvent({
      kind: "runner_event",
      agentNodeId: advId,
      role: "advisor",
      advisorMode: "stuck_diagnosis",
      taskId: "t2",
      attempt: 2,
      model: "anthropic/claude-opus-4",
      thinking: "high",
      event: { type: "started", runId: "r-adv", requestId: "req-42" },
      timestamp: "2026-12-25T10:01:00Z",
    });
    store.applyTelemetryEvent({
      kind: "runner_event",
      agentNodeId: advId,
      role: "advisor",
      advisorMode: "stuck_diagnosis",
      taskId: "t2",
      model: "anthropic/claude-opus-4",
      thinking: "high",
      event: {
        type: "progress",
        runId: "r-adv",
        requestId: "req-42",
        currentAction: "read src/auth.ts",
        toolName: "read",
        output: "Inspecting null token guard",
      },
      timestamp: "2026-12-25T10:01:03Z",
    });
    store.applyTelemetryEvent({
      kind: "runner_event",
      agentNodeId: advId,
      role: "advisor",
      advisorMode: "stuck_diagnosis",
      taskId: "t2",
      model: "anthropic/claude-opus-4",
      thinking: "high",
      event: {
        type: "completed",
        runId: "r-adv",
        requestId: "req-42",
        output: "Root cause: missing aud check",
        usage: { inputTokens: 1200, outputTokens: 300, costUsd: 0.08 },
      },
      timestamp: "2026-12-25T10:01:08Z",
    });

    // Add a scout and worker to confirm role separation
    store.upsertAgent(scoutAgentNodeId("s1"), { role: "scout", label: "Auth" });
    store.upsertAgent(workerAgentNodeId("t1"), { role: "worker", label: "t1" });

    assert.equal(store.listAdvisors().length, 2);
    assert.equal(store.listScouts().length, 1);

    const meta = store.getMeta(advId)!;
    assert.equal(meta.role, "advisor");
    assert.equal(meta.advisorMode, "stuck_diagnosis");
    assert.equal(meta.requestId, "req-42");
    assert.equal(meta.taskId, "t2");
    assert.equal(meta.attempt, 2);
    assert.equal(meta.model, "anthropic/claude-opus-4");
    assert.equal(meta.thinking, "high");
    assert.equal(meta.status, "completed");
    assert.equal(meta.estimatedCostUsd, 0.08);

    // clear({ preserveScouts: true }) clears advisors by default; preserveAdvisors keeps them
    store.clear({ preserveScouts: true, preserveAdvisors: true });
    assert.equal(store.listAdvisors().length, 2);
    assert.equal(store.listScouts().length, 1);
    assert.equal(store.has(workerAgentNodeId("t1")), false);

    store.clear({ preserveScouts: true });
    assert.equal(store.listAdvisors().length, 0);
    assert.equal(store.listScouts().length, 1);
  });

  it("renders AgentStreamOverlayComponent with ✦ glyph, clean advisor header/mode, and read-only footer (no worker steer)", async () => {
    const store = new AgentStreamStore();
    const advId = advisorAgentNodeId("diag-t2");
    store.applyTelemetryEvent({
      kind: "runner_event",
      agentNodeId: advId,
      role: "advisor",
      advisorMode: "stuck_diagnosis",
      taskId: "t2",
      model: "anthropic/claude-opus-4",
      thinking: "high",
      event: { type: "started", runId: "r-adv-1", requestId: "req-1" },
      timestamp: "2026-12-25T10:00:00Z",
    });
    store.applyTelemetryEvent({
      kind: "runner_event",
      agentNodeId: advId,
      role: "advisor",
      advisorMode: "stuck_diagnosis",
      taskId: "t2",
      model: "anthropic/claude-opus-4",
      thinking: "high",
      event: {
        type: "progress",
        runId: "r-adv-1",
        currentAction: "grep verifyJwt src/",
        toolName: "grep",
        output: "Checking claim validation",
      },
      timestamp: "2026-12-25T10:00:04Z",
    });

    let steerCalled = false;
    let closed = false;
    const overlay = new AgentStreamOverlayComponent({
      store,
      initialAgentNodeId: advId,
      getAgentIds: () => [advId],
      getNowMs: () => Date.parse("2026-12-25T10:00:10Z"),
      onSteerWorker: async () => {
        steerCalled = true;
        return { ok: true };
      },
      onClose: () => {
        closed = true;
      },
    });

    const rendered = overlay.render(100).join("\n");
    assert.match(rendered, /✦ t2 ── advisor \(stuck diagnosis\) \[anthropic\/claude-opus-4:high\] · running · 10s/);
    assert.doesNotMatch(rendered, /steer worker/i);
    assert.match(rendered, /\[Esc or \/back\] main/);

    // Attempting to submit text in the command bar MUST NOT steer (advisor is read-only)
    for (const ch of "please edit src/auth.ts") {
      overlay.handleInput(ch);
    }
    overlay.handleInput("\r");
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(steerCalled, false);
    assert.match(
      overlay.render(100).join("\n"),
      /Type \/back or press Esc to return to main/,
    );

    // Completed advisor still displays ✦ glyph in header
    store.applyTelemetryEvent({
      kind: "runner_event",
      agentNodeId: advId,
      role: "advisor",
      advisorMode: "stuck_diagnosis",
      event: { type: "completed", runId: "r-adv-1" },
      timestamp: "2026-12-25T10:00:15Z",
    });
    assert.match(overlay.render(100)[0]!, /✦ .*completed/);

    // /back closes cleanly
    for (const ch of "/back") overlay.handleInput(ch);
    overlay.handleInput("\r");
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(closed, true);
  });

  it("refreshes widget on advisor telemetry in TroopTreeController and seeds advisor metadata from snapshot records", async () => {
    const ctrl = new TroopTreeController({ widgetKey: "pi-troop" });
    let mountedWidget: Component | null = null;
    let openedOverlayComp: Component | null = null;
    const fakeTui = {
      terminal: { rows: 30 },
      requestRender() {},
      setFocus() {},
      getFocusedComponent: () => null,
      hasOverlay: () => false,
    } as unknown as TUI;

    const fakeCtx = {
      hasUI: true,
      mode: "tui",
      ui: {
        setWidget(_key: string, factory: ((tui: TUI, theme: unknown) => Component) | undefined) {
          mountedWidget = factory ? factory(fakeTui, undefined) : null;
        },
        setStatus() {},
        onTerminalInput: () => () => {},
        getEditorText: () => "",
        custom: async (
          factory: (tui: TUI, theme: unknown, kb: unknown, done: (v: void) => void) => Component,
        ) => {
          openedOverlayComp = factory(fakeTui, undefined, {}, () => {});
        },
      },
    } as unknown as ExtensionContext;

    // 1. Pre-dispatch advisor telemetry mounts widget even when snapshot === null
    ctrl.handleTelemetry(fakeCtx, {
      kind: "runner_event",
      agentNodeId: "advisor:plan-1",
      role: "advisor",
      advisorMode: "plan_critique",
      model: "anthropic/claude-opus-4",
      thinking: "high",
      event: {
        type: "started",
        runId: "r-plan",
        requestId: "req-plan-1",
      },
      timestamp: "2026-12-25T10:00:00Z",
    });
    assert.ok(mountedWidget, "advisor telemetry must mount the below-editor widget");
    const preLines = (mountedWidget as Component).render(100).join("\n");
    assert.match(preLines, /Troop\(Consulting advisor…\)/);
    assert.match(preLines, /✦ advisor \[anthropic\/claude-opus-4:high\]/);
    assert.match(preLines, /plan critique/);

    // 2. Seeding advisor metadata from snapshot.recentAdvisorRecords when buffer is absent (e.g. post-/reload)
    ctrl.clearAll(fakeCtx);
    const rec: AdvisorRecord = {
      requestId: "req-triage-7",
      mode: "triage_counsel",
      taskId: "t2",
      status: "completed",
      model: "openai/o3",
      thinking: "high",
      startedAt: "2026-12-25T10:02:00Z",
      endedAt: "2026-12-25T10:02:14Z",
      durationMs: 14_000,
      advice: {
        mode: "triage_counsel",
        summary: "Amend contract to expose tenantId before retrying t2",
        rootCause: "Shared interface omits tenantId",
        recommendations: [
          "Add tenantId?: string to AuthContext",
          "Re-run t2 with updated contract",
        ],
        confidence: "high",
      },
      usage: { inputTokens: 1500, outputTokens: 400, costUsd: 0.11 },
    };
    ctrl.refresh(
      fakeCtx,
      makeSnapshot({
        advisorCalls: 1,
        recentAdvisorRecords: [rec],
      }),
      null,
    );

    const opened = await ctrl.openStreamForAgent(fakeCtx, "advisor:req-triage-7");
    assert.equal(opened, true);
    assert.ok(openedOverlayComp);
    const seededOverlay = (openedOverlayComp as Component).render(110).join("\n");
    assert.match(seededOverlay, /✦ t2 ── advisor \(triage\) \[openai\/o3:high\]/);
    assert.match(seededOverlay, /Amend contract to expose tenantId/);
    assert.match(seededOverlay, /Root cause: Shared interface omits tenantId/);
    assert.match(seededOverlay, /1\. Add tenantId\?: string to AuthContext/);

    ctrl.dispose(fakeCtx);
  });
});

describe("Advisor UI: TroopTreeWidget & renderTroopWidgetLines", () => {
  it("renders zero advisor rows or noise when models.advisor is off and no advisor ran", () => {
    const snap = makeSnapshot();
    const statelessLines = renderTroopWidgetLines(snap, {
      width: 100,
      nowMs: Date.parse("2026-12-25T10:02:30Z"),
    }).join("\n");
    assert.doesNotMatch(statelessLines, /✦|advisor|advising/i);

    const widget = new TroopTreeWidget({
      getNowMs: () => Date.parse("2026-12-25T10:02:30Z"),
    });
    widget.update({ snapshot: snap, scouts: [], advisors: [] });
    const unfocused = widget.render(100).join("\n");
    assert.doesNotMatch(unfocused, /✦|advisor|advising/i);

    widget.enterFocus(0);
    const focused = widget.render(100).join("\n");
    assert.doesNotMatch(focused, /✦|advisor|advising/i);
    assert.deepEqual(widget.getSelectableAgentIds(), ["worker:t0", "worker:t1"]);
  });

  it("renders first-class ✦ advisor [model] rows for active and recent consultations, deduplicates across sources, and respects width clamping", () => {
    const nowMs = Date.parse("2026-12-25T10:02:45Z");
    const snap = makeSnapshot({
      activeAdvisorActivities: {
        "advisor:diag-t1": {
          agentNodeId: "advisor:diag-t1",
          requestId: "req-active",
          mode: "stuck_diagnosis",
          taskId: "t1",
          startedAt: "2026-12-25T10:02:30Z",
          lastActivityAt: "2026-12-25T10:02:44Z",
          currentAction: "read src/auth.ts",
          model: "anthropic/claude-opus-4",
          thinking: "high",
        },
      },
      advisorCalls: 2,
      recentAdvisorRecords: [
        {
          requestId: "req-plan",
          mode: "plan_critique",
          status: "completed",
          model: "anthropic/claude-opus-4",
          thinking: "high",
          startedAt: "2026-12-25T10:00:00Z",
          endedAt: "2026-12-25T10:00:06Z",
          durationMs: 6000,
          summary: "Split JWT parser into dedicated task",
        },
        // Same requestId as activeAdvisorActivities — MUST NOT duplicate!
        {
          requestId: "req-active",
          mode: "stuck_diagnosis",
          taskId: "t1",
          status: "running",
          model: "anthropic/claude-opus-4",
          thinking: "high",
          startedAt: "2026-12-25T10:02:30Z",
        },
      ],
    });

    // Stateless renderer
    const lines = renderTroopWidgetLines(snap, { width: 120, nowMs });
    const joined = lines.join("\n");
    assert.match(joined, /1 advising/);
    assert.match(
      joined,
      /✦ advisor \[anthropic\/claude-opus-4:high\]\s+stuck diagnosis \(t1\) · read src\/auth\.ts.*15s/,
    );
    assert.match(
      joined,
      /✦ advisor \[anthropic\/claude-opus-4:high\]\s+plan critique · ✓ Split JWT parser into dedicated task.*6s/,
    );
    // Deduplication check: stuck diagnosis appears exactly once
    assert.equal(
      lines.filter((l) => l.includes("stuck diagnosis")).length,
      1,
    );

    // Interactive TroopTreeWidget (focused + unfocused + store.listAdvisors() dedup + selection callback)
    const store = new AgentStreamStore();
    store.applyTelemetryEvent({
      kind: "runner_event",
      agentNodeId: "advisor:diag-t1",
      role: "advisor",
      advisorMode: "stuck_diagnosis",
      taskId: "t1",
      model: "anthropic/claude-opus-4",
      thinking: "high",
      event: {
        type: "progress",
        runId: "r-adv",
        requestId: "req-active",
        currentAction: "read src/auth.ts",
      },
      timestamp: "2026-12-25T10:02:44Z",
    });

    let selectedId: string | undefined;
    const widget = new TroopTreeWidget({
      getNowMs: () => nowMs,
      onSelectAgent: (id) => {
        selectedId = id;
      },
    });
    widget.update({
      snapshot: snap,
      advisors: store.listAdvisors(),
    });

    // Strict width clamping across narrow and wide terminals
    for (const width of [24, 40, 60, 80, 100, 140]) {
      for (const line of widget.render(width)) {
        assert.ok(
          measureVisibleWidth(line) <= width,
          `unfocused width ${width} exceeded (${measureVisibleWidth(line)}): ${line}`,
        );
      }
    }

    // Enter focused tree: advisor rows are first-class selectable nodes
    widget.enterFocus(0);
    const focusedLines = widget.render(120);
    const focusedText = focusedLines.join("\n");
    assert.match(focusedText, /✦ advisor \[anthropic\/claude-opus-4:high\]/);
    assert.equal(
      focusedLines.filter((l) => l.includes("stuck diagnosis")).length,
      1,
    );
    assert.equal(
      widget.getSelectableAgentIds().includes("advisor:diag-t1"),
      true,
    );

    // Pressing Enter on selected advisor row triggers onSelectAgent
    widget.handleInput("\r");
    assert.equal(selectedId, "advisor:diag-t1");

    for (const width of [24, 40, 60, 80, 100, 140]) {
      for (const line of widget.render(width)) {
        assert.ok(
          measureVisibleWidth(line) <= width,
          `focused width ${width} exceeded (${measureVisibleWidth(line)}): ${line}`,
        );
      }
    }
  });
});

describe("Advisor UI: scrollback milestones & CLI formatters", () => {
  it("formats compact zero-token advisor milestones for started, completed, and failed events", () => {
    const startedEv: AdvisorTroopEvent = {
      schemaVersion: 1,
      timestamp: "2026-12-25T10:01:00Z",
      runId: "r-1",
      type: "advisor_started",
      requestId: "adv-1",
      mode: "stuck_diagnosis",
      taskId: "t2",
      attempt: 2,
      model: "anthropic/claude-opus-4",
      thinking: "high",
    };
    const completedEv: AdvisorTroopEvent = {
      schemaVersion: 1,
      timestamp: "2026-12-25T10:01:08Z",
      runId: "r-1",
      type: "advisor_completed",
      requestId: "adv-1",
      mode: "stuck_diagnosis",
      taskId: "t2",
      attempt: 2,
      model: "anthropic/claude-opus-4",
      thinking: "high",
      summary: "Guard empty token payload before JSON.parse",
      confidence: "high",
      recommendationsCount: 2,
      durationMs: 8000,
      usage: { inputTokens: 1500, outputTokens: 350, costUsd: 0.09 },
    };
    const failedEv: AdvisorTroopEvent = {
      schemaVersion: 1,
      timestamp: "2026-12-25T10:02:00Z",
      runId: "r-1",
      type: "advisor_failed",
      requestId: "adv-2",
      mode: "triage_counsel",
      model: "openai/o3",
      error: "Provider rate limited (429)",
      durationMs: 12000,
    };

    const startedData = buildAdvisorMilestoneData(startedEv);
    const startedLines = renderMilestoneLines(startedData, 120, false, mockTheme);
    assert.match(
      startedLines[0]!,
      /<accent>✦ \[troop\]<\/accent> <b>advisor \(stuck diagnosis\) \[anthropic\/claude-opus-4:high\] — diagnosing t2 \(#2\)…<\/b>/,
    );

    const completedData = buildAdvisorMilestoneData(completedEv);
    const completedLines = renderMilestoneLines(
      completedData,
      120,
      false,
      mockTheme,
    );
    assert.match(
      completedLines[0]!,
      /<success>✦ \[troop\]<\/success> <b>advisor \(stuck diagnosis\) \[anthropic\/claude-opus-4:high\] — t2: Guard empty token payload before JSON\.parse<\/b>/,
    );
    assert.match(
      completedLines[1]!,
      /high confidence · 2 recommendations · 8s · \$0\.09/,
    );

    const failedData = buildAdvisorMilestoneData(failedEv);
    const failedLines = renderMilestoneLines(failedData, 120, false, mockTheme);
    assert.match(
      failedLines[0]!,
      /<error>✦ \[troop\]<\/error> <b>advisor \(triage\) \[openai\/o3\] — failed: Provider rate limited \(429\)<\/b>/,
    );
    assert.match(failedLines[1]!, /12s/);

    // emitAdvisorMilestone forwards payload via pi.appendEntry with zero LLM turn
    const appended: Array<{ type: string; data: unknown }> = [];
    const fakePi = {
      appendEntry(type: string, data: unknown) {
        appended.push({ type, data });
      },
    } as unknown as ExtensionAPI;
    assert.equal(emitAdvisorMilestone(fakePi, completedEv), true);
    assert.equal(appended.length, 1);
    assert.equal(appended[0]!.type, TROOP_MILESTONE_ENTRY_TYPE);
    assert.equal(formatAdvisorModeLabel("plan_critique"), "plan critique");
    assert.equal(formatAdvisorModeLabel("stuck_diagnosis"), "stuck diagnosis");
    assert.equal(formatAdvisorModeLabel("triage_counsel"), "triage");
  });

  it("shows advisor.model as 'off' when unset and '[global]' when configured in formatEffectiveConfig", () => {
    const fakeHome = makeTempDir("advisor-fmt-cfg-");
    const opts: UserConfigOptions = { homeDir: fakeHome, env: {} };

    saveGlobalConfig(
      { models: { default: "anthropic/claude-sonnet-4:medium" } },
      opts,
    );
    const offOut = formatEffectiveConfig(loadEffectiveConfig(opts));
    assert.match(offOut, /advisor\.model:\s+off \[default\]/);
    assert.doesNotMatch(offOut, /advisor\.model:.*from model/);
    assert.doesNotMatch(offOut, /advisor\.model:.*inherit/);

    saveGlobalConfig(
      {
        models: {
          default: "anthropic/claude-sonnet-4:medium",
          advisor: "anthropic/claude-opus-4:high",
        },
      },
      opts,
    );
    const setOut = formatEffectiveConfig(loadEffectiveConfig(opts));
    assert.match(
      setOut,
      /advisor\.model:\s+anthropic\/claude-opus-4:high \[global\]/,
    );
  });

  it("formats advisor_started, advisor_completed, and advisor_failed in summarizeAuditEvent / formatAuditLogs", () => {
    const events: TroopEvent[] = [
      {
        schemaVersion: 1,
        timestamp: "2026-12-25T10:00:00Z",
        runId: "r-adv",
        type: "advisor_started",
        requestId: "adv-1",
        mode: "plan_critique",
        model: "anthropic/claude-opus-4",
        thinking: "high",
      },
      {
        schemaVersion: 1,
        timestamp: "2026-12-25T10:00:05Z",
        runId: "r-adv",
        type: "advisor_completed",
        requestId: "adv-1",
        mode: "stuck_diagnosis",
        taskId: "t2",
        attempt: 2,
        model: "anthropic/claude-opus-4",
        thinking: "high",
        summary: "Missing null check in verifyToken",
        confidence: "high",
        recommendationsCount: 3,
        durationMs: 5000,
        usage: { inputTokens: 1000, outputTokens: 250, costUsd: 0.06 },
      },
      {
        schemaVersion: 1,
        timestamp: "2026-12-25T10:00:20Z",
        runId: "r-adv",
        type: "advisor_failed",
        requestId: "adv-2",
        mode: "triage_counsel",
        model: "openai/o3",
        error: "timeout after 60s",
        durationMs: 60_000,
      },
    ];

    assert.match(
      summarizeAuditEvent(events[0]!).summary,
      /plan critique \[anthropic\/claude-opus-4:high\] \(req=adv-1\)/,
    );
    assert.equal(summarizeAuditEvent(events[1]!).taskId, "t2");
    assert.match(
      summarizeAuditEvent(events[1]!).summary,
      /stuck diagnosis \[anthropic\/claude-opus-4:high\] \(high, 3 recs, 5s, \$0\.06\): Missing null check in verifyToken/,
    );
    assert.match(
      summarizeAuditEvent(events[2]!).summary,
      /triage \[openai\/o3\] \(1m00s\) failed: timeout after 60s/,
    );

    const logText = formatAuditLogs(events, { runId: "r-adv" });
    assert.match(logText, /10:00:00 advisor_started — plan critique/);
    assert.match(logText, /10:00:05 advisor_completed \[t2\] — stuck diagnosis/);
    assert.match(logText, /10:00:20 advisor_failed — triage \[openai\/o3\]/);
  });

  it("surfaces advisor call count and recent/active advisor summary in formatStatusReport only when advisorCalls > 0 or active", () => {
    // Unused advisor -> zero advisor noise
    const cleanOut = formatStatusReport(makeSnapshot());
    assert.doesNotMatch(cleanOut, /Advisor:|advisor call|active advisor/i);

    // Active + completed advisor consultations
    const nowMs = Date.parse("2026-12-25T10:03:00Z");
    const withAdvisor = formatStatusReport(
      makeSnapshot({
        run: makeRun({
          config: resolveRunConfig({ maxAdvisorCallsPerRun: 3 }),
          advisorCallsUsed: 2,
        }),
        advisorCalls: 2,
        activeAdvisorActivities: {
          "advisor:diag-t1": {
            agentNodeId: "advisor:diag-t1",
            requestId: "req-2",
            mode: "stuck_diagnosis",
            taskId: "t1",
            startedAt: "2026-12-25T10:02:45Z",
            lastActivityAt: "2026-12-25T10:02:58Z",
            currentAction: "grep verifyJwt src/",
            model: "anthropic/claude-opus-4",
            thinking: "high",
          },
        },
        recentAdvisorRecords: [
          {
            requestId: "req-1",
            mode: "plan_critique",
            status: "completed",
            model: "anthropic/claude-opus-4",
            thinking: "high",
            startedAt: "2026-12-25T10:00:00Z",
            endedAt: "2026-12-25T10:00:04Z",
            durationMs: 4000,
            summary: "Isolate token signing contract first",
          },
        ],
      }),
      nowMs,
    );

    assert.match(withAdvisor, /1 active advisor/);
    assert.match(withAdvisor, /2 advisor calls/);
    assert.match(withAdvisor, /Advisor: 2\/3 calls/);
    assert.match(
      withAdvisor,
      /- \[running\] stuck diagnosis \(t1\) \[anthropic\/claude-opus-4:high\] 15s: grep verifyJwt src\//,
    );
    assert.match(
      withAdvisor,
      /- \[completed\] plan critique \[anthropic\/claude-opus-4:high\] \(4s\): Isolate token signing contract first/,
    );
  });
});
