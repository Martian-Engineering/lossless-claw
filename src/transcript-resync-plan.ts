/**
 * Pure planning helpers for cursor resync: bulk id reconciliation, rewrite
 * restamps, in-order suffix content matching, and the fresh-start budget.
 * No IO and no logging, so every decision is unit-testable.
 */
import type { ContentMatchCandidate, StoredTranscriptRow } from "./store/transcript-cursor-store.js";
import type { TranscriptHistoryGap } from "./store/transcript-gap-store.js";
import type { UserReplayIdentity } from "./user-replay.js";

/** Payload-free facts about one visible entry gathered during the scan pass. */
export type ScannedVisibleEntry = {
  entryId: string;
  parentId: string | null;
  seq: number;
  supersedesEntryId?: string;
  /** Storage token estimate; 0 for entries LCM does not persist. */
  tokens: number;
  /** Host replay identity of a user entry; absent for other roles. */
  userReplay?: UserReplayIdentity;
  /** True when LCM's storage policy would have stored this entry. */
  gapEligible?: boolean;
};

/** Result of reconciling the visible id set against stored ids. */
export type ResyncPlan = {
  /** Visible index -> stored row to restamp with that entry's id. */
  restamps: Map<number, StoredTranscriptRow>;
  /** Last visible index whose id is stored (or restamped); -1 when none. */
  lastKnownIndex: number;
  /** Conversation seq of the row anchoring the last known index; null when unanchored. */
  anchorRowSeq: number | null;
  /** Unknown visible entries before the anchor that resync leaves unimported. */
  unimportedBeforeAnchor: number;
  /** Every known visible index with the row it maps to, in visible order. */
  knownRows: Array<{ index: number; row: StoredTranscriptRow }>;
};

const MAX_SUPERSEDES_CHAIN = 64;

/**
 * Follow host `supersedesEntryId` links from one entry to a stored row whose id
 * has left the visible projection. Only rows not yet claimed qualify.
 */
export function resolveSupersededRow(params: {
  entryId: string;
  supersedesById: ReadonlyMap<string, string>;
  stored: ReadonlyMap<string, StoredTranscriptRow>;
  visibleIds: ReadonlySet<string>;
  claimedMessageIds: ReadonlySet<number>;
}): StoredTranscriptRow | null {
  let predecessor = params.supersedesById.get(params.entryId);
  for (let steps = 0; predecessor && steps < MAX_SUPERSEDES_CHAIN; steps += 1) {
    const row = params.stored.get(predecessor);
    if (row && !params.visibleIds.has(predecessor) && !params.claimedMessageIds.has(row.messageId)) {
      return row;
    }
    predecessor = params.supersedesById.get(predecessor);
  }
  return null;
}

/**
 * Reconcile scanned visible ids against the stored id map in one pass.
 *
 * Known ids anchor the conversation; entries carrying a supersedes link to a
 * stored, no-longer-visible id are planned as restamps and also count as
 * known. Unknown entries before the last known index are never imported:
 * appending them would place history out of order, and they are storage
 * policy skips, pre-start history, or legacy unstamped rows.
 */
export function planResync(
  entries: readonly ScannedVisibleEntry[],
  stored: ReadonlyMap<string, StoredTranscriptRow>,
): ResyncPlan {
  const visibleIds = new Set(entries.map((entry) => entry.entryId));
  const supersedesById = new Map<string, string>();
  for (const entry of entries) {
    if (entry.supersedesEntryId) {
      supersedesById.set(entry.entryId, entry.supersedesEntryId);
    }
  }

  const restamps = new Map<number, StoredTranscriptRow>();
  const claimed = new Set<number>();
  let lastKnownIndex = -1;
  let anchorRowSeq: number | null = null;
  const knownRows: ResyncPlan["knownRows"] = [];
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index]!;
    const direct = stored.get(entry.entryId);
    const row =
      direct ??
      resolveSupersededRow({
        entryId: entry.entryId,
        supersedesById,
        stored,
        visibleIds,
        claimedMessageIds: claimed,
      });
    if (!row) {
      continue;
    }
    if (!direct) {
      restamps.set(index, row);
      claimed.add(row.messageId);
    }
    knownRows.push({ index, row });
    lastKnownIndex = index;
    anchorRowSeq = row.seq;
  }

  // Count unknown entries that sit between the first and last known entry.
  let unimportedBeforeAnchor = 0;
  if (knownRows.length > 0) {
    const known = new Set(knownRows.map((entry) => entry.index));
    for (let index = knownRows[0]!.index; index < lastKnownIndex; index += 1) {
      if (!known.has(index)) {
        unimportedBeforeAnchor += 1;
      }
    }
  }
  return { restamps, lastKnownIndex, anchorRowSeq, unimportedBeforeAnchor, knownRows };
}

