import { createHash, type Hash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import type { AgentMessage } from "./openclaw-bridge.js";

type SourceRow = Record<string, unknown>;

export type HermesSourceMessage = {
  message: AgentMessage;
  row: SourceRow;
  rowId: number;
  hash: string;
  id: string;
};

export type HermesTranscript = {
  file: string;
  sessionId: string;
  session: SourceRow;
  rows: { length: number };
  externalizedValues: number;
  truncatedValues: number;
  messages: Array<Pick<HermesSourceMessage, "rowId" | "hash" | "id">>;
  archivedRecords: SourceRow[];
  hash: string;
  warnings: string[];
};

function hash(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function serializableRow(row: SourceRow): SourceRow {
  return Object.fromEntries(Object.keys(row).sort().map((key) => {
    const stored = row[key];
    const value = typeof stored === "string" ? JSON.parse(stored) : stored;
    return [key, value instanceof Uint8Array ? { encoding: "base64", data: Buffer.from(value).toString("base64") } : value];
  }));
}

export const HERMES_INLINE_BYTES = 1024 * 1024;
export type HermesExternalValue = { hermesExternal: true; sessionId: string; rowId: number; column: string; storageType: string; byteLength: number; sha256: string; conversationId?: number };

export function isHermesExternalValue(value: unknown): value is HermesExternalValue {
  return !!value && typeof value === "object" && (value as HermesExternalValue).hermesExternal === true;
}

function sourceProjection(columns: string[], bounded = false): string {
  // Node 22's SQLite TEXT conversion stops at NUL. JSON quoting escapes NUL
  // before the native read; non-TEXT values retain their SQLite storage type.
  return columns.map((name) => {
    const column = '"' + name.replaceAll('"', '""') + '"';
    const oversized = bounded ? "WHEN length(CAST(" + column + " AS BLOB)) > " + HERMES_INLINE_BYTES + " THEN NULL " : "";
    return "CASE " + oversized + "WHEN typeof(" + column + ") = 'text' THEN json_quote(" + column + ") ELSE " + column + " END AS " + column;
  }).join(", ");
}

export function hermesPrefixHash(transcript: HermesTranscript, rowCount: number): string | null {
  if (!Number.isSafeInteger(rowCount) || rowCount < 0 || rowCount > transcript.rows.length) {
    return null;
  }
  const db = new DatabaseSync(transcript.file, { readOnly: true });
  try {
    db.exec("PRAGMA query_only = ON; BEGIN");
    const digest = createHash("sha256").update('{"session":' + JSON.stringify(transcript.session) + ',"rows":[');
    let n = 0;
    for (const row of iterateHermesRows(transcript.file, transcript.sessionId, undefined, db)) {
      if (n === rowCount) break;
      if (n++) digest.update(",");
      updateSourceHash(digest, row, db);
    }
    return n === rowCount ? digest.update("]}").digest("hex") : null;
  } finally { db.close(); }
}

function decodeContent(content: unknown): unknown {
  if (typeof content !== "string" || !content.startsWith("\0json:")) {
    return content;
  }
  try {
    return JSON.parse(content.slice(6));
  } catch {
    // Hermes itself retains malformed legacy sentinels as literal text.
    return content;
  }
}

function canonicalMessage(row: SourceRow): AgentMessage {
  const content = isHermesExternalValue(row.content) ? externalValueMarker(row.content) : decodeContent(row.content);
  const blocks: unknown[] = Array.isArray(content)
    ? [...content]
    : content === null || content === undefined ? []
      : typeof content === "string" ? [{ type: "text", text: content }]
        : [{ type: "text", text: JSON.stringify(content) }];
  if (isHermesExternalValue(row.tool_calls)) {
    blocks.push({ type: "text", text: externalValueMarker(row.tool_calls) });
  } else if (row.tool_calls !== null && row.tool_calls !== undefined) {
    let calls: unknown;
    try {
      calls = JSON.parse(String(row.tool_calls));
    } catch {
      throw new Error("Malformed Hermes tool_calls at row " + row.id + ": expected JSON.");
    }
    if (!Array.isArray(calls)) {
      throw new Error("Malformed Hermes tool_calls at row " + row.id + ": expected an array.");
    }
    for (const call of calls) {
      if (!call || typeof call !== "object" || Array.isArray(call)) {
        throw new Error("Malformed Hermes tool call at row " + row.id + ".");
      }
      const value = call as SourceRow;
      const fn = value.function as SourceRow | undefined;
      if (value.type !== "function" || !fn || typeof fn.name !== "string" || typeof value.id !== "string") {
        throw new Error("Unsupported Hermes tool call at row " + row.id + "; refusing a lossy projection.");
      }
      blocks.push({ type: "function_call", call_id: value.id, name: fn.name, arguments: fn.arguments });
    }
  }
  if (typeof row.timestamp !== "number" || !Number.isFinite(row.timestamp) ||
      !Number.isFinite(new Date(row.timestamp * 1000).getTime())) {
    throw new Error("Invalid Hermes timestamp at row " + row.id + ".");
  }
  return {
    role: row.role === "tool" ? "toolResult" : row.role,
    content: blocks,
    timestamp: row.timestamp * 1000,
    ...(typeof row.tool_call_id === "string" ? { toolCallId: row.tool_call_id } : {}),
    ...(typeof row.tool_name === "string" ? { toolName: row.tool_name } : {}),
    ...(typeof row.reasoning_content === "string" ? { reasoning_content: row.reasoning_content }
      : isHermesExternalValue(row.reasoning_content) ? { reasoning_content: externalValueMarker(row.reasoning_content) } : {}),
  } as AgentMessage;
}

export function externalValueFileId(value: HermesExternalValue, conversationId = value.conversationId): string {
  return "file_" + hash({ ...value, conversationId }).slice(0, 16);
}

export function externalValueMarker(value: HermesExternalValue): string {
  return "[LCM File: " + externalValueFileId(value) + " | Hermes " + value.column + " | " + value.byteLength + " bytes]\nInline projection externalized without truncation; original bytes retained in large_files.";
}

function quoteColumn(name: string): string { return '"' + name.replaceAll('"', '""') + '"'; }

export function* hermesValueChunks(db: DatabaseSync, sessionId: string, rowId: number, column: string): Generator<Uint8Array> {
  const statement = db.prepare("SELECT substr(CAST(" + quoteColumn(column) + " AS BLOB), ?, 65536) AS chunk FROM messages WHERE session_id = ? AND id = ?");
  for (let offset = 1; ; offset += 65536) {
    const value = statement.get(offset, sessionId, rowId)?.chunk;
    if (!(value instanceof Uint8Array) || value.length === 0) break;
    yield value;
  }
}

/** Feed the original v1 canonical JSON bytes, including externalized cells. */
function updateSourceHash(digest: Hash, value: unknown, db: DatabaseSync): void {
  if (isHermesExternalValue(value)) {
    if (value.storageType === "text") {
      const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
      digest.update('"');
      for (const chunk of hermesValueChunks(db, value.sessionId, value.rowId, value.column)) {
        digest.update(JSON.stringify(decoder.decode(chunk, { stream: true })).slice(1, -1));
      }
      digest.update(JSON.stringify(decoder.decode()).slice(1, -1)).update('"');
    } else {
      digest.update('{"encoding":"base64","data":"');
      let pending = Buffer.alloc(0);
      for (const chunk of hermesValueChunks(db, value.sessionId, value.rowId, value.column)) {
        const bytes = Buffer.concat([pending, chunk]);
        const end = bytes.length - bytes.length % 3;
        digest.update(bytes.subarray(0, end).toString("base64"));
        pending = Buffer.from(bytes.subarray(end));
      }
      digest.update(pending.toString("base64")).update('"}');
    }
  } else if (Array.isArray(value)) {
    digest.update("[");
    value.forEach((item, index) => { if (index) digest.update(","); updateSourceHash(digest, item ?? null, db); });
    digest.update("]");
  } else if (value && typeof value === "object") {
    digest.update("{");
    Object.entries(value).forEach(([key, item], index) => {
      if (index) digest.update(",");
      digest.update(JSON.stringify(key) + ":"); updateSourceHash(digest, item, db);
    });
    digest.update("}");
  } else digest.update(JSON.stringify(value) ?? "null");
}

/** A read-only snapshot and at most one bounded row in JS at a time. */
export function* iterateHermesRows(file: string, sessionId: string, rowId?: number, connection?: DatabaseSync): Generator<SourceRow> {
  const db = connection ?? new DatabaseSync(file, { readOnly: true });
  try {
    if (!connection) db.exec("PRAGMA query_only = ON; PRAGMA busy_timeout = 5000; BEGIN");
    const columns = db.prepare("PRAGMA table_info(messages)").all().map((r) => String(r.name));
    for (const name of ["id", "session_id", "role", "content", "tool_call_id", "tool_calls", "tool_name", "timestamp"]) {
      if (!columns.includes(name)) throw new Error("Unsupported Hermes schema: messages." + name + " is missing.");
    }
    const sizes = columns.map((name) => "length(CAST(" + quoteColumn(name) + " AS BLOB)) AS " + quoteColumn(name));
    const sizeQuery = db.prepare("SELECT " + sizes.join(",") + " FROM messages WHERE session_id = ? AND id = ?");
    const sql = "SELECT " + sourceProjection(columns, true) + " FROM messages WHERE session_id = ?" + (rowId === undefined ? "" : " AND id = ?") + " ORDER BY id";
    for (const raw of db.prepare(sql).iterate(...(rowId === undefined ? [sessionId] : [sessionId, rowId]))) {
      const row = serializableRow(raw);
      if (!Number.isSafeInteger(row.id) || (row.id as number) <= 0) throw new Error("Hermes message ids must be positive safe integers.");
      // Only NULL projections can be oversized; avoid a second query for normal populated rows.
      if (columns.some((column) => row[column] === null)) {
        const lengths = sizeQuery.get(sessionId, row.id as number)!;
        for (const column of columns) {
          if (Number(lengths[column]) <= HERMES_INLINE_BYTES) continue;
          const digest = createHash("sha256");
          for (const chunk of hermesValueChunks(db, sessionId, row.id as number, column)) digest.update(chunk);
          const storageType = db.prepare("SELECT typeof(" + quoteColumn(column) + ") AS t FROM messages WHERE session_id = ? AND id = ?").get(sessionId, row.id as number)!.t;
          row[column] = { hermesExternal: true, sessionId, rowId: row.id, column, storageType, byteLength: lengths[column], sha256: digest.digest("hex") };
        }
      }
      yield row;
    }
  } finally { if (!connection) db.close(); }
}

function isArchived(row: SourceRow, logicalMessages: Set<string>, db: DatabaseSync): boolean {
  if ((row.role !== "user" && row.role !== "assistant" && row.role !== "tool") ||
      row._compressed_summary === 1 || (row.active === 0 && row.compacted !== 1)) return true;
  if (typeof row.message_uid === "string" && row.message_uid) {
    const digest = createHash("sha256");
    updateSourceHash(digest, [
      row.message_uid, row.role, row.content, row.timestamp, row.tool_call_id, row.tool_calls,
      row.tool_name, row.reasoning, row.reasoning_content, row.reasoning_details,
      row.codex_reasoning_items, row.codex_message_items, row.api_content, row.display_kind,
    ], db);
    const identity = digest.digest("hex");
    if (logicalMessages.has(identity)) return true;
    logicalMessages.add(identity);
  }
  return false;
}

function sourceMessage(sessionId: string, row: SourceRow, db: DatabaseSync): HermesSourceMessage {
  const digest = createHash("sha256");
  updateSourceHash(digest, row, db);
  const rowHash = digest.digest("hex");
  return { message: canonicalMessage(row), row, rowId: row.id as number, hash: rowHash,
    id: "hermes:" + encodeURIComponent(sessionId) + ":" + row.id + ":" + rowHash };
}

export function* iterateHermesMessages(source: HermesTranscript, conversationId?: number): Generator<HermesSourceMessage> {
  const accepted = new Set(source.messages.map((m) => m.rowId));
  const db = new DatabaseSync(source.file, { readOnly: true });
  try {
    db.exec("PRAGMA query_only = ON; BEGIN");
    for (const row of iterateHermesRows(source.file, source.sessionId, undefined, db)) {
      if (accepted.has(row.id as number)) {
        for (const value of Object.values(row)) if (isHermesExternalValue(value)) value.conversationId = conversationId;
        yield sourceMessage(source.sessionId, row, db);
      }
    }
  } finally { db.close(); }
}

/** Preflight retains only IDs/hashes, never session-sized payloads. */
export function readHermesTranscript(file: string, sessionId: string): HermesTranscript {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec("PRAGMA query_only = ON; PRAGMA busy_timeout = 5000; BEGIN");
    const raw = db.prepare("SELECT " + sourceProjection(["id", "source", "started_at", "parent_session_id"]) + " FROM sessions WHERE id = ?").get(sessionId);
    if (!raw) throw new Error("The selected Hermes session does not exist.");
    const session = serializableRow(raw);
    const source: HermesTranscript = {
      file, sessionId, session, rows: { length: 0 }, messages: [], archivedRecords: [], hash: "",
      externalizedValues: 0, truncatedValues: 0,
      warnings: [
        "Only the selected Hermes session is imported, including its compacted original rows. Parent sessions and external attachments are not resolved. Hidden/archived session flags do not exclude an explicitly selected session.",
        "System, session-meta, compression-summary, rewound and proven compaction-clone rows are archival provenance, not conversation turns. Session prompts and model configuration are not imported.",
        "Hermes provenance ids are not OpenClaw transcript anchors. Native continuation requires matching user/assistant text in a later host transcript tail.",
      ],
    };
    const digest = createHash("sha256").update('{"session":' + JSON.stringify(session) + ',"rows":[');
    const logical = new Set<string>();
    for (const row of iterateHermesRows(file, sessionId, undefined, db)) {
      if (source.rows.length++) digest.update(",");
      updateSourceHash(digest, row, db);
      source.externalizedValues += Object.values(row).filter(isHermesExternalValue).length;
      if (isArchived(row, logical, db)) {
        source.archivedRecords.push({ id: row.id });
      } else {
        const item = sourceMessage(sessionId, row, db); // Validate before accepting; do not retain its payload.
        const rowId = item.rowId, rowHash = item.hash, id = item.id;
        source.messages.push({ rowId, hash: rowHash, id });
      }
    }
    if (!source.messages.length) throw new Error("Hermes source contains no importable conversation records.");
    source.hash = digest.update("]}").digest("hex");
    return source;
  } finally { db.close(); }
}
