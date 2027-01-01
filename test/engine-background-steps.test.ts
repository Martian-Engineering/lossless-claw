import { afterEach, describe, expect, it, vi } from "vitest";
import type { LcmConfig } from "../src/db/config.js";
import {
  cleanupEngineTestState,
  createEngineWithDeps,
  createSessionFilePath,
  makeMessage,
  seedBacklogContext,
} from "./helpers.js";

afterEach(() => {
  vi.useRealTimers();
  cleanupEngineTestState();
});

async function backlog(config: Partial<LcmConfig> = {}, threshold = true) {
  const complete = vi.fn(async () => ({ content: [{ type: "text", text: "Short summary." }] }));
  const engine = createEngineWithDeps({
    maxSweepIterations: 1, maxBackgroundSteps: 4,
    freshTailCount: 1, leafChunkTokens: 120, condensedMinFanout: 20,
    summaryProvider: "anthropic", summaryModel: "synthetic-summary",
    ...config,
  }, { complete });
  const sessionId = "background-steps";
  await seedBacklogContext(engine, sessionId, Array(8).fill(120));
  await engine.ingest({ sessionId, message: makeMessage({ role: "user", content: "fresh tail" }) });
  const { conversationId } = (await engine.getConversationStore().getConversationBySessionId(sessionId))!;
  const maintenance = engine.getCompactionMaintenanceStore();
  const tokenBudget = threshold ? 300 : 10_000;
  const runtimeContext = { allowDeferredCompactionExecution: true, tokenBudget };
  const request = { sessionId, sessionFile: createSessionFilePath(sessionId), runtimeContext };
  if (threshold) {
    await maintenance.requestProactiveCompactionDebt({ conversationId, tokenBudget, reason: "threshold" });
  }
  const debt = () => maintenance.getConversationCompactionMaintenance(conversationId);
  const summaries = () => engine.getSummaryStore().getSummariesByConversation(conversationId);
  const nodes = async () => {
    const pending = engine.getPendingSummaryStore();
    const batch = await pending.getActiveBatchForConversation(conversationId);
    return batch ? pending.getNodesByBatch(batch.batchId) : [];
  };
  const run = (signal = new AbortController().signal) => engine.maintain({ ...request, abortSignal: signal });
  return { engine, request, complete, conversationId, debt, summaries, nodes, run };
}

