import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { openDatabase } from "../../src/server/db.ts"

test("a database from before the comment cache gains comment_id and keeps its rows", () => {
  const dir = mkdtempSync(join(tmpdir(), "pullcast-db-"))
  try {
    const path = join(dir, "pullcast.db")
    const old = openDatabase(path)
    const version = (old.prepare("PRAGMA user_version").get() as { user_version: number }).user_version
    old.exec("ALTER TABLE pull_requests DROP COLUMN comment_id")
    old.exec(`PRAGMA user_version = ${version - 1}`)
    old.exec("INSERT INTO meta (key, value) VALUES ('kept', 'yes')")
    old.close()

    const db = openDatabase(path)
    assert.equal((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, version)
    assert.equal(
      db.prepare("SELECT name FROM pragma_table_info('pull_requests') WHERE name = 'comment_id'").all().length,
      1,
    )
    assert.equal(db.prepare("SELECT count(*) AS n FROM meta WHERE key = 'kept'").get()?.n, 1)
    db.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
