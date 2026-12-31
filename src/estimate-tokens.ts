/**
 * Shared token estimation utility.
 *
 * Uses code-point-aware weighting instead of `text.length / 4`:
 *   - CJK (Chinese/Japanese/Korean) characters: ~1.5 tokens/char
 *   - Emoji / Supplementary Plane: ~2 tokens/char
 *   - ASCII / Latin: ~0.25 tokens/char (≈ 4 chars/token)
 *
 * Why not `text.length / 4`?
 * JavaScript `String.length` counts UTF-16 code units, not Unicode code points.
 * CJK characters are 1 UTF-16 unit but ~1.5 tokens; emoji are 2 UTF-16 units
 * (surrogate pairs) but ~2-4 tokens. The naive formula underestimates CJK by
 * ~6× and emoji by ~2-4×, causing compaction to trigger far too late for
 * non-English conversations.
 */

/** Detect CJK code points across all relevant Unicode ranges. */
function isCjkCodePoint(cp: number): boolean {
  return (
    (cp >= 0x4e00 && cp <= 0x9fff) ||   // CJK Unified Ideographs
    (cp >= 0x3400 && cp <= 0x4dbf) ||    // CJK Extension A
    (cp >= 0x20000 && cp <= 0x2a6df) ||  // CJK Extension B
    (cp >= 0x2a700 && cp <= 0x2b73f) ||  // CJK Extension C
    (cp >= 0x2b740 && cp <= 0x2b81f) ||  // CJK Extension D
    (cp >= 0x2b820 && cp <= 0x2ceaf) ||  // CJK Extension E
    (cp >= 0x2ceb0 && cp <= 0x2ebef) ||  // CJK Extension F
    (cp >= 0x3000 && cp <= 0x303f) ||    // CJK Symbols and Punctuation
    (cp >= 0x3040 && cp <= 0x30ff) ||    // Hiragana + Katakana
    (cp >= 0xac00 && cp <= 0xd7af) ||    // Hangul Syllables
    (cp >= 0xff00 && cp <= 0xffef)       // Fullwidth Forms
  );
}

/** Estimate token cost for a single Unicode code point. */
function estimateCodePointTokens(cp: number): number {
  if (isCjkCodePoint(cp)) {
    return 1.5;
  }
  if (cp > 0xffff) {
    return 2;
  }
  return 0.25;
}

/** Estimate text tokens using Unicode-aware character weighting. */
export function estimateTokens(text: string): number {
  let tokens = 0;
  for (const char of text) {
    const cp = char.codePointAt(0) ?? 0;
    tokens += estimateCodePointTokens(cp);
  }
  return Math.ceil(tokens);
}

/** Fixed token cost substituted for embedded binary/image payloads. */
const OPAQUE_BINARY_PART_TOKEN_ESTIMATE = 1_600;

/** Strings at least this long are checked for base64-style opaque data. */
const OPAQUE_BINARY_MIN_CHARS = 4_096;

const TOOL_RESULT_CHARS_PER_TOKEN = 2;
const JSON_PAYLOAD_CHARS_PER_TOKEN = 3;
const MESSAGE_BOUNDARY_OVERHEAD_TOKENS = 12;
const CONTENT_BLOCK_OVERHEAD_TOKENS = 6;
const MODEL_BOUNDARY_SAFETY_MARGIN = 1.2;

/**
 * Field names that carry binary payloads (image/document sources). Only
 * values under these keys are eligible for fixed-cost substitution: base64
 * or hex that appears inside ordinary text/content fields IS tokenized per
 * character at the model boundary and must be counted in full.
 */
const OPAQUE_BINARY_FIELD_KEYS = new Set([
  "data",
  "image",
  "imageData",
  "image_data",
  "base64",
  "bytes",
  "source",
]);

/**
 * Heuristic for embedded binary payloads providers price per item rather
 * than per character: data: URLs outside text fields, or base64-shaped blobs under a
 * known binary field key.
 */
function isLikelyOpaqueBinaryString(key: string, value: string): boolean {
  // Text blocks render data URLs literally rather than as native media.
  if (key === "text" || value.length < OPAQUE_BINARY_MIN_CHARS) {
    return false;
  }
  if (value.startsWith("data:")) {
    return true;
  }
  if (!OPAQUE_BINARY_FIELD_KEYS.has(key)) {
    return false;
  }
  const head = value.slice(0, 512);
  return /^[A-Za-z0-9+/=\r\n]+$/.test(head) && /[0-9]/.test(head) && /[A-Za-z]/.test(head);
}

