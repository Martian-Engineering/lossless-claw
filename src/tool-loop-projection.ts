import { createHash } from "node:crypto";
import type { AgentMessage } from "./openclaw-bridge.js";
import type { VisibleSessionTranscriptMessageEntry } from "./types.js";
import type { SummaryStore } from "./store/summary-store.js";
import type { ConversationStore } from "./store/conversation-store.js";

type Receipt = { summaryId: string; content: string };
export type ToolLoopProjection = Map<string, Receipt>;

// Never retain a raw result. A replay ID alone is not evidence of coverage.
function fingerprint(message: AgentMessage): string {
  return createHash("sha256").update(JSON.stringify([
    message.toolName, message.timestamp, message.__openclaw?.runId, message.content,
  ])).digest("hex");
}

// OpenClaw strict replay caps the alphanumeric ID at 40 characters and
// can append an eight-character hash to disambiguate a reserved ID.
function replayIds(id: string): Set<string> {
  const strict = id.replace(/[^a-zA-Z0-9]/g, "").slice(0, 40);
  if (!strict) return new Set([id]);
  const suffix = createHash("sha256").update(id).digest("hex").slice(0, 8);
  return new Set([id, strict, strict.slice(0, 32) + suffix]);
}

/** Inter-session notifications are user-role entries inside a running tool loop.
 * Unknown provenance is a boundary. Only widen the projection candidate list,
 * never the host's admission or the raw-tail coverage check. */
export function projectionStart(entries: VisibleSessionTranscriptMessageEntry[], latestUser: number): number {
  for (let i = latestUser; i >= 0; i--) {
    const message = entries[i]!.message;
    if (message.role === "user" && message.provenance?.kind !== "inter_session") return i;
  }
  return latestUser;
}

export async function collectToolLoopProjection(
  entries: VisibleSessionTranscriptMessageEntry[],
  conversationId: number,
  conversations: ConversationStore,
  summaries: SummaryStore,
): Promise<ToolLoopProjection> {
  const keys = new Map<number, string[]>();
  const seen = new Set<string>();
  const ambiguous = new Set<string>();
  for (const { message, entryId } of entries) {
    if (message.role !== "toolResult" || !message.toolCallId) continue;
    const digest = fingerprint(message);
    const aliases = Array.from(replayIds(message.toolCallId), id => `${digest}:${id}`);
    // Include uncovered entries in collision checks: a retained raw result
    // must never inherit another call's summary after ID normalization.
    for (const key of aliases) {
      if (seen.has(key)) ambiguous.add(key);
      seen.add(key);
    }
    const row = await conversations.getTranscriptEntryAnchorCandidate(conversationId, entryId);
    if (row?.role === "tool") keys.set(row.messageId, aliases);
  }
  const receipts = new Map<string, Receipt>();
  const result: ToolLoopProjection = new Map();
  for (const { messageId, summaryId } of await summaries.getLeafSummaryLinksForMessageIds(
    conversationId, [...keys.keys()],
  )) {
    let receipt = receipts.get(summaryId);
    if (!receipt) {
      const summary = await summaries.getSummary(summaryId);
      if (!summary?.content) continue;
      receipt = { summaryId, content: summary.content };
      receipts.set(summaryId, receipt);
    }
    for (const key of keys.get(messageId) ?? []) {
      if (!ambiguous.has(key)) result.set(key, receipt);
    }
  }
  return result;
}

/** Preserve every active-turn envelope and pair. Only project already summarized tool content. */
export function projectToolLoop(messages: AgentMessage[], projection?: ToolLoopProjection): AgentMessage[] {
  if (!projection?.size) return messages;
  const seen = new Set<string>();
  return messages.map(message => {
    if (message.role !== "toolResult" || !message.toolCallId) return message;
    const receipt = projection.get(`${fingerprint(message)}:${message.toolCallId}`);
    if (!receipt) return message;
    const { summaryId, content } = receipt;
    const text = seen.has(summaryId)
      ? `[Result summarized in ${summaryId}]`
      : `[Tool results summary ${summaryId}]\n${content}`;
    seen.add(summaryId);
    return { ...message, content: [{ type: "text", text }] };
  });
}
