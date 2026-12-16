import { afterEach, describe, expect, it } from "vitest";
import {
  TurnAdvancementPayloadError,
  canonicalizeTurnPayloadRecursive,
  serializeCanonicalTurnPayload,
} from "../src/turn-advancement-hash.js";

/** The original receipt serialization the iterative path must reproduce. */
function legacySerialize(value: unknown): string {
  return JSON.stringify(canonicalizeTurnPayloadRecursive(value));
}

/** Nesting depth beyond the recursive limit, so only the iterative path can succeed. */
const FORCE_ITERATIVE_DEPTH = 5_000;

/**
 * Compare a plain-data fixture against the legacy form while forcing the
 * iterative path: the fixture is wrapped deeper than the recursive form can
 * walk, so a silent fallback would overflow instead of passing.
 */
function expectIterativeMatchesLegacy(fixture: unknown): void {
  let wrapped: unknown = fixture;
  for (let level = 0; level < FORCE_ITERATIVE_DEPTH; level += 1) {
    wrapped = { w: wrapped };
  }
  const expected =
    "{\"w\":".repeat(FORCE_ITERATIVE_DEPTH) +
    legacySerialize(fixture) +
    "}".repeat(FORCE_ITERATIVE_DEPTH);
  expect(serializeCanonicalTurnPayload(wrapped as object)).toBe(expected);
}

/**
 * Run the legacy and new serializers on fresh copies of a stateful fixture and
 * require the same output (or error) and the same observable side effects.
 */
