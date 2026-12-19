import assert from "node:assert/strict"
import { randomBytes } from "node:crypto"
import { test } from "node:test"
import { openDatabase } from "../../src/server/db.ts"
import { createSecretStore } from "../../src/server/secrets.ts"
import { isRepoAllowed, parseAllowlist, parseDomain, repoSecret, setRepoSecret } from "../../src/server/settings.ts"

test("the allowlist takes owners and owner/repo, refuses anything else, and an empty one allows nothing", () => {
  const parsed = parseAllowlist("Acme\nfriend/Shop, friend/shop\n\n")
  assert.deepEqual(parsed, { ok: true, allow: { accounts: ["acme"], repos: ["friend/shop"] } })
  if (!parsed.ok) return
  assert.ok(isRepoAllowed(parsed.allow, "ACME", "anything"))
  assert.ok(isRepoAllowed(parsed.allow, "Friend", "SHOP"))
  assert.ok(!isRepoAllowed(parsed.allow, "friend", "other"))
  assert.ok(!isRepoAllowed({ accounts: [], repos: [] }, "acme", "shop"))
  for (const bad of ["a/b/c", "-acme", "acme/..", "ac me", "acme/", "acme/sh op", "<script>"]) {
    assert.equal(parseAllowlist(bad).ok, false, bad)
  }
})

test("the preview domain must be a plain hostname", () => {
  assert.equal(parseDomain(" Preview.Example.com. "), "preview.example.com")
  for (const bad of [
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
})
