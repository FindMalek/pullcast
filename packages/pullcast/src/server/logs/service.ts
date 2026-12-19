import type { DatabaseSync } from "node:sqlite"
import { getConnInfo } from "@hono/node-server/conninfo"
import type { Context, Hono } from "hono"
import type { DeployRef, ProviderAdapter } from "../../providers/index.ts"
import type { Logger } from "../log.ts"
import { LOG_PAGE_HEADERS, LOG_PAGE_SCRIPT, LOG_PAGE_STYLE, renderLogPage, renderMessagePage } from "./page.ts"
import { createRedactor, maskSecrets } from "./redact.ts"
import { LINK_LIFETIME_MS, type LogGrant, signLogToken, verifyLogToken } from "./token.ts"

export const LOG_LIMITS = {
  bytesPerBuild: 5 * 1024 * 1024,
  retentionMs: LINK_LIFETIME_MS,
  streamsPerIp: 4,
  streams: 100,
  streamLifetimeMs: 60 * 60 * 1000,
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
  /** Public origin of this server, e.g. `https://pullcast.example.com`. */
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
  clientIp?: (c: Context) => string
  limits?: Partial<typeof LOG_LIMITS>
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

type StreamEvent = { kind: "line"; seq: number; line: string } | { kind: "end" }

const TRUNCATED = "[log cut: over 5 MB, the rest is on the provider]"

export function createLogService(options: LogServiceOptions): LogService {
  const { db, log } = options
  const now = options.now ?? Date.now
  const limits = { ...LOG_LIMITS, ...options.limits }
  const graceMs = options.graceMs ?? 30_000
  const heartbeatMs = options.heartbeatMs ?? 15_000
  const clientIp =
    options.clientIp ??
    ((c: Context) => {
      try {
        return getConnInfo(c).remote.address ?? "unknown"
      } catch {
        return "unknown"
      }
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
    lines: db.prepare("SELECT seq, line FROM build_log_lines WHERE build_id = ? AND seq > ? ORDER BY seq"),
    insertLine: db.prepare("INSERT INTO build_log_lines (build_id, seq, line) VALUES (?, ?, ?)"),
    grow: db.prepare("UPDATE build_logs SET bytes = ?, lines = ?, source_lines = ? WHERE id = ?"),
    seen: db.prepare("UPDATE build_logs SET source_lines = ? WHERE id = ?"),
    terminal: db.prepare("UPDATE build_logs SET terminal = 1 WHERE id = ?"),
    done: db.prepare("UPDATE build_logs SET done = 1 WHERE id = ?"),
    isPrivate: db.prepare("SELECT private FROM pull_requests WHERE repo_id = ? AND pr_number = ?"),
    expired: db.prepare("SELECT id FROM build_logs WHERE created_at < ?"),
    prune: db.prepare("DELETE FROM build_logs WHERE created_at < ?"),
  }

  const collectors = new Map<number, AbortController>()
  const listeners = new Map<number, Set<(event: StreamEvent) => void>>()
  const graceTimers = new Map<number, NodeJS.Timeout>()
  const streamsByIp = new Map<string, number>()
  let streams = 0
  let closed = false

  const row = (id: number) => q.byId.get(id) as BuildRow | undefined
  const emit = (id: number, event: StreamEvent) => {
    for (const listener of listeners.get(id) ?? []) listener(event)
  }

  function secretsFor(build: BuildRow): string[] {
    const names = JSON.parse(build.secret_names) as string[]
    const values = names.map((name) => options.secret(build.repo_id, name)).filter((v) => v !== undefined)
    return [...values, ...(options.globalSecrets?.() ?? [])]
  }

  function markDone(id: number): void {
    q.done.run(id)
    emit(id, { kind: "end" })
  }

  /** Reads the provider's log into the store; on a restart it skips the lines already read. */
  function collect(id: number): void {
    if (closed || collectors.has(id)) return
    const build = row(id)
    if (!build || build.done) return
    if (build.bytes >= limits.bytesPerBuild) {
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
    let full = false
    const append = (line: string) => {
      const size = Buffer.byteLength(line) + 1
      if (bytes + size > limits.bytesPerBuild) {
        full = true
        line = TRUNCATED
      }
      lines += 1
      bytes = full ? limits.bytesPerBuild : bytes + size
      q.insertLine.run(id, lines, line)
      q.grow.run(bytes, lines, source, id)
      emit(id, { kind: "line", seq: lines, line })
    }
    void (async () => {
      try {
        for await (const chunk of adapter.streamLogs(deploy, controller.signal)) {
          for (const raw of chunk.split(/\r\n|\r|\n/)) {
            if (++seen <= skip) continue
            source = seen
            for (const line of redactor.lines(raw)) {
              if (!full) append(line)
            }
            if (full) {
              q.seen.run(source, id)
              controller.abort(new Error("log full"))
              break
            }
          }
          if (full) break
        }
        q.seen.run(source, id)
      } catch (error) {
        if (!controller.signal.aborted) log.warn("log stream failed", { build: id, error })
      } finally {
        collectors.delete(id)
        const timer = graceTimers.get(id)
        if (timer) clearTimeout(timer)
        graceTimers.delete(id)
        const after = row(id)
        // Done once the build is terminal (or the log is full); a stream that only dropped is picked up again.
        if (after && !closed && (after.terminal || full)) markDone(id)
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
    return `${publicUrl}/logs/${token}`
  }

  type Access = { ok: true; build: BuildRow; grant: LogGrant } | { ok: false; status: 403 | 404; message: string }

  function access(token: string): Access {
    const check = verifyLogToken(options.key, token, now())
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
    if (!isPrivate(build.repo_id, build.pr_number)) {
      return {
        ok: false,
        status: 403,
        message: "Logs of public repos need GitHub sign-in, which is not available yet.",
      }
    }
    return { ok: true, build, grant }
  }

  function storedLines(build: BuildRow, after: number): { seq: number; line: string }[] {
    const secrets = secretsFor(build)
    return (q.lines.all(build.id, after) as { seq: number; line: string }[]).map((r) => ({
      seq: r.seq,
      line: maskSecrets(r.line, secrets),
    }))
  }

  function html(body: string, status: number): Response {
    return new Response(body, { status, headers: { ...LOG_PAGE_HEADERS, "content-type": "text/html; charset=utf-8" } })
  }

  function stream(c: Context, build: BuildRow): Response {
    const ip = clientIp(c)
    if (streams >= limits.streams || (streamsByIp.get(ip) ?? 0) >= limits.streamsPerIp) {
      return new Response("too many log streams", { status: 429, headers: { "retry-after": "30" } })
    }
    const lastId = Number(c.req.header("last-event-id") ?? c.req.query("after") ?? "0")
    const after = Number.isSafeInteger(lastId) && lastId > 0 ? lastId : 0
    const encoder = new TextEncoder()
    const secrets = secretsFor(build)
    let cleanup = () => {}
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        streams += 1
        streamsByIp.set(ip, (streamsByIp.get(ip) ?? 0) + 1)
        let open = true
        let sent = after
        const send = (text: string) => {
          if (open) controller.enqueue(encoder.encode(text))
        }
        const listener = (event: StreamEvent) => {
          if (event.kind === "end") return finish()
          if (event.seq <= sent) return
          sent = event.seq
          send(`id: ${event.seq}\nevent: line\ndata: ${maskSecrets(event.line, secrets)}\n\n`)
        }
        const heartbeat = setInterval(() => send(": keep-alive\n\n"), heartbeatMs)
        heartbeat.unref()
        const lifetime = setTimeout(() => finish(false), limits.streamLifetimeMs)
        lifetime.unref()
        const finish = (ended = true) => {
          if (!open) return
          if (ended) send("event: end\ndata: Build finished.\n\n")
          cleanup()
          controller.close()
        }
        cleanup = () => {
          if (!open) return
          open = false
          clearInterval(heartbeat)
          clearTimeout(lifetime)
          listeners.get(build.id)?.delete(listener)
          if (listeners.get(build.id)?.size === 0) listeners.delete(build.id)
          streams -= 1
          const left = (streamsByIp.get(ip) ?? 1) - 1
          if (left > 0) streamsByIp.set(ip, left)
          else streamsByIp.delete(ip)
        }
        c.req.raw.signal.addEventListener("abort", () => cleanup(), { once: true })
        // Stored lines and the subscription happen in one synchronous step, so no line falls between them.
        for (const { seq, line } of q.lines.all(build.id, after) as { seq: number; line: string }[]) {
          sent = seq
          send(`id: ${seq}\nevent: line\ndata: ${maskSecrets(line, secrets)}\n\n`)
        }
        if (row(build.id)?.done) return finish()
        const set = listeners.get(build.id) ?? new Set()
        listeners.set(build.id, set)
        set.add(listener)
        collect(build.id)
      },
      cancel() {
        cleanup()
      },
    })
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
    app.get("/logs/:token", (c) => {
      const result = access(c.req.param("token"))
      if (!result.ok) return html(renderMessagePage("Pullcast logs", result.message), result.status)
      const { build } = result
      const title = `${build.app} · PR #${build.pr_number}`
      const subtitle = `commit ${build.sha.slice(0, 12)}`
      const lines = storedLines(build, 0).map((r) => r.line)
      return html(renderLogPage({ title, subtitle, lines, done: build.done === 1 }), 200)
    })
    app.get("/logs/:token/stream", (c) => {
      // Same-site previews must not be able to drive this endpoint from their pages.
      const site = c.req.header("sec-fetch-site")
      if (site !== undefined && site !== "same-origin") return new Response("forbidden", { status: 403 })
      const result = access(c.req.param("token"))
      if (!result.ok) return new Response(result.message, { status: result.status })
      return stream(c, result.build)
    })
  }

  function prune(): number {
    const cutoff = now() - limits.retentionMs
    for (const { id } of q.expired.all(cutoff) as { id: number }[]) {
      collectors.get(id)?.abort(new Error("pruned"))
      emit(id, { kind: "end" })
    }
    return Number(q.prune.run(cutoff).changes)
  }

  const pruner = setInterval(
    () => {
      try {
        prune()
      } catch (error) {
        log.warn("log prune failed", { error })
      }
    },
    60 * 60 * 1000,
  )
  pruner.unref()

  return {
    started,
    finished,
    link,
    mount,
    prune,
    close() {
      closed = true
      clearInterval(pruner)
      for (const timer of graceTimers.values()) clearTimeout(timer)
      for (const controller of collectors.values()) controller.abort(new Error("server closing"))
      for (const id of [...listeners.keys()]) emit(id, { kind: "end" })
    },
  }
}
