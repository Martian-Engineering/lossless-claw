/**
 * Forced overflow recovery at the current-turn boundary (#1381).
 *
 * A failed overflow request leaves its empty provider error as the newest
 * visible entry. Ingestion never stores that payload, so it can never be
 * anchored; recovery must accept exactly that entry by identity and payload
 * while still refusing entries that are genuinely missing, lagging, or out of
 * order.
 */
import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DatabaseSync } from "node:sqlite";
import type { AgentMessage } from "../src/openclaw-bridge.js";
import type { LcmContextEngine } from "../src/engine.js";
import { isDeclinedByPayloadStoragePolicy, OPENCLAW_RUNTIME_CONTEXT_SENTINEL } from "../src/message-content.js";
import { attachTranscriptEntryMeta } from "../src/transcript.js";
import {
  extractAssistantToolCallIdsForPairing,
  extractToolResultIdForPairing,
} from "../src/tool-pairing.js";
import {
  cleanupEngineTestState,
  createEngineWithDepsOverridesAndDb,
  seedStoredMessage,
} from "./helpers.js";
import { FakeTranscriptHost } from "./transcript-delta-fake-host.js";

afterEach(cleanupEngineTestState);

const sessionId = "overflow-boundary";
const sessionKey = "agent:main:overflow-boundary";
const sessionTarget = { agentId: "main", sessionId, sessionKey };
const runtimeSettings = {
  schemaVersion: 1,
  executionHost: { id: "openclaw-embedded", label: "OpenClaw" },
} as const;
const config = {
  freshTailCount: 4,
  freshTailMaxTokens: 2500,
  leafChunkTokens: 3000,
  bootstrapMaxTokens: 1000,
  maxAssemblyTokenBudget: 8000,
  contextThreshold: 0.7,
  largeFileTokenThreshold: 1000000,
  // Several forced cycles share one finite summary spend window in this fixture.
  summaryMaxCallsPerWindow: 100,
};
const REFUSED = "overflow transcript has incomplete current-turn coverage";

/** The empty assistant OpenClaw appends when the provider rejects an overflowing request. */
function overflowError(): AgentMessage {
  return {
    role: "assistant",
    content: [],
    stopReason: "error",
    errorMessage: "400 context_length_exceeded",
  } as unknown as AgentMessage;
}

function appendToolTurn(host: FakeTranscriptHost, prompt: string, pairs: number, tag: string): void {
  host.append({ role: "user", content: prompt } as AgentMessage);
  appendToolPairs(host, pairs, tag);
}

function appendToolPairs(host: FakeTranscriptHost, pairs: number, tag: string): void {
  for (let index = 0; index < pairs; index++) {
    host.append({
      role: "assistant",
      content: [{ type: "toolCall", id: `${tag}_call_${index}`, name: "read", arguments: { path: `${tag}-${index}` } }],
    } as unknown as AgentMessage);
    host.append({
      role: "toolResult",
      toolCallId: `${tag}_call_${index}`,
      toolName: "read",
      content: [{ type: "text", text: `${tag.toUpperCase()}_FILE_${index} ${"evidence ".repeat(500)}` }],
    } as unknown as AgentMessage);
  }
}

/** commitTurn params for the host range from the latest user to the newest entry. */
function commitParams(host: FakeTranscriptHost) {
  const visible = host.visibleMessages();
  const admissionPosition = visible.findLastIndex((event) => event.message.role === "user");
  const terminalPosition = visible.length - 1;
  const anchor = (entryId: string, activeMessagePosition: number) => ({
    ...sessionTarget,
    storePath: "/tmp/openclaw-agent.sqlite",
    generation: host.generation,
    entryId,
    rawSeq: activeMessagePosition,
    effectiveParentId: null,
    activeMessagePosition,
  });
  const key = `turn-${visible[admissionPosition]!.id}`;
  return {
    sessionId,
    sessionKey,
    advancementKey: key,
    admission: { ...anchor(visible[admissionPosition]!.id, admissionPosition), logicalTurnId: key, role: "user" as const },
    terminal: anchor(visible[terminalPosition]!.id, terminalPosition),
    messages: visible.slice(admissionPosition).map((event) => event.message),
  };
}

