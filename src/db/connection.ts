import { GapRepairError } from "../gap-repair-error.js";
import { mkdirSync } from "node:fs";
import { userInfo } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { acquireDatabaseLease } from "./maintenance-fence.js";

type ConnectionKey = string;
/**
 * SQLite busy timeout in milliseconds.  30 s accommodates high-concurrency
 * multi-agent setups where 10+ writers contend on the WAL.  The default 5 s
 * proved insufficient in production with ≥13 concurrent lanes.
 */
const SQLITE_BUSY_TIMEOUT_MS = 30_000;

const connectionsByPath = new Map<ConnectionKey, Set<DatabaseSync>>();
const leaseSwitches = new WeakMap<DatabaseSync, (exclusive: boolean) => void>();
const maintenanceConnections = new WeakSet<DatabaseSync>();
export function assertMaintenanceConnection(db: DatabaseSync): void {
  if (!maintenanceConnections.has(db))
    throw new Error("Exclusive maintenance connection required");
}

const connectionIndex = new Map<DatabaseSync, ConnectionKey>();

function normalizeDbPathInput(dbPath: string): string {
  return typeof dbPath === "string" ? dbPath.trim() : "";
}

export function isInMemoryPath(dbPath: string): boolean {
  const normalized = normalizeDbPathInput(dbPath);
  return normalized === ":memory:" || normalized.startsWith("file::memory:");
}

export function getFileBackedDatabasePath(dbPath: string): string | null {
  const trimmed = normalizeDbPathInput(dbPath);
  if (!trimmed || isInMemoryPath(trimmed)) {
    return null;
  }
  return resolve(trimmed);
}

export function normalizePath(dbPath: string): ConnectionKey {
  const fileBackedDatabasePath = getFileBackedDatabasePath(dbPath);
  if (!fileBackedDatabasePath) {
    const trimmed = normalizeDbPathInput(dbPath);
    return trimmed.length > 0 ? trimmed : ":memory:";
  }
  return fileBackedDatabasePath;
}

/**
 * Return true when a vitest process would open a database file directly in the
 * OS user's real `~/.openclaw` state dir (for example the live `lcm.db`).
 *
 * The real home comes from the passwd entry, so the vitest HOME sandbox does
 * not hide it. Outside vitest this always returns false.
 */
export function isLiveStateDatabaseUnderTest(
  dbPath: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (!env.VITEST) {
    return false;
  }
  const fileBackedDatabasePath = getFileBackedDatabasePath(dbPath);
  if (!fileBackedDatabasePath) {
    return false;
  }
  let realHome: string;
  try {
    realHome = userInfo().homedir;
  } catch {
    return false;
  }
  return !!realHome && dirname(fileBackedDatabasePath) === join(resolve(realHome), ".openclaw");
}

function ensureDbDirectory(dbPath: string): void {
  const fileBackedDatabasePath = getFileBackedDatabasePath(dbPath);
  if (!fileBackedDatabasePath) {
    return;
  }
  mkdirSync(dirname(fileBackedDatabasePath), { recursive: true });
}

function configureConnection(db: DatabaseSync): DatabaseSync {
  db.exec("PRAGMA journal_mode = WAL");
  db.exec(`PRAGMA busy_timeout = ${SQLITE_BUSY_TIMEOUT_MS}`);
  db.exec("PRAGMA foreign_keys = ON");
  // 64MB page cache (default 2MB is severely undersized for multi-GB databases
  // with concurrent agents). Memory is demand-allocated, released on close.
  db.exec("PRAGMA cache_size = -65536");
  // NORMAL is officially recommended for WAL mode: crash-safe for app crashes,
  // only risks data loss on power failure (OS/kernel crash).
  db.exec("PRAGMA synchronous = NORMAL");
  // Keep temp tables/indexes in RAM (helps ordinal resequencing).
  db.exec("PRAGMA temp_store = MEMORY");
  // Keep extension loading disabled by default, while still allowing explicit
  // enablement later on handles created with allowExtension: true.
  if (typeof db.enableLoadExtension === "function") {
    db.enableLoadExtension(false);
  }
  return db;
}

function createDatabaseSync(dbPath: string): DatabaseSync {
  const supportsExtensionLoading =
    typeof DatabaseSync.prototype.enableLoadExtension === "function";
  return supportsExtensionLoading
    ? new DatabaseSync(dbPath, { allowExtension: true })
    : new DatabaseSync(dbPath);
}

function trackConnection(dbPath: string, db: DatabaseSync): void {
  const key = normalizePath(dbPath);
  let entries = connectionsByPath.get(key);
  if (!entries) {
    entries = new Set();
    connectionsByPath.set(key, entries);
  }
  entries.add(db);
  connectionIndex.set(db, key);
}

