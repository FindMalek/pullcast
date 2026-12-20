import assert from "node:assert/strict"
import { createHash, createHmac, generateKeyPairSync, randomBytes } from "node:crypto"
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { test } from "node:test"
import { createLogger, createSecretStore, openDatabase, startServer } from "../../src/server/index.ts"

const PUBLIC = "https://pullcast.example.test"
const ACCOUNT_IDS: Record<string, number> = { acme: 1001, evil: 2002, friend: 3003 }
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

async function boot(
  t: { after(fn: () => unknown): void },
  env: Record<string, string> = {},
  routes: Route[] = [],
  reuse?: { dataDir: string; key: string },
) {
  const dataDir = reuse?.dataDir ?? mkdtempSync(join(tmpdir(), "pullcast-admin-"))
  if (!reuse) t.after(() => rmSync(dataDir, { recursive: true, force: true }))
  const key = reuse?.key ?? randomBytes(32).toString("base64")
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
      if (auth.endsWith("token-for-digits")) return json({ id: 8, login: "99" })
      if (auth.endsWith("token-for-broken")) throw new TypeError("fetch failed")
      return json({ id: 8, login: "stranger" })
    }
    if (url.pathname === "/applications/Iv1.client/token" && init?.method === "DELETE") {
      return new Response(null, { status: 204 })
    }
    if (url.pathname === "/app/installations")
      return json([
        { id: 1, account: { login: "owner", id: 7, type: "User" } },
        ...Object.entries(ACCOUNT_IDS).map(([login, id]) => ({ id: 5, account: { login, id, type: "Organization" } })),
      ])
    if (url.pathname === "/repos/friend/shop/installation") return json({ id: 6 })
    if (url.pathname === "/app/installations/6/access_tokens" && init?.method === "POST") {
      return json({ token: "ghs_friend", expires_at: new Date(Date.now() + 3_600_000).toISOString() }, 201)
    }
    if (url.pathname === "/repos/friend/shop") return json({ id: 90, full_name: "friend/shop", owner: { id: 3003 } })
    if (/^\/repos\/[^/]+\/[^/]+\/installation$/.test(url.pathname)) return json({ message: "Not Found" }, 404)
    return json({ message: "unexpected" }, 500)
  }) as typeof fetch

  const server = await startServer({
    dataDir,
    port: 0,
    hostname: "127.0.0.1",
    env: { PULLCAST_SECRET_KEY: key, PULLCAST_PUBLIC_URL: PUBLIC, ...env },
    log: createLogger((line) => lines.push(line)),
    fetch: fakeFetch,
  })
  let closed = false
  const close = async () => {
    if (closed) return
    closed = true
    await server.close()
  }
  t.after(close)
  const base = `http://127.0.0.1:${server.address.port}`
  const get = (path: string, cookie = "") => fetch(`${base}${path}`, { redirect: "manual", headers: { cookie } })
  const post = (path: string, form: Record<string, string>, headers: Record<string, string>) =>
    fetch(`${base}${path}`, {
      method: "POST",
      redirect: "manual",
      headers: { "content-type": "application/x-www-form-urlencoded", ...headers },
      body: new URLSearchParams(form).toString(),
    })
  return {
    dataDir,
    key,
    close,
    base,
    lines,
    calls,
    get,
    post,
    token: () => readFileSync(join(dataDir, "setup-token"), "utf8").trim(),
  }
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
  const pkce = cookiePair(login, "pullcast_pkce")
  assert.ok(pkce)
  const state = new URL(login.headers.get("location") ?? "").searchParams.get("state")
  return env.get(`/auth/callback?code=${who}&state=${state}`, `${oauth.pair}; ${pkce.pair}`)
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
      default_events: ["pull_request", "issue_comment", "repository"],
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
  const dokploy = createServer((req, res) => {
    const ok = req.url === "/api/project.all" && req.headers["x-api-key"] === "dokploy-key-value"
    res.writeHead(ok ? 200 : 401, { "content-type": "application/json" })
    res.end(JSON.stringify(ok ? [{ projectId: "p1" }] : { message: "unauthorized" }))
  })
  await new Promise<void>((resolve) => dokploy.listen(0, "127.0.0.1", resolve))
  t.after(() => dokploy.close())
  const dokployUrl = `http://127.0.0.1:${(dokploy.address() as AddressInfo).port}`
  const env = await boot(t)
  await setUp(env)
  const session = cookiePair(await signIn(env, "owner"), "pullcast_session")?.pair ?? ""
  const page = await (await env.get("/admin", session)).text()
  const csrf = decodeEntities(/name="csrf" value="([^"]+)"/.exec(page)?.[1] ?? "")
  const form = { csrf, url: `${dokployUrl}/`, apiKey: "dokploy-key-value" }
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
  assert.ok(!(await (await env.get("/admin", session)).text()).includes(dokployUrl))

  const saved = await env.post("/admin/provider", form, { cookie: session, origin: PUBLIC })
  assert.equal(saved.status, 303)
  assert.equal(saved.headers.get("location"), "/admin?saved=provider")
  const admin = await (await env.get("/admin?saved=provider", session)).text()
  assert.ok(admin.includes(`value="${dokployUrl}"`))
  assert.match(admin, /set; leave empty to keep/)

  const moved = { csrf, url: "https://evil.test", apiKey: "" }
  assert.match(
    await (await env.post("/admin/provider", moved, sameOrigin)).text(),
    /API key again when the URL changes/,
  )
  const kept = await env.post("/admin/provider", { ...moved, url: dokployUrl }, sameOrigin)
  assert.equal(kept.status, 303)

  const tested = await (await env.post("/admin/provider/test", { csrf }, sameOrigin)).text()
  assert.match(
    tested,
    /Connected: Dokploy answered with 1 project/,
    env.lines.filter((l) => l.includes("dokploy")).join("\n"),
  )
  assert.match(tested, /plain http/)

  const metadata = { csrf, url: "http://169.254.169.254", apiKey: "k" }
  assert.match(await (await env.post("/admin/provider", metadata, sameOrigin)).text(), /not a link-local/)

  for (const html of [admin, tested]) {
    for (const secret of ["dokploy-key-value", CONVERSION.client_secret, CONVERSION.webhook_secret, "PRIVATE KEY"]) {
      assert.ok(!html.includes(secret), `rendered ${secret}`)
    }
  }

  assert.equal((await env.post("/auth/logout", { csrf }, sameOrigin)).status, 303)
  assert.match(await (await env.get("/admin", session)).text(), /Sign in with GitHub/)
})