function setup(overrides: Partial<typeof config> & { proactiveMidTurnCompaction?: boolean } = {}) {
  const host = new FakeTranscriptHost(sessionId);
  const complete = vi.fn(async () => ({
    content: [{ type: "text", text: "Completed reads found deployment evidence; see linked raw messages." }],
  }));
  const warn = vi.fn();
  const readEntries = vi.fn(host.readVisibleEntries);
  const { engine, db } = createEngineWithDepsOverridesAndDb(
    {
      complete,
      readSessionTranscriptVisibleMessageDelta: host.readVisibleDelta,
      readSessionTranscriptRawDelta: host.readRawDelta,
      readVisibleSessionTranscriptMessageEntries: readEntries,
      log: { info: vi.fn(), debug: vi.fn(), warn, error: vi.fn() },
    },
    { ...config, ...overrides },
  );
  return { host, engine, db, complete, warn, readEntries };
}

function recover(engine: LcmContextEngine) {
  return engine.compact({
    sessionId,
    sessionKey,
    sessionTarget,
    sessionFile: "",
    tokenBudget: 8000,
    compactionTarget: "budget",
    force: true,
    runtimeSettings,
  });
}

/** Every stored row of the session in persistence order. */
function storedRows(db: DatabaseSync): Array<{ role: string; content: string; entryId: string | null }> {
  return db
    .prepare(
      `SELECT m.role, m.content, m.transcript_entry_id AS entryId
       FROM messages m JOIN conversations c ON c.conversation_id = m.conversation_id
       WHERE c.session_key = ?
       ORDER BY m.seq`,
    )
    .all(sessionKey) as Array<{ role: string; content: string; entryId: string | null }>;
}

/** Visible ids the storage policy persists, in host order. */
function storableIds(host: FakeTranscriptHost): string[] {
  return host
    .visibleMessages()
    .filter((event) => !isDeclinedByPayloadStoragePolicy(event.message))
    .map((event) => event.id);
}

function refusals(warn: ReturnType<typeof vi.fn>): string[] {
  return warn.mock.calls.map(([line]) => String(line)).filter((line) => line.includes("overflow coverage refused"));
}

it("compacts a settled tool loop even when stored history fits the full host window", async () => {
  const { host, engine, db, complete } = setup({
    proactiveMidTurnCompaction: true, maxAssemblyTokenBudget: 100_000,
  });
  appendToolTurn(host, "Inspect the files", 12, "soft");
  const result = await engine.compact({
    sessionId, sessionKey, sessionTarget, sessionFile: "", runtimeSettings,
    tokenBudget: 100_000, force: true, reason: "budget", compactionTarget: "budget",
  });
  expect(result.compacted).toBe(true);
  expect(complete).toHaveBeenCalled();
  expect(storedRows(db).map(row => row.entryId)).toEqual(storableIds(host));
  // Replaying the provider conversation can remove punctuation from call ids.
  const messages = host.visibleMessages().map(event => event.message).map(message =>
    message.role === "toolResult"
      ? { ...message, toolCallId: message.toolCallId?.replaceAll("_", "") }
      : message,
  );
  const original = structuredClone(messages);
  const retry = await engine.assemble({
    sessionId, sessionKey, messages, runtimeSettings,
    budget: { contextWindowTokens: 100_000, reserveTokens: 0, promptTokens: 80_000,
      source: "provider_context_usage", compactionDeclined: true },
  });
  expect(retry.requestCompaction).toBeUndefined();
  expect(retry.messages).toHaveLength(messages.length);
  expect(messages).toEqual(original);
  expect(JSON.stringify(retry.messages)).toContain("Completed reads found deployment evidence");
  for (const [index, message] of messages.entries()) {
    const projected = retry.messages[index]!;
    if (message.role === "toolResult") {
      expect({ ...projected, content: message.content }).toEqual(message);
    } else {
      expect(projected).toEqual(message);
    }
  }
  expect(retry.messages.at(-1)).toEqual(messages.at(-1));
  const edited = { ...messages[2]!, content: [{ type: "text", text: "Updated tool output" }] };
  const changed = await engine.assemble({
    sessionId, sessionKey, messages: [edited], runtimeSettings,
    budget: { contextWindowTokens: 100_000, reserveTokens: 0, promptTokens: 1_000,
      source: "provider_context_usage", compactionDeclined: false },
  });
  expect(changed.messages).toEqual([edited]);
});

