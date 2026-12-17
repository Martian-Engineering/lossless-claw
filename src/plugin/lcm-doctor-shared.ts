import type { DatabaseSync } from "node:sqlite";
import {
  BARE_EMERGENCY_TRUNCATION_MARKER,
  FALLBACK_DIRECTIVE_SUMMARY_MARKER,
  FALLBACK_SUMMARY_MARKER,
  TRUNCATED_SUMMARY_PREFIX,
} from "../summary-fallback.js";

export {
  BARE_EMERGENCY_TRUNCATION_MARKER,
  FALLBACK_SUMMARY_MARKER,
  TRUNCATED_SUMMARY_PREFIX,
};
export const EMERGENCY_FALLBACK_MODEL = "emergency-fallback";
export const TRUNCATED_SUMMARY_WINDOW = 40;
export const FALLBACK_SUMMARY_WINDOW = 80;

export type DoctorMarkerKind = "old" | "new" | "fallback" | "emergency";

export type DoctorSummaryCandidate = {
  conversationId: number;
  summaryId: string;
  markerKind: DoctorMarkerKind;
};

export type DoctorConversationCounts = {
  total: number;
  old: number;
  truncated: number;
  fallback: number;
  emergency: number;
};

export type DoctorSummaryStats = {
  candidates: DoctorSummaryCandidate[];
  total: number;
  old: number;
  truncated: number;
  fallback: number;
  emergency: number;
  byConversation: Map<number, DoctorConversationCounts>;
};

export type DoctorTargetRecord = {
  conversationId: number;
  summaryId: string;
  kind: string;
  depth: number;
  tokenCount: number;
  content: string;
  model: string;
  createdAt: string;
  childCount: number;
  markerKind: DoctorMarkerKind;
};

type DoctorTargetRow = {
  conversation_id: number;
  summary_id: string;
  kind: string;
  depth: number;
  token_count: number;
  content: string;
  model: string;
  created_at: string;
  child_count: number | null;
};

type TextRange = { start: number; end: number };

/**
 * Find ranges of properly closed Markdown fenced code blocks (` ``` ` or `~~~`).
 * Unclosed fences (e.g. a fallback summary truncated mid-code-block) are NOT
 * returned so real appended doctor markers after truncated code are still caught.
 */
