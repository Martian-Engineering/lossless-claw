import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OpenClawPluginApi } from "../src/openclaw-bridge.js";
import type { LcmContextEngine } from "../src/engine.js";
import { seedBacklogContext } from "./helpers.js";
import { MAX_PENDING_NODE_RETRIES } from "../src/store/pending-summary-store.js";
import lcmPlugin from "../index.js";
import { closeLcmConnection } from "../src/db/connection.js";
import type { CompletionResult, RuntimeCompactionDelegateFn } from "../src/types.js";

type RegisteredEngineFactory = (() => unknown) | undefined;

const RELOAD_ADMISSION_MESSAGE =
  "Model runtime replacement is in progress; admitted plugin work cannot wait for the reload. Retry after the plugin reload completes.";
const RETIRED_INVENTORY_MESSAGE = "Plugin inventory has retired; begin a new plugin operation.";
/** OpenClaw aborts deferred maintenance (and its model calls) when a foreground turn needs the session. */
const HOST_ABORT_MESSAGE = "Session maintenance yielded to a foreground turn";
/** Bridge message for a host that resolves a canceled request with stopReason "aborted". */
const HOST_ABORTED_RESULT_MESSAGE = "runtime.llm.complete was aborted by the host";
/** A lifecycle refusal only recognizable by OpenClaw's stable error code. */
const CODED_LIFECYCLE_MESSAGE = "Plugin runtime is restarting.";

/** Mirrors OpenClaw's PreparedModelRuntimeOwnerNotPublishedError: plain Error name plus admissionBlocked. */
class HostAdmissionBlockedError extends Error {
  readonly admissionBlocked: boolean;
  constructor(message: string, options?: ErrorOptions & { admissionBlocked?: boolean }) {
    super(message, options);
    this.admissionBlocked = options?.admissionBlocked === true;
  }
}

/** Mirrors OpenClaw's coded runtime.llm.complete error for hosts that publish lifecycle codes. */
function codedHostError(code: string, message: string, cause?: unknown): Error {
  return Object.assign(new Error(message, cause === undefined ? undefined : { cause }), {
    name: "LlmCompleteError",
    code,
  });
}

/** Mirrors OpenClaw's createAbortError: a plain Error renamed to AbortError. */
function hostAbortError(message = HOST_ABORT_MESSAGE, options?: ErrorOptions): Error {
  return Object.assign(new Error(message, options), { name: "AbortError" });
}

function hostRejection(message: string): Error {
  if (message === HOST_ABORT_MESSAGE) return hostAbortError();
  if (message === CODED_LIFECYCLE_MESSAGE) return codedHostError("LLM_RUNTIME_LIFECYCLE", message);
  return message === RELOAD_ADMISSION_MESSAGE
    ? new HostAdmissionBlockedError(message, { admissionBlocked: true })
    : new Error(message);
}
/** Host outcome for a lifecycle case: a canceled in-flight request resolves empty with stopReason "aborted". */
async function hostLifecycleOutcome(message: string): Promise<{ text: string; stopReason: string }> {
  if (message === HOST_ABORTED_RESULT_MESSAGE) return { text: "", stopReason: "aborted" };
  throw hostRejection(message);
}
type RuntimeLlmComplete = ReturnType<typeof vi.fn>;

function buildApi(params?: {
  runtimeLlmComplete?: RuntimeLlmComplete;
  pluginConfig?: Record<string, unknown>;
}): {
  api: OpenClawPluginApi;
  getFactory: () => RegisteredEngineFactory;
  dbPath: string;
} {
  let factory: RegisteredEngineFactory;
  const dbPath = join(tmpdir(), `lossless-claw-${Date.now()}-${Math.random().toString(16)}.db`);
  const runtime: Record<string, unknown> = {
    subagent: {
      run: vi.fn(),
      waitForRun: vi.fn(),
      getSessionMessages: vi.fn(),
      deleteSession: vi.fn(),
    },
    config: {
      loadConfig: vi.fn(() => ({})),
    },
    channel: {
      session: {
        resolveStorePath: vi.fn(() => "/tmp/nonexistent-session-store.json"),
      },
    },
  };
  if (params?.runtimeLlmComplete) {
    runtime.llm = {
      complete: params.runtimeLlmComplete,
    };
  }

  const api = {
    id: "lossless-claw",
    name: "Lossless Context Management",
    source: "/tmp/lossless-claw",
    config: {},
    pluginConfig: {
      enabled: true,
      dbPath,
      ...(params?.pluginConfig ?? {}),
    },
    runtime,
    logger: {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
    },
    registerContextEngine: vi.fn((_id: string, nextFactory: () => unknown) => {
      factory = nextFactory;
    }),
    registerTool: vi.fn(),
    registerHook: vi.fn(),
    registerHttpHandler: vi.fn(),
    registerHttpRoute: vi.fn(),
    registerChannel: vi.fn(),
    registerGatewayMethod: vi.fn(),
    registerCli: vi.fn(),
    registerService: vi.fn(),
    registerProvider: vi.fn(),
    registerCommand: vi.fn(),
    resolvePath: vi.fn(() => "/tmp/fake-agent"),
    on: vi.fn(),
  } as unknown as OpenClawPluginApi;

  return {
    api,
    getFactory: () => factory,
    dbPath,
  };
}