/**
 * Top-level transcript bookkeeping that provider adapters never send:
 * private metadata, response envelopes, usage, diagnostics and UI-only tool
 * result details. Counting them would inflate pressure beyond provider-reported
 * prompt tokens.
 */
const HOST_ONLY_MESSAGE_FIELDS = new Set([
  "__openclaw",
  "api",
  "provider",
  "model",
  "responseModel",
  "responseAccessProgram",
  "responseId",
  "turnId",
  "usage",
  "diagnostics",
  "stopReason",
  "endTurn",
  "errorMessage",
  "errorCode",
  "errorType",
  "errorBody",
  "retryAfterMs",
  "openclawDelivery",
  "timestamp",
  "details",
  "provenance",
  "display",
  "idempotencyKey",
]);

/**
 * Opaque replay signatures carried on content blocks. Providers receive them
 * as encrypted or identifier state, not as tokenized text. Redacted thinking keeps its signature because that is its only payload.
 */
const OPAQUE_BLOCK_SIGNATURE_FIELDS: Readonly<Record<string, readonly string[]>> = {
  thinking: ["thinkingSignature", "signature"],
  text: ["textSignature"],
  toolCall: ["thoughtSignature"],
  // Stored form of OpenAI encrypted reasoning.
  reasoning: ["encrypted_content"],
};

/** Drop opaque signatures from one content block without mutating it. */
function stripOpaqueBlockSignature(block: unknown): unknown {
  if (!isRecord(block) || typeof block.type !== "string" || block.redacted === true) return block;
  const fields = OPAQUE_BLOCK_SIGNATURE_FIELDS[block.type];
  if (!fields || !fields.some(field => Object.hasOwn(block, field))) return block;
  const visible = { ...block };
  for (const field of fields) delete visible[field];
  return visible;
}

/** Drop opaque signatures from message content blocks without mutating them. */
export function stripOpaqueBlockSignatures(content: unknown): unknown {
  return Array.isArray(content) ? content.map(stripOpaqueBlockSignature) : stripOpaqueBlockSignature(content);
}

/** Project a message onto the fields a provider request actually carries. */
function projectProviderVisibleMessage(message: unknown): unknown {
  if (!isRecord(message)) return message;
  const visible: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(message)) {
    if (!HOST_ONLY_MESSAGE_FIELDS.has(key)) visible[key] = value;
  }
  if (Array.isArray(visible.content)) {
    visible.content = stripOpaqueBlockSignatures(visible.content);
  }
  return visible;
}

/**
 * Memoized serialized estimates keyed by the rendered message content rather
 * than object identity. assemble() re-measures candidate outputs repeatedly
 * while packing to budget; without memoization a 400-message tool-heavy
 * transcript costs ~O(n²) full serializations per turn.
 *
 * Hosts may rebuild message arrays between assemble passes, so value-identical
 * messages arrive as fresh objects and an object-identity WeakMap misses on
 * every pass. The content fingerprint below lets rebuilt-but-equal messages
 * reuse their estimate, while any content change (including an in-place
 * truncation) produces a new key and is re-measured. Both tables are bounded
 * so memoization cannot grow without limit.
 */
const SERIALIZED_ESTIMATE_CACHE_MAX_ENTRIES = 8_000;
// Bound the retained string references (not just the entry count) so the
// interning table cannot pin an unbounded amount of transcript text.
const SERIALIZED_ESTIMATE_STRING_MAX_ENTRIES = 32_000;
const SERIALIZED_ESTIMATE_STRING_MAX_CHARS = 32_000_000;
const FINGERPRINT_INLINE_STRING_MAX_CHARS = 64;
const serializedEstimateCache = new Map<string, number>();
const internedLongStringIds = new Map<string, number>();
let internedLongStringChars = 0;
let nextLongStringId = 1;

/**
 * Intern long string values to small ids so fingerprints do not copy message
 * text. A rebuilt message usually reuses the same string instances, so the
 * Map lookup is O(1) via V8's cached string hash. An evicted string is simply
 * re-interned with a fresh id, which only causes a cache miss.
 */
