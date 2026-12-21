import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runLcmMigrations } from "../src/db/migration.js";
import { estimateTokens } from "../src/estimate-tokens.js";
import { ConversationStore } from "../src/store/conversation-store.js";

// LoCoMo conv-26, session 1, D1:1 and D1:2. Only Melanie mentions Caroline.
// https://github.com/snap-research/locomo/blob/3eb6f2c585f5e1699204e3c3bdf7adc5c28cb376/data/locomo10.json#L1652-L1662
const first = "Hey Mel! Good to see you! How have you been?";
const second = "Hey Caroline! Good to see you! I'm swamped with the kids & work. What's up with you? Anything new?";

describe("message sender search", () => {
  let db: DatabaseSync;
  let store: ConversationStore;
  let conversationId: number;

  beforeEach(async () => {
    db = new DatabaseSync(":memory:");
    runLcmMigrations(db);
    store = new ConversationStore(db);
    ({ conversationId } = await store.createConversation({ sessionId: "conv-26/session_1" }));
  });

  afterEach(() => db.close());

  function message(seq: number, content: string, senderName?: string) {
    return {
      conversationId,
      seq,
      role: "user" as const,
      content,
      tokenCount: estimateTokens(content),
      openClawSenderMetadata: senderName ? { senderName } : null,
    };
  }

  it("distinguishes a speaker from a mention without changing either snippet", async () => {
    await store.createMessagesBulk([message(1, first, "Caroline"), message(2, second, "Melanie")]);
    const input = { conversationId, mode: "full_text" as const, query: "Caroline" };
    const hits = await store.searchMessages(input);
    expect(hits).toHaveLength(2);
    expect(hits).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ senderName: "Caroline", snippet: first }),
        expect.objectContaining({ senderName: "Melanie", snippet: second }),
      ]),
    );
    const regex = await store.searchMessages({ ...input, mode: "regex" });
    expect(regex).toMatchObject([{ senderName: "Melanie", snippet: "Caroline" }]);
  });

  it("picks up a sender supplied later by the transcript", async () => {
    const { messageId } = await store.createMessage(message(1, first));
    const input = { conversationId, mode: "full_text" as const, query: "Caroline" };
    expect(await store.searchMessages(input)).toEqual([]);
    const [legacy] = await store.searchMessages({ ...input, query: "Mel" });
    expect(legacy).not.toHaveProperty("senderName");
    await store.restampTranscriptEntryId(messageId, "D1:1", { senderName: "Caroline" });
    expect(await store.searchMessages(input)).toMatchObject([{ messageId, senderName: "Caroline" }]);
    const fallback = new ConversationStore(db, { fts5Available: false });
    expect(await fallback.searchMessages({ ...input, query: "Caroline Mel" })).toMatchObject([
      { messageId, senderName: "Caroline", snippet: first },
    ]);
  });

  it("reseeds a content-only index and keeps the original message across migrations", async () => {
    const { messageId } = await store.createMessage(message(1, first, "Caroline"));
    db.exec(`
      DROP TABLE messages_fts;
      CREATE VIRTUAL TABLE messages_fts USING fts5(content, tokenize='porter unicode61');
      INSERT INTO messages_fts(rowid, content) SELECT message_id, content FROM messages;
    `);
    runLcmMigrations(db);
    runLcmMigrations(db);
    const rows = db
      .prepare("SELECT rowid, content FROM messages_fts WHERE messages_fts MATCH 'Caroline'")
      .all();
    expect(rows).toEqual([{ rowid: messageId, content: first }]);
    expect((await store.getMessageById(messageId))?.content).toBe(first);
  });
});
