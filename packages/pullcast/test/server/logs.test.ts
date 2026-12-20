import assert from "node:assert/strict"
import { randomBytes } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { test } from "node:test"
import { setTimeout as delay } from "node:timers/promises"
import vm from "node:vm"
import { Hono } from "hono"
import type { GitHubClient } from "../../src/github/client.ts"
import type { DeployRef, ProviderAdapter } from "../../src/providers/index.ts"
import { openDatabase } from "../../src/server/db.ts"
import { createSecretStore, type LogService, startServer } from "../../src/server/index.ts"
import { createLogger } from "../../src/server/log.ts"
import { clientAddress, createLogService, LOG_LIMITS, TRUNCATED } from "../../src/server/logs/service.ts"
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
    adapter?: (fake: FakeLog) => (name: string) => ProviderAdapter | undefined
    db?: DatabaseSync
    github?: (installationId: number, signal: AbortSignal) => GitHubClient
  } = {},
) {
  const db = options.db ?? openDatabase(":memory:")
  const clock = { now: T0 }
  const provider = new FakeLog()
  const secrets = options.secrets ?? {}
  const lines: string[] = []
  for (const pr of [12, 13]) {
    db.prepare(
      `INSERT OR IGNORE INTO pull_requests (repo_id, pr_number, owner, repo, installation_id, head_sha, branch, open, fork,
         private, seen, updated_at) VALUES (?, ?, 'acme', 'shop', 5, ?, 'x', 1, 0, ?, '', 0)`,
    ).run(REPO, pr, SHA, options.private === false ? 0 : 1)
  }
  const service = createLogService({
    db,
    key: KEY,
    publicUrl: "https://pullcast.test/",
    adapter: options.adapter?.(provider) ?? ((name) => (name === "keep" ? provider.adapter() : undefined)),
    secret: (repoId, name) => (repoId === REPO ? secrets[name] : undefined),
    globalSecrets: () => options.global ?? [],
    log: createLogger((line) => lines.push(line)),
    now: () => clock.now,
    graceMs: 0,
    ...(options.trustedProxies === undefined
      ? { clientIp: (c) => c.req.header("x-test-ip") ?? "1.1.1.1" }
      : { trustedProxies: options.trustedProxies }),
    ...(options.limits ? { limits: options.limits } : {}),
    ...(options.github ? { github: options.github } : {}),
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
  const get = (url: string, headers: Record<string, string> = {}, signal?: AbortSignal) =>
    hono.request(url, { headers, ...(signal ? { signal } : {}) })
  const stored = () =>
    (h0.db.prepare("SELECT line FROM build_log_lines ORDER BY build_id, seq").all() as { line: string }[]).map(
      (r) => r.line,
    )
  const h0 = { db, clock, provider, service, secrets, hono, build, page, stream, get, stored, lines }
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
  await delay(10)
  assert.equal((h.db.prepare("SELECT done FROM build_logs").get() as { done: number }).done, 1)
  const html = await (await h.get(h.page())).text()
  assert.doesNotMatch(html, /line 40/)
  const after = Number(/data-after="(\d+)"/.exec(html)?.[1])
  assert.ok(after > 0 && after < 40)
  assert.match(html, /data-done="0"/, "a finished build whose page was cut still streams the rest")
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

/** GitHub's `GET /repos/acme/shop`, one answer per call; a thrown answer is a failed request. */
function repoReads(...answers: ({ id: number; private: boolean } | Error)[]) {
  const paths: string[] = []
  const github = (installationId: number) =>
    ({
      async request<T>(_method: string, path: string): Promise<T> {
        assert.equal(installationId, 5)
        paths.push(path)
        const answer = answers.shift() ?? assert.fail("unexpected repo read")
        if (answer instanceof Error) throw answer
        return answer as T
      },
    }) as unknown as GitHubClient
  return { github, paths }
}

test("a link stops opening once GitHub says the repo went public, even with the event missed", async () => {
  const gh = repoReads({ id: REPO, private: false })
  const h = setup({ github: gh.github })
  h.build("web")
  const url = h.page()
  const res = await h.get(url)
  assert.equal(res.status, 403)
  assert.deepEqual(gh.paths, ["/repos/acme/shop"])
  assert.equal(h.service.link(REPO, 12, "web", SHA), undefined, "no new links either")
})

test("a repo's visibility is read once per cache window, and a failed read opens nothing for a while", async () => {
  const gh = repoReads({ id: REPO, private: true }, new Error("github down"), { id: REPO, private: true })
  const h = setup({ github: gh.github })
  h.build("web")
  const url = h.page()
  assert.equal((await h.get(url)).status, 200)
  assert.equal((await h.get(url)).status, 200)
  assert.equal(gh.paths.length, 1)
  h.clock.now += 5 * 60_000 + 1
  const failed = await h.get(url)
  assert.equal(failed.status, 503)
  assert.match(await failed.text(), /couldn(&#39;|')t check/)
  assert.equal((await h.get(url)).status, 503, "a failed read is remembered")
  assert.equal(gh.paths.length, 2)
  h.clock.now += 20_000 + 1
  assert.equal((await h.get(url)).status, 200)
  assert.equal(gh.paths.length, 3)
})

/** A GitHub whose repo read waits until `answer` is called, counting reads and warn lines. */
function heldRead() {
  const paths: string[] = []
  let answer: (value: { id: number; private?: boolean } | Error) => void = () => {}
  let signal: AbortSignal | undefined
  const github = (_installationId: number, s: AbortSignal) =>
    ({
      request<T>(_method: string, path: string): Promise<T> {
        paths.push(path)
        signal = s
        return new Promise<T>((resolve, reject) => {
          answer = (value) => (value instanceof Error ? reject(value) : resolve(value as T))
          s.addEventListener("abort", () => reject(s.reason), { once: true })
        })
      },
    }) as unknown as GitHubClient
  return { github, paths, answer: (v: { id: number; private?: boolean } | Error) => answer(v), signal: () => signal }
}

test("concurrent opens of one repo share a single GitHub read", async () => {
  const gh = heldRead()
  const h = setup({ github: gh.github })
  h.build("web")
  const url = h.page()
  const opens = Array.from({ length: 20 }, () => h.get(url))
  await tick()
  gh.answer({ id: REPO, private: true })
  const statuses = (await Promise.all(opens)).map((r) => r.status)
  assert.deepEqual(new Set(statuses), new Set([200]))
  assert.equal(gh.paths.length, 1)
})

test("a private answer that lands after the repo went public is not cached", async () => {
  const flag = (h: ReturnType<typeof setup>, value: number) =>
    h.db.prepare("UPDATE pull_requests SET private = ? WHERE repo_id = ?").run(value, REPO)
  const gh = heldRead()
  const h = setup({ github: gh.github })
  h.build("web")
  const url = h.page()
  const open = h.get(url)
  await tick()
  flag(h, 0)
  gh.answer({ id: REPO, private: true })
  assert.equal((await open).status, 403)
  flag(h, 1)
  void h.get(url)
  await tick()
  assert.equal(gh.paths.length, 2, "the late answer left no cached private behind")
  gh.answer({ id: REPO, private: true })
})

test("a client that leaves during the visibility read is not logged", async () => {
  const gh = heldRead()
  const h = setup({ github: gh.github })
  h.build("web")
  const client = new AbortController()
  const open = h.get(h.page(), {}, client.signal)
  await tick()
  client.abort()
  await Promise.resolve(open).catch(() => undefined)
  gh.answer({ id: REPO, private: true })
  await tick()
  assert.equal(gh.signal()?.aborted, false, "the shared read outlives one client")
  assert.deepEqual(
    h.lines.filter((line) => line.includes("visibility")),
    [],
  )
})

test("a GitHub read that hangs is given up after the visibility timeout", async () => {
  assert.equal(LOG_LIMITS.visibilityTimeoutMs, 10_000)
  const gh = heldRead()
  const h = setup({ github: gh.github, limits: { visibilityTimeoutMs: 30 } })
  h.build("web")
  const res = await h.get(h.page())
  assert.equal(res.status, 503)
  assert.equal(gh.signal()?.aborted, true)
})

test("an answer without a private field counts as public", async () => {
  const gh = repoReads({ id: REPO } as { id: number; private: boolean })
  const h = setup({ github: gh.github })
  h.build("web")
  const res = await h.get(h.page())
  assert.equal(res.status, 403)
  assert.match(await res.text(), /public repos need GitHub sign-in/)
})

test("an open stream ends once the repo goes public, before sending another line", async () => {
  const h = setup()
  h.build("web")
  h.provider.push("one")
  await tick()
  const body = (await h.get(h.stream())).text()
  await tick()
  h.db.prepare("UPDATE pull_requests SET private = 0 WHERE repo_id = ?").run(REPO)
  h.provider.push("two")
  const text = await body
  assert.match(text, /data: one\n/)
  assert.doesNotMatch(text, /data: two/)
  assert.match(text, /event: end\ndata: This repo is public now/)
})

test("a repo name that now points at another repo opens nothing, and says the repo moved", async () => {
  const gh = repoReads({ id: REPO + 1, private: true })
  const h = setup({ github: gh.github })
  h.build("web")
  const res = await h.get(h.page())
  assert.equal(res.status, 403)
  assert.match(await res.text(), /renamed or moved/)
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

const CAP_LINE = "x".repeat(100)
const PER_BUILD = 10 * (CAP_LINE.length + 64)

/** Three builds of 10 stored lines each, created a millisecond apart: web, then api, then docs. */
async function threeBuilds(h: ReturnType<typeof setup>) {
  h.provider.push(Array.from({ length: 10 }, () => CAP_LINE).join("\n"))
  const keys = []
  for (const [i, app] of ["web", "api", "docs"].entries()) {
    h.clock.now = T0 + i
    keys.push(h.build(app))
  }
  await tick(5)
  return keys
}
const apps = (h: ReturnType<typeof setup>) =>
  (h.db.prepare("SELECT app FROM build_logs ORDER BY created_at").all() as { app: string }[]).map((r) => r.app)
const markDone = (h: ReturnType<typeof setup>, ...names: string[]) => {
  for (const app of names) h.db.prepare("UPDATE build_logs SET done = 1 WHERE app = ?").run(app)
}

test("past the total cap the oldest finished builds are pruned first, never one still running", async () => {
  const h = setup({ limits: { bytesTotal: 2 * PER_BUILD } })
  await threeBuilds(h)
  markDone(h, "api", "docs")
  assert.equal(h.service.prune(), 1)
  assert.deepEqual(apps(h), ["web", "docs"])
  assert.equal(h.service.prune(), 0)
})

test("a build finishing over the total cap prunes at once", async () => {
  const h = setup({ limits: { bytesTotal: 2 * PER_BUILD } })
  for (const key of await threeBuilds(h)) h.service.finished(key)
  for (let i = 0; i < 100 && apps(h).length > 2; i++) await delay(1)
  assert.deepEqual(apps(h), ["api", "docs"])
})

test("a store over the total cap is pruned when the service starts", async () => {
  const first = setup()
  await threeBuilds(first)
  markDone(first, "web", "api", "docs")
  first.service.close()
  setup({ db: first.db, limits: { bytesTotal: PER_BUILD } })
  await tick()
  assert.deepEqual(apps(first), ["docs"])
})

test("expired builds count toward the cap before any fresh one is dropped", async () => {
  const h = setup({ limits: { bytesTotal: PER_BUILD } })
  await threeBuilds(h)
  markDone(h, "web", "api", "docs")
  h.db.prepare("UPDATE build_logs SET created_at = ? WHERE app = 'web'").run(T0 - LINK_LIFETIME_MS - 1)
  assert.equal(h.service.prune(), 2)
  assert.deepEqual(apps(h), ["docs"])
})

test("a new database file uses incremental auto_vacuum", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pullcast-vacuum-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const db = openDatabase(join(dir, "pullcast.db"))
  t.after(() => db.close())
  assert.equal((db.prepare("PRAGMA auto_vacuum").get() as { auto_vacuum: number }).auto_vacuum, 2)
})

test("pruning gives the freed pages back", async () => {
  const h = setup()
  h.build("web")
  h.provider.push(...Array.from({ length: 2000 }, (_, i) => `line ${i} ${"y".repeat(200)}\n`))
  await tick(5)
  h.clock.now = T0 + LINK_LIFETIME_MS + 1
  assert.equal(h.service.prune(), 1)
  assert.equal((h.db.prepare("PRAGMA freelist_count").get() as { freelist_count: number }).freelist_count, 0)
})

test("a database made before auto_vacuum gets one VACUUM at its first prune", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pullcast-vacuum-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, "pullcast.db")
  const old = new DatabaseSync(file)
  old.exec("CREATE TABLE legacy (a)")
  old.close()
  const db = openDatabase(file)
  t.after(() => db.close())
  const mode = () => (db.prepare("PRAGMA auto_vacuum").get() as { auto_vacuum: number }).auto_vacuum
  assert.equal(mode(), 0)
  const h = setup({ db })
  h.build("web")
  h.provider.push("old\n")
  await tick()
  h.clock.now = T0 + LINK_LIFETIME_MS + 1
  assert.equal(h.service.prune(), 1)
  assert.equal(mode(), 2)
})

/** A database made before auto_vacuum was set, whose full VACUUM fails like on a full disk. */
function diskFull(t: { after: (fn: () => void) => void }, legacy = true) {
  const dir = mkdtempSync(join(tmpdir(), "pullcast-vacuum-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, "pullcast.db")
  if (legacy) {
    const old = new DatabaseSync(file)
    old.exec("CREATE TABLE legacy (a)")
    old.close()
  }
  const real = openDatabase(file)
  t.after(() => real.close())
  const state = { vacuums: 0 }
  const db = new Proxy(real, {
    get(target, prop) {
      if (prop === "exec") {
        return (sql: string) => {
          if (/^\s*VACUUM\b/i.test(sql)) {
            state.vacuums++
            throw new Error("database or disk is full")
          }
          return target.exec(sql)
        }
      }
      const value = Reflect.get(target, prop, target)
      return typeof value === "function" ? value.bind(target) : value
    },
  })
  return { db, state }
}

test("a full VACUUM that failed is retried by the hourly or startup prune, not at every build end", (t) => {
  const { db, state } = diskFull(t)
  const h = setup({ db, adapter: () => () => undefined })
  t.after(() => h.service.close())
  const finish = (app: string) => h.service.finished(h.build(app))
  finish("web")
  h.clock.now += LINK_LIFETIME_MS + 1
  finish("api")
  assert.equal(state.vacuums, 1, "the build end that pruned web tried once")
  h.clock.now += LINK_LIFETIME_MS + 1
  finish("docs")
  assert.equal(state.vacuums, 1, "the next build end only drops pages")
  h.clock.now += LINK_LIFETIME_MS + 1
  assert.throws(() => h.service.prune(), /disk is full/)
  assert.equal(state.vacuums, 2)
})

test("once auto_vacuum is incremental, pruning never runs a full VACUUM", (t) => {
  const { db, state } = diskFull(t, false)
  const h = setup({ db, adapter: () => () => undefined })
  t.after(() => h.service.close())
  h.service.finished(h.build("web"))
  h.clock.now += LINK_LIFETIME_MS + 1
  assert.equal(h.service.prune(), 1)
  assert.equal(state.vacuums, 0)
})

test("the startup prune runs after start-up returns, so a legacy VACUUM never delays listening", async (t) => {
  const { db, state } = diskFull(t)
  const first = setup({ db, adapter: () => () => undefined })
  first.service.finished(first.build("web"))
  first.service.close()
  db.prepare("UPDATE build_logs SET created_at = 0").run()
  const h = setup({ db, adapter: () => () => undefined })
  t.after(() => h.service.close())
  assert.equal(state.vacuums, 0)
  await delay(5)
  assert.equal(state.vacuums, 1)
})

test("a log collector that cannot start still serves the stream and frees its slots", async () => {
  let broken = true
  const h = setup({
    limits: { streams: 1, streamsPerIp: 1, streamsPerBuild: 1 },
    adapter: (fake) => (name) => {
      if (broken) throw new Error("adapter factory down")
      return name === "keep" ? fake.adapter() : undefined
    },
  })
  assert.throws(() => h.build("web"), /adapter factory down/)
  const first = await h.get(h.stream())
  assert.equal(first.status, 200)
  await first.body?.cancel()
  await tick()
  broken = false
  const second = await h.get(h.stream())
  assert.equal(second.status, 200, "the ip is not stuck at 429")
  await second.body?.cancel()
  assert.ok(h.lines.some((line) => line.includes("log collector not started")))
})

test("a stream whose client stopped reading still ends at its lifetime and frees its slot", async () => {
  const h = setup({ limits: { streamLifetimeMs: 30, streamsPerIp: 1, pageLines: 5 } })
  h.build("web")
  h.provider.push(Array.from({ length: 100 }, (_, i) => `line ${i}`).join("\n"))
  await tick()
  const stalled = await h.get(h.stream())
  assert.equal(stalled.status, 200)
  assert.equal((await h.get(h.stream())).status, 429)
  await delay(80)
  const next = await h.get(h.stream())
  assert.equal(next.status, 200)
  await next.body?.cancel()
  assert.match(await stalled.text(), /data: line 0\n/, "the stalled stream ends with what it had queued")
})

test("a proxied request without trusted proxies warns once", async () => {
  const h = setup({ trustedProxies: 0 })
  h.build("web")
  for (let i = 0; i < 2; i++) await (await h.get(h.stream(), { "x-forwarded-for": `9.9.9.${i}` })).body?.cancel()
  assert.equal(h.lines.filter((line) => line.includes("PULLCAST_TRUSTED_PROXIES is 0")).length, 1)
})

test("the page renders every page of a short log and hands the stream the last line", async () => {
  const h = setup({ limits: { pageLines: 7 } })
  const key = h.build("web")
  h.provider.push(Array.from({ length: 50 }, (_, i) => `line ${i + 1}`).join("\n"))
  await tick()
  const running = await (await h.get(h.page())).text()
  assert.match(running, /line 50/)
  assert.match(running, /data-after="50"/)
  assert.match(running, /data-done="0"/)
  h.service.finished(key)
  await delay(10)
  assert.match(await (await h.get(h.page())).text(), /data-done="1"/)
})

test("the page script streams after the rendered line and resumes after the last line it got", async () => {
  const h = setup({ limits: { streamLifetimeMs: 50 } })
  h.build("web")
  h.provider.push("one\ntwo")
  await tick()
  const pageUrl = h.page()
  const rendered = /data-after="(\d+)"/.exec(await (await h.get(pageUrl)).text())?.[1]
  assert.equal(rendered, "2")
  h.provider.push("three")
  await tick()
  const script = await (await h.get("/logs/assets/log.js")).text()
  const urls: string[] = []
  const appended: string[] = []
  const status = { textContent: "", after() {} }
  let retry = () => {}
  const button = {
    type: "",
    textContent: "",
    hidden: true,
    addEventListener: (_event: string, fn: () => void) => {
      retry = fn
    },
  }
  const pre = {
    dataset: { after: rendered, done: "0" },
    textContent: "one\ntwo",
    append: (t: string) => appended.push(t),
  }
  vm.runInNewContext(script, {
    document: {
      getElementById: (id: string) => (id === "log" ? pre : id === "status" ? status : null),
      createElement: () => button,
      body: { scrollHeight: 0 },
    },
    window: { innerHeight: 0, scrollY: 0, scrollTo() {} },
    location: { search: new URL(pageUrl, "http://x").search },
    URLSearchParams,
    TextDecoderStream,
    fetch: async (url: string, init: RequestInit) => {
      urls.push(url)
      return h.hono.request(url, init)
    },
  })
  for (let i = 0; i < 200 && status.textContent !== "Connection lost."; i++) await delay(5)
  assert.equal(status.textContent, "Connection lost.")
  assert.match(urls[0] ?? "", /&after=2$/)
  assert.deepEqual(appended, ["\nthree"])
  retry()
  for (let i = 0; i < 200 && urls.length < 2; i++) await delay(5)
  assert.match(urls[1] ?? "", /&after=3$/)
})

test("a stream reads one page ahead of its client, never the whole log", async () => {
  const h = setup({ limits: { pageLines: 7 } })
  const key = h.build("web")
  h.provider.push(Array.from({ length: 50 }, (_, i) => `line ${i + 1}`).join("\n"))
  await tick()
  h.service.finished(key)
  await tick()
  const res = await h.get(h.stream())
  await tick()
  h.db.prepare("DELETE FROM build_log_lines").run()
  const text = await res.text()
  const sent = [...text.matchAll(/^id: /gm)].length
  assert.ok(sent > 0 && sent <= 7, `${sent} lines were read ahead of the client`)
  assert.match(text, /event: end/)
})

test("closing a stream frees its per-build slot", async () => {
  const h = setup({ limits: { streamsPerBuild: 1 } })
  h.build("web")
  const controller = new AbortController()
  const first = await h.hono.request(h.stream(), { signal: controller.signal, headers: { "x-test-ip": "1.1.1.1" } })
  assert.equal(first.status, 200)
  assert.equal((await h.get(h.stream(), { "x-test-ip": "2.2.2.2" })).status, 429)
  controller.abort()
  await tick()
  const again = await h.get(h.stream(), { "x-test-ip": "3.3.3.3" })
  assert.equal(again.status, 200)
  await again.body?.cancel()
})

test("a line and the build's counters are stored together or not at all", async () => {
  const h = setup()
  h.db.exec(`CREATE TRIGGER fail_second BEFORE UPDATE OF lines ON build_logs WHEN NEW.lines = 2
    BEGIN SELECT RAISE(ABORT, 'disk full'); END`)
  h.build("web")
  h.provider.push("one\ntwo\nthree")
  await tick()
  const { lines } = h.db.prepare("SELECT lines FROM build_logs").get() as { lines: number }
  assert.equal(h.stored().length, lines)
})

test("a huge chunk is only read as far as the log cap", async () => {
  const h = setup({ limits: { linesPerBuild: 5 } })
  h.build("web")
  const chunk = "x\n".repeat(10_000_000)
  const start = performance.now()
  h.provider.push(chunk)
  await tick()
  const took = performance.now() - start
  assert.equal(h.stored().length, 5)
  assert.ok(took < 1000, `${Math.round(took)} ms`)
})

test("a server with a public url but no GitHub to recheck visibility warns at startup", async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), "pullcast-logs-"))
  t.after(() => rmSync(dataDir, { recursive: true, force: true }))
  const env = { PULLCAST_SECRET_KEY: randomBytes(32).toString("base64"), PULLCAST_PUBLIC_URL: "https://pullcast.test" }
  const lines: string[] = []
  const server = await startServer({
    dataDir,
    port: 0,
    hostname: "127.0.0.1",
    env,
    log: createLogger((l) => lines.push(l)),
  })
  t.after(() => server.close())
  assert.ok(
    lines.some((line) => line.includes("log links are not rechecked")),
    lines.join("\n"),
  )
})

test("serve wires trusted proxies, repo secrets and server secrets into the log service", async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), "pullcast-logs-"))
  t.after(() => rmSync(dataDir, { recursive: true, force: true }))
  const key = randomBytes(32).toString("base64")
  const seed = openDatabase(join(dataDir, "pullcast.db"))
  const store = createSecretStore(seed, Buffer.from(key, "base64"))
  store.set(`repo:${REPO}`, "DB_PASS", "repo-secret-value")
  store.set("app", "webhook_secret", "webhook-secret-value")
  store.set("provider:dokploy", "api_key", "dokploy-api-key-value")
  seed.close()
  const env = { PULLCAST_SECRET_KEY: key, PULLCAST_PUBLIC_URL: "https://pullcast.test", PULLCAST_TRUSTED_PROXIES: "1" }
  const quiet = createLogger(() => {})
  for (const bad of ["11", "-1", "1.5", "two"]) {
    const options = { dataDir, port: 0, hostname: "127.0.0.1", log: quiet }
    await assert.rejects(startServer({ ...options, env: { ...env, PULLCAST_TRUSTED_PROXIES: bad } }), /TRUSTED_PROXIES/)
  }

  const provider = new FakeLog()
  provider.push("repo-secret-value webhook-secret-value dokploy-api-key-value")
  let deps: { db: DatabaseSync; logs: LogService } | undefined
  const server = await startServer({
    dataDir,
    port: 0,
    hostname: "127.0.0.1",
    env,
    log: quiet,
    logAdapter: (name) => (name === "keep" ? provider.adapter() : undefined),
    createHandler: (d) => {
      deps = d
      return async () => {}
    },
  })
  t.after(() => server.close())
  const { db, logs } = deps!
  db.prepare(
    `INSERT INTO pull_requests (repo_id, pr_number, owner, repo, installation_id, head_sha, branch, open, fork,
       private, seen, updated_at) VALUES (?, 12, 'acme', 'shop', 5, ?, 'x', 1, 0, 1, '', 0)`,
  ).run(REPO, SHA)
  const deploy = { app: {} as DeployRef["app"], sha: SHA, id: "dep-web", submittedAt: T0 }
  logs.started({
    repoId: REPO,
    pr: 12,
    app: "web",
    sha: SHA,
    submittedAt: T0,
    connection: "keep",
    deploy,
    secretNames: ["DB_PASS"],
  })
  await tick()
  const base = `http://127.0.0.1:${server.address.port}`
  const path = (logs.link(REPO, 12, "web", SHA) ?? assert.fail("no link")).slice("https://pullcast.test".length)
  const page = await (await fetch(base + path)).text()
  assert.doesNotMatch(page, /repo-secret-value|webhook-secret-value|dokploy-api-key-value/)
  assert.match(page, /\*\*\* \*\*\* \*\*\*/)

  const viewers = Array.from({ length: 5 }, () => new AbortController())
  const statuses: number[] = []
  for (const [i, controller] of viewers.entries()) {
    const res = await fetch(base + path.replace("/logs?", "/logs/stream?"), {
      signal: controller.signal,
      headers: { "x-forwarded-for": `9.9.9.${i}` },
    })
    statuses.push(res.status)
  }
  for (const controller of viewers) controller.abort()
  assert.deepEqual(statuses, [200, 200, 200, 200, 200], "five viewers behind one proxy are five ips")
})

