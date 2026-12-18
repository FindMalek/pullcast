import assert from "node:assert/strict"
import { generateKeyPairSync, type KeyObject, sign } from "node:crypto"
import { test } from "node:test"
import {
  type ActionPreviewLookup,
  type ActionTarget,
  authorizeAction,
  GITHUB_OIDC_ISSUER,
  JwksCache,
  MemoryReplayStore,
  verifyActionToken,
} from "../../src/action-contract/index.ts"

const NOW = 1_800_000_000_000
const AUDIENCE = "pullcast:abc123"
const HEAD = "a".repeat(40)
const MERGE = "b".repeat(40)

function keyPair(kid: string) {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 })
  return { kid, privateKey, jwk: { ...publicKey.export({ format: "jwk" }), kid, alg: "RS256", use: "sig" } }
}

const keyA = keyPair("key-a")
const keyB = keyPair("key-b")

function fakeJwks(initial: object[], now: () => number) {
  const state = { keys: initial, calls: 0 }
  const fetch = (async () => {
    state.calls++
    return new Response(JSON.stringify({ keys: state.keys }), { status: 200 })
  }) as typeof globalThis.fetch
  return { state, cache: new JwksCache({ fetch, now }) }
}

function mint(claims: Record<string, unknown> = {}, key: { kid: string; privateKey: KeyObject } = keyA): string {
  const seconds = NOW / 1000
  const payload = {
    iss: GITHUB_OIDC_ISSUER,
    aud: AUDIENCE,
    sub: "repo:octo/site:pull_request",
    jti: crypto.randomUUID(),
    iat: seconds - 10,
    nbf: seconds - 10,
    exp: seconds + 300,
    repository: "octo/site",
    repository_id: "42",
    event_name: "pull_request",
    ref: "refs/pull/7/merge",
    head_ref: "feature",
    base_ref: "main",
    sha: MERGE,
    ...claims,
  }
  const enc = (v: object) => Buffer.from(JSON.stringify(v)).toString("base64url")
  const signingInput = `${enc({ alg: "RS256", typ: "JWT", kid: key.kid })}.${enc(payload)}`
  return `${signingInput}.${sign("sha256", Buffer.from(signingInput), key.privateKey).toString("base64url")}`
}

const FRESH_MERGE = "f".repeat(40)

const lookup: ActionPreviewLookup = {
  isInstalled: (id) => id === 42,
  findPreview: (_id, pr) =>
    pr === 7 ? { headSha: HEAD, headRef: "feature", mergeSha: MERGE, baseRef: "main", apps: ["web"] } : null,
  isMergeCommitOf: (_id, mergeSha, headSha) => mergeSha === FRESH_MERGE && headSha === HEAD,
}

const target: ActionTarget = { repo: { id: 42, fullName: "octo/site" }, pr: 7, sha: HEAD, apps: ["web"] }

function setup(keys: object[] = [keyA.jwk]) {
  const clock = { now: NOW }
  const now = () => clock.now
  const jwks = fakeJwks(keys, now)
  const replay = new MemoryReplayStore(now)
  const auth = async (token: string, t: ActionTarget = target) => {
    const claims = await verifyActionToken(`Bearer ${token}`, { audience: AUDIENCE, jwks: jwks.cache, now })
    return { claims, preview: await authorizeAction(claims, t, { lookup, replay }) }
  }
  return { jwks, auth, clock }
}

test("accepts a valid pull_request token bound to the preview", async () => {
  const { auth } = setup()
  const { claims, preview } = await auth(mint())
  assert.equal(claims.repository_id, "42")
  assert.equal(preview.headSha, HEAD)
})

test("accepts pull_request_target from the base branch", async () => {
  const { auth } = setup()
  await auth(mint({ event_name: "pull_request_target", ref: "refs/heads/main", sha: "c".repeat(40) }))
})

test("rejects a token for another audience", async () => {
  const { auth } = setup()
  await assert.rejects(auth(mint({ aud: "https://github.com/octo" })), { code: "invalid_token", message: /audience/ })
})

test("rejects a token from another issuer", async () => {
  const { auth } = setup()
  await assert.rejects(auth(mint({ iss: "https://evil.example" })), { code: "invalid_token", message: /issuer/ })
})

