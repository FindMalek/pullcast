import assert from "node:assert/strict"
import { generateKeyPairSync, randomBytes } from "node:crypto"
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { test } from "node:test"
import { createLogger, startServer } from "../../src/server/index.ts"

const PUBLIC = "https://pullcast.example.test"
const PEM = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs1", format: "pem" })
const CONVERSION = {
  id: 4242,
  slug: "pullcast-abc123",
  name: "pullcast-abc123",
  html_url: "https://github.com/apps/pullcast-abc123",
  owner: { login: "owner", id: 7, type: "User" },
  client_id: "Iv1.client",
  client_secret: "client-secret-value",
  webhook_secret: "webhook-secret-value",
  pem: PEM,
}

type Route = (url: URL, init: RequestInit | undefined) => Response | undefined
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })

async function boot(t: { after(fn: () => unknown): void }, env: Record<string, string> = {}, routes: Route[] = []) {
  const dataDir = mkdtempSync(join(tmpdir(), "pullcast-admin-"))
  t.after(() => rmSync(dataDir, { recursive: true, force: true }))
  const lines: string[] = []
  const calls: { url: URL; init: RequestInit | undefined }[] = []
  const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input))
    calls.push({ url, init })
    for (const route of routes) {
      const res = route(url, init)
      if (res) return res
    }
    if (url.pathname.startsWith("/app-manifests/good/conversions")) return json(CONVERSION, 201)
    if (url.pathname.startsWith("/app-manifests/")) return json({ message: "Not Found" }, 404)
    if (url.href === "https://github.com/login/oauth/access_token") {
      const code = JSON.parse(String(init?.body)).code as string
      return json({ access_token: `token-for-${code}` })
    }
    if (url.href === "https://api.github.com/user") {
      const auth = new Headers(init?.headers).get("authorization") ?? ""
      if (auth.endsWith("token-for-owner")) return json({ id: 7, login: "owner" })
      if (auth.endsWith("token-for-friend")) return json({ id: 99, login: "Friend" })
      return json({ id: 8, login: "stranger" })
    }
    if (url.pathname === "/app/installations") return json([{ id: 1, account: { login: "owner", type: "User" } }])
    return json({ message: "unexpected" }, 500)
  }) as typeof fetch

  const server = await startServer({
    dataDir,
    port: 0,
    hostname: "127.0.0.1",
    env: { PULLCAST_SECRET_KEY: randomBytes(32).toString("base64"), PULLCAST_PUBLIC_URL: PUBLIC, ...env },
    log: createLogger((line) => lines.push(line)),
    fetch: fakeFetch,
  })
  t.after(() => server.close())
  const base = `http://127.0.0.1:${server.address.port}`
  const get = (path: string, cookie = "") => fetch(`${base}${path}`, { redirect: "manual", headers: { cookie } })
  const post = (path: string, form: Record<string, string>, headers: Record<string, string>) =>
    fetch(`${base}${path}`, {
      method: "POST",
      redirect: "manual",
      headers: { "content-type": "application/x-www-form-urlencoded", ...headers },
      body: new URLSearchParams(form).toString(),
    })
  return { dataDir, lines, calls, get, post, token: () => readFileSync(join(dataDir, "setup-token"), "utf8").trim() }
}

const cookiePair = (res: Response, name: string) => {
  const raw = res.headers.getSetCookie().find((c) => c.startsWith(`__Host-${name}=`))
  return raw ? { raw, pair: raw.split(";")[0] as string } : undefined
}

const decodeEntities = (s: string) => s.replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))

async function setUp(env: Awaited<ReturnType<typeof boot>>) {
  const res = await env.get(`/setup?token=${env.token()}`)
  const state = cookiePair(res, "pullcast_setup")
  assert.ok(state)
  const done = await env.get(`/setup/callback?code=good&state=${state.pair.split("=")[1]}`, state.pair)
  assert.equal(done.status, 200)
  return done
}

async function signIn(env: Awaited<ReturnType<typeof boot>>, who: string) {
  const login = await env.get("/auth/login")
  const oauth = cookiePair(login, "pullcast_oauth")
  assert.ok(oauth)
  const state = new URL(login.headers.get("location") ?? "").searchParams.get("state")
  return env.get(`/auth/callback?code=${who}&state=${state}`, oauth.pair)
}

