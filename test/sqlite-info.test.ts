import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { checkFtsIntegrity, hasWalResetBug } from "../src/db/sqlite-info.js";

it.each([
  ["3.6.23", false], ["3.7.0", true], ["3.44.5", true], ["3.44.6", false],
  ["3.44.7", false], ["3.45.0", true], ["3.50.6", true], ["3.50.7", false],
  ["3.50.8", false], ["3.51.2", true], ["3.51.3", false], ["3.54.1", false],
] as const)("checks the WAL-reset fix for SQLite %s", (version, affected) => {
  expect(hasWalResetBug(version)).toBe(affected);
});

it("checks committed FTS data on a fresh read-only connection without writing", () => {
  const dir = mkdtempSync(join(tmpdir(), "lcm-fts-fixture-"));
  const path = join(dir, "index.db");
  const db = new DatabaseSync(path, { defensive: false });
  try {
    db.exec("CREATE VIRTUAL TABLE messages_fts USING fts5(content)");
    db.exec("INSERT INTO messages_fts VALUES ('fixture')");
    const before = readFileSync(path);
    expect(checkFtsIntegrity(path)).toEqual({
      messages_fts: "ok",
      summaries_fts: "not checked",
      summaries_fts_cjk: "not checked",
    });
    expect(readFileSync(path)).toEqual(before);
    db.exec("BEGIN; DELETE FROM messages_fts_data WHERE id > 10");
    expect(checkFtsIntegrity(path).messages_fts).toBe("ok");
    db.exec("COMMIT");
    const damaged = readFileSync(path);
    expect(checkFtsIntegrity(path).messages_fts).toBe("damaged");
    expect(readFileSync(path)).toEqual(damaged);
    expect(checkFtsIntegrity(":memory:").messages_fts).toBe("not checked");
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
