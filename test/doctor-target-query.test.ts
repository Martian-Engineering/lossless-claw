import { DatabaseSync } from "node:sqlite";
import { expect, it, vi } from "vitest";
import {
  EMERGENCY_FALLBACK_MODEL,
  loadDoctorTargets,
} from "../src/plugin/lcm-doctor-shared.js";

it("counts child links only for matching summaries in the requested conversation", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(`
      CREATE TABLE summaries (
        summary_id TEXT PRIMARY KEY, conversation_id INTEGER, kind TEXT,
        depth INTEGER, token_count INTEGER, content TEXT, model TEXT, created_at TEXT
      );
      CREATE INDEX summaries_conv_created_idx ON summaries (conversation_id, created_at);
      CREATE TABLE summary_parents (
        summary_id TEXT, parent_summary_id TEXT, ordinal INTEGER,
        PRIMARY KEY (summary_id, parent_summary_id)
      );
      INSERT INTO summaries VALUES
        ('first', 1, 'leaf', 0, 10, 'fallback', '${EMERGENCY_FALLBACK_MODEL}', '2026-01-01'),
        ('second', 1, 'condensed', 1, 10, 'fallback', '${EMERGENCY_FALLBACK_MODEL}', '2026-01-01'),
        ('healthy', 1, 'leaf', 0, 10, 'healthy', 'normal', '2026-01-01'),
        ('unrelated', 2, 'condensed', 1, 10, 'fallback', '${EMERGENCY_FALLBACK_MODEL}', '2026-01-01');
      INSERT INTO summary_parents VALUES
        ('second', 'first', 0), ('second', 'healthy', 1), ('unrelated', 'second', 0);
    `);
    const prepare = vi.spyOn(db, "prepare");
    const targets = loadDoctorTargets(db, 1);
    const sql = prepare.mock.calls[0]![0];
    prepare.mockRestore();

    expect(targets.map(({ summaryId, childCount }) => [summaryId, childCount]))
      .toEqual([["first", 0], ["second", 2]]);
    expect(targets).toEqual(loadDoctorTargets(db).filter((target) => target.conversationId === 1));

    // Assert the access path rather than a timing threshold that varies across CI machines.
    const plan = db.prepare(`EXPLAIN QUERY PLAN ${sql}`)
      .all(1, "unused", "unused", "unused", EMERGENCY_FALLBACK_MODEL, "unused")
      .map((row) => String(row.detail))
      .join("\n");
    expect(plan).not.toMatch(/SCAN summary_parents/i);
    expect(plan).toMatch(/SEARCH (?:summary_parents|sp).*summary_id=\?/i);
  } finally {
    db.close();
  }
});