describe("active tool results during recovery", () => {
  function retry(engine: LcmContextEngine, host: FakeTranscriptHost) {
    return engine.assemble({
      sessionId, sessionKey, runtimeSettings,
      messages: host.visibleMessages().map(({ message }) => message),
      budget: {
        contextWindowTokens: 8_000, reserveTokens: 500, promptTokens: 8_100,
        source: "transcript_estimate", compactionDeclined: true,
      },
    });
  }

  function compact(
    engine: LcmContextEngine,
    reason: "budget" | "overflow",
    runtimeContext?: Record<string, unknown>,
  ) {
    return engine.compact({
      sessionId, sessionKey, sessionTarget, sessionFile: "", runtimeSettings,
      tokenBudget: 8_000, force: true, reason, compactionTarget: "budget", runtimeContext,
    });
  }

  it.each(["budget", "overflow"] as const)("uses the admitted entry across unmarked notifications during %s", async (reason) => {
    const { host, engine, db } = setup({ proactiveMidTurnCompaction: true });
    const requestFromEntryId = host.append({ role: "user", content: "Inspect the files" });
    appendToolPairs(host, 12, "early");
    host.append({ role: "user", content: "Runtime notification" });
    appendToolPairs(host, 12, "late");
    if (reason === "overflow") host.append(overflowError());
    const original = structuredClone(host.visibleMessages().map(({ message }) => message));
    const result = await compact(engine, reason, { requestFromEntryId });
    expect(result.compacted).toBe(true);
    const { messages } = await retry(engine, host);
    expect(JSON.stringify(messages[2]?.content)).toContain("[Tool results summary");
    expect(messages.findLast(m => m.role === "toolResult")).toEqual(original.findLast(m => m.role === "toolResult"));
    expect(messages.map((m, i) => m.role === "toolResult" ? { ...m, content: original[i]!.content } : m)).toEqual(original);
    expect(storedRows(db).map(row => row.entryId)).toEqual(storableIds(host));
  });

  it("honors an inter-session request as the start, even after an earlier projection", async () => {
    const { host, engine } = setup({ proactiveMidTurnCompaction: true });
    appendToolTurn(host, "Previous request", 12, "before");
    expect((await compact(engine, "budget")).compacted).toBe(true);
    const prior = structuredClone(host.visibleMessages().map(({ message }) => message));
    const requestFromEntryId = host.append({
      role: "user", content: "New request", provenance: { kind: "inter_session" },
    });
    appendToolPairs(host, 12, "after");
    expect((await compact(engine, "overflow", { requestFromEntryId })).compacted).toBe(true);
    const { messages } = await retry(engine, host);
    expect(messages.slice(0, prior.length)).toEqual(prior);
    expect(JSON.stringify(messages.slice(prior.length))).toContain("[Tool results summary");
  });

  it("keeps verified coverage on a no-op retry but not after a stale admission", async () => {
    const { host, engine } = setup({ proactiveMidTurnCompaction: true });
    const requestFromEntryId = host.append({ role: "user", content: "Inspect the files" });
    appendToolPairs(host, 12, "finished");
    expect(await compact(engine, "budget", { requestFromEntryId })).toMatchObject({ ok: true, compacted: true });
    const first = await retry(engine, host);
    expect(JSON.stringify(first.messages[2]?.content)).toContain("[Tool results summary");
    expect((await compact(engine, "overflow", { requestFromEntryId })).compacted).toBe(false);
    expect((await retry(engine, host)).messages[2]).toEqual(first.messages[2]);
    expect((await compact(engine, "overflow", { requestFromEntryId: "stale" })).ok).toBe(false);
    expect((await retry(engine, host)).messages[2]).toEqual(host.visibleMessages()[2]!.message);
    expect(await compact(engine, "overflow", { requestFromEntryId })).toMatchObject({ ok: true, compacted: false });
    expect((await retry(engine, host)).messages[2]).toEqual(first.messages[2]);
  });

  it("restores verified links after the visible transcript becomes readable again", async () => {
    const { host, engine, readEntries } = setup({ proactiveMidTurnCompaction: true });
    const requestFromEntryId = host.append({ role: "user", content: "Inspect the files" });
    appendToolPairs(host, 12, "readable");
    expect((await compact(engine, "budget", { requestFromEntryId })).compacted).toBe(true);
    const first = await retry(engine, host);
    readEntries.mockRejectedValueOnce(new Error("transcript unavailable"));
    expect((await compact(engine, "overflow", { requestFromEntryId })).ok).toBe(false);
    expect((await retry(engine, host)).messages[2]).toEqual(host.visibleMessages()[2]!.message);
    expect(await compact(engine, "overflow", { requestFromEntryId })).toMatchObject({ ok: true, compacted: false });
    expect((await retry(engine, host)).messages[2]).toEqual(first.messages[2]);
  });

  it("rejects a missing result before the latest notification within the admitted turn", async () => {
    const { host, engine, db, complete } = setup({ proactiveMidTurnCompaction: true });
    const requestFromEntryId = host.append({ role: "user", content: "Inspect the files" });
    appendToolPairs(host, 6, "early");
    host.append({ role: "user", content: "Runtime notification" });
    appendToolPairs(host, 6, "late");
    const visible = host.visibleMessages();
    for (const event of visible) {
      if (event === visible[4]) continue;
      await seedStoredMessage(engine, {
        sessionId, sessionKey,
        message: attachTranscriptEntryMeta(event.message, { entryId: event.id, parentId: event.parentId, timestamp: null }),
      });
    }
    const before = storedRows(db);
    const result = await compact(engine, "overflow", { requestFromEntryId });
    expect(result).toMatchObject({ ok: false, compacted: false });
    expect(result.reason).toContain(REFUSED);
    expect(complete).not.toHaveBeenCalled();
    expect(storedRows(db)).toEqual(before);
  });

  it("keeps ordinary recovery independent of the optional projection contract", async () => {
    const { host, engine } = setup();
    appendToolTurn(host, "Inspect the files", 12, "ordinary");
    expect((await compact(engine, "overflow", { requestFromEntryId: "unknown" })).compacted).toBe(true);
  });

  it.each([null, 42, "", "  ", "absent", "not-a-user"])("refuses an invalid host boundary (%j) before ingestion", async requestFromEntryId => {
    const { host, engine, complete, db } = setup({ proactiveMidTurnCompaction: true });
    appendToolTurn(host, "First", 12, "first");
    host.append({ role: "assistant", content: "Done" }, { entryId: "not-a-user" });
    expect(await compact(engine, "overflow", { requestFromEntryId })).toMatchObject({
      ok: false, compacted: false, reason: "invalid recovery request entry",
    });
    expect(complete).not.toHaveBeenCalled();
    expect(storedRows(db)).toEqual([]);
  });

  it.each(["budget", "overflow"] as const)("keeps covered results across a notification and %s recovery", async (reason) => {
    const { host, engine, db } = setup({ proactiveMidTurnCompaction: true });
    appendToolTurn(host, "Inspect the files and images.", 12, "first");
    expect((await compact(engine, "budget")).compacted).toBe(true);
    const first = await retry(engine, host);
    expect(first.messages[2]?.content).toEqual([expect.objectContaining({ text: expect.stringContaining("[Tool results summary") })]);

    const notice = { role: "user", content: "Continue the runtime event.", provenance: { kind: "inter_session" } };
    host.append(notice);
    host.append({ role: "assistant", content: [{ type: "toolCall", id: "image_call", name: "view_image", arguments: {} }] });
    host.append({ role: "toolResult", toolCallId: "image_call", toolName: "view_image",
      content: [{ type: "image", mimeType: "image/png", data: "aGVsbG8=" }] });
    appendToolPairs(host, 12, "second");
    if (reason === "overflow") host.append(overflowError());
    const original = structuredClone(host.visibleMessages().map(({ message }) => message));
    expect((await compact(engine, reason)).compacted).toBe(true);
    const { messages } = await retry(engine, host);
    expect(messages[2]).toEqual(first.messages[2]);
    const image = messages.find(message => message.toolCallId === "image_call");
    expect(image?.content).toEqual([expect.objectContaining({ text: expect.stringContaining("[Tool results summary") })]);
    expect(messages).toHaveLength(original.length);
    expect(messages.map((m, i) => m.role === "toolResult" ? { ...m, content: original[i]!.content } : m)).toEqual(original);
    expect(messages.findLast(m => m.role === "toolResult")).toEqual(original.findLast(m => m.role === "toolResult"));
    expect(host.visibleMessages().map(({ message }) => message)).toEqual(original);
    expect(storedRows(db).map(row => row.entryId)).toEqual(storableIds(host));
  });

  it("accepts unambiguous strict replay IDs but not a collision with an uncovered result", async () => {
    const { host, engine } = setup({ proactiveMidTurnCompaction: true });
    const longId = `call_${"a".repeat(24)}|fc_${"b".repeat(24)}`;
    const collision = `call_${"c".repeat(48)}`;
    const strict = (id: string) => id.replace(/[^a-zA-Z0-9]/g, "").slice(0, 40);
    host.append({ role: "user", content: "Read the files." });
    function append(id: string) {
      host.append({ role: "assistant", content: [{ type: "toolCall", id, name: "read", arguments: {} }] });
      host.append({ role: "toolResult", toolCallId: id, toolName: "read",
        content: [{ type: "text", text: "identical output ".repeat(250) }] });
    }
    append(longId);
    append(collision);
    appendToolPairs(host, 10, "other");
    append(`${collision}2`);
    expect((await compact(engine, "overflow")).compacted).toBe(true);
    const raw = host.visibleMessages()[2]!.message;
    const hashed = strict(collision).slice(0, 32) + createHash("sha256").update(collision).digest("hex").slice(0, 8);
    const replay = [strict(longId), strict(collision), hashed, collision].map(toolCallId => ({ ...raw, toolCallId }));
    const { messages } = await engine.assemble({
      sessionId, sessionKey, runtimeSettings, messages: replay,
      budget: { contextWindowTokens: 8_000, reserveTokens: 500, promptTokens: 8_100,
        source: "transcript_estimate", compactionDeclined: true },
    });
    expect(messages.map(m => m.toolCallId)).toEqual(replay.map(m => m.toolCallId));
    expect(messages[0]?.content).not.toEqual(raw.content);
    expect(messages[1]).toEqual(replay[1]);
    expect(messages[2]?.content).not.toEqual(raw.content);
    expect(messages[3]?.content).not.toEqual(raw.content);
  });

  it("does not project across a new user request with the same text as a notification", async () => {
    const { host, engine } = setup({ proactiveMidTurnCompaction: true });
    appendToolTurn(host, "First request", 12, "before");
    expect((await compact(engine, "budget")).compacted).toBe(true);
    const prior = structuredClone(host.visibleMessages().map(({ message }) => message));
    appendToolTurn(host, "Continue the runtime event.", 12, "after");
    expect((await compact(engine, "overflow")).compacted).toBe(true);
    const { messages } = await retry(engine, host);
    expect(messages.slice(0, prior.length)).toEqual(prior);
    expect(JSON.stringify(messages.slice(prior.length))).toContain("[Tool results summary");
  });

  it("uses verified summaries after the spend guard stops emergency compaction", async () => {
    const { host, engine, db } = setup({ proactiveMidTurnCompaction: true, summaryMaxCallsPerWindow: 1 });
    appendToolTurn(host, "Read these files.", 16, "partial");
    host.append(overflowError());
    expect(await compact(engine, "overflow")).toMatchObject({ ok: false, compacted: true, reason: "summary spend backoff open" });
    const { messages } = await retry(engine, host);
    expect(JSON.stringify(messages[2]?.content)).toContain("[Tool results summary");
    expect(messages.at(-2)).toEqual(host.visibleMessages().at(-2)?.message);
    expect(storedRows(db).map(row => row.entryId)).toEqual(storableIds(host));
  });
});

