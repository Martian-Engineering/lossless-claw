import { describe, expect, it } from "vitest";
import { compileSafeSearchRegex } from "../src/store/search-regex.js";

describe("compileSafeSearchRegex with leading wildcards", () => {
  it.each([
    String.raw`[\s\S]*(foo)[\s\S]*`,
    ".*foo",
    "[^]*?foo",
    "foo|.*bar",
  ])("scans a long text without a match for %s in linear time", (pattern) => {
    const text = "lorem ipsum dolor sit amet, ".repeat(1_100);
    const regex = compileSafeSearchRegex(pattern)!;

    const startedAt = performance.now();
    expect(regex.exec(text)).toBeNull();
    // Retrying the wildcard at every position takes several seconds here.
    expect(performance.now() - startedAt).toBeLessThan(500);
  });

  it.each([
    String.raw`[\s\S]*(foo)[\s\S]*`,
    ".*foo",
    ".*?foo",
    ".+(o)\\1",
    "\\w{2,}bar",
    "bar|.*foo",
    "[^|\\]]*foo|.*bar",
    "(?:.*foo|x)",
    ".?foo",
    ".{0,2}foo",
    "\\.*foo",
    "a|",
  ])("returns the same first match as the plain pattern for %s", (pattern) => {
    for (const text of [
      "",
      "foo",
      "one foo two foo\nbar foo",
      "no match here\nxbar",
      "a]b foo|c foo",
      "..foo",
      "line\u2028second foo",
    ]) {
      expect(compileSafeSearchRegex(pattern)!.exec(text)).toEqual(new RegExp(pattern).exec(text));
    }
  });
});
