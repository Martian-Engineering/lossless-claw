import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeLcmConnection } from "../src/db/connection.js";
import type {
  AgentMessage,
  ContextEngine,
  TranscriptEntryAnchor,
  TranscriptTurnAdmission,
} from "../src/openclaw-bridge.js";
import {
  cleanupEngineTestState,
  createEngine,
  createEngineAtDatabasePath,
  createEngineWithConfig,
  createEngineWithDeps,
  makeMessage,
  seedBacklogContext,
  tempDirs,
} from "./helpers.js";
import { attachTranscriptEntryMeta } from "../src/transcript.js";
import { canonicalizeTurnPayloadRecursive } from "../src/turn-advancement-hash.js";

afterEach(cleanupEngineTestState);

/** Receipt produced for the default fixture by lossless-claw 1.0.0-beta.1. */
const BETA_1_RECEIPT_HASH =
  "894ebf9d9233e5d8ceb3da959cac9a4bb2ebf422633e65cacb4750fdbb8c8dfb";

/** Receipt produced for the default fixture by lossless-claw 1.3.0. */
const CURRENT_RECEIPT_HASH =
  "4fec8fbe60dc94bd071334f63a6eae94324b0994052af03d0cfac716106eed6a";

function buildCommitTurnParams(overrides?: {
  advancementKey?: string;
  answer?: string;
}): Parameters<NonNullable<ContextEngine["commitTurn"]>>[0] {
  const sessionId = "durable-turn-session";
  const sessionKey = "agent:main:durable-turn-session";
  const storePath = "/tmp/openclaw-agent.sqlite";
  const generation = "generation-1";
  const advancementKey = overrides?.advancementKey ?? "logical-turn-1";
  const admission: TranscriptTurnAdmission = {
    activeMessagePosition: 41,
    agentId: "main",
    effectiveParentId: "prior-entry",
    entryId: "user-entry",
    generation,
    logicalTurnId: advancementKey,
    rawSeq: 2,
    role: "user",
    sessionId,
    sessionKey,
    storePath,
  };
  const terminal: TranscriptEntryAnchor = {
    activeMessagePosition: 42,
    agentId: "main",
    effectiveParentId: admission.entryId,
    entryId: "assistant-entry",
    generation,
    rawSeq: 3,
    sessionId,
    sessionKey,
    storePath,
  };
  return {
    advancementKey,
    admission,
    terminal,
    messages: [
      makeMessage({ role: "user", content: "current question", timestamp: 2_000 }),
      makeMessage({
        role: "assistant",
        content: overrides?.answer ?? "current answer",
        timestamp: 3_000,
      }),
    ],
    sessionId,
    sessionKey,
    sessionTarget: {
      agentId: admission.agentId,
      sessionId,
      sessionKey,
      storePath,
    },
  };
}

async function readStoredMessages(engine: ReturnType<typeof createEngine>) {
  const conversation = await engine
    .getConversationStore()
    .getConversationBySessionId("durable-turn-session");
  if (!conversation) {
    return [];
  }
  return engine.getConversationStore().getMessages(conversation.conversationId);
}

function getEngineDatabase(engine: ReturnType<typeof createEngine>): DatabaseSync {
  return (engine as unknown as { db: DatabaseSync }).db;
}

