import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { closeLcmConnection } from "../src/db/connection.js";
import type { LcmContextEngine } from "../src/engine.js";
import type { ContextEngine, ContextEngineRuntimeSettings } from "../src/openclaw-bridge.js";
import type { LcmDependencies } from "../src/types.js";
import {
  cleanupEngineTestState,
  createEngine,
  createEngineAtDatabasePath,
  createEngineWithConfig,
  makeMessage,
  tempDirs,
} from "./helpers.js";

afterEach(cleanupEngineTestState);

const sessionId = "commit-turn-budget-session";
const sessionKey = `agent:main:${sessionId}`;
const storePath = "/tmp/openclaw-agent.sqlite";

type CommitTurnParams = Parameters<NonNullable<ContextEngine["commitTurn"]>>[0];

function hostSettings(promptTokenBudget: number): ContextEngineRuntimeSettings {
  return {
    schemaVersion: 1,
    executionHost: { id: "embedded", label: "Embedded" },
    limits: { promptTokenBudget },
  };
}

function commitParams(turn: number, extra?: Partial<CommitTurnParams>): CommitTurnParams {
  const common = { agentId: "main", generation: "generation-1", sessionId, sessionKey, storePath };
  const position = turn * 2;
  return {
    advancementKey: `logical-turn-${turn}`,
    admission: {
      ...common,
      activeMessagePosition: position + 1,
      effectiveParentId: turn === 0 ? null : `assistant-entry-${turn - 1}`,
      entryId: `user-entry-${turn}`,
      logicalTurnId: `logical-turn-${turn}`,
      rawSeq: position + 1,
      role: "user",
    },
    terminal: {
      ...common,
      activeMessagePosition: position + 2,
      effectiveParentId: `user-entry-${turn}`,
      entryId: `assistant-entry-${turn}`,
      rawSeq: position + 2,
    },
    messages: [
      makeMessage({ role: "user", content: `question ${turn}`, timestamp: position * 1_000 + 1 }),
      makeMessage({ role: "assistant", content: `answer ${turn}`, timestamp: position * 1_000 + 2 }),
    ],
    sessionId,
    sessionKey,
    sessionTarget: common,
    ...extra,
  };
}

/** Observe the budget each post-turn threshold evaluation receives. */
function captureEvaluatedBudgets(engine: LcmContextEngine): number[] {
  const budgets: number[] = [];
  const compaction = (engine as unknown as {
    compaction: { evaluate: (conversationId: number, tokenBudget: number, ...rest: unknown[]) => unknown };
  }).compaction;
  const original = compaction.evaluate.bind(compaction);
  vi.spyOn(compaction, "evaluate").mockImplementation((conversationId, tokenBudget, ...rest) => {
    budgets.push(tokenBudget);
    return original(conversationId, tokenBudget, ...rest);
  });
  return budgets;
}

function engineLog(engine: LcmContextEngine): LcmDependencies["log"] {
  return (engine as unknown as { deps: LcmDependencies }).deps.log;
}

function defaultBudgetWarnings(engine: LcmContextEngine): number {
  return vi.mocked(engineLog(engine).warn).mock.calls
    .filter(([message]) => String(message).includes("tokenBudget not provided; using default 128000"))
    .length;
}

async function assembleWithBudget(engine: LcmContextEngine, tokenBudget: number): Promise<void> {
  await engine.assemble({ sessionId, sessionKey, messages: [], tokenBudget });
}