describe("forced overflow recovery at the current-turn boundary (#1381)", () => {
  for (const warm of [false, true])
    it(`recovers when the newest visible entry is the overflow provider error (cursor already drained=${warm})`, async () => {
      const { host, engine, db, complete, warn } = setup();
      appendToolTurn(host, "Inspect the files and report their findings.", 12, "a");
      if (warm) {
        // The host committed the turn so far; the cursor sits at its frontier.
        await expect(engine.commitTurn(commitParams(host))).resolves.toEqual({ status: "committed" });
      }
      const errorId = host.append(overflowError());

      const result = await recover(engine);

      expect(refusals(warn)).toEqual([]);
      expect(result).toMatchObject({ ok: true, compacted: true });
      expect(complete).toHaveBeenCalled();
      const rows = storedRows(db);
      // Exact identity and order: every storable entry once, the error never.
      expect(rows.map((row) => row.entryId)).toEqual(storableIds(host));
      expect(rows.some((row) => row.entryId === errorId)).toBe(false);
      expect(rows.filter((row) => row.role === "tool")).toHaveLength(12);
      expect(rows.at(-1)!.content).toContain("A_FILE_11");

      const retry = await engine.assemble({
        sessionId,
        sessionKey,
        messages: host.visibleMessages().map((event) => event.message),
        tokenBudget: 8000,
        runtimeSettings,
      });
      expect(retry.messages[0]).toMatchObject({ role: "user", content: "Inspect the files and report their findings." });
      expect(JSON.stringify(retry.messages)).toContain("<summary");
      const calls = retry.messages.flatMap(extractAssistantToolCallIdsForPairing);
      const results = retry.messages.map(extractToolResultIdForPairing).filter(Boolean);
      expect(results).toEqual(calls);
      expect(results).toContain("a_call_11");
    });

  it("recovers again after a repeated failure and on the next turn without skipping or duplicating rows", async () => {
    const { host, engine, db, warn } = setup();
    appendToolTurn(host, "Inspect the files and report their findings.", 12, "a");
    host.append(overflowError());
    await expect(recover(engine)).resolves.toMatchObject({ ok: true, compacted: true });

    // The retried request fails again: two declined errors are now in the turn.
    host.append(overflowError());
    const repeated = await recover(engine);
    expect(repeated.ok).toBe(true);
    expect(repeated.reason ?? "").not.toContain("coverage");
    expect(storedRows(db).map((row) => row.entryId)).toEqual(storableIds(host));

    // The next turn starts a new boundary; its own overflow error is the newest entry.
    appendToolTurn(host, "Now inspect the deployment logs.", 12, "b");
    host.append(overflowError());
    const next = await recover(engine);
    // Coverage is accepted and compaction runs. Whether this sweep reaches its
    // target is independent of #1381: the same transcript without any error
    // entries reports the same sweep result.
    expect(next.compacted).toBe(true);
    expect(next.reason ?? "").not.toContain("coverage");

    expect(refusals(warn)).toEqual([]);
    const rows = storedRows(db);
    const ids = rows.map((row) => row.entryId);
    expect(ids).toEqual(storableIds(host));
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.every(Boolean)).toBe(true);
    expect(rows.filter((row) => row.role === "user").map((row) => row.content)).toEqual([
      "Inspect the files and report their findings.",
      "Now inspect the deployment logs.",
    ]);
  });

  it.each([
    ["assistant text", { role: "assistant", content: [{ type: "text", text: "Partial findings so far." }] }],
    [
      "errored assistant that carries content",
      { role: "assistant", content: [{ type: "text", text: "Partial output before failure." }], stopReason: "error" },
    ],
  ])("refuses a newest %s the drain has not reached, then anchors it once", async (_label, message) => {
    const { host, engine, db, complete, warn } = setup();
    appendToolTurn(host, "Inspect the files and report their findings.", 12, "a");
    // The turn so far is committed, so refusal must leave these rows intact.
    await expect(engine.commitTurn(commitParams(host))).resolves.toEqual({ status: "committed" });
    const before = storedRows(db);
    expect(before.map((row) => row.entryId)).toEqual(host.visibleMessages().map((event) => event.id));
    const laggingId = host.append(message as unknown as AgentMessage);
    // Model drain-frontier lag: the delta stops before the newest entry, which
    // the full visible snapshot still shows.
    host.fencePosition = host.positionOf(laggingId);

    const refused = await recover(engine);

    expect(refused).toMatchObject({ ok: false, compacted: false });
    expect(refused.reason).toContain(REFUSED);
    expect(complete).not.toHaveBeenCalled();
    expect(refusals(warn)).toEqual([expect.stringContaining("declined=0 missing=1")]);
    expect(storedRows(db)).toEqual(before);

    host.fencePosition = null;
    await expect(recover(engine)).resolves.toMatchObject({ ok: true, compacted: true });
    const ids = storedRows(db).map((row) => row.entryId);
    expect(ids).toEqual(host.visibleMessages().map((event) => event.id));
    expect(ids.filter((id) => id === laggingId)).toHaveLength(1);
  });

  it("refuses an interior entry that reconciliation never stored, even with a declined newest entry", async () => {
    const { host, engine, db, complete, warn } = setup();
    appendToolTurn(host, "Inspect the files and report their findings.", 12, "a");
    host.append(overflowError());
    const visible = host.visibleMessages();
    const skipped = visible[8]!; // An interior tool result.
    // Legacy rows stamped for every storable entry except one interior result:
    // bulk migration anchors on the newest id and never imports before it.
    for (const event of visible) {
      if (event === skipped || isDeclinedByPayloadStoragePolicy(event.message)) continue;
      await seedStoredMessage(engine, {
        sessionId,
        sessionKey,
        message: attachTranscriptEntryMeta(event.message, { entryId: event.id, parentId: event.parentId, timestamp: null }),
      });
    }
    const before = storedRows(db);

    const result = await recover(engine);

    expect(result).toMatchObject({ ok: false, compacted: false });
    expect(result.reason).toContain(REFUSED);
    expect(complete).not.toHaveBeenCalled();
    expect(refusals(warn)).toEqual([expect.stringContaining("declined=1 missing=1")]);
    expect(storedRows(db)).toEqual(before);
  });

  it("refuses a current turn whose stored rows diverge from visible order", async () => {
    const { host, engine, db, complete, warn } = setup();
    appendToolTurn(host, "Inspect the files and report their findings.", 12, "a");
    // Every entry is stored under its own id; only the order is wrong.
    const visible = host.visibleMessages();
    // Two interior tool groups persisted in swapped order under their own ids.
    const order = [...visible];
    [order[3], order[5]] = [order[5]!, order[3]!];
    [order[4], order[6]] = [order[6]!, order[4]!];
    for (const event of order) {
      await seedStoredMessage(engine, {
        sessionId,
        sessionKey,
        message: attachTranscriptEntryMeta(event.message, { entryId: event.id, parentId: event.parentId, timestamp: null }),
      });
    }
    const before = storedRows(db);

    const result = await recover(engine);

    expect(result).toMatchObject({ ok: false, compacted: false });
    expect(result.reason).toContain(REFUSED);
    expect(complete).not.toHaveBeenCalled();
    expect(refusals(warn)).toEqual([expect.stringContaining("anchored=25 declined=0 missing=0")]);
    expect(refusals(warn)[0]).toContain("rawInOrder=false");
    expect(storedRows(db)).toEqual(before);
  });
});