test("setup refuses without the setup token and prints it to the log", async (t) => {
  const env = await boot(t)
  assert.equal((await env.get("/setup")).status, 403)
  assert.equal((await env.get("/setup?token=wrong")).status, 403)
  const token = env.token()
  assert.ok(env.lines.some((line) => line.includes(`${PUBLIC}/setup?token=${token}`)))

  const res = await env.get(`/setup?token=${token}`)
  assert.equal(res.status, 200)
  assert.match(res.headers.get("content-security-policy") ?? "", /default-src 'none'.*frame-ancestors 'none'/)
  assert.equal(res.headers.get("referrer-policy"), "no-referrer")
  assert.equal(res.headers.get("access-control-allow-origin"), null)
  const state = cookiePair(res, "pullcast_setup")
  assert.match(
    state?.raw ?? "",
    /^__Host-pullcast_setup=[\w-]+; Path=\/; Secure; HttpOnly; SameSite=Lax; Max-Age=3600$/,
  )
})

test("the manifest asks for exactly the spec's permissions and events", async (t) => {
  const env = await boot(t)
  const html = await (await env.get(`/setup?token=${env.token()}`)).text()
  const action = decodeEntities(/<form method="post" action="([^"]+)"/.exec(html)?.[1] ?? "")
  assert.match(action, /^https:\/\/github\.com\/settings\/apps\/new\?state=[\w-]+$/)
  const manifest = JSON.parse(decodeEntities(/name="manifest" value="([^"]+)"/.exec(html)?.[1] ?? ""))
  assert.match(manifest.name, /^pullcast-[a-z0-9]{6}$/)
  assert.deepEqual(
    { ...manifest, name: undefined },
    {
      name: undefined,
      url: PUBLIC,
      description: "Pull request previews on your own server.",
      hook_attributes: { url: `${PUBLIC}/webhooks/github`, active: true },
      redirect_url: `${PUBLIC}/setup/callback`,
      callback_urls: [`${PUBLIC}/auth/callback`],
      public: false,
      request_oauth_on_install: false,
      default_permissions: {
        checks: "write",
        deployments: "write",
        pull_requests: "write",
        issues: "write",
        contents: "read",
        metadata: "read",
      },
      default_events: ["pull_request", "issue_comment"],
    },
  )

  const org = await (await env.get(`/setup?token=${env.token()}&org=acme-inc`)).text()
  assert.match(org, /action="https:\/\/github\.com\/organizations\/acme-inc\/settings\/apps\/new\?state=/)
  assert.equal((await env.get(`/setup?token=${env.token()}&org=${encodeURIComponent("a/../x")}`)).status, 400)
})

test("the callback stores the App encrypted, never renders its secrets, and locks setup", async (t) => {
  const env = await boot(t)
  const token = env.token()
  const setup = await env.get(`/setup?token=${token}`)
  const state = cookiePair(setup, "pullcast_setup")
  assert.ok(state)
  const value = state.pair.split("=")[1]

  assert.equal((await env.get(`/setup/callback?code=good&state=${value}`)).status, 403, "no cookie")
  assert.equal((await env.get(`/setup/callback?code=good&state=other`, state.pair)).status, 403, "state mismatch")
  assert.equal((await env.get(`/setup/callback?code=expired&state=${value}`, state.pair)).status, 502)

  const done = await env.get(`/setup/callback?code=good&state=${value}`, state.pair)
  assert.equal(done.status, 200)
  const html = await done.text()
  assert.match(html, /apps\/pullcast-abc123\/installations\/new/)
  for (const secret of [CONVERSION.client_secret, CONVERSION.webhook_secret, "PRIVATE KEY"]) {
    assert.ok(!html.includes(secret))
    assert.ok(!env.lines.join("\n").includes(secret))
  }
  const conversion = env.calls.find((c) => c.url.pathname === "/app-manifests/good/conversions")
  assert.equal(conversion?.init?.method, "POST")

  const db = new DatabaseSync(join(env.dataDir, "pullcast.db"), { readOnly: true })
  const rows = db.prepare("SELECT scope, name, value FROM secrets").all() as {
    scope: string
    name: string
    value: Uint8Array
  }[]
  db.close()
  assert.ok(rows.some((r) => r.scope === "app" && r.name === "webhook_secret"))
  for (const row of rows) {
    const blob = Buffer.from(row.value).toString("latin1")
    for (const secret of [CONVERSION.webhook_secret, CONVERSION.client_secret, "PRIVATE KEY"]) {
      assert.ok(!blob.includes(secret), `${row.scope}/${row.name} stored in plaintext`)
    }
  }

  assert.equal(existsSync(join(env.dataDir, "setup-token")), false)
  assert.equal((await env.get(`/setup?token=${token}`)).status, 410)
  assert.equal((await env.get(`/setup/callback?code=good&state=${value}`, state.pair)).status, 410)
})

