import type { DatabaseSync } from "node:sqlite"
import { transaction } from "./db.ts"
import type { JobStore } from "./jobs.ts"
import type { Logger } from "./log.ts"
import type { JobHandler } from "./runner.ts"

export const PRUNE_JOB = "server.prune"

const DAY = 24 * 60 * 60_000
const VACUUM_PAGES = 1000
const TABLES = [
  "deliveries",
  "jobs",
  "timers",
  "github_objects",
  "github_outbox",
  "pull_requests",
  "preview_apps",
] as const

export interface PruneOptions {
  db: DatabaseSync
  jobs: JobStore
  log: Logger
  now?: () => number
  everyMs?: number
  /** Dedupe window. GitHub keeps a failed delivery for manual redelivery for 3 days (7 on GHES) and never retries it. */
  deliveriesMs?: number
  /** Defaults to `deliveriesMs`, so a job this old has lost its delivery and the batch does not wade through linked ones. */
  jobsMs?: number
  /** A closed PR this old loses its stored check run and deployment ids; a reopen finds both again on GitHub. */
  closedPrMs?: number
  /**
   * A PR closed and torn down this long loses its rows: a reopen starts fresh, and a fork needs a new `/pullcast deploy`.
   * The sticky comment is found again on GitHub.
   */
  forgetPrMs?: number
  batchSize?: number
  maxRowsPerTable?: number
}

export type PruneCounts = Record<
  "deliveries" | "jobs" | "timers" | "github_objects" | "pull_requests" | "preview_apps",
  number
>

/** Every table keyed by PR, emptied for a forgotten one. The outbox is already empty for it. */
export const FORGET_TABLES = [
  "action_results",
  "github_objects",
  "github_outbox",
  "preview_apps",
  "pull_requests",
] as const

export interface Pruner {
  /** Queues the next prune unless one is already queued. */
  schedule(at?: number): void
  prune(signal?: AbortSignal): Promise<PruneCounts>
  /** Runs prune jobs and hands every other job to `next`. */
  wrap(next: JobHandler): JobHandler
}