/**
 * Find history gaps before the anchor: runs of gap-eligible unknown entries
 * between two consecutive known entries whose rows are adjacent in storage.
 *
 * A run counts only when the neighbors' rows are in order and no stored row
 * sits between them (`rowsBetween` returns 0); otherwise legacy unstamped
 * rows may already cover it and coverage cannot be proven by id, so it is
 * not reported. Entries before the first known entry are pre-start history,
 * not gaps.
 */
export function findHistoryGaps(
  entries: readonly ScannedVisibleEntry[],
  knownRows: ResyncPlan["knownRows"],
  rowsBetween: (lowSeq: number, highSeq: number) => number,
): TranscriptHistoryGap[] {
  const gaps: TranscriptHistoryGap[] = [];
  for (let pair = 1; pair < knownRows.length; pair += 1) {
    const before = knownRows[pair - 1]!;
    const after = knownRows[pair]!;
    // Collect the eligible unknown entries strictly between the two known ones.
    const run: ScannedVisibleEntry[] = [];
    for (let index = before.index + 1; index < after.index; index += 1) {
      if (entries[index]!.gapEligible) {
        run.push(entries[index]!);
      }
    }
    if (run.length === 0 || after.row.seq <= before.row.seq) {
      continue;
    }
    if (rowsBetween(before.row.seq, after.row.seq) > 0) {
      continue;
    }
    gaps.push({
      firstEntryId: run[0]!.entryId,
      lastEntryId: run.at(-1)!.entryId,
      firstVisibleSeq: run[0]!.seq,
      lastVisibleSeq: run.at(-1)!.seq,
      entryCount: run.length,
      prevMessageId: before.row.messageId,
      nextMessageId: after.row.messageId,
    });
  }
  return gaps;
}

/**
 * Return the first index of the newest suffix of `entries[from..]` whose
 * persisted tokens fit `budgetTokens`, mirroring `trimBootstrapMessagesToBudget`:
 * the newest persisted entry is always kept unless it alone exceeds the budget,
 * in which case nothing is imported (returns `entries.length`).
 */
export function budgetStartIndex(
  entries: readonly ScannedVisibleEntry[],
  from: number,
  budgetTokens: number,
): number {
  const budget = Number.isFinite(budgetTokens) ? Math.max(0, Math.floor(budgetTokens)) : 0;
  let total = 0;
  let kept = 0;
  let start = entries.length;
  for (let index = entries.length - 1; index >= from; index -= 1) {
    const tokens = entries[index]!.tokens;
    if (tokens <= 0) {
      // Entries LCM does not persist consume no budget.
      continue;
    }
    if (kept > 0 && total + tokens > budget) {
      break;
    }
    total += tokens;
    kept += 1;
    start = index;
  }
  if (kept === 1 && total > budget) {
    return entries.length;
  }
  return kept === 0 ? entries.length : start;
}

/**
 * Key a stored row or visible entry for suffix content matching, or return
 * null when nothing distinguishes it. Tool-call ids join the content hash, so
 * tool-call-only messages (empty text, calls kept in parts) only pair with the
 * same calls. A message with no text and no tool-call ids has no key and is
 * never content-matched: leaving it unstamped beats stamping a guess.
 */
export function contentMatchKey(input: {
  identityHash: string | null;
  toolCallIds: readonly string[];
  hasContent: boolean;
}): string | null {
  if (!input.identityHash) {
    return null;
  }
  const toolCallIds = [...new Set(input.toolCallIds)].sort();
  if (!input.hasContent && toolCallIds.length === 0) {
    return null;
  }
  return toolCallIds.length === 0
    ? input.identityHash
    : [input.identityHash, ...toolCallIds].join("\u0000");
}

