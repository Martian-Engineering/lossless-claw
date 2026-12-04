import { describe, expect, it } from "vitest";

import { createLcmSummarizeFromLegacyParams } from "../src/summarize.js";

function createDeps(overrides: Partial<Record<string, unknown>> = {}) {
  const calls: Array<Record<string, unknown>> = [];
  const deps = {
    config: {
      leafTargetTokens: 128,
      condensedTargetTokens: 128,
    },
    complete: async (params: Record<string, unknown>) => {
      calls.push(params);
      return {
        content: [{ type: "text", text: "Short summary" }],
      };
    },
    callGateway: async () => ({}),
    resolveModel: (modelRef?: string, providerHint?: string) => ({
      provider: providerHint?.trim() || "openrouter",
      model: modelRef?.trim() || "minimax/minimax-m2.7",
    }),
    parseAgentSessionKey: () => null,
    isSubagentSessionKey: () => false,
    normalizeAgentId: (id?: string) => id ?? "main",
    buildSubagentSystemPrompt: () => "",
    readLatestAssistantReply: () => undefined,
    resolveAgentDir: () => "/tmp/lcm-test",
    agentLaneSubagent: "subagent",
    log: {
      info: () => {},
      warn: () => {},
      error: () => {},
      debug: () => {},
    },
    ...overrides,
  };

  return {
    deps,
    calls,
  };
}

describe("createLcmSummarizeFromLegacyParams", () => {
  it("requests a low default reasoning budget for the initial summarizer call", async () => {
    const { deps, calls } = createDeps();
    const summarizer = await createLcmSummarizeFromLegacyParams({
      deps: deps as never,
      legacyParams: {
        provider: "openrouter",
        model: "minimax/minimax-m2.7",
        config: {},
      },
    });

    expect(summarizer).toBeDefined();
    const summary = await summarizer!.fn("Summarize this conversation.");

    expect(summary).toBe("Short summary");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.reasoning).toBeUndefined();
    expect(calls[0]?.reasoningIfSupported).toBe("low");
  });

  it("keeps the explicit low retry reasoning while preserving the same supported-model default", async () => {
    const { deps, calls } = createDeps({
      complete: async (params: Record<string, unknown>) => {
        calls.push(params);
        if (calls.length === 1) {
          return { content: [] };
        }
        return { content: [{ type: "text", text: "Recovered summary" }] };
      },
    });

    const summarizer = await createLcmSummarizeFromLegacyParams({
      deps: deps as never,
      legacyParams: {
        provider: "openrouter",
        model: "minimax/minimax-m2.7",
        config: {},
      },
    });

    expect(summarizer).toBeDefined();
    const summary = await summarizer!.fn("Summarize this conversation.");

    expect(summary).toBe("Recovered summary");
    expect(calls).toHaveLength(2);
    expect(calls[0]?.reasoning).toBeUndefined();
    expect(calls[0]?.reasoningIfSupported).toBe("low");
    expect(calls[1]?.reasoning).toBe("low");
    expect(calls[1]?.reasoningIfSupported).toBe("low");
  });

  it("sends an explicit off effort on both calls when summary thinking is disabled (#1160)", async () => {
    const { deps, calls } = createDeps({
      config: {
        leafTargetTokens: 128,
        condensedTargetTokens: 128,
        enableSummaryThinking: false,
      },
      complete: async (params: Record<string, unknown>) => {
        calls.push(params);
        if (calls.length === 1) {
          return { content: [] };
        }
        return { content: [{ type: "text", text: "Recovered summary" }] };
      },
    });

    const summarizer = await createLcmSummarizeFromLegacyParams({
      deps: deps as never,
      legacyParams: {
        provider: "openrouter",
        model: "minimax/minimax-m2.7",
        config: {},
      },
    });

    expect(summarizer).toBeDefined();
    const summary = await summarizer!.fn("Summarize this conversation.");

    expect(summary).toBe("Recovered summary");
    expect(calls).toHaveLength(2);
    expect(calls[0]?.reasoning).toBeUndefined();
    expect(calls[0]?.reasoningIfSupported).toBe("off");
    expect(calls[1]?.reasoning).toBe("off");
    expect(calls[1]?.reasoningIfSupported).toBe("off");
  });

  it("still sends no effort to Ollama when summary thinking is disabled (#944)", async () => {
    const { deps, calls } = createDeps({
      config: {
        leafTargetTokens: 128,
        condensedTargetTokens: 128,
        enableSummaryThinking: false,
      },
      complete: async (params: Record<string, unknown>) => {
        calls.push(params);
        if (calls.length === 1) {
          return { content: [] };
        }
        return { content: [{ type: "text", text: "Recovered summary" }] };
      },
    });

    const summarizer = await createLcmSummarizeFromLegacyParams({
      deps: deps as never,
      legacyParams: {
        provider: "ollama",
        model: "qwen3:8b",
        config: {},
      },
    });

    expect(summarizer).toBeDefined();
    const summary = await summarizer!.fn("Summarize this conversation.");

    expect(summary).toBe("Recovered summary");
    expect(calls).toHaveLength(2);
    for (const call of calls) {
      expect(call.reasoning).toBeUndefined();
      expect(call.reasoningIfSupported).toBeUndefined();
    }
  });
});
