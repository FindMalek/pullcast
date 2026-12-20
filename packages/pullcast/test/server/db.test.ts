import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { DatabaseSync } from "node:sqlite"
import { test } from "node:test"
import { MIGRATIONS, migrate, openDatabase } from "../../src/server/db.ts"

// Append only: a shipped migration never changes, a new one adds its hash at the end.
const SHIPPED = [
  "9f13e641507250bc",
  "8fed30777820c1f5",
  "6bbdeefe2c9d03b2",
  "45e98a60f8cc239c",
  "e0228e0f53fcdd05",
  "eace97c4acb72f9a",
]

function schema(db: DatabaseSync): unknown {
  return {
    version: db.prepare("PRAGMA user_version").get(),
    objects: db.prepare("SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name").all(),
  }
}

test("upgrading one version at a time from any earlier version gives the same schema as a fresh database", () => {
  const fresh = new DatabaseSync(":memory:")
  migrate(fresh)
  for (let from = 0; from < MIGRATIONS.length; from++) {
    const db = new DatabaseSync(":memory:")
    migrate(db, MIGRATIONS.slice(0, from))
    for (let to = from + 1; to <= MIGRATIONS.length; to++) migrate(db, MIGRATIONS.slice(0, to))
    assert.deepEqual(schema(db), schema(fresh), `upgraded from v${from}`)
  }
})

test("refuses a database newer than this pullcast", () => {
  const db = new DatabaseSync(":memory:")
  migrate(db)
  assert.throws(() => migrate(db, MIGRATIONS.slice(0, -1)), /is newer than this pullcast/)
})

test("shipped migrations are never edited or reordered", () => {
  const hashes = MIGRATIONS.map((sql) => createHash("sha256").update(sql).digest("hex").slice(0, 16))
  assert.deepEqual(hashes.slice(0, SHIPPED.length), SHIPPED)
})

test("the prune lookups have their indexes", () => {
  const db = openDatabase(":memory:")
  const columns = (index: string) =>
    db
      .prepare(`PRAGMA index_info(${index})`)
      .all()
      .map((c) => c.name)
  assert.deepEqual(columns("deliveries_received"), ["received_at"])
  assert.deepEqual(columns("deliveries_job"), ["job_id"])
  assert.deepEqual(columns("jobs_finished"), ["status", "updated_at"])
  assert.deepEqual(columns("github_outbox_pr"), ["repo_id", "pr_number"])
})
