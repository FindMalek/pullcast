import assert from "node:assert/strict"
import { test } from "node:test"
import { Hono } from "hono"
import type { DeployRef, ProviderAdapter } from "../../src/providers/index.ts"
import { openDatabase } from "../../src/server/db.ts"
import { createLogger } from "../../src/server/log.ts"
import { clientAddress, createLogService, type LOG_LIMITS, TRUNCATED } from "../../src/server/logs/service.ts"
import { LINK_LIFETIME_MS, signLogToken } from "../../src/server/logs/token.ts"

const KEY = Buffer.alloc(32, 7)
const T0 = Date.UTC(2026, 0, 1)
const DAY = 24 * 60 * 60 * 1000
const SHA = "a".repeat(40)
const REPO = 77

/** A provider log like Dokploy's socket: every connection replays from the start and stays open until aborted. */
class FakeLog {
  chunks: string[] = []
  opened = 0
  private dropped = false
  private wake = () => {}
  push(...chunks: string[]) {
    this.chunks.push(...chunks)
    this.wake()
  }
  /** Ends the current connection without the build being over. */
  drop() {
    this.dropped = true
    this.wake()
  }
  adapter(): ProviderAdapter {
    const self = this
    return {
      async *streamLogs(_ref: DeployRef, signal: AbortSignal) {
        self.opened++
        self.dropped = false
        let next = 0
        while (!signal.aborted && !self.dropped) {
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
    trustedProxies?: number
  } = {},
) {
  const db = openDatabase(":memory:")
  const clock = { now: T0 }
  const provider = new FakeLog()
  const secrets = options.secrets ?? {}
  for (const pr of [12, 13]) {
    db.prepare(
      `INSERT INTO pull_requests (repo_id, pr_number, owner, repo, installation_id, head_sha, branch, open, fork,
         private, seen, updated_at) VALUES (?, ?, 'acme', 'shop', 5, ?, 'x', 1, 0, ?, '', 0)`,
    ).run(REPO, pr, SHA, options.private === false ? 0 : 1)
  }
  const service = createLogService({
    db,
    key: KEY,
    publicUrl: "https://pullcast.test/",
    adapter: (name) => (name === "keep" ? provider.adapter() : undefined),
    secret: (repoId, name) => (repoId === REPO ? secrets[name] : undefined),
    globalSecrets: () => options.global ?? [],
    log: createLogger(() => {}),
    now: () => clock.now,
    graceMs: 0,
    ...(options.trustedProxies === undefined
      ? { clientIp: (c) => c.req.header("x-test-ip") ?? "1.1.1.1" }
      : { trustedProxies: options.trustedProxies }),
    ...(options.limits ? { limits: options.limits } : {}),
  })
  const hono = new Hono()
  service.mount(hono)
  const build = (app: string, opts: { pr?: number; secretNames?: string[] } = {}) => {
    const key = { repoId: REPO, pr: opts.pr ?? 12, app, sha: SHA, submittedAt: T0 }
    const deploy = { app: {} as DeployRef["app"], sha: SHA, id: `dep-${app}`, submittedAt: T0 }
    service.started({ ...key, connection: "keep", deploy, secretNames: opts.secretNames ?? [] })
    return key
  }
  const page = (app = "web", pr = 12) => {
    const url = service.link(REPO, pr, app, SHA) ?? assert.fail("no link")
    return url.slice("https://pullcast.test".length)
  }
  const stream = (app = "web") => page(app).replace("/logs?", "/logs/stream?")
  const get = (url: string, headers: Record<string, string> = {}) => hono.request(url, { headers })
  const stored = () =>
    (h0.db.prepare("SELECT line FROM build_log_lines ORDER BY build_id, seq").all() as { line: string }[]).map(
      (r) => r.line,
    )
  const h0 = { db, clock, provider, service, secrets, hono, build, page, stream, get, stored }
  return h0
}

const tick = async (n = 3) => {
  for (let i = 0; i < n; i++) await new Promise((resolve) => setImmediate(resolve))
}
const token = (grant: Partial<{ build: number; repoId: number; pr: number; app: string; expires: number }>) =>
  signLogToken(KEY, { build: 1, repoId: REPO, pr: 12, app: "web", expires: T0 + DAY, ...grant })

test("a link opens the page; an expired or forged one is refused", async () => {
  const h = setup()
  h.build("web")
  const url = h.page()
  assert.equal((await h.get(url)).status, 200)
  assert.equal((await h.get(url.replace("/logs?", "/logs/?"))).status, 200, "a trailing slash works too")

  const t = new URL(url, "http://x").searchParams.get("t")!
  const [payload, mac] = t.split(".") as [string, string]
  const flipped = `${mac.slice(0, -2)}${mac.at(-2) === "A" ? "B" : "A"}${mac.at(-1)}`
  for (const forged of [
    `${payload}.${flipped}`,
    signLogToken(Buffer.alloc(32, 8), { build: 1, repoId: REPO, pr: 12, app: "web", expires: T0 + 1000 }),
    "x".repeat(600),
    "",
  ]) {
    const res = await h.get(`/logs?t=${forged}`)
    assert.equal(res.status, 404)
    assert.match(await res.text(), /not valid/)
  }

  h.clock.now = T0 + LINK_LIFETIME_MS
  const expired = await h.get(url)
  assert.equal(expired.status, 404)
  assert.match(await expired.text(), /expired/)
})

test("a link expires 14 days after the build, not after it was signed", async () => {
  const h = setup()
  h.build("web")
  h.clock.now = T0 + 10 * DAY
  const url = h.page()
  h.clock.now = T0 + LINK_LIFETIME_MS
  assert.equal((await h.get(url)).status, 404)
})

test("a token for one build never opens another", async () => {
  const h = setup()
  h.build("web")
  h.provider.push("only web")
  await tick()
  for (const crossed of [token({ app: "api" }), token({ repoId: REPO + 1 }), token({ pr: 13 })]) {
    const res = await h.get(`/logs?t=${crossed}`)
    assert.equal(res.status, 404)
    assert.doesNotMatch(await res.text(), /only web/)
  }
})

test("secrets, the app token and token shapes are masked before they are stored", async () => {
  const h = setup({ secrets: { DB_PASSWORD: "hunter2-very-secret" }, global: ["ghs_appinstallationtoken000000"] })
  h.build("web", { secretNames: ["DB_PASSWORD"] })
  h.provider.push(
    "connecting with hunter2-very-secret\nclone https://x-access-token:ghs_appinstallationtoken000000@github.com/a/b",
    "auth: Bearer abcdefghijklmnop\nkey AKIAABCDEFGHIJKLMNOP\n\u001b[31mred\u001b[0m",
  )
  await tick()
  const all = h.stored().join("\n")
  for (const leak of ["hunter2", "ghs_app", "abcdefghijklmnop", "AKIAABCD"]) {
    assert.ok(!all.includes(leak), `${leak} leaked: ${all}`)
  }
  assert.ok(h.stored().includes("red"), "terminal escapes are stripped")
})

test("a secret set after a line was stored is masked on the page, the replay and live lines", async () => {
  const h = setup()
  h.build("web", { secretNames: ["LATE"] })
  h.provider.push("stored late-secret-value")
  await tick()
  h.secrets.LATE = "late-secret-value"
  assert.doesNotMatch(await (await h.get(h.page())).text(), /late-secret-value/)
  const body = (await h.get(h.stream())).text()
  h.provider.push("live late-secret-value")
  await tick()
  h.service.finished(h.build("web", { secretNames: ["LATE"] }))
  const text = await body
  assert.match(text, /data: stored \*\*\*/)
  assert.match(text, /data: live \*\*\*/)
})

test("a private key that spans a dropped connection stays hidden", async () => {
  const h = setup()
  h.build("web")
  h.provider.push("-----BEGIN OPENSSH PRIVATE KEY-----")
  await tick()
  h.provider.drop()
  await tick()
  h.provider.push("S3CRETKEYBODY", "-----END OPENSSH PRIVATE KEY-----", "after")
  const res = await h.get(h.stream())
  await tick()
  await res.body?.cancel()
  assert.equal(h.provider.opened, 2)
  assert.deepEqual(h.stored(), ["[private key redacted]", "after"])
})

test("hostile log lines are escaped and the page runs no inline script", async () => {
  const h = setup()
  h.build("web")
  h.provider.push(`<script>alert(1)</script><img src=x onerror="alert(2)">`)
  await tick()
  const res = await h.get(h.page())
  const html = await res.text()
  assert.ok(!html.includes("<script>alert"))
  assert.ok(!html.includes("<img"))
  assert.match(html, /&#60;script&#62;alert\(1\)&#60;\/script&#62;/)
  assert.doesNotMatch(html, /<script>[^<]/, "no inline script body")
  assert.match(html, /<meta name="referrer" content="no-referrer">/)
  const csp = res.headers.get("content-security-policy") ?? ""
  for (const rule of ["default-src 'none'", "script-src 'self'", "frame-ancestors 'none'", "base-uri 'none'"]) {
    assert.ok(csp.includes(rule), rule)
  }
  assert.doesNotMatch(csp, /unsafe-inline/)
  assert.equal(res.headers.get("referrer-policy"), "no-referrer")
  assert.equal(res.headers.get("cache-control"), "no-store")
})

test("the page script only ever adds log lines as text", async () => {
  const h = setup()
  const script = await (await h.get("/logs/assets/log.js")).text()
  assert.doesNotMatch(script, /innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(|new Function/)
  assert.match(script, /pre\.append\(/)
})

test("the stream sends stored lines, then live ones, and closes once the build is terminal", async () => {
  const h = setup()
  const key = h.build("web")
  h.provider.push("one")
  await tick()
  const res = await h.get(h.stream())
  assert.equal(res.headers.get("content-type"), "text/event-stream; charset=utf-8")
  assert.equal(res.headers.get("cache-control"), "no-store")
  const body = res.text()
  h.provider.push("two")
  await tick()
  h.service.finished(key)
  const text = await body
  assert.match(text, /id: 1\nevent: line\ndata: one\n\n/)
  assert.match(text, /id: 2\nevent: line\ndata: two\n\n/)
  assert.match(text, /event: end/)

  const again = await (await h.get(h.stream())).text()
  assert.match(again, /data: two[\s\S]*event: end/, "a finished build replays and ends at once")
  assert.equal(h.provider.opened, 1, "a done build is not streamed from the provider again")
})

test("a stream resumes after the last event id and replays a long log in pages", async () => {
  const h = setup({ limits: { pageLines: 7 } })
  const key = h.build("web")
  h.provider.push(Array.from({ length: 50 }, (_, i) => `line ${i + 1}`).join("\n"))
  await tick()
  h.service.finished(key)
  await tick()
  const all = await (await h.get(h.stream())).text()
  const seqs = [...all.matchAll(/^id: (\d+)$/gm)].map((m) => Number(m[1]))
  assert.deepEqual(
    seqs,
    Array.from({ length: 50 }, (_, i) => i + 1),
  )
  const resumed = await (await h.get(h.stream(), { "last-event-id": "48" })).text()
  assert.doesNotMatch(resumed, /data: line 48\n/)
  assert.match(resumed, /data: line 49\n[\s\S]*data: line 50\n[\s\S]*event: end/)
})

test("the page renders a bounded slice and leaves the rest to the stream", async () => {
  const h = setup({ limits: { pageBytes: 100 } })
  const key = h.build("web")
  h.provider.push(Array.from({ length: 40 }, (_, i) => `line ${i + 1}`).join("\n"))
  await tick()
  h.service.finished(key)
  await tick()
  const html = await (await h.get(h.page())).text()
  assert.doesNotMatch(html, /line 40/)
  const after = Number(/data-after="(\d+)"/.exec(html)?.[1])
  assert.ok(after > 0 && after < 40)
  assert.match(html, /data-done="0"/)
})

test("streams are capped per ip, per build and in total; cross-site requests are refused", async () => {
  const h = setup({ limits: { streamsPerIp: 1, streamsPerBuild: 2, streams: 3 } })
  h.build("web")
  h.build("api")
  const open = async (app: string, ip: string) => {
    const controller = new AbortController()
    const res = await h.hono.request(h.stream(app), { signal: controller.signal, headers: { "x-test-ip": ip } })
    return { res, close: () => controller.abort() }
  }
  const first = await open("web", "1.1.1.1")
  assert.equal(first.res.status, 200)
  assert.equal((await open("web", "1.1.1.1")).res.status, 429, "per ip")
  assert.equal((await open("web", "2.2.2.2")).res.status, 200)
  assert.equal((await open("web", "3.3.3.3")).res.status, 429, "per build")
  assert.equal((await open("api", "4.4.4.4")).res.status, 200)
  assert.equal((await open("api", "5.5.5.5")).res.status, 429, "in total")
  assert.equal((await h.get(h.stream(), { "x-test-ip": "6.6.6.6", "sec-fetch-site": "same-site" })).status, 403)

  first.close()
  await tick()
  assert.equal((await open("api", "1.1.1.1")).res.status, 200, "a disconnected viewer frees its slot")
})

test("behind a trusted proxy each viewer is told apart by x-forwarded-for", async () => {
  assert.equal(clientAddress("spoofed, 9.9.9.9, 10.0.0.2", "10.0.0.1", 1), "10.0.0.2")
  assert.equal(clientAddress("spoofed, 9.9.9.9", "10.0.0.1", 2), "spoofed")
  assert.equal(clientAddress("9.9.9.9", "10.0.0.1", 0), "10.0.0.1", "untrusted header is ignored")
  assert.equal(clientAddress("9.9.9.9", "10.0.0.1", 3), "10.0.0.1", "too few hops falls back to the socket")

  const h = setup({ trustedProxies: 1, limits: { streamsPerIp: 1 } })
  h.build("web")
  const viewers = await Promise.all(
    ["7.7.7.1", "7.7.7.2", "7.7.7.2"].map((ip) => h.get(h.stream(), { "x-forwarded-for": `evil, ${ip}` })),
  )
  assert.deepEqual(
    viewers.map((r) => r.status),
    [200, 200, 429],
  )
  for (const r of viewers) await r.body?.cancel().catch(() => {})
})

test("tiny lines are charged their row cost, and a full log stays open until the build ends", async () => {
  const h = setup({ limits: { bytesPerBuild: 64 * 10, linesPerBuild: 1000 } })
  const key = h.build("web")
  h.provider.push(Array.from({ length: 100 }, () => "x").join("\n"))
  await tick()
  const lines = h.stored()
  assert.ok(lines.length <= 10, `${lines.length} rows for a 640 byte cap`)
  assert.equal(lines.at(-1), TRUNCATED)

  const page = await (await h.get(h.page())).text()
  assert.match(page, /data-done="0"/, "the build is still running")
  const body = (await h.get(h.stream())).text()
  await tick()
  h.service.finished(key)
  assert.match(await body, /event: end/)
})

test("the line count is capped", async () => {
  const h = setup({ limits: { linesPerBuild: 5 } })
  h.build("web")
  h.provider.push(Array.from({ length: 20 }, (_, i) => `line ${i}`).join("\n"))
  await tick()
  assert.deepEqual(h.stored(), ["line 0", "line 1", "line 2", "line 3", TRUNCATED])
})

test("a 100 KB hostile line does not stall the server", async () => {
  const h = setup()
  h.build("web")
  const start = performance.now()
  h.provider.push("a.".repeat(50_000))
  await tick()
  assert.ok(performance.now() - start < 200)
  assert.match(h.stored()[0] ?? "", /\[line cut\]$/)
})

test("public repos get no link and are refused until sign-in exists", async () => {
  const h = setup({ private: false })
  h.build("web")
  assert.equal(h.service.link(REPO, 12, "web", SHA), undefined)
  for (const path of ["/logs", "/logs/stream"]) {
    const res = await h.get(`${path}?t=${token({})}`)
    assert.equal(res.status, 403)
    assert.match(await res.text(), /sign-in/)
  }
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