describe("host-owned background preparation budget", () => {
  it("requires opt-in, deferred execution permission and a cancellable host pass", async () => {
    const defaultPass = await backlog({ maxBackgroundSteps: undefined });
    await defaultPass.run();
    expect(defaultPass.complete).not.toHaveBeenCalled(); // first step plans only
    const { engine, request, complete, nodes } = await backlog();
    expect(engine.info.acceptedHostParams).toContain("abortSignal");
    await engine.maintain({ ...request, abortSignal: new AbortController().signal, runtimeContext: {} });
    expect(await nodes()).toHaveLength(0);
    await engine.maintain(request); // older host: no increase
    expect(complete).not.toHaveBeenCalled();
    expect((await nodes()).length).toBeGreaterThan(0);
  });

  it("plans, prepares and publishes a prefix without raising the foreground limit", async () => {
    const { engine, conversationId, complete, run, summaries, debt } = await backlog();
    const before = await engine.getConversationStore().getMessages(conversationId);
    expect(await run()).toMatchObject({ changed: true });
    expect(complete).toHaveBeenCalledTimes(3); // one plan + three preparations
    expect(await summaries()).toHaveLength(3);
    expect(await debt()).toMatchObject({ pending: true, running: false, retryAttempts: 0 });
    await run();
    expect(complete).toHaveBeenCalledTimes(7);
    expect(await summaries()).toHaveLength(7);
    expect(await engine.getConversationStore().getMessages(conversationId)).toEqual(before);
  });

  it("prepares below threshold without publishing or creating debt", async () => {
    const { complete, run, summaries, nodes, debt } = await backlog({}, false);
    await run();
    expect(complete).toHaveBeenCalledTimes(3);
    expect((await nodes()).filter(n => n.status === "ready")).toHaveLength(3);
    expect(await summaries()).toHaveLength(0);
    expect((await debt())?.pending).not.toBe(true);
  });

  it("yields at the deadline, preserving ready work for the next admission", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { complete, run, debt, summaries, nodes } = await backlog({ sweepDeadlineMs: 500 });
    complete.mockImplementationOnce(async () => {
      vi.advanceTimersByTime(500);
      return { content: [{ type: "text", text: "Completed before yielding." }] };
    });
    await run();
    expect(complete).toHaveBeenCalledTimes(1);
    expect((await nodes()).filter(n => n.status === "ready")).toHaveLength(1);
    expect(await summaries()).toHaveLength(0);
    expect(await debt()).toMatchObject({ pending: true, running: false, retryAttempts: 0, nextAttemptAfter: null });
    await run();
    expect(await summaries()).toHaveLength(1);
    expect(complete).toHaveBeenCalledTimes(1);
  });

  it("releases ownership on cancellation, without charging retries or duplicating work", async () => {
    const { complete, run, debt, summaries, nodes } = await backlog();
    const owner = new AbortController();
    const reason = new Error("host shutdown");
    complete.mockImplementationOnce(async () => {
      await run(); // another host invocation cannot take ownership
      owner.abort(reason);
      return { content: [{ type: "text", text: "Already completed." }] };
    });
    await expect(run(owner.signal)).rejects.toBe(reason);
    expect(complete).toHaveBeenCalledTimes(1);
    expect(await summaries()).toHaveLength(0);
    expect((await nodes()).some(n => n.leaseOwner)).toBe(false);
    expect(await debt()).toMatchObject({ pending: true, running: false, retryAttempts: 0, nextAttemptAfter: null });
    await expect(run(owner.signal)).rejects.toBe(reason);
    await run();
    expect(await summaries()).toHaveLength(1);
    expect(complete).toHaveBeenCalledTimes(1);
  });

  it("releases the claim if the deadline expires before a provider retry", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { complete, run, debt, summaries, nodes } = await backlog({ sweepDeadlineMs: 500 });
    complete.mockImplementationOnce(async () => {
      vi.advanceTimersByTime(500);
      return { content: [] }; // normally retried within this step
    });
    await run();
    expect(complete).toHaveBeenCalledTimes(1);
    const pending = await nodes();
    expect(pending.length).toBeGreaterThan(0);
    expect(pending.every(n => n.status === "planned" && !n.leaseOwner && !n.retryCount)).toBe(true);
    expect(await summaries()).toHaveLength(0);
    expect(await debt()).toMatchObject({ pending: true, running: false, retryAttempts: 0 });
  });

  it("does not queue behind foreground work that arrives during a summary", async () => {
    const { engine, request, complete, run, summaries, debt } = await backlog();
    const queue = engine as unknown as {
      withSessionQueue(key: string, fn: () => Promise<void>): Promise<void>;
    };
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let foreground: Promise<void> | undefined;
    complete.mockImplementationOnce(async () => {
      foreground = queue.withSessionQueue(request.sessionId, () => gate);
      return { content: [{ type: "text", text: "First summary." }] };
    });
    try {
      expect(await run()).toMatchObject({ reason: "background maintenance superseded" });
      expect(complete).toHaveBeenCalledTimes(1);
      expect(await summaries()).toHaveLength(0);
      expect(await debt()).toMatchObject({ pending: true, running: false, retryAttempts: 0 });
    } finally {
      release();
      await foreground;
    }
    await run();
    expect(await summaries()).toHaveLength(1);
    expect(complete).toHaveBeenCalledTimes(1);
  });

  it("does not let a duplicate admission consume a newer turn's request", async () => {
    const { engine, request, complete, run, summaries, debt } = await backlog();
    complete.mockImplementationOnce(async () => {
      await engine.afterTurn({
        sessionId: request.sessionId, sessionFile: request.sessionFile,
        messages: [], prePromptMessageCount: 0, tokenBudget: 500,
      });
      await run();
      return { content: [{ type: "text", text: "First summary." }] };
    });
    expect(await run()).toMatchObject({ reason: "background maintenance superseded" });
    expect(complete).toHaveBeenCalledTimes(1);
    expect(await summaries()).toHaveLength(0);
    expect(await debt()).toMatchObject({ pending: true, running: false, tokenBudget: 500 });
    await run();
    expect(await summaries()).toHaveLength(1);
    expect(complete).toHaveBeenCalledTimes(1);
  });

  it("does not keep preparing an archived conversation after a reset", async () => {
    const { engine, conversationId, request, complete, run, summaries } = await backlog();
    const store = engine.getConversationStore();
    complete.mockImplementationOnce(async () => {
      await store.archiveConversation(conversationId, "rollover-fallback");
      await store.getOrCreateConversation(request.sessionId);
      return { content: [{ type: "text", text: "Old session." }] };
    });
    expect(await run()).toMatchObject({ reason: "background session replaced" });
    expect(complete).toHaveBeenCalledTimes(1);
    expect(await summaries()).toHaveLength(0);
    expect(await store.getMessageCount(conversationId)).toBe(9);
  });

  it("does not reset the summary spend guard to use remaining steps", async () => {
    const { complete, run, debt } = await backlog({ summaryMaxCallsPerWindow: 1 });
    await run();
    expect(complete).toHaveBeenCalledTimes(1);
    expect(await debt()).toMatchObject({ pending: true, running: false, nextAttemptAfter: expect.any(Date) });
    await run(); // ready-only publication is permitted; generation is not
    expect(complete).toHaveBeenCalledTimes(1);
  });
});
