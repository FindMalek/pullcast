import assert from "node:assert/strict"
import { generateKeyPairSync, randomBytes, sign } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { DatabaseSync } from "node:sqlite"
import { test } from "node:test"
import { GITHUB_OIDC_ISSUER, JwksCache } from "../../src/action-contract/index.ts"
import { type GitHubClient, GitHubError } from "../../src/github/index.ts"
import { createStore } from "../../src/orchestrator/store.ts"
import { createReplayStore, mountAction } from "../../src/server/action.ts"
import { createApp, createJobStore, createLogger, openDatabase, startServer } from "../../src/server/index.ts"

const NOW = 1_800_000_000_000
const HEAD = "a".repeat(40)
const MERGE = "b".repeat(40)
const NEXT = "c".repeat(40)

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 })
const jwk = { ...publicKey.export({ format: "jwk" }), kid: "k1", alg: "RS256", use: "sig" }
const jwks = () =>
  new JwksCache({ fetch: (async () => Response.json({ keys: [jwk] })) as typeof fetch, now: () => NOW })

function mint(claims: Record<string, unknown> = {}): string {
  const seconds = NOW / 1000
  const payload = {
    iss: GITHUB_OIDC_ISSUER,
    aud: "pullcast:abc123",
    sub: "repo:acme/shop:pull_request",
    jti: crypto.randomUUID(),
    iat: seconds - 10,
    exp: seconds + 300,
    repository: "acme/shop",
    repository_id: "42",
    event_name: "pull_request",
    ref: "refs/pull/7/merge",
    head_ref: "feature",
    sha: MERGE,
    ...claims,
  }
  const enc = (v: object) => Buffer.from(JSON.stringify(v)).toString("base64url")
  const input = `${enc({ alg: "RS256", typ: "JWT", kid: "k1" })}.${enc(payload)}`
  return `${input}.${sign("sha256", Buffer.from(input), privateKey).toString("base64url")}`
}

function seed(db: DatabaseSync) {
  const store = createStore(db, () => NOW)
  store.savePr({
    repo_id: 42,
    pr_number: 7,
    owner: "acme",
    repo: "shop",
    installation_id: 9,
    head_sha: HEAD,
    branch: "feature",
    open: 1,
    fork: 0,
    approved_sha: null,
    seen: "",
    head_at: NOW,
  })
  const spec = { config: { build: { dockerfile: "Dockerfile" }, port: 3000 }, host: "h" } as never
  for (const [app, status, url] of [
    ["api", "hook-failed", null],
    ["web", "ready", "https://web-shop-pr7.preview.example.com"],
  ] as const) {
    store.insertApp({ repo_id: 42, pr_number: 7, app, connection: "keep", spec, status })
    const row = store.app(42, 7, app)!
    store.update(row, { url })
  }
  return store
}

/** GitHub's answer for the merge commit's parents; `onCall` runs while the server waits on it. */
function github(parents: string[], onCall: () => void = () => {}): (id: number) => GitHubClient {
  return () =>
    ({
      appId: 1,
      async request<T>(_method: string, path: string): Promise<T> {
        assert.equal(path, `/repos/acme/shop/commits/${MERGE}`)
        onCall()
        return { parents: parents.map((sha) => ({ sha })) } as T
      },
      async paginate() {
        return { items: [], complete: true }
      },
    }) as GitHubClient
}

function server(db: DatabaseSync, gh = github([HEAD, "d".repeat(40)]), maxBodies?: number) {
  return createApp({
    db,
    jobs: createJobStore(db),
    log: createLogger(() => {}),
    webhookSecret: () => undefined,
    now: () => NOW,
    routes: (app) =>
      mountAction(app, {
        db,
        audience: () => "pullcast:abc123",
        jwks: jwks(),
        github: gh,
        now: () => NOW,
        ...(maxBodies ? { maxBodies } : {}),
      }),
  })
}

