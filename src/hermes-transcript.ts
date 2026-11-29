import { createHash } from "node:crypto";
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
  sessionId: string;
  session: SourceRow;
  rows: SourceRow[];
  messages: HermesSourceMessage[];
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

function sourceProjection(columns: string[]): string {
  // Node 22's SQLite TEXT conversion stops at NUL. JSON quoting escapes NUL
  // before the native read; non-TEXT values retain their SQLite storage type.
  return columns.map((name) => {
    const column = '"' + name.replaceAll('"', '""') + '"';
    return "CASE WHEN typeof(" + column + ") = 'text' THEN json_quote(" + column + ") ELSE " + column + " END AS " + column;
  }).join(", ");
}

export function hermesPrefixHash(transcript: HermesTranscript, rowCount: number): string | null {
  if (!Number.isSafeInteger(rowCount) || rowCount < 0 || rowCount > transcript.rows.length) {
    return null;
  }
  return hash({ session: transcript.session, rows: transcript.rows.slice(0, rowCount) });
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
  const content = decodeContent(row.content);
  const blocks: unknown[] = Array.isArray(content)
    ? [...content]
    : content === null || content === undefined ? []
      : typeof content === "string" ? [{ type: "text", text: content }]
        : [{ type: "text", text: JSON.stringify(content) }];
  if (row.tool_calls !== null && row.tool_calls !== undefined) {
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
    ...(typeof row.reasoning_content === "string" ? { reasoning_content: row.reasoning_content } : {}),
  } as AgentMessage;
}

/** One selected session in a read-only SQLite snapshot; never enumerate sessions or FTS. */
export function readHermesTranscript(file: string, sessionId: string): HermesTranscript {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec("PRAGMA query_only = ON; PRAGMA busy_timeout = 5000; BEGIN");
    const columns = db.prepare("PRAGMA table_info(messages)").all()
      .map((row) => row.name).filter((name): name is string => typeof name === "string");
    for (const name of ["id", "session_id", "role", "content", "tool_call_id", "tool_calls", "tool_name", "timestamp"]) {
      if (!columns.includes(name)) {
        throw new Error("Unsupported Hermes schema: messages." + name + " is missing.");
      }
    }
    // Mutable session counters, prompts, model config and gateway state are not conversation history.
    const session = db.prepare("SELECT " + sourceProjection(["id", "source", "started_at", "parent_session_id"]) + " FROM sessions WHERE id = ?")
      .get(sessionId);
    if (!session) {
      throw new Error("The selected Hermes session does not exist.");
    }
    const rows = db.prepare("SELECT " + sourceProjection(columns) + " FROM messages WHERE session_id = ? ORDER BY id").all(sessionId)
      .map(serializableRow);
    const messages: HermesSourceMessage[] = [];
    const archivedRecords: SourceRow[] = [];
    const logicalMessages = new Set<string>();
    for (const row of rows) {
      if (!Number.isSafeInteger(row.id) || (row.id as number) <= 0) {
        throw new Error("Hermes message ids must be positive safe integers.");
      }
      if ((row.role !== "user" && row.role !== "assistant" && row.role !== "tool") ||
          row._compressed_summary === 1 || (row.active === 0 && row.compacted !== 1)) {
        archivedRecords.push(row);
        continue;
      }
      // Compaction can clone a carried message under a new row id. Only a
      // durable uid plus identical payload proves a duplicate, never text alone.
      if (typeof row.message_uid === "string" && row.message_uid) {
        const identity = hash([
          row.message_uid, row.role, row.content, row.timestamp,
          row.tool_call_id, row.tool_calls, row.tool_name, row.reasoning,
          row.reasoning_content, row.reasoning_details, row.codex_reasoning_items,
          row.codex_message_items, row.api_content, row.display_kind,
        ]);
        if (logicalMessages.has(identity)) {
          archivedRecords.push(row);
          continue;
        }
        logicalMessages.add(identity);
      }
      const rowHash = hash(row);
      messages.push({
        message: canonicalMessage(row), row, rowId: row.id as number, hash: rowHash,
        id: "hermes:" + encodeURIComponent(sessionId) + ":" + row.id + ":" + rowHash,
      });
    }
    if (messages.length === 0) {
      throw new Error("Hermes source contains no importable conversation records.");
    }
    const transcript: HermesTranscript = {
      sessionId, session: serializableRow(session), rows, messages, archivedRecords, hash: "",
      warnings: [
        "Only the selected Hermes session is imported, including its compacted original rows. Parent sessions and external attachments are not resolved. Hidden/archived session flags do not exclude an explicitly selected session.",
        "System, session-meta, compression-summary, rewound and proven compaction-clone rows are archival provenance, not conversation turns. Session prompts and model configuration are not imported.",
        "Hermes provenance ids are not OpenClaw transcript anchors. Native continuation requires matching user/assistant text in a later host transcript tail.",
      ],
    };
    transcript.hash = hermesPrefixHash(transcript, rows.length)!;
    return transcript;
  } finally {
    db.close();
  }
}
