import { createHash } from "node:crypto";
import { extractFileIdsFromContent } from "../src/large-files.js";
import { SummaryStore } from "../src/store/summary-store.js";
import { DatabaseSync } from "node:sqlite";
import { existsSync, linkSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runSessionMigration } from "../src/migrate-sessions.js";
import { HERMES_INLINE_BYTES, hermesPrefixHash, iterateHermesRows, iterateHermesMessages, readHermesTranscript } from "../src/hermes-transcript.js";
import { closeLcmConnection, createLcmDatabaseConnection } from "../src/db/connection.js";
import { ConversationStore } from "../src/store/conversation-store.js";
import { ContextAssembler } from "../src/assembler.js";
import { resolveLeafSummaryMessageContent } from "../src/compaction.js";
import { filterPersistedRawIdReplayBatch } from "../src/raw-id-replay-filter.js";
import type { AgentMessage } from "../src/openclaw-bridge.js";

const roots: string[] = [];
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "lcm-hermes-synthetic-"));
  roots.push(root);
  const file = join(root, "state.db");
  const dbPath = join(root, "lcm.db");
  const db = new DatabaseSync(file);
  db.exec(readFileSync(new URL("./fixtures/hermes-schema.sql", import.meta.url), "utf8"));
  db.exec("INSERT INTO sessions(id, source, started_at, system_prompt) VALUES ('selected', 'cli', 1000, 'private prompt excluded'), ('other', 'cli', 1000, NULL)");
  db.exec("INSERT INTO messages(session_id, role, content, timestamp) VALUES ('selected', 'user', 'early canary', 1001), ('other', 'user', 'other session excluded', 1000)");
  const options = { sourceFormat: "hermes" as const, files: [file], hermesSessionId: "selected",
    sessionId: "target", sessionKey: "agent:main:hermes", dbPath, stateDir: root };
  return { root, file, dbPath, db, options };
}

function query(dbPath: string, sql: string) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try { return db.prepare(sql).all(); } finally { db.close(); }
}