function expectSameObservableBehavior(build: () => { value: object; effects: () => unknown }): void {
  const run = (serialize: (value: object) => string) => {
    const { value, effects } = build();
    let output: string | undefined;
    let error: string | undefined;
    try {
      output = serialize(value);
    } catch (caught) {
      error = `${(caught as Error).name}: ${(caught as Error).message}`;
    }
    return { output, error, effects: effects() };
  };
  expect(run(serializeCanonicalTurnPayload)).toEqual(run(legacySerialize));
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
  Symbol("s"), new Date(0), new Number(5), new String("ab"), new Map([["k", 1]]),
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
    Object.defineProperty(record, key, {
      value: generate(random, depth - 1),
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  return record;
}

describe("serializeCanonicalTurnPayload", () => {
  const originalLocaleCompare = String.prototype.localeCompare;
  const originalArrayPrototypeParent = Object.getPrototypeOf(Array.prototype) as object;
  const originalArrayIterator = Array.prototype[Symbol.iterator];
  const arrayIteratorPrototype = Object.getPrototypeOf([][Symbol.iterator]()) as {
    next: () => IteratorResult<unknown>;
  };
  const originalArrayIteratorNext = arrayIteratorPrototype.next;

  afterEach(() => {
    delete (Object.prototype as { toJSON?: unknown }).toJSON;
    delete (Array.prototype as unknown as Record<string, unknown>)["1"];
    String.prototype.localeCompare = originalLocaleCompare;
    Object.setPrototypeOf(Array.prototype, originalArrayPrototypeParent);
    Array.prototype[Symbol.iterator] = originalArrayIterator;
    arrayIteratorPrototype.next = originalArrayIteratorNext;
  });

  it("matches the recursive canonicalization on plain-data edge cases", () => {
    const sparse: unknown[] = [1];
    sparse[3] = "after hole";
    const fixtures: unknown[] = [
      {},
      [],
      { b: 1, a: 2, B: 3, ä: 4 },
      { 10: "ten", 2: "two", b: "b", 0: "zero", "01": "leading zero", "4294967295": "max", "4294967294": "index" },
      { dropped: undefined, sym: Symbol("x"), kept: null },
      [undefined, Symbol("x"), null, sparse],
      { numbers: [0, -0, 1e21, 1e-7, Number.NaN, Number.NEGATIVE_INFINITY] },
      { date: new Date(0), boxed: [new Number(1), new String("hi"), new Boolean(false)] },
      { map: new Map([["k", 1]]), set: new Set([1]), bytes: new Uint8Array([3, 1, 2]) },
      { nonFunctionToJSON: { toJSON: "data" } },
      Object.defineProperty({}, "__proto__", { value: { inner: 1 }, enumerable: true }),
      Object.assign(Object.create({ inherited: 1 }), { own: 2 }),
      Object.assign(Object.create(null), { z: 1, a: 2 }),
      Object.assign([1, 2], { named: "ignored" }),
    ];
    for (const fixture of fixtures) {
      expectIterativeMatchesLegacy(fixture);
    }
  });

  it("matches the recursive canonicalization on generated plain data", () => {
    const random = createRandom(1367);
    for (let iteration = 0; iteration < 300; iteration += 1) {
      expectIterativeMatchesLegacy({ root: generate(random, 6) });
    }
  });

  it("repeats shared non-cyclic references like the recursive form", () => {
    const shared = { z: 1, a: [2] };
    expectIterativeMatchesLegacy({ first: shared, second: [shared, shared] });
  });

  it("serializes nesting far beyond the recursive limit", () => {
    let value: unknown = { leaf: "ok" };
    const opens: string[] = [];
    const closes: string[] = [];
    for (let level = 0; level < 100_000; level += 1) {
      value = level % 2 === 0 ? { child: value } : [value];
      opens.push(level % 2 === 0 ? "{\"child\":" : "[");
      closes.push(level % 2 === 0 ? "}" : "]");
    }
    const payload = { messages: [value] };

    expect(() => legacySerialize(payload)).toThrow(RangeError);
    // Built by hand: native JSON.stringify also overflows here on Node 22/24.
    const expected =
      "{\"messages\":[" + opens.reverse().join("") + "{\"leaf\":\"ok\"}" + closes.join("") + "]}";
    expect(serializeCanonicalTurnPayload(payload)).toBe(expected);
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

  it("defers the cycle error until the whole input is plain data", () => {
    expectSameObservableBehavior(() => {
      const cyclic: Record<string, unknown> = { leaf: "ok" };
      cyclic.self = cyclic;
      const value = {
        "2": cyclic,
        "10": {
          get repair() {
            delete cyclic.self;
            return true;
          },
        },
      };
      return { value, effects: () => Object.keys(cyclic) };
    });
  });

  describe("inputs that can run code during serialization", () => {
    it("keeps custom toJSON hooks and functions", () => {
      expectSameObservableBehavior(() => ({
        value: { b: 1, a: { toJSON: () => ({ replaced: true }) }, fn: () => 1 },
        effects: () => null,
      }));
      expectSameObservableBehavior(() => {
        const hooked = Object.assign(() => 1, { toJSON: () => "hooked" });
        return { value: { list: [hooked], value: hooked }, effects: () => null };
      });
    });

    it("keeps the BigInt error", () => {
      expectSameObservableBehavior(() => ({ value: { count: 1n }, effects: () => null }));
    });

    it("evaluates getters once and in the original order", () => {
      expectSameObservableBehavior(() => {
        let reads = 0;
        return {
          value: { get a() { return ++reads; }, z: { toJSON: () => "hook" } },
          effects: () => reads,
        };
      });
      expectSameObservableBehavior(() => {
        const order: string[] = [];
        return {
          value: {
            "2": { get v() { order.push("2"); return order.length; } },
            "10": { get v() { order.push("10"); return order.length; } },
          },
          effects: () => order,
        };
      });
      expectSameObservableBehavior(() => {
        let reads = 0;
        return {
          value: { get flaky() { reads += 1; return reads === 1 ? 1n : 1; } },
          effects: () => reads,
        };
      });
    });

    it("keeps array species, proxies and accessor elements", () => {
      class TaggedArray extends Array {
        toJSON() {
          return "special";
        }
      }
      expectSameObservableBehavior(() => ({
        value: { values: TaggedArray.from([1, 2]) },
        effects: () => null,
      }));
      expectSameObservableBehavior(() => ({
        value: { items: Object.assign([1, 2], { map: () => ["replacement"] }) },
        effects: () => null,
      }));
      expectSameObservableBehavior(() => {
        const items = [1, 2];
        Object.defineProperty(items, 0, {
          get() {
            items.length = 1;
            return 1;
          },
        });
        return { value: { items }, effects: () => items.length };
      });
      expectSameObservableBehavior(() => {
        const traps: string[] = [];
        const holey = new Proxy([1, , 3], {
          has(target, key) {
            traps.push(`has:${String(key)}`);
            return key === "1" ? true : Reflect.has(target, key);
          },
          get(target, key, receiver) {
            traps.push(`get:${String(key)}`);
            return key === "1" ? "filled" : Reflect.get(target, key, receiver);
          },
        });
        return { value: { holey }, effects: () => traps };
      });
    });

    it("honors modified intrinsics", () => {
      Object.defineProperty(Object.prototype, "toJSON", {
        configurable: true,
        get(this: { marker?: boolean }) {
          return this.marker === true ? () => "hooked" : undefined;
        },
      });
      expectSameObservableBehavior(() => ({
        value: { payload: { marker: true } },
        effects: () => null,
      }));
      delete (Object.prototype as { toJSON?: unknown }).toJSON;

      (Array.prototype as unknown as Record<string, unknown>)["1"] = "inherited";
      expectSameObservableBehavior(() => ({ value: { holes: [0, , 2] }, effects: () => null }));
      delete (Array.prototype as unknown as Record<string, unknown>)["1"];

      Object.setPrototypeOf(
        Array.prototype,
        Object.assign(Object.create(originalArrayPrototypeParent), {
          toJSON: () => "hooked",
        }),
      );
      expectSameObservableBehavior(() => ({ value: { items: [1, 2] }, effects: () => null }));
      Object.setPrototypeOf(Array.prototype, originalArrayPrototypeParent);
    });

    it("honors a replaced array iterator without calling it early", () => {
      // Each run installs its counting replacement so both serializers see
      // the same hook; restore before the comparison itself iterates.
      const runWith = (install: (onCall: () => void) => void, serialize: (value: object) => string) => {
        const value = { x: 0 };
        let calls = 0;
        install(() => {
          calls += 1;
          value.x += 1;
        });
        try {
          return { output: serialize(value), calls };
        } finally {
          Array.prototype[Symbol.iterator] = originalArrayIterator;
          arrayIteratorPrototype.next = originalArrayIteratorNext;
        }
      };
      const replaceIterator = (onCall: () => void) => {
        Array.prototype[Symbol.iterator] = function (this: unknown[]) {
          onCall();
          return originalArrayIterator.call(this);
        };
      };
      const replaceNext = (onCall: () => void) => {
        arrayIteratorPrototype.next = function (this: Iterator<unknown>) {
          onCall();
          return originalArrayIteratorNext.call(this);
        };
      };
      for (const install of [replaceIterator, replaceNext]) {
        const actual = runWith(install, serializeCanonicalTurnPayload);
        const expected = runWith(install, legacySerialize);
        expect(actual).toEqual(expected);
      }
    });

    it("honors a replaced localeCompare, including its errors", () => {
      let calls = 0;
      String.prototype.localeCompare = function (this: string, other: string) {
        calls += 1;
        if (calls === 1) {
          throw new Error("first compare failed");
        }
        return originalLocaleCompare.call(this, other);
      };
      expectSameObservableBehavior(() => {
        calls = 0;
        return { value: { a: 1, b: 2 }, effects: () => calls };
      });
      expectSameObservableBehavior(() => {
        calls = 1;
        let reads = 0;
        return {
          value: { b: 1, a: { get nested() { reads += 1; return reads; } } },
          effects: () => [calls, reads],
        };
      });
    });
  });
});
