import assert from "node:assert/strict"
import { verify } from "node:crypto"
import { test } from "node:test"
import { GitHubNotFoundError, GitHubPermissionError, GitHubRateLimitError } from "../../src/github/index.ts"
import { fakeGitHub, keys, T0 } from "./fake.ts"

test("app jwt is RS256, backdated 60s, expires within 10 minutes", () => {
  const { app } = fakeGitHub([])
  const [header, payload, signature] = app.jwt().split(".") as [string, string, string]
  assert.deepEqual(JSON.parse(Buffer.from(header, "base64url").toString()), { alg: "RS256", typ: "JWT" })
  const claims = JSON.parse(Buffer.from(payload, "base64url").toString())
  const now = T0 / 1000
  assert.equal(claims.iss, 4242)
  assert.equal(claims.iat, now - 60)
  assert.ok(claims.exp > now && claims.exp - now <= 600)
  assert.ok(verify("sha256", Buffer.from(`${header}.${payload}`), keys.publicKey, Buffer.from(signature, "base64url")))
})

test("installation token is cached until 5 minutes before expiry", async () => {
  const { app, client, calls, clock } = fakeGitHub([() => ({ body: {} })])
  const exchanges = () => calls.filter((call) => call.url.endsWith("/app/installations/7/access_tokens"))

  const [a, b] = await Promise.all([app.installationToken(7), app.installationToken(7)])
  assert.equal(a, b)
  await client.request("GET", "/x")
  assert.equal(exchanges().length, 1)
  assert.match(exchanges()[0]!.authorization, /^Bearer ey/)
  assert.equal(calls.at(-1)!.authorization, `token ${a}`)

  clock.now += 54 * 60 * 1000
  await client.request("GET", "/x")
  assert.equal(exchanges().length, 1)

  clock.now += 2 * 60 * 1000
  await client.request("GET", "/x")
  assert.equal(exchanges().length, 2)
  assert.notEqual(calls.at(-1)!.authorization, `token ${a}`)
})

test("rate limits back off once, then surface", async () => {
  let hits = 0
  const resetIn30s = () => ({ "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(T0 / 1000 + 30) })
  const primary = fakeGitHub([
    (call) =>
      call.url.endsWith("/once") ? (hits++ === 0 ? { status: 403, headers: resetIn30s() } : { body: {} }) : undefined,
  ])
  await primary.client.request("GET", "/once")
  assert.deepEqual(primary.sleeps, [30_000])

  const secondary = fakeGitHub([
    () => ({ status: 429, headers: { "retry-after": "5" }, body: { message: "slow down" } }),
  ])
  await assert.rejects(secondary.client.request("GET", "/always"), GitHubRateLimitError)
  assert.deepEqual(secondary.sleeps, [5_000])
  assert.equal(secondary.apiCalls().length, 2)

  const farReset = fakeGitHub([
    () => ({ status: 403, headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(T0 / 1000 + 3600) } }),
  ])
  const error = await farReset.client.request("GET", "/x").catch((e: unknown) => e)
  assert.ok(error instanceof GitHubRateLimitError)
  assert.equal(error.retryAt, T0 + 3600 * 1000)
  assert.deepEqual(farReset.sleeps, [])
})

test("403 without rate-limit signals is a permission error, 404 and 410 are not-found", async () => {
  const { client } = fakeGitHub([
    (call) =>
      call.url.endsWith("/forbidden")
        ? { status: 403, body: { message: "Resource not accessible by integration" } }
        : call.url.endsWith("/gone")
          ? { status: 410, body: { message: "Issues are disabled" } }
          : undefined,
  ])
  const forbidden = await client.request("POST", "/forbidden", {}).catch((e: unknown) => e)
  assert.ok(forbidden instanceof GitHubPermissionError)
  assert.equal(forbidden.status, 403)
  await assert.rejects(client.request("GET", "/gone"), GitHubNotFoundError)
  await assert.rejects(client.request("GET", "/missing"), GitHubNotFoundError)
})

test("paginate follows Link rel=next and refuses foreign hosts", async () => {
  const { client } = fakeGitHub([
    (call) =>
      call.url === "https://api.github.com/items?per_page=100"
        ? { body: [1, 2], headers: { link: '<https://api.github.com/items?per_page=100&page=2>; rel="next"' } }
        : call.url.endsWith("page=2")
          ? { body: [3], headers: { link: '<https://api.github.com/items?per_page=100&page=1>; rel="first"' } }
          : call.url.endsWith("/evil?per_page=100")
            ? { body: [], headers: { link: '<https://attacker.example/items?page=2>; rel="next"' } }
            : undefined,
  ])
  assert.deepEqual(await client.paginate<number>("/items"), [1, 2, 3])
  await assert.rejects(client.paginate("/evil"), /refusing to follow/)
})