test("rejects an expired token past the skew", async () => {
  const { auth } = setup()
  await assert.rejects(auth(mint({ exp: NOW / 1000 - 61 })), { code: "token_expired" })
})

test("rejects a token whose nbf is in the future", async () => {
  const { auth } = setup()
  await assert.rejects(auth(mint({ nbf: NOW / 1000 + 120 })), { code: "invalid_token", message: /not valid yet/ })
})

test("rejects a tampered payload", async () => {
  const { auth } = setup()
  const [h, , s] = mint().split(".")
  const forged = Buffer.from(JSON.stringify({ repository_id: "42" })).toString("base64url")
  await assert.rejects(auth(`${h}.${forged}.${s}`), { code: "invalid_token", message: /signature/ })
})

test("rejects alg none and HS256", async () => {
  const { auth } = setup()
  const [, p] = mint().split(".")
  for (const alg of ["none", "HS256"]) {
    const h = Buffer.from(JSON.stringify({ alg, kid: "key-a" })).toString("base64url")
    await assert.rejects(auth(`${h}.${p}.AAAA`), { code: "invalid_token", message: /RS256/ })
  }
})

test("refetches the JWKS once for an unknown kid, at most once a minute", async () => {
  const { jwks, auth, clock } = setup()
  await auth(mint())
  assert.equal(jwks.state.calls, 1)

  await assert.rejects(auth(mint({}, keyB)), { code: "invalid_token", message: /unknown signing key/ })
  assert.equal(jwks.state.calls, 2)

  jwks.state.keys = [keyA.jwk, keyB.jwk]
  await assert.rejects(auth(mint({}, keyB)), { code: "invalid_token", message: /unknown signing key/ })
  assert.equal(jwks.state.calls, 2)

  clock.now += 61_000
  await auth(mint({}, keyB))
  assert.equal(jwks.state.calls, 3)
})

test("rejects a request sha that is not the preview's head", async () => {
  const { auth } = setup()
  await assert.rejects(auth(mint(), { ...target, sha: "d".repeat(40) }), { code: "stale_sha" })
})

test("accepts a merge commit newer than the stored one when the lookup confirms it", async () => {
  const { auth } = setup()
  await auth(mint({ sha: FRESH_MERGE }))
})

test("rejects a token whose sha is not a merge commit of the head", async () => {
  const { auth } = setup()
  await assert.rejects(auth(mint({ sha: HEAD })), { code: "claims_mismatch", message: /sha/ })
})

test("rejects a pull_request_target token from another PR's branch", async () => {
  const { auth } = setup()
  const claims = { event_name: "pull_request_target", ref: "refs/heads/main", head_ref: "other" }
  await assert.rejects(auth(mint(claims)), { code: "claims_mismatch", message: /head_ref/ })
})

test("rejects a token for another pull request", async () => {
  const { auth } = setup()
  await assert.rejects(auth(mint({ ref: "refs/pull/8/merge" })), { code: "claims_mismatch", message: /ref/ })
})

test("rejects events other than pull_request and pull_request_target", async () => {
  const { auth } = setup()
  await assert.rejects(auth(mint({ event_name: "push", ref: "refs/heads/main" })), { code: "claims_mismatch" })
})

test("rejects a repository that is not installed", async () => {
  const { auth } = setup()
  const other = { ...target, repo: { id: 99, fullName: "octo/other" } }
  await assert.rejects(auth(mint({ repository_id: "99", repository: "octo/other" }), other), {
    code: "repo_not_installed",
  })
})

test("rejects a token minted for a different repository than the request names", async () => {
  const { auth } = setup()
  await assert.rejects(auth(mint({ repository_id: "99" })), { code: "claims_mismatch", message: /repository_id/ })
})

test("rejects apps the preview does not have", async () => {
  const { auth } = setup()
  await assert.rejects(auth(mint(), { ...target, apps: ["web", "admin"] }), { code: "invalid_request" })
})

test("rejects a replayed jti", async () => {
  const { auth } = setup()
  const token = mint()
  await auth(token)
  await assert.rejects(auth(token), { code: "replayed_token" })
})

test("rejects a missing bearer header", async () => {
  const { jwks } = setup()
  await assert.rejects(verifyActionToken(undefined, { audience: AUDIENCE, jwks: jwks.cache }), {
    code: "invalid_token",
  })
})
