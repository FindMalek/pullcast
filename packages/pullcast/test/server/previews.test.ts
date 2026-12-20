import assert from "node:assert/strict"
import { createHmac, randomBytes } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { setTimeout as delay } from "node:timers/promises"
import { createJobStore, createLogger, createSecretStore, openDatabase, startServer } from "../../src/server/index.ts"
import { privateKey } from "../github/fake.ts"
import { githubState, pullRequest, repository, sha } from "../orchestrator/harness.ts"
import { FakeDokploy } from "../providers/dokploy/fake-server.ts"

const WEBHOOK_SECRET = "webhook-secret-value"
const CONFIG = `import { definePreview } from "pullcast"
export default definePreview({
  provider: "dokploy",
  apps: { web: { build: { dockerfile: "Dockerfile" }, port: 3000, health: "/health" } },
})
`

const ALLOW_SHOP = JSON.stringify({ entries: [{ kind: "repo", id: repository.id, name: "acme/shop" }] })

test("signed opened, synchronize and closed webhooks deploy, redeploy and tear down through Dokploy", async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), "pullcast-previews-"))
  t.after(() => rmSync(dataDir, { recursive: true, force: true }))
  const dokploy = await FakeDokploy.start()
  t.after(() => dokploy.close())

  const key = randomBytes(32).toString("base64")
  const seed = openDatabase(join(dataDir, "pullcast.db"))
  const secrets = createSecretStore(seed, Buffer.from(key, "base64"))
  secrets.set("app", "id", "4242")
  secrets.set("app", "private_key", privateKey)
  secrets.set("app", "webhook_secret", WEBHOOK_SECRET)
  secrets.set("provider:dokploy", "url", dokploy.url)
  secrets.set("provider:dokploy", "api_key", dokploy.apiKey)
  secrets.set("instance", "id", "abc123")
  secrets.set("settings", "allowlist", ALLOW_SHOP)
  seed.close()

  const gh = githubState()
  const head = sha(1)
  gh.pulls.set(12, pullRequest(12, head))
  const githubFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input)
    if (!url.startsWith("https://api.github.com/")) return fetch(input, init)
    if (url.endsWith("/access_tokens")) {
      return Response.json(
        { token: "tok", expires_at: new Date(Date.now() + 3_600_000).toISOString() },
        { status: 201 },
      )
    }
    if (url.includes("/contents/pullcast.config.ts")) {
      return Response.json({ type: "file", encoding: "base64", content: Buffer.from(CONFIG).toString("base64") })
    }
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined
    const reply = gh.route({ method: init?.method ?? "GET", url, authorization: "", body, redirect: init?.redirect })
    if (!reply) return Response.json({ message: "Not Found" }, { status: 404 })
    return Response.json(reply.body ?? null, { status: reply.status ?? 200 })
  }) as typeof fetch

  const lines: string[] = []
  const server = await startServer({
    dataDir,
    port: 0,
    hostname: "127.0.0.1",
    env: {
      PULLCAST_SECRET_KEY: key,
      PULLCAST_PUBLIC_URL: "https://pullcast.test",
      PULLCAST_PREVIEW_DOMAIN: "preview.test",
    },
    log: createLogger((line) => lines.push(line)),
    fetch: githubFetch,
    previews: {
      dokploy: { pollMs: 5, logGraceMs: 50 },
      orchestrator: {
        pollMs: 10,
        commentDebounceMs: 10,
        probe: async () => ({ state: "ready", status: 200 }),
        source: { fetch: async (_repo, at) => new TextEncoder().encode(`zip of ${at}`) },
      },
    },
  })
  t.after(() => server.close())

  let deliveries = 0
  const deliver = async (action: string, pr: ReturnType<typeof pullRequest>) => {
    const payload = JSON.stringify({ action, number: 12, pull_request: pr, repository, installation: { id: 5 } })
    const res = await fetch(`http://127.0.0.1:${server.address.port}/webhooks/github`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-github-event": "pull_request",
        "x-github-delivery": `6f0b3a40-0000-4000-8000-00000000000${++deliveries}`,
        "x-hub-signature-256": `sha256=${createHmac("sha256", WEBHOOK_SECRET).update(payload).digest("hex")}`,
      },
      body: payload,
    })
    assert.equal(res.status, 202)
  }

  await deliver("opened", pullRequest(12, head))

  for (let i = 0; i < 500 && gh.check("web", head)?.conclusion !== "success"; i++) {
    dokploy.drain()
    await delay(10)
  }
  assert.equal(gh.check("web", head)?.conclusion, "success", lines.slice(-5).join("\n"))
  assert.equal(dokploy.projectName, "pullcast-abc123")
  assert.deepEqual(
    dokploy.appsOf(dokploy.environmentId).map((app) => app.name),
    ["pc-abc123-77-pr12-web"],
  )
  for (let i = 0; i < 200 && !/\| web \| Ready \|/.test(gh.comments[0]?.body ?? ""); i++) await delay(10)
  assert.equal(gh.comments.length, 1)
  assert.match(gh.comments[0]!.body, /\| web \| Ready \| \[web-shop-pr12\.preview\.test\]/)

  const next = sha(2)
  gh.pulls.set(12, pullRequest(12, next))
  await deliver("synchronize", pullRequest(12, next))
  for (let i = 0; i < 500 && gh.check("web", next)?.conclusion !== "success"; i++) {
    dokploy.drain()
    await delay(10)
  }
  assert.equal(gh.check("web", next)?.conclusion, "success")
  assert.equal(dokploy.called("application.dropDeployment").length, 2)
  assert.equal(dokploy.appsOf(dokploy.environmentId).length, 1)
  for (let i = 0; i < 200 && !gh.comments[0]?.body.includes(next.slice(0, 7)); i++) await delay(10)
  assert.equal(gh.comments.length, 1)
  assert.ok(gh.comments[0]!.body.includes(`Commit \`${next.slice(0, 7)}\``))
  assert.match(gh.comments[0]!.body, /\| web \| Ready \| \[web-shop-pr12\.preview\.test\]/)

  const closed = pullRequest(12, next, { state: "closed" })
  gh.pulls.set(12, closed)
  await deliver("closed", closed)
  for (let i = 0; i < 300 && dokploy.appsOf(dokploy.environmentId).length > 0; i++) {
    dokploy.drain()
    await delay(10)
  }
  assert.equal(dokploy.appsOf(dokploy.environmentId).length, 0)
  for (let i = 0; i < 300 && !/\| web \| Torn down \|/.test(gh.comments[0]?.body ?? ""); i++) await delay(10)
  assert.match(gh.comments[0]!.body, /\| web \| Torn down \|/)
})