test("a numeric PULLCAST_ADMINS entry matches only a user id, never an all-digit login", async (t) => {
  const env = await boot(t, { PULLCAST_ADMINS: "99" })
  await setUp(env)
  const digits = await signIn(env, "digits")
  assert.equal(digits.status, 403)
  assert.equal(cookiePair(digits, "pullcast_session"), undefined)
  assert.equal((await signIn(env, "friend")).status, 303)
})

test("removing an admin from PULLCAST_ADMINS ends their session at once", async (t) => {
  const first = await boot(t, { PULLCAST_ADMINS: "friend" })
  await setUp(first)
  const session = cookiePair(await signIn(first, "friend"), "pullcast_session")?.pair ?? ""
  assert.match(await (await first.get("/admin", session)).text(), /Signed in as Friend/)
  assert.ok(first.lines.some((line) => line.includes("PULLCAST_ADMINS lists logins")))
  await first.close()

  const second = await boot(t, { PULLCAST_ADMINS: "" }, [], { dataDir: first.dataDir, key: first.key })
  assert.match(await (await second.get("/admin", session)).text(), /Sign in with GitHub/)
  const db = new DatabaseSync(join(first.dataDir, "pullcast.db"), { readOnly: true })
  assert.equal((db.prepare("SELECT count(*) AS n FROM sessions").get() as { n: number }).n, 0)
  db.close()
})

test("sign-in uses PKCE and revokes the GitHub token once the user is known", async (t) => {
  const env = await boot(t)
  await setUp(env)
  const login = await env.get("/auth/login")
  const authorize = new URL(login.headers.get("location") ?? "")
  assert.equal(authorize.searchParams.get("code_challenge_method"), "S256")
  const challenge = authorize.searchParams.get("code_challenge")
  const oauth = cookiePair(login, "pullcast_oauth")?.pair ?? ""
  const pkce = cookiePair(login, "pullcast_pkce")?.pair ?? ""
  const state = authorize.searchParams.get("state")
  assert.equal((await env.get(`/auth/callback?code=owner&state=${state}`, oauth)).status, 403, "no verifier cookie")
  const done = await env.get(`/auth/callback?code=owner&state=${state}`, `${oauth}; ${pkce}`)
  assert.equal(done.status, 303)

  const exchange = env.calls.find((c) => c.url.href === "https://github.com/login/oauth/access_token")
  const verifier = JSON.parse(String(exchange?.init?.body)).code_verifier as string
  assert.equal(createHash("sha256").update(verifier).digest("base64url"), challenge)
  const revoke = env.calls.find((c) => c.url.pathname === "/applications/Iv1.client/token")
  assert.equal(revoke?.init?.method, "DELETE")
  assert.deepEqual(JSON.parse(String(revoke?.init?.body)), { access_token: "token-for-owner" })
})

test("setup refuses to build a manifest without PULLCAST_PUBLIC_URL, whatever the Host header says", async (t) => {
  const env = await boot(t, { PULLCAST_PUBLIC_URL: "" })
  const res = await fetch(`${env.base}/setup?token=${env.token()}`, { headers: { "x-forwarded-proto": "https" } })
  assert.equal(res.status, 503)
  const body = await res.text()
  assert.doesNotMatch(body, /name="manifest"/)
  assert.match(body, /restart, then reload this page/)
})

async function adminSession(env: Awaited<ReturnType<typeof boot>>) {
  await setUp(env)
  const session = cookiePair(await signIn(env, "owner"), "pullcast_session")?.pair ?? ""
  const html = await (await env.get("/admin", session)).text()
  const csrf = decodeEntities(/name="csrf" value="([^"]+)"/.exec(html)?.[1] ?? "")
  return { session, csrf, sameOrigin: { cookie: session, "sec-fetch-site": "same-origin" } }
}

const githubRepo: Route = (url, init) => {
  if (/^\/repos\/acme\/(shop|tagged)\/installation$/.test(url.pathname)) return json({ id: 5 })
  if (url.pathname === "/repos/acme/tagged")
    return json({ id: 78, full_name: "acme/<i>tagged</i>", owner: { id: 1001 } })
  if (url.pathname === "/repos/acme/stringy/installation") return json({ id: 5 })
  if (url.pathname === "/repos/acme/stringy") return json({ id: "80", full_name: "acme/stringy", owner: { id: 1001 } })
  if (url.pathname === "/repos/acme/moved/installation") return json({ id: 5 })
  if (url.pathname === "/repos/acme/moved") return json({ id: 81, full_name: "acme/moved", owner: { id: 2002 } })
  if (url.pathname === "/repos/acme/weird/installation") return json({ id: "5" })
  if (url.pathname === "/repos/acme/weird") return json({ id: 79, full_name: "acme/weird", owner: { id: 1001 } })
  if (url.pathname === "/app/installations/5/access_tokens" && init?.method === "POST") {
    return json({ token: "ghs_installation", expires_at: new Date(Date.now() + 3_600_000).toISOString() }, 201)
  }
  if (url.pathname === "/repos/acme/shop") return json({ id: 77, full_name: "acme/shop", owner: { id: 1001 } })
  if (url.pathname.startsWith("/repos/")) return json({ message: "Not Found" }, 404)
  return undefined
}

