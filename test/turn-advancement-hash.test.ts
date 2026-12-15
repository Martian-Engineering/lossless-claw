import { describe, expect, it } from "vitest";
import {
  TurnAdvancementPayloadError,
  canonicalizeTurnPayloadRecursive,
  serializeCanonicalTurnPayload,
} from "../src/turn-advancement-hash.js";

/** The original receipt serialization the iterative path must reproduce. */
function legacySerialize(value: unknown): string {
  return JSON.stringify(canonicalizeTurnPayloadRecursive(value));
}

/** Small deterministic PRNG so generated fixtures are reproducible. */
function createRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state * 1_664_525 + 1_013_904_223) >>> 0;
    return state / 0x1_0000_0000;
  };
}

const KEY_POOL = [
  "a", "B", "b", "ä", "Z", "_x", "10", "2", "0", "01", "-1", "1.5",
  "4294967294", "4294967295", "__proto__", "toJSON", "constructor", "role",
  "content", "type", "text", "ü", "é", "e", " ", "", "日本", "😀",
];

const LEAF_POOL: unknown[] = [
  null, undefined, true, false, 0, -0, 1.5, Number.NaN, Number.POSITIVE_INFINITY,
  "", "plain", "quote\"and\\slash", "line\nbreak", "\u2028", "\ud800", "😀",
  () => "fn", Symbol("s"), new Date(0), new Number(5), new String("ab"), new Map([["k", 1]]),
];

function generate(random: () => number, depth: number): unknown {
  const roll = random();
  if (depth <= 0 || roll < 0.3) {
    return LEAF_POOL[Math.floor(random() * LEAF_POOL.length)];
  }
  if (roll < 0.6) {
    const length = Math.floor(random() * 5);
    const items: unknown[] = new Array(length);
    for (let index = 0; index < length; index += 1) {
      if (random() < 0.9) {
        items[index] = generate(random, depth - 1);
      }
    }
    return items;
  }
  const record: Record<string, unknown> = {};
  const size = Math.floor(random() * 6);
  for (let index = 0; index < size; index += 1) {
    const key = KEY_POOL[Math.floor(random() * KEY_POOL.length)]!;
    const value = generate(random, depth - 1);
    if (key === "toJSON" && typeof value === "function") {
      continue;
    }
    Object.defineProperty(record, key, { value, enumerable: true, configurable: true, writable: true });
  }
  return record;
}

describe("serializeCanonicalTurnPayload", () => {
  it("matches the recursive canonicalization on edge-case objects", () => {
    const sparse: unknown[] = [1];
    sparse[3] = "after hole";
    const fixtures: object[] = [
      {},
      [],
      { b: 1, a: 2, B: 3, ä: 4 },
      { 10: "ten", 2: "two", b: "b", 0: "zero", "01": "leading zero", "4294967295": "max", "4294967294": "index" },
      { dropped: undefined, fn: () => 1, sym: Symbol("x"), kept: null },
      [undefined, () => 1, Symbol("x"), null, sparse],
      { numbers: [0, -0, 1e21, 1e-7, Number.NaN, Number.NEGATIVE_INFINITY] },
      { date: new Date(0), boxed: [new Number(1), new String("hi"), new Boolean(false)] },
      { map: new Map([["k", 1]]), set: new Set([1]), bytes: new Uint8Array([3, 1, 2]) },
      { nonFunctionToJSON: { toJSON: "data" } },
      Object.defineProperty({}, "__proto__", { value: { inner: 1 }, enumerable: true }),
      Object.assign(Object.create({ inherited: 1 }), { own: 2 }),
      { getter: Object.defineProperty({}, "computed", { get: () => "value", enumerable: true }) },
    ];
    for (const fixture of fixtures) {
      expect(serializeCanonicalTurnPayload(fixture)).toBe(legacySerialize(fixture));
    }
  });

  it("matches the recursive canonicalization on generated payloads", () => {
    const random = createRandom(1367);
    for (let iteration = 0; iteration < 2_000; iteration += 1) {
      const payload = { root: generate(random, 6) };
      expect(serializeCanonicalTurnPayload(payload)).toBe(legacySerialize(payload));
    }
  });

  it("repeats shared non-cyclic references like the recursive form", () => {
    const shared = { z: 1, a: [2] };
    const payload = { first: shared, second: [shared, shared] };

    expect(serializeCanonicalTurnPayload(payload)).toBe(legacySerialize(payload));
  });

  it("serializes nesting far beyond the recursive limit", () => {
    let value: unknown = { leaf: "ok" };
    for (let level = 0; level < 100_000; level += 1) {
      value = level % 2 === 0 ? { child: value } : [value];
    }
    const payload = { messages: [value] };

    expect(() => legacySerialize(payload)).toThrow(RangeError);
    // Single-key objects are already canonical, so native JSON is the oracle.
    expect(serializeCanonicalTurnPayload(payload)).toBe(JSON.stringify(payload));
  });

  it("fails closed on cycles without echoing payload content", () => {
    const message: Record<string, unknown> = { role: "tool", content: "secret tool output" };
    message.self = { back: message };

    let caught: unknown;
    try {
      serializeCanonicalTurnPayload({ messages: [message] });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(TurnAdvancementPayloadError);
    expect((caught as Error).message).toBe(
      "context-engine turn not committed: turn payload contains a circular reference",
    );
    expect((caught as Error).message).not.toContain("secret");
  });

  it("defers to the recursive form for inputs with custom JSON hooks", () => {
    const withHook = { b: 1, a: { toJSON: () => ({ replaced: true }) } };
    expect(serializeCanonicalTurnPayload(withHook)).toBe(legacySerialize(withHook));

    const fnWithHook = Object.assign(() => 1, { toJSON: () => "hooked" });
    const nestedHook = { list: [fnWithHook], value: fnWithHook };
    expect(serializeCanonicalTurnPayload(nestedHook)).toBe(legacySerialize(nestedHook));

    const withBigInt = { count: 1n };
    expect(() => serializeCanonicalTurnPayload(withBigInt)).toThrow(TypeError);
    expect(() => legacySerialize(withBigInt)).toThrow(TypeError);
  });
});
