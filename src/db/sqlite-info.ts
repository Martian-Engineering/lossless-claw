import { DatabaseSync } from "node:sqlite";

export function readSqliteVersion(db: DatabaseSync): string {
  return String(db.prepare("SELECT sqlite_version() AS version").get()?.version);
}

function versionNumber(version: string): number {
  const [major, minor, patch] = version.split(".").map(Number);
  return major * 1_000_000 + minor * 1_000 + patch;
}

/** Published fix and backport lines: https://sqlite.org/wal.html#the_wal_reset_bug */
export function hasWalResetBug(version: string): boolean {
  const v = versionNumber(version);
  return v >= 3_007_000 && v < 3_051_003 &&
    !(v >= 3_044_006 && v < 3_045_000) &&
    !(v >= 3_050_007 && v < 3_051_000);
}

export function sqliteInfo(db: DatabaseSync) {
  const version = readSqliteVersion(db);
  const mode = String(db.prepare("PRAGMA journal_mode").get()?.journal_mode);
  const warning = mode === "wal" && hasWalResetBug(version)
    ? `SQLite ${version} may have the WAL-reset bug. Use a Node build linked to SQLite 3.51.3 or later or a patched backport.`
    : null;
  return { version, mode, warning };
}

const indexes = ["messages_fts", "summaries_fts", "summaries_fts_cjk"] as const;
export type FtsChecks = Record<typeof indexes[number], "ok" | "damaged" | "not checked">;

export function checkFtsIntegrity(path: string): FtsChecks {
  const checks: FtsChecks = {
    messages_fts: "not checked",
    summaries_fts: "not checked",
    summaries_fts_cjk: "not checked",
  };
  if (!path || path === ":memory:") return checks;
  let reader: DatabaseSync | undefined;
  try {
    reader = new DatabaseSync(path, { readOnly: true });
    // SQLite added the virtual table xIntegrity hook in 3.44. Older versions
    // can return "ok" without checking the full-text index.
    if (versionNumber(readSqliteVersion(reader)) < 3_044_000) return checks;
    const exists = reader.prepare(
      "SELECT 1 FROM sqlite_schema WHERE name = ? AND type = 'table' AND lower(sql) LIKE '%using fts5%'",
    );
    for (const index of indexes) {
      if (!exists.get(index)) continue;
      // The FTS5 'integrity-check' INSERT fails on read-only connections.
      const result = reader.prepare(`PRAGMA quick_check('${index}')`).get()?.quick_check;
      if (result === "ok") checks[index] = "ok";
      else if (typeof result === "string" && /^fts5: corruption/i.test(result)) {
        checks[index] = "damaged";
      }
    }
  } catch {
    // A busy, inaccessible or missing file is not evidence of damaged data.
  } finally {
    reader?.close();
  }
  return checks;
}