const results = (sha = HEAD) => ({
  version: 1,
  repo: { id: 42, fullName: "acme/shop" },
  pr: 7,
  sha,
  apps: { web: { fields: [{ label: "Bundle", value: "120 kB" }], plugins: [] } },
})

const post = (app: ReturnType<typeof server>, token: string, body: unknown = results()) =>
  app.request("/api/action/results", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  })

const stored = (db: DatabaseSync) =>
  db.prepare("SELECT app, sha, result FROM action_results ORDER BY app").all() as {
    app: string
    sha: string
    result: string
  }[]

test("the preview endpoint lists each app's status and url for the current head", async () => {
  const db = openDatabase(":memory:")
  seed(db)
  const res = await server(db).request(`/api/action/preview?repo_id=42&repo=acme/shop&pr=7&sha=${HEAD}`, {
    headers: { authorization: `Bearer ${mint()}` },
  })
  assert.equal(res.status, 200)
  assert.deepEqual(await res.json(), {
    pr: 7,
    sha: HEAD,
    apps: {
      api: { status: "failed", url: null },
      web: { status: "ready", url: "https://web-shop-pr7.preview.example.com" },
    },
  })
})

test("results are stored, and a replayed token is refused across a restart", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pullcast-action-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, "pullcast.db")
  const token = mint()

  const first = openDatabase(path)
  seed(first)
  const res = await post(server(first), token)
  assert.equal(res.status, 200)
  assert.deepEqual(await res.json(), { accepted: true, apps: ["web"] })
  assert.deepEqual(
    stored(first).map((r) => [r.app, r.sha, JSON.parse(r.result).fields[0].value]),
    [["web", HEAD, "120 kB"]],
  )
  first.close()

  const second = openDatabase(path)
  t.after(() => second.close())
  const replay = await post(server(second), token)
  assert.equal(replay.status, 401)
  assert.equal(((await replay.json()) as { error: string }).error, "replayed_token")
})

test("results for an old sha are dropped, even when a push lands while they are checked", async () => {
  const db = openDatabase(":memory:")
  const store = seed(db)

  const old = await post(server(db), mint(), results(NEXT))
  assert.equal(old.status, 409)

  const pushMidway = github([HEAD], () => store.savePr({ ...store.pr(42, 7)!, head_sha: NEXT }))
  const raced = await post(server(db, pushMidway), mint())
  assert.equal(raced.status, 409)
  assert.equal(((await raced.json()) as { error: string }).error, "stale_sha")
  assert.deepEqual(stored(db), [])
})

test("a token whose sha is not a merge commit of the head is refused", async () => {
  const db = openDatabase(":memory:")
  seed(db)
  const res = await post(server(db, github(["d".repeat(40)])), mint())
  assert.equal(res.status, 403)
  assert.equal(((await res.json()) as { error: string }).error, "claims_mismatch")
})

test("a stranger's token is refused before the body is read", async () => {
  const db = openDatabase(":memory:")
  seed(db)
  let pulled = false
  const body = new ReadableStream(
    {
      pull(controller) {
        pulled = true
        controller.enqueue(new TextEncoder().encode(JSON.stringify(results())))
        controller.close()
      },
    },
    { highWaterMark: 0 },
  )
  const res = await server(db).request("/api/action/results", {
    method: "POST",
    headers: { authorization: `Bearer ${mint({ repository: "evil/shop", repository_id: "666" })}` },
    body,
    duplex: "half",
  } as RequestInit)
  assert.equal(res.status, 403)
  assert.equal(((await res.json()) as { error: string }).error, "repo_not_installed")
  assert.equal(pulled, false)
})