test("the new settings forms need a same-origin request and the session's CSRF token", async (t) => {
  const env = await boot(t)
  const { csrf, session, sameOrigin } = await adminSession(env)
  const forms: [string, Record<string, string>][] = [
    ["/admin/previews", { domain: "preview.example.com", serverId: "" }],
    ["/admin/allowlist", { allow: "acme" }],
    ["/admin/secrets", { repo: "acme/shop", name: "DB_URL", value: "v" }],
    ["/admin/secrets/delete", { repoId: "77", name: "DB_URL" }],
  ]
  for (const [path, form] of forms) {
    assert.equal(
      (await env.post(path, { ...form, csrf }, { cookie: session, "sec-fetch-site": "cross-site" })).status,
      403,
      path,
    )
    assert.equal((await env.post(path, { ...form, csrf: "forged" }, sameOrigin)).status, 403, path)
    assert.equal((await env.post(path, { ...form, csrf }, { "sec-fetch-site": "same-origin" })).status, 401, path)
  }
  const html = await (await env.get("/admin", session)).text()
  assert.match(html, /No repo secrets yet/)
  assert.doesNotMatch(html, /value="preview\.example\.com"/, "nothing was saved")
})

test("an admin sets the preview domain, server id and allowed repos, and bad input is refused", async (t) => {
  const env = await boot(t)
  const { csrf, session, sameOrigin } = await adminSession(env)
  const bad = await env.post("/admin/previews", { csrf, domain: "https://x", serverId: "" }, sameOrigin)
  assert.match(await bad.text(), /must be a hostname/)
  assert.match(
    await (await env.post("/admin/previews", { csrf, domain: "p.example.com", serverId: "a b" }, sameOrigin)).text(),
    /server id/,
  )
  const saved = await env.post(
    "/admin/previews",
    { csrf, domain: "Preview.Example.com", serverId: "srv_1" },
    sameOrigin,
  )
  assert.equal(saved.headers.get("location"), "/admin?saved=previews")
  assert.match(
    await (await env.post("/admin/allowlist", { csrf, allow: "acme\n<b>x</b>" }, sameOrigin)).text(),
    /Not an owner or owner\/repo: <code>&#60;b&#62;x&#60;\/b&#62;<\/code>/,
  )
  assert.equal((await env.post("/admin/allowlist", { csrf, allow: "acme\nfriend/shop" }, sameOrigin)).status, 303)

  const html = await (await env.get("/admin?saved=allowlist", session)).text()
  assert.match(html, /Allowed repos saved/)
  assert.match(html, /value="preview\.example\.com"/)
  assert.match(html, /value="srv_1"/)
  assert.match(html, /acme\nfriend\/shop<\/textarea>/)
})

test("repo secrets are encrypted, keyed by repo id, write-only, and only for allowed repos", async (t) => {
  const env = await boot(t, {}, [githubRepo])
  const { csrf, session, sameOrigin } = await adminSession(env)
  const value = "postgres://user:very-secret-pw@db/app"
  const set = (form: Record<string, string>) => env.post("/admin/secrets", { csrf, ...form }, sameOrigin)

  assert.match(await (await set({ repo: "acme/shop", name: "DB_URL", value })).text(), /allowed repos first/)
  await env.post("/admin/allowlist", { csrf, allow: "acme" }, sameOrigin)
  assert.match(await (await set({ repo: "acme/shop", name: "9BAD", value })).text(), /Secret names/)
  assert.match(await (await set({ repo: "acme/shop", name: "DB_URL", value: "" })).text(), /1 byte to 8 KB/)
  assert.match(await (await set({ repo: "acme/gone", name: "DB_URL", value })).text(), /Is the App installed/)
  const ok = await set({ repo: "acme/shop", name: "DB_URL", value })
  assert.equal(ok.headers.get("location"), "/admin?saved=secret")

  const html = await (await env.get("/admin", session)).text()
  assert.match(html, /<td>acme\/shop<\/td><td><code>DB_URL<\/code><\/td><td>set<\/td>/)
  assert.ok(!html.includes("very-secret-pw"), "the value is never rendered")
  assert.ok(!env.lines.join("\n").includes("very-secret-pw"), "the value is never logged")

  await env.close()
  const db = new DatabaseSync(join(env.dataDir, "pullcast.db"))
  const row = db.prepare("SELECT value FROM secrets WHERE scope = 'repo:77' AND name = 'DB_URL'").get() as
    | { value: Uint8Array }
    | undefined
  assert.ok(row, "stored under repo:<id>")
  assert.ok(!Buffer.from(row.value).toString("latin1").includes("very-secret-pw"), "encrypted at rest")
  db.close()

  const again = await boot(t, {}, [githubRepo], { dataDir: env.dataDir, key: env.key })
  const session2 = cookiePair(await signIn(again, "owner"), "pullcast_session")?.pair ?? ""
  const csrf2 = decodeEntities(
    /name="csrf" value="([^"]+)"/.exec(await (await again.get("/admin", session2)).text())?.[1] ?? "",
  )
  const removed = await again.post(
    "/admin/secrets/delete",
    { csrf: csrf2, repoId: "77", name: "DB_URL" },
    { cookie: session2, "sec-fetch-site": "same-origin" },
  )
  assert.equal(removed.headers.get("location"), "/admin?saved=secret-deleted")
  assert.match(await (await again.get("/admin", session2)).text(), /No repo secrets yet/)
})

