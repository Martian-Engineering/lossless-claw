import type { DatabaseSync } from "node:sqlite";
import { buildMessageParts, toStoredMessage } from "./message-content.js";
import { hermesPrefixHash, readHermesTranscript, type HermesSourceMessage, type HermesTranscript } from "./hermes-transcript.js";

type Receipt = { part_id: string; metadata: string };

function sourceParts(db: DatabaseSync, conversationId: number): Receipt[] {
  return db.prepare(
    `SELECT p.part_id, p.metadata FROM message_parts p
     JOIN messages m ON m.message_id = p.message_id
     WHERE m.conversation_id = ? AND json_valid(p.metadata)
       AND json_extract(p.metadata, '$.hermesSource') IS NOT NULL
     ORDER BY m.seq, p.ordinal`,
  ).all(conversationId) as Receipt[];
}

export function assertHermesSourceUnchanged(file: string, source: HermesTranscript): void {
  if (readHermesTranscript(file, source.sessionId).hash !== source.hash) {
    throw new Error("Hermes source changed after preflight; no imported rows will be committed.");
  }
}

export function validateHermesReplay(
  db: DatabaseSync, conversationId: number, existingCount: number, source: HermesTranscript,
): Set<string> {
  const parts = sourceParts(db, conversationId);
  if (parts.length !== existingCount) {
    throw new Error("Hermes destination contains native, Codex or unmarked messages; use a fresh destination before its first live LCM turn.");
  }
  const ids = new Set<string>();
  const current = new Map(source.messages.map((item) => [item.rowId, item.id]));
  for (const part of parts) {
    const provenance = JSON.parse(part.metadata).hermesSource;
    if (provenance.version !== 1 || provenance.sessionId !== source.sessionId ||
        typeof provenance.id !== "string" || current.get(provenance.rowId) !== provenance.id) {
      throw new Error("Hermes source binding changed, or previously imported rows were rewritten or truncated.");
    }
    if (ids.has(provenance.id)) {
      throw new Error("Hermes destination contains duplicate source identities; refusing to append.");
    }
    ids.add(provenance.id);
  }
  if (parts.length > 0) {
    const receipt = JSON.parse(parts[0].metadata).hermesSource.acceptedPrefix;
    if (!receipt || !Number.isSafeInteger(receipt.rowCount) || receipt.rowCount <= 0 ||
        typeof receipt.sha256 !== "string" || hermesPrefixHash(source, receipt.rowCount) !== receipt.sha256) {
      throw new Error("Hermes source no longer preserves its accepted row prefix, including archival records; refusing rewritten or truncated history.");
    }
  }
  return ids;
}

export function hermesStoredMessage(source: HermesSourceMessage): ReturnType<typeof toStoredMessage> {
  const stored = toStoredMessage(source.message);
  // Tool blocks are structured parts; messages.content is the searchable projection.
  if (source.row.tool_calls) {
    const calls = JSON.parse(String(source.row.tool_calls)) as Array<{ function: { name: string; arguments: unknown } }>;
    stored.content = [stored.content, ...calls.flatMap((call) => [call.function.name,
      typeof call.function.arguments === "string" ? call.function.arguments : JSON.stringify(call.function.arguments) ?? "",
    ])].filter(Boolean).join("\n");
  }
  return stored;
}

export function addHermesProvenance(
  parts: ReturnType<typeof buildMessageParts>, source: HermesSourceMessage,
  transcript: HermesTranscript, destinationSessionId: string,
): ReturnType<typeof buildMessageParts> {
  if (parts.length === 0) {
    parts.push({ sessionId: destinationSessionId, partType: "agent", ordinal: 0, textContent: null });
  }
  const first = parts[0];
  const metadata = typeof first.metadata === "string" ? JSON.parse(first.metadata) : {};
  first.metadata = JSON.stringify({ ...metadata, hermesSource: {
    version: 1, id: source.id, sessionId: transcript.sessionId,
    rowId: source.rowId, rowHash: source.hash, sourceRecord: source.row,
    ...(source === transcript.messages[0] ? {
      session: transcript.session,
      acceptedPrefix: { rowCount: transcript.rows.length, sha256: transcript.hash },
      archivedRecords: transcript.archivedRecords,
    } : {}),
  } });
  return parts;
}

export function updateHermesReceipt(db: DatabaseSync, conversationId: number, source: HermesTranscript): void {
  const first = sourceParts(db, conversationId)[0];
  if (!first) {
    throw new Error("Hermes source checkpoint is missing; refusing to commit.");
  }
  const metadata = JSON.parse(first.metadata);
  metadata.hermesSource.acceptedPrefix = { rowCount: source.rows.length, sha256: source.hash };
  metadata.hermesSource.archivedRecords = source.archivedRecords;
  const result = db.prepare("UPDATE message_parts SET metadata = ? WHERE part_id = ?")
    .run(JSON.stringify(metadata), first.part_id);
  if (result.changes !== 1) {
    throw new Error("Hermes source checkpoint could not be updated.");
  }
}
