/**
 * Canonical serialization for durable turn-advancement receipts.
 *
 * Receipt hashes are compared across retries and plugin upgrades, so the
 * serialized form must stay byte-identical to the original definition:
 * `JSON.stringify(canonicalizeTurnPayloadRecursive(value))`. That definition
 * recursed once per nesting level and threw `RangeError: Maximum call stack
 * size exceeded` for payloads only a few thousand levels deep, which the host
 * can still persist and replay through JSON. The iterative serializer here
 * produces the same string without consuming call stack per level.
 */

/** Thrown when a turn payload cannot be serialized for its receipt hash. */
export class TurnAdvancementPayloadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TurnAdvancementPayloadError";
  }
}

/**
 * Original receipt canonicalization: JSON.stringify semantics with stable
 * object-key ordering. Kept as the definition of the receipt format and as
 * the fallback for inputs the iterative serializer does not emulate.
 */
export function canonicalizeTurnPayloadRecursive(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((entry) => canonicalizeTurnPayloadRecursive(entry));
  }
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(([, entry]) => entry !== undefined)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, entry]) => [key, canonicalizeTurnPayloadRecursive(entry)]),
    );
  }
  return value;
}

/** Signals an input whose legacy serialization the iterative path does not emulate. */
class UnsupportedCanonicalInput extends Error {}

type ArrayFrame = {
  kind: "array";
  source: object;
  items: readonly unknown[];
  index: number;
};

type ObjectFrame = {
  kind: "object";
  source: object;
  entries: Array<[string, unknown]>;
  index: number;
  wroteEntry: boolean;
};

const MAX_ARRAY_INDEX = 4_294_967_294;

/** True for keys that ordinary objects enumerate first, in ascending numeric order. */
function isArrayIndexKey(key: string): boolean {
  if (key === "0") {
    return true;
  }
  if (!/^[1-9][0-9]*$/.test(key)) {
    return false;
  }
  return Number(key) <= MAX_ARRAY_INDEX;
}

/**
 * Return the entries of one canonical object in the order JSON.stringify
 * emits them: Object.fromEntries keeps the localeCompare order for string
 * keys, but ordinary objects always enumerate array-index keys first.
 */
function canonicalObjectEntries(value: object): Array<[string, unknown]> {
  const sorted = Object.entries(value as Record<string, unknown>)
    .filter(([, entry]) => entry !== undefined)
    .sort(([left], [right]) => left.localeCompare(right));
  const indexEntries: Array<[string, unknown]> = [];
  const namedEntries: Array<[string, unknown]> = [];
  for (const entry of sorted) {
    if (entry[0] === "toJSON" && typeof entry[1] === "function") {
      throw new UnsupportedCanonicalInput();
    }
    (isArrayIndexKey(entry[0]) ? indexEntries : namedEntries).push(entry);
  }
  indexEntries.sort(([left], [right]) => Number(left) - Number(right));
  return indexEntries.length === 0 ? namedEntries : indexEntries.concat(namedEntries);
}

/** True when JSON.stringify omits this canonical value as an object property. */
function isOmittedPropertyValue(value: unknown): boolean {
  return value === undefined || typeof value === "function" || typeof value === "symbol";
}

/**
 * Serialize a turn payload exactly as
 * `JSON.stringify(canonicalizeTurnPayloadRecursive(value))` would, without
 * recursion. Cycles fail closed with {@link TurnAdvancementPayloadError}
 * instead of overflowing the stack; the error never includes payload content.
 */
export function serializeCanonicalTurnPayload(value: object): string {
  const objectPrototype = Object.prototype as { toJSON?: unknown };
  const arrayPrototype = Array.prototype as unknown as { toJSON?: unknown };
  if (typeof objectPrototype.toJSON === "function" || typeof arrayPrototype.toJSON === "function") {
    return serializeLegacy(value);
  }
  try {
    return serializeIteratively(value);
  } catch (error) {
    if (error instanceof UnsupportedCanonicalInput) {
      return serializeLegacy(value);
    }
    throw error;
  }
}

function serializeLegacy(value: unknown): string {
  return JSON.stringify(canonicalizeTurnPayloadRecursive(value));
}

function serializeIteratively(root: unknown): string {
  const parts: string[] = [];
  const stack: Array<ArrayFrame | ObjectFrame> = [];
  const ancestors = new Set<object>();

  /** Emit one canonical value, or open a container frame for it. */
  const emitValue = (value: unknown, inArray: boolean): void => {
    if (typeof value === "bigint") {
      throw new UnsupportedCanonicalInput();
    }
    if (typeof value === "function") {
      if (typeof (value as { toJSON?: unknown }).toJSON === "function") {
        throw new UnsupportedCanonicalInput();
      }
      if (inArray) {
        parts.push("null");
      }
      return;
    }
    if (value === null || typeof value !== "object") {
      const encoded = JSON.stringify(value);
      parts.push(encoded === undefined ? "null" : encoded);
      return;
    }
    if (ancestors.has(value)) {
      throw new TurnAdvancementPayloadError(
        "context-engine turn not committed: turn payload contains a circular reference",
      );
    }
    ancestors.add(value);
    if (Array.isArray(value)) {
      parts.push("[");
      stack.push({ kind: "array", source: value, items: value, index: 0 });
      return;
    }
    parts.push("{");
    stack.push({
      kind: "object",
      source: value,
      entries: canonicalObjectEntries(value),
      index: 0,
      wroteEntry: false,
    });
  };

  emitValue(root, true);
  while (stack.length > 0) {
    const frame = stack[stack.length - 1]!;
    if (frame.kind === "array") {
      if (frame.index >= frame.items.length) {
        parts.push("]");
        ancestors.delete(frame.source);
        stack.pop();
        continue;
      }
      if (frame.index > 0) {
        parts.push(",");
      }
      const item = frame.items[frame.index];
      frame.index += 1;
      emitValue(item, true);
      continue;
    }
    if (frame.index >= frame.entries.length) {
      parts.push("}");
      ancestors.delete(frame.source);
      stack.pop();
      continue;
    }
    const [key, entry] = frame.entries[frame.index]!;
    frame.index += 1;
    if (isOmittedPropertyValue(entry)) {
      if (typeof entry === "function" && typeof (entry as { toJSON?: unknown }).toJSON === "function") {
        throw new UnsupportedCanonicalInput();
      }
      continue;
    }
    if (frame.wroteEntry) {
      parts.push(",");
    }
    frame.wroteEntry = true;
    parts.push(JSON.stringify(key), ":");
    emitValue(entry, false);
  }
  return parts.join("");
}
