import assert from "node:assert/strict"
import { DatabaseSync } from "node:sqlite"
import { test } from "node:test"
import { MIGRATIONS, migrate } from "../../src/server/db.ts"

test("a v2 database gains comment_id as v4, and a v3 that lands later still runs once", () => {
  const db = new DatabaseSync(":memory:")
  db.exec(MIGRATIONS[1]!)
  db.exec(MIGRATIONS[2]!)
  db.exec("PRAGMA user_version = 2")
  migrate(db)
  const columns = db.prepare("SELECT name FROM pragma_table_info('pull_requests') WHERE name = 'comment_id'").all()
  assert.equal(columns.length, 1)
  assert.equal((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, 4)

  const later = { ...MIGRATIONS, 3: "CREATE TABLE three (x);" }
  migrate(db, later)
  migrate(db, later)
  assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE name = 'three'").all().length, 1)
  assert.equal((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, 4)
})