async function rig(t: { after(fn: () => unknown): void }, opts: { config?: string; envDomain?: false } = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), "pullcast-previews-"))
  t.after(() => rmSync(dataDir, { recursive: true, force: true }))
  const dokploy = await FakeDokploy.start()
  t.after(() => dokploy.close())
  const key = randomBytes(32).toString("base64")
  const store = () => {
    const db = openDatabase(join(dataDir, "pullcast.db"))
    return { db, secrets: createSecretStore(db, Buffer.from(key, "base64")) }
  }
  const seed = store()
  seed.secrets.set("app", "id", "4242")
  seed.secrets.set("app", "private_key", privateKey)
  seed.secrets.set("app", "webhook_secret", WEBHOOK_SECRET)
  seed.secrets.set("provider:dokploy", "url", dokploy.url)
  seed.secrets.set("provider:dokploy", "api_key", dokploy.apiKey)
  seed.secrets.set("instance", "id", "abc123")
  seed.secrets.set("settings", "allowlist", ALLOW_SHOP)
  seed.db.close()
  const gh = githubState()
  gh.pulls.set(12, pullRequest(12, sha(1)))
  const state = { dokployDown: false }
  const config = opts.config ?? CONFIG
  const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input)
    if (url.startsWith(dokploy.url) && state.dokployDown) throw new TypeError("fetch failed")
    if (!url.startsWith("https://api.github.com/")) return fetch(input, init)
    if (url.endsWith("/access_tokens"))
      return Response.json(
        { token: "tok", expires_at: new Date(Date.now() + 3_600_000).toISOString() },
        { status: 201 },
      )
    if (url.includes("/contents/pullcast.config.ts"))
      return Response.json({ type: "file", encoding: "base64", content: Buffer.from(config).toString("base64") })
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined
    const reply = gh.route({ method: init?.method ?? "GET", url, authorization: "", body, redirect: init?.redirect })
    if (!reply) return Response.json({ message: "Not Found" }, { status: 404 })
    return Response.json(reply.body ?? null, { status: reply.status ?? 200 })
  }) as typeof fetch
  const lines: string[] = []
  const env: Record<string, string> = {
    PULLCAST_SECRET_KEY: key,
    PULLCAST_PUBLIC_URL: "https://pullcast.test",
    ...(opts.envDomain === false ? {} : { PULLCAST_PREVIEW_DOMAIN: "preview.test" }),
  }
  const start = (extra: Record<string, string> = {}) =>
    startServer({
      dataDir,
      port: 0,
      hostname: "127.0.0.1",
      env: { ...env, ...extra },
      log: createLogger((line) => lines.push(line)),
      fetch: fakeFetch,
      previews: {
        dokploy: { pollMs: 5, logGraceMs: 50 },
        orchestrator: {
          pollMs: 10,
          connectionRetryMs: 20,
          commentDebounceMs: 10,
          probe: async () => ({ state: "ready", status: 200 }),
          source: { fetch: async (_repo, at) => new TextEncoder().encode(`zip of ${at}`) },
        },
      },
    })
  let deliveries = 0
  const deliver = async (
    port: number,
    action: string,
    pr: ReturnType<typeof pullRequest>,
    repo: object = repository,
  ) => {
    gh.pulls.set(12, pr)
    const payload = JSON.stringify({ action, number: 12, pull_request: pr, repository: repo, installation: { id: 5 } })
    const res = await fetch(`http://127.0.0.1:${port}/webhooks/github`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-github-event": "pull_request",
        "x-github-delivery": `6f0b3a40-0000-4000-8000-${String(++deliveries).padStart(12, "0")}`,
        "x-hub-signature-256": `sha256=${createHmac("sha256", WEBHOOK_SECRET).update(payload).digest("hex")}`,
      },
      body: payload,
    })
    assert.equal(res.status, 202)
  }
  const until = async (done: () => boolean, ms = 5_000, drain = true) => {
    for (let i = 0; i < ms / 10 && !done(); i++) {
      if (drain) dokploy.drain()
      await delay(10)
    }
    return done()
  }
  const apps = () => dokploy.appsOf(dokploy.environmentId).length
  const failedJobs = () => {
    const { db } = store()
    try {
      return (
        db.prepare("SELECT count(*) AS n FROM jobs WHERE last_error IS NOT NULL OR status = 'failed'").get() as {
          n: number
        }
      ).n
    } finally {
      db.close()
    }
  }
  return { dokploy, gh, state, lines, start, deliver, until, apps, store, failedJobs }
}

