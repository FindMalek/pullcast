import assert from "node:assert/strict"
import { test } from "node:test"
import { Hono } from "hono"
import type { DeployRef, ProviderAdapter } from "../../src/providers/index.ts"
import { openDatabase } from "../../src/server/db.ts"
import { createLogger } from "../../src/server/log.ts"
import { createLogService, type LOG_LIMITS } from "../../src/server/logs/service.ts"
import { LINK_LIFETIME_MS, signLogToken } from "../../src/server/logs/token.ts"

const KEY = Buffer.alloc(32, 7)
const T0 = Date.UTC(2026, 0, 1)
const SHA = "a".repeat(40)
const REPO = 77

/** A provider log that yields what the test pushes and stays open until aborted, like Dokploy's socket. */
class FakeLog {
  chunks: string[] = []
  opened = 0
  private wake = () => {}
  push(...chunks: string[]) {
    this.chunks.push(...chunks)
    this.wake()
  }
  adapter(): ProviderAdapter {
    const self = this
    return {
      async *streamLogs(_ref: DeployRef, signal: AbortSignal) {
        self.opened++
        let next = 0
        while (!signal.aborted) {
          while (next < self.chunks.length) yield self.chunks[next++]!
          await new Promise<void>((resolve) => {
            self.wake = resolve
            signal.addEventListener("abort", () => resolve(), { once: true })
          })
        }
      },
    } as unknown as ProviderAdapter
  }
}

function setup(
  options: {
    private?: boolean
    secrets?: Record<string, string>
    global?: string[]
    limits?: Partial<typeof LOG_LIMITS>
  } = {},
) {
  const db = openDatabase(":memory:")
  const clock = { now: T0 }
  const provider = new FakeLog()
  db.prepare(
    `INSERT INTO pull_requests (repo_id, pr_number, owner, repo, installation_id, head_sha, branch, open, fork,
       private, seen, updated_at) VALUES (?, 12, 'acme', 'shop', 5, ?, 'x', 1, 0, ?, '', 0)`,
  ).run(REPO, SHA, options.private === false ? 0 : 1)
  const service = createLogService({
    db,
    key: KEY,
    publicUrl: "https://pullcast.test/",
    adapter: (name) => (name === "keep" ? provider.adapter() : undefined),
    secret: (repoId, name) => (repoId === REPO ? options.secrets?.[name] : undefined),
    globalSecrets: () => options.global ?? [],
    log: createLogger(() => {}),
    now: () => clock.now,
    graceMs: 0,
    clientIp: (c) => c.req.header("x-test-ip") ?? "1.1.1.1",
    ...(options.limits ? { limits: options.limits } : {}),
  })
  const hono = new Hono()
  service.mount(hono)
  const build = (app: string, submittedAt = T0, secretNames: string[] = []) => {
    const key = { repoId: REPO, pr: 12, app, sha: SHA, submittedAt }
    const deploy = { app: {} as DeployRef["app"], sha: SHA, id: `dep-${app}`, submittedAt }
    service.started({ ...key, connection: "keep", deploy, secretNames })
    return key
  }
  const path = (url: string | undefined) => new URL(url ?? assert.fail("no link")).pathname
  const get = (url: string, headers: Record<string, string> = {}) => hono.request(url, { headers })
  return { db, clock, provider, service, app: hono, build, path, get }
}

const tick = () => new Promise((resolve) => setImmediate(resolve))

async function readAll(response: Response): Promise<string> {
  return await response.text()
}

test("a link opens the page; an expired or forged one is refused", async () => {
  const h = setup()
  h.build("web")
  const url = h.service.link(REPO, 12, "web", SHA)
  const page = await h.get(h.path(url))
  assert.equal(page.status, 200)

  const token = h.path(url).slice("/logs/".length)
  const [payload, mac] = token.split(".") as [string, string]
  const flipped = `${mac.slice(0, -2)}${mac.at(-2) === "A" ? "B" : "A"}${mac.at(-1)}`
  for (const forged of [
    `${payload}.${flipped}`,
    signLogToken(Buffer.alloc(32, 8), { build: 1, repoId: REPO, pr: 12, app: "web", expires: T0 + 1000 }),
    "x".repeat(600),
  ]) {
    const res = await h.get(`/logs/${forged}`)
    assert.equal(res.status, 404)
    assert.match(await res.text(), /not valid/)
  }

  h.clock.now = T0 + LINK_LIFETIME_MS
  const expired = await h.get(h.path(url))
  assert.equal(expired.status, 404)
  assert.match(await expired.text(), /expired/)
})

test("a token for one build never opens another", async () => {
  const h = setup()
  h.build("web")
  h.build("api")
  h.provider.push("only web")
  await tick()
  // Signed with the real key but naming build 1 (web) under the api app: the grant must match the row.
  const crossed = signLogToken(KEY, { build: 1, repoId: REPO, pr: 12, app: "api", expires: T0 + 1000 })
  const res = await h.get(`/logs/${crossed}`)
  assert.equal(res.status, 404)
  assert.doesNotMatch(await res.text(), /only web/)
})