function internLongString(value: string): number | null {
  const existing = internedLongStringIds.get(value);
  if (existing !== undefined) {
    return existing;
  }
  if (value.length > SERIALIZED_ESTIMATE_STRING_MAX_CHARS) {
    return null;
  }
  while (
    internedLongStringIds.size > 0 &&
    (internedLongStringIds.size >= SERIALIZED_ESTIMATE_STRING_MAX_ENTRIES ||
      internedLongStringChars + value.length > SERIALIZED_ESTIMATE_STRING_MAX_CHARS)
  ) {
    const oldest = internedLongStringIds.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    internedLongStringIds.delete(oldest);
    internedLongStringChars -= oldest.length;
  }
  const id = nextLongStringId;
  nextLongStringId += 1;
  internedLongStringIds.set(value, id);
  internedLongStringChars += value.length;
  return id;
}

/**
 * Append a collision-free structural encoding of `value` to `parts`. Returns
 * false when the value cannot be fingerprinted safely (cycles, bigints,
 * toJSON hooks), in which case the estimate is computed without memoization.
 */
function appendFingerprint(value: unknown, parts: string[], stack: Set<object>): boolean {
  if (value === null) {
    parts.push("z;");
    return true;
  }
  switch (typeof value) {
    case "string": {
      if (value.length <= FINGERPRINT_INLINE_STRING_MAX_CHARS) {
        parts.push(`s${value.length}:${value};`);
        return true;
      }
      const id = internLongString(value);
      if (id === null) {
        return false;
      }
      parts.push(`i${value.length}:${id};`);
      return true;
    }
    case "number":
      parts.push(Number.isFinite(value) ? `n${value};` : "nnull;");
      return true;
    case "boolean":
      parts.push(value ? "b1;" : "b0;");
      return true;
    case "undefined":
      parts.push("u;");
      return true;
    case "bigint":
    case "symbol":
    case "function":
      return false;
  }
  const object = value as object;
  if (stack.has(object) || typeof (object as { toJSON?: unknown }).toJSON === "function") {
    return false;
  }
  stack.add(object);
  let complete = true;
  if (Array.isArray(object)) {
    parts.push("[");
    for (let index = 0; index < object.length; index += 1) {
      if (index > 0) {
        parts.push(",");
      }
      const item: unknown = object[index];
      if (item === undefined || typeof item === "function" || typeof item === "symbol") {
        parts.push("z;");
      } else if (!appendFingerprint(item, parts, stack)) {
        complete = false;
        break;
      }
    }
    parts.push("]");
  } else {
    parts.push("{");
    for (const [key, nested] of Object.entries(object as Record<string, unknown>)) {
      if (nested === undefined || typeof nested === "function" || typeof nested === "symbol") {
        continue;
      }
      parts.push(`k${key.length}:${key}=`);
      if (!appendFingerprint(nested, parts, stack)) {
        complete = false;
        break;
      }
    }
    parts.push("}");
  }
  stack.delete(object);
  return complete;
}

function buildEstimateCacheKey(rendered: unknown, completionOccupancy: number): string | null {
  const parts: string[] = [];
  try {
    if (!appendFingerprint(rendered, parts, new Set())) {
      return null;
    }
  } catch {
    return null;
  }
  parts.push(`o${completionOccupancy};`);
  return parts.join("");
}

/** Estimate the host's version-1 user projection without mutating canonical content. */
function projectUserContentForEstimate(message: unknown): unknown {
  if (!isRecord(message) || message.role !== "user") return message;
  const metadata = message.__openclaw;
  if (!isRecord(metadata) || !Object.hasOwn(metadata, "modelPromptProjection")) return message;
  const projection = metadata.modelPromptProjection;
  if (!isRecord(projection) || projection.version !== 1 || typeof projection.text !== "string") {
    return message;
  }

  // The recorded text replaces the first text block only; native media and
  // subsequent blocks remain model-visible. Media-only arrays gain a text block.
  let content: unknown = projection.text;
  if (Array.isArray(message.content)) {
    let replaced = false;
    const blocks = message.content.map((block: unknown) => {
      if (!isRecord(block) || block.type !== "text" || replaced) return block;
      replaced = true;
      return { ...block, text: projection.text };
    });
    content = replaced ? blocks : [{ type: "text", text: projection.text }, ...blocks];
  }
  return { ...message, content };
}

