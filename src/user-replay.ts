import { createHash } from "node:crypto";
import type { AgentMessage } from "./openclaw-bridge.js";
import { getTranscriptEntryId } from "./transcript.js";
import { createLiveCoverageSignature } from "./message-signatures.js";

/** Replay identity of one visible transcript user entry, as persisted by the host. */
export type UserReplayIdentity = {
  idempotencyKey: string;
  /** Digest of the entry's live-coverage signature. */
  signature: string;
};

/** Canonical replay facts supplied by the transcript owner for one retained entry. */
export type UserReplaySource = {
  message: AgentMessage;
  carriers: AgentMessage[];
};

/** Digest of a message's live-coverage signature, comparable across stored and live copies. */
function replaySignatureOf(message: AgentMessage): string {
  return createHash("sha256").update(createLiveCoverageSignature(message)).digest("hex");
}

/**
 * Observe the replay identity carried by a transcript user message. Entries
 * without a key observe '' for both fields so they are never restored.
 */
export function observeUserReplayIdentity(message: AgentMessage): UserReplayIdentity {
  const key = Reflect.get(message, "idempotencyKey");
  return typeof key === "string" && key
    ? { idempotencyKey: key, signature: replaySignatureOf(message) }
    : { idempotencyKey: "", signature: "" };
}

/**
 * Restore host replay metadata only for retained, canonically identified raw
 * users. `identities` maps visible transcript entry ids to the replay identity
 * observed on that user entry.
 */
export function restoreRawUserReplay(
  assembled: AgentMessage[],
  live: AgentMessage[],
  identities: ReadonlyMap<string, UserReplayIdentity>,
  sources?: ReadonlyMap<string, UserReplaySource>,
): { messages: AgentMessage[]; carrierParents: Map<AgentMessage, AgentMessage> } {
  const carrierParents = new Map<AgentMessage, AgentMessage>();
  if (identities.size === 0 && !sources) return { messages: assembled, carrierParents };
  const liveByKey = new Map<string, number>();
  const duplicateKeys = new Set<string>();
  for (const [index, message] of live.entries()) {
    const key = Reflect.get(message, "idempotencyKey");
    if (message.role !== "user" || typeof key !== "string" || !key) continue;
    if (liveByKey.has(key)) duplicateKeys.add(key);
    liveByKey.set(key, index);
  }
  const messages = assembled.flatMap(message => {
    if (message.role !== "user") return [message];
    const entryId = getTranscriptEntryId(message);
    if (sources) {
      const source = entryId ? sources.get(entryId) : undefined;
      // Canonical entry identity is necessary but not sufficient: externalized
      // content must retain LCM's replacement rather than revive the raw payload.
      if (!source || replaySignatureOf(message) !== replaySignatureOf(source.message)) return [message];
      const restored = { ...message, ...source.message, content: message.content } as AgentMessage;
      for (const carrier of source.carriers) carrierParents.set(carrier, restored);
      return [restored, ...source.carriers];
    }
    const identity = entryId ? identities.get(entryId) : undefined;
    const key = identity?.idempotencyKey;
    if (!identity || !key || duplicateKeys.has(key)) return [message];
    const index = liveByKey.get(key);
    const source = index !== undefined ? live[index] : undefined;
    // Never graft replay identity by matching text alone, nor undo externalization.
    if (!source || replaySignatureOf(message) !== identity.signature ||
        replaySignatureOf(source) !== identity.signature) return [message];
    const restored = { ...message, timestamp: source.timestamp, idempotencyKey: key } as AgentMessage;
    const replay = [restored];
    for (let next = index! + 1; next < live.length; next++) {
      const carrier = live[next]!;
      const details = Reflect.get(carrier, "details");
      const customType = Reflect.get(carrier, "customType");
      // OpenClaw appends a system-update carrier after the runtime context when
      // the system prompt changes; dropping it rewrites the cached history.
      const isRuntimeContext = customType === "openclaw.runtime-context" && !!details &&
        details.runtimeContextCarrier === true && details.source === "openclaw-runtime-context";
      if (carrier.role !== "custom" || !(isRuntimeContext || customType === "openclaw.system-update")) break;
      replay.push(carrier);
      carrierParents.set(carrier, restored);
    }
    return replay;
  });
  return { messages, carrierParents };
}