describe("commitTurn budget without a current host allowance", () => {
  it("reuses the conversation's last assembled host budget before the 128k default", async () => {
    const engine = createEngine();
    const budgets = captureEvaluatedBudgets(engine);

    await engine.commitTurn(commitParams(0));
    expect(budgets).toEqual([128_000]);
    expect(defaultBudgetWarnings(engine)).toBe(1);

    await assembleWithBudget(engine, 1_050_000);
    await engine.commitTurn(commitParams(1));

    expect(budgets).toEqual([128_000, 1_050_000]);
    expect(defaultBudgetWarnings(engine)).toBe(1);
    expect(vi.mocked(engineLog(engine).debug).mock.calls.some(([message]) =>
      String(message).includes("commitTurn: tokenBudget not provided; using last host budget 1050000"),
    )).toBe(true);
  });

  it("uses the configured fallback for a fresh commit without replacing a remembered host allowance", async () => {
    const engine = createEngineWithConfig({ defaultTokenBudget: 320_000 });
    const budgets = captureEvaluatedBudgets(engine);

    await engine.commitTurn(commitParams(0));
    await assembleWithBudget(engine, 64_000);
    await engine.commitTurn(commitParams(1));
    await engine.commitTurn(commitParams(2, { runtimeSettings: hostSettings(500_000) }));
    await engine.commitTurn(commitParams(3));

    expect(budgets).toEqual([320_000, 64_000, 500_000, 500_000]);
  });

  it("lets a current host budget win and remembers it as the latest allowance", async () => {
    const engine = createEngine();
    await engine.commitTurn(commitParams(0));
    await assembleWithBudget(engine, 1_050_000);
    const budgets = captureEvaluatedBudgets(engine);

    await engine.commitTurn(commitParams(1, { runtimeSettings: hostSettings(145_000) }));
    await engine.commitTurn(commitParams(2));

    expect(budgets).toEqual([145_000, 145_000]);
  });

  it("keeps maxAssemblyTokenBudget as a ceiling on the reused budget", async () => {
    const engine = createEngineWithConfig({ maxAssemblyTokenBudget: 300_000 });
    await engine.commitTurn(commitParams(0));
    await assembleWithBudget(engine, 1_050_000);
    const budgets = captureEvaluatedBudgets(engine);

    await engine.commitTurn(commitParams(1));

    expect(budgets).toEqual([300_000]);
  });

  it("does not carry an earlier engine's allowance across engine recreation", async () => {
    const directory = mkdtempSync(join(tmpdir(), "lossless-commit-turn-budget-"));
    tempDirs.push(directory);
    const databasePath = join(directory, "lcm.db");
    const first = createEngineAtDatabasePath(databasePath);
    await first.commitTurn(commitParams(0));
    await assembleWithBudget(first, 1_050_000);
    closeLcmConnection(databasePath);

    const recreated = createEngineAtDatabasePath(databasePath);
    const budgets = captureEvaluatedBudgets(recreated);
    await recreated.commitTurn(commitParams(1));

    expect(budgets).toEqual([128_000]);
    expect(defaultBudgetWarnings(recreated)).toBe(1);
  });

  it("does not reuse another conversation's assembled budget", async () => {
    const engine = createEngine();
    await engine.commitTurn(commitParams(0));
    await engine.ingest({
      sessionId: "other-session",
      sessionKey: "agent:main:other-session",
      message: makeMessage({ role: "user", content: "other conversation" }),
    });
    await engine.assemble({
      sessionId: "other-session",
      sessionKey: "agent:main:other-session",
      messages: [],
      tokenBudget: 1_050_000,
    });
    const budgets = captureEvaluatedBudgets(engine);

    await engine.commitTurn(commitParams(1));

    expect(budgets).toEqual([128_000]);
  });

  it("remembers the smaller of assemble's direct budget and host settings", async () => {
    const engine = createEngine();
    await engine.commitTurn(commitParams(0));
    await engine.assemble({
      sessionId, sessionKey, messages: [], tokenBudget: 500_000, runtimeSettings: hostSettings(64_000),
    });
    const budgets = captureEvaluatedBudgets(engine);

    await engine.commitTurn(commitParams(1));

    expect(budgets).toEqual([64_000]);
  });

  it("remembers a maintenance call's host budget even when execution is not approved", async () => {
    const engine = createEngine();
    await engine.commitTurn(commitParams(0));
    await assembleWithBudget(engine, 500_000);
    await engine.maintain({ sessionId, sessionKey, sessionFile: "", runtimeSettings: hostSettings(64_000) });
    const budgets = captureEvaluatedBudgets(engine);

    await engine.commitTurn(commitParams(1));

    expect(budgets).toEqual([64_000]);
  });

  it("evicts the least recently used remembered budget, counting reads as use", () => {
    const engine = createEngine();
    const internal = engine as unknown as {
      rememberHostTokenBudget: (conversationId: number, tokenBudget: number) => void;
      recallHostTokenBudget: (conversationId: number) => number | undefined;
    };
    for (let conversationId = 1; conversationId <= 100; conversationId++) {
      internal.rememberHostTokenBudget(conversationId, 500_000);
    }

    expect(internal.recallHostTokenBudget(1)).toBe(500_000);
    internal.rememberHostTokenBudget(101, 500_000);

    expect(internal.recallHostTokenBudget(1)).toBe(500_000);
    expect(internal.recallHostTokenBudget(2)).toBeUndefined();
  });
});

describe("deferred maintenance budget without a current host allowance", () => {
  function captureExecution(engine: LcmContextEngine) {
    const internal = engine as unknown as {
      executePendingCompactionCore: (params: unknown) => Promise<unknown>;
    };
    return vi.spyOn(internal, "executePendingCompactionCore").mockResolvedValue({
      ok: true, compacted: false, reason: "below current threshold",
    });
  }

  it.each([
    { name: "supersedes stale default-budget debt", cap: undefined, expected: 1_050_000 },
    { name: "keeps the configured ceiling", cap: 500_000, expected: 500_000 },
  ])("reuses the last assembled budget and $name", async ({ cap, expected }) => {
    const engine = createEngineWithConfig(cap !== undefined ? { maxAssemblyTokenBudget: cap } : {});
    await engine.commitTurn(commitParams(0));
    const conversation = (await engine.getConversationStore().getConversationForSession({
      sessionId, sessionKey,
    }))!;
    await engine.getCompactionMaintenanceStore().requestProactiveCompactionDebt({
      conversationId: conversation.conversationId,
      reason: "threshold",
      tokenBudget: 128_000,
      currentTokenCount: 160_000,
    });
    await assembleWithBudget(engine, 1_050_000);
    const execute = captureExecution(engine);

    await engine.maintain({
      sessionId, sessionKey, sessionFile: "",
      runtimeContext: { allowDeferredCompactionExecution: true },
    });

    expect(execute).toHaveBeenCalledWith(expect.objectContaining({ tokenBudget: expected }));
  });
});