/**
 * In-order content matcher for rewritten suffixes. Candidate rows are stored
 * rows after the anchor whose ids left the projection (or were never
 * stamped). Each claim takes the earliest unclaimed row with the same
 * `contentMatchKey` and proven payload equivalence that follows the previous
 * claim. The key only narrows candidates: model-authored tool ids can recur
 * with different arguments. Rows without a key are never offered.
 */
export class SuffixContentMatcher {
  private readonly byId = new Map<number, ContentMatchCandidate>();
  private readonly byKey = new Map<string, ContentMatchCandidate[]>();
  private readonly pointers = new Map<string, number>();
  private lastClaimedSeq = Number.NEGATIVE_INFINITY;
  /** Claims made while more than one in-order candidate shared the entry's keys. */
  multiCandidateClaims = 0;

  constructor(rows: readonly ContentMatchCandidate[]) {
    const ordered = [...rows].sort((left, right) => left.seq - right.seq);
    for (const row of ordered) {
      const key = contentMatchKey(row);
      if (!key) {
        continue;
      }
      this.byId.set(row.messageId, row);
      const group = this.byKey.get(key) ?? [];
      group.push(row);
      this.byKey.set(key, group);
    }
  }

  /** True when no candidate rows exist. */
  get isEmpty(): boolean {
    return this.byKey.size === 0;
  }

  /** Proven host delivery may claim only a candidate in the same ordered suffix. */
  claimMessageId(messageId: number): ContentMatchCandidate | null {
    const row = this.byId.get(messageId);
    if (!row || row.seq <= this.lastClaimedSeq) return null;
    this.lastClaimedSeq = row.seq;
    return row;
  }

  /** Verify candidates before claiming: a rejected payload must not consume order. */
  async claim(
    key: string,
    matches: (row: ContentMatchCandidate) => Promise<boolean>,
  ): Promise<ContentMatchCandidate | null> {
    return this.claimAny([key], matches);
  }

  /**
   * Claim the earliest proven candidate across every key of one entry. An
   * entry can carry several keys (for example, rows stored before and after
   * a keying change); preferring one key would let a later row win over an
   * earlier one and strand the earlier row behind the order fence.
   */
  async claimAny(
    keys: readonly string[],
    matches: (row: ContentMatchCandidate) => Promise<boolean>,
  ): Promise<ContentMatchCandidate | null> {
    // Lazily merge the seq-ordered groups; each cursor only moves forward.
    const cursors: { key: string; group: ContentMatchCandidate[]; index: number }[] = [];
    let remaining = 0;
    for (const key of new Set(keys)) {
      const group = this.byKey.get(key);
      if (!group) continue;
      const index = this.advancePastFence(key, group);
      remaining += group.length - index;
      cursors.push({ key, group, index });
    }
    const tried = new Set<number>();
    for (;;) {
      let next: (typeof cursors)[number] | undefined;
      for (const cursor of cursors) {
        if (cursor.index >= cursor.group.length) continue;
        if (!next || cursor.group[cursor.index]!.seq < next.group[next.index]!.seq) next = cursor;
      }
      if (!next) return null;
      const row = next.group[next.index]!;
      if (tried.has(row.messageId)) {
        next.index += 1;
        continue;
      }
      tried.add(row.messageId);
      if (!(await matches(row))) {
        next.index += 1;
        continue;
      }
      if (remaining > 1) {
        this.multiCandidateClaims += 1;
      }
      this.pointers.set(next.key, next.index + 1);
      this.lastClaimedSeq = row.seq;
      // Persist every key's skip over rows now behind the order fence, so a
      // losing key is not rescanned on later claims. Rejected rows after the
      // fence stay eligible.
      for (const cursor of cursors) {
        if (cursor !== next) this.advancePastFence(cursor.key, cursor.group);
      }
      return row;
    }
  }

  /** Move a key's pointer past rows at or behind the order fence; returns it. */
  private advancePastFence(key: string, group: readonly ContentMatchCandidate[]): number {
    let index = this.pointers.get(key) ?? 0;
    while (index < group.length && group[index]!.seq <= this.lastClaimedSeq) {
      index += 1;
    }
    this.pointers.set(key, index);
    return index;
  }
}
