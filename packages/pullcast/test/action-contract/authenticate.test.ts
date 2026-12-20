import assert from "node:assert/strict"
import { generateKeyPairSync, type KeyObject, sign } from "node:crypto"
import { test } from "node:test"
import {
  type ActionPreviewLookup,
  type ActionTarget,
  authorizeAction,
  checkActionClaims,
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
    // from GitHub's docs, not yet checked against a real token: for pull_request, `sha` is the merge commit
    sha: MERGE,
    ...claims,
  }
  const enc = (v: object) => Buffer.from(JSON.stringify(v)).toString("base64url")
  const signingInput = `${enc({ alg: "RS256", typ: "JWT", kid: key.kid })}.${enc(payload)}`
  return `${signingInput}.${sign("sha256", Buffer.from(signingInput), key.privateKey).toString("base64url")}`
}

const FRESH_MERGE = "f".repeat(40)

const lookup: ActionPreviewLookup = {
  isInstalled: (id) => id === 42 || id === 43,
  allowsPullRequestTarget: (id) => id === 43,
  findPreview: (_id, pr) =>
    pr === 7 ? { headSha: HEAD, headRef: "feature", mergeSha: MERGE, defaultBranch: "main", apps: ["web"] } : null,
  isMergeCommitOf: (_id, mergeSha, headSha) => mergeSha === FRESH_MERGE && headSha === HEAD,
}

const PRT_CLAIMS = { event_name: "pull_request_target", ref: "refs/heads/main", sha: "c".repeat(40) }
const OPTED_IN = { repository_id: "43", repository: "octo/opted" }

const target: ActionTarget = { repo: { id: 42, fullName: "octo/site" }, pr: 7, sha: HEAD, apps: ["web"] }
const optedTarget: ActionTarget = { ...target, repo: { id: 43, fullName: "octo/opted" } }

function setup(keys: object[] = [keyA.jwk]) {
  const clock = { now: NOW }
  const now = () => clock.now
  const jwks = fakeJwks(keys, now)
  const replay = new MemoryReplayStore(now)
  const options = { audience: AUDIENCE, jwks: jwks.cache, now, lookup, replay }
  const auth = async (token: string, t: ActionTarget = target) => {
    const claims = await verifyActionToken(`Bearer ${token}`, options)
    return { claims, preview: await authorizeAction(claims, t, options) }
  }
  return { jwks, auth, clock, options }
}

test("accepts a valid pull_request token bound to the preview", async () => {
  const { auth } = setup()
  const { claims, preview } = await auth(mint())
  assert.equal(claims.repository_id, "42")
  assert.equal(preview.headSha, HEAD)
})

test("refuses pull_request_target unless the repo opted in", async () => {
  const { auth } = setup()
  await assert.rejects(auth(mint(PRT_CLAIMS)), { code: "claims_mismatch", message: /not enabled/ })
  await auth(mint({ ...PRT_CLAIMS, ...OPTED_IN }), optedTarget)
})

test("checks install and event from the claims alone, before the body", async () => {
  const { options } = setup()
  const stranger = await verifyActionToken(`Bearer ${mint({ repository_id: "999" })}`, options)
  await assert.rejects(checkActionClaims(stranger, options), { code: "repo_not_installed" })
  const dispatch = await verifyActionToken(`Bearer ${mint({ event_name: "workflow_dispatch" })}`, options)
  await assert.rejects(checkActionClaims(dispatch, options), { code: "claims_mismatch" })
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

test("rejects an opted-in pull_request_target token from another PR's branch", async () => {
  const { auth } = setup()
  const claims = { ...PRT_CLAIMS, ...OPTED_IN, head_ref: "other" }
  await assert.rejects(auth(mint(claims), optedTarget), { code: "claims_mismatch", message: /head_ref/ })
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
  const { options } = setup()
  await assert.rejects(verifyActionToken(undefined, options), { code: "invalid_token" })
})

test("fetches once when the TTL expired and the kid is unknown", async () => {
  const { jwks, auth, clock } = setup()
  await auth(mint())
  clock.now += 60 * 60 * 1000
  const token = mint({ iat: clock.now / 1000, exp: clock.now / 1000 + 300 }, keyB)
  await assert.rejects(auth(token), { message: /unknown signing key/ })
  assert.equal(jwks.state.calls, 2)
})

test("fails with keys_unavailable once cached keys are a day stale", async () => {
  const clock = { now: NOW }
  const now = () => clock.now
  let up = true
  const fetch = (async () => {
    if (!up) throw new Error("down")
    return new Response(JSON.stringify({ keys: [keyA.jwk] }))
  }) as typeof globalThis.fetch
  const jwks = new JwksCache({ fetch, now })
  const options = { audience: AUDIENCE, jwks, now, lookup, replay: new MemoryReplayStore(now) }
  const fresh = () => `Bearer ${mint({ iat: clock.now / 1000, exp: clock.now / 1000 + 300 })}`
  await verifyActionToken(fresh(), options)
  up = false
  clock.now += 2 * 60 * 60 * 1000
  await verifyActionToken(fresh(), options)
  clock.now += 23 * 60 * 60 * 1000
  await assert.rejects(verifyActionToken(fresh(), options), { code: "keys_unavailable" })
})

test("an unknown kid while GitHub's keys can't be fetched is keys_unavailable, not a bad token", async () => {
  const clock = { now: NOW }
  const now = () => clock.now
  let up = true
  const fetch = (async () => {
    if (!up) throw new Error("down")
    return new Response(JSON.stringify({ keys: [keyA.jwk] }))
  }) as typeof globalThis.fetch
  const options = {
    audience: AUDIENCE,
    jwks: new JwksCache({ fetch, now }),
    now,
    lookup,
    replay: new MemoryReplayStore(now),
  }
  await verifyActionToken(`Bearer ${mint()}`, options)
  up = false
  await assert.rejects(verifyActionToken(`Bearer ${mint({}, keyB)}`, options), { code: "keys_unavailable" })
  up = true
  clock.now += 61_000
  const later = { iat: clock.now / 1000, exp: clock.now / 1000 + 300 }
  await assert.rejects(verifyActionToken(`Bearer ${mint(later, keyB)}`, options), { code: "invalid_token" })
})

test("a repository_id past the safe integer range is refused, not rounded", async () => {
  const { options } = setup()
  const claims = await verifyActionToken(`Bearer ${mint({ repository_id: "9007199254740993" })}`, options)
  await assert.rejects(checkActionClaims(claims, { ...options, lookup: { ...lookup, isInstalled: () => true } }), {
    code: "claims_mismatch",
  })
})

test("the pull_request_target opt-in must be exactly true, and a failing lookup is a contract error", async () => {
  const { options } = setup()
  const claims = await verifyActionToken(`Bearer ${mint({ ...PRT_CLAIMS, ...OPTED_IN })}`, options)
  const opt = (allowsPullRequestTarget: (id: number) => boolean) =>
    checkActionClaims(claims, { ...options, lookup: { ...lookup, allowsPullRequestTarget } })
  await assert.rejects(
    opt(() => 1 as unknown as boolean),
    { code: "claims_mismatch" },
  )
  await assert.rejects(
    opt(() => {
      throw new Error("db locked")
    }),
    { name: "ActionContractError", code: "claims_mismatch" },
  )
})
