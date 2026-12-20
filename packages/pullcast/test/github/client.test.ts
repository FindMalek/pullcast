import assert from "node:assert/strict"
import { verify } from "node:crypto"
import { test } from "node:test"
import {
  createGitHubApp,
  GitHubError,
  GitHubNotFoundError,
  GitHubPermissionError,
  GitHubRateLimitError,
  GitHubRedirectError,
} from "../../src/github/index.ts"
import { fakeGitHub, keys, privateKey, T0 } from "./fake.ts"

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
  const gone = await client.request("GET", "/gone").catch((e: unknown) => e)
  assert.ok(gone instanceof GitHubNotFoundError)
  assert.equal(gone.apiMessage, "Issues are disabled")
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
  assert.deepEqual(await client.paginate<number>("/items"), { items: [1, 2, 3], complete: true })
  assert.deepEqual(await client.paginate<number>("/items", { maxPages: 1 }), { items: [1, 2], complete: false })
  await assert.rejects(client.paginate("/evil"), /refusing to send GitHub credentials/)
})

test("a 401 drops the cached installation token and retries once with a fresh one", async () => {
  const { client, calls } = fakeGitHub([
    (call) =>
      call.authorization === "token tok-1" ? { status: 401, body: { message: "Bad credentials" } } : { body: {} },
  ])
  await client.request("GET", "/x")
  assert.deepEqual(
    calls.map((call) => call.authorization.replace(/^Bearer .*/, "jwt")),
    ["jwt", "token tok-1", "jwt", "token tok-3"],
  )

  const revoked = fakeGitHub([() => ({ status: 401, body: { message: "Bad credentials" } })])
  await assert.rejects(
    revoked.client.request("GET", "/x"),
    (e: unknown) => e instanceof GitHubError && e.status === 401,
  )
  assert.equal(revoked.apiCalls().length, 2)
})

test("a jwt rejected for clock skew is re-signed on GitHub's clock, which then judges token expiry", async () => {
  const serverNow = T0 - 5 * 60 * 1000
  const { app, calls, clock } = fakeGitHub([], {
    token: (call) => {
      const iat = JSON.parse(Buffer.from(call.authorization.split(".")[1]!, "base64url").toString()).iat
      return iat * 1000 > serverNow
        ? {
            status: 401,
            body: { message: "'Issued at' claim ('iat') must be an Integer representing a time in the past" },
            headers: { date: new Date(serverNow).toUTCString() },
          }
        : undefined
    },
  })
  const token = await app.installationToken(7)
  assert.equal(calls.length, 2)

  clock.now += 58 * 60 * 1000
  assert.equal(await app.installationToken(7), token, "expiry is judged on GitHub's clock, 53 min in")
  assert.equal(calls.length, 2)
})

test("redirects are never followed and surface as a typed error", async () => {
  const { client, apiCalls } = fakeGitHub([
    () => ({ status: 301, headers: { location: "https://api.github.com/repositories/777" } }),
  ])
  const error = await client.request("POST", "/repos/old/name/check-runs", {}).catch((e: unknown) => e)
  assert.ok(error instanceof GitHubRedirectError)
  assert.equal(error.location, "https://api.github.com/repositories/777")
  assert.equal(apiCalls()[0]!.redirect, "manual")
})

test("a malformed token response is an error, not a cached `undefined`", async () => {
  const { app } = fakeGitHub([], { token: () => ({ status: 201, body: {} }) })
  await assert.rejects(app.installationToken(7), /malformed installation token response/)
})

test("paths must be rooted so the token never leaves the API host", async () => {
  const { client, calls } = fakeGitHub([() => ({ body: {} })])
  await assert.rejects(client.request("GET", "@evil.example/steal"), /must start with one/)
  await assert.rejects(client.request("GET", "//evil.example/steal"), /must start with one/)
  assert.equal(calls.length, 0)
})

test("a private key stored with literal \\n escapes still signs", async () => {
  const { app } = fakeGitHub([], { privateKey: privateKey.replaceAll("\n", "\\n") })
  const [header, payload, signature] = app.jwt().split(".") as [string, string, string]
  assert.ok(verify("sha256", Buffer.from(`${header}.${payload}`), keys.publicKey, Buffer.from(signature, "base64url")))
})

test("an installation client bound to an aborted signal makes no request", async () => {
  const { app, apiCalls } = fakeGitHub([() => ({ body: {} })])
  const controller = new AbortController()
  const client = app.installation(7, controller.signal)
  await client.request("GET", "/repos/acme/shop")
  controller.abort(new Error("job timed out"))
  await assert.rejects(client.request("GET", "/repos/acme/shop"), /job timed out/)
  assert.equal(apiCalls().length, 1)
})

test("a 502 then 200 succeeds after a jittered backoff; three failures surface", async () => {
  let hits = 0
  const flaky = fakeGitHub([
    () => (hits++ === 0 ? { status: 502, body: { message: "Bad Gateway" } } : { body: { ok: 1 } }),
  ])
  assert.deepEqual(await flaky.client.request("PATCH", "/x", { body: "same" }), { ok: 1 })
  assert.equal(flaky.sleeps.length, 1)
  assert.ok(flaky.sleeps[0]! >= 250 && flaky.sleeps[0]! <= 500)
  assert.deepEqual(
    flaky.apiCalls().map((call) => [call.method, call.body]),
    [
      ["PATCH", { body: "same" }],
      ["PATCH", { body: "same" }],
    ],
  )

  const down = fakeGitHub([() => ({ status: 503, headers: { "retry-after": "2" } })])
  await assert.rejects(down.client.request("GET", "/x"), (e: unknown) => e instanceof GitHubError && e.status === 503)
  assert.equal(down.apiCalls().length, 3)
  assert.deepEqual(down.sleeps, [2000, 2000])
})