test("installations are listed past the first page of 100", async (t) => {
  const page = (from: number, count: number) =>
    Array.from({ length: count }, (_, i) => ({
      id: from + i,
      account: { login: `org${from + i}`, type: "Organization" },
    }))
  const env = await boot(t, {}, [
    (url) => {
      if (url.pathname !== "/app/installations") return undefined
      if (url.searchParams.get("page") === "2") return json(page(101, 3))
      return new Response(JSON.stringify(page(1, 100)), {
        headers: {
          "content-type": "application/json",
          link: '<https://api.github.com/app/installations?per_page=100&page=2>; rel="next"',
        },
      })
    },
  ])
  const { session } = await adminSession(env)
  const html = await (await env.get("/admin", session)).text()
  assert.match(html, /<td>org103<\/td>/)
  assert.doesNotMatch(html, /Showing the first/)
})

test("the callback checks PULLCAST_PUBLIC_URL before GitHub converts the code", async (t) => {
  const first = await boot(t)
  const setup = await first.get(`/setup?token=${first.token()}`)
  const state = cookiePair(setup, "pullcast_setup")
  assert.ok(state)
  await first.close()

  const second = await boot(t, { PULLCAST_PUBLIC_URL: "" }, [], { dataDir: first.dataDir, key: first.key })
  const res = await second.get(`/setup/callback?code=good&state=${state.pair.split("=")[1]}`, state.pair)
  assert.equal(res.status, 503)
  assert.match(await res.text(), /restart, then reload this page/)
  assert.equal(
    second.calls.some((c) => c.url.pathname.startsWith("/app-manifests/")),
    false,
    "the code was spent while the server could not store the App",
  )
})

test("the sign-in token is revoked even when reading the user fails", async (t) => {
  const env = await boot(t)
  await setUp(env)
  const res = await signIn(env, "broken")
  assert.equal(res.status, 502)
  assert.match(await res.text(), /GitHub did not return the user/)
  const revoke = env.calls.find((c) => c.url.pathname === "/applications/Iv1.client/token")
  assert.deepEqual(JSON.parse(String(revoke?.init?.body)), { access_token: "token-for-broken" })
})

const installationsPage = (from: number, count: number) =>
  Array.from({ length: count }, (_, i) => ({
    id: from + i,
    account: { login: `org${from + i}`, type: "Organization" },
  }))

test("installation paging follows only api.github.com next links, up to 20 pages", async (t) => {
  let link = ""
  const env = await boot(t, {}, [
    (url) => {
      if (url.pathname !== "/app/installations") return undefined
      if (url.hostname !== "api.github.com") return json({ message: "followed a foreign link" }, 500)
      const page = Number(url.searchParams.get("page") ?? "1")
      return new Response(JSON.stringify(installationsPage(page * 1000, 1)), {
        headers: { "content-type": "application/json", link: link.replaceAll("{next}", String(page + 1)) },
      })
    },
  ])
  const { session } = await adminSession(env)
  const installationCalls = () => env.calls.filter((c) => c.url.pathname === "/app/installations")
  const render = async (value: string) => {
    link = value
    env.calls.length = 0
    return (await env.get("/admin", session)).text()
  }

  for (const hostile of [
    "https://evil.test/app/installations?page={next}",
    "https://api.github.com@evil.test/app/installations?page={next}",
    "https://user:pw@api.github.com/app/installations?page={next}",
    "https://api.github.com:8443/app/installations?page={next}",
    "https://api.github.com.evil.test/app/installations?page={next}",
    "http://api.github.com/app/installations?page={next}",
    "//evil.test/app/installations?page={next}",
    "/app/installations?page={next}",
  ]) {
    const html = await render(`<${hostile}>; rel="next"`)
    assert.equal(installationCalls().length, 1, hostile)
    assert.match(html, /<td>org1000<\/td>/, `${hostile}: the first page still shows`)
    assert.match(html, /Showing the first 1 installations/, hostile)
  }

  const prevOnly = await render('<https://api.github.com/app/installations?page={next}>; rel="prev"')
  assert.equal(installationCalls().length, 1)
  assert.doesNotMatch(prevOnly, /Showing the first/)

  const endless = await render('<https://api.github.com/app/installations?per_page=100&page={next}>; rel="next"')
  assert.equal(installationCalls().length, 20)
  assert.match(endless, /<td>org20000<\/td>/)
  assert.match(endless, /Showing the first 20 installations/)
})

test("an unknown saved notice shows nothing, not the object prototype", async (t) => {
  const env = await boot(t)
  const { session } = await adminSession(env)
  for (const key of ["constructor", "__proto__", "toString"]) {
    const html = await (await env.get(`/admin?saved=${key}`, session)).text()
    assert.doesNotMatch(html, /class="ok"|native code|object Object/, key)
  }
})

test("secret values up to 8 KB of any characters fit, longer ones get a clear error", async (t) => {
  const env = await boot(t, {}, [githubRepo])
  const { csrf, sameOrigin } = await adminSession(env)
  await env.post("/admin/allowlist", { csrf, allow: "acme" }, sameOrigin)
  const set = (value: string) => env.post("/admin/secrets", { csrf, repo: "acme/shop", name: "BIG", value }, sameOrigin)
  assert.equal((await set("é".repeat(4096))).status, 303, "8192 bytes")
  assert.match(await (await set("é".repeat(4097))).text(), /1 byte to 8 KB/)
  const huge = await set("x".repeat(100 * 1024))
  assert.equal(huge.status, 413)
  assert.match(await huge.text(), /limited to 8 KB/)
})

