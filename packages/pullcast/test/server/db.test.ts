import assert from "node:assert/strict"
import { DatabaseSync } from "node:sqlite"
import { test } from "node:test"
import { MIGRATIONS, migrate, openDatabase } from "../../src/server/db.ts"

test("a migration that lands below an applied one still runs once", () => {
  const db = new DatabaseSync(":memory:")
  const base = { 1: MIGRATIONS[1]!, 2: MIGRATIONS[2]! }
  migrate(db, { ...base, 5: "CREATE TABLE five (x);" })
  assert.equal((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, 5)

  const later = { ...base, 3: "CREATE TABLE three (x);", 5: "CREATE TABLE five (x);" }
  migrate(db, later)
  migrate(db, later)
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE name IN ('three', 'five') ORDER BY name").all()
  assert.deepEqual(
    tables.map((t) => t.name),
    ["five", "three"],
  )
  assert.equal((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, 5)
})

test("a database from the old runner keeps every version up to user_version as applied", () => {
  const db = new DatabaseSync(":memory:")
  db.exec(MIGRATIONS[1]!)
  db.exec(MIGRATIONS[2]!)
  db.exec("PRAGMA user_version = 2")
  migrate(db)
  const indexes = db.prepare("SELECT name FROM sqlite_master WHERE name = 'jobs_finished'").all()
  assert.equal(indexes.length, 1)
  assert.equal(openDatabase(":memory:").prepare("PRAGMA user_version").get()?.user_version, 5)
})
