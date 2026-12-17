import { describe, it, expect } from "vitest";
import { structuredPartsIdentity, toolProvenanceIdentity } from "../src/structured-anchor-identity.js";
import { buildMessageParts } from "../src/message-content.js";
import type { AgentMessage } from "../src/openclaw-bridge.js";
const toolIdAliases = ["toolCallId", "tool_call_id", "toolUseId", "tool_use_id", "call_id", "id"] as const;
const toolIdCases = [
  { label: "without an envelope id", envelopeId: undefined },
  { label: "overriding an envelope id", envelopeId: "envelope-call" },
].flatMap((row) => toolIdAliases.map((alias) => ({ ...row, alias })))
  // A text block's generic `id` never overrides the envelope call id.
  .filter(({ envelopeId, alias }) => !(envelopeId && alias === "id"));
const parts = (id: string, args: unknown) =>
  buildMessageParts({
    sessionId: "s",
    fallbackContent: "",
    message: {
      role: "assistant",
      content: [{ type: "toolCall", id, name: "bash", arguments: args }],
    } as AgentMessage,
  });
describe("structured anchor identity", () => {
  it("distinguishes blank parent calls by provenance and arguments", () => {
    expect(structuredPartsIdentity(parts("a", { x: 1 }))).not.toBe(
      structuredPartsIdentity(parts("b", { x: 1 })),
    );
    expect(structuredPartsIdentity(parts("a", { x: 1 }))).not.toBe(
      structuredPartsIdentity(parts("a", { x: 2 })),
    );
  });
  it("canonicalizes argument object order", () => {
    expect(structuredPartsIdentity(parts("a", { x: 1, y: 2 }))).toBe(
      structuredPartsIdentity(parts("a", { y: 2, x: 1 })),
    );
  });
  it("ignores model affinity when replaying legacy structured parts", () => {
    const message = {
      role: "assistant",
      content: [{ type: "toolCall", id: "call", name: "bash", arguments: { command: "pwd" } }],
    } as AgentMessage;
    const legacyParts = buildMessageParts({ sessionId: "s", message, fallbackContent: "" });
    const replayParts = buildMessageParts({
      sessionId: "s",
      fallbackContent: "",
      message: {
        ...message,
        provider: "provider",
        api: "api",
        model: "requested-model",
        responseModel: "resolved-model",
      } as AgentMessage,
    });

    // Exercise the actual persisted metadata, including the resolved model id.
    expect(JSON.parse(replayParts[0]!.metadata!)).toMatchObject({
      responseModelId: "resolved-model",
    });
    expect(structuredPartsIdentity(replayParts)).toBe(structuredPartsIdentity(legacyParts));
  });

  it.each([
    { label: "tool name", toolCallId: "call", changed: { toolName: "read" } },
    { label: "error flag", toolCallId: "call", changed: { isError: true } },
    { label: "tool name without a call id", toolCallId: undefined, changed: { toolName: "read" } },
    { label: "error flag without a call id", toolCallId: undefined, changed: { isError: true } },
  ])("distinguishes string result $label stored only in metadata", ({ toolCallId, changed }) => {
    const message = {
      role: "toolResult",
      content: "same output",
      toolCallId,
      toolName: "bash",
      isError: false,
    };
    const stored = buildMessageParts({ sessionId: "s", fallbackContent: "", message });
    const incoming = buildMessageParts({
      sessionId: "s", fallbackContent: "", message: { ...message, ...changed },
    });
    expect(stored[0]).toMatchObject({ partType: "text", textContent: "same output" });
    expect(stored[0]!.toolCallId).toBeUndefined();
    expect(stored[0]!.toolName).toBeUndefined();
    const metadata = JSON.parse(stored[0]!.metadata!);
    expect(metadata).toMatchObject({ toolName: "bash", isError: false });
    expect(metadata.toolCallId).toBe(toolCallId);
    expect(structuredPartsIdentity(stored)).not.toBeNull();
    expect(structuredPartsIdentity(incoming)).not.toBe(structuredPartsIdentity(stored));
    expect(structuredPartsIdentity(buildMessageParts({
      sessionId: "other", fallbackContent: "", message: { ...message },
    }))).toBe(structuredPartsIdentity(stored));
  });

  it("ignores model affinity on metadata-only tool provenance but keeps plain text unstructured", () => {
    const message = { role: "assistant", content: "same text" };
    const modelIdentity = {
      provider: "provider", api: "api", model: "requested-model", responseModel: "resolved-model",
    };
    const build = (message: AgentMessage) =>
      buildMessageParts({ sessionId: "s", fallbackContent: "", message });
    expect(structuredPartsIdentity(build(message))).toBeNull();
    expect(structuredPartsIdentity(build({ ...message, ...modelIdentity }))).toBeNull();
    const tool = { ...message, toolCallId: "call", toolName: "bash", isError: false };
    expect(structuredPartsIdentity(build(tool))).not.toBeNull();
    expect(structuredPartsIdentity(build({ ...tool, ...modelIdentity }))).toBe(
      structuredPartsIdentity(build(tool)),
    );
  });

  it.each(toolIdCases)("keeps authored text-block $alias call ids $label", ({ envelopeId, alias }) => {
    const build = (id: string, field: (typeof toolIdAliases)[number] = alias, role = "toolResult") =>
      buildMessageParts({
        sessionId: "s",
        fallbackContent: "same output",
        message: {
          role,
          toolCallId: envelopeId,
          content: [{ type: "text", text: "same output", [field]: id }],
        },
      });
    for (const role of ["tool", "toolResult"]) {
      const original = build("exec:101", alias, role);
      expect(original[0]!.toolCallId).toBe("exec:101");
      expect(toolProvenanceIdentity(build("exec:101", alias, role))).toBe(toolProvenanceIdentity(original));
      expect(toolProvenanceIdentity(build("exec:101", "toolCallId", role))).toBe(
        toolProvenanceIdentity(original),
      );
      expect(toolProvenanceIdentity(build("exec:102", alias, role))).not.toBe(toolProvenanceIdentity(original));
    }
  });

  it.each(["tool", "toolResult"])("keeps the %s envelope call id over a text block's generic id", (role) => {
    const build = (blockId: string, envelopeId = "call_real") =>
      buildMessageParts({
        sessionId: "s",
        fallbackContent: "same output",
        message: {
          role,
          toolCallId: envelopeId,
          content: [{ type: "text", text: "same output", id: blockId }],
        } as AgentMessage,
      });
    const original = build("block-1");
    expect(original[0]!.toolCallId).toBe("call_real");
    // Matches the same result stored before text-block ids were read.
    expect(toolProvenanceIdentity(original)).toBe(toolProvenanceIdentity(build("block-2")));
    expect(toolProvenanceIdentity(build("block-1", "call_other"))).not.toBe(
      toolProvenanceIdentity(original),
    );
  });

  it.each(["user", "assistant"])("does not promote ordinary %s text ids to tool provenance", (role) => {
    const original = buildMessageParts({
      sessionId: "s", fallbackContent: "same text",
      message: { role, content: [{ type: "text", text: "same text", id: "display-id" }] },
    });
    expect(original[0]!.toolCallId).toBeUndefined();
    expect(structuredPartsIdentity(original)).toBeNull();
    expect(toolProvenanceIdentity(original)).toBe("[]");
  });

  it.each(["tool", "toolResult"])("ignores generic ids on %s blocks without string text", (role) => {
    const original = buildMessageParts({
      sessionId: "s", fallbackContent: "",
      message: { role, content: [{ type: "text", text: 42, id: "not-a-tool-id" }] },
    });
    expect(original[0]!.toolCallId).toBeUndefined();
    expect(toolProvenanceIdentity(original)).toBe("[]");
  });
});

it("distinguishes result payloads with the same call id", () => {
  const result = (text: string) =>
    buildMessageParts({
      sessionId: "s",
      fallbackContent: text,
      message: {
        role: "toolResult",
        toolCallId: "call",
        toolName: "bash",
        content: [{ type: "text", text }],
      } as AgentMessage,
    });
  expect(structuredPartsIdentity(result("first"))).not.toBe(
    structuredPartsIdentity(result("second")),
  );
});

it("distinguishes non-tool structured metadata without raw blocks", () => {
  const file = (name: string) => [
    { partType: "file" as const, ordinal: 0, metadata: JSON.stringify({ fileName: name }) },
  ];
  expect(structuredPartsIdentity(file("a.pdf"))).not.toBe(structuredPartsIdentity(file("b.pdf")));
});
