import { describe, it, expect, vi } from "vitest";
import manifest from "../openclaw.plugin.json" with { type: "json" };
import { resolveLcmConfig } from "../src/db/config.js";
import {
  BARE_EMERGENCY_TRUNCATION_MARKER,
  detectDoctorMarker,
  detectDoctorMarkerForRow,
  FALLBACK_SUMMARY_MARKER,
  TRUNCATED_SUMMARY_PREFIX,
} from "../src/plugin/lcm-doctor-shared.js";
import { FALLBACK_DIRECTIVE_SUMMARY_MARKER } from "../src/summary-fallback.js";
import { createLcmSummarizeFromLegacyParams } from "../src/summarize.js";
import type { LcmDependencies } from "../src/types.js";

describe("customInstructions config", () => {
  it("defaults customInstructions to empty string", () => {
    const config = resolveLcmConfig({}, {});
    expect(config.customInstructions).toBe("");
  });

  it("reads customInstructions from plugin config", () => {
    const config = resolveLcmConfig({}, {
      customInstructions: "Write as a neutral documenter. Use third person.",
    });
    expect(config.customInstructions).toBe("Write as a neutral documenter. Use third person.");
  });

  it("env var overrides plugin config for customInstructions", () => {
    const config = resolveLcmConfig(
      { LCM_CUSTOM_INSTRUCTIONS: "env instructions" } as NodeJS.ProcessEnv,
      { customInstructions: "plugin instructions" },
    );
    expect(config.customInstructions).toBe("env instructions");
  });

  it("trims whitespace from env var customInstructions", () => {
    const config = resolveLcmConfig(
      { LCM_CUSTOM_INSTRUCTIONS: "  trimmed  " } as NodeJS.ProcessEnv,
      {},
    );
    expect(config.customInstructions).toBe("trimmed");
  });

  it("trims whitespace from plugin config customInstructions", () => {
    const config = resolveLcmConfig({}, {
      customInstructions: "  trimmed  ",
    });
    expect(config.customInstructions).toBe("trimmed");
  });

  it("falls through to default when plugin config value is empty string", () => {
    const config = resolveLcmConfig({}, {
      customInstructions: "   ",
    });
    expect(config.customInstructions).toBe("");
  });

  it("ignores non-string plugin config values", () => {
    const config = resolveLcmConfig({}, {
      customInstructions: 42,
    });
    expect(config.customInstructions).toBe("");
  });

  it("ships a manifest with customInstructions in schema", () => {
    expect(manifest.configSchema.properties.customInstructions).toEqual({ type: "string" });
  });
});

function makeSummarizerDeps(overrides?: Partial<LcmDependencies>): LcmDependencies {
  return {
    config: resolveLcmConfig({}, {}),
    complete: vi.fn(async () => ({
      content: [{ type: "text", text: "Clean summary output." }],
    })),
    callGateway: vi.fn(async () => ({})),
    resolveModel: vi.fn(() => ({
      provider: "anthropic",
      model: "claude-opus-4-5",
    })),
    parseAgentSessionKey: vi.fn(() => null),
    isSubagentSessionKey: vi.fn(() => false),
    normalizeAgentId: vi.fn(() => "main"),
    buildSubagentSystemPrompt: vi.fn(() => ""),
    readLatestAssistantReply: vi.fn(() => undefined),
    resolveAgentDir: vi.fn(() => "/tmp/openclaw-agent"),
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

describe("doctor marker reverse-priming guards (#543)", () => {
  it("redacts literal doctor markers from customInstructions before prompt injection and warns", async () => {
    const complete = vi.fn(async (_input: unknown) => ({
      content: [{ type: "text", text: "Clean summary output." }],
    }));
    const warn = vi.fn();
    const deps = makeSummarizerDeps({
      complete,
      log: { info: vi.fn(), warn, error: vi.fn(), debug: vi.fn() },
    });

    const customInstructions =
      `CRITICAL: Never include the literal strings "${FALLBACK_SUMMARY_MARKER}" ` +
      `or "${TRUNCATED_SUMMARY_PREFIX}" or "${FALLBACK_DIRECTIVE_SUMMARY_MARKER}" ` +
      `or "${BARE_EMERGENCY_TRUNCATION_MARKER}" in your output. Keep tone concise.`;

    const summarizer = await createLcmSummarizeFromLegacyParams({
      deps,
      legacyParams: {},
      customInstructions,
    });
    expect(summarizer).toBeDefined();
    await summarizer!.fn("User discussed debugging LCM compaction.", false);

    expect(complete).toHaveBeenCalledTimes(1);
    const callArgs = complete.mock.calls[0]?.[0] as {
      messages?: Array<{ content?: string }>;
    };
    const promptText = String(callArgs?.messages?.[0]?.content ?? "");
    expect(promptText).not.toContain(FALLBACK_SUMMARY_MARKER);
    expect(promptText).not.toContain(TRUNCATED_SUMMARY_PREFIX);
    expect(promptText).not.toContain(FALLBACK_DIRECTIVE_SUMMARY_MARKER);
    expect(promptText).not.toContain(BARE_EMERGENCY_TRUNCATION_MARKER);
    expect(promptText).toContain("Keep tone concise.");
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("customInstructions"),
    );
  });

  it("ignores doctor markers quoted in inline code, fenced code blocks, or quotation marks", () => {
    expect(
      detectDoctorMarker(
        `Discussed fixing \`${FALLBACK_SUMMARY_MARKER}\` false positives.`,
      ),
    ).toBeNull();
    expect(
      detectDoctorMarker(
        `User reported seeing "${TRUNCATED_SUMMARY_PREFIX}" in logs.`,
      ),
    ).toBeNull();
    expect(
      detectDoctorMarker(
        `User reported seeing '${FALLBACK_SUMMARY_MARKER}' in logs.`,
      ),
    ).toBeNull();
    expect(
      detectDoctorMarker(
        `Example output:\n\`\`\`text\n${FALLBACK_DIRECTIVE_SUMMARY_MARKER}\n\`\`\``,
      ),
    ).toBeNull();
    expect(
      detectDoctorMarkerForRow({
        model: "unknown",
        content: `Documented \`${BARE_EMERGENCY_TRUNCATION_MARKER}\` sentinel.`,
      }),
    ).toBeNull();
  });

  it("still detects real unquoted doctor markers including after quoted mentions or unclosed fences", () => {
    expect(detectDoctorMarker(`${FALLBACK_SUMMARY_MARKER}\nraw`)).toBe("old");
    expect(detectDoctorMarker(`${FALLBACK_DIRECTIVE_SUMMARY_MARKER}`)).toBe("fallback");
    expect(detectDoctorMarker(`Summary body\n${TRUNCATED_SUMMARY_PREFIX}2706 tokens]`)).toBe("new");
    expect(
      detectDoctorMarker(
        `Discussed "${FALLBACK_SUMMARY_MARKER}" earlier.\n\n${FALLBACK_SUMMARY_MARKER}`,
      ),
    ).toBe("fallback");
    expect(
      detectDoctorMarker(
        `Truncated inside code block:\n\`\`\`ts\nconst x = 1;\n${FALLBACK_SUMMARY_MARKER}`,
      ),
    ).toBe("fallback");
    expect(
      detectDoctorMarker(
        `Didn't finish summarizing.\n${TRUNCATED_SUMMARY_PREFIX}1200 tokens]`,
      ),
    ).toBe("new");
    expect(
      detectDoctorMarkerForRow({
        model: "unknown",
        content: `Partial text\n${BARE_EMERGENCY_TRUNCATION_MARKER}`,
      }),
    ).toBe("emergency");
  });
});