test("repo names, delete ids and GitHub's repo name are all checked before use", async (t) => {
  const env = await boot(t, {}, [githubRepo])
  const { csrf, session, sameOrigin } = await adminSession(env)
  await env.post("/admin/allowlist", { csrf, allow: "acme" }, sameOrigin)
  const set = (repo: string) => env.post("/admin/secrets", { csrf, repo, name: "TOKEN", value: "v-123456" }, sameOrigin)
  for (const repo of ["acme/..", "acme/.", "acme/a b", "acme/a?b"]) {
    assert.match(await (await set(repo)).text(), /Give the repo as owner\/repo/, repo)
  }
  assert.equal(env.calls.filter((c) => c.url.pathname.startsWith("/repos/")).length, 0)

  assert.equal((await set("acme/tagged")).status, 303)
  const html = await (await env.get("/admin", session)).text()
  assert.ok(!html.includes("<i>"), "GitHub's full name is escaped")
  assert.match(html, /acme\/&#60;i&#62;tagged/)

  const del = (repoId: string) =>
    env.post("/admin/secrets/delete", { csrf, repoId, name: "TOKEN" }, sameOrigin).then((r) => r.text())
  for (const id of ["0x4e", "1e2", " 78", "78.0", "-78"]) assert.match(await del(id), /Unknown secret/, id)
  assert.match(
    await (await env.post("/admin/secrets/delete", { csrf, repoId: "78", name: "not a name" }, sameOrigin)).text(),
    /Unknown secret/,
  )
  assert.match(await (await set("acme/weird")).text(), /Is the App installed/, "a non-numeric installation id")
  assert.match(await (await set("acme/stringy")).text(), /Is the App installed/, "a non-numeric repo id")
  assert.match(await (await set("acme/moved")).text(), /allowed repos first/, "matched on the owner id, not the name")
  const lookups = env.calls.filter((c) => c.url.pathname.endsWith("/installation"))
  assert.ok(
    lookups.length > 0 && lookups.every((c) => c.init?.redirect === "manual"),
    "GitHub redirects are not followed",
  )
  assert.equal((await env.post("/admin/secrets/delete", { csrf, repoId: "78", name: "TOKEN" }, sameOrigin)).status, 303)
  assert.match(await del("78"), /was not found/)
  assert.doesNotMatch(
    await (await env.get("/admin", session)).text(),
    /tagged/,
    "the repo is forgotten with its last secret",
  )
})

test("admin says how many events the allowlist dropped, until the list changes", async (t) => {
  const env = await boot(t)
  const { csrf, session, sameOrigin } = await adminSession(env)
  const body = JSON.stringify({
    action: "opened",
    number: 3,
    repository: { id: 9, name: "shop", owner: { login: "evil" } },
  })
  const res = await fetch(`${env.base}/webhooks/github`, {
    method: "POST",
    body,
    headers: {
      "x-github-event": "pull_request",
      "x-github-delivery": "drop-1",
      "x-hub-signature-256": `sha256=${createHmac("sha256", CONVERSION.webhook_secret).update(body).digest("hex")}`,
    },
  })
  assert.equal(res.status, 204)
  const html = await (await env.get("/admin", session)).text()
  assert.match(html, /1 event dropped \(repo not allowed\), latest from <code>evil\/shop<\/code>/)
  assert.match(html, /redeliver/)
  await env.post("/admin/allowlist", { csrf, allow: "evil" }, sameOrigin)
  assert.doesNotMatch(await (await env.get("/admin", session)).text(), /dropped \(repo not allowed\)/)
})

async function fakeDokploy(t: { after(fn: () => unknown): void }) {
  const dokploy = createServer((req, res) => {
    const ok = req.url === "/api/project.all" && req.headers["x-api-key"] === "dokploy-key-value"
    res.writeHead(ok ? 200 : 401, { "content-type": "application/json" })
    res.end(ok ? "[{}]" : "{}")
  })
  await new Promise<void>((resolve) => dokploy.listen(0, "127.0.0.1", resolve))
  t.after(() => dokploy.close())
  return `http://127.0.0.1:${(dokploy.address() as AddressInfo).port}`
}

test("the doctor endpoint answers only the owner's token, reports each check, and shows no secret", async (t) => {
  const env = await boot(t, {}, [githubRepo])
  const { csrf, sameOrigin } = await adminSession(env)
  const dokployUrl = await fakeDokploy(t)
  await env.post("/admin/provider", { csrf, url: dokployUrl, apiKey: "dokploy-key-value" }, sameOrigin)
  await env.post("/admin/previews", { csrf, domain: "preview.example.com", serverId: "" }, sameOrigin)
  await env.post("/admin/allowlist", { csrf, allow: "acme/shop" }, sameOrigin)
  const doctor = (token?: string, query = "") =>
    fetch(`${env.base}/api/doctor${query}`, token ? { headers: { authorization: `Bearer ${token}` } } : {})

  assert.equal((await doctor()).status, 401)
  assert.equal((await doctor("pcd_guess")).status, 401, "no token made yet")
  const made = await (await env.post("/admin/doctor-token", { csrf }, sameOrigin)).text()
  const token = /<code>(pcd_[A-Za-z0-9_-]{20,})<\/code>/.exec(made)?.[1] ?? ""
  assert.ok(token, "the new token is shown once")
  assert.equal((await doctor(`${token}x`)).status, 401)

  const res = await doctor(token, "?repo=acme/shop")
  assert.equal(res.status, 200)
  assert.equal(res.headers.get("cache-control"), "no-store")
  const text = await res.text()
  const checks = (JSON.parse(text) as { checks: { name: string; status: string }[] }).checks
  assert.deepEqual(
    checks.map((c) => [c.name, c.status]),
    [
      ["app", "pass"],
      ["installations", "pass"],
      ["dokploy", "pass"],
      ["domain", "pass"],
      ["allowlist", "pass"],
      ["repo", "pass"],
    ],
  )
  for (const secret of [
    "dokploy-key-value",
    CONVERSION.client_secret,
    CONVERSION.webhook_secret,
    "PRIVATE KEY",
    token,
  ]) {
    assert.ok(!text.includes(secret), "no secret in the answer")
  }
  assert.ok(!(await (await env.get("/admin", sameOrigin.cookie)).text()).includes(token), "shown only once")

  const notAllowed = (await (await doctor(token, "?repo=acme/tagged")).json()) as {
    checks: { name: string; status: string; detail: string }[]
  }
  assert.match(notAllowed.checks.at(-1)?.detail ?? "", /not in the allowed repos/)
  assert.equal(notAllowed.checks.at(-1)?.status, "fail")

  await env.post("/admin/doctor-token", { csrf }, sameOrigin)
  assert.equal((await doctor(token)).status, 401, "a new token replaces the old one")
})

test("the doctor matches a repo by its GitHub id, so a new repo on an allowed name is not allowed", async (t) => {
  let shopId = 77
  const env = await boot(t, {}, [
    (url, init) => {
      if (url.pathname === "/repos/acme/flaky/installation") return json({ message: "Bad Gateway" }, 502)
      if (url.pathname === "/repos/acme/shop") return json({ id: shopId, full_name: "acme/shop", owner: { id: 1001 } })
      return githubRepo(url, init)
    },
  ])
  const { csrf, sameOrigin } = await adminSession(env)
  assert.equal((await env.post("/admin/allowlist", { csrf, allow: "acme/shop" }, sameOrigin)).status, 303)
  const made = await (await env.post("/admin/doctor-token", { csrf }, sameOrigin)).text()
  const token = /<code>(pcd_[A-Za-z0-9_-]{20,})<\/code>/.exec(made)?.[1] ?? ""
  const repoCheck = async (repo: string) => {
    const res = await fetch(`${env.base}/api/doctor?repo=${repo}`, { headers: { authorization: `Bearer ${token}` } })
    const text = await res.text()
    assert.ok(!text.includes("ghs_installation"), "no token in the answer")
    return (JSON.parse(text) as { checks: { name: string; status: string; detail: string }[] }).checks.at(-1)
  }
  assert.deepEqual(await repoCheck("acme/shop"), {
    name: "repo",
    status: "pass",
    detail: "acme/shop: the App is installed and the repo is allowed",
  })
  shopId = 99
  assert.deepEqual(await repoCheck("acme/shop"), {
    name: "repo",
    status: "fail",
    detail: "acme/shop is not in the allowed repos",
  })
  assert.deepEqual(await repoCheck("acme/flaky"), {
    name: "repo",
    status: "warn",
    detail: "GitHub didn't answer, try again",
  })
  assert.deepEqual(await repoCheck("acme/gone"), {
    name: "repo",
    status: "fail",
    detail: "the App is not installed on acme/gone",
  })
})

test("the doctor endpoint reports what is missing and is rate limited", async (t) => {
  const env = await boot(t)
  const { csrf, sameOrigin } = await adminSession(env)
  const made = await (await env.post("/admin/doctor-token", { csrf }, sameOrigin)).text()
  const token = /<code>(pcd_[A-Za-z0-9_-]{20,})<\/code>/.exec(made)?.[1] ?? ""
  const res = await fetch(`${env.base}/api/doctor`, { headers: { authorization: `Bearer ${token}` } })
  const checks = ((await res.json()) as { checks: { name: string; status: string }[] }).checks
  assert.deepEqual(
    checks.filter((c) => c.status !== "pass").map((c) => [c.name, c.status]),
    [
      ["dokploy", "fail"],
      ["domain", "fail"],
      ["allowlist", "warn"],
    ],
  )
  let limited = 0
  for (let i = 0; i < 40; i++) {
    const r = await fetch(`${env.base}/api/doctor`, { headers: { authorization: "Bearer pcd_wrong" } })
    if (r.status === 429) limited += 1
  }
  assert.ok(limited > 0, "repeated calls are refused for a while")
})

const signedPush = (env: Awaited<ReturnType<typeof boot>>, delivery: string, repository: unknown) => {
  const body = JSON.stringify({ action: "opened", number: 3, repository })
  return fetch(`${env.base}/webhooks/github`, {
    method: "POST",
    body,
    headers: {
      "x-github-event": "pull_request",
      "x-github-delivery": delivery,
      "x-hub-signature-256": `sha256=${createHmac("sha256", CONVERSION.webhook_secret).update(body).digest("hex")}`,
    },
  })
}

test("allowlist entries are pinned to GitHub ids when saved, and a renamed one is flagged", async (t) => {
  const env = await boot(t)
  const { csrf, session, sameOrigin } = await adminSession(env)
  const save = (allow: string) => env.post("/admin/allowlist", { csrf, allow }, sameOrigin)

  assert.match(await (await save("acme\nghost")).text(), /Could not find <code>ghost<\/code> through the App/)
  assert.doesNotMatch(await (await env.get("/admin", session)).text(), /<td>1001<\/td>/, "nothing saved")
  const many = Array.from({ length: 21 }, (_, i) => `org${i}`).join("\n")
  assert.match(await (await save(many)).text(), /at most 20 new entries/)

  assert.equal((await save("acme\nfriend/shop")).status, 303)
  let html = await (await env.get("/admin", session)).text()
  assert.match(html, /<code>acme<\/code><\/td><td>account<\/td><td>1001<\/td>/)
  assert.match(html, /<code>friend\/shop<\/code><\/td><td>repo<\/td><td>90<\/td>/)

  const lookups = () =>
    env.calls.filter((c) => c.url.pathname.endsWith("/installation") || c.url.pathname === "/app/installations").length
  const before = lookups()
  assert.equal((await save("acme\nfriend/shop\nevil")).status, 303)
  assert.equal(lookups() - before, 1, "entries already pinned are not looked up again")
  const unchanged = lookups()
  assert.equal((await save("acme\nfriend/shop\nevil")).status, 303)
  assert.equal(lookups(), unchanged, "a save with nothing new asks GitHub nothing")

  const renamed = await signedPush(env, "rn-1", { id: 90, name: "store", owner: { login: "friend", id: 3003 } })
  assert.equal(renamed.status, 202, "matched by id under its new name")
  const squatter = await signedPush(env, "rn-2", { id: 91, name: "shop", owner: { login: "friend", id: 3003 } })
  assert.equal(squatter.status, 204, "a new repo on the old name gets nothing")
  html = await (await env.get("/admin", session)).text()
  assert.match(html, /renamed to <code>friend\/store<\/code>; another repo now has this name<\/td>/)
  assert.doesNotMatch(html, /remove and re-add/, "re-adding the name would pin the other repo")
})

test("a list saved before ids allows nothing and asks to be saved again", async (t) => {
  const first = await boot(t)
  await setUp(first)
  await first.close()
  const db = openDatabase(join(first.dataDir, "pullcast.db"))
  createSecretStore(db, Buffer.from(first.key, "base64")).set(
    "settings",
    "allowlist",
    JSON.stringify({ accounts: ["acme"], repos: [] }),
  )
  db.close()

  const env = await boot(t, {}, [], { dataDir: first.dataDir, key: first.key })
  const session = cookiePair(await signIn(env, "owner"), "pullcast_session")?.pair ?? ""
  const html = await (await env.get("/admin", session)).text()
  assert.match(html, /allow nothing until you save the list again: <code>acme<\/code>/)
  assert.match(html, /<textarea name="allow" rows="6">acme<\/textarea>/)
  const push = await signedPush(env, "lg-1", { id: 77, name: "shop", owner: { login: "acme", id: 1001 } })
  assert.equal(push.status, 204)

  const csrf = decodeEntities(/name="csrf" value="([^"]+)"/.exec(html)?.[1] ?? "")
  const sameOrigin = { cookie: session, "sec-fetch-site": "same-origin" }
  const made = await (await env.post("/admin/doctor-token", { csrf }, sameOrigin)).text()
  const token = /<code>(pcd_[A-Za-z0-9_-]{20,})<\/code>/.exec(made)?.[1] ?? ""
  const doctor = await fetch(`${env.base}/api/doctor`, { headers: { authorization: `Bearer ${token}` } })
  assert.deepEqual(
    ((await doctor.json()) as { checks: { name: string }[] }).checks.find((c) => c.name === "allowlist"),
    { name: "allowlist", status: "warn", detail: "saved before ids were pinned, save it again on /admin" },
  )
  assert.equal((await env.post("/admin/allowlist", { csrf, allow: "acme" }, sameOrigin)).status, 303)
  assert.doesNotMatch(await (await env.get("/admin", session)).text(), /save the list again/)
  assert.equal(
    (await signedPush(env, "lg-1", { id: 77, name: "shop", owner: { login: "acme", id: 1001 } })).status,
    202,
  )
})