/**
 * Estimate the model-boundary token cost of a full message object by
 * serializing its rendered structure, not just its text blocks. A valid
 * recorded user projection replaces visible text before estimation. Host-only
 * envelope fields (including `__openclaw`) and opaque block signatures are
 * excluded, so the estimate stays in provider prompt-token units.
 *
 * The LLM-boundary prompt renderer serializes structured tool-call payloads
 * (tool inputs, tool result objects, mirrored identifiers) that text-only
 * estimators never see. On tool-heavy transcripts a text-only estimate can
 * undercount the real prompt by 2-3x, which lets "budgeted" assembly output
 * overflow the model. Serializing the whole message tracks the boundary
 * estimate closely; binary payloads under image/document fields are
 * substituted with a fixed per-part cost so images do not dominate.
 */
export function estimateSerializedMessageTokens(message: unknown): number {
  const rendered = projectProviderVisibleMessage(projectUserContentForEstimate(message));
  const completionOccupancy = measuredCompletionOccupancy(message);
  const cacheKey = buildEstimateCacheKey(rendered, completionOccupancy);
  if (cacheKey !== null) {
    const cached = serializedEstimateCache.get(cacheKey);
    if (cached !== undefined) {
      // Refresh insertion order so recently used entries survive eviction.
      serializedEstimateCache.delete(cacheKey);
      serializedEstimateCache.set(cacheKey, cached);
      return cached;
    }
  }
  let opaqueParts = 0;
  let serialized = "";
  try {
    // Agent messages are JSON-parsed transcript/provider data, so cycles do
    // not occur in practice; shared (DAG) references serialize in full,
    // which is what the model boundary sees too.
    serialized =
      JSON.stringify(rendered, function (this: unknown, key, value) {
        // User string content, including a recorded projection, is literal
        // text even when it happens to contain a long data URL.
        const isUserText = this === rendered && key === "content" &&
          isRecord(rendered) && rendered.role === "user";
        if (typeof value === "string" && !isUserText && isLikelyOpaqueBinaryString(key, value)) {
          opaqueParts += 1;
          return "[opaque binary payload]";
        }
        return value;
      }) ?? "";
  } catch {
    // Cyclic or otherwise non-serializable input: fall back to a shallow
    // per-part estimate so the result is never silently near-zero.
    serialized = "";
    const content = (rendered as { content?: unknown } | null)?.content;
    if (typeof content === "string") {
      serialized = content;
    } else if (Array.isArray(content)) {
      for (const part of content) {
        try {
          serialized += JSON.stringify(part) ?? "";
        } catch {
          // skip unserializable part
        }
      }
    }
  }
  const serializedEstimate =
    estimateTokens(serialized) + opaqueParts * OPAQUE_BINARY_PART_TOKEN_ESTIMATE;
  const estimate = Math.max(
    serializedEstimate,
    estimateToolResultBoundaryTokens(rendered),
    completionOccupancy,
  );
  if (cacheKey !== null) {
    serializedEstimateCache.set(cacheKey, estimate);
    if (serializedEstimateCache.size > SERIALIZED_ESTIMATE_CACHE_MAX_ENTRIES) {
      const oldest = serializedEstimateCache.keys().next().value;
      if (oldest !== undefined) {
        serializedEstimateCache.delete(oldest);
      }
    }
  }
  return estimate;
}

/**
 * Provider-measured completion size of an assistant message, including
 * reasoning hidden behind an opaque signature. The host's prompt precheck
 * counts at least this much for a live assistant message, so the estimate keeps
 * it as a floor even though the signature bytes themselves are not counted.
 */
function measuredCompletionOccupancy(message: unknown): number {
  if (!isRecord(message) || message.role !== "assistant" || !isRecord(message.usage)) return 0;
  const usage = message.usage.contextUsage;
  if (!isRecord(usage) || usage.state !== "available") return 0;
  const { totalTokens, promptTokens } = usage;
  if (typeof totalTokens !== "number" || typeof promptTokens !== "number") return 0;
  const completion = totalTokens - promptTokens;
  return Number.isFinite(completion) ? Math.max(0, Math.ceil(completion)) : 0;
}