test("a failed full VACUUM is retried by a full prune that has nothing to drop", (t) => {
  const { db, state } = diskFull(t)
  const h = setup({ db, adapter: () => () => undefined })
  t.after(() => h.service.close())
  h.service.finished(h.build("web"))
  h.clock.now += LINK_LIFETIME_MS + 1
  h.service.finished(h.build("api"))
  assert.equal(state.vacuums, 1)
  assert.throws(() => h.service.prune(), /disk is full/)
  assert.equal(state.vacuums, 2)
})

test("the hourly prune is a full one, and closing before the startup prune cancels it", (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setImmediate"] })
  const { db, state } = diskFull(t)
  const seed = setup({ db, adapter: () => () => undefined })
  seed.service.finished(seed.build("old"))
  seed.service.close()
  t.mock.timers.tick(1)
  db.prepare("UPDATE build_logs SET created_at = 0").run()
  const first = setup({ db, adapter: () => () => undefined })
  first.service.close()
  t.mock.timers.tick(1)
  assert.equal(state.vacuums, 0, "the closed service's startup prune never ran")

  const h = setup({ db, adapter: () => () => undefined })
  t.after(() => h.service.close())
  h.service.finished(h.build("web"))
  h.clock.now += LINK_LIFETIME_MS + 1
  h.service.finished(h.build("api"))
  t.mock.timers.tick(1)
  const before = state.vacuums
  t.mock.timers.tick(60 * 60 * 1000)
  assert.equal(state.vacuums, before + 1)
})

test("a legacy database with nothing to drop sees no VACUUM at startup or hourly", (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setImmediate"] })
  const { db, state } = diskFull(t)
  const h = setup({ db, adapter: () => () => undefined })
  t.after(() => h.service.close())
  t.mock.timers.tick(1)
  t.mock.timers.tick(60 * 60 * 1000)
  assert.equal(state.vacuums, 0)
})
