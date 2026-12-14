import { expect, it } from "vitest";
import { compareStoredToTranscript as compare } from "./lossless-oracle.js";

const user = (content: string) => ({ role: "user", content });
const answer = (content: string) => ({ role: "assistant", content });
const tool = { role: "tool", content: "tool output" };
const clean = { missing: [], surplus: [], unexpected: [], firstOutOfOrder: null };
const split = { allowSplitAnswers: true };

it("counts exact copies by role and text, including repeated messages", () => {
  const a = user("same");
  const b = answer("same");
  const visible = [a, b, a];
  expect(compare(visible, visible)).toEqual(clean);
  expect(compare(visible, [a, b]).missing).toEqual([{ role: "user", text: "same" }]);
  expect(compare(visible, [...visible, a]).surplus).toHaveLength(1);
  expect(compare(visible, [...visible, answer("other")]).unexpected).toHaveLength(1);
  expect(compare(visible, [a, a, b]).firstOutOfOrder).toBe(1);
  expect(compare([a, b], [b, a]).firstOutOfOrder).toBe(0);
  expect(compare([a, b], [a, a])).toMatchObject({
    missing: [{ role: "assistant", text: "same" }],
    surplus: [{ role: "user", text: "same" }],
  });
});

it("compares visible text blocks independently of tool metadata", () => {
  const visible = [{ role: "assistant", content: [
    { type: "text", text: "one" }, { type: "toolCall" }, { type: "text", text: "two" },
  ] }];
  expect(compare(visible, [answer("one\r\ntwo"), answer(" "), tool])).toEqual(clean);
  expect(compare([], [tool], { roles: ["tool"] }).unexpected).toHaveLength(1);
});

it.each([2, 8, 9, 20, 64])("can consume %i fragments once with interleaved tools", (count) => {
  const pieces = Array.from({ length: count }, (_, i) => `[part-${i}]`);
  const whole = answer(pieces.join(""));
  const rows = pieces.flatMap((piece) => [answer(piece), tool]);
  expect(compare([whole], rows).missing).toHaveLength(1);
  expect(compare([whole], rows, split)).toEqual(clean);
  expect(compare([whole], rows.slice(2), split).missing).toHaveLength(1);
  expect(compare([whole], [...rows, rows[0]], split).unexpected).toHaveLength(1);
  expect(compare([whole, whole], rows, split).missing).toHaveLength(1);
  expect(compare([whole], [rows[0], user("interrupt"), ...rows.slice(1)], split).missing).toHaveLength(1);
});

it("does not borrow a complete transcript row to finish another answer", () => {
  const visible = [answer("one"), answer("one two")];
  expect(compare(visible, [answer("one"), answer(" two")], split).missing).toHaveLength(1);
  expect(compare([answer("one two")], [answer("one "), answer("two")], split)).toEqual(clean);
});