function estimateBoundaryStringTokens(text: string, charsPerToken: number): number {
  return Math.ceil(estimateTokens(text) * (4 / charsPerToken));
}

function estimateBoundaryJsonTokens(value: unknown, charsPerToken: number): number {
  if (value == null) {
    return 0;
  }
  try {
    let opaqueParts = 0;
    const serialized = JSON.stringify(value, (key, nestedValue) => {
      if (typeof nestedValue === "string" && isLikelyOpaqueBinaryString(key, nestedValue)) {
        opaqueParts += 1;
        return "[opaque binary payload]";
      }
      return nestedValue;
    });
    // Match the full-message estimator's binary substitution. Otherwise this
    // tool-result estimate wins Math.max() by counting image bytes as text.
    // Apply the text ratio only to the serialized envelope, not the per-part cost.
    return typeof serialized === "string"
      ? estimateBoundaryStringTokens(serialized, charsPerToken) +
          opaqueParts * OPAQUE_BINARY_PART_TOKEN_ESTIMATE
      : 1;
  } catch {
    return 256;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isToolResultMessage(message: unknown): message is Record<string, unknown> {
  if (!isRecord(message)) {
    return false;
  }
  return message.role === "tool" || message.role === "toolResult" || message.type === "toolResult";
}

function estimateToolResultBlockTokens(block: unknown): number {
  if (typeof block === "string") {
    return estimateBoundaryStringTokens(block, TOOL_RESULT_CHARS_PER_TOKEN);
  }
  if (!isRecord(block)) {
    return estimateBoundaryJsonTokens(block, TOOL_RESULT_CHARS_PER_TOKEN);
  }
  if (block.type === "text" && typeof block.text === "string") {
    return (
      CONTENT_BLOCK_OVERHEAD_TOKENS +
      estimateBoundaryStringTokens(block.text, TOOL_RESULT_CHARS_PER_TOKEN)
    );
  }
  return (
    CONTENT_BLOCK_OVERHEAD_TOKENS +
    estimateBoundaryJsonTokens(block, TOOL_RESULT_CHARS_PER_TOKEN)
  );
}

function estimateToolResultContentTokens(content: unknown): number {
  if (typeof content === "string") {
    return estimateBoundaryStringTokens(content, TOOL_RESULT_CHARS_PER_TOKEN);
  }
  if (Array.isArray(content)) {
    return content.reduce((sum, block) => sum + estimateToolResultBlockTokens(block), 0);
  }
  if (content !== undefined) {
    return estimateBoundaryJsonTokens(content, TOOL_RESULT_CHARS_PER_TOKEN);
  }
  return 0;
}

function estimateToolResultBoundaryTokens(message: unknown): number {
  if (!isToolResultMessage(message)) {
    return 0;
  }
  const tokens =
    MESSAGE_BOUNDARY_OVERHEAD_TOKENS +
    estimateToolResultContentTokens(message.content) +
    estimateBoundaryJsonTokens(message.toolName ?? message.tool_name, JSON_PAYLOAD_CHARS_PER_TOKEN);
  return Math.ceil(tokens * MODEL_BOUNDARY_SAFETY_MARGIN);
}

/** Sum of `estimateSerializedMessageTokens` across a message list. */
export function estimateSerializedMessagesTokens(messages: readonly unknown[]): number {
  let total = 0;
  for (const message of messages) {
    total += estimateSerializedMessageTokens(message);
  }
  return total;
}

/**
 * Truncate text so the estimated token count stays within `maxTokens`.
 *
 * Iterates by Unicode code point to avoid splitting surrogate pairs while
 * preserving the same weighting model as `estimateTokens()`.
 */
export function truncateTextToEstimatedTokens(text: string, maxTokens: number): string {
  if (maxTokens <= 0 || !text) {
    return "";
  }

  let tokens = 0;
  let end = 0;

  for (const char of text) {
    const cp = char.codePointAt(0) ?? 0;
    const nextTokens = tokens + estimateCodePointTokens(cp);
    if (Math.ceil(nextTokens) > maxTokens) {
      break;
    }
    tokens = nextTokens;
    end += char.length;
  }

  return text.slice(0, end);
}
