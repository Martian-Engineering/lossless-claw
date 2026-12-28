import { constants as bufferConstants } from "node:buffer";
import { DatabaseSync } from "node:sqlite";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { build } from "esbuild";
import { afterAll, beforeAll, expect, it } from "vitest";

const root = mkdtempSync(join(tmpdir(), "lcm-hermes-cli-synthetic-"));
const cli = join(root, "migrate.mjs");
const file = join(root, "state.db");
const dbPath = join(root, "lcm.db");
const args = ["--source-format", "hermes", "--file", file, "--hermes-session-id", "selected",
  "--session-id", "target", "--session-key", "agent:main:hermes", "--db", dbPath, "--json"];

function run(extra: string[] = [], input = args) {
  return spawnSync(process.execPath, [cli, ...input, ...extra], { encoding: "utf8" });
}

beforeAll(async () => {
  await build({ entryPoints: ["src/cli/migrate-sessions.ts"], outfile: cli, bundle: true,
    platform: "node", format: "esm", target: "node22", external: ["openclaw", "@earendil-works/*"] });
  const db = new DatabaseSync(file);
  db.exec(readFileSync(new URL("./fixtures/hermes-schema.sql", import.meta.url), "utf8"));
  db.exec("INSERT INTO sessions(id,source,started_at) VALUES ('selected','cli',1000),('other','cli',1000)");
  const insert = db.prepare("INSERT INTO messages(session_id,role,content,timestamp) VALUES ('selected',?,?,?)");
  for (let i = 0; i < 260; i++) insert.run(i % 2 === 0 ? "user" : "assistant", i === 0 ? "EARLYCANARY" : "synthetic " + i, 1000 + i);
  db.exec("INSERT INTO messages(session_id,role,content,timestamp) VALUES ('other','user','not selected',1001)"); db.close();
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

it("exposes noninteractive Hermes help and actionable missing-selector errors", () => {
  const help = run([], ["--source-format", "hermes", "--help"]);
  expect(help.status).toBe(0); expect(help.stdout).toContain("--hermes-session-id"); expect(help.stdout).toContain("Examples:");
  const missing = run([], args.filter((_, i) => i !== 4 && i !== 5));
  expect(missing.status).toBe(1); expect(missing.stderr).toContain("--hermes-session-id");
});

it("dry-runs, imports all 260 records, safely replays and rejects changed history through the actual CLI", () => {
  const dry = run(); expect(dry.status).toBe(0);
  expect(JSON.parse(dry.stdout).files[0].candidateMessages).toBe(260); expect(existsSync(dbPath)).toBe(false);
  const applied = run(["--apply"]); expect(applied.status).toBe(0); expect(JSON.parse(applied.stdout).importedMessages).toBe(260);
  const replay = run(["--apply"]); expect(replay.status).toBe(0); expect(JSON.parse(replay.stdout).importedMessages).toBe(0);
  const db = new DatabaseSync(file);
  db.exec("INSERT INTO messages(session_id,role,content,timestamp) VALUES ('selected','user','append',2000)"); db.close();
  const appended = run(["--apply"]); expect(appended.status).toBe(0); expect(JSON.parse(appended.stdout).importedMessages).toBe(1);
  const source = new DatabaseSync(file); source.exec("UPDATE messages SET content='rewrite' WHERE id=1"); source.close();
  const rewritten = run(["--apply"]); expect(rewritten.status).toBe(1); expect(JSON.parse(rewritten.stdout).errorFiles).toBe(1);
  const destination = new DatabaseSync(dbPath, { readOnly: true });
  try {
    expect(destination.prepare("SELECT COUNT(*) AS n FROM messages").get()?.n).toBe(261);
    expect(destination.prepare("SELECT content FROM messages ORDER BY seq LIMIT 1").get()?.content).toBe("EARLYCANARY");
  } finally { destination.close(); }
});


it("streams an aggregate larger than V8's string ceiling within a 128 MiB heap", () => {
  const large = join(root, "oversized.db");
  const target = join(root, "oversized-lcm.db");
  const db = new DatabaseSync(large);
  db.exec(readFileSync(new URL("./fixtures/hermes-schema.sql", import.meta.url), "utf8"));
  db.exec("INSERT INTO sessions(id,source,started_at) VALUES ('selected','cli',1000); BEGIN");
  const payload = "x".repeat(800_000);
  const count = Math.ceil(bufferConstants.MAX_STRING_LENGTH / payload.length) + 1;
  const insert = db.prepare("INSERT INTO messages(session_id,role,content,timestamp) VALUES ('selected',?,?,1001)");
  insert.run("user", "synthetic");
  for (let i = 0; i < count; i++) insert.run("system", payload);
  db.exec("COMMIT"); db.close();
  expect(count * payload.length).toBeGreaterThan(bufferConstants.MAX_STRING_LENGTH);
  const input = args.map((arg) => arg === file ? large : arg === dbPath ? target : arg);
  const runBounded = (extra: string[]) => spawnSync(process.execPath, ["--max-old-space-size=128", cli, ...input, ...extra], { encoding: "utf8", timeout: 120_000 });
  const dry = runBounded([]);
  expect(dry.status).toBe(0);
  expect(JSON.parse(dry.stdout).files[0]).toMatchObject({ candidateMessages: 1, externalizedValues: 0, truncatedValues: 0 });
  expect(existsSync(target)).toBe(false);
  const applied = runBounded(["--apply"]);
  expect(applied.status).toBe(0);
  expect(JSON.parse(applied.stdout).importedMessages).toBe(1);
  const destination = new DatabaseSync(target, { readOnly: true });
  try {
    expect(destination.prepare("SELECT count(*) AS n FROM message_parts WHERE json_extract(metadata, '$.hermesArchive') IS NOT NULL").get()?.n).toBe(count);
  } finally { destination.close(); }
  const replay = runBounded(["--apply"]);
  expect(replay.status).toBe(0);
  expect(JSON.parse(replay.stdout).importedMessages).toBe(0);
}, 300_000);