function getRegisteredEngine(api: OpenClawPluginApi, getFactory: () => RegisteredEngineFactory) {
  lcmPlugin.register(api);
  const factory = getFactory();
  if (!factory) {
    throw new Error("Expected LCM engine factory to be registered.");
  }
  return factory() as {
    deps: {
      delegateCompactionToRuntime?: RuntimeCompactionDelegateFn;
      complete: (input: {
        provider?: string;
        model: string;
        runtimeModelOverride?: {
          configField: string;
          configPath: string;
          modelRef: string;
        };
        runtimeLlmComplete?: RuntimeLlmComplete;
        agentId?: string;
        authProfileId?: string;
        system?: string;
        messages: Array<{ role: string; content: unknown }>;
        maxTokens: number;
        temperature?: number;
        reasoning?: string;
        reasoningIfSupported?: string;
        signal?: AbortSignal;
      }) => Promise<CompletionResult>;
      resolveModel: (modelRef?: string, providerHint?: string) => {
        provider: string;
        model: string;
      };
    };
    config: { databasePath: string };
  };
}

describe("createLcmDependencies.complete runtime.llm bridge", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it("delegates model dispatch and auth to api.runtime.llm.complete without target-agent override", async () => {
    const runtimeLlmComplete = vi.fn(async () => ({
      text: "summary output",
      provider: "openai-codex",
      model: "gpt-5.4",
      agentId: "research-agent",
      usage: { totalTokens: 42 },
      audit: { caller: { kind: "plugin", id: "lossless-claw" } },
    }));
    const { api, getFactory, dbPath } = buildApi({ runtimeLlmComplete });
    const engine = getRegisteredEngine(api, getFactory);

    try {
      const result = await engine.deps.complete({
        provider: "openai-codex",
        model: "gpt-5.4",
        runtimeModelOverride: {
          configField: "summaryModel",
          configPath: "plugins.entries.lossless-claw.config.summaryModel",
          modelRef: "openai-codex/gpt-5.4",
        },
        agentId: "research-agent",
        system: "System summary policy.",
        messages: [{ role: "user", content: "Summarize this." }],
        maxTokens: 256,
        temperature: 0.2,
        authProfileId: "openai-codex:work",
        reasoningIfSupported: "low",
      });

      expect(runtimeLlmComplete).toHaveBeenCalledTimes(1);
      expect(runtimeLlmComplete).toHaveBeenCalledWith({
        messages: [{ role: "user", content: "Summarize this." }],
        model: "openai-codex/gpt-5.4",
        maxTokens: 256,
        temperature: 0.2,
        systemPrompt: "System summary policy.",
        purpose: "lossless-claw compaction summarization",
        authProfileId: "openai-codex:work",
        reasoning: "low",
      });
      expect(result).toMatchObject({
        content: [{ type: "text", text: "summary output" }],
        provider: "openai-codex",
        model: "gpt-5.4",
        agentId: "research-agent",
        request_api: "runtime.llm",
      });
    } finally {
      closeLcmConnection(dbPath);
    }
  });

  it.each([
    { reasoning: "high", reasoningIfSupported: "low", expected: "high" },
    { reasoning: " high ", reasoningIfSupported: " low ", expected: "high" },
    { reasoning: " ", reasoningIfSupported: " low ", expected: "low" },
    { reasoning: undefined, reasoningIfSupported: undefined, expected: undefined },
    { reasoning: " ", reasoningIfSupported: " ", expected: undefined },
  ])("forwards effective reasoning to the host: %j", async ({ reasoning, reasoningIfSupported, expected }) => {
    const runtimeLlmComplete = vi.fn(async (_request: unknown) => ({ text: "summary output" }));
    const { api, getFactory, dbPath } = buildApi({ runtimeLlmComplete });
    const engine = getRegisteredEngine(api, getFactory);

    try {
      await engine.deps.complete({
        model: "gpt-5.4",
        messages: [{ role: "user", content: "Summarize this." }],
        maxTokens: 256,
        reasoning,
        reasoningIfSupported,
      });

      expect(runtimeLlmComplete).toHaveBeenCalledTimes(1);
      const request = runtimeLlmComplete.mock.calls[0]?.[0];
      if (expected === undefined) {
        expect(request).not.toHaveProperty("reasoning");
      } else {
        expect(request).toHaveProperty("reasoning", expected);
      }
    } finally {
      closeLcmConnection(dbPath);
    }
  });

  it("keeps ignored-session compaction safe when the host SDK delegate is unavailable", async () => {
    const { api, getFactory, dbPath } = buildApi();
    const engine = getRegisteredEngine(api, getFactory);

    try {
      const result = await engine.deps.delegateCompactionToRuntime?.({
        sessionId: "runtime-ignored-session",
        sessionKey: "agent:main:cron:nightly",
        sessionFile: "/tmp/ignored.jsonl",
        tokenBudget: 4096,
      });

      expect(result).toEqual({
        ok: true,
        compacted: false,
        reason: "session excluded",
      });
    } finally {
      closeLcmConnection(dbPath);
    }
  });

  it("resolves configured fallback provider candidates instead of the primary summary model", async () => {
    const { api, getFactory, dbPath } = buildApi({
      pluginConfig: {
        summaryModel: "openai/gpt-5.5",
        fallbackProviders: [{ provider: "minimax", model: "MiniMax-M2.7" }],
      },
    });
    const engine = getRegisteredEngine(api, getFactory);

    try {
      expect(engine.deps.resolveModel("openai/gpt-5.5", "openai")).toEqual({
        provider: "openai",
        model: "gpt-5.5",
      });
      expect(engine.deps.resolveModel("minimax/MiniMax-M2.7", "minimax")).toEqual({
        provider: "minimax",
        model: "MiniMax-M2.7",
      });
    } finally {
      closeLcmConnection(dbPath);
    }
  });

  it("omits agentId for plugin-wide runtime llm even when deps.complete receives one", async () => {
    const runtimeLlmComplete = vi.fn(async () => ({
      text: "summary output",
      provider: "anthropic",
      model: "claude-sonnet-4-6",
      agentId: "main",
    }));
    const { api, getFactory, dbPath } = buildApi({ runtimeLlmComplete });
    const engine = getRegisteredEngine(api, getFactory);

    try {
      await engine.deps.complete({
        provider: "anthropic",
        model: "claude-sonnet-4-6",
        agentId: "research-agent",
        messages: [{ role: "user", content: "Summarize this." }],
        maxTokens: 256,
      });

      expect(runtimeLlmComplete).toHaveBeenCalledWith(
        expect.not.objectContaining({ agentId: expect.any(String) }),
      );
    } finally {
      closeLcmConnection(dbPath);
    }
  });

  it("prefers a context-engine runtime llm capability when supplied", async () => {
    const pluginRuntimeLlmComplete = vi.fn(async () => ({
      text: "plugin summary",
      provider: "anthropic",
      model: "claude-sonnet-4-6",
      agentId: "main",
    }));
    const boundRuntimeLlmComplete = vi.fn(async () => ({
      text: "bound summary",
      provider: "anthropic",
      model: "claude-sonnet-4-6",
      agentId: "research",
    }));
    const { api, getFactory, dbPath } = buildApi({ runtimeLlmComplete: pluginRuntimeLlmComplete });
    const engine = getRegisteredEngine(api, getFactory);

    try {
      const result = await engine.deps.complete({
        provider: "anthropic",
        model: "claude-sonnet-4-6",
        runtimeLlmComplete: boundRuntimeLlmComplete,
        agentId: "research",
        messages: [{ role: "user", content: "Summarize this." }],
        maxTokens: 256,
      });

      expect(boundRuntimeLlmComplete).toHaveBeenCalledTimes(1);
      expect(pluginRuntimeLlmComplete).not.toHaveBeenCalled();
      expect(boundRuntimeLlmComplete).toHaveBeenCalledWith(
        expect.objectContaining({ agentId: "research" }),
      );
      expect(result).toMatchObject({
        content: [{ type: "text", text: "bound summary" }],
        agentId: "research",
      });
    } finally {
      closeLcmConnection(dbPath);
    }
  });

  it("does not request a runtime model override for session/default candidates", async () => {
    const runtimeLlmComplete = vi.fn(async () => ({
      text: "summary output",
      provider: "anthropic",
      model: "claude-sonnet-4-6",
      agentId: "main",
    }));
    const { api, getFactory, dbPath } = buildApi({ runtimeLlmComplete });
    const engine = getRegisteredEngine(api, getFactory);

    try {
      await engine.deps.complete({
        provider: "anthropic",
        model: "claude-sonnet-4-6",
        messages: [{ role: "user", content: "Summarize this." }],
        maxTokens: 256,
      });

      expect(runtimeLlmComplete).toHaveBeenCalledWith(
        expect.not.objectContaining({
          model: expect.any(String),
        }),
      );
    } finally {
      closeLcmConnection(dbPath);
    }
  });

  it("returns an actionable Lossless error when runtime LLM denies a model override", async () => {
    const runtimeLlmComplete = vi.fn(async () => {
      throw new Error(
        'Plugin LLM completion model override "openai-codex/gpt-5.5" is not allowlisted for plugin "lossless-claw".',
      );
    });
    const { api, getFactory, dbPath } = buildApi({ runtimeLlmComplete });
    const engine = getRegisteredEngine(api, getFactory);

    try {
      const result = await engine.deps.complete({
        provider: "openai-codex",
        model: "gpt-5.5",
        runtimeModelOverride: {
          configField: "summaryModel",
          configPath: "plugins.entries.lossless-claw.config.summaryModel",
          modelRef: "openai-codex/gpt-5.5",
        },
        messages: [{ role: "user", content: "Summarize this." }],
        maxTokens: 256,
      });

      expect(result).toMatchObject({
        content: [],
        error: {
          kind: "runtime_llm_policy",
          code: "runtime_llm_model_override_denied",
          configField: "summaryModel",
          configPath: "plugins.entries.lossless-claw.config.summaryModel",
          modelRef: "openai-codex/gpt-5.5",
          message: expect.stringContaining("openclaw doctor --fix"),
        },
      });
      expect(String(result.error?.message)).toContain('"allowedModels": [');
      expect(String(result.error?.message)).toContain('"openai-codex/gpt-5.5"');
    } finally {
      closeLcmConnection(dbPath);
    }
  });

  it.each([
    "Async work scope is closed",
    "Plugin inventory has retired; begin a new plugin operation.",
    RELOAD_ADMISSION_MESSAGE,
  ])("classifies host lifecycle rejection separately from provider failures: %s", async (message) => {
    const runtimeLlmComplete = vi.fn().mockRejectedValue(hostRejection(message));
    const { api, getFactory, dbPath } = buildApi({ runtimeLlmComplete });
    try {
      const engine = getRegisteredEngine(api, getFactory);
      const result = await engine.deps.complete({ model: "test", messages: [], maxTokens: 100 });
      expect(result.error).toEqual({ kind: "runtime_lifecycle", message });
    } finally {
      closeLcmConnection(dbPath);
    }
  });

  it.each([
    {
      name: "admissionBlocked host error",
      error: () => new HostAdmissionBlockedError(RELOAD_ADMISSION_MESSAGE, { admissionBlocked: true }),
    },
    { name: "serialized host message", error: () => new Error(RELOAD_ADMISSION_MESSAGE) },
    {
      name: "host lifecycle code with an unlisted message",
      error: () => codedHostError("LLM_RUNTIME_LIFECYCLE", CODED_LIFECYCLE_MESSAGE, new Error("retired")),
    },
    { name: "host maintenance abort", error: () => hostAbortError() },
    {
      name: "DOMException abort",
      error: () => new DOMException("This operation was aborted", "AbortError"),
    },
    {
      name: "wrapped admissionBlocked cause",
      error: () => new Error("Plugin LLM completion failed", {
        cause: new HostAdmissionBlockedError("runtime reload pending", { admissionBlocked: true }),
      }),
    },
  ])("classifies model-runtime reload admission rejection as lifecycle without error logs ($name)", async ({ error }) => {
    const rejection = error();
    const runtimeLlmComplete = vi.fn().mockRejectedValue(rejection);
    const { api, getFactory, dbPath } = buildApi({ runtimeLlmComplete });
    try {
      const engine = getRegisteredEngine(api, getFactory);
      const result = await engine.deps.complete({ model: "test", messages: [], maxTokens: 100 });
      expect(result.error).toEqual({ kind: "runtime_lifecycle", message: rejection.message });
      expect(api.logger.error).not.toHaveBeenCalled();
    } finally {
      closeLcmConnection(dbPath);
    }
  });

  it("classifies a resolved stopReason \"aborted\" completion as lifecycle", async () => {
    const usage = { input: 120, output: 7 };
    const runtimeLlmComplete = vi.fn().mockResolvedValue({
      text: "partial", stopReason: "aborted", provider: "anthropic", model: "m", agentId: "main", usage,
    });
    const { api, getFactory, dbPath } = buildApi({ runtimeLlmComplete });
    try {
      const engine = getRegisteredEngine(api, getFactory);
      const result = await engine.deps.complete({ model: "test", messages: [], maxTokens: 100 });
      expect(result.error).toEqual({ kind: "runtime_lifecycle", message: HOST_ABORTED_RESULT_MESSAGE });
      // Partial text from a canceled request is never treated as a summary.
      expect(result.content).toEqual([]);
      expect(result).toMatchObject({ provider: "anthropic", model: "m", usage });
    } finally {
      closeLcmConnection(dbPath);
    }
  });

  it.each([
    { name: "thrown AbortError", complete: () => vi.fn().mockRejectedValue(hostAbortError()) },
    {
      name: "resolved stopReason aborted",
      complete: () => vi.fn().mockResolvedValue({ text: "", stopReason: "aborted", provider: "anthropic", model: "m" }),
    },
  ])("does not classify the caller's own abort as host lifecycle ($name)", async ({ complete }) => {
    const { api, getFactory, dbPath } = buildApi({ runtimeLlmComplete: complete() });
    try {
      const engine = getRegisteredEngine(api, getFactory);
      const controller = new AbortController();
      controller.abort();
      const result = await engine.deps.complete({
        model: "test", messages: [], maxTokens: 100, signal: controller.signal,
      });
      expect(result.error?.kind).toBe("provider_error");
      expect(result.content).toEqual([]);
    } finally {
      closeLcmConnection(dbPath);
    }
  });

  it("still classifies a host abort as lifecycle while the caller's signal has not fired", async () => {
    const { api, getFactory, dbPath } = buildApi({ runtimeLlmComplete: vi.fn().mockRejectedValue(hostAbortError()) });
    try {
      const engine = getRegisteredEngine(api, getFactory);
      const result = await engine.deps.complete({
        model: "test", messages: [], maxTokens: 100, signal: new AbortController().signal,
      });
      expect(result.error?.kind).toBe("runtime_lifecycle");
      expect(api.logger.error).not.toHaveBeenCalled();
    } finally {
      closeLcmConnection(dbPath);
    }
  });

  it.each(["stop", "error", undefined])("leaves stopReason %s results on the normal path", async (stopReason) => {
    const runtimeLlmComplete = vi.fn().mockResolvedValue({ text: "summary text", stopReason });
    const { api, getFactory, dbPath } = buildApi({ runtimeLlmComplete });
    try {
      const engine = getRegisteredEngine(api, getFactory);
      const result = await engine.deps.complete({ model: "test", messages: [], maxTokens: 100 });
      expect(result.error).toBeUndefined();
      expect(result.content).toEqual([{ type: "text", text: "summary text" }]);
    } finally {
      closeLcmConnection(dbPath);
    }
  });

  it.each(["length", "stop", "error"])("forwards the host stopReason %s on success", async (stopReason) => {
    const runtimeLlmComplete = vi.fn().mockResolvedValue({ text: "summary text", stopReason });
    const { api, getFactory, dbPath } = buildApi({ runtimeLlmComplete });
    try {
      const engine = getRegisteredEngine(api, getFactory);
      const result = await engine.deps.complete({ model: "test", messages: [], maxTokens: 100 });
      // summarize.ts reads stopReason to detect truncated output and provider failures.
      expect(result.stopReason).toBe(stopReason);
    } finally {
      closeLcmConnection(dbPath);
    }
  });

  it("omits stopReason when the host does not report one", async () => {
    const runtimeLlmComplete = vi.fn().mockResolvedValue({ text: "summary text" });
    const { api, getFactory, dbPath } = buildApi({ runtimeLlmComplete });
    try {
      const engine = getRegisteredEngine(api, getFactory);
      const result = await engine.deps.complete({ model: "test", messages: [], maxTokens: 100 });
      expect(result).not.toHaveProperty("stopReason");
    } finally {
      closeLcmConnection(dbPath);
    }
  });

  it.each([
    {
      name: "rate limit",
      error: () => Object.assign(new Error("429 Too Many Requests"), { status: 429 }),
      kind: "provider_error",
    },
    {
      name: "auth failure",
      error: () => Object.assign(new Error("401 invalid x-api-key"), { status: 401 }),
      kind: "provider_auth",
    },
    {
      name: "provider body quoting the reload text",
      error: () => Object.assign(new Error(`upstream 503: ${RELOAD_ADMISSION_MESSAGE}`), { status: 503 }),
      kind: "provider_error",
    },
    {
      name: "host completion failure code",
      error: () => codedHostError("LLM_COMPLETION_FAILED", "Plugin LLM completion failed."),
      kind: "provider_error",
    },
    {
      name: "timeout that is not an abort",
      error: () => new DOMException("The operation timed out", "TimeoutError"),
      kind: "provider_error",
    },
    {
      name: "provider failure caused by the client's own abort",
      error: () =>
        Object.assign(new Error("Plugin LLM completion failed"), {
          code: "LLM_COMPLETION_FAILED",
          cause: hostAbortError(),
        }),
      kind: "provider_error",
    },
    {
      name: "provider message that only mentions an abort",
      error: () => Object.assign(new Error("AbortError: upstream aborted the stream"), { status: 502 }),
      kind: "provider_error",
    },
    {
      name: "missing runtime owner without admission block",
      error: () => new HostAdmissionBlockedError("prepared model runtime owner is not published"),
      kind: "provider_error",
    },
  ])("keeps real provider failures out of the lifecycle path ($name)", async ({ error, kind }) => {
    const runtimeLlmComplete = vi.fn().mockRejectedValue(error());
    const { api, getFactory, dbPath } = buildApi({ runtimeLlmComplete });
    try {
      const engine = getRegisteredEngine(api, getFactory);
      const result = await engine.deps.complete({ model: "test", messages: [], maxTokens: 100 });
      expect(result.error?.kind).toBe(kind);
      expect(api.logger.error).toHaveBeenCalled();
    } finally {
      closeLcmConnection(dbPath);
    }
  });

  it.each(
    [
      RETIRED_INVENTORY_MESSAGE,
      RELOAD_ADMISSION_MESSAGE,
      CODED_LIFECYCLE_MESSAGE,
      HOST_ABORT_MESSAGE,
      HOST_ABORTED_RESULT_MESSAGE,
    ].flatMap((message) => [
      { message, partial: false, tokenBudget: 10_000 },
      { message, partial: true, tokenBudget: 10_000 },
      { message, partial: false, tokenBudget: 300 },
      { message, partial: true, tokenBudget: 300 },
    ]),
  )("resumes lifecycle-interrupted work with fresh maintenance capabilities ($partial, $tokenBudget): $message", async ({ message, partial, tokenBudget }) => {
    const retired = vi.fn().mockImplementation(async () => hostLifecycleOutcome(message));
    if (partial) retired.mockResolvedValueOnce({ text: "prepared before retirement" });
    const pluginComplete = vi.fn(async () => { throw new Error("must use call-bound capability"); });
    const { api, getFactory, dbPath } = buildApi({
      runtimeLlmComplete: pluginComplete,
      pluginConfig: {
        freshTailCount: 1, leafChunkTokens: 120, maxSweepIterations: 8,
        summaryProvider: "anthropic", summaryModel: "claude-opus-4-5",
      },
    });
    const engine = getRegisteredEngine(api, getFactory) as unknown as Pick<
      LcmContextEngine, "maintain" | "getConversationStore" | "getSummaryStore"
    > & { inner: LcmContextEngine };
    try {
      const sessionId = `retirement-${partial}-${message.length}`;
      const sessionFile = "/tmp/retirement-unused.jsonl";
      await seedBacklogContext(engine.inner, sessionId, [120, 120, 120, 120]);
      const conversation = await engine.getConversationStore().getConversationBySessionId(sessionId);
      const conversationId = conversation!.conversationId;
      const sources = await engine.getConversationStore().getMessages(conversationId);
      const context = await engine.getSummaryStore().getContextItems(conversationId);
      const maintenanceStore = engine.inner.getCompactionMaintenanceStore();
      if (tokenBudget === 300) {
        await maintenanceStore.requestProactiveCompactionDebt({
          conversationId, reason: "threshold", tokenBudget, currentTokenCount: 480,
        });
      }
      vi.useFakeTimers({ toFake: ["Date"] });
      const maintain = (complete: RuntimeLlmComplete) => engine.maintain({
        sessionId, sessionFile,
        runtimeContext: { allowDeferredCompactionExecution: true, tokenBudget, llm: { complete } },
      });
      const preempted = tokenBudget === 300 &&
        (message === HOST_ABORT_MESSAGE || message === HOST_ABORTED_RESULT_MESSAGE);
      for (let attempt = 0; attempt <= MAX_PENDING_NODE_RETRIES; attempt++) {
        const debt = await maintenanceStore.getConversationCompactionMaintenance(conversationId);
        if (!preempted && debt?.nextAttemptAfter) vi.setSystemTime(debt.nextAttemptAfter.getTime() + 1);
        const callsBefore = retired.mock.calls.length;
        const result = await maintain(retired);
        const publishesPrefix = partial && tokenBudget === 300 && attempt === 1;
        if (preempted && !publishesPrefix) {
          expect(await maintenanceStore.getConversationCompactionMaintenance(conversationId))
            .toMatchObject({ pending: true, running: false, retryAttempts: 0,
              lastFailureSummary: null, nextAttemptAfter: null });
        }
        expect(result.reason).toContain(publishesPrefix ? "pending summaries published" : message);
        expect(retired.mock.calls.length - callsBefore).toBe(
          publishesPrefix ? 0 : partial && attempt === 0 ? 2 : 1,
        );
        const batch = await engine.inner.getPendingSummaryStore().getActiveBatchForConversation(conversationId);
        expect(batch).not.toBeNull();
        const nodes = await engine.inner.getPendingSummaryStore().getNodesByBatch(batch!.batchId);
        const prefixPublished = partial && tokenBudget === 300 && attempt >= 1;
        expect(nodes.filter(node => node.status === "ready")).toHaveLength(partial && !prefixPublished ? 1 : 0);
        expect(nodes.filter(node => node.status === "promoted")).toHaveLength(prefixPublished ? 1 : 0);
        expect(nodes.every(node => node.retryCount === 0 && node.leaseOwner === null)).toBe(true);
        expect(nodes.filter(node => node.status === "planned").length).toBeGreaterThan(0);
        expect(nodes.every(node => !node.content?.includes("LCM fallback summary"))).toBe(true);
      }
      if (partial && tokenBudget === 300) {
        expect(await engine.getSummaryStore().getSummariesByConversation(conversationId))
          .toMatchObject([{ content: "prepared before retirement" }]);
        const active = await engine.getSummaryStore().getContextItems(conversationId);
        expect(active[0]?.itemType).toBe("summary");
        expect(active.slice(1)).toEqual(context.slice(1));
      } else {
        expect(await engine.getSummaryStore().getSummariesByConversation(conversationId)).toEqual([]);
        expect(await engine.getSummaryStore().getContextItems(conversationId)).toEqual(context);
      }
      expect(await engine.getConversationStore().getMessages(conversationId)).toEqual(sources);
      const debt = await maintenanceStore.getConversationCompactionMaintenance(conversationId);
      if (tokenBudget === 300) expect(debt?.pending).toBe(true);
      if (!preempted && debt?.nextAttemptAfter) vi.setSystemTime(debt.nextAttemptAfter.getTime() + 1);
      const callsBeforeRecovery = retired.mock.calls.length;
      const fresh = vi.fn().mockResolvedValue({ text: "proper fresh summary" });
      await maintain(fresh);
      expect(fresh).toHaveBeenCalled();
      expect(retired).toHaveBeenCalledTimes(callsBeforeRecovery);
      expect(pluginComplete).not.toHaveBeenCalled();
      const summaries = await engine.getSummaryStore().getSummariesByConversation(conversationId);
      if (tokenBudget === 300) {
        expect(summaries.length).toBeGreaterThan(0);
        expect(summaries.every(summary => !summary.content.includes("LCM fallback summary"))).toBe(true);
        expect(summaries.map(summary => summary.content)).toContain("proper fresh summary");
      } else {
        const batch = await engine.inner.getPendingSummaryStore().getActiveBatchForConversation(conversationId);
        const nodes = await engine.inner.getPendingSummaryStore().getNodesByBatch(batch!.batchId);
        expect(nodes.every(node => node.status === "ready")).toBe(true);
        expect(nodes.map(node => node.content)).toContain("proper fresh summary");
        if (partial) expect(nodes.map(node => node.content)).toContain("prepared before retirement");
      }
      expect(await engine.getConversationStore().getMessages(conversationId)).toEqual(sources);
      if (preempted) {
        expect(await maintenanceStore.getConversationCompactionMaintenance(conversationId))
          .toMatchObject({ pending: false, retryAttempts: 0, nextAttemptAfter: null });
        await maintain(fresh);
        expect(await engine.getSummaryStore().getSummariesByConversation(conversationId)).toEqual(summaries);
        expect(await engine.getConversationStore().getMessages(conversationId)).toEqual(sources);
      }
      const logs = [api.logger.warn, api.logger.error].flatMap(log => vi.mocked(log).mock.calls).flat().join(" ");
      expect(logs).not.toContain("ALL PROVIDERS EXHAUSTED");
      expect(logs).not.toContain("Check provider keys and quotas");
      expect(logs).not.toContain("provider error response");
      expect(logs).not.toContain("runtime.llm.complete error");
    } finally {
      vi.useRealTimers();
      closeLcmConnection(dbPath);
    }
  });

  it.each([
    "Async work scope is closed",
    "Plugin inventory has retired; begin a new plugin operation.",
    RELOAD_ADMISSION_MESSAGE,
    HOST_ABORT_MESSAGE,
    HOST_ABORTED_RESULT_MESSAGE,
  ])("keeps pending work and logs one warning when background summarization hits: %s", async (message) => {
    const retired = vi.fn().mockImplementation(async () => hostLifecycleOutcome(message));
    const { api, getFactory, dbPath } = buildApi({
      runtimeLlmComplete: retired,
      pluginConfig: {
        freshTailCount: 1, leafChunkTokens: 120, maxSweepIterations: 8,
        summaryProvider: "anthropic", summaryModel: "claude-opus-4-5",
      },
    });
    const engine = getRegisteredEngine(api, getFactory) as unknown as Pick<
      LcmContextEngine, "maintain" | "getConversationStore" | "getSummaryStore"
    > & { inner: LcmContextEngine };
    try {
      const sessionId = "host-lifecycle-background";
      await seedBacklogContext(engine.inner, sessionId, [120, 120, 120, 120]);
      const conversation = await engine.getConversationStore().getConversationBySessionId(sessionId);
      const conversationId = conversation!.conversationId;
      const sources = await engine.getConversationStore().getMessages(conversationId);
      const context = await engine.getSummaryStore().getContextItems(conversationId);
      const maintenanceStore = engine.inner.getCompactionMaintenanceStore();
      await maintenanceStore.requestProactiveCompactionDebt({
        conversationId, reason: "threshold", tokenBudget: 300, currentTokenCount: 480,
      });

      // A background drain carries no call-bound llm, so it uses the plugin-wide runtime.
      await engine.maintain({
        sessionId,
        sessionFile: "/tmp/host-lifecycle-unused.jsonl",
        runtimeContext: { allowDeferredCompactionExecution: true, tokenBudget: 300 },
      });

      expect(retired).toHaveBeenCalled();
      const warnings = vi.mocked(api.logger.warn).mock.calls.flat().map(String)
        .filter((line: string) => line.includes(message));
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain("summarization interrupted by host runtime lifecycle");
      expect(warnings[0]).toContain("pending summaries and compaction debt kept for the next drain");
      expect(vi.mocked(api.logger.error).mock.calls.flat().join(" ")).not.toContain(message);
      const allLogs = [api.logger.warn, api.logger.error].flatMap(log => vi.mocked(log).mock.calls).flat().join(" ");
      expect(allLogs).not.toContain("ALL PROVIDERS EXHAUSTED");
      expect(allLogs).not.toContain("provider error response");

      const debt = await maintenanceStore.getConversationCompactionMaintenance(conversationId);
      expect(debt?.pending).toBe(true);
      const batch = await engine.inner.getPendingSummaryStore().getActiveBatchForConversation(conversationId);
      expect(batch).not.toBeNull();
      const nodes = await engine.inner.getPendingSummaryStore().getNodesByBatch(batch!.batchId);
      expect(nodes.length).toBeGreaterThan(0);
      expect(nodes.every((node) => node.status === "planned")).toBe(true);
      expect(nodes.every((node) => node.retryCount === 0 && node.leaseOwner === null)).toBe(true);
      expect(await engine.getSummaryStore().getSummariesByConversation(conversationId)).toEqual([]);
      expect(await engine.getSummaryStore().getContextItems(conversationId)).toEqual(context);
      expect(await engine.getConversationStore().getMessages(conversationId)).toEqual(sources);
    } finally {
      closeLcmConnection(dbPath);
    }
  });

  it("fails clearly when runtime.llm is unavailable", async () => {
    const { api, getFactory, dbPath } = buildApi();
    const engine = getRegisteredEngine(api, getFactory);

    try {
      const result = await engine.deps.complete({
        provider: "openai-codex",
        model: "gpt-5.4",
        messages: [{ role: "user", content: "Summarize this." }],
        maxTokens: 256,
      });

      expect(result).toMatchObject({
        content: [],
        error: {
          kind: "provider_error",
          message: expect.stringContaining("runtime.llm.complete is unavailable"),
        },
      });
      expect(engine.deps).not.toHaveProperty("getApiKey");
    } finally {
      closeLcmConnection(dbPath);
    }
  });
});
