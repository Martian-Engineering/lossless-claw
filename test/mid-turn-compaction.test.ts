import { afterEach, describe, expect, it } from "vitest";
import { cleanupEngineTestState, createEngineWithDeps } from "./helpers.js";
import type { ToolLoopBudget } from "../src/openclaw-bridge.js";

afterEach(cleanupEngineTestState);

const budget: ToolLoopBudget = {
  contextWindowTokens: 100_000, reserveTokens: 10_000, promptTokens: 67_501,
  source: "provider_context_usage", measuredTokens: 66_000, compactionDeclined: false,
};
const request = {
  sessionId: "tool-loop", sessionKey: "agent:main:tool-loop",
  messages: [], tokenBudget: 1_000, budget,
};
const reader = { readVisibleSessionTranscriptMessageEntries: async () => [] };

describe("proactive tool-boundary requests", () => {
  it("uses the full prompt allowance even when the host withholds the active turn", async () => {
    const engine = createEngineWithDeps({ proactiveMidTurnCompaction: true, contextThreshold: 0.75 }, reader);
    expect(await engine.assemble(request)).toMatchObject({ messages: [], requestCompaction: true });
    for (const change of [
      { promptTokens: 67_500 }, { compactionDeclined: true }, { reserveTokens: 100_000 },
      { promptTokens: Number.NaN },
    ]) {
      expect((await engine.assemble({ ...request, budget: { ...budget, ...change } })).requestCompaction)
        .toBeUndefined();
    }
    expect((await engine.assemble({ ...request, budget: undefined })).requestCompaction).toBeUndefined();
  });

  it("honors session threshold overrides with host estimates", async () => {
    const engine = createEngineWithDeps({
      proactiveMidTurnCompaction: true,
      contextThresholdOverrides: [{ match: { sessionPattern: request.sessionKey }, contextThreshold: 0.9 }],
    }, reader);
    expect((await engine.assemble({
      ...request, budget: { ...budget, source: "transcript_estimate", measuredTokens: undefined },
    })).requestCompaction).toBeUndefined();
  });

  it("requires opt-in and a transcript reader and respects stateless sessions", async () => {
    for (const engine of [
      createEngineWithDeps({}, reader),
      createEngineWithDeps({ proactiveMidTurnCompaction: true }, { readSessionTranscriptVisibleMessageDelta: undefined }),
      createEngineWithDeps({ proactiveMidTurnCompaction: true, statelessSessionPatterns: [request.sessionKey] }, reader),
    ]) {
      expect((await engine.assemble(request)).requestCompaction).toBeUndefined();
    }
  });
});