export function createPruner(options: PruneOptions): Pruner {
  const { db, jobs, log } = options
  const now = options.now ?? Date.now
  const everyMs = options.everyMs ?? 60 * 60_000
  const batchSize = options.batchSize ?? 500
  const maxRows = options.maxRowsPerTable ?? 50_000
  const deliveriesMs = options.deliveriesMs ?? 7 * DAY
  const jobsMs = options.jobsMs ?? deliveriesMs
  const closedPrMs = options.closedPrMs ?? 7 * DAY
  const forgetPrMs = options.forgetPrMs ?? 90 * DAY

  const queued = db.prepare("SELECT 1 AS found FROM jobs WHERE kind = ? AND status = 'queued' LIMIT 1")
  const batches = {
    deliveries: db.prepare(
      "DELETE FROM deliveries WHERE rowid IN (SELECT rowid FROM deliveries WHERE received_at < ? LIMIT ?)",
    ),
    // A delivery still pointing at its job keeps it, so a redelivery can requeue a failed one.
    jobs: db.prepare(
      `DELETE FROM jobs WHERE id IN (
         SELECT id FROM jobs
         WHERE status IN ('done', 'failed') AND updated_at < ?
           AND NOT EXISTS (SELECT 1 FROM deliveries d WHERE d.job_id = jobs.id)
         LIMIT ?)`,
    ),
    timers: db.prepare(
      `DELETE FROM timers WHERE rowid IN (
         SELECT t.rowid FROM timers t
         WHERE NOT EXISTS (SELECT 1 FROM jobs j WHERE j.id = t.job_id AND j.status IN ('queued', 'running'))
         LIMIT ?)`,
    ),
    github_objects: db.prepare(
      `DELETE FROM github_objects WHERE rowid IN (
         SELECT o.rowid FROM github_objects o
         JOIN pull_requests p ON p.repo_id = o.repo_id AND p.pr_number = o.pr_number
         WHERE p.open = 0 AND p.updated_at < ?
           AND NOT EXISTS (SELECT 1 FROM preview_apps a
             WHERE a.repo_id = o.repo_id AND a.pr_number = o.pr_number AND a.status != 'torn-down')
           AND NOT EXISTS (SELECT 1 FROM github_outbox x WHERE x.repo_id = o.repo_id AND x.pr_number = o.pr_number)
           AND o.rowid > ?
         ORDER BY o.rowid
         LIMIT ?)
       RETURNING rowid`,
    ),
    // Every app torn down (or never created) and quiet as long as the PR itself, with nothing left to tell GitHub.
    pull_requests: db.prepare(
      `SELECT p.rowid, p.repo_id, p.pr_number FROM pull_requests p
       WHERE p.open = 0 AND p.updated_at < ?
         AND NOT EXISTS (SELECT 1 FROM preview_apps a WHERE a.repo_id = p.repo_id AND a.pr_number = p.pr_number
           AND (a.status != 'torn-down' OR a.updated_at >= ?))
         AND NOT EXISTS (SELECT 1 FROM github_outbox x WHERE x.repo_id = p.repo_id AND x.pr_number = p.pr_number)
         AND p.rowid > ?
       ORDER BY p.rowid
       LIMIT ?`,
    ),
  }
  const forget = FORGET_TABLES.filter((table) => table !== "github_objects").map(
    (table) => [table, db.prepare(`DELETE FROM ${table} WHERE repo_id = ? AND pr_number = ?`)] as const,
  )
  const forgetObjects = db.prepare(
    `DELETE FROM github_objects WHERE rowid IN (
       SELECT rowid FROM github_objects WHERE repo_id = ? AND pr_number = ? LIMIT ?)`,
  )
  const hasObjects = db.prepare("SELECT 1 AS found FROM github_objects WHERE repo_id = ? AND pr_number = ? LIMIT 1")

  const counts = TABLES.map((table) => [table, db.prepare(`SELECT count(*) AS n FROM ${table}`)] as const)
  const bytes = db.prepare("SELECT page_count * page_size AS n FROM pragma_page_count(), pragma_page_size()")
  const freelist = db.prepare("PRAGMA freelist_count")
  const pause = () => new Promise<void>((resolve) => setImmediate(resolve))

  async function drain(run: (limit: number) => number, signal?: AbortSignal): Promise<number> {
    let total = 0
    while (total < maxRows && !signal?.aborted) {
      const deleted = run(Math.min(batchSize, maxRows - total))
      total += deleted
      if (deleted < batchSize) break
      await pause()
    }
    return total
  }

  // Rows of open PRs are kept, so each batch resumes after the last one instead of skipping them all again.
  function githubObjects(before: number): (limit: number) => number {
    let after = 0
    return (limit) => {
      const rows = batches.github_objects.all(before, after, limit) as { rowid: number }[]
      for (const { rowid } of rows) after = Math.max(after, rowid)
      return rows.length
    }
  }

  /**
   * Counts forgotten PRs for batching and adds the rows of their other tables to `rows`. The WHERE alone keeps the PRs
   * it skips; resuming after the last one only saves rescanning them. Github objects share the drain's per-table cap,
   * so a PR with more left than the cap allows keeps its row and the batch stops there; the next run carries on.
   */
  function pullRequests(before: number, rows: Record<string, number>): (limit: number) => number {
    let after = 0
    return (limit) =>
      transaction(db, () => {
        const prs = batches.pull_requests.all(before, before, after, limit) as {
          rowid: number
          repo_id: number
          pr_number: number
        }[]
        let forgotten = 0
        for (const pr of prs) {
          const left = maxRows - (rows.github_objects ?? 0)
          rows.github_objects =
            (rows.github_objects ?? 0) + Number(forgetObjects.run(pr.repo_id, pr.pr_number, left).changes)
          if (hasObjects.get(pr.repo_id, pr.pr_number)) break
          for (const [table, statement] of forget)
            rows[table] = (rows[table] ?? 0) + Number(statement.run(pr.repo_id, pr.pr_number).changes)
          after = Math.max(after, pr.rowid)
          forgotten += 1
        }
        return forgotten
      })
  }

  async function vacuum(signal?: AbortSignal): Promise<boolean> {
    const { auto_vacuum } = db.prepare("PRAGMA auto_vacuum").get() as { auto_vacuum: number }
    if (auto_vacuum !== 2) return false
    const free = () => (freelist.get() as { freelist_count: number }).freelist_count
    let before = Number.POSITIVE_INFINITY
    let left = free()
    while (left > 0 && left < before && !signal?.aborted) {
      db.exec(`PRAGMA incremental_vacuum(${VACUUM_PAGES})`)
      await pause()
      before = left
      left = free()
    }
    return before !== Number.POSITIVE_INFINITY
  }

  function checkpoint(): boolean {
    const { timeout } = db.prepare("PRAGMA busy_timeout").get() as { timeout: number }
    // Another reader (a backup, a sqlite3 shell) would otherwise hold the event loop for the whole busy timeout.
    db.exec("PRAGMA busy_timeout = 0")
    try {
      const result = db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get() as { busy: number }
      if (result.busy) log.warn("wal checkpoint skipped, database busy")
      return !result.busy
    } finally {
      db.exec(`PRAGMA busy_timeout = ${timeout}`)
    }
  }

  async function sizes(): Promise<Record<string, number>> {
    const out: Record<string, number> = {}
    for (const [table, count] of counts) {
      out[table] = (count.get() as { n: number }).n
      await pause()
    }
    out.bytes = (bytes.get() as { n: number }).n
    return out
  }

  const pruner: Pruner = {
    schedule(at = now() + everyMs) {
      if (!queued.get(PRUNE_JOB)) jobs.enqueue(PRUNE_JOB, {}, at)
    },
    async prune(signal) {
      const t = now()
      const deliveries = await drain((n) => Number(batches.deliveries.run(t - deliveriesMs, n).changes), signal)
      const jobsDeleted = await drain((n) => Number(batches.jobs.run(t - jobsMs, n).changes), signal)
      const timers = await drain((n) => Number(batches.timers.run(n).changes), signal)
      const forgotten: Record<string, number> = { github_objects: await drain(githubObjects(t - closedPrMs), signal) }
      const deleted: PruneCounts = {
        deliveries,
        jobs: jobsDeleted,
        timers,
        pull_requests: await drain(pullRequests(t - forgetPrMs, forgotten), signal),
        github_objects: forgotten.github_objects ?? 0,
        preview_apps: forgotten.preview_apps ?? 0,
      }
      // While another reader pins the WAL, vacuuming would only grow it.
      if (!signal?.aborted && checkpoint() && (await vacuum(signal)) && !signal?.aborted) checkpoint()
      log.info("database pruned", { deleted, rows: await sizes() })
      return deleted
    },
    wrap(next) {
      return async (job, signal) => {
        if (job.kind !== PRUNE_JOB) return next(job, signal)
        // Re-armed before the work, so a crash or a failure mid-prune still leaves the next one queued.
        pruner.schedule()
        await pruner.prune(signal)
      }
    },
  }
  return pruner
}
