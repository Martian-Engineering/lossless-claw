import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import { getLcmDbFeatures } from "../src/db/features.js";
import { runLcmMigrations } from "../src/db/migration.js";
import {
  EMERGENCY_FALLBACK_MODEL,
  loadDoctorTargets,
} from "../src/plugin/lcm-doctor-shared.js";

const databases: DatabaseSync[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const db of databases.splice(0)) db.close();
});

function fixture(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  databases.push(db);
  runLcmMigrations(db, { fts5Available: getLcmDbFeatures(db).fts5Available });
  db.exec(`
    INSERT INTO conversations (conversation_id, session_id, session_key) VALUES
      (1, 'session-a', 'agent:main:a'), (2, 'session-b', 'agent:main:b');
    INSERT INTO summaries (summary_id, conversation_id, kind, depth, content, token_count, model, created_at) VALUES
      ('first', 1, 'leaf', 0, 'fallback', 10, '${EMERGENCY_FALLBACK_MODEL}', '2026-01-01'),
      ('second', 1, 'condensed', 1, 'fallback', 10, '${EMERGENCY_FALLBACK_MODEL}', '2026-01-01'),
      ('healthy', 1, 'leaf', 0, 'healthy', 10, 'normal', '2026-01-01'),
      ('unrelated', 2, 'condensed', 1, 'fallback', 10, '${EMERGENCY_FALLBACK_MODEL}', '2026-01-01');
    INSERT INTO summary_parents (summary_id, parent_summary_id, ordinal) VALUES
      ('second', 'first', 0), ('second', 'healthy', 1), ('unrelated', 'second', 0);
  `);
  return db;
}

/** Loads targets while capturing the SQL and bind arguments loadDoctorTargets used. */
function loadWithPlan(db: DatabaseSync, conversationId?: number) {
  const prepare = vi.spyOn(db, "prepare");
  const targets = loadDoctorTargets(db, conversationId);
  const sql = prepare.mock.calls[0]![0];
  prepare.mockRestore();
  const args = conversationId === undefined
    ? ["unused", "unused", "unused", EMERGENCY_FALLBACK_MODEL, "unused"]
    : [conversationId, "unused", "unused", "unused", EMERGENCY_FALLBACK_MODEL, "unused"];
  const plan = db.prepare(`EXPLAIN QUERY PLAN ${sql}`)
    .all(...args)
    .map((row) => String(row.detail))
    .join("\n");
  return { targets, plan };
}

it("counts child links only for matching summaries in the requested conversation", () => {
  const db = fixture();
  const scoped = loadWithPlan(db, 1);
  const all = loadWithPlan(db);

  expect(scoped.targets.map(({ summaryId, childCount }) => [summaryId, childCount]))
    .toEqual([["first", 0], ["second", 2]]);
  expect(all.targets.map(({ summaryId, childCount }) => [summaryId, childCount]))
    .toEqual([["first", 0], ["second", 2], ["unrelated", 1]]);
  expect(scoped.targets).toEqual(all.targets.filter((target) => target.conversationId === 1));

  // Assert the access path against the real schema rather than a timing threshold.
  for (const { plan } of [scoped, all]) {
    expect(plan).not.toMatch(/SCAN summary_parents/i);
    expect(plan).toMatch(/SEARCH (?:summary_parents|sp).*summary_id=\?/i);
  }
});
