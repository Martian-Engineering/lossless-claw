import { createHash } from "node:crypto";
import type { AgentMessage } from "./openclaw-bridge.js";
import type { VisibleSessionTranscriptMessageEntry } from "./types.js";
import type { SummaryStore } from "./store/summary-store.js";
import type { ConversationStore } from "./store/conversation-store.js";

type Receipt = { summaryId: string; content: string };
export type ToolLoopProjection = Map<string, Receipt>;

// A reused call id alone cannot authorize replacing a result. Keep no raw payloads.
function identity(message: AgentMessage): string {
  return createHash("sha256").update(JSON.stringify([
    // Provider replay can sanitize call_123 to call123. The original id
    // stays on the envelope, and changed content never matches.
    message.toolCallId?.replace(/[^a-zA-Z0-9]/g, ""), message.toolName,
    message.timestamp, message.__openclaw?.runId, message.content,
  ])).digest("hex");
}

export async function collectToolLoopProjection(
  entries: VisibleSessionTranscriptMessageEntry[],
  conversationId: number,
  conversations: ConversationStore,
  summaries: SummaryStore,
): Promise<ToolLoopProjection> {
  const keys = new Map<number, string>();
  for (const { message, entryId } of entries) {
    if (message.role !== "toolResult" || !message.toolCallId) continue;
    const row = await conversations.getTranscriptEntryAnchorCandidate(conversationId, entryId);
    if (row?.role === "tool") keys.set(row.messageId, identity(message));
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
    result.set(keys.get(messageId)!, receipt);
  }
  return result;
}

/** Preserve every active-turn envelope and pair. Only project already summarized tool content. */
export function projectToolLoop(messages: AgentMessage[], projection?: ToolLoopProjection): AgentMessage[] {
  if (!projection?.size) return messages;
  const seen = new Set<string>();
  return messages.map(message => {
    if (message.role !== "toolResult" || !message.toolCallId) return message;
    const receipt = projection.get(identity(message));
    if (!receipt) return message;
    const { summaryId, content } = receipt;
    const text = seen.has(summaryId)
      ? `[Result summarized in ${summaryId}]`
      : `[Tool results summary ${summaryId}]\n${content}`;
    seen.add(summaryId);
    return { ...message, content: [{ type: "text", text }] };
  });
}
