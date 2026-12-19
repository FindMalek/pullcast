import assert from "node:assert/strict"
import { DatabaseSync } from "node:sqlite"
import { test } from "node:test"
import { MIGRATIONS, migrate } from "../../src/server/db.ts"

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