afterEach(() => {
  vi.restoreAllMocks();
  closeLcmConnection();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("Hermes selected-session import", () => {
  it("dry-runs without creating a destination or changing the source", async () => {
    const f = fixture(); f.db.close();
    const before = readFileSync(f.file);
    const result = await runSessionMigration(f.options);
    expect(result.files[0]).toMatchObject({ status: "would-import", candidateMessages: 1 });
    expect(existsSync(f.dbPath)).toBe(false);
    expect(readFileSync(f.file)).toEqual(before);
  });

  it("preserves content, tools, timestamps, raw sidecars, FTS and explicit binding", async () => {
    const f = fixture();
    const calls = JSON.stringify([{ id: "call1", type: "function", function: { name: "lookup", arguments: '{"query":"tool-canary"}' } }]);
    f.db.prepare("INSERT INTO messages(session_id,role,content,tool_calls,timestamp,reasoning_content,reasoning_details,display_identity) VALUES ('selected','assistant',NULL,?,1002,'thinking','{opaque}',?)").run(calls, Buffer.from([1, 2]));
    f.db.exec("INSERT INTO messages(session_id,role,content,tool_call_id,tool_name,timestamp) VALUES ('selected','tool','tool output canary','call1','lookup',1003)");
    f.db.prepare("INSERT INTO messages(session_id,role,content,timestamp) VALUES ('selected','assistant',?,1004)").run('\0json:' + JSON.stringify([{ type: "text", text: "structured reply" }, { type: "image_url", image_url: { url: "https://example.invalid/image" } }]));
    f.db.close();
    const result = await runSessionMigration({ ...f.options, apply: true });
    expect(result.errorFiles).toBe(0);
    expect(result.importedMessages).toBe(4);
    expect(query(f.dbPath, "SELECT session_id, session_key FROM conversations")[0]).toMatchObject({ session_id: "target", session_key: "agent:main:hermes" });
    const rows = query(f.dbPath, "SELECT role, content, transcript_entry_id, created_at FROM messages ORDER BY seq");
    expect(rows.map((row) => row.role)).toEqual(["user", "assistant", "tool", "assistant"]);
    expect(rows[1].content).toContain("tool-canary");
    expect(rows[2].content).toContain("tool output canary");
    expect(rows.every((row) => row.transcript_entry_id === null)).toBe(true);
    expect(String(rows[0].created_at)).toContain("1970-01-01 00:16:41");
    const metadata = query(f.dbPath, "SELECT metadata FROM message_parts WHERE json_extract(metadata, '$.hermesSource.rowId') IS NOT NULL")
      .map((part) => JSON.parse(String(part.metadata)).hermesSource);
    expect(metadata[1].sourceRecord.tool_calls).toBe(calls);
    expect(metadata[1].sourceRecord.display_identity).toEqual({ encoding: "base64", data: "AQI=" });
    expect(JSON.stringify(metadata)).not.toContain("private prompt excluded");
    expect(query(f.dbPath, "SELECT * FROM messages_fts WHERE messages_fts MATCH 'canary'").length).toBeGreaterThan(0);
    expect(query(f.dbPath, "SELECT * FROM message_parts WHERE tool_call_id = 'call1'").length).toBeGreaterThanOrEqual(2);
  });

  it("backs up, replays without duplicates, and accepts append-only rows despite unrelated session activity", async () => {
    const f = fixture(); f.db.close();
    expect((await runSessionMigration({ ...f.options, apply: true })).importedMessages).toBe(1);
    const replay = await runSessionMigration({ ...f.options, apply: true });
    expect(replay.files[0].status).toBe("up-to-date");
    expect(replay.backupPath && existsSync(replay.backupPath)).toBe(true);
    const source = new DatabaseSync(f.file);
    source.exec("INSERT INTO messages(session_id,role,content,timestamp) VALUES ('other','user','unrelated',1005), ('selected','assistant','new reply',1000)");
    source.exec("UPDATE sessions SET message_count=999 WHERE id='selected'"); source.close();
    expect((await runSessionMigration({ ...f.options, apply: true })).importedMessages).toBe(1);
    expect(query(f.dbPath, "SELECT content FROM messages ORDER BY seq").map((row) => row.content)).toEqual(["early canary", "new reply"]);
  });

  it.each(["rewrite", "truncate", "archival-rewrite", "metadata-rewrite"])("rejects %s without changing imported rows", async (mode) => {
    const f = fixture();
    f.db.exec("INSERT INTO messages(session_id,role,content,timestamp) VALUES ('selected','system','archive canary',1002)"); f.db.close();
    await runSessionMigration({ ...f.options, apply: true });
    const source = new DatabaseSync(f.file);
    source.exec(mode === "rewrite" ? "UPDATE messages SET content='changed' WHERE session_id='selected' AND role='user'"
      : mode === "truncate" ? "DELETE FROM messages WHERE session_id='selected' AND role='system'"
        : mode === "archival-rewrite" ? "UPDATE messages SET content='changed' WHERE session_id='selected' AND role='system'"
          : "UPDATE sessions SET started_at=2000 WHERE id='selected'"); source.close();
    const result = await runSessionMigration({ ...f.options, apply: true });
    expect(result.errorFiles).toBe(1);
    expect(query(f.dbPath, "SELECT content FROM messages")).toEqual([{ content: "early canary" }]);
  });

  it("archives nonconversation/rewound/summary rows but imports compacted originals and explicitly selected hidden sessions", async () => {
    const f = fixture();
    f.db.exec("UPDATE sessions SET hidden=1,archived=1 WHERE id='selected'; UPDATE messages SET active=0,compacted=1 WHERE session_id='selected'");
    f.db.exec("INSERT INTO messages(session_id,role,content,timestamp,active,_compressed_summary) VALUES ('selected','user','rewound',1002,0,0),('selected','user','summary',1003,1,1),('selected','session_meta','meta',1004,1,0)"); f.db.close();
    const source = readHermesTranscript(f.file, "selected");
    expect(source.messages.length).toBe(1); expect(source.archivedRecords.length).toBe(3);
    expect((await runSessionMigration({ ...f.options, apply: true })).importedMessages).toBe(1);
    const db = new DatabaseSync(f.file);
    db.exec("INSERT INTO messages(session_id,role,content,timestamp) VALUES ('selected','system','archive append',1005)"); db.close();
    expect((await runSessionMigration({ ...f.options, apply: true })).files[0].status).toBe("up-to-date");
    expect(JSON.parse(String(query(f.dbPath, "SELECT metadata FROM message_parts ORDER BY ordinal LIMIT 1")[0].metadata)).hermesSource.archivalRowCount).toBe(4);
    expect(query(f.dbPath, "SELECT metadata FROM message_parts WHERE json_extract(metadata, '$.hermesArchive') IS NOT NULL").length).toBe(4);
  });

  it("rejects source/destination aliasing before any schema or backup writes", async () => {
    const f = fixture(); f.db.close(); const alias = join(f.root, "alias.db"); linkSync(f.file, alias);
    await expect(runSessionMigration({ ...f.options, dbPath: alias, apply: true })).rejects.toThrow("different databases");
    expect(readHermesTranscript(f.file, "selected").messages.length).toBe(1);
  });

  it("deduplicates proven compaction clones but preserves genuinely repeated text", async () => {
    const f = fixture();
    f.db.exec("UPDATE messages SET message_uid='stable', active=0, compacted=1 WHERE session_id='selected'");
    f.db.exec("INSERT INTO messages(session_id,role,content,timestamp,message_uid) VALUES ('selected','user','early canary',1001,'stable'), ('selected','user','early canary',1001,'different')"); f.db.close();
    const source = readHermesTranscript(f.file, "selected");
    expect(source.messages.length).toBe(2); expect(source.archivedRecords.length).toBe(1);
    expect((await runSessionMigration({ ...f.options, apply: true })).importedMessages).toBe(2);
    expect((await runSessionMigration({ ...f.options, apply: true })).importedMessages).toBe(0);
  });

  it("reads committed WAL rows and decodes only sentinel-prefixed structured content", async () => {
    const f = fixture(); f.db.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0");
    f.db.prepare("INSERT INTO messages(session_id,role,content,timestamp) VALUES ('selected','user',?,1002)")
      .run('[{"type":"text","text":"literal JSON"}]');
    f.db.prepare("INSERT INTO messages(session_id,role,content,timestamp) VALUES ('selected','assistant',?,1003)")
      .run('\0json:' + JSON.stringify('\0json:literal sentinel'));
    expect(existsSync(f.file + "-wal")).toBe(true);
    expect((await runSessionMigration({ ...f.options, apply: true })).importedMessages).toBe(3);
    // Node 22 truncates direct TEXT reads at NUL; inspect the actual stored bytes.
    expect(query(f.dbPath, "SELECT hex(CAST(content AS BLOB)) AS content_hex FROM messages ORDER BY seq").map((row) => row.content_hex))
      .toEqual(["early canary", '[{"type":"text","text":"literal JSON"}]', '\0json:literal sentinel']
        .map((content) => Buffer.from(content).toString("hex").toUpperCase()));
    f.db.close();
  });

  it("preserves NUL-bearing source text and detects rewrites after NUL in provenance", async () => {
    const f = fixture();
    const content = '\0json:' + JSON.stringify([{ type: "text", text: "structured snowman ☃" }]);
    const reasoning = "before\0after";
    f.db.prepare("UPDATE sessions SET source=? WHERE id='selected'").run("cli\0origin");
    f.db.prepare("UPDATE messages SET content=?, reasoning=?, display_identity=? WHERE session_id='selected'")
      .run(content, reasoning, Buffer.from([0, 255]));
    f.db.close();
    const source = readHermesTranscript(f.file, "selected");
    expect(source.session.source).toBe("cli\0origin");
    expect([...iterateHermesMessages(source)][0].row).toMatchObject({ content, reasoning,
      display_identity: { encoding: "base64", data: "AP8=" } });
    expect([...iterateHermesMessages(source)][0].message.content).toEqual([{ type: "text", text: "structured snowman ☃" }]);
    expect((await runSessionMigration({ ...f.options, apply: true })).importedMessages).toBe(1);
    expect(query(f.dbPath, "SELECT content FROM messages")[0].content).toBe("structured snowman ☃");
    const metadata = JSON.parse(String(query(f.dbPath, "SELECT metadata FROM message_parts ORDER BY ordinal LIMIT 1")[0].metadata));
    expect(metadata.hermesSource.sourceRecord).toMatchObject({ content, reasoning });
    expect((await runSessionMigration({ ...f.options, apply: true })).files[0].status).toBe("up-to-date");
    const db = new DatabaseSync(f.file);
    db.prepare("UPDATE messages SET reasoning=? WHERE session_id='selected'").run("before\0changed"); db.close();
    expect((await runSessionMigration({ ...f.options, apply: true })).errorFiles).toBe(1);
    expect(query(f.dbPath, "SELECT content FROM messages")).toEqual([{ content: "structured snowman ☃" }]);
  });

  it("rejects replay with missing receipts or a second source binding", async () => {
    const f = fixture();
    f.db.exec("INSERT INTO messages(session_id,role,content,timestamp) VALUES ('other','assistant','different source',1002)"); f.db.close();
    await runSessionMigration({ ...f.options, apply: true });
    expect((await runSessionMigration({ ...f.options, hermesSessionId: "other", apply: true })).errorFiles).toBe(1);
    const db = new DatabaseSync(f.dbPath);
    db.exec("UPDATE message_parts SET metadata=json_remove(metadata,'$.hermesSource.acceptedPrefix')"); db.close();
    expect((await runSessionMigration({ ...f.options, apply: true })).errorFiles).toBe(1);
    expect(query(f.dbPath, "SELECT COUNT(*) AS n FROM messages")[0].n).toBe(1);
  });

  it("rejects missing sessions and malformed tool calls before creating a destination", async () => {
    const f = fixture();
    f.db.exec("UPDATE messages SET tool_calls='not json' WHERE session_id='selected'"); f.db.close();
    expect((await runSessionMigration({ ...f.options, apply: true })).errorFiles).toBe(1);
    expect((await runSessionMigration({ ...f.options, hermesSessionId: "missing", apply: true })).errorFiles).toBe(1);
    expect(existsSync(f.dbPath)).toBe(false);
  });

  it("rejects conflicting bindings and native messages in the destination", async () => {
    const f = fixture(); f.db.close();
    await runSessionMigration({ ...f.options, apply: true });
    expect((await runSessionMigration({ ...f.options, sessionKey: "different", apply: true })).files[0].reason).toBe("destination-binding-mismatch");
    const db = createLcmDatabaseConnection(f.dbPath);
    await new ConversationStore(db).createMessage({ conversationId: 1, seq: 2, role: "user", content: "live turn", tokenCount: 2 });
    closeLcmConnection(db);
    expect((await runSessionMigration({ ...f.options, apply: true })).errorFiles).toBe(1);
    expect(query(f.dbPath, "SELECT COUNT(*) AS n FROM messages")[0].n).toBe(2);
  });

  it("rolls back a source change during message persistence", async () => {
    const f = fixture(); f.db.close();
    const original = ConversationStore.prototype.createMessage;
    vi.spyOn(ConversationStore.prototype, "createMessage").mockImplementationOnce(async function(this: ConversationStore, input) {
      const source = new DatabaseSync(f.file);
      source.exec("INSERT INTO messages(session_id,role,content,timestamp) VALUES ('selected','assistant','concurrent',1005)"); source.close();
      return original.call(this, input);
    });
    expect((await runSessionMigration({ ...f.options, apply: true })).errorFiles).toBe(1);
    expect(query(f.dbPath, "SELECT COUNT(*) AS n FROM messages")[0].n).toBe(0);
    expect(query(f.dbPath, "SELECT COUNT(*) AS n FROM conversations")[0].n).toBe(0);
  });

  it.each([
    { hermesSessionId: undefined }, { sessionId: undefined }, { sessionKey: undefined },
    { files: [] }, { files: ["one", "two"] }, { sessionDirs: ["dir"] }, { limit: 1 }, { since: "2020-01-01" },
  ])("validates explicit single-source options before discovery: %j", async (overrides) => {
    await expect(runSessionMigration({ sourceFormat: "hermes", files: ["missing"], hermesSessionId: "selected",
      sessionId: "target", sessionKey: "key", ...overrides })).rejects.toThrow();
  });
});


describe("Hermes runtime read boundary", () => {
  it.each(["split", "inline"])("keeps %s archive data on disk and outside hydrated conversation parts", async (layout) => {
    const f = fixture();
    const text = "Readback ☃\0suffix";
    const block = { type: "text" as const, id: "fixture-block", text };
    f.db.prepare("UPDATE messages SET content=? WHERE session_id='selected'").run("\0json:" + JSON.stringify([block]));
    f.db.exec("INSERT INTO messages(session_id,role,content,api_content,timestamp) VALUES ('selected','assistant',NULL,'archival description',1002)");
    const calls = JSON.stringify([{ id: "fixture-call", type: "function", function: { name: "lookup", arguments: '{"number":7}' } }]);
    f.db.prepare("INSERT INTO messages(session_id,role,tool_calls,reasoning_content,timestamp) VALUES ('selected','assistant',?,'Synthetic thinking',1003)").run(calls);
    f.db.exec("INSERT INTO messages(session_id,role,content,tool_call_id,tool_name,timestamp) VALUES ('selected','tool','seven','fixture-call','lookup',1004)");
    const archive = f.db.prepare("INSERT INTO messages(session_id,role,content,display_identity,timestamp) VALUES ('selected','system',?,?,?)");
    const archivedBytes = Buffer.alloc(HERMES_INLINE_BYTES + 1, 23);
    for (let i = 0; i < 24; i++) archive.run("A".repeat(64 * 1024), i === 0 ? archivedBytes : null, 1005 + i);
    f.db.close();
    expect((await runSessionMigration({ ...f.options, apply: true })).importedMessages).toBe(4);

    const db = createLcmDatabaseConnection(f.dbPath);
    const store = new ConversationStore(db);
    const summaries = new SummaryStore(db);
    const conversation = await store.getConversationBySessionKey(f.options.sessionKey);
    const conversationId = conversation!.conversationId;
    const [user, empty, assistant, tool] = await store.getMessages(conversationId);
    if (layout === "inline") {
      // Construct the legacy storage layout in this disposable destination.
      db.prepare(
        "UPDATE message_parts SET metadata = json_set(metadata, '$.hermesSource.archivedRecords', " +
        "json((SELECT json_group_array(json_extract(metadata, '$.hermesArchive.sourceRecord') ORDER BY ordinal) " +
        "FROM message_parts WHERE substr(part_id, 1, 15) = 'hermes-archive:'))) " +
        "WHERE message_id = ? AND ordinal = 0",
      ).run(user.messageId);
      db.exec("DELETE FROM message_parts WHERE substr(part_id, 1, 15) = 'hermes-archive:'");
    }
    const rawParts = () => db.prepare("SELECT *, hex(CAST(text_content AS BLOB)) AS text_hex FROM message_parts ORDER BY message_id, ordinal").all();
    const before = rawParts();
    expect(before.map((row) => row.metadata).join("").length).toBeGreaterThan(1_500_000);
    const sidecar = db.prepare("SELECT storage_uri FROM large_files WHERE file_name = 'Hermes-display_identity'").get();
    const sidecarPath = String(sidecar!.storage_uri);
    expect(readFileSync(sidecarPath).equals(archivedBytes)).toBe(true);

    const hydrated = await store.getMessagesWithParts([user.messageId, empty.messageId, assistant.messageId, tool.messageId]);
    for (const [id, entry] of hydrated) expect(await store.getMessageParts(id)).toEqual(entry.parts);
    expect(hydrated.get(user.messageId)?.parts.map((part) => part.ordinal)).toEqual([0]);
    expect(hydrated.get(empty.messageId)?.parts).toEqual([]);
    const visibleParts = [...hydrated.values()].flatMap(({ parts }) => parts);
    expect(JSON.stringify(visibleParts).length).toBeLessThan(3_000);
    expect(visibleParts.map((part) => part.metadata).join("")).not.toMatch(/hermesSource|hermesArchive/);
    expect(JSON.parse(hydrated.get(user.messageId)!.parts[0].metadata!).raw).toEqual(block);
    expect(hydrated.get(assistant.messageId)?.parts).toEqual([expect.objectContaining({ toolCallId: "fixture-call", toolName: "lookup" })]);
    expect(await resolveLeafSummaryMessageContent(store, empty)).toBe("");

    const assembled = await new ContextAssembler(store, summaries).assemble({ conversationId, tokenBudget: 10_000 });
    expect(assembled.messages.map((message) => message.role)).toEqual(["user", "assistant", "toolResult"]);
    expect(assembled.messages[0].content).toBe(text);
    expect(JSON.stringify(assembled.messages[1])).toContain("fixture-call");
    expect(JSON.stringify(assembled.messages[1])).toContain("Synthetic thinking");
    expect(JSON.stringify(assembled.messages[2])).toContain("seven");

    const replayMessage: AgentMessage = { role: "user", content: [block], timestamp: 1_001_000 };
    const changedBlock = { ...block, text: "Distinct live text" };
    const distinctMessage: AgentMessage = { ...replayMessage, content: [changedBlock] };
    const filtered = await filterPersistedRawIdReplayBatch({
      db, summaryStore: summaries, largeFilesDir: join(f.root, "lcm-files"),
      log: { warn() {} }, sessionContext: f.options.sessionKey, conversationId,
      sessionId: f.options.sessionId, messages: [replayMessage, distinctMessage],
    });
    expect(filtered).toEqual([distinctMessage]);
    expect(rawParts()).toEqual(before);
    expect(readFileSync(sidecarPath).equals(archivedBytes)).toBe(true);
    closeLcmConnection(db);

    expect((await runSessionMigration({ ...f.options, apply: true })).files[0].status).toBe("up-to-date");
    const wrongTarget = await runSessionMigration({ ...f.options, apply: true, sessionKey: "other-binding" });
    expect(wrongTarget.files[0].reason).toBe("destination-binding-mismatch");
    if (layout === "inline") {
      expect(query(f.dbPath, "SELECT json_array_length(metadata,'$.hermesSource.archivedRecords') AS count FROM message_parts WHERE json_type(metadata,'$.hermesSource.archivedRecords')='array'")).toEqual([{ count: 24 }]);
    }
  });
});

describe("bounded Hermes persistence", () => {
  it("keeps the exact v1 JSON prefix digest without serializing a session", () => {
    const f = fixture(); f.db.close();
    const source = readHermesTranscript(f.file, "selected");
    const rows = [...iterateHermesRows(f.file, "selected")];
    const expected = createHash("sha256").update(JSON.stringify({ session: source.session, rows })).digest("hex");
    expect(source.hash).toBe(expected);
    expect(hermesPrefixHash(source, rows.length)).toBe(expected);
    expect(hermesPrefixHash(source, 0)).toBe(createHash("sha256").update(JSON.stringify({ session: source.session, rows: [] })).digest("hex"));
  });

  it("externalizes oversized TEXT, tool JSON and archival BLOB without truncating original bytes", async () => {
    const f = fixture();
    const text = "\ufeff\0json:" + JSON.stringify([{ type: "text", text: "☃𐐀".repeat(Math.ceil(HERMES_INLINE_BYTES / 7) + 1) }]);
    const calls = JSON.stringify([{ id: "large-call", type: "function", function: { name: "synthetic", arguments: "x".repeat(HERMES_INLINE_BYTES + 1) } }]);
    const blob = Buffer.alloc(HERMES_INLINE_BYTES + 1, 255);
    f.db.prepare("UPDATE messages SET content=?,tool_calls=? WHERE session_id='selected'").run(text, calls);
    f.db.prepare("INSERT INTO messages(session_id,role,content,timestamp,display_identity) VALUES ('selected','system','archive',1002,?)").run(blob);
    f.db.close();
    const source = readHermesTranscript(f.file, "selected");
    const originalRows = [...iterateHermesRows(f.file, "selected")].map((row) => row.role === "user"
      ? { ...row, content: text, tool_calls: calls }
      : { ...row, display_identity: { encoding: "base64", data: blob.toString("base64") } });
    expect(source.hash).toBe(createHash("sha256").update(JSON.stringify({ session: source.session, rows: originalRows })).digest("hex"));
    const dry = await runSessionMigration(f.options);
    expect(dry.files[0]).toMatchObject({ status: "would-import", candidateMessages: 1, externalizedValues: 3, truncatedValues: 0 });
    expect(existsSync(join(f.root, "lcm-files"))).toBe(false);
    const result = await runSessionMigration({ ...f.options, apply: true });
    expect(result.files[0]).toMatchObject({ status: "imported", externalizedValues: 3, truncatedValues: 0 });
    const files = query(f.dbPath, "SELECT file_name, storage_uri, byte_size FROM large_files");
    expect(files.length).toBe(3);
    for (const item of files) {
      const expected = item.file_name === "Hermes-content" ? Buffer.from(text) : item.file_name === "Hermes-tool_calls" ? Buffer.from(calls) : blob;
      expect(readFileSync(String(item.storage_uri)).equals(expected)).toBe(true);
      expect(item.byte_size).toBe(expected.length);
    }
    const projected = String(query(f.dbPath, "SELECT content FROM messages")[0].content);
    expect(extractFileIdsFromContent(projected).length).toBe(2);
    expect((await runSessionMigration({ ...f.options, apply: true })).importedMessages).toBe(0);
    expect(query(f.dbPath, "SELECT count(*) AS n FROM large_files")[0].n).toBe(3);
    const db = new DatabaseSync(f.file);
    db.prepare("UPDATE messages SET content=? WHERE session_id='selected' AND role='user'").run(text + "changed"); db.close();
    expect((await runSessionMigration({ ...f.options, apply: true })).errorFiles).toBe(1);
  }, 30_000);

  it("retains and verifies external files after a rolled-back import and can retry", async () => {
    const f = fixture();
    const text = "x".repeat(HERMES_INLINE_BYTES + 1);
    f.db.prepare("UPDATE messages SET content=? WHERE session_id='selected'").run(text); f.db.close();
    const original = SummaryStore.prototype.insertLargeFile;
    vi.spyOn(SummaryStore.prototype, "insertLargeFile").mockImplementationOnce(async function(this: SummaryStore, input) {
      await original.call(this, input);
      throw new Error("synthetic rollback");
    });
    expect((await runSessionMigration({ ...f.options, apply: true })).errorFiles).toBe(1);
    expect(query(f.dbPath, "SELECT count(*) AS n FROM messages")[0].n).toBe(0);
    expect((await runSessionMigration({ ...f.options, apply: true })).importedMessages).toBe(1);
    expect(query(f.dbPath, "SELECT count(*) AS n FROM large_files")[0].n).toBe(1);
  });
});
