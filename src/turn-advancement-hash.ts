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

import { types as utilTypes } from "node:util";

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

/**
 * Signals an input outside the plain-data subset the iterative serializer
 * handles. The iterative walk runs no user code before raising it, so the
 * legacy fallback observes the input exactly as if it ran alone.
 */
class UnsupportedCanonicalInput extends Error {}

type ArrayFrame = {
  kind: "array";
  source: readonly unknown[];
  length: number;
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

const ARRAY_ITERATOR_PROTOTYPE = Object.getPrototypeOf([][Symbol.iterator]()) as object;

/** Builtins the legacy form calls, captured as loaded, keyed by holder. */
const LEGACY_BUILTINS: ReadonlyArray<readonly [object, PropertyKey, unknown]> = [
  [Array, "isArray", Array.isArray],
  [Array.prototype, "map", Array.prototype.map],
  [Array.prototype, "filter", Array.prototype.filter],
  [Array.prototype, "sort", Array.prototype.sort],
  [Array.prototype, Symbol.iterator, Array.prototype[Symbol.iterator]],
  [ARRAY_ITERATOR_PROTOTYPE, "next", (ARRAY_ITERATOR_PROTOTYPE as { next: unknown }).next],
  [Object, "entries", Object.entries],
  [Object, "fromEntries", Object.fromEntries],
  [String.prototype, "localeCompare", String.prototype.localeCompare],
  [JSON, "stringify", JSON.stringify],
];
const INTRINSIC_ARRAY_SPECIES_GETTER = Object.getOwnPropertyDescriptor(Array, Symbol.species)?.get;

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
 * True when the intrinsics the legacy form depends on are unmodified since
 * load: its builtins, the default prototype chains, no inherited toJSON hook,
 * default Array species, and no inherited index properties that would fill
 * array holes. Inspects descriptors only, so no accessor runs.
 */
function hasStandardIntrinsics(): boolean {
  // Indexed access only: iteration syntax would call a replaced array
  // iterator before this check could detect it.
  for (let index = 0; index < LEGACY_BUILTINS.length; index += 1) {
    const builtin = LEGACY_BUILTINS[index]!;
    if (Object.getOwnPropertyDescriptor(builtin[0], builtin[1])?.value !== builtin[2]) {
      return false;
    }
  }
  if (
    Object.getPrototypeOf(Object.prototype) !== null ||
    Object.getPrototypeOf(Array.prototype) !== Object.prototype
  ) {
    return false;
  }
  if (
    Object.getOwnPropertyDescriptor(Object.prototype, "toJSON") !== undefined ||
    Object.getOwnPropertyDescriptor(Array.prototype, "toJSON") !== undefined
  ) {
    return false;
  }
  const constructorDescriptor = Object.getOwnPropertyDescriptor(Array.prototype, "constructor");
  if (!constructorDescriptor || constructorDescriptor.value !== Array) {
    return false;
  }
  const speciesDescriptor = Object.getOwnPropertyDescriptor(Array, Symbol.species);
  if (!speciesDescriptor || speciesDescriptor.get !== INTRINSIC_ARRAY_SPECIES_GETTER) {
    return false;
  }
  if (
    Object.getOwnPropertyNames(Array.prototype).some(isArrayIndexKey) ||
    Object.getOwnPropertyNames(Object.prototype).some(isArrayIndexKey)
  ) {
    return false;
  }
  return true;
}

/** Read one own data property without invoking accessors or proxy traps. */
function readOwnDataProperty(source: object, key: string): { present: boolean; value: unknown } {
  const descriptor = Object.getOwnPropertyDescriptor(source, key);
  if (!descriptor) {
    return { present: false, value: undefined };
  }
  if (!("value" in descriptor)) {
    throw new UnsupportedCanonicalInput();
  }
  return { present: true, value: descriptor.value };
}

/**
 * Return the entries of one canonical object in the order JSON.stringify
 * emits them: Object.fromEntries keeps the localeCompare order for string
 * keys, but ordinary objects always enumerate array-index keys first.
 */
function canonicalObjectEntries(value: object): Array<[string, unknown]> {
  const sorted = Object.keys(value)
    .map((key): [string, unknown] => [key, readOwnDataProperty(value, key).value])
    .filter(([, entry]) => entry !== undefined)
    .sort(([left], [right]) => left.localeCompare(right));
  const indexEntries: Array<[string, unknown]> = [];
  const namedEntries: Array<[string, unknown]> = [];
  for (const entry of sorted) {
    (isArrayIndexKey(entry[0]) ? indexEntries : namedEntries).push(entry);
  }
  indexEntries.sort(([left], [right]) => Number(left) - Number(right));
  return indexEntries.length === 0 ? namedEntries : indexEntries.concat(namedEntries);
}

/**
 * Serialize a turn payload exactly as
 * `JSON.stringify(canonicalizeTurnPayloadRecursive(value))` would, without
 * recursion. Plain data (what a host replays from JSON) takes the iterative
 * path; anything that could run user code during serialization (accessors,
 * proxies, functions, BigInt, array subclasses, modified intrinsics) is
 * handed untouched to the legacy form. Cycles in plain data fail closed with
 * {@link TurnAdvancementPayloadError}; the error never includes payload content.
 */
export function serializeCanonicalTurnPayload(value: object): string {
  if (!hasStandardIntrinsics()) {
    return serializeLegacy(value);
  }
  try {
    return serializePlainDataIteratively(value);
  } catch (error) {
    if (!(error instanceof UnsupportedCanonicalInput)) {
      throw error;
    }
    // No user code has run yet, so the legacy form sees an untouched input
    // and reproduces the original result or error.
    return serializeLegacy(value);
  }
}

function serializeLegacy(value: unknown): string {
  return JSON.stringify(canonicalizeTurnPayloadRecursive(value));
}

function serializePlainDataIteratively(root: object): string {
  const parts: string[] = [];
  const stack: Array<ArrayFrame | ObjectFrame> = [];
  const ancestors = new Set<object>();
  // Report a cycle only after the whole input is known to be plain data: an
  // unsupported value elsewhere must still reach the legacy form first.
  let cycleDetected = false;

  /** Emit one canonical value, or open a container frame for it. */
  const emitValue = (value: unknown): void => {
    if (typeof value === "bigint" || typeof value === "function") {
      throw new UnsupportedCanonicalInput();
    }
    if (value === null || typeof value !== "object") {
      // Only array items reach here as undefined or symbols: object entries
      // drop them first. JSON.stringify writes those array items as null.
      parts.push(JSON.stringify(value) ?? "null");
      return;
    }
    if (utilTypes.isProxy(value)) {
      throw new UnsupportedCanonicalInput();
    }
    if (ancestors.has(value)) {
      cycleDetected = true;
      parts.push("null");
      return;
    }
    if (Array.isArray(value)) {
      if (
        Object.getPrototypeOf(value) !== Array.prototype ||
        Object.getOwnPropertyDescriptor(value, "constructor") !== undefined ||
        Object.getOwnPropertyDescriptor(value, "map") !== undefined
      ) {
        throw new UnsupportedCanonicalInput();
      }
      ancestors.add(value);
      parts.push("[");
      stack.push({ kind: "array", source: value, length: value.length, index: 0 });
      return;
    }
    ancestors.add(value);
    parts.push("{");
    stack.push({
      kind: "object",
      source: value,
      entries: canonicalObjectEntries(value),
      index: 0,
      wroteEntry: false,
    });
  };

  emitValue(root);
  while (stack.length > 0) {
    const frame = stack[stack.length - 1]!;
    if (frame.kind === "array") {
      if (frame.index >= frame.length) {
        parts.push("]");
        ancestors.delete(frame.source);
        stack.pop();
        continue;
      }
      if (frame.index > 0) {
        parts.push(",");
      }
      // Holes stay holes in Array.prototype.map and serialize as null.
      const item = readOwnDataProperty(frame.source, String(frame.index));
      frame.index += 1;
      emitValue(item.value);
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
    if (typeof entry === "symbol") {
      // JSON.stringify omits symbol-valued properties.
      continue;
    }
    if (frame.wroteEntry) {
      parts.push(",");
    }
    frame.wroteEntry = true;
    parts.push(JSON.stringify(key), ":");
    emitValue(entry);
  }
  if (cycleDetected) {
    throw new TurnAdvancementPayloadError(
      "context-engine turn not committed: turn payload contains a circular reference",
    );
  }
  return parts.join("");
}