test("a pr closed while dokploy is down across a restart is torn down once dokploy is back", async (t) => {
  const r = await rig(t)
  let server = await r.start()
  await r.deliver(server.address.port, "opened", pullRequest(12, sha(1)))
  assert.ok(await r.until(() => r.gh.check("web", sha(1))?.conclusion === "success"), r.lines.slice(-5).join("\n"))
  await server.close()

  r.state.dokployDown = true
  server = await r.start()
  t.after(() => server.close())
  await r.deliver(server.address.port, "closed", pullRequest(12, sha(1), { state: "closed" }))
  await delay(300)
  assert.equal(r.apps(), 1)
  assert.equal(r.failedJobs(), 0, "a dokploy outage fails no job")
  assert.ok(r.lines.some((line) => line.includes("dokploy connection not ready")))

  r.state.dokployDown = false
  assert.ok(await r.until(() => r.apps() === 0), r.lines.slice(-5).join("\n"))
})

test("a build in flight across a restart with dokploy down finishes once dokploy is back", async (t) => {
  const r = await rig(t)
  let server = await r.start()
  await r.deliver(server.address.port, "opened", pullRequest(12, sha(1)))
  assert.ok(await r.until(() => r.dokploy.called("application.dropDeployment").length === 1, 5_000, false))
  await server.close()

  r.state.dokployDown = true
  server = await r.start()
  t.after(() => server.close())
  await delay(300)
  assert.equal(r.failedJobs(), 0, "a dokploy outage fails no job")
  r.state.dokployDown = false
  assert.ok(await r.until(() => r.gh.check("web", sha(1))?.conclusion === "success"), r.lines.slice(-5).join("\n"))
  assert.equal(r.dokploy.called("application.dropDeployment").length, 1)
})

test("a mistyped dokploy key saved in admin keeps the last good connection", async (t) => {
  const r = await rig(t)
  const server = await r.start()
  t.after(() => server.close())
  await r.deliver(server.address.port, "opened", pullRequest(12, sha(1)))
  assert.ok(await r.until(() => r.gh.check("web", sha(1))?.conclusion === "success"))
  const { db, secrets } = r.store()
  secrets.set("provider:dokploy", "api_key", "typo-key")
  db.close()
  await r.deliver(server.address.port, "closed", pullRequest(12, sha(1), { state: "closed" }))
  assert.ok(await r.until(() => r.apps() === 0), r.lines.slice(-5).join("\n"))
  assert.ok(r.lines.some((line) => line.includes("keeping the last one")))
  assert.equal(r.failedJobs(), 0)
})

