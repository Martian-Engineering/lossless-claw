import { describe, it, expect } from "vitest";
import {
  LONGMEMORY_INSTALL_HINT,
  LongMemoryConfigError,
  LongMemoryTimeoutError,
  LongMemoryUnavailableError,
  connectLongMemory,
  type LongMemoryClient,
  type LongMemoryMemory,
  type LongMemoryModule,
} from "../src/longmemory-adapter.js";

/** Verified-shape stub so failure paths never need the optional package. */
function stubModule(overrides: Partial<LongMemoryModule> = {}): LongMemoryModule {
  return {
    createMemory: async (): Promise<LongMemoryMemory> => ({
      ingest: async () => ({ ok: true }),
      recall: async () => ({ hits: [] }),
      close: async () => {},
    }),
    ...overrides,
  };
}

function connectStub(
  loadModule: () => Promise<LongMemoryModule>,
  overrides: { timeoutMs?: number } = {},
): Promise<LongMemoryClient> {
  return connectLongMemory({ tenantId: "acme", userId: "alice", loadModule, ...overrides });
}

describe("connectLongMemory", () => {
  it("rejects blank tenant or user ids before loading the module", async () => {
    let loads = 0;
    const loadModule = async (): Promise<LongMemoryModule> => {
      loads += 1;
      return stubModule();
    };

    await expect(connectLongMemory({ tenantId: "  ", userId: "alice", loadModule })).rejects.toBeInstanceOf(
      LongMemoryConfigError,
    );
    await expect(connectLongMemory({ tenantId: "acme", userId: "", loadModule })).rejects.toBeInstanceOf(
      LongMemoryConfigError,
    );
    expect(loads).toBe(0);
  });

  it("reports a missing optional dependency as an install-guidance error", async () => {
    await expect(
      connectStub(async () => {
        throw new LongMemoryUnavailableError(new Error("Cannot find package 'longmemory'"));
      }),
    ).rejects.toMatchObject({ name: "LongMemoryUnavailableError", message: LONGMEMORY_INSTALL_HINT });
  });

  it("rejects invalid timeouts and blank db paths", async () => {
    await expect(connectStub(async () => stubModule(), { timeoutMs: 0 })).rejects.toBeInstanceOf(
      LongMemoryConfigError,
    );
    await expect(
      connectLongMemory({
        tenantId: "acme",
        userId: "alice",
        dbPath: "   ",
        loadModule: async () => stubModule(),
      }),
    ).rejects.toBeInstanceOf(LongMemoryConfigError);
  });

  it("bounds a hanging createMemory call with a timeout error", async () => {
    const hanging = stubModule({ createMemory: () => new Promise<LongMemoryMemory>(() => {}) });
    await expect(connectStub(async () => hanging, { timeoutMs: 25 })).rejects.toBeInstanceOf(
      LongMemoryTimeoutError,
    );
  });

  it("refuses calls after close while keeping close idempotent", async () => {
    const client = await connectStub(async () => stubModule());
    expect(client.tenantId).toBe("acme");
    expect(client.userId).toBe("alice");
    expect(client.persistent).toBe(false);

    await expect(client.ingest("I prefer TypeScript")).resolves.toEqual({ ok: true });
    await client.close();
    await client.close();

    await expect(client.ingest("late")).rejects.toBeInstanceOf(LongMemoryConfigError);
    await expect(client.recall("late")).rejects.toBeInstanceOf(LongMemoryConfigError);
  });

  it("rejects blank ingest and recall text", async () => {
    const client = await connectStub(async () => stubModule());
    await expect(client.ingest("   ")).rejects.toBeInstanceOf(LongMemoryConfigError);
    await expect(client.recall("")).rejects.toBeInstanceOf(LongMemoryConfigError);
    await client.close();
  });

  it("records the per-call user id instead of the client default", async () => {
    const seen: Array<{ user_id: string; text: string }> = [];
    const module = stubModule({
      createMemory: async (): Promise<LongMemoryMemory> => ({
        ingest: async (input) => {
          seen.push(input);
          return { ok: true };
        },
        recall: async () => ({ hits: [] }),
        close: async () => {},
      }),
    });
    const client = await connectStub(async () => module);

    await client.ingest("default user");
    await client.ingest("explicit user", "bob");
    await client.close();

    expect(seen).toEqual([
      { user_id: "alice", text: "default user" },
      { user_id: "bob", text: "explicit user" },
    ]);
  });

  it("passes trimmed persistent sqlite coordinates to createMemory", async () => {
    let received: unknown;
    const module = stubModule({
      createMemory: async (options): Promise<LongMemoryMemory> => {
        received = options;
        return { ingest: async () => ({}), recall: async () => ({}), close: async () => {} };
      },
    });
    const client = await connectLongMemory({
      tenantId: " acme ",
      userId: "alice",
      dbPath: "./longmemory.db",
      loadModule: async () => module,
    });

    expect(client.persistent).toBe(true);
    expect(received).toEqual({
      store: "sqlite",
      db_path: "./longmemory.db",
      tenant_id: "acme",
      user_id: "alice",
    });
    await client.close();
  });

  it("ingests and recalls through the real in-memory longmemory runtime", async () => {
    // Opt-in path only: the verified in-memory form needs no service or extra
    // configuration. When the optional package is absent the documented install
    // guidance must surface instead of a bare import error.
    let client: LongMemoryClient;
    try {
      client = await connectLongMemory({ tenantId: "acme", userId: "alice", timeoutMs: 30_000 });
    } catch (error) {
      expect(error).toBeInstanceOf(LongMemoryUnavailableError);
      expect(error).toMatchObject({ message: LONGMEMORY_INSTALL_HINT });
      return;
    }

    try {
      await client.ingest("I prefer TypeScript over Python");
      await expect(client.recall("Which language do I prefer?")).resolves.toBeDefined();
    } finally {
      await client.close();
    }
  });
});
