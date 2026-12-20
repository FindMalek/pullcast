import assert from "node:assert/strict"
import { randomBytes } from "node:crypto"
import { test } from "node:test"
import { openDatabase } from "../../src/server/db.ts"
import { createSecretStore } from "../../src/server/secrets.ts"
import {
  deleteRepoSecret,
  isRepoAllowed,
  parseAllowlist,
  parseDomain,
  readRefused,
  readRepoNames,
  readSettings,
  recordRefused,
  repoSecret,
  saveSettings,
  setRepoSecret,
} from "../../src/server/settings.ts"

test("the allowlist takes owners and owner/repo, refuses anything else, and an empty one allows nothing", () => {
  const parsed = parseAllowlist("Acme\nfriend/Shop, friend/shop\n\n")
  assert.deepEqual(parsed, { ok: true, allow: { accounts: ["acme"], repos: ["friend/shop"] } })
  if (!parsed.ok) return
  assert.ok(isRepoAllowed(parsed.allow, "ACME", "anything"))
  assert.ok(isRepoAllowed(parsed.allow, "Friend", "SHOP"))
  assert.ok(!isRepoAllowed(parsed.allow, "friend", "other"))
  assert.ok(!isRepoAllowed({ accounts: [], repos: [] }, "acme", "shop"))
  assert.equal(parseAllowlist(Array.from({ length: 501 }, (_, i) => `org${i}`).join("\n")).ok, false, "over 500")
  assert.equal(parseAllowlist(Array.from({ length: 500 }, (_, i) => `org${i}`).join("\n")).ok, true)
  for (const bad of ["a/b/c", "-acme", "acme/..", "ac me", "acme/", "acme/sh op", "<script>"]) {
    assert.equal(parseAllowlist(bad).ok, false, bad)
  }
})

test("the preview domain must be a plain hostname", () => {
  assert.equal(parseDomain(" Preview.Example.com. "), "preview.example.com")
  assert.equal(parseDomain(`${"a".repeat(63)}.example.com`), `${"a".repeat(63)}.example.com`)
  for (const bad of [
    `${"a".repeat(64)}.example.com`,
    `${"a.".repeat(100)}com`,
    "localhost",
    "https://x.example.com",
    "*.example.com",
    "a..b",
    "-a.example.com",
    "1.2.3.4",
    "a_b.example.com",
  ]) {
    assert.equal(parseDomain(bad), undefined, bad)
  }
})

test("repo secrets live under repo:<id>, the scope config and log masking read", () => {
  const secrets = createSecretStore(openDatabase(":memory:"), randomBytes(32))
  setRepoSecret(secrets, { id: 77, fullName: "acme/shop" }, "DB_URL", "postgres://x")
  assert.equal(secrets.get("repo:77", "DB_URL"), "postgres://x")
  assert.equal(repoSecret(secrets, 77, "DB_URL"), "postgres://x")
  assert.equal(repoSecret(secrets, 78, "DB_URL"), undefined)
  assert.deepEqual(secrets.names("repo:77"), ["DB_URL"])
  assert.equal(deleteRepoSecret(secrets, 77, "DB_URL"), true)
  assert.equal(deleteRepoSecret(secrets, 77, "DB_URL"), false)
  assert.deepEqual(readRepoNames(secrets), {}, "the repo name goes with its last secret")
  secrets.set("repo:77", "not-a-name", "x")
  assert.equal(repoSecret(secrets, 77, "not-a-name"), undefined, "only names a config can reference")
})

test("clearing the server id removes it", () => {
  const secrets = createSecretStore(openDatabase(":memory:"), randomBytes(32))
  saveSettings(secrets, { serverId: "srv_1" })
  assert.equal(readSettings(secrets).serverId, "srv_1")
  saveSettings(secrets, { serverId: null })
  assert.equal(readSettings(secrets).serverId, undefined)
})

test("the dropped-event count keeps the latest 5 repos newest first, and counts a redelivery once", () => {
  const db = openDatabase(":memory:")
  for (const [i, repo] of ["a/1", "a/2", "a/3", "a/4", "a/5", "a/6", "a/2"].entries())
    recordRefused(db, [repo], `g-${i}`)
  recordRefused(db, ["a/7"], "g-0")
  assert.deepEqual(readRefused(db), { count: 7, repos: ["a/2", "a/6", "a/5", "a/4", "a/3"] })
})
