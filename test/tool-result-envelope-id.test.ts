import type { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentMessage } from "../src/openclaw-bridge.js";
import { attachTranscriptEntryMeta } from "../src/transcript.js";
import { cleanupEngineTestState, createEngine } from "./helpers.js";

afterEach(cleanupEngineTestState);

const MISSING_RESULT = "[lossless-claw] missing tool result";

const toolCall = {
  role: "assistant",
  content: [{ type: "toolCall", id: "call_real", name: "exec", arguments: { command: "ls" } }],
} as AgentMessage;

// The envelope id pairs this result with its call; the text block `id` is an
// unrelated provider block id.
const toolResult = (blockId = "block_1") =>
  ({
    role: "toolResult",
    toolCallId: "call_real",
    toolName: "exec",
    isError: false,
    content: [{ type: "text", text: "real exec output", id: blockId }],
  }) as AgentMessage;

function db(engine: ReturnType<typeof createEngine>): DatabaseSync {
  return (engine as unknown as { db: DatabaseSync }).db;
}

describe("tool result envelope id precedence", () => {
  it("assembles the real output when a text block id differs from the envelope id", async () => {
    const engine = createEngine();
    const sessionId = "envelope-id-assembly";
    await engine.ingest({ sessionId, message: { role: "user", content: "run ls" } as AgentMessage });
    await engine.ingest({ sessionId, message: toolCall });
    await engine.ingest({ sessionId, message: toolResult() });

    const result = await engine.assemble({ sessionId, messages: [], tokenBudget: 10_000 });
    const results = result.messages.filter((message) => message.role === "toolResult");
    expect(results).toHaveLength(1);
    expect((results[0] as { toolCallId?: string }).toolCallId).toBe("call_real");
    expect(JSON.stringify(result.messages)).not.toContain(MISSING_RESULT);
    expect(JSON.stringify(results[0]!.content)).toContain("real exec output");

    const store = engine.getConversationStore();
    const conversation = await store.getConversationBySessionId(sessionId);
    const messages = await store.getMessages(conversation!.conversationId);
    const parts = await store.getMessageParts(messages[2]!.messageId);
    expect(parts[0]!.toolCallId).toBe("call_real");
  });

  it("treats an exact replay of a row stored with the envelope id as a duplicate", async () => {
    const engine = createEngine();
    const sessionId = "envelope-id-replay";
    const message = attachTranscriptEntryMeta(toolResult(), {
      entryId: "envelope-id-entry",
      parentId: null,
      timestamp: null,
    });
    await engine.ingest({ sessionId, message: toolCall });
    await expect(engine.ingest({ sessionId, message })).resolves.toEqual({ ingested: true });

    const store = engine.getConversationStore();
    const conversation = await store.getConversationBySessionId(sessionId);
    const before = await store.getMessages(conversation!.conversationId);
    expect(before).toHaveLength(2);
    // Pin the row to the shape main stores: the envelope id in the id column.
    db(engine)
      .prepare("UPDATE message_parts SET tool_call_id = ? WHERE message_id = ?")
      .run("call_real", before[1]!.messageId);
    const storedParts = await store.getMessageParts(before[1]!.messageId);

    await expect(engine.ingest({ sessionId, message })).resolves.toEqual({ ingested: false });
    const after = await store.getMessages(conversation!.conversationId);
    expect(after).toEqual(before);
    expect(await store.getMessageParts(before[1]!.messageId)).toEqual(storedParts);
    const trust = db(engine)
      .prepare("SELECT trust_state FROM message_transcript_anchor_trust WHERE message_id = ?")
      .get(before[1]!.messageId) as { trust_state?: string } | undefined;
    expect(trust?.trust_state).not.toBe("suspect");
  });
});