describe("isDeclinedByPayloadStoragePolicy", () => {
  it.each([
    [{ role: "assistant", content: [], stopReason: "error" }, true],
    [{ role: "assistant", content: "", stop_reason: "aborted" }, true],
    [{ role: "assistant", stopReason: "error" }, true],
    [{ role: "assistant", content: null, stopReason: "error" }, true],
    [{ role: "assistant", content: [{ type: "text", text: `${OPENCLAW_RUNTIME_CONTEXT_SENTINEL}\nleak` }] }, true],
    [{ role: "assistant", content: [{ type: "text", text: `Quoting ${OPENCLAW_RUNTIME_CONTEXT_SENTINEL}` }] }, false],
    [{ role: "assistant", content: [{ type: "toolCall", id: "c", name: "read", arguments: {} }], stopReason: "error" }, false],
    [{ role: "assistant", content: [{ type: "text", text: "partial" }], stopReason: "error" }, false],
    [{ role: "assistant", content: [], stopReason: "stop" }, false],
    [{ role: "assistant", model: "delivery-mirror", openclawDeliveryMirror: { kind: "model-fallback" }, content: [{ type: "text", text: "Model switched" }] }, true],
    [{ role: "assistant", model: "delivery-mirror", openclawDeliveryMirror: { kind: "channel-final" }, content: [{ type: "text", text: "Delivered reply" }] }, false],
    [{ role: "user", content: "", stopReason: "error" }, false],
    [{ role: "toolResult", toolCallId: "c", content: [], stopReason: "error" }, false],
  ])("matches ingestion's payload-only decline rule: %j -> %s", (message, declined) => {
    expect(isDeclinedByPayloadStoragePolicy(message as unknown as AgentMessage)).toBe(declined);
  });
});
