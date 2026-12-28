import { createHash } from "node:crypto";
import { mkdir, open } from "node:fs/promises";
import { join } from "node:path";
import { SummaryStore } from "./store/summary-store.js";
import { DatabaseSync } from "node:sqlite";
import { buildMessageParts, toStoredMessage } from "./message-content.js";
import { externalValueFileId, hermesValueChunks, isHermesExternalValue, iterateHermesRows, hermesPrefixHash, readHermesTranscript, type HermesSourceMessage, type HermesTranscript } from "./hermes-transcript.js";

type Receipt = { part_id: string; metadata: string };

function sourceParts(db: DatabaseSync, conversationId: number): Receipt[] {
  return db.prepare(
    `SELECT p.part_id, json_object('hermesSource', json_object(
       'version', json_extract(p.metadata, '$.hermesSource.version'),
       'sessionId', json_extract(p.metadata, '$.hermesSource.sessionId'),
       'id', json_extract(p.metadata, '$.hermesSource.id'),
       'rowId', json_extract(p.metadata, '$.hermesSource.rowId'),
       'acceptedPrefix', json_extract(p.metadata, '$.hermesSource.acceptedPrefix')
     )) AS metadata FROM message_parts p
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
  if (source.row.tool_calls && !isHermesExternalValue(source.row.tool_calls)) {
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
    ...(source.rowId === transcript.messages[0].rowId ? {
      session: transcript.session,
      acceptedPrefix: { rowCount: transcript.rows.length, sha256: transcript.hash },
      archivalRowCount: transcript.archivedRecords.length,
    } : {}),
  } });
  return parts;
}

export function updateHermesReceipt(db: DatabaseSync, conversationId: number, source: HermesTranscript): void {
  const first = sourceParts(db, conversationId)[0];
  if (!first) {
    throw new Error("Hermes source checkpoint is missing; refusing to commit.");
  }
  const metadata = JSON.parse(String(db.prepare("SELECT metadata FROM message_parts WHERE part_id = ?").get(first.part_id)!.metadata));
  metadata.hermesSource.acceptedPrefix = { rowCount: source.rows.length, sha256: source.hash };
  metadata.hermesSource.archivalRowCount = source.archivedRecords.length;
  const result = db.prepare("UPDATE message_parts SET metadata = ? WHERE part_id = ?")
    .run(JSON.stringify(metadata), first.part_id);
  if (result.changes !== 1) {
    throw new Error("Hermes source checkpoint could not be updated.");
  }
}

/** Archive records are separate bounded parts, not one unbounded metadata string. */
export async function persistHermesArchives(
  db: DatabaseSync, summaryStore: SummaryStore, conversationId: number, source: HermesTranscript, stateDir: string,
): Promise<void> {
  const first = db.prepare("SELECT message_id, session_id FROM message_parts WHERE part_id = ?").get(sourceParts(db, conversationId)[0]?.part_id ?? "");
  if (!first) throw new Error("Hermes source checkpoint is missing.");
  let ordinal = Number(db.prepare("SELECT MAX(ordinal) AS n FROM message_parts WHERE message_id = ?").get(first.message_id!)!.n) + 1;
  const archived = new Set(source.archivedRecords.map((row) => row.id));
  const exists = db.prepare("SELECT 1 FROM message_parts WHERE part_id = ?");
  const insert = db.prepare("INSERT INTO message_parts(part_id,message_id,session_id,part_type,ordinal,metadata) VALUES (?,?,?,'agent',?,?)");
  const sourceDb = new DatabaseSync(source.file, { readOnly: true });
  try {
    sourceDb.exec("PRAGMA query_only = ON; BEGIN");
    for (const row of iterateHermesRows(source.file, source.sessionId, undefined, sourceDb)) {
      for (const value of Object.values(row)) {
        if (!isHermesExternalValue(value)) continue;
        const fileId = externalValueFileId(value, conversationId);
        const existing = await summaryStore.getLargeFile(fileId);
        if (existing) continue;
        // Use the same lcm-files/<conversation>/ layout as runtime externalization.
        const dir = join(process.env.LCM_LARGE_FILES_DIR || join(stateDir, "lcm-files"), String(conversationId));
        await mkdir(dir, { recursive: true, mode: 0o700 });
        const path = join(dir, fileId + ".bin");
        let output;
        try { output = await open(path, "wx", 0o600); }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
          // A rolled-back transaction may leave an immutable file. Verify it,
          // never overwrite or delete it, then bind it in this transaction.
          const input = await open(path, "r");
          const existingHash = createHash("sha256");
          let existingBytes = 0;
          try {
            for await (const chunk of input.createReadStream({ autoClose: false })) {
              existingHash.update(chunk); existingBytes += chunk.length;
            }
          } finally { await input.close(); }
          if (existingBytes !== value.byteLength || existingHash.digest("hex") !== value.sha256) throw new Error("Hermes externalized file integrity mismatch.");
        }
        const digest = createHash("sha256");
        let bytes = 0;
        try {
          for (const chunk of hermesValueChunks(sourceDb, source.sessionId, value.rowId, value.column)) {
            digest.update(chunk); bytes += chunk.length;
            if (output) await output.writeFile(chunk);
          }
        } finally { await output?.close(); }
        if (bytes !== value.byteLength || digest.digest("hex") !== value.sha256) throw new Error("Hermes externalized value changed during import.");
        await summaryStore.insertLargeFile({ fileId, conversationId, fileName: "Hermes-" + value.column,
          mimeType: value.storageType === "text" ? "text/plain" : "application/octet-stream",
          byteSize: bytes, storageUri: path, explorationSummary: "Hermes original bytes; externalized without truncation." });
      }
      if (!archived.has(row.id)) continue;
      const partId = "hermes-archive:" + conversationId + ":" + row.id;
      if (!exists.get(partId)) insert.run(partId, first.message_id!, first.session_id!, ordinal++,
        JSON.stringify({ hermesArchive: { version: 1, sessionId: source.sessionId, sourceRecord: row } }));
    }
  } finally { sourceDb.close(); }
}