test("a POST is not retried after a 5xx", async () => {
  const { client, apiCalls } = fakeGitHub([() => ({ status: 500 })])
  await assert.rejects(client.request("POST", "/x", {}), GitHubError)
  assert.equal(apiCalls().length, 1)
})

test("a list that reaches the endpoint's item cap is reported incomplete", async () => {
  let page = 0
  const { client } = fakeGitHub([
    () =>
      ++page < 30
        ? {
            body: Array(100).fill(page),
            headers: { link: `<https://api.github.com/files?page=${page + 1}>; rel="next"` },
          }
        : { body: Array(100).fill(page), headers: { link: `<https://api.github.com/files?page=1>; rel="first"` } },
  ])
  const { items, complete } = await client.paginate("/files", { maxPages: 30, maxItems: 3000 })
  assert.equal(items.length, 3000)
  assert.equal(complete, false)
})

test("the token exchange backoff is aborted with the job signal", async () => {
  const controller = new AbortController()
  const { app } = fakeGitHub([], { token: () => ({ status: 502 }) })
  const pending = app.installation(7, controller.signal).request("GET", "/x")
  controller.abort(new Error("job timed out"))
  await assert.rejects(pending, /job timed out/)
})

test("network errors are retried for idempotent requests, and an abort stops the backoff", async () => {
  let failures = 1
  const calls: string[] = []
  const app = createGitHubApp({
    appId: 4242,
    privateKey,
    now: () => T0,
    sleep: async () => {},
    fetch: (async (input: string | URL) => {
      if (String(input).endsWith("/access_tokens")) {
        return Response.json({ token: "t", expires_at: new Date(T0 + 3_600_000).toISOString() }, { status: 201 })
      }
      calls.push(String(input))
      if (failures-- > 0) throw new TypeError("fetch failed")
      return Response.json({ ok: 1 })
    }) as typeof fetch,
  })
  assert.deepEqual(await app.installation(7).request("GET", "/x"), { ok: 1 })
  assert.equal(calls.length, 2)

  const controller = new AbortController()
  const aborting = createGitHubApp({
    appId: 4242,
    privateKey,
    now: () => T0,
    sleep: async () => controller.abort(new Error("job timed out")),
    fetch: (async (input: string | URL) =>
      String(input).endsWith("/access_tokens")
        ? Response.json({ token: "t", expires_at: new Date(T0 + 3_600_000).toISOString() }, { status: 201 })
        : Response.json({}, { status: 502 })) as typeof fetch,
  })
  await assert.rejects(aborting.installation(7, controller.signal).request("GET", "/x"), /job timed out/)
})

test("a 304 is an error, not a redirect", async () => {
  const { client } = fakeGitHub([() => ({ status: 304 })])
  const error = await client.request("GET", "/x").catch((e: unknown) => e)
  assert.ok(error instanceof GitHubError && !(error instanceof GitHubRedirectError))
  assert.equal(error.status, 304)
})

test("a 401 does not refresh the token once the caller has aborted", async () => {
  const controller = new AbortController()
  const { app, apiCalls, calls } = fakeGitHub([
    () => {
      controller.abort(new Error("job timed out"))
      return { status: 401, body: { message: "Bad credentials" } }
    },
  ])
  await assert.rejects(app.installation(7, controller.signal).request("GET", "/x"), /job timed out/)
  assert.equal(apiCalls().length, 1)
  assert.equal(calls.filter((c) => c.url.endsWith("/access_tokens")).length, 1)
})

test("a jwt rejected for clock skew is not re-signed once the caller has aborted", async () => {
  const controller = new AbortController()
  const { app, calls } = fakeGitHub([], {
    token: () => {
      controller.abort(new Error("job timed out"))
      return { status: 401, body: { message: "'Issued at' claim" }, headers: { date: new Date(T0).toUTCString() } }
    },
  })
  await assert.rejects(app.installationToken(7, controller.signal), /job timed out/)
  assert.equal(calls.length, 1)
})

test("the 401 token refresh and the clock skew re-sign carry the caller's signal", async () => {
  const controller = new AbortController()
  const seen: { url: string; signal: AbortSignal | null | undefined }[] = []
  let exchanges = 0
  let calls = 0
  const app = createGitHubApp({
    appId: 4242,
    privateKey,
    now: () => T0,
    fetch: (async (input: string | URL, init?: RequestInit) => {
      const url = String(input)
      seen.push({ url, signal: init?.signal })
      if (url.endsWith("/access_tokens")) {
        exchanges++
        if (exchanges === 1)
          return Response.json(
            { message: "'Issued at' claim" },
            { status: 401, headers: { date: new Date(T0).toUTCString() } },
          )
        return Response.json(
          { token: `tok-${exchanges}`, expires_at: new Date(T0 + 3_600_000).toISOString() },
          { status: 201 },
        )
      }
      calls++
      return calls === 1 ? Response.json({ message: "Bad credentials" }, { status: 401 }) : Response.json({})
    }) as typeof fetch,
  })
  await app.installation(7, controller.signal).request("GET", "/x")
  assert.deepEqual(
    seen.map((s) => [s.url.replace(/.*\/(access_tokens|x)$/, "$1"), s.signal === controller.signal]),
    [
      ["access_tokens", true],
      ["access_tokens", true],
      ["x", true],
      ["access_tokens", true],
      ["x", true],
    ],
  )
})
