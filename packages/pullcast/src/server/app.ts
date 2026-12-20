import type { DatabaseSync } from "node:sqlite"
import { Hono } from "hono"
import { transaction } from "./db.ts"
import type { JobStore } from "./jobs.ts"
import type { Logger } from "./log.ts"
import type { RepoRef } from "./settings.ts"
import { isSameOrigin, readCapped, requestOrigin } from "./web.ts"
import { asObject, classifyEvent, eventRepos, isRemoval, pruneRefused, verifySignature } from "./webhooks.ts"

export const WEBHOOK_PATH = "/webhooks/github"
const PRIVATE_PATH = /^\/(setup|admin|auth)(\/|$)/
export const DEFAULT_MAX_BODY_BYTES = 1024 * 1024
const DELIVERY_ID = /^[A-Za-z0-9-]{1,100}$/
const EVENT_NAME = /^[a-z_]{1,64}$/

export interface AppOptions {
  /** Extra routes, e.g. the log page. */
  mount?: (app: Hono) => void
  db: DatabaseSync
  jobs: JobStore
  log: Logger
  webhookSecret: () => string | undefined
  maxBodyBytes?: number
  now?: () => number
  onEnqueue?: () => void
  /** The server's own origin for the cross-site check; defaults to the request's. */
  publicOrigin?: (request: Request) => string
  /** The repo allowlist; events for repos outside it are dropped before they become jobs. */
  isRepoAllowed?: (repo: RepoRef) => boolean
  /** Called for each event dropped by the allowlist, with the repos it named. */
  /** A dropped event that allowlisting its repos would let through on redelivery. */
  onRefused?: (event: string, repos: string[], delivery: string) => void
  /** Extra routes (setup, admin), mounted behind the cross-site check and before the 404 handler. */
  routes?: (app: Hono) => void
}

export function createApp(options: AppOptions): Hono {
  const { db, jobs, log } = options
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES
  const now = options.now ?? Date.now
  const insertDelivery = db.prepare(
    "INSERT OR IGNORE INTO deliveries (guid, event, action, received_at) VALUES (?, ?, ?, ?)",
  )
  const linkDelivery = db.prepare("UPDATE deliveries SET job_id = ? WHERE guid = ?")
  const deliveryJob = db.prepare("SELECT job_id FROM deliveries WHERE guid = ?")
  const ping = db.prepare("SELECT 1 AS ok")

  const app = new Hono()
  const publicOrigin = options.publicOrigin ?? requestOrigin

  app.use("*", async (c, next) => {
    await next()
    // c.header copies a response whose headers are immutable (Response.redirect, fetch results) before setting.
    // No includeSubDomains: previews may share the parent domain and are not ours to pin.
    c.header("strict-transport-security", "max-age=31536000")
    c.header("x-content-type-options", "nosniff")
    c.header("referrer-policy", "no-referrer")
    c.header("x-frame-options", "DENY")
    if (PRIVATE_PATH.test(c.req.path)) c.header("cache-control", "no-store")
  })

  app.use("*", async (c, next) => {
    const method = c.req.method
    // Webhooks and the Action authenticate with a signature or bearer token, never a cookie, so they have no Origin.
    const tokenAuth = c.req.path === WEBHOOK_PATH || c.req.path.startsWith("/api/action/")
    if (method === "GET" || method === "HEAD" || tokenAuth) return next()
    if (!isSameOrigin(c.req.raw, publicOrigin(c.req.raw))) {
      log.warn("cross-site request refused", { method, path: c.req.path })
      return c.json({ error: "cross-site request refused" }, 403)
    }
    return next()
  })

  app.get("/healthz", (c) => {
    ping.get()
    return c.json({ ok: true })
  })

  app.post(WEBHOOK_PATH, async (c) => {
    const secret = options.webhookSecret()
    if (!secret) {
      log.warn("webhook rejected: no webhook secret configured")
      return c.json({ error: "not configured" }, 503)
    }

    const body = await readCapped(c.req.raw, maxBodyBytes)
    if (!body) return c.json({ error: "payload too large" }, 413, { connection: "close" })

    if (!verifySignature(secret, body, c.req.header("x-hub-signature-256"))) {
      log.warn("webhook rejected: bad signature", { delivery: c.req.header("x-github-delivery")?.slice(0, 100) })
      return c.json({ error: "invalid signature" }, 401)
    }

    const delivery = c.req.header("x-github-delivery") ?? ""
    const event = c.req.header("x-github-event") ?? ""
    if (!DELIVERY_ID.test(delivery) || !EVENT_NAME.test(event)) {
      return c.json({ error: "missing delivery or event header" }, 400)
    }

    let payload: Record<string, unknown> | undefined
    try {
      payload = asObject(JSON.parse(Buffer.from(body).toString("utf8")))
    } catch {}
    if (!payload) return c.json({ error: "invalid json" }, 400)

    let decision: ReturnType<typeof classifyEvent> | "not_allowed" = classifyEvent(event, payload)
    let refusedNames: string[] = []
    const allowed = options.isRepoAllowed
    if (decision === "enqueue" && allowed && !isRemoval(event, payload)) {
      const repos = eventRepos(event, payload)
      const refused = repos.filter((r) => !allowed(r))
      refusedNames = refused.slice(0, 20).map((r) => `${r.owner}/${r.name}`.slice(0, 200))
      if (refused.length > 0) log.warn("repos outside the allowlist ignored", { event, repos: refusedNames })
      if (refused.length === repos.length) decision = "not_allowed"
      else payload = pruneRefused(event, payload, allowed)
    }
    const action = typeof payload.action === "string" ? payload.action.slice(0, 64) : null

    const outcome = transaction(db, () => {
      // A refused delivery is not recorded, so redelivering it from GitHub after allowlisting the repo still works.
      if (decision === "not_allowed") {
        if (deliveryJob.get(delivery)) return "duplicate" as const
        const fixable = refusedNames.length > 0 && !(event === "installation" && payload.action === "suspend")
        if (fixable) options.onRefused?.(event, refusedNames, delivery)
        return decision
      }
      if (Number(insertDelivery.run(delivery, event, action, now()).changes) === 0) {
        const row = deliveryJob.get(delivery) as { job_id: number | null } | undefined
        return row?.job_id != null && jobs.requeueFailed(row.job_id) ? ("requeued" as const) : ("duplicate" as const)
      }
      if (decision !== "enqueue") return decision
      const jobId = jobs.enqueue(`github.${event}`, { delivery, event, payload })
      linkDelivery.run(jobId, delivery)
      return "enqueued" as const
    })

    log.info("webhook received", { delivery, event, action, outcome })
    if (outcome === "enqueued" || outcome === "requeued") {
      options.onEnqueue?.()
      return c.json({ ok: true }, 202)
    }
    if (outcome === "duplicate") return c.json({ ok: true, duplicate: true }, 200)
    if (outcome === "ping") return c.json({ ok: true, pong: true }, 200)
    return c.body(null, 204)
  })

  options.mount?.(app)
  options.routes?.(app)

  app.notFound((c) => c.json({ error: "not found" }, 404))
  app.onError((error, c) => {
    log.error("request failed", { path: c.req.path, error })
    return c.json({ error: "internal error" }, 500)
  })

  return app
}
