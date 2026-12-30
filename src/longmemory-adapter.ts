/**
 * Optional LongMemory integration (npm `longmemory`, Apache-2.0).
 *
 * `longmemory` is an optional dependency and is only imported lazily inside
 * `connectLongMemory`, so the plugin's default memory path is untouched and no
 * LongMemory code loads unless a caller explicitly opts in.
 *
 * Only the verified `longmemory@2.1.6` surface is used: `createMemory()`,
 * `memory.ingest({ user_id, text })`, `memory.recall({ text, mode: "strict" })`
 * and `memory.close()`. Requires Node.js >= 20 and `npm install longmemory`.
 */

/** Guidance surfaced when the optional package cannot be loaded. */
export const LONGMEMORY_INSTALL_HINT =
  "LongMemory integration needs the optional dependency `longmemory` (Node.js >= 20). " +
  "Install it with `npm install longmemory`, or leave the integration off to keep the default memory path.";

export class LongMemoryUnavailableError extends Error {
  constructor(cause?: unknown) {
    super(LONGMEMORY_INSTALL_HINT, { cause });
    this.name = "LongMemoryUnavailableError";
  }
}

export class LongMemoryConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LongMemoryConfigError";
  }
}

export class LongMemoryTimeoutError extends Error {
  constructor(operation: string, timeoutMs: number) {
    super(`LongMemory ${operation} timed out after ${timeoutMs}ms`);
    this.name = "LongMemoryTimeoutError";
  }
}

/** Verified persistent options accepted by `createMemory`. */
export interface LongMemoryCreateOptions {
  store: "sqlite";
  db_path: string;
  tenant_id: string;
  user_id: string;
}

export interface LongMemoryMemory {
  ingest(input: { user_id: string; text: string }): Promise<unknown>;
  recall(input: { text: string; mode: "strict" }): Promise<unknown>;
  close(): Promise<void>;
}

export interface LongMemoryModule {
  createMemory(options?: LongMemoryCreateOptions): Promise<LongMemoryMemory>;
}

export interface LongMemoryClientOptions {
  /** Tenant that owns the records; held per client so recall stays tenant-bound. */
  tenantId: string;
  /** Default user recorded on `ingest`; overridable per call. */
  userId: string;
  /** When set, persists to this sqlite file; otherwise records stay in memory. */
  dbPath?: string;
  /** Upper bound in ms for each longmemory call. Default 15_000. */
  timeoutMs?: number;
  /** Test seam for the optional import; production callers omit it. */
  loadModule?: () => Promise<LongMemoryModule>;
}

export interface LongMemoryClient {
  readonly tenantId: string;
  readonly userId: string;
  readonly persistent: boolean;
  ingest(text: string, userId?: string): Promise<unknown>;
  recall(text: string): Promise<unknown>;
  close(): Promise<void>;
}

const DEFAULT_TIMEOUT_MS = 15_000;

function isLongMemoryModule(value: unknown): value is LongMemoryModule {
  if (typeof value !== "object" || value === null) return false;
  return typeof (value as { createMemory?: unknown }).createMemory === "function";
}

async function loadDefaultModule(): Promise<LongMemoryModule> {
  let loaded: unknown;
  try {
    loaded = await import("longmemory");
  } catch (error) {
    throw new LongMemoryUnavailableError(error);
  }
  if (!isLongMemoryModule(loaded)) {
    throw new LongMemoryUnavailableError(new Error("module does not export createMemory"));
  }
  return loaded;
}

function requireNonBlank(value: string, field: string): string {
  const trimmed = value.trim();
  if (!trimmed) {
    throw new LongMemoryConfigError(`LongMemory ${field} must be a non-empty string`);
  }
  return trimmed;
}

/**
 * Bounds how long a caller waits. On timeout the native call keeps running in
 * the background: cancelling would need SDK support that `longmemory@2.1.6`
 * does not expose, so the caller is released instead of blocked.
 */
async function withTimeout<T>(operation: string, timeoutMs: number, run: () => Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new LongMemoryTimeoutError(operation, timeoutMs)), timeoutMs);
  });
  try {
    return await Promise.race([run(), timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * Opt-in boundary for LongMemory: nothing is loaded or changed unless a caller
 * explicitly asks for a client.
 */
export async function connectLongMemory(options: LongMemoryClientOptions): Promise<LongMemoryClient> {
  const tenantId = requireNonBlank(options.tenantId, "tenantId");
  const userId = requireNonBlank(options.userId, "userId");
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new LongMemoryConfigError("LongMemory timeoutMs must be a positive number");
  }
  const dbPath = options.dbPath === undefined ? undefined : options.dbPath.trim();
  if (options.dbPath !== undefined && !dbPath) {
    throw new LongMemoryConfigError("LongMemory dbPath must be a non-empty string when set");
  }

  const loadModule = options.loadModule ?? loadDefaultModule;
  const module = await loadModule();
  const memory = await withTimeout("createMemory", timeoutMs, () =>
    dbPath === undefined
      ? module.createMemory()
      : module.createMemory({ store: "sqlite", db_path: dbPath, tenant_id: tenantId, user_id: userId }),
  );

  let closed = false;
  const assertOpen = (): void => {
    if (closed) throw new LongMemoryConfigError("LongMemory client is closed");
  };

  return {
    tenantId,
    userId,
    persistent: dbPath !== undefined,
    async ingest(text: string, ingestUserId?: string): Promise<unknown> {
      assertOpen();
      const recordUser = requireNonBlank(ingestUserId ?? userId, "userId");
      const recordText = requireNonBlank(text, "text");
      return withTimeout("ingest", timeoutMs, () => memory.ingest({ user_id: recordUser, text: recordText }));
    },
    async recall(text: string): Promise<unknown> {
      assertOpen();
      const query = requireNonBlank(text, "text");
      return withTimeout("recall", timeoutMs, () => memory.recall({ text: query, mode: "strict" }));
    },
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      await withTimeout("close", timeoutMs, () => memory.close());
    },
  };
}
