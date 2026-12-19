import type { DatabaseSync } from "node:sqlite"
import { transaction } from "./db.ts"

export type JobStatus = "queued" | "running" | "done" | "failed"

export interface Job {
  id: number
  kind: string
  payload: unknown
  status: JobStatus
  attempts: number
  maxAttempts: number
  leaseOwner: string | null
  leaseUntil: number | null
  lastError: string | null
}

export interface JobStoreOptions {
  now?: () => number
  maxAttempts?: number
  backoffMs?: (attempts: number) => number
}

interface JobRow {
  id: number
  kind: string
  payload: string
  status: JobStatus
  attempts: number
  max_attempts: number
  lease_owner: string | null
  lease_until: number | null
  last_error: string | null
}

const toJob = (row: JobRow): Job => ({
  id: row.id,
  kind: row.kind,
  payload: JSON.parse(row.payload),
  status: row.status,
  attempts: row.attempts,
  maxAttempts: row.max_attempts,
  leaseOwner: row.lease_owner,
  leaseUntil: row.lease_until,
  lastError: row.last_error,
})

const defaultBackoff = (attempts: number) => Math.min(1000 * 2 ** attempts, 5 * 60_000)

export type JobStore = ReturnType<typeof createJobStore>

export function createJobStore(db: DatabaseSync, options: JobStoreOptions = {}) {
  const now = options.now ?? Date.now
  const maxAttempts = options.maxAttempts ?? 5
  const backoff = options.backoffMs ?? defaultBackoff

  const insert = db.prepare(
    `INSERT INTO jobs (kind, payload, status, attempts, max_attempts, run_after, created_at, updated_at)
     VALUES (?, ?, 'queued', 0, ?, ?, ?, ?) RETURNING id`,
  )
  const exhaust = db.prepare(
    `UPDATE jobs SET status = 'failed', lease_owner = NULL, lease_until = NULL,
       last_error = coalesce(last_error, 'lease expired'), updated_at = ?
     WHERE status = 'running' AND lease_until <= ? AND attempts >= max_attempts`,
  )
  const claimOne = db.prepare(
    `UPDATE jobs SET status = 'running', attempts = attempts + 1, lease_owner = ?, lease_until = ?, updated_at = ?
     WHERE id = (
       SELECT id FROM jobs
       WHERE (status = 'queued' AND run_after <= ?) OR (status = 'running' AND lease_until <= ?)
       ORDER BY run_after, id LIMIT 1
     )
     RETURNING *`,
  )
  const extend = db.prepare(
    `UPDATE jobs SET lease_until = ?, updated_at = ? WHERE id = ? AND status = 'running' AND lease_owner = ?`,
  )
  const finish = db.prepare(
    `UPDATE jobs SET status = 'done', lease_owner = NULL, lease_until = NULL, updated_at = ?
     WHERE id = ? AND status = 'running' AND lease_owner = ?`,
  )
  const retry = db.prepare(
    `UPDATE jobs SET
       status = CASE WHEN attempts >= max_attempts THEN 'failed' ELSE 'queued' END,
       run_after = ?, lease_owner = NULL, lease_until = NULL, last_error = ?, updated_at = ?
     WHERE id = ? AND status = 'running' AND lease_owner = ?`,
  )
  const giveBack = db.prepare(
    `UPDATE jobs SET status = 'queued', attempts = attempts - 1, run_after = ?, lease_owner = NULL, lease_until = NULL,
       updated_at = ?
     WHERE id = ? AND status = 'running' AND lease_owner = ?`,
  )
  const revive = db.prepare(
    `UPDATE jobs SET status = 'queued', attempts = 0, run_after = ?, last_error = NULL, updated_at = ?
     WHERE id = ? AND status = 'failed'`,
  )
  const byId = db.prepare("SELECT * FROM jobs WHERE id = ?")
  const advance = db.prepare(
    "UPDATE jobs SET run_after = min(run_after, ?), updated_at = ? WHERE id = ? AND status = 'queued'",
  )

  return {
    enqueue(kind: string, payload: unknown, runAfter?: number): number {
      const t = now()
      const row = insert.get(kind, JSON.stringify(payload), maxAttempts, runAfter ?? t, t, t) as { id: number }
      return row.id
    },
    /** Moves a still-queued job's start no later than `runAfter`; false when it is no longer queued. */
    runNoLaterThan(id: number, runAfter: number): boolean {
      return Number(advance.run(runAfter, now(), id).changes) > 0
    },
    claim(owner: string, leaseMs: number): Job | undefined {
      const t = now()
      const row = transaction(db, () => {
        exhaust.run(t, t)
        return claimOne.get(owner, t + leaseMs, t, t, t) as JobRow | undefined
      })
      return row ? toJob(row) : undefined
    },
    heartbeat(id: number, owner: string, leaseMs: number): boolean {
      const t = now()
      return Number(extend.run(t + leaseMs, t, id, owner).changes) > 0
    },
    complete(id: number, owner: string): boolean {
      return Number(finish.run(now(), id, owner).changes) > 0
    },
    fail(id: number, owner: string, error: string, attempts: number): boolean {
      const t = now()
      return Number(retry.run(t + backoff(attempts), error.slice(0, 2000), t, id, owner).changes) > 0
    },
    release(id: number, owner: string): boolean {
      const t = now()
      return Number(giveBack.run(t, t, id, owner).changes) > 0
    },
    requeueFailed(id: number): boolean {
      const t = now()
      return Number(revive.run(t, t, id).changes) > 0
    },
    get(id: number): Job | undefined {
      const row = byId.get(id) as JobRow | undefined
      return row ? toJob(row) : undefined
    },
  }
}