test("a chunked body over the cap is refused without spending the token", async () => {
  const db = openDatabase(":memory:")
  seed(db)
  const app = server(db)
  const token = mint()
  const chunk = new Uint8Array(1024 * 1024)
  let sent = 0
  const body = new ReadableStream(
    {
      pull(controller) {
        if (sent++ === 13) controller.close()
        else controller.enqueue(chunk)
      },
    },
    { highWaterMark: 0 },
  )
  const res = await app.request("/api/action/results", {
    method: "POST",
    headers: { authorization: `Bearer ${token}` },
    body,
    duplex: "half",
  } as RequestInit)
  assert.equal(res.status, 413)
  assert.equal(((await res.json()) as { error: string }).error, "payload_too_large")
  assert.ok(sent <= 13)
  assert.equal((await post(app, token)).status, 200)
})

test("the preview endpoint is bound to the open PR's current head", async () => {
  const db = openDatabase(":memory:")
  const store = seed(db)
  store.savePr({ ...store.pr(42, 7)!, pr_number: 8, branch: "other" })
  const app = server(db)
  const get = (sha: string) =>
    app.request(`/api/action/preview?repo_id=42&repo=acme/shop&pr=7&sha=${sha}`, {
      headers: { authorization: `Bearer ${mint()}` },
    })
  assert.equal((await get(NEXT)).status, 409)
  store.savePr({ ...store.pr(42, 7)!, open: 0 })
  assert.equal((await get(HEAD)).status, 404)
})

test("results for an app that was torn down are refused", async () => {
  const db = openDatabase(":memory:")
  const store = seed(db)
  store.update(store.app(42, 7, "web")!, { status: "torn-down" })
  const res = await post(server(db), mint())
  assert.equal(res.status, 422)
  assert.deepEqual(stored(db), [])
})

test("spent tokens are forgotten once they expire", () => {
  const db = openDatabase(":memory:")
  let now = NOW
  const replay = createReplayStore(db, () => now)
  assert.equal(replay.remember("a", NOW / 1000 + 60), true)
  now += 61_000
  assert.equal(replay.remember("b", now / 1000 + 60), true)
  assert.deepEqual(
    db
      .prepare("SELECT jti FROM action_tokens")
      .all()
      .map((r) => r.jti),
    ["b"],
  )
})

test("the server answers the Action's token-only POST instead of refusing it as cross-site", async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), "pullcast-action-serve-"))
  t.after(() => rmSync(dataDir, { recursive: true, force: true }))
  const server = await startServer({
    dataDir,
    port: 0,
    hostname: "127.0.0.1",
    env: { PULLCAST_SECRET_KEY: randomBytes(32).toString("base64") },
    log: createLogger(() => {}),
    handler: async () => {},
  })
  t.after(() => server.close())
  const res = await fetch(`http://127.0.0.1:${server.address.port}/api/action/results`, {
    method: "POST",
    headers: { authorization: "Bearer nope" },
    body: "{}",
  })
  assert.equal(res.status, 401)
  assert.equal(((await res.json()) as { error: string }).error, "invalid_token")
})

const errorOf = async (res: Response) => ((await res.json()) as { error: string }).error

test("a GitHub outage on the merge-commit check is a retryable 503 that leaves the token unspent", async () => {
  const db = openDatabase(":memory:")
  seed(db)
  let down = true
  const gh = github([HEAD], () => {
    if (down) throw new GitHubError(502, "GET", "/repos/acme/shop/commits/x", "Bad Gateway")
  })
  const app = server(db, gh)
  const token = mint()
  const res = await post(app, token)
  assert.equal(res.status, 503)
  assert.equal(await errorOf(res), "unavailable")
  down = false
  assert.equal((await post(app, token)).status, 200)
})

test("an unapproved fork PR has no preview for the Action", async () => {
  const db = openDatabase(":memory:")
  const store = seed(db)
  store.savePr({ ...store.pr(42, 7)!, fork: 1, approved_sha: null })
  const get = () =>
    server(db).request(`/api/action/preview?repo_id=42&repo=acme/shop&pr=7&sha=${HEAD}`, {
      headers: { authorization: `Bearer ${mint()}` },
    })
  assert.equal((await get()).status, 404)
  store.savePr({ ...store.pr(42, 7)!, approved_sha: NEXT })
  assert.equal((await get()).status, 404, "approval of an older commit doesn't carry over")
  store.savePr({ ...store.pr(42, 7)!, approved_sha: HEAD })
  assert.equal((await get()).status, 200)
})

