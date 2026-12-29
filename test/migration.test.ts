import { mkdtempSync, rmSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import packageJson from "../package.json" with { type: "json" };
import { closeLcmConnection, getLcmConnection } from "../src/db/connection.js";
import * as features from "../src/db/features.js";
import {
  BINARY_SCHEMA_VERSION,
  LcmSchemaVersionError,
  runLcmMigrations,
} from "../src/db/migration.js";
import { buildMessageIdentityHash } from "../src/store/message-identity.js";

const tempDirs: string[] = [];

afterEach(() => {
  closeLcmConnection();
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** Create an isolated file-backed database for migration tests. */
function createTestDb(fileName: string) {
  const tempDir = mkdtempSync(join(tmpdir(), "lossless-claw-migration-"));
  tempDirs.push(tempDir);
  const dbPath = join(tempDir, fileName);
  return getLcmConnection(dbPath);
}

function legacyRawMessageIdentityHash(role: string, content: string): string {
  return createHash("sha256")
    .update(role)
    .update("\u0000")
    .update(content)
    .digest("hex");
}

function openClawInboundMetadataContent(params: {
  messageId: string;
  senderName: string;
  text: string;
  historyCount?: number;
}): string {
  return [
    "Conversation info (untrusted metadata):",
    "```json",
    JSON.stringify({
      chat_id: "telegram:chat-1",
      message_id: params.messageId,
      timestamp: "2026-06-16T00:00:00.000Z",
      history_count: params.historyCount,
    }),
    "```",
    "",
    "Sender (untrusted metadata):",
    "```json",
    JSON.stringify({ name: params.senderName }),
    "```",
    "",
    params.text,
  ].join("\n");
}

function legacyCanonicalOpenClawIdentityContentWithRecap(params: {
  senderName: string;
  trailingContent: string;
  historyCount: number;
}): string {
  return [
    "Conversation info (untrusted metadata):",
    "```json",
    JSON.stringify({ chat_id: "telegram:chat-1", history_count: params.historyCount }),
    "```",
    "",
    "Sender (untrusted metadata):",
    "```json",
    JSON.stringify({ name: params.senderName }),
    "```",
    "",
    params.trailingContent,
  ].join("\n");
}

/**
 * Seed a pre-depth/pre-metadata summaries schema so startup migrations have
 * real legacy rows to backfill.
 */
function seedLegacySummaryGraph(db: ReturnType<typeof getLcmConnection>): void {
  db.exec(`
    CREATE TABLE conversations (
      conversation_id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL,
      title TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE summaries (
      summary_id TEXT PRIMARY KEY,
      conversation_id INTEGER NOT NULL REFERENCES conversations(conversation_id) ON DELETE CASCADE,
      kind TEXT NOT NULL CHECK (kind IN ('leaf', 'condensed')),
      content TEXT NOT NULL,
      token_count INTEGER NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      file_ids TEXT NOT NULL DEFAULT '[]'
    );

    CREATE TABLE messages (
      message_id INTEGER PRIMARY KEY AUTOINCREMENT,
      conversation_id INTEGER NOT NULL REFERENCES conversations(conversation_id) ON DELETE CASCADE,
      seq INTEGER NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('system', 'user', 'assistant', 'tool')),
      content TEXT NOT NULL,
      token_count INTEGER NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE (conversation_id, seq)
    );

    CREATE TABLE summary_messages (
      summary_id TEXT NOT NULL REFERENCES summaries(summary_id) ON DELETE CASCADE,
      message_id INTEGER NOT NULL REFERENCES messages(message_id) ON DELETE RESTRICT,
      ordinal INTEGER NOT NULL,
      PRIMARY KEY (summary_id, message_id)
    );

    CREATE TABLE summary_parents (
      summary_id TEXT NOT NULL REFERENCES summaries(summary_id) ON DELETE CASCADE,
      parent_summary_id TEXT NOT NULL REFERENCES summaries(summary_id) ON DELETE RESTRICT,
      ordinal INTEGER NOT NULL,
      PRIMARY KEY (summary_id, parent_summary_id)
    );
  `);

  db.prepare(`INSERT INTO conversations (conversation_id, session_id) VALUES (?, ?)`).run(
    1,
    "legacy-session",
  );

  db.prepare(
    `INSERT INTO summaries (summary_id, conversation_id, kind, content, token_count, created_at, file_ids)
     VALUES (?, ?, ?, ?, ?, ?, '[]')`,
  ).run("sum-leaf", 1, "leaf", "leaf", 10, "2026-01-01 09:00:00");
  db.prepare(
    `INSERT INTO summaries (summary_id, conversation_id, kind, content, token_count, created_at, file_ids)
     VALUES (?, ?, ?, ?, ?, ?, '[]')`,
  ).run("sum-condensed", 1, "condensed", "condensed", 20, "2026-01-01 10:00:00");

  db.prepare(
    `INSERT INTO messages (message_id, conversation_id, seq, role, content, token_count, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(1, 1, 1, "user", "hello", 4, "2026-01-01 08:00:00");
  db.prepare(
    `INSERT INTO summary_messages (summary_id, message_id, ordinal)
     VALUES (?, ?, ?)`,
  ).run("sum-leaf", 1, 0);
  db.prepare(
    `INSERT INTO summary_parents (summary_id, parent_summary_id, ordinal)
     VALUES (?, ?, ?)`,
  ).run("sum-condensed", "sum-leaf", 0);
}

describe("runLcmMigrations summary depth backfill", () => {
  it("adds deferred compaction retry and resolution columns without rewriting legacy maintenance rows", () => {
    const db = createTestDb("legacy-maintenance.db");
    db.exec(`
      CREATE TABLE conversations (
        conversation_id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        title TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE TABLE conversation_compaction_maintenance (
        conversation_id INTEGER PRIMARY KEY REFERENCES conversations(conversation_id) ON DELETE CASCADE,
        pending INTEGER NOT NULL DEFAULT 0,
        requested_at TEXT,
        reason TEXT,
        running INTEGER NOT NULL DEFAULT 0,
        last_started_at TEXT,
        last_finished_at TEXT,
        last_failure_summary TEXT,
        token_budget INTEGER,
        current_token_count INTEGER,
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
    `);
    db.prepare(`INSERT INTO conversations (conversation_id, session_id, title) VALUES (?, ?, ?)`).run(
      1,
      "legacy-maintenance-session",
      "valuable legacy conversation",
    );
    db.prepare(
      `INSERT INTO conversation_compaction_maintenance (
         conversation_id,
         pending,
         requested_at,
         reason,
         running,
         last_started_at,
         last_finished_at,
         last_failure_summary,
         token_budget,
         current_token_count
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      1,
      1,
      "2026-05-31T12:00:00.000Z",
      "threshold",
      0,
      "2026-05-31T12:01:00.000Z",
      "2026-05-31T12:02:00.000Z",
      "provider timeout",
      4096,
      3500,
    );

    runLcmMigrations(db);

    const columns = db
      .prepare(`PRAGMA table_info(conversation_compaction_maintenance)`)
      .all() as Array<{ name?: string }>;
    expect(columns.some((column) => column.name === "projected_token_count")).toBe(true);
    expect(columns.some((column) => column.name === "raw_tokens_outside_tail")).toBe(true);
    expect(columns.some((column) => column.name === "retry_attempts")).toBe(true);
    expect(columns.some((column) => column.name === "next_attempt_after")).toBe(true);
    expect(columns.some((column) => column.name === "context_threshold")).toBe(true);
    expect(columns.some((column) => column.name === "context_threshold_source")).toBe(true);
    expect(columns.some((column) => column.name === "context_fresh_tail_count")).toBe(true);
    expect(columns.some((column) => column.name === "context_leaf_chunk_tokens")).toBe(true);
    expect(columns.some((column) => column.name === "resolution_reason")).toBe(true);
    expect(columns.some((column) => column.name === "resolved_at")).toBe(true);
    expect(columns.some((column) => column.name === "maintenance_revision")).toBe(true);

    const row = db
      .prepare(
        `SELECT pending, requested_at, reason, running, last_started_at, last_finished_at, last_failure_summary, token_budget, current_token_count, retry_attempts, next_attempt_after, context_threshold, context_threshold_source, context_fresh_tail_count, context_leaf_chunk_tokens, resolution_reason, resolved_at, maintenance_revision
         FROM conversation_compaction_maintenance
         WHERE conversation_id = 1`,
      )
      .get() as {
      pending: number;
      requested_at: string;
      reason: string;
      running: number;
      last_started_at: string;
      last_finished_at: string;
      last_failure_summary: string;
      token_budget: number;
      current_token_count: number;
      retry_attempts: number;
      next_attempt_after: string | null;
      context_threshold: number | null;
      context_threshold_source: string | null;
      context_fresh_tail_count: number | null;
      context_leaf_chunk_tokens: number | null;
      resolution_reason: string | null;
      resolved_at: string | null;
      maintenance_revision: number;
    };
    expect(row).toEqual({
      pending: 1,
      requested_at: "2026-05-31T12:00:00.000Z",
      reason: "threshold",
      running: 0,
      last_started_at: "2026-05-31T12:01:00.000Z",
      last_finished_at: "2026-05-31T12:02:00.000Z",
      last_failure_summary: "provider timeout",
      token_budget: 4096,
      current_token_count: 3500,
      retry_attempts: 0,
      next_attempt_after: null,
      context_threshold: null,
      context_threshold_source: null,
      context_fresh_tail_count: null,
      context_leaf_chunk_tokens: null,
      resolution_reason: null,
      resolved_at: null,
      maintenance_revision: 0,
    });
    expect(
      db.prepare(`SELECT session_id, title FROM conversations WHERE conversation_id = 1`).get(),
    ).toEqual({
      session_id: "legacy-maintenance-session",
      title: "valuable legacy conversation",
    });
  });

  it("adds depth and metadata from summary lineage", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "lossless-claw-migration-"));
    tempDirs.push(tempDir);
    const dbPath = join(tempDir, "legacy.db");
    const db = getLcmConnection(dbPath);

    db.exec(`
      CREATE TABLE conversations (
        conversation_id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        title TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE TABLE summaries (
        summary_id TEXT PRIMARY KEY,
        conversation_id INTEGER NOT NULL REFERENCES conversations(conversation_id) ON DELETE CASCADE,
        kind TEXT NOT NULL CHECK (kind IN ('leaf', 'condensed')),
        content TEXT NOT NULL,
        token_count INTEGER NOT NULL,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        file_ids TEXT NOT NULL DEFAULT '[]'
      );

      CREATE TABLE messages (
        message_id INTEGER PRIMARY KEY AUTOINCREMENT,
        conversation_id INTEGER NOT NULL REFERENCES conversations(conversation_id) ON DELETE CASCADE,
        seq INTEGER NOT NULL,
        role TEXT NOT NULL CHECK (role IN ('system', 'user', 'assistant', 'tool')),
        content TEXT NOT NULL,
        token_count INTEGER NOT NULL,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        UNIQUE (conversation_id, seq)
      );

      CREATE TABLE summary_messages (
        summary_id TEXT NOT NULL REFERENCES summaries(summary_id) ON DELETE CASCADE,
        message_id INTEGER NOT NULL REFERENCES messages(message_id) ON DELETE RESTRICT,
        ordinal INTEGER NOT NULL,
        PRIMARY KEY (summary_id, message_id)
      );

      CREATE TABLE summary_parents (
        summary_id TEXT NOT NULL REFERENCES summaries(summary_id) ON DELETE CASCADE,
        parent_summary_id TEXT NOT NULL REFERENCES summaries(summary_id) ON DELETE RESTRICT,
        ordinal INTEGER NOT NULL,
        PRIMARY KEY (summary_id, parent_summary_id)
      );
    `);

    db.prepare(`INSERT INTO conversations (conversation_id, session_id) VALUES (?, ?)`).run(
      1,
      "legacy-session",
    );

    const insertSummaryStmt = db.prepare(
      `INSERT INTO summaries (summary_id, conversation_id, kind, content, token_count, file_ids)
       VALUES (?, ?, ?, ?, ?, '[]')`,
    );
    insertSummaryStmt.run("sum_leaf_a", 1, "leaf", "leaf-a", 10);
    insertSummaryStmt.run("sum_leaf_b", 1, "leaf", "leaf-b", 10);
    insertSummaryStmt.run("sum_condensed_1", 1, "condensed", "condensed-1", 10);
    insertSummaryStmt.run("sum_condensed_2", 1, "condensed", "condensed-2", 10);
    insertSummaryStmt.run("sum_condensed_orphan", 1, "condensed", "condensed-orphan", 10);

    const insertMessageStmt = db.prepare(
      `INSERT INTO messages (message_id, conversation_id, seq, role, content, token_count, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    insertMessageStmt.run(1, 1, 1, "user", "m1", 5, "2026-01-01 10:00:00");
    insertMessageStmt.run(2, 1, 2, "assistant", "m2", 5, "2026-01-01 11:30:00");
    insertMessageStmt.run(3, 1, 3, "user", "m3", 5, "2026-01-01 12:45:00");

    const linkMessageStmt = db.prepare(
      `INSERT INTO summary_messages (summary_id, message_id, ordinal)
       VALUES (?, ?, ?)`,
    );
    linkMessageStmt.run("sum_leaf_a", 1, 0);
    linkMessageStmt.run("sum_leaf_a", 2, 1);
    linkMessageStmt.run("sum_leaf_b", 3, 0);

    const linkStmt = db.prepare(
      `INSERT INTO summary_parents (summary_id, parent_summary_id, ordinal)
       VALUES (?, ?, ?)`,
    );
    linkStmt.run("sum_condensed_1", "sum_leaf_a", 0);
    linkStmt.run("sum_condensed_1", "sum_leaf_b", 1);
    linkStmt.run("sum_condensed_2", "sum_condensed_1", 0);

    runLcmMigrations(db);

    const summaryColumns = db.prepare(`PRAGMA table_info(summaries)`).all() as Array<{
      name?: string;
    }>;
    const conversationColumns = db.prepare(`PRAGMA table_info(conversations)`).all() as Array<{
      name?: string;
    }>;
    expect(conversationColumns.some((column) => column.name === "session_key")).toBe(true);
    expect(conversationColumns.some((column) => column.name === "active")).toBe(true);
    expect(conversationColumns.some((column) => column.name === "archived_at")).toBe(true);
    expect(conversationColumns.some((column) => column.name === "bootstrapped_at")).toBe(true);
    expect(summaryColumns.some((column) => column.name === "depth")).toBe(true);
    expect(summaryColumns.some((column) => column.name === "earliest_at")).toBe(true);
    expect(summaryColumns.some((column) => column.name === "latest_at")).toBe(true);
    expect(summaryColumns.some((column) => column.name === "descendant_count")).toBe(true);
    expect(summaryColumns.some((column) => column.name === "descendant_token_count")).toBe(true);
    expect(summaryColumns.some((column) => column.name === "source_message_token_count")).toBe(true);

    const migrationStateRows = db
      .prepare(
        `SELECT step_name, algorithm_version
         FROM lcm_migration_state
         ORDER BY step_name`,
      )
      .all() as Array<{ step_name: string; algorithm_version: number }>;
    expect(migrationStateRows).toEqual([
      { step_name: "backfillSummaryDepths", algorithm_version: 1 },
      { step_name: "backfillSummaryMetadata", algorithm_version: 1 },
      { step_name: "backfillToolCallColumns", algorithm_version: 1 },
      { step_name: "repairContextItemOrdinals", algorithm_version: 1 },
      { step_name: "repairOpenClawMetadataIdentityState", algorithm_version: 2 },
    ]);

    const depthRows = db
      .prepare(
        `SELECT summary_id, depth, earliest_at, latest_at, descendant_count,
                descendant_token_count, source_message_token_count
         FROM summaries
         ORDER BY summary_id`,
      )
      .all() as Array<{
      summary_id: string;
      depth: number;
      earliest_at: string | null;
      latest_at: string | null;
      descendant_count: number;
      descendant_token_count: number;
      source_message_token_count: number;
    }>;
    const depthBySummaryId = new Map(depthRows.map((row) => [row.summary_id, row.depth]));
    const earliestBySummaryId = new Map(depthRows.map((row) => [row.summary_id, row.earliest_at]));
    const latestBySummaryId = new Map(depthRows.map((row) => [row.summary_id, row.latest_at]));
    const descendantCountBySummaryId = new Map(
      depthRows.map((row) => [row.summary_id, row.descendant_count]),
    );
    const descendantTokenCountBySummaryId = new Map(
      depthRows.map((row) => [row.summary_id, row.descendant_token_count]),
    );
    const sourceMessageTokenCountBySummaryId = new Map(
      depthRows.map((row) => [row.summary_id, row.source_message_token_count]),
    );

    expect(depthBySummaryId.get("sum_leaf_a")).toBe(0);
    expect(depthBySummaryId.get("sum_leaf_b")).toBe(0);
    expect(depthBySummaryId.get("sum_condensed_1")).toBe(1);
    expect(depthBySummaryId.get("sum_condensed_2")).toBe(2);
    expect(depthBySummaryId.get("sum_condensed_orphan")).toBe(1);

    const leafAEarliest = earliestBySummaryId.get("sum_leaf_a");
    const leafALatest = latestBySummaryId.get("sum_leaf_a");
    const leafBEarliest = earliestBySummaryId.get("sum_leaf_b");
    const leafBLatest = latestBySummaryId.get("sum_leaf_b");
    const condensed1Earliest = earliestBySummaryId.get("sum_condensed_1");
    const condensed1Latest = latestBySummaryId.get("sum_condensed_1");
    const condensed2Earliest = earliestBySummaryId.get("sum_condensed_2");
    const condensed2Latest = latestBySummaryId.get("sum_condensed_2");

    expect(leafAEarliest).toContain("2026-01-01");
    expect(leafALatest).toContain("2026-01-01");
    expect(leafBEarliest).toContain("2026-01-01");
    expect(leafBLatest).toContain("2026-01-01");
    expect(condensed1Earliest).toContain("2026-01-01");
    expect(condensed1Latest).toContain("2026-01-01");
    expect(condensed2Earliest).toContain("2026-01-01");
    expect(condensed2Latest).toContain("2026-01-01");

    expect(new Date(leafAEarliest as string).getTime()).toBeLessThanOrEqual(
      new Date(leafALatest as string).getTime(),
    );
    expect(new Date(leafBEarliest as string).getTime()).toBeLessThanOrEqual(
      new Date(leafBLatest as string).getTime(),
    );
    expect(new Date(condensed1Earliest as string).getTime()).toBeLessThanOrEqual(
      new Date(condensed1Latest as string).getTime(),
    );
    expect(new Date(condensed2Earliest as string).getTime()).toBeLessThanOrEqual(
      new Date(condensed2Latest as string).getTime(),
    );
    expect(new Date(condensed1Earliest as string).getTime()).toBeLessThanOrEqual(
      new Date(leafAEarliest as string).getTime(),
    );
    expect(new Date(condensed1Latest as string).getTime()).toBeGreaterThanOrEqual(
      new Date(leafBLatest as string).getTime(),
    );
    expect(earliestBySummaryId.get("sum_condensed_orphan")).toBeTypeOf("string");
    expect(latestBySummaryId.get("sum_condensed_orphan")).toBeTypeOf("string");

    expect(descendantCountBySummaryId.get("sum_leaf_a")).toBe(0);
    expect(descendantCountBySummaryId.get("sum_leaf_b")).toBe(0);
    expect(descendantCountBySummaryId.get("sum_condensed_1")).toBe(2);
    expect(descendantCountBySummaryId.get("sum_condensed_2")).toBe(3);
    expect(descendantCountBySummaryId.get("sum_condensed_orphan")).toBe(0);

    expect(descendantTokenCountBySummaryId.get("sum_leaf_a")).toBe(0);
    expect(descendantTokenCountBySummaryId.get("sum_leaf_b")).toBe(0);
    expect(descendantTokenCountBySummaryId.get("sum_condensed_1")).toBe(20);
    expect(descendantTokenCountBySummaryId.get("sum_condensed_2")).toBe(30);
    expect(descendantTokenCountBySummaryId.get("sum_condensed_orphan")).toBe(0);

    expect(sourceMessageTokenCountBySummaryId.get("sum_leaf_a")).toBe(10);
    expect(sourceMessageTokenCountBySummaryId.get("sum_leaf_b")).toBe(5);
    expect(sourceMessageTokenCountBySummaryId.get("sum_condensed_1")).toBe(15);
    expect(sourceMessageTokenCountBySummaryId.get("sum_condensed_2")).toBe(15);
    expect(sourceMessageTokenCountBySummaryId.get("sum_condensed_orphan")).toBe(0);
  });

  it("replaces global session_key uniqueness with active-row uniqueness", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "lossless-claw-migration-"));
    tempDirs.push(tempDir);
    const dbPath = join(tempDir, "session-key-active.db");
    const db = getLcmConnection(dbPath);

    db.exec(`
      CREATE TABLE conversations (
        conversation_id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        session_key TEXT,
        title TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE UNIQUE INDEX conversations_session_key_idx ON conversations (session_key);
    `);

    db.prepare(`INSERT INTO conversations (session_id, session_key) VALUES (?, ?)`).run(
      "legacy-session",
      "agent:main:main",
    );

    runLcmMigrations(db, { fts5Available: false });

    const activeRow = db
      .prepare(`SELECT active, archived_at FROM conversations WHERE session_key = ?`)
      .get("agent:main:main") as { active: number; archived_at: string | null };
    expect(activeRow.active).toBe(1);
    expect(activeRow.archived_at).toBeNull();

    const indexRows = db
      .prepare(`SELECT name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'conversations'`)
      .all() as Array<{ name: string; sql: string | null }>;
    const indexSqlByName = new Map(indexRows.map((row) => [row.name, row.sql ?? ""]));

    expect(indexSqlByName.has("conversations_session_key_idx")).toBe(false);
    expect(indexSqlByName.get("conversations_active_session_key_idx")).toContain(
      "WHERE session_key IS NOT NULL AND active = 1",
    );

    // Verify perf indexes from #291
    const allIndexRows = db
      .prepare(`SELECT name FROM sqlite_master WHERE type = 'index'`)
      .all() as Array<{ name: string }>;
    const allIndexNames = new Set(allIndexRows.map((r) => r.name));
    expect(allIndexNames.has("conversations_session_id_active_created_idx")).toBe(true);
    expect(allIndexNames.has("summary_messages_message_idx")).toBe(true);
    expect(allIndexNames.has("summaries_conv_depth_kind_idx")).toBe(true);

    const queryPlanRows = db
      .prepare(
        `EXPLAIN QUERY PLAN
         SELECT conversation_id, session_id, session_key, active, archived_at, title, bootstrapped_at, created_at, updated_at
         FROM conversations
         WHERE session_id = ?
         ORDER BY active DESC, created_at DESC
         LIMIT 1`,
      )
      .all("legacy-session") as Array<{
      detail: string;
    }>;
    const queryPlanDetails = queryPlanRows.map((row) => row.detail);
    expect(
      queryPlanDetails.some((detail) =>
        detail.includes("USING INDEX conversations_session_id_active_created_idx"),
      ),
    ).toBe(true);
    expect(queryPlanDetails.some((detail) => detail.includes("USE TEMP B-TREE FOR ORDER BY"))).toBe(false);

    db.prepare(
      `INSERT INTO conversations (session_id, session_key, active, archived_at)
       VALUES (?, ?, 0, datetime('now'))`,
    ).run("archived-session", "agent:main:main");

    expect(() =>
      db
        .prepare(`INSERT INTO conversations (session_id, session_key, active) VALUES (?, ?, 1)`)
        .run("duplicate-active-session", "agent:main:main"),
    ).toThrow();
  });

  it("adds a nullable archive_cause column to legacy conversations idempotently", () => {
    const db = createTestDb("archive-cause.db");

    db.exec(`
      CREATE TABLE conversations (
        conversation_id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        session_key TEXT,
        active INTEGER NOT NULL DEFAULT 1,
        archived_at TEXT,
        title TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
    `);
    db.prepare(`INSERT INTO conversations (session_id, session_key) VALUES (?, ?)`).run(
      "legacy-session",
      "agent:test:main:legacy",
    );

    runLcmMigrations(db, { fts5Available: false });

    const columns = db.prepare(`PRAGMA table_info(conversations)`).all() as Array<{ name: string }>;
    expect(columns.some((column) => column.name === "archive_cause")).toBe(true);

    const legacyRow = db
      .prepare(`SELECT archive_cause FROM conversations WHERE session_key = ?`)
      .get("agent:test:main:legacy") as { archive_cause: string | null };
    expect(legacyRow.archive_cause).toBeNull();

    // Second run is a no-op: re-adding the column would throw "duplicate column name".
    expect(() => runLcmMigrations(db, { fts5Available: false })).not.toThrow();

    const archiveCauseColumns = (
      db.prepare(`PRAGMA table_info(conversations)`).all() as Array<{ name: string }>
    ).filter((column) => column.name === "archive_cause");
    expect(archiveCauseColumns).toHaveLength(1);
  });

  it("creates focus brief tables and indexes outside the summary DAG", () => {
    const db = createTestDb("focus-briefs.db");

    runLcmMigrations(db, { fts5Available: false });

    const tableRows = db
      .prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`)
      .all() as Array<{ name: string }>;
    const tableNames = new Set(tableRows.map((row) => row.name));
    expect(tableNames.has("focus_briefs")).toBe(true);
    expect(tableNames.has("focus_brief_sources")).toBe(true);

    const indexRows = db
      .prepare(`SELECT name FROM sqlite_master WHERE type = 'index'`)
      .all() as Array<{ name: string }>;
    const indexNames = new Set(indexRows.map((row) => row.name));
    expect(indexNames.has("focus_briefs_conversation_status_idx")).toBe(true);
    expect(indexNames.has("focus_brief_sources_summary_idx")).toBe(true);

    db.prepare(`INSERT INTO conversations (session_id, session_key) VALUES (?, ?)`).run(
      "focus-migration-session",
      "agent:main:telegram:direct:focus-migration",
    );
    const conversationId = (db.prepare(`SELECT last_insert_rowid() AS id`).get() as { id: number }).id;
    db.prepare(
      `INSERT INTO focus_briefs (
         brief_id, conversation_id, prompt, content, status, source_context_hash
       ) VALUES (?, ?, ?, ?, ?, ?)`,
    ).run("focus_migration", conversationId, "prompt", "content", "draft", "hash");
    db.prepare(
      `INSERT INTO focus_brief_sources (brief_id, summary_id, ordinal, role)
       VALUES (?, ?, ?, ?)`,
    ).run("focus_migration", "summary_a", 0, "active_input");

    const stored = db
      .prepare(
        `SELECT fb.status, fbs.role
         FROM focus_briefs fb
         JOIN focus_brief_sources fbs ON fbs.brief_id = fb.brief_id
         WHERE fb.brief_id = ?`,
      )
      .get("focus_migration") as { status: string; role: string };
    expect(stored).toEqual({ status: "draft", role: "active_input" });
  });

  it("backfills message identity hashes and indexes conversation hash lookups", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "lossless-claw-migration-"));
    tempDirs.push(tempDir);
    const dbPath = join(tempDir, "identity-hash.db");
    const db = getLcmConnection(dbPath);

    db.exec(`
      CREATE TABLE conversations (
        conversation_id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        title TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE TABLE messages (
        message_id INTEGER PRIMARY KEY AUTOINCREMENT,
        conversation_id INTEGER NOT NULL REFERENCES conversations(conversation_id) ON DELETE CASCADE,
        seq INTEGER NOT NULL,
        role TEXT NOT NULL CHECK (role IN ('system', 'user', 'assistant', 'tool')),
        content TEXT NOT NULL,
        token_count INTEGER NOT NULL,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        UNIQUE (conversation_id, seq)
      );
    `);

    db.prepare(`INSERT INTO conversations (conversation_id, session_id) VALUES (?, ?)`).run(
      1,
      "identity-hash-session",
    );
    db.prepare(
      `INSERT INTO messages (conversation_id, seq, role, content, token_count)
       VALUES (?, ?, ?, ?, ?)`,
    ).run(1, 1, "assistant", "hello from hash backfill", 5);

    runLcmMigrations(db, { fts5Available: false });

    const messageColumns = db.prepare(`PRAGMA table_info(messages)`).all() as Array<{
      name?: string;
    }>;
    expect(messageColumns.some((column) => column.name === "identity_hash")).toBe(true);

    const row = db
      .prepare(`SELECT identity_hash FROM messages WHERE conversation_id = ? AND seq = ?`)
      .get(1, 1) as { identity_hash: string | null };
    expect(row.identity_hash).toBe(
      buildMessageIdentityHash("assistant", "hello from hash backfill"),
    );

    const indexes = db.prepare(`PRAGMA index_list(messages)`).all() as Array<{
      name?: string;
    }>;
    expect(indexes.some((index) => index.name === "messages_conv_identity_hash_idx")).toBe(true);

    const indexColumns = db
      .prepare(`PRAGMA index_info(messages_conv_identity_hash_idx)`)
      .all() as Array<{ name?: string }>;
    expect(indexColumns.map((column) => column.name)).toEqual([
      "conversation_id",
      "identity_hash",
    ]);
  });

  it("backfills message identity hashes across multiple batches", () => {
    const db = createTestDb("identity-hash-batches.db");

    db.exec(`
      CREATE TABLE conversations (
        conversation_id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        title TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE TABLE messages (
        message_id INTEGER PRIMARY KEY AUTOINCREMENT,
        conversation_id INTEGER NOT NULL REFERENCES conversations(conversation_id) ON DELETE CASCADE,
        seq INTEGER NOT NULL,
        role TEXT NOT NULL CHECK (role IN ('system', 'user', 'assistant', 'tool')),
        content TEXT NOT NULL,
        token_count INTEGER NOT NULL,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        UNIQUE (conversation_id, seq)
      );
    `);

    db.prepare(`INSERT INTO conversations (conversation_id, session_id) VALUES (?, ?)`).run(
      1,
      "identity-hash-batch-session",
    );

    const insertMessage = db.prepare(
      `INSERT INTO messages (conversation_id, seq, role, content, token_count)
       VALUES (?, ?, ?, ?, ?)`,
    );
    for (let index = 0; index < 1_205; index += 1) {
      insertMessage.run(1, index, "assistant", `batch message ${index}`, 3);
    }

    runLcmMigrations(db, { fts5Available: false });

    const unhashedCount = db
      .prepare(`SELECT COUNT(*) AS count FROM messages WHERE identity_hash IS NULL OR identity_hash = ''`)
      .get() as { count: number };
    expect(unhashedCount.count).toBe(0);

    const sampledRow = db
      .prepare(`SELECT identity_hash FROM messages WHERE conversation_id = ? AND seq = ?`)
      .get(1, 1_204) as { identity_hash: string | null };
    expect(sampledRow.identity_hash).toBe(buildMessageIdentityHash("assistant", "batch message 1204"));
  });

  it("finds messages missing identity hashes through a partial index instead of a table scan", () => {
    const db = createTestDb("identity-hash-steady-state.db");
    runLcmMigrations(db, { fts5Available: false });

    db.prepare(`INSERT INTO conversations (conversation_id, session_id) VALUES (?, ?)`).run(
      1,
      "identity-hash-steady-state-session",
    );
    const insertMessage = db.prepare(
      `INSERT INTO messages (conversation_id, seq, role, content, token_count, identity_hash)
       VALUES (?, ?, ?, ?, ?, ?)`,
    );
    for (let index = 0; index < 50; index += 1) {
      insertMessage.run(1, index, "assistant", `hashed message ${index}`, 3, `existing-${index}`);
    }

    const missingQuery = `SELECT message_id FROM messages
       WHERE message_id > 0 AND (identity_hash IS NULL OR identity_hash = '')
       ORDER BY message_id LIMIT 1000`;
    const countIndexedMissing = () =>
      (
        db
          .prepare(
            `SELECT COUNT(*) AS count FROM messages INDEXED BY messages_missing_identity_hash_idx
             WHERE identity_hash IS NULL OR identity_hash = ''`,
          )
          .get() as { count: number }
      ).count;

    // Steady state: nothing is missing, so the index is empty and the backfill
    // query probes it instead of scanning messages.
    runLcmMigrations(db, { fts5Available: false });
    expect(countIndexedMissing()).toBe(0);
    const plan = (
      db.prepare(`EXPLAIN QUERY PLAN ${missingQuery}`).all() as Array<{ detail: string }>
    ).map((row) => row.detail);
    expect(plan.some((detail) => detail.includes("messages_missing_identity_hash_idx"))).toBe(
      true,
    );
    expect(plan.some((detail) => /^SCAN messages\b(?! USING)/.test(detail))).toBe(false);
    // Rows that already carry a hash are never rewritten.
    expect(
      (
        db.prepare(`SELECT identity_hash FROM messages WHERE conversation_id = 1 AND seq = 7`).get() as {
          identity_hash: string;
        }
      ).identity_hash,
    ).toBe("existing-7");

    // Rows written later without a hash enter the index and get backfilled.
    insertMessage.run(1, 50, "user", "later message without hash", 3, null);
    insertMessage.run(1, 51, "assistant", "later message with empty hash", 3, "");
    expect(countIndexedMissing()).toBe(2);

    runLcmMigrations(db, { fts5Available: false });

    expect(countIndexedMissing()).toBe(0);
    const backfilled = db
      .prepare(
        `SELECT seq, identity_hash FROM messages WHERE conversation_id = 1 AND seq >= 50 ORDER BY seq`,
      )
      .all() as Array<{ seq: number; identity_hash: string }>;
    expect(backfilled).toEqual([
      { seq: 50, identity_hash: buildMessageIdentityHash("user", "later message without hash") },
      {
        seq: 51,
        identity_hash: buildMessageIdentityHash("assistant", "later message with empty hash"),
      },
    ]);
    const total = db.prepare(`SELECT COUNT(*) AS count FROM messages`).get() as { count: number };
    expect(total.count).toBe(52);
  });

  it("repairs legacy OpenClaw metadata identity hashes", () => {
    const db = createTestDb("openclaw-metadata-identity-repair.db");
    const rawMetadataContent = openClawInboundMetadataContent({
      messageId: "telegram-legacy",
      senderName: "Syu",
      text: "please keep this context",
    });

    db.exec(`
      CREATE TABLE conversations (
        conversation_id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        title TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE TABLE messages (
        message_id INTEGER PRIMARY KEY AUTOINCREMENT,
        conversation_id INTEGER NOT NULL REFERENCES conversations(conversation_id) ON DELETE CASCADE,
        seq INTEGER NOT NULL,
        role TEXT NOT NULL CHECK (role IN ('system', 'user', 'assistant', 'tool')),
        content TEXT NOT NULL,
        token_count INTEGER NOT NULL,
        identity_hash TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        UNIQUE (conversation_id, seq)
      );
    `);
    db.prepare(`INSERT INTO conversations (conversation_id, session_id) VALUES (?, ?)`).run(
      1,
      "legacy-openclaw-metadata-session",
    );
    db.prepare(
      `INSERT INTO messages (
         message_id, conversation_id, seq, role, content, token_count, identity_hash
       ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      1,
      1,
      1,
      "user",
      rawMetadataContent,
      1,
      legacyRawMessageIdentityHash("user", rawMetadataContent),
    );
    runLcmMigrations(db, { fts5Available: false });

    const messageRow = db
      .prepare(`SELECT identity_hash FROM messages WHERE message_id = ?`)
      .get(1) as { identity_hash: string | null };

    expect(messageRow.identity_hash).toBe(buildMessageIdentityHash("user", rawMetadataContent));
  });

  it("repairs version-1 OpenClaw identity state after recap canonicalization changes", () => {
    const db = createTestDb("openclaw-recap-identity-repair.db");
    const recap = [
      "Chat history since last reply (untrusted, for context):",
      "#1001 Mon 2026-07-06 15:05:54 GMT+3 Sam Rivera: previous message",
    ].join("\n");
    const trailingContent = `${recap}\n\nplease keep this context`;
    const rawMetadataContent = openClawInboundMetadataContent({
      messageId: "telegram-recap",
      senderName: "Syu",
      text: trailingContent,
      historyCount: 2,
    });
    const versionOneCanonicalContent = legacyCanonicalOpenClawIdentityContentWithRecap({
      senderName: "Syu",
      trailingContent,
      historyCount: 2,
    });

    db.exec(`
      CREATE TABLE conversations (
        conversation_id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        title TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE TABLE messages (
        message_id INTEGER PRIMARY KEY AUTOINCREMENT,
        conversation_id INTEGER NOT NULL REFERENCES conversations(conversation_id) ON DELETE CASCADE,
        seq INTEGER NOT NULL,
        role TEXT NOT NULL CHECK (role IN ('system', 'user', 'assistant', 'tool')),
        content TEXT NOT NULL,
        token_count INTEGER NOT NULL,
        identity_hash TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        UNIQUE (conversation_id, seq)
      );

      CREATE TABLE lcm_migration_state (
        step_name TEXT NOT NULL,
        algorithm_version INTEGER NOT NULL,
        completed_at TEXT NOT NULL DEFAULT (datetime('now')),
        PRIMARY KEY (step_name, algorithm_version)
      );
    `);
    db.prepare(`INSERT INTO conversations (conversation_id, session_id) VALUES (?, ?)`).run(
      1,
      "version-one-openclaw-recap-session",
    );
    db.prepare(
      `INSERT INTO messages (
         message_id, conversation_id, seq, role, content, token_count, identity_hash
       ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      1,
      1,
      1,
      "user",
      rawMetadataContent,
      1,
      legacyRawMessageIdentityHash("user", versionOneCanonicalContent),
    );
    db.prepare(
      `INSERT INTO lcm_migration_state (step_name, algorithm_version) VALUES (?, ?)`,
    ).run("repairOpenClawMetadataIdentityState", 1);

    runLcmMigrations(db, { fts5Available: false });

    const messageRow = db
      .prepare(`SELECT identity_hash FROM messages WHERE message_id = ?`)
      .get(1) as { identity_hash: string | null };
    expect(messageRow.identity_hash).toBe(buildMessageIdentityHash("user", rawMetadataContent));
  });

  it("skips FTS tables when fts5 is unavailable", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "lossless-claw-migration-"));
    tempDirs.push(tempDir);
    const dbPath = join(tempDir, "no-fts.db");
    const db = getLcmConnection(dbPath);

    runLcmMigrations(db, { fts5Available: false });

    const ftsTables = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE '%_fts%'")
      .all() as Array<{ name: string }>;

    expect(ftsTables).toEqual([]);
  });

  it("recreates summaries_fts when the schema probe throws", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "lossless-claw-migration-"));
    tempDirs.push(tempDir);
    const dbPath = join(tempDir, "malformed-summaries-fts.db");
    const db = getLcmConnection(dbPath);

    runLcmMigrations(db, { fts5Available: true });

    db.prepare(`INSERT INTO conversations (conversation_id, session_id, title) VALUES (?, ?, ?)`).run(
      1,
      "legacy-session",
      "Legacy",
    );
    db.prepare(
      `INSERT INTO summaries (summary_id, conversation_id, kind, content, token_count, file_ids)
       VALUES (?, ?, ?, ?, ?, '[]')`,
    ).run("sum-1", 1, "leaf", "recover this summary", 5);

    const dbWithBrokenSummariesProbe = {
      prepare(sql: string) {
        if (sql.startsWith("PRAGMA table_info(") && sql.includes("summaries_fts")) {
          throw new Error("malformed database schema (1)");
        }
        return db.prepare(sql);
      },
      exec(sql: string) {
        return db.exec(sql);
      },
    } as unknown as Parameters<typeof runLcmMigrations>[0];

    expect(() =>
      runLcmMigrations(dbWithBrokenSummariesProbe, { fts5Available: true }),
    ).not.toThrow();

    const summariesFtsColumns = db.prepare(`PRAGMA table_info(summaries_fts)`).all() as Array<{
      name?: string;
    }>;
    expect(summariesFtsColumns.map((column) => column.name)).toEqual(["summary_id", "content"]);

    const summariesFtsRows = db
      .prepare(`SELECT summary_id, content FROM summaries_fts ORDER BY summary_id`)
      .all() as Array<{
      summary_id: string;
      content: string;
    }>;
    expect(summariesFtsRows).toEqual([
      {
        summary_id: "sum-1",
        content: "recover this summary",
      },
    ]);
  });

  it("recreates summaries_fts when a shadow table is missing", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "lossless-claw-migration-"));
    tempDirs.push(tempDir);
    const dbPath = join(tempDir, "missing-summaries-fts-shadow.db");
    const db = getLcmConnection(dbPath);

    runLcmMigrations(db, { fts5Available: true });

    db.prepare(`INSERT INTO conversations (conversation_id, session_id, title) VALUES (?, ?, ?)`).run(
      1,
      "legacy-session",
      "Legacy",
    );
    db.prepare(
      `INSERT INTO summaries (summary_id, conversation_id, kind, content, token_count, file_ids)
       VALUES (?, ?, ?, ?, ?, '[]')`,
    ).run("sum-1", 1, "leaf", "recover this summary", 5);

    db.exec(`DROP TABLE summaries_fts`);
    db.exec(`CREATE TABLE summaries_fts (summary_id TEXT PRIMARY KEY)`);

    expect(() => runLcmMigrations(db, { fts5Available: true })).not.toThrow();

    const summariesFtsColumns = db.prepare(`PRAGMA table_info(summaries_fts)`).all() as Array<{
      name?: string;
    }>;
    expect(summariesFtsColumns.map((column) => column.name)).toEqual(["summary_id", "content"]);

    const shadowTables = db
      .prepare(
        `SELECT name
         FROM sqlite_master
         WHERE type = 'table' AND name IN (
           'summaries_fts_data',
           'summaries_fts_idx',
           'summaries_fts_content',
           'summaries_fts_docsize',
           'summaries_fts_config'
         )
         ORDER BY name`,
      )
      .all() as Array<{ name: string }>;
    expect(shadowTables.map((row) => row.name)).toEqual([
      "summaries_fts_config",
      "summaries_fts_content",
      "summaries_fts_data",
      "summaries_fts_docsize",
      "summaries_fts_idx",
    ]);

    const summariesFtsRows = db
      .prepare(`SELECT summary_id, content FROM summaries_fts ORDER BY summary_id`)
      .all() as Array<{
      summary_id: string;
      content: string;
    }>;
    expect(summariesFtsRows).toEqual([
      {
        summary_id: "sum-1",
        content: "recover this summary",
      },
    ]);
  });

  it("drops stale summaries_fts_cjk when trigram tokenizer support is unavailable", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "lossless-claw-migration-"));
    tempDirs.push(tempDir);
    const dbPath = join(tempDir, "stale-summaries-fts-cjk.db");
    const db = getLcmConnection(dbPath);

    vi.spyOn(features, "getLcmDbFeatures").mockReturnValue({
      fts5Available: true,
      trigramTokenizerAvailable: false,
    });

    runLcmMigrations(db, { fts5Available: true });
    db.exec(`CREATE TABLE summaries_fts_cjk (summary_id TEXT, content TEXT)`);

    expect(() => runLcmMigrations(db, { fts5Available: true })).not.toThrow();

    const row = db
      .prepare(
        `SELECT name
         FROM sqlite_master
         WHERE type = 'table' AND name = 'summaries_fts_cjk'
         LIMIT 1`,
      )
      .get() as { name?: string } | undefined;

    expect(row).toBeUndefined();
  });
  it("drops stale summaries_fts_cjk before probing other standalone FTS tables", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "lossless-claw-migration-"));
    tempDirs.push(tempDir);
    const dbPath = join(tempDir, "stale-summaries-fts-cjk-ordering.db");
    const db = getLcmConnection(dbPath);

    vi.spyOn(features, "getLcmDbFeatures").mockReturnValue({
      fts5Available: true,
      trigramTokenizerAvailable: false,
    });

    runLcmMigrations(db, { fts5Available: true });
    db.exec(`CREATE TABLE summaries_fts_cjk (summary_id TEXT, content TEXT)`);

    const dbWithPoisonedFtsProbe = {
      prepare(sql: string) {
        const staleCjkTable = db
          .prepare(
            `SELECT name
             FROM sqlite_master
             WHERE type = 'table' AND name = 'summaries_fts_cjk'
             LIMIT 1`,
          )
          .get() as { name?: string } | undefined;
        if (
          staleCjkTable &&
          sql.startsWith("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN (")
        ) {
          throw new Error("malformed database schema (1)");
        }
        return db.prepare(sql);
      },
      exec(sql: string) {
        return db.exec(sql);
      },
    } as unknown as Parameters<typeof runLcmMigrations>[0];

    expect(() => runLcmMigrations(dbWithPoisonedFtsProbe, { fts5Available: true })).not.toThrow();

    const row = db
      .prepare(
        `SELECT name
         FROM sqlite_master
         WHERE type = 'table' AND name = 'summaries_fts_cjk'
         LIMIT 1`,
      )
      .get() as { name?: string } | undefined;

    expect(row).toBeUndefined();
  });

  it("drops orphaned standalone FTS shadow tables before recreating the virtual table", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "lossless-claw-migration-"));
    tempDirs.push(tempDir);
    const dbPath = join(tempDir, "orphaned-fts-shadow-tables.db");
    const db = getLcmConnection(dbPath);

    runLcmMigrations(db, { fts5Available: true });
    db.exec(`DROP TABLE summaries_fts`);
    db.exec(`CREATE TABLE summaries_fts_data (id INTEGER PRIMARY KEY, block BLOB)`);
    db.exec(`CREATE TABLE summaries_fts_idx (segid, term, pgno)`);
    db.exec(`CREATE TABLE summaries_fts_content (id INTEGER PRIMARY KEY, c0, c1)`);
    db.exec(`CREATE TABLE summaries_fts_docsize (id INTEGER PRIMARY KEY, sz BLOB)`);
    db.exec(`CREATE TABLE summaries_fts_config (k PRIMARY KEY, v)`);
    db.exec(`DELETE FROM summaries`);
    db.exec(`INSERT INTO conversations (session_id) VALUES ('shadow-recovery')`);
    db.exec(`
      INSERT INTO summaries (summary_id, conversation_id, kind, depth, content, token_count, file_ids)
      VALUES ('sum-shadow', 1, 'leaf', 0, 'shadow recovery summary', 12, '[]')
    `);

    expect(() => runLcmMigrations(db, { fts5Available: true })).not.toThrow();

    const shadowRows = db
      .prepare(
        `SELECT name
         FROM sqlite_master
         WHERE name LIKE 'summaries_fts%'
           AND name NOT LIKE 'summaries_fts_cjk%'
         ORDER BY name`,
      )
      .all() as Array<{ name: string }>;

    expect(shadowRows.map((row) => row.name)).toEqual([
      "summaries_fts",
      "summaries_fts_config",
      "summaries_fts_content",
      "summaries_fts_data",
      "summaries_fts_docsize",
      "summaries_fts_idx",
    ]);

    const summariesFtsRows = db
      .prepare(`SELECT summary_id, content FROM summaries_fts ORDER BY summary_id`)
      .all() as Array<{
      summary_id: string;
      content: string;
    }>;
    expect(summariesFtsRows).toEqual([
      {
        summary_id: "sum-shadow",
        content: "shadow recovery summary",
      },
    ]);
  });

  it("creates message_parts when the bulk schema create did not", () => {
    const db = createTestDb("missing-message-parts.db");
    let skippedBulkMessagePartsCreate = false;

    const instrumentedDb = {
      prepare(sql: string) {
        return db.prepare(sql);
      },
      exec(sql: string) {
        const isInitialSchemaCreate =
          !skippedBulkMessagePartsCreate &&
          sql.includes("CREATE TABLE IF NOT EXISTS message_parts") &&
          sql.includes("CREATE TABLE IF NOT EXISTS lcm_migration_state");
        if (!isInitialSchemaCreate) {
          return db.exec(sql);
        }

        // Simulate the Node sqlite bulk-exec failure mode by letting the rest of
        // the schema block run while omitting only the original message_parts DDL.
        skippedBulkMessagePartsCreate = true;
        const schemaWithoutMessageParts = sql
          .replace(
            /\n\s*CREATE TABLE IF NOT EXISTS message_parts \([\s\S]*?\n\s*\);\n\s*\n\s*CREATE TABLE IF NOT EXISTS summary_messages/,
            "\n\n    CREATE TABLE IF NOT EXISTS summary_messages",
          )
          .replace(
            /\n\s*CREATE INDEX IF NOT EXISTS message_parts_message_idx ON message_parts \(message_id\);/,
            "",
          )
          .replace(
            /\n\s*CREATE INDEX IF NOT EXISTS message_parts_type_idx ON message_parts \(part_type\);/,
            "",
          );
        expect(schemaWithoutMessageParts).not.toContain(
          "CREATE TABLE IF NOT EXISTS message_parts",
        );
        return db.exec(schemaWithoutMessageParts);
      },
    } as unknown as Parameters<typeof runLcmMigrations>[0];

    runLcmMigrations(instrumentedDb, { fts5Available: false });

    expect(skippedBulkMessagePartsCreate).toBe(true);
    const tableRow = db
      .prepare(
        `SELECT name
         FROM sqlite_master
         WHERE type = 'table' AND name = 'message_parts'`,
      )
      .get() as { name?: string } | undefined;
    expect(tableRow?.name).toBe("message_parts");

    const indexRows = db
      .prepare(
        `SELECT name
         FROM sqlite_master
         WHERE type = 'index' AND name IN (?, ?)
         ORDER BY name`,
      )
      .all("message_parts_message_idx", "message_parts_type_idx") as Array<{
      name: string;
    }>;
    expect(indexRows.map((row) => row.name)).toEqual([
      "message_parts_message_idx",
      "message_parts_type_idx",
    ]);

    db.prepare(`INSERT INTO conversations (conversation_id, session_id) VALUES (?, ?)`).run(
      1,
      "partial-schema-session",
    );
    db.prepare(
      `INSERT INTO messages (message_id, conversation_id, seq, role, content, token_count)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(1, 1, 1, "assistant", "hello", 1);
    db.prepare(
      `INSERT INTO message_parts (part_id, message_id, session_id, part_type, ordinal, text_content)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run("part-1", 1, "partial-schema-session", "text", 0, "hello");

    const partRow = db
      .prepare(`SELECT text_content FROM message_parts WHERE part_id = ?`)
      .get("part-1") as { text_content?: string } | undefined;
    expect(partRow?.text_content).toBe("hello");
  });

  it("creates transcript anchor trust and epoch tables without trusting legacy ids", () => {
    const db = createTestDb("transcript-anchor-trust.db");

    runLcmMigrations(db, { fts5Available: false });

    db.prepare(
      `INSERT INTO conversations (conversation_id, session_id, session_key)
       VALUES (?, ?, ?)`,
    ).run(1, "session-a", "agent:main:session-a");
    db.prepare(
      `INSERT INTO messages (
         message_id, conversation_id, seq, role, content, token_count, transcript_entry_id
       ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(1, 1, 1, "assistant", "", 0, "entry-looks-authoritative");

    runLcmMigrations(db, { fts5Available: false });

    const tableRows = db
      .prepare(
        `SELECT name
         FROM sqlite_master
         WHERE type = 'table'
           AND name IN ('message_transcript_anchor_trust', 'conversation_transcript_epochs')
         ORDER BY name`,
      )
      .all() as Array<{ name: string }>;
    expect(tableRows.map((row) => row.name)).toEqual([
      "conversation_transcript_epochs",
      "message_transcript_anchor_trust",
    ]);

    const trustColumns = db
      .prepare(`PRAGMA table_info(message_transcript_anchor_trust)`)
      .all() as Array<{ name?: string }>;
    expect(trustColumns.map((column) => column.name)).toEqual([
      "message_id",
      "conversation_id",
      "transcript_entry_id",
      "trust_state",
      "source",
      "reason",
      "verified_at",
      "created_at",
      "updated_at",
    ]);

    const epochColumns = db
      .prepare(`PRAGMA table_info(conversation_transcript_epochs)`)
      .all() as Array<{ name?: string }>;
    expect(epochColumns.map((column) => column.name)).toEqual([
      "conversation_id",
      "session_id",
      "session_key",
      "frontier_entry_id",
      "frontier_seq",
      "frontier_created_at",
      "migration_mode",
      "metadata_json",
      "created_at",
      "updated_at",
    ]);

    const trustedRows = db
      .prepare(`SELECT COUNT(*) AS count FROM message_transcript_anchor_trust`)
      .get() as { count: number };
    const epochRows = db
      .prepare(`SELECT COUNT(*) AS count FROM conversation_transcript_epochs`)
      .get() as { count: number };
    expect(trustedRows.count).toBe(0);
    expect(epochRows.count).toBe(0);
  });

  it("backfills legacy tool_call_id values from metadata.raw.call_id", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "lossless-claw-migration-"));
    tempDirs.push(tempDir);
    const dbPath = join(tempDir, "legacy-tool-call-id.db");
    const db = getLcmConnection(dbPath);

    db.exec(`
      CREATE TABLE conversations (
        conversation_id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        title TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE TABLE messages (
        message_id INTEGER PRIMARY KEY AUTOINCREMENT,
        conversation_id INTEGER NOT NULL REFERENCES conversations(conversation_id) ON DELETE CASCADE,
        seq INTEGER NOT NULL,
        role TEXT NOT NULL CHECK (role IN ('system', 'user', 'assistant', 'tool')),
        content TEXT NOT NULL,
        token_count INTEGER NOT NULL,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        UNIQUE (conversation_id, seq)
      );

      CREATE TABLE message_parts (
        part_id TEXT PRIMARY KEY,
        message_id INTEGER NOT NULL REFERENCES messages(message_id) ON DELETE CASCADE,
        session_id TEXT NOT NULL,
        part_type TEXT NOT NULL CHECK (part_type IN (
          'text', 'reasoning', 'tool', 'patch', 'file',
          'subtask', 'compaction', 'step_start', 'step_finish',
          'snapshot', 'agent', 'retry'
        )),
        ordinal INTEGER NOT NULL,
        text_content TEXT,
        is_ignored INTEGER,
        is_synthetic INTEGER,
        tool_call_id TEXT,
        tool_name TEXT,
        tool_status TEXT,
        tool_input TEXT,
        tool_output TEXT,
        tool_error TEXT,
        tool_title TEXT,
        patch_hash TEXT,
        patch_files TEXT,
        file_mime TEXT,
        file_name TEXT,
        file_url TEXT,
        subtask_prompt TEXT,
        subtask_desc TEXT,
        subtask_agent TEXT,
        step_reason TEXT,
        step_cost REAL,
        step_tokens_in INTEGER,
        step_tokens_out INTEGER,
        snapshot_hash TEXT,
        compaction_auto INTEGER,
        metadata TEXT,
        UNIQUE (message_id, ordinal)
      );
    `);

    db.prepare(`INSERT INTO conversations (conversation_id, session_id, title) VALUES (?, ?, ?)`).run(
      1,
      "legacy-session",
      "Legacy",
    );
    db.prepare(
      `INSERT INTO messages (message_id, conversation_id, seq, role, content, token_count)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(1, 1, 1, "assistant", "", 0);
    db.prepare(
      `INSERT INTO message_parts (
         part_id, message_id, session_id, part_type, ordinal, text_content,
         tool_call_id, tool_name, tool_input, tool_output, metadata
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      "part-1",
      1,
      "legacy-session",
      "text",
      0,
      null,
      null,
      null,
      null,
      null,
      JSON.stringify({
        rawType: "function_call",
        originalRole: "assistant",
        raw: {
          type: "function_call",
          call_id: "fc_legacy_123",
          name: "bash",
          arguments: { cmd: "pwd" },
        },
      }),
    );

    runLcmMigrations(db, { fts5Available: false });

    const row = db.prepare(
      `SELECT tool_call_id, tool_name, tool_input
       FROM message_parts
       WHERE part_id = ?`,
    ).get("part-1") as {
      tool_call_id: string | null;
      tool_name: string | null;
      tool_input: string | null;
    };

    expect(row.tool_call_id).toBe("fc_legacy_123");
    expect(row.tool_name).toBe("bash");
    expect(row.tool_input).toBe('{"cmd":"pwd"}');
  });

  it("skips completed backfills on repeat startup", () => {
    const db = createTestDb("repeat-startup.db");
    runLcmMigrations(db, { fts5Available: false });

    db.prepare(`INSERT INTO conversations (conversation_id, session_id, title) VALUES (?, ?, ?)`).run(
      1,
      "repeat-session",
      "Repeat",
    );
    db.prepare(
      `INSERT INTO summaries (summary_id, conversation_id, kind, content, token_count, file_ids)
       VALUES (?, ?, ?, ?, ?, '[]')`,
    ).run("sum-leaf", 1, "leaf", "leaf", 5);
    db.prepare(
      `INSERT INTO summaries (summary_id, conversation_id, kind, content, token_count, file_ids)
       VALUES (?, ?, ?, ?, ?, '[]')`,
    ).run("sum-condensed", 1, "condensed", "condensed", 10);
    db.prepare(
      `INSERT INTO summary_parents (summary_id, parent_summary_id, ordinal)
       VALUES (?, ?, ?)`,
    ).run("sum-condensed", "sum-leaf", 0);

    db.prepare(
      `INSERT INTO messages (message_id, conversation_id, seq, role, content, token_count)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(1, 1, 1, "assistant", "", 0);
    db.prepare(
      `INSERT INTO message_parts (
         part_id, message_id, session_id, part_type, ordinal, text_content,
         tool_call_id, tool_name, tool_input, tool_output, metadata
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      "part-1",
      1,
      "repeat-session",
      "text",
      0,
      null,
      null,
      null,
      null,
      null,
      JSON.stringify({
        rawType: "function_call",
        raw: {
          call_id: "fc_repeat_123",
          name: "bash",
          arguments: { cmd: "pwd" },
        },
      }),
    );

    const logMessages: string[] = [];
    runLcmMigrations(db, {
      fts5Available: false,
      log: {
        info(message) {
          logMessages.push(message);
        },
      },
    });

    const condensedRow = db.prepare(
      `SELECT depth, earliest_at, latest_at, descendant_count, source_message_token_count
       FROM summaries
       WHERE summary_id = ?`,
    ).get("sum-condensed") as {
      depth: number;
      earliest_at: string | null;
      latest_at: string | null;
      descendant_count: number;
      source_message_token_count: number;
    };
    expect(condensedRow).toEqual({
      depth: 0,
      earliest_at: null,
      latest_at: null,
      descendant_count: 0,
      source_message_token_count: 0,
    });

    const messagePartRow = db.prepare(
      `SELECT tool_call_id, tool_name, tool_input
       FROM message_parts
       WHERE part_id = ?`,
    ).get("part-1") as {
      tool_call_id: string | null;
      tool_name: string | null;
      tool_input: string | null;
    };
    expect(messagePartRow).toEqual({
      tool_call_id: null,
      tool_name: null,
      tool_input: null,
    });

    expect(logMessages.filter((message) => message.includes("migration step skipped"))).toEqual([
      "[lcm] migration step skipped: step=repairOpenClawMetadataIdentityState algorithmVersion=2 reason=already-complete",
      "[lcm] migration step skipped: step=backfillSummaryDepths algorithmVersion=1 reason=already-complete",
      "[lcm] migration step skipped: step=backfillSummaryMetadata algorithmVersion=1 reason=already-complete",
      "[lcm] migration step skipped: step=backfillToolCallColumns algorithmVersion=1 reason=already-complete",
      "[lcm] migration step skipped: step=repairContextItemOrdinals algorithmVersion=1 reason=already-complete",
    ]);
  });

  it("wraps the full migration in one exclusive transaction", () => {
    const db = createTestDb("exclusive-transaction.db");
    seedLegacySummaryGraph(db);

    const execCalls: string[] = [];
    const instrumentedDb = {
      prepare(sql: string) {
        return db.prepare(sql);
      },
      exec(sql: string) {
        execCalls.push(sql.trim());
        return db.exec(sql);
      },
    } as unknown as Parameters<typeof runLcmMigrations>[0];

    runLcmMigrations(instrumentedDb, { fts5Available: false });

    const beginStatements = execCalls.filter((sql) => sql.startsWith("BEGIN"));
    expect(beginStatements).toEqual(["BEGIN EXCLUSIVE"]);
    expect(execCalls.at(-1)).toBe("COMMIT");
  });

  it("adds messages.stable_event_key column and partial unique index", () => {
    const db = createTestDb("stable-event-key.db");
    runLcmMigrations(db, { fts5Available: false });

    const cols = db.prepare(`PRAGMA table_info(messages)`).all() as Array<{ name: string }>;
    expect(cols.some((c) => c.name === "stable_event_key")).toBe(true);

    const idx = db
      .prepare(
        `SELECT 1 FROM sqlite_master WHERE type='index' AND name='messages_stable_event_key_unique'`,
      )
      .get();
    expect(idx).toBeDefined();
  });

  it("retries a versioned backfill cleanly after the state write fails", () => {
    const db = createTestDb("retry-state-write.db");
    seedLegacySummaryGraph(db);

    const failingDb = {
      prepare(sql: string) {
        if (sql.includes("INSERT INTO lcm_migration_state")) {
          throw new Error("simulated state write failure");
        }
        return db.prepare(sql);
      },
      exec(sql: string) {
        return db.exec(sql);
      },
    } as unknown as Parameters<typeof runLcmMigrations>[0];

    expect(() => runLcmMigrations(failingDb, { fts5Available: false })).toThrow(
      "simulated state write failure",
    );

    const failedSummaryColumns = db.prepare(`PRAGMA table_info(summaries)`).all() as Array<{
      name?: string;
    }>;
    const failedConversationColumns = db.prepare(`PRAGMA table_info(conversations)`).all() as Array<{
      name?: string;
    }>;
    const migrationStateTable = db.prepare(
      `SELECT name
       FROM sqlite_master
       WHERE type = 'table' AND name = 'lcm_migration_state'`,
    ).get() as { name?: string } | undefined;

    expect(failedSummaryColumns.some((column) => column.name === "depth")).toBe(false);
    expect(failedSummaryColumns.some((column) => column.name === "earliest_at")).toBe(false);
    expect(failedSummaryColumns.some((column) => column.name === "latest_at")).toBe(false);
    expect(failedConversationColumns.some((column) => column.name === "session_key")).toBe(false);
    expect(failedConversationColumns.some((column) => column.name === "active")).toBe(false);
    expect(migrationStateTable).toBeUndefined();

    runLcmMigrations(db, { fts5Available: false });

    const recoveredRow = db.prepare(
      `SELECT depth, earliest_at, latest_at, descendant_count, source_message_token_count
       FROM summaries
       WHERE summary_id = ?`,
    ).get("sum-condensed") as {
      depth: number;
      earliest_at: string | null;
      latest_at: string | null;
      descendant_count: number;
      source_message_token_count: number;
    };

    expect(recoveredRow.depth).toBe(1);
    expect(recoveredRow.earliest_at).toContain("2026-01-01");
    expect(recoveredRow.latest_at).toContain("2026-01-01");
    expect(recoveredRow.descendant_count).toBe(1);
    expect(recoveredRow.source_message_token_count).toBe(4);

    const stateRowsAfterRetry = db
      .prepare(
        `SELECT step_name, algorithm_version
         FROM lcm_migration_state
         ORDER BY step_name`,
      )
      .all() as Array<{ step_name: string; algorithm_version: number }>;
    expect(stateRowsAfterRetry).toEqual([
      { step_name: "backfillSummaryDepths", algorithm_version: 1 },
      { step_name: "backfillSummaryMetadata", algorithm_version: 1 },
      { step_name: "backfillToolCallColumns", algorithm_version: 1 },
      { step_name: "repairContextItemOrdinals", algorithm_version: 1 },
      { step_name: "repairOpenClawMetadataIdentityState", algorithm_version: 2 },
    ]);
  });
});

describe("runLcmMigrations lcm_schema_version pin (#581)", () => {
  type SchemaVersionRow = {
    id: number;
    version: number;
    binary_version: string;
    upgraded_at: string;
  };

  it("records the schema version pin on a fresh install", () => {
    const db = createTestDb("schema-version-fresh.db");

    runLcmMigrations(db, { fts5Available: false });

    const rows = db
      .prepare(`SELECT id, version, binary_version, upgraded_at FROM lcm_schema_version`)
      .all() as SchemaVersionRow[];

    expect(rows).toHaveLength(1);
    expect(rows[0]?.id).toBe(1);
    expect(rows[0]?.version).toBe(BINARY_SCHEMA_VERSION);
    expect(rows[0]?.binary_version).toBe(packageJson.version);
    expect(rows[0]?.upgraded_at).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);

    // Enforce single-row CHECK (id = 1) invariant.
    expect(() =>
      db
        .prepare(
          `INSERT INTO lcm_schema_version (id, version, binary_version) VALUES (2, 1, '0.0.0')`,
        )
        .run(),
    ).toThrow();
  });

  it("upgrades a legacy pre-#581 database without lcm_schema_version and writes the pin row", () => {
    const db = createTestDb("schema-version-legacy.db");
    seedLegacySummaryGraph(db);

    const beforeTable = db
      .prepare(
        `SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'lcm_schema_version'`,
      )
      .get();
    expect(beforeTable).toBeUndefined();

    runLcmMigrations(db, { fts5Available: false });

    const pin = db
      .prepare(`SELECT id, version, binary_version, upgraded_at FROM lcm_schema_version WHERE id = 1`)
      .get() as SchemaVersionRow | undefined;

    expect(pin).toBeDefined();
    expect(pin?.id).toBe(1);
    expect(pin?.version).toBe(BINARY_SCHEMA_VERSION);
    expect(pin?.binary_version).toBe(packageJson.version);
    expect(pin?.upgraded_at).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);

    // Existing legacy user data is preserved.
    const messageRow = db
      .prepare(`SELECT content FROM messages WHERE message_id = 1`)
      .get() as { content: string } | undefined;
    expect(messageRow?.content).toBe("hello");
  });

  it("upgrades from an older schema version and updates version, binary_version, and upgraded_at", () => {
    const db = createTestDb("schema-version-upgrade.db");
    runLcmMigrations(db, { fts5Available: false });

    db.prepare(
      `UPDATE lcm_schema_version
       SET version = ?, binary_version = ?, upgraded_at = ?
       WHERE id = 1`,
    ).run(BINARY_SCHEMA_VERSION, "1.2.0", "2025-01-01 00:00:00");

    const nextVersion = BINARY_SCHEMA_VERSION + 1;
    runLcmMigrations(db, {
      fts5Available: false,
      binarySchemaVersion: nextVersion,
      binaryVersion: "2.0.0",
    });

    const pin = db
      .prepare(`SELECT id, version, binary_version, upgraded_at FROM lcm_schema_version WHERE id = 1`)
      .get() as SchemaVersionRow;

    expect(pin.id).toBe(1);
    expect(pin.version).toBe(nextVersion);
    expect(pin.binary_version).toBe("2.0.0");
    expect(pin.upgraded_at).not.toBe("2025-01-01 00:00:00");
    expect(pin.upgraded_at).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
  });

  it("refuses downgrade against a newer DB schema with actionable error and zero DB mutations", () => {
    const db = createTestDb("schema-version-downgrade.db");
    // Minimal DB containing only lcm_schema_version at a future version and a
    // sentinel table to verify zero DDL/DML mutations occur when refusing.
    db.exec(`
      CREATE TABLE lcm_schema_version (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        version INTEGER NOT NULL,
        binary_version TEXT NOT NULL,
        upgraded_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      INSERT INTO lcm_schema_version (id, version, binary_version, upgraded_at)
      VALUES (1, ${BINARY_SCHEMA_VERSION + 2}, '2.4.0', '2026-06-01 12:34:56');
    `);

    const execCalls: string[] = [];
    const instrumentedDb = {
      prepare(sql: string) {
        return db.prepare(sql);
      },
      exec(sql: string) {
        execCalls.push(sql.trim());
        return db.exec(sql);
      },
    } as unknown as Parameters<typeof runLcmMigrations>[0];

    let caughtError: unknown;
    try {
      runLcmMigrations(instrumentedDb, { fts5Available: false });
    } catch (error) {
      caughtError = error;
    }

    expect(caughtError).toBeInstanceOf(LcmSchemaVersionError);
    expect(caughtError).toBeInstanceOf(Error);
    const message = (caughtError as Error).message;
    expect(message).toContain(String(BINARY_SCHEMA_VERSION + 2));
    expect(message).toContain("2.4.0");
    expect(message).toContain(String(BINARY_SCHEMA_VERSION));
    expect(message).toMatch(/upgrade/i);
    expect(message).toMatch(/backup/i);

    // Zero DDL/DML statements executed against the database.
    expect(execCalls).toEqual([]);

    // Database tables and pin row remain completely untouched.
    const tables = (
      db
        .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name`)
        .all() as Array<{ name: string }>
    ).map((row) => row.name);
    expect(tables).toEqual(["lcm_schema_version"]);

    const pin = db
      .prepare(`SELECT id, version, binary_version, upgraded_at FROM lcm_schema_version WHERE id = 1`)
      .get() as SchemaVersionRow;
    expect(pin).toEqual({
      id: 1,
      version: BINARY_SCHEMA_VERSION + 2,
      binary_version: "2.4.0",
      upgraded_at: "2026-06-01 12:34:56",
    });
  });

  it("treats a same-version restart as a no-op on lcm_schema_version", () => {
    const db = createTestDb("schema-version-same-version.db");
    runLcmMigrations(db, { fts5Available: false });

    db.prepare(
      `UPDATE lcm_schema_version
       SET binary_version = ?, upgraded_at = ?
       WHERE id = 1`,
    ).run("1.2.3", "2026-02-03 04:05:06");

    runLcmMigrations(db, {
      fts5Available: false,
      binarySchemaVersion: BINARY_SCHEMA_VERSION,
      binaryVersion: "1.9.9",
    });

    const pin = db
      .prepare(`SELECT id, version, binary_version, upgraded_at FROM lcm_schema_version WHERE id = 1`)
      .get() as SchemaVersionRow;

    expect(pin).toEqual({
      id: 1,
      version: BINARY_SCHEMA_VERSION,
      binary_version: "1.2.3",
      upgraded_at: "2026-02-03 04:05:06",
    });
  });

  it("does not bump lcm_schema_version when a migration step fails midway", () => {
    const db = createTestDb("schema-version-failed-migration.db");
    runLcmMigrations(db, { fts5Available: false });

    db.prepare(
      `UPDATE lcm_schema_version
       SET version = ?, binary_version = ?, upgraded_at = ?
       WHERE id = 1`,
    ).run(BINARY_SCHEMA_VERSION, "1.2.0", "2026-03-04 05:06:07");

    // Force a failure midway through the upgrade migration.
    const failingDb = {
      prepare(sql: string) {
        if (sql.includes("PRAGMA table_info(large_files)")) {
          throw new Error("simulated mid-migration failure");
        }
        return db.prepare(sql);
      },
      exec(sql: string) {
        return db.exec(sql);
      },
    } as unknown as Parameters<typeof runLcmMigrations>[0];

    expect(() =>
      runLcmMigrations(failingDb, {
        fts5Available: false,
        binarySchemaVersion: BINARY_SCHEMA_VERSION + 1,
        binaryVersion: "2.0.0",
      }),
    ).toThrow("simulated mid-migration failure");

    const pin = db
      .prepare(`SELECT id, version, binary_version, upgraded_at FROM lcm_schema_version WHERE id = 1`)
      .get() as SchemaVersionRow;
    expect(pin).toEqual({
      id: 1,
      version: BINARY_SCHEMA_VERSION,
      binary_version: "1.2.0",
      upgraded_at: "2026-03-04 05:06:07",
    });
  });

  it.each([
    { label: "zero", sqlValue: "0" },
    { label: "negative integer", sqlValue: "-1" },
    { label: "fractional float", sqlValue: "1.5" },
    { label: "non-numeric text", sqlValue: "'corrupt'" },
  ])("fails closed on malformed stored schema version ($label)", ({ sqlValue }) => {
    const db = createTestDb(`schema-version-malformed-${sqlValue.replace(/[^a-z0-9]/gi, "_")}.db`);
    db.exec(`
      CREATE TABLE lcm_schema_version (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        version INTEGER NOT NULL,
        binary_version TEXT NOT NULL,
        upgraded_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      INSERT INTO lcm_schema_version (id, version, binary_version)
      VALUES (1, ${sqlValue}, '9.9.9');
    `);

    const execCalls: string[] = [];
    const instrumentedDb = {
      prepare(sql: string) {
        return db.prepare(sql);
      },
      exec(sql: string) {
        execCalls.push(sql.trim());
        return db.exec(sql);
      },
    } as unknown as Parameters<typeof runLcmMigrations>[0];

    expect(() => runLcmMigrations(instrumentedDb, { fts5Available: false })).toThrow(
      LcmSchemaVersionError,
    );
    expect(execCalls).toEqual([]);
  });

  it("rejects invalid binarySchemaVersion option values before touching the DB", () => {
    const db = createTestDb("schema-version-invalid-option.db");

    for (const invalidVersion of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() =>
        runLcmMigrations(db, {
          fts5Available: false,
          binarySchemaVersion: invalidVersion,
        }),
      ).toThrow();
    }

    const tables = db
      .prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`)
      .all() as Array<{ name: string }>;
    expect(tables).toEqual([]);
  });

  it("populates id = 1 pin when lcm_schema_version table exists but is empty", () => {
    const db = createTestDb("schema-version-empty-table.db");
    db.exec(`
      CREATE TABLE lcm_schema_version (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        version INTEGER NOT NULL,
        binary_version TEXT NOT NULL,
        upgraded_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
    `);

    runLcmMigrations(db, { fts5Available: false });

    const pin = db
      .prepare(`SELECT id, version, binary_version, upgraded_at FROM lcm_schema_version WHERE id = 1`)
      .get() as SchemaVersionRow | undefined;
    expect(pin?.id).toBe(1);
    expect(pin?.version).toBe(BINARY_SCHEMA_VERSION);
    expect(pin?.binary_version).toBe(packageJson.version);
  });

  it("fails closed when lcm_schema_version has unexpected schema or non-id-1 rows", () => {
    const dbUnexpectedRow = createTestDb("schema-version-wrong-id.db");
    dbUnexpectedRow.exec(`
      CREATE TABLE lcm_schema_version (
        id INTEGER PRIMARY KEY,
        version INTEGER NOT NULL,
        binary_version TEXT NOT NULL,
        upgraded_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      INSERT INTO lcm_schema_version (id, version, binary_version)
      VALUES (2, ${BINARY_SCHEMA_VERSION + 1}, '3.0.0');
    `);
    expect(() => runLcmMigrations(dbUnexpectedRow, { fts5Available: false })).toThrow(
      LcmSchemaVersionError,
    );

    const dbBadSchema = createTestDb("schema-version-bad-columns.db");
    dbBadSchema.exec(`
      CREATE TABLE lcm_schema_version (
        id INTEGER PRIMARY KEY,
        schema_rev INTEGER NOT NULL
      );
    `);
    expect(() => runLcmMigrations(dbBadSchema, { fts5Available: false })).toThrow(
      LcmSchemaVersionError,
    );
  });

  it("refuses downgrade cleanly when a newer DB adds extra additive columns to lcm_schema_version", () => {
    const db = createTestDb("schema-version-extra-columns.db");
    db.exec(`
      CREATE TABLE lcm_schema_version (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        version INTEGER NOT NULL,
        binary_version TEXT NOT NULL,
        upgraded_at TEXT NOT NULL DEFAULT (datetime('now')),
        notes TEXT,
        min_reader_version INTEGER NOT NULL DEFAULT 2
      );
      INSERT INTO lcm_schema_version (id, version, binary_version, upgraded_at, notes, min_reader_version)
      VALUES (1, ${BINARY_SCHEMA_VERSION + 1}, '2.5.0', '2026-07-01 00:00:00', 'additive future metadata', 2);
    `);

    const execCalls: string[] = [];
    const instrumentedDb = {
      prepare(sql: string) {
        return db.prepare(sql);
      },
      exec(sql: string) {
        execCalls.push(sql.trim());
        return db.exec(sql);
      },
    } as unknown as Parameters<typeof runLcmMigrations>[0];

    let caughtError: unknown;
    try {
      runLcmMigrations(instrumentedDb, { fts5Available: false });
    } catch (error) {
      caughtError = error;
    }

    expect(caughtError).toBeInstanceOf(LcmSchemaVersionError);
    const message = (caughtError as Error).message;
    expect(message).toContain(String(BINARY_SCHEMA_VERSION + 1));
    expect(message).toContain("2.5.0");
    expect(message).toContain(String(BINARY_SCHEMA_VERSION));
    expect(message).toMatch(/upgrade/i);
    expect(execCalls).toEqual([]);

    const tables = (
      db
        .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name`)
        .all() as Array<{ name: string }>
    ).map((row) => row.name);
    expect(tables).toEqual(["lcm_schema_version"]);
  });

  it("does not misclassify transient SQLite busy or locked errors as LcmSchemaVersionError", () => {
    const db = createTestDb("schema-version-sqlite-busy.db");
    db.exec(`
      CREATE TABLE lcm_schema_version (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        version INTEGER NOT NULL,
        binary_version TEXT NOT NULL,
        upgraded_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
    `);

    const busyError = Object.assign(new Error("database is locked"), { errcode: 5 });
    const busySelectDb = {
      prepare(sql: string) {
        if (sql.includes("SELECT version, binary_version, upgraded_at FROM lcm_schema_version")) {
          throw busyError;
        }
        return db.prepare(sql);
      },
      exec(sql: string) {
        return db.exec(sql);
      },
    } as unknown as Parameters<typeof runLcmMigrations>[0];

    let caughtSelectError: unknown;
    try {
      runLcmMigrations(busySelectDb, { fts5Available: false });
    } catch (error) {
      caughtSelectError = error;
    }
    expect(caughtSelectError).toBe(busyError);
    expect(caughtSelectError).not.toBeInstanceOf(LcmSchemaVersionError);

    const lockedError = Object.assign(new Error("database table is locked"), { errcode: 6 });
    const lockedCountDb = {
      prepare(sql: string) {
        if (sql.includes("SELECT COUNT(*) AS count FROM lcm_schema_version")) {
          throw lockedError;
        }
        return db.prepare(sql);
      },
      exec(sql: string) {
        return db.exec(sql);
      },
    } as unknown as Parameters<typeof runLcmMigrations>[0];

    let caughtCountError: unknown;
    try {
      runLcmMigrations(lockedCountDb, { fts5Available: false });
    } catch (error) {
      caughtCountError = error;
    }
    expect(caughtCountError).toBe(lockedError);
    expect(caughtCountError).not.toBeInstanceOf(LcmSchemaVersionError);
  });
});
