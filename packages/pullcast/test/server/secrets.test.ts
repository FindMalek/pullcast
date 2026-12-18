import assert from "node:assert/strict"
import { randomBytes } from "node:crypto"
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { openDatabase } from "../../src/server/db.ts"
import { createLogger } from "../../src/server/log.ts"
import { createSecretStore, hasEncryptedData, loadSecretKey } from "../../src/server/secrets.ts"

function tempDir(t: { after: (fn: () => void) => void }) {
  const dir = mkdtempSync(join(tmpdir(), "pullcast-secrets-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

test("secrets roundtrip and are not stored in plaintext", (t) => {
  const dir = tempDir(t)
  const path = join(dir, "pullcast.db")
  const key = randomBytes(32)
  const db = openDatabase(path)
  const store = createSecretStore(db, key)
  store.set("repo:1", "SEED_KEY", "hunter2-plaintext")
  assert.equal(store.get("repo:1", "SEED_KEY"), "hunter2-plaintext")
  assert.equal(store.get("repo:2", "SEED_KEY"), undefined)
  db.close()

  assert.ok(!readFileSync(path).includes("hunter2-plaintext"))
  const reopened = openDatabase(path)
  assert.equal(createSecretStore(reopened, key).get("repo:1", "SEED_KEY"), "hunter2-plaintext")
  reopened.close()
})

test("a ciphertext copied to another row does not decrypt", () => {
  const db = openDatabase(":memory:")
  const store = createSecretStore(db, randomBytes(32))
  store.set("repo:1", "A", "value")
  store.set("repo:2", "A", "other")
  db.exec("UPDATE secrets SET value = (SELECT value FROM secrets WHERE scope = 'repo:1') WHERE scope = 'repo:2'")
  assert.throws(() => store.get("repo:2", "A"))
})

test("a wrong key is refused at startup", () => {
  const db = openDatabase(":memory:")
  createSecretStore(db, randomBytes(32))
  assert.throws(() => createSecretStore(db, randomBytes(32)), /does not match/)
})

test("PULLCAST_SECRET_KEY must decode to 32 bytes", (t) => {
  const dir = tempDir(t)
  const good = randomBytes(32).toString("base64")
  assert.equal(loadSecretKey({ PULLCAST_SECRET_KEY: good }, dir).source, "env")
  for (const bad of ["", "not base64!", randomBytes(16).toString("base64")]) {
    assert.throws(() => loadSecretKey({ PULLCAST_SECRET_KEY: bad }, dir), /32 bytes/)
  }
})

test("without the env var a 0600 key file is generated once and reused", (t) => {
  const dir = tempDir(t)
  const first = loadSecretKey({}, dir)
  assert.equal(first.source, "generated")
  assert.equal(statSync(join(dir, "secret.key")).mode & 0o777, 0o600)
  const second = loadSecretKey({}, dir)
  assert.equal(second.source, "file")
  assert.ok(second.key.equals(first.key))

  chmodSync(join(dir, "secret.key"), 0o644)
  assert.throws(() => loadSecretKey({}, dir), /chmod 600/)
})

test("logs redact secret-looking fields", () => {
  const lines: string[] = []
  createLogger((line) => lines.push(line)).info("x", {
    repo: "a/b",
    token: "ghs_live",
    nested: { webhookSecret: "s", headers: { authorization: "Bearer t" } },
  })
  const out = lines.join("\n")
  assert.ok(out.includes("a/b"))
  for (const leaked of ["ghs_live", '"s"', "Bearer t"]) assert.ok(!out.includes(leaked), leaked)
})

test("a lost key file is not silently replaced when the database holds secrets", async (t) => {
  const dir = tempDir(t)
  const db = openDatabase(join(dir, "pullcast.db"))
  createSecretStore(db, loadSecretKey({}, dir).key)
  rmSync(join(dir, "secret.key"))
  assert.throws(() => loadSecretKey({}, dir, !hasEncryptedData(db)), /restore the original key/)
  assert.equal(existsSync(join(dir, "secret.key")), false)
  assert.equal(statSync(join(dir, "pullcast.db")).mode & 0o777, 0o600)
  db.close()
})