function findClosedFencedCodeBlockRanges(content: string): TextRange[] {
  const ranges: TextRange[] = [];
  let offset = 0;
  let openFence: { char: string; length: number; start: number } | null = null;

  while (offset <= content.length) {
    const newlineIndex = content.indexOf("\n", offset);
    const lineEnd = newlineIndex === -1 ? content.length : newlineIndex;
    const rawLine = content.slice(offset, lineEnd).replace(/\r$/, "");
    const fenceMatch = rawLine.match(/^[ ]{0,3}(`{3,}|~{3,})(.*)$/);

    if (openFence === null) {
      if (fenceMatch) {
        const fence = fenceMatch[1]!;
        const info = fenceMatch[2] ?? "";
        // CommonMark: backtick info strings cannot contain backticks.
        if (fence[0] !== "`" || !info.includes("`")) {
          openFence = { char: fence[0]!, length: fence.length, start: offset };
        }
      }
    } else if (fenceMatch) {
      const fence = fenceMatch[1]!;
      const trailing = (fenceMatch[2] ?? "").trim();
      if (fence[0] === openFence.char && fence.length >= openFence.length && trailing.length === 0) {
        ranges.push({ start: openFence.start, end: lineEnd });
        openFence = null;
      }
    }

    if (newlineIndex === -1) {
      break;
    }
    offset = newlineIndex + 1;
  }

  return ranges;
}

function isInsideRanges(index: number, length: number, ranges: TextRange[]): boolean {
  const end = index + length;
  for (const range of ranges) {
    if (index >= range.start && end <= range.end) {
      return true;
    }
  }
  return false;
}

function isWordChar(ch: string | undefined): boolean {
  return ch !== undefined && /[A-Za-z0-9_]/.test(ch);
}

/**
 * Check whether the substring `[index, index + length)` is enclosed inside a
 * closed inline backtick code span or closed single/double quotation marks on
 * the same line.
 */
function isQuotedOrInInlineCodeOnLine(content: string, index: number, length: number): boolean {
  const lineStart = content.lastIndexOf("\n", index - 1) + 1;
  const nextNewline = content.indexOf("\n", index + length);
  const lineEnd = nextNewline === -1 ? content.length : nextNewline;
  const line = content.slice(lineStart, lineEnd);
  const relStart = index - lineStart;
  const relEnd = relStart + length;

  // 1. Closed inline backtick spans (`...` or ``...``)
  let pos = 0;
  while (pos < line.length) {
    if (line[pos] === "`") {
      let tickEnd = pos;
      while (tickEnd < line.length && line[tickEnd] === "`") {
        tickEnd += 1;
      }
      const delim = line.slice(pos, tickEnd);
      const closeIdx = line.indexOf(delim, tickEnd);
      if (closeIdx !== -1) {
        if (relStart >= tickEnd && relEnd <= closeIdx) {
          return true;
        }
        pos = closeIdx + delim.length;
        continue;
      }
      pos = tickEnd;
      continue;
    }
    pos += 1;
  }

  // 2. Closed double-quoted ("...") or single-quoted ('...') spans on the same line.
  // For single quotes, require non-word boundaries so contractions (e.g. "don't") do not open spans.
  for (const quoteChar of ['"', "'"] as const) {
    let openQuote: number | null = null;
    for (let i = 0; i < line.length; i += 1) {
      if (line[i] === "\\" && i + 1 < line.length) {
        i += 1;
        continue;
      }
      if (line[i] !== quoteChar) {
        continue;
      }
      if (openQuote === null) {
        if (quoteChar === "'" && isWordChar(line[i - 1])) {
          continue;
        }
        openQuote = i;
      } else {
        if (quoteChar === "'" && isWordChar(line[i + 1])) {
          continue;
        }
        if (relStart > openQuote && relEnd <= i) {
          return true;
        }
        openQuote = null;
      }
    }
  }

  return false;
}

function findUnquotedMarkerIndex(
  content: string,
  marker: string,
  fencedRanges: TextRange[],
  maxTailDistance?: number,
): number {
  let searchFrom = 0;
  while (searchFrom <= content.length - marker.length) {
    const idx = content.indexOf(marker, searchFrom);
    if (idx === -1) {
      return -1;
    }
    const withinTail = maxTailDistance === undefined || content.length - idx < maxTailDistance;
    if (
      withinTail &&
      !isInsideRanges(idx, marker.length, fencedRanges) &&
      !isQuotedOrInInlineCodeOnLine(content, idx, marker.length)
    ) {
      return idx;
    }
    searchFrom = idx + marker.length;
  }
  return -1;
}

/**
 * Detect broken summary markers that doctor should flag or repair.
 */
export function detectDoctorMarker(content: string): DoctorMarkerKind | null {
  if (content.startsWith(FALLBACK_DIRECTIVE_SUMMARY_MARKER)) {
    return "fallback";
  }

  if (content.startsWith(FALLBACK_SUMMARY_MARKER)) {
    return "old";
  }

  const fencedRanges = findClosedFencedCodeBlockRanges(content);

  if (findUnquotedMarkerIndex(content, FALLBACK_DIRECTIVE_SUMMARY_MARKER, fencedRanges) >= 0) {
    return "fallback";
  }

  if (
    findUnquotedMarkerIndex(
      content,
      TRUNCATED_SUMMARY_PREFIX,
      fencedRanges,
      TRUNCATED_SUMMARY_WINDOW,
    ) >= 0
  ) {
    return "new";
  }

  if (
    findUnquotedMarkerIndex(
      content,
      FALLBACK_SUMMARY_MARKER,
      fencedRanges,
      FALLBACK_SUMMARY_WINDOW,
    ) >= 0
  ) {
    return "fallback";
  }

  return null;
}

export function detectDoctorMarkerForRow(row: { content: string; model?: string }): DoctorMarkerKind | null {
  const markerKind = detectDoctorMarker(row.content);
  if (markerKind) {
    return markerKind;
  }

  const model = row.model?.trim();
  if (model === EMERGENCY_FALLBACK_MODEL) {
    return "emergency";
  }
  if (
    model === "unknown" &&
    findUnquotedMarkerIndex(
      row.content,
      BARE_EMERGENCY_TRUNCATION_MARKER,
      findClosedFencedCodeBlockRanges(row.content),
    ) >= 0
  ) {
    return "emergency";
  }

  return null;
}

/**
 * Load doctor targets for one conversation or the whole DB.
 */
export function loadDoctorTargets(
  db: DatabaseSync,
  conversationId?: number,
): DoctorTargetRecord[] {
  const statement = conversationId === undefined
    ? db.prepare(
        `SELECT
           s.conversation_id,
           s.summary_id,
           s.kind,
           COALESCE(s.depth, 0) AS depth,
           COALESCE(s.token_count, 0) AS token_count,
           COALESCE(s.content, '') AS content,
           COALESCE(s.model, '') AS model,
           COALESCE(s.created_at, '') AS created_at,
           COALESCE(spc.child_count, 0) AS child_count
         FROM summaries s
         LEFT JOIN (
           SELECT summary_id, COUNT(*) AS child_count
           FROM summary_parents
           GROUP BY summary_id
         ) spc ON spc.summary_id = s.summary_id
         WHERE INSTR(COALESCE(s.content, ''), ?) > 0
            OR INSTR(COALESCE(s.content, ''), ?) > 0
            OR INSTR(COALESCE(s.content, ''), ?) > 0
            OR COALESCE(s.model, '') = ?
            OR (
              COALESCE(s.model, '') = 'unknown'
              AND INSTR(COALESCE(s.content, ''), ?) > 0
            )
         ORDER BY s.conversation_id ASC, COALESCE(s.depth, 0) ASC, s.created_at ASC, s.summary_id ASC`,
      )
    : db.prepare(
        `SELECT
           s.conversation_id,
           s.summary_id,
           s.kind,
           COALESCE(s.depth, 0) AS depth,
           COALESCE(s.token_count, 0) AS token_count,
           COALESCE(s.content, '') AS content,
           COALESCE(s.model, '') AS model,
           COALESCE(s.created_at, '') AS created_at,
           COALESCE(spc.child_count, 0) AS child_count
         FROM summaries s
         LEFT JOIN (
           SELECT summary_id, COUNT(*) AS child_count
           FROM summary_parents
           GROUP BY summary_id
         ) spc ON spc.summary_id = s.summary_id
         WHERE s.conversation_id = ?
           AND (
             INSTR(COALESCE(s.content, ''), ?) > 0
             OR INSTR(COALESCE(s.content, ''), ?) > 0
             OR INSTR(COALESCE(s.content, ''), ?) > 0
             OR COALESCE(s.model, '') = ?
             OR (
               COALESCE(s.model, '') = 'unknown'
               AND INSTR(COALESCE(s.content, ''), ?) > 0
             )
           )
         ORDER BY COALESCE(s.depth, 0) ASC, s.created_at ASC, s.summary_id ASC`,
      );

  const rows = (conversationId === undefined
    ? statement.all(
        FALLBACK_SUMMARY_MARKER,
        TRUNCATED_SUMMARY_PREFIX,
        FALLBACK_DIRECTIVE_SUMMARY_MARKER,
        EMERGENCY_FALLBACK_MODEL,
        BARE_EMERGENCY_TRUNCATION_MARKER,
      )
    : statement.all(
        conversationId,
        FALLBACK_SUMMARY_MARKER,
        TRUNCATED_SUMMARY_PREFIX,
        FALLBACK_DIRECTIVE_SUMMARY_MARKER,
        EMERGENCY_FALLBACK_MODEL,
        BARE_EMERGENCY_TRUNCATION_MARKER,
      )) as DoctorTargetRow[];

  const targets: DoctorTargetRecord[] = [];
  for (const row of rows) {
    const markerKind = detectDoctorMarkerForRow(row);
    if (!markerKind) {
      continue;
    }
    targets.push({
      conversationId: row.conversation_id,
      summaryId: row.summary_id,
      kind: row.kind,
      depth: Math.max(0, Math.floor(row.depth ?? 0)),
      tokenCount: Math.max(0, Math.floor(row.token_count ?? 0)),
      content: row.content,
      model: row.model,
      createdAt: row.created_at,
      childCount:
        typeof row.child_count === "number" && Number.isFinite(row.child_count)
          ? Math.max(0, Math.floor(row.child_count))
          : 0,
      markerKind,
    });
  }
  return targets;
}

/**
 * Aggregate doctor counts from target rows.
 */
export function getDoctorSummaryStats(
  db: DatabaseSync,
  conversationId?: number,
): DoctorSummaryStats {
  const targets = loadDoctorTargets(db, conversationId);
  const candidates: DoctorSummaryCandidate[] = [];
  const byConversation = new Map<number, DoctorConversationCounts>();
  let old = 0;
  let truncated = 0;
  let fallback = 0;
  let emergency = 0;

  for (const target of targets) {
    const current = byConversation.get(target.conversationId) ?? {
      total: 0,
      old: 0,
      truncated: 0,
      fallback: 0,
      emergency: 0,
    };
    current.total += 1;

    switch (target.markerKind) {
      case "old":
        old += 1;
        current.old += 1;
        break;
      case "new":
        truncated += 1;
        current.truncated += 1;
        break;
      case "fallback":
        fallback += 1;
        current.fallback += 1;
        break;
      case "emergency":
        emergency += 1;
        current.emergency += 1;
        break;
    }

    byConversation.set(target.conversationId, current);
    candidates.push({
      conversationId: target.conversationId,
      summaryId: target.summaryId,
      markerKind: target.markerKind,
    });
  }

  return {
    candidates,
    total: candidates.length,
    old,
    truncated,
    fallback,
    emergency,
    byConversation,
  };
}
