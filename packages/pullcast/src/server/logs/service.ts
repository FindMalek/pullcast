import type { DatabaseSync } from "node:sqlite"
import { getConnInfo } from "@hono/node-server/conninfo"
import type { Context, Hono } from "hono"
import type { GitHubClient } from "../../github/client.ts"
import type { DeployRef, ProviderAdapter } from "../../providers/index.ts"
import { transaction } from "../db.ts"
import type { Logger } from "../log.ts"
import { LOG_PAGE_HEADERS, LOG_PAGE_SCRIPT, LOG_PAGE_STYLE, renderLogPage, renderMessagePage } from "./page.ts"
import { createRedactor, maskSecrets } from "./redact.ts"
import { LINK_LIFETIME_MS, type LogGrant, signLogToken, verifyLogToken } from "./token.ts"

export const LOG_LIMITS = {
  /** Stored bytes per build, each line charged `lineOverheadBytes` on top so tiny lines cannot multiply rows. */
  bytesPerBuild: 5 * 1024 * 1024,
  lineOverheadBytes: 64,
  linesPerBuild: 50_000,
  /** Stored bytes across all builds; past it the oldest finished builds are pruned first. */
  bytesTotal: 512 * 1024 * 1024,
  retentionMs: LINK_LIFETIME_MS,
  streams: 100,
  streamsPerIp: 4,
  streamsPerBuild: 20,
  streamLifetimeMs: 60 * 60 * 1000,
  /** Lines read from the store per step of a stream, and the most the HTML page renders inline. */
  pageLines: 500,
  pageBytes: 256 * 1024,
  /** How long GitHub's "private" for a repo is trusted, how long a failed read refuses without asking again, and the read's own limit. */
  visibilityMs: 5 * 60 * 1000,
  visibilityRetryMs: 20 * 1000,
  visibilityTimeoutMs: 10 * 1000,
}

export interface BuildKey {
  repoId: number
  pr: number
  app: string
  sha: string
  submittedAt: number
}

export interface LogServiceOptions {
  db: DatabaseSync
  /** HMAC key for log links, from the secret store. */
  key: Buffer
  /** Public origin of this server, e.g. `https://pullcast.example.com`; no links without it. */
  publicUrl: string
  adapter: (connection: string) => ProviderAdapter | undefined
  /** Per-repo secret values, so env secrets never reach the log store. */
  secret: (repoId: number, name: string) => string | undefined
  /** Server-wide values to mask too (webhook secret, provider keys). */
  globalSecrets?: () => string[]
  log: Logger
  now?: () => number
  /** How long a collector keeps reading after the build is terminal, for the provider's last lines. */
  graceMs?: number
  heartbeatMs?: number
  /** Reverse proxies in front of the server; the client is the address that many hops from the right of X-Forwarded-For. */
  trustedProxies?: number
  clientIp?: (c: Context) => string
  limits?: Partial<typeof LOG_LIMITS>
  /** Rechecks a repo's visibility when a link is opened, for a `publicized` delivery that never arrived. */
  github?: (installationId: number, signal: AbortSignal) => GitHubClient
}

export interface LogService {
  /** A build the provider accepted; call again once its deployment id is known. Collection starts with an id. */
  started(build: BuildKey & { connection: string; deploy: DeployRef; secretNames: string[] }): void
  /** The build reached a terminal state: collect what is left, then close every stream of it. */
  finished(build: BuildKey): void
  /** Signed page URL for the newest build of this app at `sha`; none while the repo is public (no sign-in yet). */
  link(repoId: number, pr: number, app: string, sha: string): string | undefined
  mount(app: Hono): void
  prune(): number
  close(): void
}

interface BuildRow {
  id: number
  repo_id: number
  pr_number: number
  app: string
  sha: string
  submitted_at: number
  connection: string
  deploy: string
  secret_names: string
  bytes: number
  lines: number
  source_lines: number
  terminal: number
  done: number
  created_at: number
}

interface LineRow {
  seq: number
  line: string
}

export const TRUNCATED = "[log truncated: over the size limit, the rest is on the provider]"

/** The client address: the socket peer, or with `trusted` proxies in front, that many entries from the right of X-Forwarded-For. */
export function clientAddress(forwardedFor: string | undefined, socket: string | undefined, trusted: number): string {
  if (trusted > 0 && forwardedFor) {
    const hops = forwardedFor
      .split(",")
      .map((hop) => hop.trim())
      .filter(Boolean)
    const hop = hops[hops.length - trusted]
    if (hop) return hop
  }
  return socket ?? "unknown"
}