test("a preview domain or connection name that isn't a plain name stops the server at startup", async (t) => {
  const r = await rig(t)
  for (const domain of [
    "*.preview.test",
    "https://preview.test",
    " preview.test",
    "preview.test/",
    "preview.test:443",
  ]) {
    await assert.rejects(
      r.start({ PULLCAST_PREVIEW_DOMAIN: domain }),
      /PULLCAST_PREVIEW_DOMAIN must be a bare hostname/,
    )
  }
  for (const connection of ["Dokploy", "dok ploy", "-x"]) {
    await assert.rejects(r.start({ PULLCAST_CONNECTION: connection }), /PULLCAST_CONNECTION must be/)
  }
  const server = await r.start({ PULLCAST_PREVIEW_DOMAIN: "Preview.Test" })
  await server.close()
})

test("protect is refused on the pr instead of deploying the app in public", async (t) => {
  const r = await rig(t, { config: CONFIG.replace('health: "/health"', 'health: "/health", protect: true') })
  const server = await r.start()
  t.after(() => server.close())
  await r.deliver(server.address.port, "opened", pullRequest(12, sha(1)))
  assert.ok(await r.until(() => r.gh.check("pullcast.config.ts", sha(1))?.conclusion === "failure"))
  assert.equal(r.apps(), 0)
  assert.ok(await r.until(() => /was refused: apps\.web\.protect/.test(r.gh.comments[0]?.body ?? "")))
  assert.equal(r.failedJobs(), 0, "not retried")
})

test("a repo removed from the allowlist while its job is queued does not deploy", async (t) => {
  const r = await rig(t)
  const { db, secrets } = r.store()
  const payload = {
    action: "opened",
    number: 12,
    pull_request: pullRequest(12, sha(1)),
    repository,
    installation: { id: 5 },
  }
  createJobStore(db).enqueue("github.pull_request", { delivery: "queued-1", event: "pull_request", payload })
  secrets.set("settings", "allowlist", JSON.stringify({ entries: [] }))
  db.close()
  const server = await r.start()
  t.after(() => server.close())
  await r.until(() => false, 400)
  assert.equal(r.dokploy.called("application.create").length, 0)
  assert.equal(r.gh.check("web", sha(1)), undefined)
  assert.equal(r.failedJobs(), 0)
})

test("an account entry lets its repos build at job time too", async (t) => {
  const r = await rig(t)
  const { db, secrets } = r.store()
  secrets.set("settings", "allowlist", JSON.stringify({ entries: [{ kind: "account", id: 1001, name: "acme" }] }))
  db.close()
  const server = await r.start()
  t.after(() => server.close())
  const owned = { ...repository, owner: { login: "acme", id: 1001 } }
  const pr = pullRequest(12, sha(1))
  await r.deliver(server.address.port, "opened", { ...pr, base: { ...pr.base, repo: owned } }, owned)
  assert.ok(await r.until(() => r.gh.check("web", sha(1))?.conclusion === "success"), r.lines.slice(-5).join("\n"))
})

test("a repo secret reaches the app env and never the comment", async (t) => {
  const r = await rig(t, {
    config: CONFIG.replace('health: "/health"', 'health: "/health", env: { DB_URL: { secret: "DB_URL" } }'),
  })
  const value = "postgres://user:hunter2-secret@db/app"
  const { db, secrets } = r.store()
  secrets.set(`repo:${repository.id}`, "DB_URL", value)
  db.close()
  const server = await r.start()
  t.after(() => server.close())
  await r.deliver(server.address.port, "opened", pullRequest(12, sha(1)))
  assert.ok(await r.until(() => r.gh.check("web", sha(1))?.conclusion === "success"), r.lines.slice(-5).join("\n"))
  const [app] = r.dokploy.appsOf(r.dokploy.environmentId)
  assert.equal(app?.settings.env, `DB_URL='${value}'`)
  assert.ok(await r.until(() => /\| web \| Ready \|/.test(r.gh.comments[0]?.body ?? "")))
  assert.ok(!JSON.stringify([r.gh.comments, r.gh.checkRuns]).includes("hunter2"))
})

test("the preview domain and dokploy server saved in admin are used without a restart", async (t) => {
  const r = await rig(t, { envDomain: false })
  const server = await r.start()
  t.after(() => server.close())
  const { db, secrets } = r.store()
  secrets.set("settings", "domain", "admin.test")
  secrets.set("provider:dokploy", "server_id", "srv-1")
  db.close()
  await r.deliver(server.address.port, "opened", pullRequest(12, sha(1)))
  assert.ok(await r.until(() => r.gh.check("web", sha(1))?.conclusion === "success"), r.lines.slice(-5).join("\n"))
  assert.equal(r.dokploy.appsOf(r.dokploy.environmentId)[0]?.serverId, "srv-1")
  assert.ok(await r.until(() => /\[web-shop-pr12\.admin\.test\]/.test(r.gh.comments[0]?.body ?? "")))
})