test("an org account is pinned from the App's installation list, matched case-insensitively", async (t) => {
  const env = await boot(t, {}, [
    (url) =>
      url.pathname === "/app/installations"
        ? json([{ id: 12, account: { login: "BigOrg", id: 4004, type: "Organization" } }])
        : undefined,
  ])
  const { csrf, session, sameOrigin } = await adminSession(env)
  assert.equal((await env.post("/admin/allowlist", { csrf, allow: "bigorg" }, sameOrigin)).status, 303)
  assert.match(
    await (await env.get("/admin", session)).text(),
    /<code>bigorg<\/code><\/td><td>account<\/td><td>4004<\/td>/,
  )
  assert.ok(!env.calls.some((c) => c.url.pathname.startsWith("/users/")), "no per-account route")
})

test("a GitHub failure during a lookup says try again, keeps what was typed, and lookups time out", async (t) => {
  const signals: (AbortSignal | null | undefined)[] = []
  const env = await boot(t, {}, [
    (url, init) => {
      if (url.pathname === "/repos/acme/flaky/installation") return json({ message: "Bad Gateway" }, 502)
      if (url.pathname === "/repos/acme/limited/installation") return json({ message: "rate limited" }, 403)
      if (url.pathname === "/repos/acme/moved/installation")
        return new Response(null, { status: 301, headers: { location: "https://api.github.com/x" } })
      if (url.pathname.startsWith("/repos/friend/shop") || url.pathname.startsWith("/app/installations/6"))
        signals.push(init?.signal)
      return undefined
    },
  ])
  const { csrf, sameOrigin } = await adminSession(env)
  const save = async (allow: string) => (await env.post("/admin/allowlist", { csrf, allow }, sameOrigin)).text()
  for (const repo of ["acme/flaky", "acme/limited", "acme/moved"]) {
    const html = await save(`acme\n${repo}`)
    assert.match(html, /GitHub didn't answer, try again/, repo)
    assert.match(html, new RegExp(`<textarea name="allow" rows="6">acme\n${repo}</textarea>`), repo)
  }
  const missing = await save("acme/nowhere")
  assert.match(missing, /Could not find <code>acme\/nowhere<\/code>/)
  assert.match(missing, /<textarea name="allow" rows="6">acme\/nowhere<\/textarea>/)
  const secret = await env.post("/admin/secrets", { csrf, repo: "acme/flaky", name: "X", value: "v" }, sameOrigin)
  assert.match(await secret.text(), /GitHub didn't answer, try again/)

  assert.equal((await save("friend/shop")).includes("<textarea"), false, "saved, so a redirect")
  assert.ok(signals.length >= 2, "token exchange and repo read both seen")
  assert.ok(
    signals.every((s) => s instanceof AbortSignal),
    "every installation request can time out",
  )
})

test("a lookup GitHub can't answer is a try again, and only a 404 reads as not found", async (t) => {
  let installations: () => Response = () => json({ message: "down" }, 500)
  const env = await boot(t, {}, [
    (url) => {
      if (url.pathname === "/app/installations") return installations()
      if (/^\/repos\/acme\/(gone|broken)\/installation$/.test(url.pathname)) return json({ id: 5 })
      if (url.pathname === "/repos/acme/gone") return json({ message: "Not Found" }, 404)
      if (url.pathname === "/repos/acme/broken") return json({ message: "Server Error" }, 503)
      if (url.pathname === "/repos/acme/garbled/installation")
        return new Response("<html>", { status: 200, headers: { "content-type": "application/json" } })
      return undefined
    },
    githubRepo,
  ])
  const { csrf, sameOrigin } = await adminSession(env)
  const save = async (allow: string) => (await env.post("/admin/allowlist", { csrf, allow }, sameOrigin)).text()
  assert.match(await save("acme/gone"), /Could not find <code>acme\/gone<\/code>/)
  assert.match(await save("acme/broken"), /GitHub didn't answer, try again/)
  assert.match(await save("acme/garbled"), /GitHub didn't answer, try again/)
  assert.match(await save("acme"), /GitHub didn't answer, try again/, "the account list failed")

  installations = () =>
    new Response(JSON.stringify([{ id: 5, account: { login: "acme", id: 1001, type: "Organization" } }]), {
      status: 200,
      headers: { "content-type": "application/json", link: '<https://evil.test/next>; rel="next"' },
    })
  assert.match(await save("later"), /GitHub didn't answer, try again/, "maybe on a page we could not read")
  assert.equal((await env.post("/admin/allowlist", { csrf, allow: "acme" }, sameOrigin)).status, 303)
})

test("a listed name that now has another id says to remove and re-add it", async (t) => {
  const env = await boot(t)
  const { csrf, session, sameOrigin } = await adminSession(env)
  assert.equal((await env.post("/admin/allowlist", { csrf, allow: "friend/shop\nacme" }, sameOrigin)).status, 303)
  assert.equal(
    (await signedPush(env, "re-1", { id: 91, name: "shop", owner: { login: "friend", id: 3003 } })).status,
    204,
  )
  assert.equal((await signedPush(env, "re-2", { id: 95, name: "x", owner: { login: "acme", id: 2002 } })).status, 204)
  const html = await (await env.get("/admin", session)).text()
  assert.match(
    html,
    /<code>friend\/shop<\/code><\/td><td>repo<\/td><td>90<\/td><td>id changed, remove and re-add<\/td>/,
  )
  assert.match(html, /<code>acme<\/code><\/td><td>account<\/td><td>1001<\/td><td>id changed, remove and re-add<\/td>/)

  assert.equal((await env.post("/admin/allowlist", { csrf, allow: "friend/shop\nacme" }, sameOrigin)).status, 303)
  assert.equal(
    (await (await env.get("/admin", session)).text()).match(/id changed, remove and re-add/g)?.length,
    2,
    "an identical save keeps both flags",
  )
  assert.equal((await env.post("/admin/allowlist", { csrf, allow: "acme" }, sameOrigin)).status, 303)
  const after = await (await env.get("/admin", session)).text()
  assert.match(after, /<code>acme<\/code><\/td><td>account<\/td><td>1001<\/td><td>id changed, remove and re-add<\/td>/)
  assert.equal(after.match(/id changed/g)?.length, 1, "only the removed entry's flag is gone")
})

test("at most 20 new entries per save, and entries already saved don't count", async (t) => {
  const orgs = (n: number, from = 0) => Array.from({ length: n }, (_, i) => `org${from + i}`)
  const env = await boot(t, {}, [
    (url) =>
      url.pathname === "/app/installations"
        ? json(orgs(41).map((login, i) => ({ id: 100 + i, account: { login, id: 5000 + i, type: "Organization" } })))
        : undefined,
  ])
  const { csrf, sameOrigin } = await adminSession(env)
  const save = (names: string[]) => env.post("/admin/allowlist", { csrf, allow: names.join("\n") }, sameOrigin)
  assert.match(await (await save(orgs(21))).text(), /at most 20 new entries/)
  assert.equal((await save(orgs(20))).status, 303)
  assert.equal((await save([...orgs(20), ...orgs(20, 20)])).status, 303)
})

test("a repo allowed by its own entry can hold secrets", async (t) => {
  const env = await boot(t)
  const { csrf, sameOrigin } = await adminSession(env)
  assert.equal((await env.post("/admin/allowlist", { csrf, allow: "friend/shop" }, sameOrigin)).status, 303)
  const set = await env.post("/admin/secrets", { csrf, repo: "friend/shop", name: "DB_URL", value: "v" }, sameOrigin)
  assert.equal(set.headers.get("location"), "/admin?saved=secret")
})
