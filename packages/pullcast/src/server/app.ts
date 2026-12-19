import type { DatabaseSync } from "node:sqlite"
import { Hono } from "hono"
import { transaction } from "./db.ts"
import type { JobStore } from "./jobs.ts"
import type { Logger } from "./log.ts"
import { asObject, classifyEvent, verifySignature } from "./webhooks.ts"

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
}

async function readCapped(request: Request, max: number): Promise<Uint8Array | undefined> {
  const declared = request.headers.get("content-length")
  if (declared !== null && Number(declared) > max) return undefined
  if (!request.body) return new Uint8Array()
  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > max) {
      await reader.cancel()
      return undefined
    }
    chunks.push(value)
  }
  return Buffer.concat(chunks)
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

  app.get("/healthz", (c) => {
    ping.get()
    return c.json({ ok: true })
  })

  app.post("/webhooks/github", async (c) => {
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

    const decision = classifyEvent(event, payload)
    const action = typeof payload.action === "string" ? payload.action.slice(0, 64) : null

    const outcome = transaction(db, () => {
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

  app.notFound((c) => c.json({ error: "not found" }, 404))
  app.onError((error, c) => {
    log.error("request failed", { path: c.req.path, error })
    return c.json({ error: "internal error" }, 500)
  })

  return app
}
