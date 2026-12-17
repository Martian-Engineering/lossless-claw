/** Independent of ingestion code, so an engine regression cannot redefine the expected output. */
type Row = { role: string; content?: unknown };
export type OracleItem = { role: string; text: string };
export type OracleResult = {
  missing: OracleItem[];
  surplus: OracleItem[];
  unexpected: OracleItem[];
  firstOutOfOrder: number | null;
};

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((part) => part?.type === "text" && typeof part.text === "string")
    .map((part) => part.text)
    .join("\n");
}

function normalize(text: string): string {
  return text.replace(/\r\n?/g, "\n").trim();
}

function key(item: OracleItem): string {
  return JSON.stringify([item.role, item.text]);
}

export function compareStoredToTranscript(
  visible: readonly Row[],
  stored: readonly Row[],
  options: { roles?: readonly string[]; allowSplitAnswers?: boolean } = {},
): OracleResult {
  const roles = new Set(options.roles ?? ["user", "assistant"]);
  function project(rows: readonly Row[]) {
    let turn = 0;
    return rows.flatMap(({ role, content }) => {
      if (role === "user") turn++;
      if (!roles.has(role)) return [];
      const raw = textOf(content);
      const text = normalize(raw);
      return text ? [{ item: { role, text }, raw, turn }] : [];
    });
  }
  const expected = project(visible);
  const actual = project(stored);
  const positions = new Map<string, number[]>();
  for (let i = expected.length - 1; i >= 0; i--) {
    const id = key(expected[i].item);
    const ordinals = positions.get(id) ?? [];
    ordinals.push(i);
    positions.set(id, ordinals);
  }

  const result: OracleResult = { missing: [], surplus: [], unexpected: [], firstOutOfOrder: null };
  const order: number[] = [];
  for (let i = 0; i < actual.length; i++) {
    const { item } = actual[i];
    const exact = positions.get(key(item));
    if (exact) {
      const ordinal = exact.pop();
      if (ordinal === undefined) result.surplus.push(item);
      else order.push(ordinal);
      continue;
    }
    if (options.allowSplitAnswers && item.role === "assistant") {
      // Consume a consecutive run only when it completes an unused answer.
      // Never borrow a standalone transcript item, even if already matched.
      let joined = actual[i].raw;
      let matched = false;
      for (let j = i + 1; j < actual.length; j++) {
        const next = actual[j];
        if (next.turn !== actual[i].turn || next.item.role !== "assistant" || positions.has(key(next.item))) break;
        joined += next.raw;
        const ordinal = positions.get(key({ role: "assistant", text: normalize(joined) }))?.pop();
        if (ordinal !== undefined) {
          order.push(ordinal);
          i = j;
          matched = true;
          break;
        }
      }
      if (matched) continue;
    }
    result.unexpected.push(item);
  }
  const matched = new Set(order);
  expected.forEach(({ item }, index) => {
    if (!matched.has(index)) result.missing.push(item);
  });
  const sorted = [...order].sort((a, b) => a - b);
  const mismatch = order.findIndex((ordinal, index) => ordinal !== sorted[index]);
  result.firstOutOfOrder = mismatch === -1 ? null : mismatch;
  return result;
}