/** The lines of a chunk one at a time, as `split` would give them, so a huge chunk is never copied into an array. */
function* splitLines(chunk: string): Generator<string> {
  const breaks = /\r\n|\r|\n/g
  let start = 0
  for (let match = breaks.exec(chunk); match; match = breaks.exec(chunk)) {
    yield chunk.slice(start, match.index)
    start = breaks.lastIndex
  }
  yield chunk.slice(start)
}

export function createLogService(options: LogServiceOptions): LogService {
  const { db, log } = options
  const now = options.now ?? Date.now
  const limits = { ...LOG_LIMITS, ...options.limits }
  const graceMs = options.graceMs ?? 30_000
  const heartbeatMs = options.heartbeatMs ?? 15_000
  const trusted = options.trustedProxies ?? 0
  let proxyWarned = false
  const clientIp =
    options.clientIp ??
    ((c: Context) => {
      let socket: string | undefined
      try {
        socket = getConnInfo(c).remote.address
      } catch {}
      const forwarded = c.req.header("x-forwarded-for")
      if (trusted === 0 && forwarded && !proxyWarned) {
        proxyWarned = true
        log.warn(
          "a log stream came through a proxy but PULLCAST_TRUSTED_PROXIES is 0, so every viewer shares one per-ip limit; set it to the number of proxies",
        )
      }
      return clientAddress(forwarded, socket, trusted)
    })
  const publicUrl = options.publicUrl.replace(/\/+$/, "")

  const q = {
    upsert: db.prepare(
      `INSERT INTO build_logs (repo_id, pr_number, app, sha, submitted_at, connection, deploy, secret_names, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (repo_id, pr_number, app, sha, submitted_at) DO UPDATE SET deploy = excluded.deploy,
         secret_names = excluded.secret_names
       RETURNING id`,
    ),
    byKey: db.prepare(
      "SELECT * FROM build_logs WHERE repo_id = ? AND pr_number = ? AND app = ? AND sha = ? AND submitted_at = ?",
    ),
    byId: db.prepare("SELECT * FROM build_logs WHERE id = ?"),
    newest: db.prepare(
      `SELECT * FROM build_logs WHERE repo_id = ? AND pr_number = ? AND app = ? AND sha = ?
       ORDER BY submitted_at DESC, id DESC LIMIT 1`,
    ),
    page: db.prepare("SELECT seq, line FROM build_log_lines WHERE build_id = ? AND seq > ? ORDER BY seq LIMIT ?"),
    insertLine: db.prepare("INSERT INTO build_log_lines (build_id, seq, line) VALUES (?, ?, ?)"),
    grow: db.prepare("UPDATE build_logs SET bytes = ?, lines = ?, source_lines = ? WHERE id = ?"),
    seen: db.prepare("UPDATE build_logs SET source_lines = ? WHERE id = ?"),
    terminal: db.prepare("UPDATE build_logs SET terminal = 1 WHERE id = ?"),
    done: db.prepare("UPDATE build_logs SET done = 1 WHERE id = ?"),
    isPrivate: db.prepare("SELECT private FROM pull_requests WHERE repo_id = ? AND pr_number = ?"),
    repoOf: db.prepare("SELECT owner, repo, installation_id FROM pull_requests WHERE repo_id = ? AND pr_number = ?"),
    goPublic: db.prepare("UPDATE pull_requests SET private = 0 WHERE repo_id = ?"),
    expired: db.prepare("SELECT id FROM build_logs WHERE created_at < ?"),
    oldestFirst: db.prepare("SELECT id, bytes FROM build_logs WHERE done = 1 ORDER BY created_at, id"),
    totalBytes: db.prepare("SELECT coalesce(sum(bytes), 0) AS bytes FROM build_logs"),
    remove: db.prepare("DELETE FROM build_logs WHERE id = ?"),
  }

  const collectors = new Map<number, AbortController>()
  const listeners = new Map<number, Set<() => void>>()
  const graceTimers = new Map<number, NodeJS.Timeout>()
  const streamsByIp = new Map<string, number>()
  const streamsByBuild = new Map<number, number>()
  let streams = 0
  let closed = false
  let vacuumFailed = false

  const row = (id: number) => q.byId.get(id) as BuildRow | undefined
  const wake = (id: number) => {
    for (const listener of listeners.get(id) ?? []) listener()
  }
  const full = (build: Pick<BuildRow, "bytes" | "lines">) =>
    build.bytes >= limits.bytesPerBuild || build.lines >= limits.linesPerBuild

  function secretsFor(build: BuildRow): string[] {
    const names = JSON.parse(build.secret_names) as string[]
    const values = names.map((name) => options.secret(build.repo_id, name)).filter((v) => v !== undefined)
    return [...values, ...(options.globalSecrets?.() ?? [])]
  }

  function markDone(id: number): void {
    q.done.run(id)
    wake(id)
    safePrune(false)
  }

  /** Reads the provider's log into the store; on a restart it skips the lines already read. */
  function collect(id: number): void {
    if (closed || collectors.has(id)) return
    const build = row(id)
    if (!build || build.done) return
    // A full log stops reading but stays open until the build ends, so viewers never see a live build as finished.
    if (full(build)) {
      if (build.terminal) markDone(id)
      return
    }
    const deploy = JSON.parse(build.deploy) as DeployRef
    const adapter = options.adapter(build.connection)
    if (!adapter || !deploy.id) {
      if (build.terminal) markDone(id)
      return
    }
    const controller = new AbortController()
    collectors.set(id, controller)
    const redactor = createRedactor(secretsFor(build))
    let { bytes, lines, source_lines: source } = build
    const skip = build.source_lines
    let seen = 0
    let stopped = false
    const append = (line: string): boolean => {
      const cost = Buffer.byteLength(line) + limits.lineOverheadBytes
      const last = bytes + cost > limits.bytesPerBuild || lines + 1 >= limits.linesPerBuild
      const text = last ? TRUNCATED : line
      lines += 1
      bytes = last ? limits.bytesPerBuild : bytes + cost
      transaction(db, () => {
        q.insertLine.run(id, lines, text)
        q.grow.run(bytes, lines, source, id)
      })
      wake(id)
      return !last
    }
    void (async () => {
      try {
        for await (const chunk of adapter.streamLogs(deploy, controller.signal)) {
          for (const raw of splitLines(chunk)) {
            seen += 1
            // Lines already stored still go through the redactor, so a key block that spans a restart stays hidden.
            const kept = redactor.lines(raw)
            if (seen <= skip) continue
            source = seen
            for (const line of kept) {
              if (!append(line)) {
                stopped = true
                break
              }
            }
            if (stopped) break
          }
          if (stopped) {
            controller.abort(new Error("log full"))
            break
          }
        }
        q.seen.run(source, id)
      } catch (error) {
        if (!controller.signal.aborted) log.warn("log stream failed", { build: id, error })
      } finally {
        collectors.delete(id)
        const timer = graceTimers.get(id)
        if (timer) clearTimeout(timer)
        graceTimers.delete(id)
        // Done only once the build is terminal; a stream that just dropped is picked up again by the next viewer.
        if (!closed && row(id)?.terminal) markDone(id)
      }
    })()
  }

  function started(build: BuildKey & { connection: string; deploy: DeployRef; secretNames: string[] }): void {
    const { id } = q.upsert.get(
      build.repoId,
      build.pr,
      build.app,
      build.sha,
      build.submittedAt,
      build.connection,
      JSON.stringify(build.deploy),
      JSON.stringify(build.secretNames),
      now(),
    ) as { id: number }
    collect(id)
  }

  function finished(key: BuildKey): void {
    const build = q.byKey.get(key.repoId, key.pr, key.app, key.sha, key.submittedAt) as BuildRow | undefined
    if (!build || build.done) return
    q.terminal.run(build.id)
    collect(build.id)
    const controller = collectors.get(build.id)
    if (!controller) {
      markDone(build.id)
      return
    }
    if (graceTimers.has(build.id)) return
    const timer = setTimeout(() => controller.abort(new Error("build finished")), graceMs)
    timer.unref()
    graceTimers.set(build.id, timer)
  }

  function isPrivate(repoId: number, pr: number): boolean {
    return (q.isPrivate.get(repoId, pr) as { private: number } | undefined)?.private === 1
  }

  function link(repoId: number, pr: number, app: string, sha: string): string | undefined {
    if (!publicUrl || !isPrivate(repoId, pr)) return undefined
    const build = q.newest.get(repoId, pr, app, sha) as BuildRow | undefined
    if (!build) return undefined
    const expires = build.created_at + limits.retentionMs
    if (expires <= now()) return undefined
    const token = signLogToken(options.key, { build: build.id, repoId, pr, app, expires })
    return `${publicUrl}/logs?t=${token}`
  }

  type Access = { ok: true; build: BuildRow; grant: LogGrant } | { ok: false; status: 403 | 404 | 503; message: string }

  type Verdict = "private" | "public" | "moved" | "unknown"
  const confirmed = new Map<number, number>()
  const failed = new Map<number, number>()
  const reads = new Map<number, Promise<Verdict>>()

  /** Only a fresh "private" from GitHub for the same repo id keeps a link open; anything else closes it. */
  async function verdict(repoId: number, pr: number, signal: AbortSignal): Promise<Verdict> {
    const github = options.github
    if (!github) return "private"
    const at = confirmed.get(repoId)
    if (at !== undefined && now() - at < limits.visibilityMs) return "private"
    const failedAt = failed.get(repoId)
    if (failedAt !== undefined && now() - failedAt < limits.visibilityRetryMs) return "unknown"
    // One read per repo however many opens wait on it; it runs on its own timeout so no one client's leaving aborts it.
    let read = reads.get(repoId)
    if (!read) {
      read = readVisibility(github, repoId, pr).finally(() => reads.delete(repoId))
      reads.set(repoId, read)
    }
    if (signal.aborted) return "unknown"
    let leave = () => {}
    const left = new Promise<Verdict>((resolve) => {
      leave = () => resolve("unknown")
      signal.addEventListener("abort", leave, { once: true })
    })
    try {
      return await Promise.race([read, left])
    } finally {
      signal.removeEventListener("abort", leave)
    }
  }

  async function readVisibility(
    github: NonNullable<LogServiceOptions["github"]>,
    repoId: number,
    pr: number,
  ): Promise<Verdict> {
    const where = q.repoOf.get(repoId, pr) as { owner: string; repo: string; installation_id: number } | undefined
    if (!where) return "unknown"
    let current: { id?: unknown; private?: unknown }
    try {
      current = await github(where.installation_id, AbortSignal.timeout(limits.visibilityTimeoutMs)).request(
        "GET",
        `/repos/${encodeURIComponent(where.owner)}/${encodeURIComponent(where.repo)}`,
      )
    } catch (error) {
      failed.set(repoId, now())
      log.warn("repo visibility check failed; log links refused for now", { repo: repoId, error: String(error) })
      return "unknown"
    }
    failed.delete(repoId)
    if (current.id !== repoId) {
      // The stored name now points at another repo; a rename or transfer event refreshes it.
      confirmed.delete(repoId)
      q.goPublic.run(repoId)
      return "moved"
    }
    if (current.private !== true) {
      confirmed.delete(repoId)
      q.goPublic.run(repoId)
      return "public"
    }
    // A publicized event may have closed the repo while this read was out; its flag wins over a late "private".
    if (!isPrivate(repoId, pr)) return "public"
    confirmed.set(repoId, now())
    return "private"
  }

  const REFUSALS: Record<Exclude<Verdict, "private">, { status: 403 | 503; message: string }> = {
    public: { status: 403, message: "Logs of public repos need GitHub sign-in, which is not available yet." },
    moved: {
      status: 403,
      message:
        "This repo was renamed or moved, so Pullcast can't confirm it is still private. Open the log from the PR again later.",
    },
    unknown: {
      status: 503,
      message: "Pullcast couldn't check with GitHub that this repo is still private. Try again in a minute.",
    },
  }

  async function access(token: string | undefined, signal: AbortSignal): Promise<Access> {
    const check = verifyLogToken(options.key, token ?? "", now())
    if (!check.ok) {
      return {
        ok: false,
        status: 404,
        message: check.reason === "expired" ? "This log link has expired." : "This log link is not valid.",
      }
    }
    const { grant } = check
    const build = row(grant.build)
    // The grant names the build and where it belongs; a token for one build never opens another.
    if (!build || build.repo_id !== grant.repoId || build.pr_number !== grant.pr || build.app !== grant.app) {
      return { ok: false, status: 404, message: "This log is gone." }
    }
    const seen = isPrivate(build.repo_id, build.pr_number)
      ? await verdict(build.repo_id, build.pr_number, signal)
      : "public"
    if (seen !== "private") return { ok: false, ...REFUSALS[seen] }
    return { ok: true, build, grant }
  }

  function readPage(build: BuildRow, after: number): LineRow[] {
    return q.page.all(build.id, after, limits.pageLines) as unknown as LineRow[]
  }

  function html(body: string, status: number): Response {
    return new Response(body, { status, headers: { ...LOG_PAGE_HEADERS, "content-type": "text/html; charset=utf-8" } })
  }

  function page(build: BuildRow): Response {
    const secrets = secretsFor(build)
    const lines: string[] = []
    let after = 0
    let size = 0
    let more = true
    while (more) {
      const rows = readPage(build, after)
      more = rows.length === limits.pageLines
      for (const r of rows) {
        size += r.line.length
        if (size > limits.pageBytes) {
          more = true
          break
        }
        lines.push(maskSecrets(r.line, secrets))
        after = r.seq
      }
      if (size > limits.pageBytes) break
    }
    const title = `${build.app} · PR #${build.pr_number}`
    const subtitle = `commit ${build.sha.slice(0, 12)}`
    return html(renderLogPage({ title, subtitle, lines, after, complete: build.done === 1 && !more }), 200)
  }

  function refuse(status: number, message: string, headers: Record<string, string> = {}): Response {
    return new Response(message, {
      status,
      headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", ...headers },
    })
  }

  function stream(c: Context, build: BuildRow): Response {
    const ip = clientIp(c)
    if (
      streams >= limits.streams ||
      (streamsByIp.get(ip) ?? 0) >= limits.streamsPerIp ||
      (streamsByBuild.get(build.id) ?? 0) >= limits.streamsPerBuild
    ) {
      return refuse(429, "too many log streams", { "retry-after": "30" })
    }
    // Before any slot is taken: a collector that cannot start still leaves the stored lines to serve.
    try {
      collect(build.id)
    } catch (error) {
      log.warn("log collector not started", { build: build.id, error })
    }
    const lastId = Number(c.req.header("last-event-id") ?? c.req.query("after") ?? "0")
    let sent = Number.isSafeInteger(lastId) && lastId > 0 ? lastId : 0
    const encoder = new TextEncoder()
    const secrets = secretsFor(build)
    const bump = <K>(map: Map<K, number>, key: K, by: number) => {
      const next = (map.get(key) ?? 0) + by
      if (next > 0) map.set(key, next)
      else map.delete(key)
    }
    streams += 1
    bump(streamsByIp, ip, 1)
    bump(streamsByBuild, build.id, 1)

    let open = true
    let expired = false
    let signal = () => {}
    const listener = () => signal()
    const set = listeners.get(build.id) ?? new Set()
    listeners.set(build.id, set)
    set.add(listener)
    let output: ReadableStreamDefaultController<Uint8Array> | undefined
    let ended = false
    const end = () => {
      cleanup()
      if (ended) return
      ended = true
      try {
        output?.close()
      } catch {}
    }
    // A client that stopped reading leaves `pull` idle, so the lifetime ends the stream itself.
    const lifetime = setTimeout(() => {
      expired = true
      end()
    }, limits.streamLifetimeMs)
    lifetime.unref()
    const cleanup = () => {
      if (!open) return
      open = false
      clearTimeout(lifetime)
      set.delete(listener)
      if (set.size === 0) listeners.delete(build.id)
      streams -= 1
      bump(streamsByIp, ip, -1)
      bump(streamsByBuild, build.id, -1)
      signal()
    }
    c.req.raw.signal.addEventListener("abort", cleanup, { once: true })

    /** Waits for a new line, the end, a heartbeat or a disconnect; true when the heartbeat fired. */
    const wait = () =>
      new Promise<boolean>((resolve) => {
        const beat = setTimeout(() => resolve(true), heartbeatMs)
        beat.unref()
        signal = () => {
          clearTimeout(beat)
          resolve(false)
        }
      })

    // Pull-driven, so a slow client holds back reads instead of the whole log being queued in memory.
    const body = new ReadableStream<Uint8Array>(
      {
        start(controller) {
          output = controller
        },
        async pull(controller) {
          while (open) {
            // A repo gone public ends the stream; the flag is one indexed read, so it is checked every step.
            if (!isPrivate(build.repo_id, build.pr_number)) {
              controller.enqueue(
                encoder.encode("event: end\ndata: This repo is public now; its logs need sign-in.\n\n"),
              )
              break
            }
            const rows = readPage(build, sent)
            if (rows.length > 0) {
              let text = ""
              for (const r of rows) text += `id: ${r.seq}\nevent: line\ndata: ${maskSecrets(r.line, secrets)}\n\n`
              sent = rows.at(-1)!.seq
              controller.enqueue(encoder.encode(text))
              return
            }
            const current = row(build.id)
            if (!current || current.done || closed) {
              controller.enqueue(encoder.encode("event: end\ndata: Build finished.\n\n"))
              break
            }
            if (expired) break
            if (await wait()) {
              controller.enqueue(encoder.encode(": keep-alive\n\n"))
              return
            }
          }
          end()
        },
        cancel() {
          cleanup()
        },
      },
      { highWaterMark: 1 },
    )
    return new Response(body, {
      headers: {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
        "referrer-policy": "no-referrer",
        "x-accel-buffering": "no",
      },
    })
  }

  function mount(app: Hono): void {
    app.get(
      "/logs/assets/log.js",
      () =>
        new Response(LOG_PAGE_SCRIPT, {
          headers: { "content-type": "text/javascript; charset=utf-8", "x-content-type-options": "nosniff" },
        }),
    )
    app.get(
      "/logs/assets/log.css",
      () =>
        new Response(LOG_PAGE_STYLE, {
          headers: { "content-type": "text/css; charset=utf-8", "x-content-type-options": "nosniff" },
        }),
    )
    for (const path of ["/logs", "/logs/"]) {
      app.get(path, async (c) => {
        const result = await access(c.req.query("t"), c.req.raw.signal)
        if (!result.ok) return html(renderMessagePage("Pullcast logs", result.message), result.status)
        return page(result.build)
      })
    }
    app.get("/logs/stream", async (c) => {
      // Same-site previews must not be able to drive this endpoint from their pages.
      const site = c.req.header("sec-fetch-site")
      if (site !== undefined && site !== "same-origin") return refuse(403, "forbidden")
      const result = await access(c.req.query("t"), c.req.raw.signal)
      if (!result.ok) return refuse(result.status, result.message)
      return stream(c, result.build)
    })
  }

  /**
   * Drops logs past the retention, then the oldest finished builds until the store fits `bytesTotal`, and frees the pages.
   * A full VACUUM that failed (disk full) is tried again only by a `full` prune: startup, hourly, or a direct call.
   */
  function prune(full = true): number {
    const ids = (q.expired.all(now() - limits.retentionMs) as { id: number }[]).map((r) => r.id)
    let total = (q.totalBytes.get() as { bytes: number }).bytes
    for (const id of ids) total -= row(id)?.bytes ?? 0
    if (total > limits.bytesTotal) {
      const expired = new Set(ids)
      for (const build of q.oldestFirst.all() as { id: number; bytes: number }[]) {
        if (total <= limits.bytesTotal) break
        if (expired.has(build.id)) continue
        ids.push(build.id)
        total -= build.bytes
      }
    }
    for (const id of ids) {
      collectors.get(id)?.abort(new Error("pruned"))
      q.remove.run(id)
      wake(id)
    }
    // A failed full VACUUM is retried even with nothing to drop: on a busy server build ends prune everything first.
    if (ids.length > 0 || (full && vacuumFailed)) reclaim(full)
    return ids.length
  }

  /** Returns freed pages to the filesystem; a database made before auto_vacuum was set gets one full VACUUM. */
  function reclaim(full: boolean): void {
    const mode = (db.prepare("PRAGMA auto_vacuum").get() as { auto_vacuum: number }).auto_vacuum
    if (mode === 2) db.exec("PRAGMA incremental_vacuum")
    else if (full || !vacuumFailed) {
      db.exec("PRAGMA auto_vacuum = INCREMENTAL")
      vacuumFailed = true
      db.exec("VACUUM")
      vacuumFailed = false
    }
  }

  function safePrune(full = true): void {
    try {
      prune(full)
    } catch (error) {
      log.warn("log prune failed", { error })
    }
  }

  // After start-up returns, so a legacy database's one full VACUUM never holds the port closed.
  const startup = setImmediate(safePrune)
  startup.unref()
  const pruner = setInterval(safePrune, 60 * 60 * 1000)
  pruner.unref()

  return {
    started,
    finished,
    link,
    mount,
    prune,
    close() {
      closed = true
      clearImmediate(startup)
      clearInterval(pruner)
      for (const timer of graceTimers.values()) clearTimeout(timer)
      for (const controller of collectors.values()) controller.abort(new Error("server closing"))
      for (const id of [...listeners.keys()]) wake(id)
    },
  }
}
