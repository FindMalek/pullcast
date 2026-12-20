import assert from "node:assert/strict"
import { randomBytes } from "node:crypto"
import { test } from "node:test"
import { openDatabase } from "../../src/server/db.ts"
import { createSecretStore } from "../../src/server/secrets.ts"
import {
  checkRepo,
  deleteRepoSecret,
  isRepoAllowed,
  parseAllowlist,
  parseDomain,
  readIdChanges,
  readRefused,
  readRepoNames,
  readSeenNames,
  readSettings,
  recordRefused,
  repoSecret,
  saveSettings,
  setRepoSecret,
} from "../../src/server/settings.ts"

test("the allowlist matches on GitHub ids, never on names", () => {
  const allow = {
    entries: [
      { kind: "account" as const, id: 1001, name: "acme" },
      { kind: "repo" as const, id: 90, name: "friend/shop" },
    ],
    legacy: [],
  }
  assert.ok(isRepoAllowed(allow, { id: 5, ownerId: 1001, owner: "renamed-acme", name: "anything" }))
  assert.ok(isRepoAllowed(allow, { id: 90, ownerId: 3003, owner: "friend", name: "renamed-shop" }))
  assert.ok(
    !isRepoAllowed(allow, { id: 91, ownerId: 3003, owner: "friend", name: "shop" }),
    "a new repo on the old name",
  )
  assert.ok(
    !isRepoAllowed(allow, { id: 92, ownerId: 2002, owner: "acme", name: "shop" }),
    "an account on the old login",
  )
  assert.ok(!isRepoAllowed(allow, { owner: "acme", name: "shop" }), "no ids, no match")
  assert.ok(!isRepoAllowed({ entries: [], legacy: [] }, { id: 90, ownerId: 1001, owner: "acme", name: "shop" }))
})

test("a list saved by name only allows nothing until it is saved again", () => {
  const secrets = createSecretStore(openDatabase(":memory:"), randomBytes(32))
  secrets.set("settings", "allowlist", JSON.stringify({ accounts: ["acme"], repos: ["friend/shop"] }))
  const { allow } = readSettings(secrets)
  assert.deepEqual(allow, { entries: [], legacy: ["acme", "friend/shop"] })
  assert.ok(!isRepoAllowed(allow, { id: 90, ownerId: 1001, owner: "acme", name: "shop" }))
})

test("an allowed entry seen under a new name is recorded for the admin page", () => {
  const db = openDatabase(":memory:")
  const allow = { entries: [{ kind: "repo" as const, id: 90, name: "friend/shop" }], legacy: [] }
  assert.ok(checkRepo(db, allow, { id: 90, ownerId: 3003, owner: "friend", name: "shop" }))
  assert.deepEqual(readSeenNames(db), {})
  assert.ok(checkRepo(db, allow, { id: 90, ownerId: 3003, owner: "Friend", name: "Store" }))
  assert.deepEqual(readSeenNames(db), { "repo:90": "friend/store" })
  assert.ok(!checkRepo(db, allow, { id: 91, ownerId: 3003, owner: "friend", name: "shop" }))
})

test("the allowlist takes owners and owner/repo, refuses anything else, and an empty one allows nothing", () => {
  const parsed = parseAllowlist("Acme\nfriend/Shop, friend/shop\n\n")
  assert.deepEqual(parsed, { ok: true, allow: { accounts: ["acme"], repos: ["friend/shop"] } })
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

test("an account entry never matches a repo id, and a repo entry never matches an owner id", () => {
  const account = { entries: [{ kind: "account" as const, id: 90, name: "acme" }], legacy: [] }
  const repo = { entries: [{ kind: "repo" as const, id: 1001, name: "acme/shop" }], legacy: [] }
  assert.ok(!isRepoAllowed(account, { id: 90, ownerId: 5, owner: "x", name: "y" }))
  assert.ok(!isRepoAllowed(repo, { id: 5, ownerId: 1001, owner: "x", name: "y" }))
})

test("a rename back to the saved name clears the renamed note", () => {
  const db = openDatabase(":memory:")
  const allow = { entries: [{ kind: "repo" as const, id: 90, name: "friend/shop" }], legacy: [] }
  checkRepo(db, allow, { id: 90, ownerId: 3003, owner: "friend", name: "store" })
  assert.deepEqual(readSeenNames(db), { "repo:90": "friend/store" })
  checkRepo(db, allow, { id: 90, ownerId: 3003, owner: "Friend", name: "Shop" })
  assert.deepEqual(readSeenNames(db), {})
})

test("a repo entry is flagged as id-changed only when the repo arriving has its name", () => {
  const db = openDatabase(":memory:")
  const allow = { entries: [{ kind: "repo" as const, id: 90, name: "friend/shop" }], legacy: [] }
  checkRepo(db, allow, { id: 91, ownerId: 2002, owner: "evil", name: "other" })
  assert.deepEqual([...readIdChanges(db)], [], "another name entirely")
  checkRepo(db, allow, { id: 91, ownerId: 3003, owner: "Friend", name: "Shop" })
  assert.deepEqual([...readIdChanges(db)], ["repo:90"])
})
