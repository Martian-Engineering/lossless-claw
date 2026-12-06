import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  createDelegatedExpansionGrant,
  resetDelegatedExpansionGrantsForTests,
} from "../src/expansion-auth.js";
import { formatTimestamp } from "../src/compaction.js";
import { formatToolOutputReference } from "../src/large-files.js";
import { createLcmDescribeTool } from "../src/tools/lcm-describe-tool.js";
import { createLcmExpandTool } from "../src/tools/lcm-expand-tool.js";
import { createLcmGrepTool } from "../src/tools/lcm-grep-tool.js";
import type { LcmDependencies } from "../src/types.js";

function parseAgentSessionKey(sessionKey: string): { agentId: string; suffix: string } | null {
  const trimmed = sessionKey.trim();
  if (!trimmed.startsWith("agent:")) {
    return null;
  }
  const parts = trimmed.split(":");
  if (parts.length < 3) {
    return null;
  }
  return {
    agentId: parts[1] ?? "main",
    suffix: parts.slice(2).join(":"),
  };
}

function makeDeps(overrides?: Partial<LcmDependencies>): LcmDependencies {
  return {
    config: {
      enabled: true,
      databasePath: ":memory:",
      ignoreSessionPatterns: [],
      statelessSessionPatterns: [],
      skipStatelessSessions: true,
      contextThreshold: 0.75,
      freshTailCount: 8,
      newSessionRetainDepth: 2,
      leafMinFanout: 8,
      condensedMinFanout: 4,
      condensedMinFanoutHard: 2,
      incrementalMaxDepth: 0,
      leafChunkTokens: 20_000,
      leafTargetTokens: 600,
      condensedTargetTokens: 900,
      maxExpandTokens: 120,
      largeFileTokenThreshold: 25_000,
      summaryProvider: "",
      summaryModel: "",
      largeFileSummaryProvider: "",
      largeFileSummaryModel: "",
      timezone: "UTC",
      pruneHeartbeatOk: false,
      proactiveThresholdCompactionMode: "deferred",
      summaryMaxOverageFactor: 3,
    },
    complete: vi.fn(),
    callGateway: vi.fn(async () => ({})),
    resolveModel: () => ({ provider: "anthropic", model: "claude-opus-4-5" }),
    parseAgentSessionKey,
    isSubagentSessionKey: (sessionKey: string) => sessionKey.includes(":subagent:"),
    normalizeAgentId: (id?: string) => (id?.trim() ? id : "main"),
    buildSubagentSystemPrompt: () => "subagent prompt",
    readLatestAssistantReply: () => undefined,
    resolveAgentDir: () => "/tmp/openclaw-agent",
    agentLaneSubagent: "subagent",
    log: {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
    },
    ...overrides,
  } as LcmDependencies;
}

function buildLcmEngine(params: {
  retrieval: {
    grep: ReturnType<typeof vi.fn>;
    expand: ReturnType<typeof vi.fn>;
    describe: ReturnType<typeof vi.fn>;
  };
  conversationId?: number;
  conversationSessionKey?: string | null;
  conversationIdBySessionKey?: number;
  conversationFamilyIds?: number[];
  conversationFamilyIdsByRoot?: Record<number, number[]>;
  timezone?: string;
}) {
  return {
    info: { id: "lcm", name: "LCM", version: "0.0.0" },
    timezone: params.timezone ?? "UTC",
    getRetrieval: () => params.retrieval,
    getConversationStore: () => ({
      getConversationBySessionId: vi.fn(async () =>
        params.conversationId == null
          ? null
          : {
              conversationId: params.conversationId,
              sessionId: "session-1",
              sessionKey: params.conversationSessionKey === undefined
                ? "agent:main:main"
                : params.conversationSessionKey,
              active: true,
              title: null,
              bootstrappedAt: null,
              createdAt: new Date("2026-01-01T00:00:00.000Z"),
              updatedAt: new Date("2026-01-01T00:00:00.000Z"),
            },
      ),
      getConversationBySessionKey: vi.fn(async (sessionKey: string) =>
        params.conversationIdBySessionKey == null
          ? null
          : {
              conversationId: params.conversationIdBySessionKey,
              sessionId: "legacy-session",
              sessionKey,
              active: true,
              title: null,
              bootstrappedAt: null,
              createdAt: new Date("2026-01-01T00:00:00.000Z"),
              updatedAt: new Date("2026-01-01T00:00:00.000Z"),
            },
      ),
      getConversationFamilyIds: vi.fn(async (input: { conversationId?: number }) => {
        const idsForRoot = input.conversationId == null
          ? undefined
          : params.conversationFamilyIdsByRoot?.[input.conversationId];
        if (idsForRoot) {
          return idsForRoot;
        }
        if (params.conversationFamilyIds && params.conversationFamilyIds.length > 0) {
          return params.conversationFamilyIds;
        }
        if (typeof params.conversationIdBySessionKey === "number") {
          return [params.conversationIdBySessionKey];
        }
        if (typeof params.conversationId === "number") {
          return [params.conversationId];
        }
        return [];
      }),
    }),
  };
}