test("one token can't drive two uploads at once, bodies in flight are capped, and a 413 closes the connection", async () => {
  const db = openDatabase(":memory:")
  seed(db)
  const app = server(db, undefined, 1)
  let release = () => {}
  const held = new Promise<void>((resolve) => {
    release = resolve
  })
  const slow = new ReadableStream(
    {
      async pull(controller) {
        await held
        controller.enqueue(new TextEncoder().encode(JSON.stringify(results())))
        controller.close()
      },
    },
    { highWaterMark: 0 },
  )
  const token = mint()
  const first = app.request("/api/action/results", {
    method: "POST",
    headers: { authorization: `Bearer ${token}` },
    body: slow,
    duplex: "half",
  } as RequestInit)
  await new Promise((resolve) => setTimeout(resolve, 10))
  const twin = await post(app, token)
  assert.equal(twin.status, 401)
  assert.equal(await errorOf(twin), "replayed_token")
  const other = await post(app, mint())
  assert.equal(other.status, 503)
  assert.equal(await errorOf(other), "unavailable")
  release()
  assert.equal((await first).status, 200)
  assert.equal((await post(app, mint())).status, 200, "the slot is free again")

  const big = await app.request("/api/action/results", {
    method: "POST",
    headers: { authorization: `Bearer ${mint()}`, "content-length": String(13 * 1024 * 1024) },
    body: "{}",
  })
  assert.equal(big.status, 413)
  assert.equal(big.headers.get("connection"), "close")
})

test("results are not stored for an app torn down or a PR closed while they were checked", async () => {
  for (const change of ["teardown", "close"] as const) {
    const db = openDatabase(":memory:")
    const store = seed(db)
    const gh = github([HEAD], () => {
      if (change === "teardown") store.update(store.app(42, 7, "web")!, { teardown: 1 })
      else store.savePr({ ...store.pr(42, 7)!, open: 0 })
    })
    const res = await post(server(db, gh), mint())
    assert.equal(res.status, 404, change)
    assert.equal(await errorOf(res), "preview_not_found")
    assert.deepEqual(stored(db), [])
  }
})

test("a second post replaces an app's results", async () => {
  const db = openDatabase(":memory:")
  seed(db)
  const app = server(db)
  await post(app, mint())
  const again = results()
  again.apps.web.fields[0]!.value = "99 kB"
  assert.equal((await post(app, mint(), again)).status, 200)
  assert.deepEqual(
    stored(db).map((r) => JSON.parse(r.result).fields[0].value),
    ["99 kB"],
  )
})

test("the preview lists live apps only, an unhealthy one as failed, and an unknown PR is a 404", async () => {
  const db = openDatabase(":memory:")
  const store = seed(db)
  store.update(store.app(42, 7, "api")!, { status: "unhealthy" })
  store.insertApp({
    repo_id: 42,
    pr_number: 7,
    app: "old",
    connection: "keep",
    spec: store.app(42, 7, "web")!.spec,
    status: "torn-down",
  })
  const get = (pr: number) =>
    server(db).request(`/api/action/preview?repo_id=42&repo=acme/shop&pr=${pr}&sha=${HEAD}`, {
      headers: { authorization: `Bearer ${mint()}` },
    })
  const res = await get(7)
  assert.deepEqual(((await res.json()) as { apps: object }).apps, {
    api: { status: "failed", url: null },
    web: { status: "ready", url: "https://web-shop-pr7.preview.example.com" },
  })
  const missing = await get(8)
  assert.equal(missing.status, 404)
  assert.equal(await errorOf(missing), "preview_not_found")
})