test("only the App owner or a listed admin can open admin, with a host-only session cookie", async (t) => {
  const env = await boot(t, { PULLCAST_ADMINS: "friend" })
  await setUp(env)
  const anonymous = await (await env.get("/admin")).text()
  assert.match(anonymous, /Sign in with GitHub/)

  const login = await env.get("/auth/login")
  const authorize = new URL(login.headers.get("location") ?? "")
  assert.equal(authorize.origin + authorize.pathname, "https://github.com/login/oauth/authorize")
  assert.equal(authorize.searchParams.get("client_id"), "Iv1.client")
  assert.equal(authorize.searchParams.get("redirect_uri"), `${PUBLIC}/auth/callback`)

  const forged = await env.get("/auth/callback?code=owner&state=forged", cookiePair(login, "pullcast_oauth")?.pair)
  assert.equal(forged.status, 403)

  const stranger = await signIn(env, "stranger")
  assert.equal(stranger.status, 403)
  assert.equal(cookiePair(stranger, "pullcast_session"), undefined)

  const friend = await signIn(env, "friend")
  assert.equal(friend.status, 303)

  const owner = await signIn(env, "owner")
  assert.equal(owner.status, 303)
  const session = cookiePair(owner, "pullcast_session")
  assert.match(
    session?.raw ?? "",
    /^__Host-pullcast_session=[\w-]+; Path=\/; Secure; HttpOnly; SameSite=Lax; Max-Age=43200$/,
  )
  assert.ok(!(session?.raw ?? "").includes("Domain"))
  const html = await (await env.get("/admin", session?.pair)).text()
  assert.match(html, /Signed in as owner/)
  assert.match(html, /<td>owner<\/td><td>User<\/td>/)
})

test("admin mutations need a same-origin request and the session's CSRF token", async (t) => {
  const env = await boot(t, {}, [
    (url, init) =>
      url.href === "https://dokploy.example.test/api/project.all"
        ? new Headers(init?.headers).get("x-api-key") === "dokploy-key-value"
          ? json([{ projectId: "p1" }])
          : json({ message: "unauthorized" }, 401)
        : undefined,
  ])
  await setUp(env)
  const session = cookiePair(await signIn(env, "owner"), "pullcast_session")?.pair ?? ""
  const page = await (await env.get("/admin", session)).text()
  const csrf = decodeEntities(/name="csrf" value="([^"]+)"/.exec(page)?.[1] ?? "")
  const form = { csrf, url: "https://dokploy.example.test/", apiKey: "dokploy-key-value" }
  const sameOrigin = { cookie: session, "sec-fetch-site": "same-origin" }

  assert.equal(
    (await env.post("/admin/provider", form, { cookie: session, "sec-fetch-site": "cross-site" })).status,
    403,
  )
  assert.equal(
    (await env.post("/admin/provider", form, { cookie: session, "sec-fetch-site": "same-site" })).status,
    403,
  )
  assert.equal(
    (await env.post("/admin/provider", form, { cookie: session })).status,
    403,
    "no fetch metadata, no origin",
  )
  assert.equal((await env.post("/admin/provider", form, { cookie: session, origin: "https://evil.test" })).status, 403)
  assert.equal((await env.post("/admin/provider", { ...form, csrf: "forged" }, sameOrigin)).status, 403)
  assert.equal((await env.post("/admin/provider", { ...form, csrf: "" }, sameOrigin)).status, 403)
  assert.equal((await env.post("/admin/provider", form, { "sec-fetch-site": "same-origin" })).status, 401)
  assert.doesNotMatch(await (await env.get("/admin", session)).text(), /dokploy\.example\.test/)

  const saved = await env.post("/admin/provider", form, { cookie: session, origin: PUBLIC })
  assert.equal(saved.status, 303)
  assert.equal(saved.headers.get("location"), "/admin?saved=provider")
  const admin = await (await env.get("/admin?saved=provider", session)).text()
  assert.match(admin, /value="https:\/\/dokploy\.example\.test"/)
  assert.match(admin, /set; leave empty to keep/)

  const moved = { csrf, url: "https://evil.test", apiKey: "" }
  assert.match(
    await (await env.post("/admin/provider", moved, sameOrigin)).text(),
    /API key again when the URL changes/,
  )
  const kept = await env.post("/admin/provider", { ...moved, url: "https://dokploy.example.test" }, sameOrigin)
  assert.equal(kept.status, 303)

  const tested = await (await env.post("/admin/provider/test", { csrf }, sameOrigin)).text()
  assert.match(tested, /Connected: Dokploy answered with 1 project/)

  for (const html of [admin, tested]) {
    for (const secret of ["dokploy-key-value", CONVERSION.client_secret, CONVERSION.webhook_secret, "PRIVATE KEY"]) {
      assert.ok(!html.includes(secret), `rendered ${secret}`)
    }
  }

  assert.equal((await env.post("/auth/logout", { csrf }, sameOrigin)).status, 303)
  assert.match(await (await env.get("/admin", session)).text(), /Sign in with GitHub/)
})