describe("LcmContextEngine commitTurn", () => {
  it.each([false, true])("preserves heartbeat polls with pruneHeartbeatOk=%s", async (pruneHeartbeatOk) => {
    const engine = createEngineWithConfig({ preserveHeartbeatPoll: true, pruneHeartbeatOk });
    const params = {
      ...buildCommitTurnParams({ answer: "HEARTBEAT_OK" }),
      isHeartbeat: true,
    };
    params.messages[0] = makeMessage({ role: "user", content: "[OpenClaw heartbeat poll] read HEARTBEAT.md" });

    // The receipt and surviving messages must remain stable when the host retries.
    await expect(engine.commitTurn(params)).resolves.toEqual({ status: "committed" });
    await expect(engine.commitTurn(params)).resolves.toEqual({ status: "duplicate" });
    expect((await readStoredMessages(engine)).map((message) => message.content)).toEqual(
      pruneHeartbeatOk ? [params.messages[0].content] : params.messages.map((message) => message.content),
    );
  });

  it("declares the fenced atomic-idempotent transcript contract", () => {
    const engine = createEngine();

    expect(engine.info.transcriptSemantics).toEqual({
      currentTurnFence: "before-current-turn-entry-v1",
      turnAdvancementIdempotency: "atomic-idempotent-v1",
    });
  });

  it("atomically commits only the accepted turn delta and its ledger receipt", async () => {
    const engine = createEngine();
    const params = buildCommitTurnParams();

    await expect(engine.commitTurn(params)).resolves.toEqual({ status: "committed" });

    expect((await readStoredMessages(engine)).map((message) => message.content)).toEqual([
      "current question",
      "current answer",
    ]);
    const ledger = getEngineDatabase(engine)
      .prepare(
        `SELECT advancement_key, session_id, session_key, admission_entry_id,
                terminal_entry_id, message_count, length(payload_hash) AS hash_length
         FROM turn_advancements`,
      )
      .get() as Record<string, unknown>;
    expect(ledger).toMatchObject({
      advancement_key: params.advancementKey,
      session_id: params.sessionId,
      session_key: params.sessionKey,
      admission_entry_id: params.admission.entryId,
      terminal_entry_id: params.terminal.entryId,
      message_count: 2,
      hash_length: 64,
    });
  });

  it("records the receipt without duplicating a turn already ingested from the transcript", async () => {
    const engine = createEngine();
    const params = buildCommitTurnParams();
    params.messages = [
      makeMessage({ role: "user", content: "current question", timestamp: 2_000 }),
      makeMessage({ role: "tool", content: "current tool result", timestamp: 2_500 }),
      makeMessage({ role: "assistant", content: "current answer", timestamp: 3_000 }),
    ];
    params.terminal = {
      ...params.terminal,
      activeMessagePosition: params.admission.activeMessagePosition + params.messages.length - 1,
      rawSeq: params.admission.rawSeq + params.messages.length - 1,
    };

    for (const [index, message] of params.messages.entries()) {
      await engine.ingest({
        sessionId: params.sessionId,
        sessionKey: params.sessionKey,
        message: attachTranscriptEntryMeta(
          { ...message },
          {
            entryId: index === 0 ? params.admission.entryId : `transcript-entry-${index + 1}`,
            parentId: null,
            timestamp: null,
          },
        ),
      });
    }
    expect(await readStoredMessages(engine)).toHaveLength(3);

    await expect(engine.commitTurn(params)).resolves.toEqual({ status: "committed" });
    await expect(engine.commitTurn(params)).resolves.toEqual({ status: "duplicate" });

    expect((await readStoredMessages(engine)).map((message) => message.content)).toEqual([
      "current question",
      "current tool result",
      "current answer",
    ]);
    expect(
      getEngineDatabase(engine)
        .prepare("SELECT count(*) AS count FROM turn_advancements")
        .get(),
    ).toEqual({ count: 1 });
    expect(
      getEngineDatabase(engine)
        .prepare("SELECT message_count FROM turn_advancements WHERE advancement_key = ?")
        .get(params.advancementKey),
    ).toEqual({ message_count: 0 });
  });

  it("aligns a decorated accepted user message with its bare projected admission", async () => {
    const engine = createEngine();
    const params = buildCommitTurnParams();
    await engine.ingest({
      sessionId: params.sessionId,
      sessionKey: params.sessionKey,
      message: attachTranscriptEntryMeta(
        { ...params.messages[0]! },
        {
          entryId: params.admission.entryId,
          parentId: null,
          timestamp: null,
        },
      ),
    });
    params.messages[0] = makeMessage({
      role: "user",
      content: `[Sun 2026-01-01 12:00 GMT+0]\ncurrent question`,
      timestamp: 2_000,
    });

    await expect(engine.commitTurn(params)).resolves.toEqual({ status: "committed" });

    expect((await readStoredMessages(engine)).map((message) => message.content)).toEqual([
      "current question",
      "current answer",
    ]);
    expect(
      getEngineDatabase(engine)
        .prepare("SELECT message_count FROM turn_advancements WHERE advancement_key = ?")
        .get(params.advancementKey),
    ).toEqual({ message_count: 1 });
  });

  it("ingests only the unflushed suffix before recording the receipt", async () => {
    const engine = createEngine();
    const params = buildCommitTurnParams();
    params.messages = [
      makeMessage({ role: "user", content: "current question", timestamp: 2_000 }),
      makeMessage({ role: "tool", content: "current tool result", timestamp: 2_500 }),
      makeMessage({ role: "assistant", content: "current answer", timestamp: 3_000 }),
    ];
    params.terminal = {
      ...params.terminal,
      activeMessagePosition: params.admission.activeMessagePosition + params.messages.length - 1,
      rawSeq: params.admission.rawSeq + params.messages.length - 1,
    };

    await engine.ingest({
      sessionId: params.sessionId,
      sessionKey: params.sessionKey,
      message: attachTranscriptEntryMeta(
        { ...params.messages[0]! },
        {
          entryId: params.admission.entryId,
          parentId: null,
          timestamp: null,
        },
      ),
    });

    await expect(engine.commitTurn(params)).resolves.toEqual({ status: "committed" });

    expect((await readStoredMessages(engine)).map((message) => message.content)).toEqual([
      "current question",
      "current tool result",
      "current answer",
    ]);
    expect(
      getEngineDatabase(engine)
        .prepare("SELECT message_count FROM turn_advancements WHERE advancement_key = ?")
        .get(params.advancementKey),
    ).toEqual({ message_count: 2 });
  });

  it("preserves a later accepted turn that repeats identical content", async () => {
    const engine = createEngine();
    const first = buildCommitTurnParams({ advancementKey: "logical-turn-1" });
    const second = buildCommitTurnParams({ advancementKey: "logical-turn-2" });
    second.admission = {
      ...second.admission,
      entryId: "user-entry-2",
      logicalTurnId: second.advancementKey,
    };
    second.terminal = {
      ...second.terminal,
      entryId: "assistant-entry-2",
      effectiveParentId: second.admission.entryId,
    };

    await expect(engine.commitTurn(first)).resolves.toEqual({ status: "committed" });
    await expect(engine.commitTurn(second)).resolves.toEqual({ status: "committed" });

    expect((await readStoredMessages(engine)).map((message) => message.content)).toEqual([
      "current question",
      "current answer",
      "current question",
      "current answer",
    ]);
    expect(
      getEngineDatabase(engine)
        .prepare("SELECT count(*) AS count FROM turn_advancements")
        .get(),
    ).toEqual({ count: 2 });
  });

  it("preserves recurrent model-authored tool results across committed turns", async () => {
    const engine = createEngine();
    const commands = ["ls /tmp/first", "ls /tmp/second"];

    for (const [index, command] of commands.entries()) {
      const params = buildCommitTurnParams({ advancementKey: `tool-turn-${index + 1}` });
      const startPosition = 41 + index * 4;
      params.admission = {
        ...params.admission,
        activeMessagePosition: startPosition,
        entryId: `user-entry-${index + 1}`,
      };
      params.terminal = {
        ...params.terminal,
        activeMessagePosition: startPosition + 3,
        effectiveParentId: `tool-result-entry-${index + 1}`,
        entryId: `assistant-entry-${index + 1}`,
      };
      params.messages = [
        makeMessage({ role: "user", content: `run ${command}` }),
        makeMessage({
          role: "assistant",
          content: [{ type: "tool_use", id: "exec:101", name: "exec", input: { command } }],
        }),
        makeMessage({
          role: "toolResult",
          toolCallId: "exec:101",
          content: [{ type: "text", text: "(no output)" }],
        }),
        makeMessage({ role: "assistant", content: `finished ${command}` }),
      ];

      await expect(engine.commitTurn(params)).resolves.toEqual({ status: "committed" });
    }

    const stored = await readStoredMessages(engine);
    expect(
      stored.filter((message) => message.role === "tool").map((message) => message.content),
    ).toEqual(["(no output)", "(no output)"]);
    expect(stored).toHaveLength(8);
  });

  it("rejects a terminal anchor outside the supplied message range", async () => {
    const engine = createEngine();
    const params = buildCommitTurnParams();
    params.messages = params.messages.slice(0, 1);

    await expect(engine.commitTurn(params)).rejects.toThrow(
      "turn advancement transcript range is invalid",
    );

    expect(await readStoredMessages(engine)).toHaveLength(0);
    expect(
      getEngineDatabase(engine).prepare("SELECT count(*) AS count FROM turn_advancements").get(),
    ).toEqual({ count: 0 });
  });

  it("returns duplicate without repeating message or context persistence", async () => {
    const engine = createEngine();
    const params = buildCommitTurnParams();

    await expect(engine.commitTurn(params)).resolves.toEqual({ status: "committed" });
    await expect(engine.commitTurn(params)).resolves.toEqual({ status: "duplicate" });

    expect(await readStoredMessages(engine)).toHaveLength(2);
    expect(
      getEngineDatabase(engine).prepare("SELECT count(*) AS count FROM context_items").get(),
    ).toEqual({ count: 2 });
    expect(
      getEngineDatabase(engine).prepare("SELECT count(*) AS count FROM turn_advancements").get(),
    ).toEqual({ count: 1 });
  });

  it("recognizes a beta.1 receipt after the turn-local contract upgrade", async () => {
    const engine = createEngine();
    const params = buildCommitTurnParams();
    await engine.commitTurn(params);
    getEngineDatabase(engine)
      .prepare("UPDATE turn_advancements SET payload_hash = ? WHERE advancement_key = ?")
      .run(BETA_1_RECEIPT_HASH, params.advancementKey);

    await expect(engine.commitTurn(params)).resolves.toEqual({ status: "duplicate" });
    expect(await readStoredMessages(engine)).toHaveLength(2);
  });

  it("keeps the current receipt hash format byte-stable", async () => {
    const engine = createEngine();
    const params = buildCommitTurnParams();

    await engine.commitTurn(params);

    // Receipts written by 1.3.0 must keep matching host retries after upgrade.
    expect(
      getEngineDatabase(engine)
        .prepare("SELECT payload_hash FROM turn_advancements WHERE advancement_key = ?")
        .get(params.advancementKey),
    ).toEqual({ payload_hash: CURRENT_RECEIPT_HASH });
  });

  describe("deeply nested payloads", () => {
    // Deeper than the original recursive canonicalization can walk (~2k), yet
    // within native JSON on every supported Node (~4.1k on Node 22).
    const DEPTH = 3_000;

    /** One synthetic tool result whose JSON block nests `depth` objects deep. */
    function buildDeepToolTurn(leaf: string) {
      let value: unknown = { leaf };
      for (let level = 0; level < DEPTH; level += 1) {
        value = { child: value };
      }
      const deepBlock = { type: "json", value };
      const params = buildCommitTurnParams({ advancementKey: "deep-turn" });
      params.admission = { ...params.admission, logicalTurnId: "deep-turn" };
      params.terminal = {
        ...params.terminal,
        activeMessagePosition: params.admission.activeMessagePosition + 2,
        rawSeq: params.admission.rawSeq + 2,
      };
      params.messages = [
        makeMessage({ role: "user", content: "inspect the tree", timestamp: 2_000 }),
        {
          role: "toolResult",
          toolCallId: "deep-call",
          toolName: "tree",
          content: [{ type: "text", text: "tree result" }, deepBlock],
          isError: false,
          timestamp: 2_500,
        } as unknown as AgentMessage,
        makeMessage({ role: "assistant", content: "tree inspected", timestamp: 3_000 }),
      ];
      // A durable host replays the turn after a JSON round trip.
      return { params: JSON.parse(JSON.stringify(params)) as typeof params, deepBlock };
    }

    it("uses a fixture the original canonicalization could not hash", () => {
      const { params } = buildDeepToolTurn("ok");
      expect(() => canonicalizeTurnPayloadRecursive(params.messages)).toThrow(RangeError);
    });

    beforeEach(() => {
      // The fake transcript host clones events with structuredClone, which
      // recurses per level in V8. Real transcripts are read back from JSON,
      // whose parser does not, so mirror that for these fixtures only.
      vi.spyOn(globalThis, "structuredClone").mockImplementation(
        (value: unknown) => (value === undefined ? value : JSON.parse(JSON.stringify(value))) as never,
      );
    });

    afterEach(() => {
      vi.restoreAllMocks();
    });

    it("commits and replays a JSON-replayable turn without overflowing the stack", async () => {
      const engine = createEngine();
      const { params, deepBlock } = buildDeepToolTurn("ok");

      await expect(engine.commitTurn(params)).resolves.toEqual({ status: "committed" });
      await expect(
        engine.commitTurn(JSON.parse(JSON.stringify(params)) as typeof params),
      ).resolves.toEqual({ status: "duplicate" });

      const stored = await readStoredMessages(engine);
      expect(stored.map((message) => message.role)).toEqual(["user", "tool", "assistant"]);
      const parts = await engine.getConversationStore().getMessageParts(stored[1]!.messageId);
      const deepPart = parts.find((part) => part.partType === "agent");
      // Compare serialized forms: recursive deep equality would overflow here.
      expect(JSON.stringify(JSON.parse(deepPart!.metadata!).raw)).toBe(JSON.stringify(deepBlock));
      expect(
        getEngineDatabase(engine).prepare("SELECT count(*) AS count FROM turn_advancements").get(),
      ).toEqual({ count: 1 });
    });

    it("fails closed when a replay changes a deeply nested leaf", async () => {
      const engine = createEngine();
      await engine.commitTurn(buildDeepToolTurn("ok").params);

      await expect(engine.commitTurn(buildDeepToolTurn("changed").params)).rejects.toThrow(
        "context-engine advancement key collision: deep-turn",
      );
      expect(await readStoredMessages(engine)).toHaveLength(3);
    });
  });

  it("includes the admitted user message in retry identity", async () => {
    const engine = createEngine();
    const params = buildCommitTurnParams();
    await engine.commitTurn(params);
    params.messages[0] = makeMessage({
      role: "user",
      content: "colliding question",
      timestamp: 1_500,
    });

    await expect(engine.commitTurn(params)).rejects.toThrow(
      `context-engine advancement key collision: ${params.advancementKey}`,
    );
    expect((await readStoredMessages(engine)).map((message) => message.content)).toEqual([
      "current question",
      "current answer",
    ]);
  });

  it("acknowledges excluded session turns without writing LCM state", async () => {
    const engine = createEngineWithConfig({
      ignoreSessionPatterns: ["agent:main:durable-turn-session"],
    });
    const params = buildCommitTurnParams();

    await expect(engine.commitTurn(params)).resolves.toEqual({ status: "committed" });
    await expect(engine.commitTurn(params)).resolves.toEqual({ status: "committed" });

    expect(await readStoredMessages(engine)).toHaveLength(0);
    expect(
      getEngineDatabase(engine).prepare("SELECT count(*) AS count FROM context_items").get(),
    ).toEqual({ count: 0 });
    expect(
      getEngineDatabase(engine).prepare("SELECT count(*) AS count FROM turn_advancements").get(),
    ).toEqual({ count: 0 });
  });

  it("acknowledges stateless session turns without writing LCM state", async () => {
    const engine = createEngineWithConfig({
      statelessSessionPatterns: ["agent:main:durable-turn-session"],
      skipStatelessSessions: true,
    });
    const params = buildCommitTurnParams();

    await expect(engine.commitTurn(params)).resolves.toEqual({ status: "committed" });
    await expect(engine.commitTurn(params)).resolves.toEqual({ status: "committed" });

    expect(await readStoredMessages(engine)).toHaveLength(0);
    expect(
      getEngineDatabase(engine).prepare("SELECT count(*) AS count FROM context_items").get(),
    ).toEqual({ count: 0 });
    expect(
      getEngineDatabase(engine).prepare("SELECT count(*) AS count FROM turn_advancements").get(),
    ).toEqual({ count: 0 });
  });

  it.each([
    { name: "normalized prompt including cache", usage: {
      input: 190_000, cacheRead: 30_000, contextUsage: { state: "available", promptTokens: 225_308 },
    }, expected: 225_308 },
    { name: "legacy usage", usage: { input: 190_000, cacheRead: 30_000 }, expected: 220_000 },
    { name: "runtime precedence", usage: { input: 225_308 }, runtime: 200_000, expected: 200_000 },
    { name: "unavailable measurement", usage: { input: 225_308, contextUsage: { state: "unavailable" } } },
    { name: "under threshold", usage: { input: 10_000 } },
  ])("checks host prompt pressure on commit: $name", async ({ usage, runtime, expected }) => {
    const engine = createEngineWithConfig({ contextThreshold: 0.75 });
    const params = buildCommitTurnParams();
    params.runtimeSettings = {
      schemaVersion: 1, executionHost: { id: "openclaw-embedded", label: "OpenClaw" },
      limits: { promptTokenBudget: 237_982 },
    };
    params.runtimeContext = runtime ? { currentTokenCount: runtime } : {};
    Object.assign(params.messages[1], { usage });
    await engine.commitTurn(params);
    const conversation = await engine.getConversationStore().getConversationBySessionId(params.sessionId);
    const debt = await engine.getCompactionMaintenanceStore()
      .getConversationCompactionMaintenance(conversation!.conversationId);
    if (expected) {
      expect(debt).toMatchObject({ reason: "threshold", currentTokenCount: expected, tokenBudget: 237_982 });
    } else {
      expect(debt?.reason).not.toBe("threshold");
    }
  });

  it("records deferred compaction debt after a durable turn commit", async () => {
    const engine = createEngineWithConfig({
      proactiveThresholdCompactionMode: "inline",
    });
    const params = buildCommitTurnParams();
    params.runtimeContext = {
      currentTokenCount: 1_000,
      tokenBudget: 100,
    };

    await expect(engine.commitTurn(params)).resolves.toEqual({ status: "committed" });

    const conversation = await engine
      .getConversationStore()
      .getConversationBySessionId(params.sessionId);
    expect(conversation).not.toBeNull();
    const maintenance = await engine
      .getCompactionMaintenanceStore()
      .getConversationCompactionMaintenance(conversation!.conversationId);
    expect(maintenance).toMatchObject({
      currentTokenCount: 1_000,
      reason: "threshold",
      tokenBudget: 100,
    });
  });

  it("inherits the effective OpenClaw model during a context-free durable commit", async () => {
    const complete = vi.fn(async (_input: unknown) => ({
      content: [{ type: "text", text: "default-model summary" }],
    }));
    const resolveModel = vi.fn((modelRef?: string) => {
      expect(modelRef).toBeUndefined();
      return { provider: "openai-codex", model: "gpt-5.5" };
    });
    const engine = createEngineWithDeps(
      {
        freshTailCount: 1,
        leafChunkTokens: 120,
        maxSweepIterations: 1,
      },
      { complete, resolveModel },
    );
    const params = buildCommitTurnParams({ advancementKey: "default-model-turn" });
    await seedBacklogContext(engine, params.sessionId, [120, 120]);

    await expect(engine.commitTurn(params)).resolves.toEqual({ status: "committed" });
    expect(complete).not.toHaveBeenCalled();
    await engine.maintain({
      sessionId: params.sessionId, sessionKey: params.sessionKey, sessionFile: "unused",
      runtimeContext: { allowDeferredCompactionExecution: true },
    });

    const conversation = await engine
      .getConversationStore()
      .getConversationBySessionId(params.sessionId);
    expect(conversation).not.toBeNull();
    // maxSweepIterations=1 allows planning only in the first host pass.
    // Resume in a new owned pass, not a detached retry after the first returns.
    expect(complete).not.toHaveBeenCalled();
    await engine.maintain({
      sessionId: params.sessionId, sessionKey: params.sessionKey, sessionFile: "unused",
      runtimeContext: { allowDeferredCompactionExecution: true },
    });
    await vi.waitFor(async () => {
      expect(complete.mock.calls.length).toBeGreaterThan(0);
      const batch = await engine
        .getPendingSummaryStore()
        .getActiveBatchForConversation(conversation!.conversationId);
      expect(batch?.model).toBe("gpt-5.5");
    });
    expect(resolveModel).toHaveBeenCalledWith(undefined, undefined);
    expect(complete.mock.calls[0]?.[0]).toMatchObject({
      provider: "openai-codex",
      model: "gpt-5.5",
    });
  });

  it("retains raw pending work when a context-free durable commit cannot resolve a model", async () => {
    const complete = vi.fn(async () => ({
      content: [{ type: "text", text: "unexpected summary" }],
    }));
    const warn = vi.fn();
    const engine = createEngineWithDeps(
      {
        freshTailCount: 1,
        leafChunkTokens: 120,
        maxSweepIterations: 1,
      },
      {
        complete,
        resolveModel: vi.fn(() => {
          throw new Error("no model configured");
        }),
        log: {
          info: vi.fn(),
          warn,
          error: vi.fn(),
          debug: vi.fn(),
        },
      },
    );
    const params = buildCommitTurnParams({ advancementKey: "missing-model-turn" });
    await seedBacklogContext(engine, params.sessionId, [120, 120]);

    await expect(engine.commitTurn(params)).resolves.toEqual({ status: "committed" });
    expect(complete).not.toHaveBeenCalled();
    await engine.maintain({
      sessionId: params.sessionId, sessionKey: params.sessionKey, sessionFile: "unused",
      runtimeContext: { allowDeferredCompactionExecution: true },
    });

    await vi.waitFor(() => {
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining(
          "emergency truncation disabled for automatic pending preparation",
        ),
      );
    });
    const conversation = await engine
      .getConversationStore()
      .getConversationBySessionId(params.sessionId);
    expect(conversation).not.toBeNull();
    await expect(
      engine.getSummaryStore().getSummariesByConversation(conversation!.conversationId),
    ).resolves.toHaveLength(0);
    await expect(
      engine
        .getPendingSummaryStore()
        .getActiveBatchForConversation(conversation!.conversationId),
    ).resolves.toBeNull();
    expect(complete).not.toHaveBeenCalled();
  });

  it("fails closed when the same advancement key carries a different payload", async () => {
    const engine = createEngine();
    const params = buildCommitTurnParams();
    await engine.commitTurn(params);

    await expect(
      engine.commitTurn(buildCommitTurnParams({ answer: "colliding answer" })),
    ).rejects.toThrow(`context-engine advancement key collision: ${params.advancementKey}`);

    expect((await readStoredMessages(engine)).map((message) => message.content)).toEqual([
      "current question",
      "current answer",
    ]);
  });

  it("rolls back messages, context, and ledger together when persistence fails", async () => {
    const engine = createEngine();
    const privateEngine = engine as unknown as {
      ingestSingle: (params: Record<string, unknown>) => Promise<{ ingested: boolean }>;
    };
    const originalIngest = privateEngine.ingestSingle.bind(privateEngine);
    const ingestSpy = vi
      .spyOn(privateEngine, "ingestSingle")
      .mockImplementationOnce(async (params) => {
        await originalIngest(params);
        throw new Error("injected persistence failure");
      });

    await expect(engine.commitTurn(buildCommitTurnParams())).rejects.toThrow(
      "injected persistence failure",
    );
    expect(await readStoredMessages(engine)).toHaveLength(0);
    expect(
      getEngineDatabase(engine).prepare("SELECT count(*) AS count FROM context_items").get(),
    ).toEqual({ count: 0 });
    expect(
      getEngineDatabase(engine).prepare("SELECT count(*) AS count FROM turn_advancements").get(),
    ).toEqual({ count: 0 });

    ingestSpy.mockRestore();
    await expect(engine.commitTurn(buildCommitTurnParams())).resolves.toEqual({
      status: "committed",
    });
    expect(await readStoredMessages(engine)).toHaveLength(2);
  });

  it("recognizes a committed advancement after the engine restarts", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "lossless-claw-durable-turn-"));
    tempDirs.push(tempDir);
    const databasePath = join(tempDir, "lcm.db");
    const firstEngine = createEngineAtDatabasePath(databasePath);
    const params = buildCommitTurnParams();
    await firstEngine.commitTurn(params);
    closeLcmConnection(databasePath);

    const restartedEngine = createEngineAtDatabasePath(databasePath);
    await expect(restartedEngine.commitTurn(params)).resolves.toEqual({ status: "duplicate" });
    expect(await readStoredMessages(restartedEngine)).toHaveLength(2);
  });
});