describe("LCM tools session scoping", () => {
  beforeEach(async () => {
    await resetDelegatedExpansionGrantsForTests();
  });

  it("lcm_grep metadata explains focused FTS5 query construction", () => {
    const tool = createLcmGrepTool({
      deps: makeDeps(),
    });

    expect(tool.description).toContain("queries use FTS5 AND semantics by default");
    const patternDescription = (
      tool.parameters as {
        properties: Record<string, { description?: string }>;
      }
    ).properties.pattern?.description;
    expect(patternDescription).toContain("FTS5 defaults to AND matching");
    expect(patternDescription).toContain("prefer 1-3 distinctive terms or one quoted multi-word phrase");
    expect(patternDescription).toContain("Regex syntax such as alternation (`A|B`) requires regex mode");
    const scopeDescription = (
      tool.parameters as {
        properties: Record<string, { description?: string }>;
      }
    ).properties.scope?.description;
    expect(scopeDescription).toContain("bounded prefix of externalized large file contents");
  });

  it("lcm_grep rejects regex alternation in full-text mode before searching", async () => {
    const retrieval = {
      grep: vi.fn(async () => ({
        messages: [],
        summaries: [],
        totalMatches: 0,
      })),
      expand: vi.fn(),
      describe: vi.fn(),
    };

    const tool = createLcmGrepTool({
      deps: makeDeps(),
      lcm: buildLcmEngine({ retrieval, conversationId: 42 }) as never,
      sessionId: "session-1",
    });
    const result = await tool.execute("call-regex-syntax", {
      pattern: "apple|banana|cherry",
      mode: "full_text",
    });

    expect(retrieval.grep).not.toHaveBeenCalled();
    expect((result.details as { error?: string }).error).toContain(
      "full_text mode does not support regex syntax",
    );
    expect((result.details as { error?: string }).error).toContain('mode: "regex"');
  });

  it("lcm_grep reports a missing pattern instead of throwing", async () => {
    const retrieval = {
      grep: vi.fn(async () => ({
        messages: [],
        summaries: [],
        totalMatches: 0,
      })),
      expand: vi.fn(),
      describe: vi.fn(),
    };

    const tool = createLcmGrepTool({
      deps: makeDeps(),
      lcm: buildLcmEngine({ retrieval, conversationId: 42 }) as never,
      sessionId: "session-1",
    });
    // Hosts forward model-supplied arguments unvalidated, so the omitted
    // required parameter has to surface as a tool error, not a TypeError.
    const result = await tool.execute("call-missing-pattern", {
      mode: "full_text",
      allConversations: true,
      sort: "recency",
    });

    expect(retrieval.grep).not.toHaveBeenCalled();
    expect((result.details as { error?: string }).error).toContain("Missing required `pattern`");
  });

  it("lcm_grep still forwards regex alternation in regex mode", async () => {
    const retrieval = {
      grep: vi.fn(async () => ({
        messages: [
          {
            messageId: 101,
            conversationId: 42,
            role: "assistant",
            snippet: "apple",
            createdAt: new Date("2026-01-02T00:00:00.000Z"),
            rank: 0,
          },
        ],
        summaries: [],
        totalMatches: 1,
      })),
      expand: vi.fn(),
      describe: vi.fn(),
    };

    const tool = createLcmGrepTool({
      deps: makeDeps(),
      lcm: buildLcmEngine({ retrieval, conversationId: 42 }) as never,
      sessionId: "session-1",
    });
    const result = await tool.execute("call-regex-mode", {
      pattern: "apple|banana|cherry",
      mode: "regex",
    });

    expect(retrieval.grep).toHaveBeenCalledWith(
      expect.objectContaining({
        query: "apple|banana|cherry",
        mode: "regex",
      }),
    );
    const text = (result.content[0] as { text: string }).text;
    expect(text).toContain("apple");
  });

  it("lcm_grep mirrors the rendered text and typed hits into details for code mode", async () => {
    const retrieval = {
      grep: vi.fn(async () => ({
        messages: [
          {
            messageId: 7,
            conversationId: 42,
            role: "user",
            snippet: "the rally driver story",
            createdAt: new Date("2026-01-02T00:00:00.000Z"),
            rank: 0,
          },
        ],
        summaries: [],
        totalMatches: 1,
      })),
      expand: vi.fn(),
      describe: vi.fn(),
    };

    const tool = createLcmGrepTool({
      deps: makeDeps(),
      lcm: buildLcmEngine({ retrieval, conversationId: 42 }) as never,
      sessionId: "session-1",
    });
    const result = await tool.execute("call-details", {
      pattern: "rally driver",
      mode: "full_text",
    });

    const details = result.details as {
      text?: string;
      totalMatches?: number;
      messages?: Array<Record<string, unknown>>;
    };
    expect(details.totalMatches).toBe(1);
    expect(details.text).toContain("**Total matches:** 1");
    expect(details.text).toContain("the rally driver story");
    expect(details.messages).toEqual([
      expect.objectContaining({
        conversationId: 42,
        messageId: 7,
        role: "user",
        createdAt: "2026-01-02T00:00:00.000Z",
        snippet: "the rally driver story",
      }),
    ]);
  });

  it("lcm_expand query mode infers conversationId from delegated grant", async () => {
    const retrieval = {
      grep: vi.fn(async () => ({
        messages: [],
        summaries: [
          {
            summaryId: "sum_recent",
            conversationId: 42,
            kind: "leaf",
            snippet: "recent snippet",
            createdAt: new Date("2026-01-02T00:00:00.000Z"),
          },
        ],
        totalMatches: 1,
      })),
      expand: vi.fn(async () => ({
        children: [],
        messages: [],
        estimatedTokens: 5,
        truncated: false,
      })),
      describe: vi.fn(),
    };

    await createDelegatedExpansionGrant({
      delegatedSessionKey: "agent:main:subagent:session-1",
      issuerSessionId: "main",
      allowedConversationIds: [42],
      tokenCap: 120,
    });

    const tool = createLcmExpandTool({
      deps: makeDeps(),
      lcm: buildLcmEngine({ retrieval }) as never,
      sessionId: "agent:main:subagent:session-1",
    });
    const result = await tool.execute("call-1", { query: "recent snippet" });

    expect(retrieval.grep).toHaveBeenCalledWith(
      expect.objectContaining({ conversationId: 42, query: "recent snippet" }),
    );
    expect((result.details as { expansionCount?: number }).expansionCount).toBe(1);
    expect((result.details as { text?: string }).text).toContain("Expansion Results");
  });

  it("lcm_grep forwards since/before and uses the configured timezone in text output", async () => {
    const createdAt = new Date("2026-01-03T00:00:00.000Z");
    const timezone = "America/Los_Angeles";
    const retrieval = {
      grep: vi.fn(async () => ({
        messages: [
          {
            messageId: 101,
            conversationId: 42,
            role: "assistant",
            snippet: "deployment timeline",
            createdAt,
            rank: 0,
          },
        ],
        summaries: [],
        totalMatches: 1,
      })),
      expand: vi.fn(),
      describe: vi.fn(),
    };

    const tool = createLcmGrepTool({
      deps: makeDeps(),
      lcm: buildLcmEngine({ retrieval, conversationId: 42, timezone }) as never,
      sessionId: "session-1",
    });
    const result = await tool.execute("call-2", {
      pattern: "deployment",
      since: "2026-01-01T00:00:00.000Z",
      before: "2026-01-04T00:00:00.000Z",
    });

    expect(retrieval.grep).toHaveBeenCalledWith(
      expect.objectContaining({
        conversationId: 42,
        since: expect.any(Date),
        before: expect.any(Date),
      }),
    );
    const text = (result.content[0] as { text: string }).text;
    expect(text).toContain(formatTimestamp(createdAt, timezone));
    expect(text).toContain(formatTimestamp(new Date("2026-01-01T00:00:00.000Z"), timezone));
    expect(text).toContain(formatTimestamp(new Date("2026-01-04T00:00:00.000Z"), timezone));
    expect(text).toContain("deployment timeline");
  });

  it("lcm_grep shows the covered time span on summary hits", async () => {
    const timezone = "UTC";
    const spanStart = new Date("2026-10-01T09:12:00.000Z");
    const spanEnd = new Date("2026-10-03T18:40:00.000Z");
    const pointTime = new Date("2026-10-04T08:00:00.000Z");
    const writtenAt = new Date("2026-10-05T12:30:00.000Z");
    const retrieval = {
      grep: vi.fn(async () => ({
        messages: [],
        summaries: [
          {
            summaryId: "sum_leaf_span",
            conversationId: 42,
            kind: "leaf",
            snippet: "leaf with a span",
            createdAt: spanEnd,
            earliestAt: spanStart,
            latestAt: spanEnd,
            rank: 0,
          },
          {
            summaryId: "sum_condensed_span",
            conversationId: 42,
            kind: "condensed",
            snippet: "condensed with a span",
            createdAt: spanEnd,
            earliestAt: spanStart,
            latestAt: spanEnd,
            rank: 0,
          },
          {
            summaryId: "sum_point",
            conversationId: 42,
            kind: "leaf",
            snippet: "leaf at one moment",
            createdAt: pointTime,
            earliestAt: pointTime,
            latestAt: pointTime,
            rank: 0,
          },
          {
            summaryId: "sum_unknown",
            conversationId: 42,
            kind: "leaf",
            snippet: "leaf without a recorded span",
            createdAt: writtenAt,
            earliestAt: null,
            latestAt: null,
            rank: 0,
          },
        ],
        totalMatches: 4,
      })),
      expand: vi.fn(),
      describe: vi.fn(),
    };

    const tool = createLcmGrepTool({
      deps: makeDeps(),
      lcm: buildLcmEngine({ retrieval, conversationId: 42, timezone }) as never,
      sessionId: "session-1",
    });
    const result = await tool.execute("call-span", { pattern: "leaf", scope: "summaries" });

    const text = (result.content[0] as { text: string }).text;
    const span = `${formatTimestamp(spanStart, timezone)} to ${formatTimestamp(spanEnd, timezone)}`;
    expect(text).toContain(`[conv=42 sum_leaf_span] (leaf, ${span}): leaf with a span`);
    expect(text).toContain(`[conv=42 sum_condensed_span] (condensed, ${span}): condensed with a span`);
    expect(text).toContain(
      `[conv=42 sum_point] (leaf, ${formatTimestamp(pointTime, timezone)}): leaf at one moment`,
    );
    expect(text).toContain(
      `[conv=42 sum_unknown] (leaf, written ${formatTimestamp(writtenAt, timezone)}): leaf without a recorded span`,
    );

    const details = result.details as { summaries?: Array<Record<string, unknown>> };
    expect(details.summaries).toEqual([
      expect.objectContaining({
        summaryId: "sum_leaf_span",
        createdAt: spanEnd.toISOString(),
        earliestAt: spanStart.toISOString(),
        latestAt: spanEnd.toISOString(),
      }),
      expect.objectContaining({
        summaryId: "sum_condensed_span",
        earliestAt: spanStart.toISOString(),
        latestAt: spanEnd.toISOString(),
      }),
      expect.objectContaining({
        summaryId: "sum_point",
        earliestAt: pointTime.toISOString(),
        latestAt: pointTime.toISOString(),
      }),
      expect.objectContaining({
        summaryId: "sum_unknown",
        createdAt: writtenAt.toISOString(),
        earliestAt: null,
        latestAt: null,
      }),
    ]);
  });

  it("lcm_grep forwards full-text sort mode and reports it in output", async () => {
    const retrieval = {
      grep: vi.fn(async () => ({
        messages: [],
        summaries: [],
        totalMatches: 0,
      })),
      expand: vi.fn(),
      describe: vi.fn(),
    };

    const tool = createLcmGrepTool({
      deps: makeDeps(),
      lcm: buildLcmEngine({ retrieval, conversationId: 42 }) as never,
      sessionId: "session-1",
    });
    const result = await tool.execute("call-sort", {
      pattern: '"error handling" retries',
      mode: "full_text",
      sort: "relevance",
    });

    expect(retrieval.grep).toHaveBeenCalledWith(
      expect.objectContaining({
        conversationId: 42,
        mode: "full_text",
        sort: "relevance",
      }),
    );
    const text = (result.content[0] as { text: string }).text;
    expect(text).toContain("**Mode:** full_text | **Scope:** both | **Sort:** relevance");
  });

  it("lcm_grep reports the bounded file scan contract for scope=files", async () => {
    const retrieval = {
      grep: vi.fn(async () => ({
        messages: [],
        summaries: [],
        files: [
          {
            fileId: "file_abc123",
            conversationId: 42,
            fileName: "large.log",
            matchedText: "NEEDLE",
            lineNumber: 12,
            byteOffset: 345,
            snippet: "before NEEDLE after",
            scannedBytes: 512_000,
            scanByteLimit: 512_000,
            scanTruncated: true,
            createdAt: new Date("2026-01-02T00:00:00.000Z"),
          },
        ],
        totalMatches: 1,
      })),
      expand: vi.fn(),
      describe: vi.fn(),
    };

    const tool = createLcmGrepTool({
      deps: makeDeps(),
      lcm: buildLcmEngine({ retrieval, conversationId: 42 }) as never,
      sessionId: "session-1",
    });
    const result = await tool.execute("call-files", {
      pattern: "NEEDLE",
      scope: "files",
      fileIds: ["file_abc123"],
    });

    expect(retrieval.grep).toHaveBeenCalledWith(
      expect.objectContaining({
        scope: "files",
        fileIds: ["file_abc123"],
      }),
    );
    const text = (result.content[0] as { text: string }).text;
    expect(text).toContain("**File scan:** first 512,000 bytes per file");
    expect(text).toContain("matches beyond that prefix are not searched");
    expect(text).toContain("file scan truncated");
    expect(result.details).toMatchObject({
      fileCount: 1,
      fileScanByteLimit: 512_000,
    });
  });

  it("lcm_describe rejects inverted file line ranges before retrieval", async () => {
    const retrieval = {
      grep: vi.fn(),
      expand: vi.fn(),
      describe: vi.fn(),
    };

    const tool = createLcmDescribeTool({
      deps: makeDeps(),
      lcm: buildLcmEngine({ retrieval, conversationId: 42 }) as never,
      sessionId: "session-1",
    });
    const result = await tool.execute("call-describe-range", {
      id: "file_abc123",
      expandFile: true,
      startLine: 20,
      endLine: 10,
    });

    expect(retrieval.describe).not.toHaveBeenCalled();
    expect((result.details as { error?: string }).error).toContain(
      "`endLine` must be greater than or equal to `startLine`",
    );
  });

  it("lcm_describe extracts file_xxx from a full [LCM Tool Output: ...] reference string", async () => {
    const retrieval = {
      grep: vi.fn(),
      expand: vi.fn(),
      describe: vi.fn(async () => ({
        id: "file_abc123",
        type: "file" as const,
        file: {
          conversationId: 42,
          fileName: "large.log",
          mimeType: "text/plain",
          byteSize: 1234,
          lineCount: 56,
          createdAt: new Date("2026-01-01T00:00:00.000Z"),
        },
      })),
    };

    const tool = createLcmDescribeTool({
      deps: makeDeps(),
      lcm: buildLcmEngine({ retrieval, conversationId: 42 }) as never,
      sessionId: "session-1",
    });
    const result = await tool.execute("call-describe-reference", {
      id: formatToolOutputReference({
        fileId: "file_abc123",
        toolName: "read_file",
        byteSize: 1234,
        summary: "Relevant lines from the requested file.",
      }),
    });

    expect(retrieval.describe).toHaveBeenCalledWith(
      "file_abc123",
      expect.any(Object),
    );
    expect((result.content[0] as { text: string }).text).toContain("LCM File: file_abc123");
  });

  it("lcm_grep resolves conversation scope via sessionKey continuity", async () => {
    const retrieval = {
      grep: vi.fn(async () => ({
        messages: [],
        summaries: [],
        totalMatches: 0,
      })),
      expand: vi.fn(),
      describe: vi.fn(),
    };

    const tool = createLcmGrepTool({
      deps: makeDeps(),
      lcm: buildLcmEngine({ retrieval, conversationIdBySessionKey: 42 }) as never,
      sessionKey: "agent:main:main",
    });
    await tool.execute("call-2b", { pattern: "deployment" });

    expect(retrieval.grep).toHaveBeenCalledWith(
      expect.objectContaining({
        conversationId: 42,
        conversationIds: [42],
      }),
    );
  });

  it("lcm_grep prefers the active runtime generation for the same sessionKey", async () => {
    const retrieval = {
      grep: vi.fn(async (input: { conversationIds?: number[] }) => {
        const found = input.conversationIds?.includes(1987) === true;
        return {
          messages: found
            ? [{
                messageId: 987,
                conversationId: 1987,
                role: "assistant",
                snippet: "SMOKE_OK",
                createdAt: new Date("2026-07-11T13:19:00.000Z"),
                rank: 0,
              }]
            : [],
          summaries: [],
          totalMatches: found ? 1 : 0,
        };
      }),
      expand: vi.fn(),
      describe: vi.fn(),
    };

    const deps = makeDeps();
    const tool = createLcmGrepTool({
      deps,
      lcm: buildLcmEngine({
        retrieval,
        conversationId: 1987,
        conversationSessionKey: "agent:main:telegram:default:direct:stale-chat",
        conversationIdBySessionKey: 1884,
        conversationFamilyIdsByRoot: {
          1884: [1884],
          1987: [1987, 1986],
        },
      }) as never,
      sessionId: "02b94cf7-f5bd-49d2-8883-90d7a92cfc8f",
      sessionKey: "agent:main:telegram:default:direct:stale-chat",
    });
    const result = await tool.execute("call-stale-key", { pattern: "SMOKE_OK" });

    expect(retrieval.grep).toHaveBeenCalledWith(
      expect.objectContaining({
        conversationId: 1987,
        conversationIds: [1987, 1986],
      }),
    );
    expect((result.content[0] as { text: string }).text).toContain("SMOKE_OK");
    expect(deps.log.warn).toHaveBeenCalledWith(
      expect.stringContaining(
        "requestedSessionKey=agent:main:telegram:default:direct:stale-chat resolvedConversation=1884",
      ),
    );
    expect(deps.log.warn).toHaveBeenCalledWith(
      expect.stringContaining(
        "alternativeConversation=1987 alternativeSessionKey=agent:main:telegram:default:direct:stale-chat alternativeActive=true",
      ),
    );
  });

  it("lcm_grep does not reuse a stale cron key when the active runtime has no sessionKey", async () => {
    const retrieval = {
      grep: vi.fn(async () => ({
        messages: [],
        summaries: [],
        totalMatches: 0,
      })),
      expand: vi.fn(),
      describe: vi.fn(),
    };

    const tool = createLcmGrepTool({
      deps: makeDeps(),
      lcm: buildLcmEngine({
        retrieval,
        conversationId: 1987,
        conversationSessionKey: null,
        conversationIdBySessionKey: 1884,
        conversationFamilyIdsByRoot: {
          1884: [1884],
          1987: [1987, 1986],
        },
      }) as never,
      sessionId: "active-runtime-session",
      sessionKey: "agent:main:cron:stale-run",
    });
    await tool.execute("call-null-runtime-key", { pattern: "SMOKE_OK" });

    expect(retrieval.grep).toHaveBeenCalledWith(
      expect.objectContaining({
        conversationId: 1987,
        conversationIds: [1987, 1986],
      }),
    );
  });

  it("lcm_grep does not warn when runtime and tool identities resolve to one conversation", async () => {
    const retrieval = {
      grep: vi.fn(async () => ({
        messages: [],
        summaries: [],
        totalMatches: 0,
      })),
      expand: vi.fn(),
      describe: vi.fn(),
    };

    const deps = makeDeps();
    const tool = createLcmGrepTool({
      deps,
      lcm: buildLcmEngine({
        retrieval,
        conversationId: 42,
        conversationIdBySessionKey: 42,
      }) as never,
      sessionId: "runtime-session-42",
      sessionKey: "agent:main:main",
    });
    await tool.execute("call-same-conversation", { pattern: "deployment" });

    expect(retrieval.grep).toHaveBeenCalledWith(
      expect.objectContaining({
        conversationId: 42,
        conversationIds: [42],
      }),
    );
    expect(deps.log.warn).not.toHaveBeenCalled();
  });

  it("lcm_grep searches across a resolved session family", async () => {
    const retrieval = {
      grep: vi.fn(async () => ({
        messages: [],
        summaries: [],
        totalMatches: 0,
      })),
      expand: vi.fn(),
      describe: vi.fn(),
    };

    const tool = createLcmGrepTool({
      deps: makeDeps(),
      lcm: buildLcmEngine({
        retrieval,
        conversationIdBySessionKey: 42,
        conversationFamilyIds: [42, 21, 7],
      }) as never,
      sessionKey: "agent:main:main",
    });
    const result = await tool.execute("call-family", { pattern: "deployment" });

    expect(retrieval.grep).toHaveBeenCalledWith(
      expect.objectContaining({
        conversationId: 42,
        conversationIds: [42, 21, 7],
      }),
    );
    const text = (result.content[0] as { text: string }).text;
    expect(text).toContain("session family rooted at 42 (3 segments)");
  });

  it("supports grep-to-describe recovery for compacted summary matches", async () => {
    const summaryId = "sum_crabpot_lcm_fact";
    const createdAt = new Date("2026-01-02T00:00:00.000Z");
    const summaryContent =
      "Release-gate summary preserved CRABPOT_LCM_FACT is blue-lantern-42 after rotate.";
    const retrieval = {
      grep: vi.fn(async () => ({
        messages: [],
        summaries: [
          {
            summaryId,
            conversationId: 42,
            kind: "leaf",
            snippet: summaryContent,
            createdAt,
          },
        ],
        totalMatches: 1,
      })),
      expand: vi.fn(),
      describe: vi.fn(async () => ({
        id: summaryId,
        type: "summary",
        summary: {
          conversationId: 42,
          kind: "leaf",
          content: summaryContent,
          depth: 0,
          tokenCount: 16,
          descendantCount: 0,
          descendantTokenCount: 0,
          sourceMessageTokenCount: 16,
          fileIds: [],
          parentIds: [],
          childIds: [],
          messageIds: [],
          earliestAt: createdAt,
          latestAt: createdAt,
          subtree: [
            {
              summaryId,
              parentSummaryId: null,
              depthFromRoot: 0,
              kind: "leaf",
              depth: 0,
              tokenCount: 16,
              descendantCount: 0,
              descendantTokenCount: 0,
              sourceMessageTokenCount: 16,
              earliestAt: createdAt,
              latestAt: createdAt,
              childCount: 0,
              path: "",
            },
          ],
          createdAt,
        },
      })),
    };
    const lcm = buildLcmEngine({ retrieval, conversationId: 42 }) as never;
    const deps = makeDeps();

    const grepTool = createLcmGrepTool({
      deps,
      lcm,
      sessionId: "session-1",
    });
    const grepResult = await grepTool.execute("call-grep-summary", {
      pattern: "CRABPOT_LCM_FACT",
      scope: "summaries",
      mode: "full_text",
    });
    const grepText = (grepResult.content[0] as { text: string }).text;
    const matchedSummaryId = grepText.match(/\bsum_[a-z0-9_]+\b/)?.[0];

    expect(matchedSummaryId).toBe(summaryId);
    expect(grepText).toContain("CRABPOT_LCM_FACT is blue-lantern-42");

    const describeTool = createLcmDescribeTool({
      deps,
      lcm,
      sessionId: "session-1",
    });
    const describeResult = await describeTool.execute("call-describe-summary", {
      id: matchedSummaryId,
    });

    expect(retrieval.describe).toHaveBeenCalledWith(
      summaryId,
      expect.objectContaining({
        expandFile: false,
      }),
    );
    const describeText = (describeResult.content[0] as { text: string }).text;
    expect(describeText).toContain(`LCM_SUMMARY ${summaryId}`);
    expect(describeText).toContain("manifest");
    expect(describeText).toContain("CRABPOT_LCM_FACT is blue-lantern-42");
    expect(JSON.stringify(describeResult.details)).not.toContain(summaryContent);
  });

  it("lcm_grep keeps isolated cron sessionKey scope on the active run", async () => {
    const retrieval = {
      grep: vi.fn(async () => ({
        messages: [],
        summaries: [],
        totalMatches: 0,
      })),
      expand: vi.fn(),
      describe: vi.fn(),
    };

    const tool = createLcmGrepTool({
      deps: makeDeps(),
      lcm: buildLcmEngine({
        retrieval,
        conversationIdBySessionKey: 42,
        conversationFamilyIds: [42, 21, 7],
      }) as never,
      sessionKey: "agent:main:cron:nightly:run:run-123",
    });
    const result = await tool.execute("call-cron-family", { pattern: "deployment" });

    expect(retrieval.grep).toHaveBeenCalledWith(
      expect.objectContaining({
        conversationId: 42,
        conversationIds: [42],
      }),
    );
    const text = (result.content[0] as { text: string }).text;
    expect(text).toContain("**Conversation scope:** 42");
    expect(text).not.toContain("session family rooted at 42");
  });

  it("lcm_grep rejects allConversations from a sub-agent without a delegated grant", async () => {
    const retrieval = {
      grep: vi.fn(async () => ({
        messages: [],
        summaries: [],
        totalMatches: 0,
      })),
      expand: vi.fn(),
      describe: vi.fn(),
    };

    const tool = createLcmGrepTool({
      deps: makeDeps(),
      lcm: buildLcmEngine({ retrieval }) as never,
      sessionKey: "agent:main:subagent:session-1",
    });
    const result = await tool.execute("call-subagent-all", {
      pattern: "private",
      allConversations: true,
    });

    expect(retrieval.grep).not.toHaveBeenCalled();
    expect((result.details as { error?: string }).error).toContain(
      "Delegated LCM retrieval requires a valid grant",
    );
  });

  it("lcm_grep rejects allConversations when a sub-agent key is passed as sessionId", async () => {
    const retrieval = {
      grep: vi.fn(async () => ({
        messages: [],
        summaries: [],
        totalMatches: 0,
      })),
      expand: vi.fn(),
      describe: vi.fn(),
    };

    const tool = createLcmGrepTool({
      deps: makeDeps(),
      lcm: buildLcmEngine({ retrieval }) as never,
      sessionId: "agent:main:subagent:session-1",
    });
    const result = await tool.execute("call-subagent-session-id-all", {
      pattern: "private",
      allConversations: true,
    });

    expect(retrieval.grep).not.toHaveBeenCalled();
    expect((result.details as { error?: string }).error).toContain(
      "Delegated LCM retrieval requires a valid grant",
    );
  });

  it("lcm_grep scopes delegated allConversations to the granted conversation IDs", async () => {
    const retrieval = {
      grep: vi.fn(async (request: { conversationIds?: number[] }) => {
        const scoped = request.conversationIds?.includes(42);
        return {
          messages: [],
          summaries: scoped
            ? [
                {
                  summaryId: "sum_allowed",
                  conversationId: 42,
                  kind: "leaf",
                  snippet: "allowed summary",
                  createdAt: new Date("2026-01-02T00:00:00.000Z"),
                },
              ]
            : [
                {
                  summaryId: "sum_foreign",
                  conversationId: 99,
                  kind: "leaf",
                  snippet: "foreign summary",
                  createdAt: new Date("2026-01-02T00:00:00.000Z"),
                },
              ],
          totalMatches: 1,
        };
      }),
      expand: vi.fn(),
      describe: vi.fn(),
    };

    await createDelegatedExpansionGrant({
      delegatedSessionKey: "agent:main:subagent:session-1",
      issuerSessionId: "main",
      allowedConversationIds: [42],
      tokenCap: 120,
    });

    const tool = createLcmGrepTool({
      deps: makeDeps(),
      lcm: buildLcmEngine({ retrieval }) as never,
      sessionKey: "agent:main:subagent:session-1",
    });
    const result = await tool.execute("call-subagent-granted-all", {
      pattern: "summary",
      allConversations: true,
    });

    expect(retrieval.grep).toHaveBeenCalledWith(
      expect.objectContaining({
        conversationId: 42,
        conversationIds: [42],
      }),
    );
    const text = (result.content[0] as { text: string }).text;
    expect(text).toContain("allowed summary");
    expect(text).not.toContain("foreign summary");
  });

  it("lcm_describe lets a delegated session retrieve a file from its own active conversation", async () => {
    const delegatedSessionKey = "agent:main:subagent:session-1";
    const retrieval = {
      grep: vi.fn(),
      expand: vi.fn(),
      describe: vi.fn(async () => ({
        id: "file_own_output",
        type: "file" as const,
        file: {
          conversationId: 35,
          fileName: "SKILL.md",
          mimeType: "text/markdown",
          byteSize: 80_457,
          lineCount: 1_077,
          content: "delegated session instructions",
          contentTruncated: false,
          createdAt: new Date("2026-01-02T00:00:00.000Z"),
        },
      })),
    };

    await createDelegatedExpansionGrant({
      delegatedSessionKey,
      issuerSessionId: "main",
      allowedConversationIds: [42],
      tokenCap: 120,
    });

    const tool = createLcmDescribeTool({
      deps: makeDeps(),
      lcm: buildLcmEngine({
        retrieval,
        conversationIdBySessionKey: 35,
      }) as never,
      sessionKey: delegatedSessionKey,
    });
    const result = await tool.execute("call-subagent-own-file", {
      id: "file_own_output",
      expandFile: true,
    });

    expect(retrieval.describe).toHaveBeenCalledWith(
      "file_own_output",
      expect.objectContaining({ expandFile: true }),
    );
    const text = (result.content[0] as { text: string }).text;
    expect(text).toContain("LCM File: file_own_output");
    expect(text).toContain("delegated session instructions");
    expect(JSON.stringify(result.details)).not.toContain("outside delegated conversation scope");
  });

  it("lcm_grep rejects explicit foreign conversationId outside a delegated grant", async () => {
    const retrieval = {
      grep: vi.fn(async () => ({
        messages: [],
        summaries: [],
        totalMatches: 0,
      })),
      expand: vi.fn(),
      describe: vi.fn(),
    };

    await createDelegatedExpansionGrant({
      delegatedSessionKey: "agent:main:subagent:session-1",
      issuerSessionId: "main",
      allowedConversationIds: [42],
      tokenCap: 120,
    });

    const tool = createLcmGrepTool({
      deps: makeDeps(),
      lcm: buildLcmEngine({ retrieval }) as never,
      sessionKey: "agent:main:subagent:session-1",
    });
    const result = await tool.execute("call-subagent-foreign", {
      pattern: "private",
      conversationId: 99,
    });

    expect(retrieval.grep).not.toHaveBeenCalled();
    expect((result.details as { error?: string }).error).toContain(
      "outside delegated conversation scope",
    );
  });

  it("lcm_describe blocks cross-conversation lookup unless allConversations=true", async () => {
    const timezone = "America/Los_Angeles";
    const retrieval = {
      grep: vi.fn(),
      expand: vi.fn(),
      describe: vi.fn(async () => ({
        id: "sum_foreign",
        type: "summary",
        summary: {
          conversationId: 99,
          kind: "leaf",
          content: "foreign summary",
          depth: 0,
          tokenCount: 12,
          descendantCount: 0,
          descendantTokenCount: 0,
          sourceMessageTokenCount: 12,
          fileIds: [],
          parentIds: [],
          childIds: [],
          messageIds: [],
          earliestAt: new Date("2026-01-01T00:00:00.000Z"),
          latestAt: new Date("2026-01-01T00:00:00.000Z"),
          subtree: [
            {
              summaryId: "sum_foreign",
              parentSummaryId: null,
              depthFromRoot: 0,
              kind: "leaf",
              depth: 0,
              tokenCount: 12,
              descendantCount: 0,
              descendantTokenCount: 0,
              sourceMessageTokenCount: 12,
              earliestAt: new Date("2026-01-01T00:00:00.000Z"),
              latestAt: new Date("2026-01-01T00:00:00.000Z"),
              childCount: 0,
              path: "",
            },
          ],
          createdAt: new Date("2026-01-01T00:00:00.000Z"),
        },
      })),
    };

    const tool = createLcmDescribeTool({
      deps: makeDeps(),
      lcm: buildLcmEngine({ retrieval, conversationId: 42, timezone }) as never,
      sessionId: "session-1",
    });
    const scoped = await tool.execute("call-3", { id: "sum_foreign" });
    expect((scoped.details as { error?: string }).error).toContain("Not found in this session scope");

    const cross = await tool.execute("call-4", {
      id: "sum_foreign",
      allConversations: true,
    });
    expect((cross.content[0] as { text: string }).text).toContain("meta conv=99");
    expect((cross.content[0] as { text: string }).text).toContain("manifest");
    expect((cross.content[0] as { text: string }).text).toContain(
      formatTimestamp(new Date("2026-01-01T00:00:00.000Z"), timezone),
    );
    expect(cross.details).toMatchObject({
      id: "sum_foreign",
      type: "summary",
      summary: {
        conversationId: 99,
        tokenCount: 12,
      },
      manifest: {
        tokenCap: 120,
      },
    });
    expect(JSON.stringify(cross.details)).not.toContain("foreign summary");
    expect(JSON.stringify(cross.details)).not.toContain("subtree");
  });

  it("lcm_describe rejects allConversations results outside a delegated grant", async () => {
    const retrieval = {
      grep: vi.fn(),
      expand: vi.fn(),
      describe: vi.fn(async () => ({
        id: "sum_foreign",
        type: "summary",
        summary: {
          conversationId: 99,
          kind: "leaf",
          content: "foreign summary",
          depth: 0,
          tokenCount: 12,
          descendantCount: 0,
          descendantTokenCount: 0,
          sourceMessageTokenCount: 12,
          fileIds: [],
          parentIds: [],
          childIds: [],
          messageIds: [],
          earliestAt: new Date("2026-01-01T00:00:00.000Z"),
          latestAt: new Date("2026-01-01T00:00:00.000Z"),
          subtree: [],
          createdAt: new Date("2026-01-01T00:00:00.000Z"),
        },
      })),
    };

    await createDelegatedExpansionGrant({
      delegatedSessionKey: "agent:main:subagent:session-1",
      issuerSessionId: "main",
      allowedConversationIds: [42],
      tokenCap: 120,
    });

    const tool = createLcmDescribeTool({
      deps: makeDeps(),
      lcm: buildLcmEngine({ retrieval }) as never,
      sessionKey: "agent:main:subagent:session-1",
    });
    const result = await tool.execute("call-subagent-describe-foreign", {
      id: "sum_foreign",
      allConversations: true,
    });

    expect((result.details as { error?: string }).error).toContain(
      "Not found in delegated conversation scope",
    );
    expect(JSON.stringify(result.details)).not.toContain("foreign summary");
  });
});