function untrackConnection(db: DatabaseSync): void {
  const key = connectionIndex.get(db);
  if (!key) {
    return;
  }
  const entries = connectionsByPath.get(key);
  if (entries) {
    entries.delete(db);
    if (entries.size === 0) {
      connectionsByPath.delete(key);
    }
  }
  connectionIndex.delete(db);
}

function closeDatabase(db: DatabaseSync | undefined): void {
  if (!db) {
    return;
  }
  try {
    // Update query planner statistics for tables that changed since last optimize.
    // Separate try so a SQLITE_BUSY/SQLITE_READONLY from optimize doesn't skip close.
    try {
      db.exec("PRAGMA optimize");
    } catch {
      /* best-effort */
    }
    db.close();
  } catch {
    // Ignore close failures; callers are shutting down anyway.
  } finally {
    untrackConnection(db);
  }
}

/**
 * Create a new SQLite connection for the given LCM database path.
 *
 * Connections are tracked so tests can close them by path via closeLcmConnection().
 */
export function createLcmDatabaseConnection(
  dbPath: string,
  options?: { maintenance?: boolean }
): DatabaseSync {
  if (isLiveStateDatabaseUnderTest(dbPath)) {
    throw new Error(
      `[lcm] Refusing to open ${getFileBackedDatabasePath(dbPath)} under vitest: it is in the real OpenClaw state dir.`,
    );
  }
  ensureDbDirectory(dbPath);
  let release = isInMemoryPath(dbPath)
    ? () => {}
    : acquireDatabaseLease(dbPath, options?.maintenance);
  let db: DatabaseSync;
  try {
    db = createDatabaseSync(dbPath);
  } catch (error) {
    release();
    throw error;
  }
  leaseSwitches.set(db, (exclusive) => {
    release();
    try { release = acquireDatabaseLease(dbPath, exclusive); }
    catch (error) {
      // Restore participation before returning failure. A failed downgrade is
      // fatal to this handle; do not leave an unfenced live engine usable.
      try { release = acquireDatabaseLease(dbPath, false); }
      catch { db.close(); }
      throw error;
    }
  });
  const close = db.close.bind(db);
  db.close = () => {
    close();
    untrackConnection(db);
    maintenanceConnections.delete(db);
    leaseSwitches.delete(db);
    release();
  };
  if (options?.maintenance && !isInMemoryPath(dbPath))
    maintenanceConnections.add(db);
  try {
    configureConnection(db);
  } catch (err) {
    try {
      db.close();
    } catch {
      /* ignore cleanup failure */
    }
    throw err;
  }
  trackConnection(dbPath, db);
  return db;
}

/**
 * Close tracked LCM connections.
 *
 * When a DatabaseSync instance is supplied, only that handle is closed.
 * When a path is supplied, all handles associated with the normalized path
 * are closed. When called with no arguments, all tracked connections are
 * closed. Intended primarily for tests.
 */
export function closeLcmConnection(target?: string | DatabaseSync): void {
  if (target && typeof target !== "string") {
    closeDatabase(target);
    return;
  }

  if (typeof target === "string") {
    const key = normalizePath(target);
    const entries = connectionsByPath.get(key);
    if (!entries) {
      return;
    }
    for (const db of [...entries]) {
      closeDatabase(db);
    }
    connectionsByPath.delete(key);
    return;
  }

  for (const db of [...connectionIndex.keys()]) {
    closeDatabase(db);
  }
  connectionsByPath.clear();
  connectionIndex.clear();
}

export const getLcmConnection = createLcmDatabaseConnection;

/** Temporarily exclude other participating process/connection owners, without
 * closing the live handle or stopping Gateway. Only one local handle is allowed.
 * Target admission is fenced separately; unrelated sessions on this handle run.
 */
const onlineRepairOwners = new WeakSet<DatabaseSync>();
export async function withOnlineRepairOwnership<T>(db: DatabaseSync, operation: () => Promise<T>): Promise<T> {
  if (onlineRepairOwners.has(db)) throw new GapRepairError("Another online repair is running; retry after it finishes.");
  const path = connectionIndex.get(db);
  const change = leaseSwitches.get(db);
  if (!path || isInMemoryPath(path) || !change || connectionsByPath.get(path)?.size !== 1)
    throw new GapRepairError("Online repair requires one participating file-backed runtime connection.");
  try { change(true); } catch { throw new GapRepairError("Another database owner is active; no recovery was published."); }
  onlineRepairOwners.add(db);
  try { return await operation(); }
  finally {
    try { change(false); }
    catch { throw new GapRepairError("Runtime ownership restoration failed. Recovery may already be committed; inspect the recovery audit before retrying."); }
    finally { onlineRepairOwners.delete(db); }
  }
}