test("secrets, the app token and token shapes are masked before they are stored", async () => {
  const h = setup({ secrets: { DB_PASSWORD: "hunter2-very-secret" }, global: ["ghs_appinstallationtoken000000"] })
  h.build("web", T0, ["DB_PASSWORD"])
  h.provider.push(
    "connecting with hunter2-very-secret\nclone https://x-access-token:ghs_appinstallationtoken000000@github.com/acme/shop",
    "auth: Bearer abcdefghijklmnop\nkey AKIAABCDEFGHIJKLMNOP and ghp_0123456789abcdefghij0123\n\u001b[31mred\u001b[0m",
  )
  await tick()
  const stored = (h.db.prepare("SELECT line FROM build_log_lines ORDER BY seq").all() as { line: string }[]).map(
    (r) => r.line,
  )
  const all = stored.join("\n")
  for (const leak of ["hunter2", "ghs_app", "abcdefghijklmnop", "AKIAABCD", "ghp_0123"]) {
    assert.ok(!all.includes(leak), `${leak} leaked: ${all}`)
  }
  assert.ok(stored.includes("red"), "terminal escapes are stripped")
})

test("hostile log lines are escaped and the page runs no inline script", async () => {
  const h = setup()
  h.build("web")
  h.provider.push(`<script>alert(1)</script><img src=x onerror="alert(2)">`)
  await tick()
  const res = await h.get(h.path(h.service.link(REPO, 12, "web", SHA)))
  const html = await res.text()
  assert.ok(!html.includes("<script>alert"))
  assert.ok(!html.includes("<img"))
  assert.match(html, /&#60;script&#62;alert\(1\)&#60;\/script&#62;/)
  const csp = res.headers.get("content-security-policy") ?? ""
  assert.match(csp, /script-src 'self'/)
  assert.doesNotMatch(csp, /unsafe-inline/)
  assert.equal(res.headers.get("referrer-policy"), "no-referrer")
  assert.doesNotMatch(html, /<script>[^<]/, "no inline script body")
})

test("the stream sends stored lines, then live ones, and closes once the build is terminal", async () => {
  const h = setup()
  const key = h.build("web")
  h.provider.push("one")
  await tick()
  const res = await h.get(`${h.path(h.service.link(REPO, 12, "web", SHA))}/stream`)
  assert.equal(res.headers.get("content-type"), "text/event-stream; charset=utf-8")
  const body = readAll(res)
  h.provider.push("two")
  await tick()
  h.service.finished(key)
  const text = await body
  assert.match(text, /id: 1\nevent: line\ndata: one\n\n/)
  assert.match(text, /id: 2\nevent: line\ndata: two\n\n/)
  assert.match(text, /event: end/)

  const again = await readAll(await h.get(`${h.path(h.service.link(REPO, 12, "web", SHA))}/stream`))
  assert.match(again, /data: two[\s\S]*event: end/, "a finished build replays and ends at once")
  assert.equal(h.provider.opened, 1, "a done build is not streamed from the provider again")
})

test("a stream resumes after the last event id", async () => {
  const h = setup()
  const key = h.build("web")
  h.provider.push("one\ntwo\nthree")
  await tick()
  h.service.finished(key)
  await tick()
  const text = await readAll(
    await h.get(`${h.path(h.service.link(REPO, 12, "web", SHA))}/stream`, { "last-event-id": "2" }),
  )
  assert.doesNotMatch(text, /data: one|data: two/)
  assert.match(text, /data: three/)
})

test("streams are capped per ip and cross-site requests are refused", async () => {
  const h = setup({ limits: { streamsPerIp: 1 } })
  h.build("web")
  const stream = `${h.path(h.service.link(REPO, 12, "web", SHA))}/stream`
  const controller = new AbortController()
  const first = await h.app.request(stream, { signal: controller.signal })
  assert.equal(first.status, 200)
  assert.equal((await h.get(stream)).status, 429)
  assert.equal((await h.get(stream, { "x-test-ip": "2.2.2.2" })).status, 200)
  assert.equal((await h.get(stream, { "x-test-ip": "3.3.3.3", "sec-fetch-site": "same-site" })).status, 403)

  controller.abort()
  await first.body?.cancel().catch(() => {})
  await tick()
  assert.equal((await h.get(stream)).status, 200, "a closed stream frees its slot")
})

test("a build's log stops at the size cap", async () => {
  const h = setup({ limits: { bytesPerBuild: 20 } })
  h.build("web")
  h.provider.push("0123456789\n0123456789\nnever stored")
  await tick()
  const lines = (h.db.prepare("SELECT line FROM build_log_lines ORDER BY seq").all() as { line: string }[]).map(
    (r) => r.line,
  )
  assert.equal(lines[0], "0123456789")
  assert.match(lines.at(-1) ?? "", /log cut/)
  assert.ok(!lines.includes("never stored"))
})

test("public repos get no link and are refused until sign-in exists", async () => {
  const h = setup({ private: false })
  h.build("web")
  assert.equal(h.service.link(REPO, 12, "web", SHA), undefined)
  const token = signLogToken(KEY, { build: 1, repoId: REPO, pr: 12, app: "web", expires: T0 + 1000 })
  const res = await h.get(`/logs/${token}`)
  assert.equal(res.status, 403)
  assert.match(await res.text(), /sign-in/)
})

test("logs older than the retention are pruned", async () => {
  const h = setup()
  h.build("web")
  h.provider.push("old")
  await tick()
  h.clock.now = T0 + LINK_LIFETIME_MS + 1
  assert.equal(h.service.prune(), 1)
  assert.equal((h.db.prepare("SELECT count(*) AS n FROM build_log_lines").get() as { n: number }).n, 0)
})
