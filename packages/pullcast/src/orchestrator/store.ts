import type { DatabaseSync, SQLInputValue } from "node:sqlite"
import type { AppStatus, CommentField, SkipReason } from "../comment/index.ts"
import type { AppRef, DeployRef } from "../providers/index.ts"
import { transaction } from "../server/db.ts"
import type { AppConfig } from "./types.ts"

export interface PrRow {
  repo_id: number
  pr_number: number
  owner: string
  repo: string
  installation_id: number
  head_sha: string
  branch: string
  open: number
  fork: number
  approved_sha: string | null
  /** 1 when GitHub said the repo is private on the last event. */
  private: number
  seen: string
  /** When this server first saw the current head; a deploy command older than this never approves it. */
  head_at: number
  sync_failures: number
  updated_at: number
}

export interface StoredSpec {
  config: AppConfig
  host: string
  /** The connection the config asks for; differs from the row's while the app moves off its old provider. */
  connection?: string
}

/**
 * A build that may be in the provider's queue. `uploading` is set right before the upload, so from then on it may
 * exist; `deploy` is the provider's whole ref (cursor included) once the upload returned.
 */
export interface Flight {
  /** Unique per claim, so writes about one build never land on the next. */
  id: string
  sha: string
  submittedAt: number
  uploading: boolean
  deploy?: DeployRef
  containers?: string[]
  cancelRequested?: boolean
  /** Consecutive `status()` errors; past a bound the build counts as lost. */
  statusFailures?: number
}

export interface AppRow {
  repo_id: number
  pr_number: number
  app: string
  connection: string
  spec: StoredSpec
  status: AppStatus
  skip_reason: SkipReason | null
  sha: string | null
  target_sha: string | null
  teardown: number
  queued_at: number | null
  gen: number
  flight: Flight | null
  app_ref: AppRef | null
  resubmitted: number
  /** Errors in a row while working on this app; past a limit it fails instead of blocking the queue. */
  failures: number
  /** A row that failed or found the provider busy waits until then before its next step. */
  retry_at: number | null
  url: string | null
  /** 1 once the provider stopped the app after an unhealthy build, until a build reaches the provider as ready. */
  stopped: number
  flagged: string | null
  /** Filled in at Ready; a secret field keeps only its label. */
  fields: CommentField[] | null
  updated_at: number
}

type RawAppRow = Omit<AppRow, "spec" | "flight" | "app_ref" | "fields"> & {
  spec: string
  flight: string | null
  app_ref: string | null
  fields: string | null
}

const toApp = (raw: RawAppRow): AppRow => ({
  ...raw,
  spec: JSON.parse(raw.spec),
  flight: raw.flight === null ? null : JSON.parse(raw.flight),
  app_ref: raw.app_ref === null ? null : JSON.parse(raw.app_ref),
  fields: raw.fields === null ? null : JSON.parse(raw.fields),
})

export type AppPatch = Partial<Omit<AppRow, "repo_id" | "pr_number" | "app" | "gen" | "updated_at">>

export interface OutboxRow {
  id: number
  repo_id: number
  pr_number: number
  app: string
  sha: string
  status: string
  url: string | null
  detail: string | null
  attempts: number
}

export interface GitHubObjects {
  check_run_id: number | null
  deployment_id: number | null
}

const JSON_COLUMNS = new Set(["spec", "flight", "app_ref", "fields"])

export type Store = ReturnType<typeof createStore>

export function createStore(db: DatabaseSync, now: () => number) {
  const one = <T>(sql: string, ...params: SQLInputValue[]) => db.prepare(sql).get(...params) as T | undefined
  const all = <T>(sql: string, ...params: SQLInputValue[]) => db.prepare(sql).all(...params) as T[]
  const run = (sql: string, ...params: SQLInputValue[]) => Number(db.prepare(sql).run(...params).changes)

  function assignments(patch: AppPatch): { sql: string; values: SQLInputValue[] } {
    const keys = Object.keys(patch) as (keyof AppPatch)[]
    const values = keys.map((key) => {
      const value = patch[key]
      if (JSON_COLUMNS.has(key)) return value === null ? null : JSON.stringify(value)
      return value as SQLInputValue
    })
    return { sql: [...keys.map((key) => `${key} = ?`), "updated_at = ?"].join(", "), values: [...values, now()] }
  }

  return {
    pr(repoId: number, pr: number): PrRow | undefined {
      return one<PrRow>("SELECT * FROM pull_requests WHERE repo_id = ? AND pr_number = ?", repoId, pr)
    },
    savePr(row: Omit<PrRow, "updated_at" | "sync_failures">): void {
      run(
        `INSERT INTO pull_requests (repo_id, pr_number, owner, repo, installation_id, head_sha, branch, open, fork,
           approved_sha, private, seen, head_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (repo_id, pr_number) DO UPDATE SET owner = excluded.owner, repo = excluded.repo,
           installation_id = excluded.installation_id, head_sha = excluded.head_sha, branch = excluded.branch,
           open = excluded.open, fork = excluded.fork, approved_sha = excluded.approved_sha, private = excluded.private,
           seen = excluded.seen,
           head_at = excluded.head_at, updated_at = excluded.updated_at`,
        row.repo_id,
        row.pr_number,
        row.owner,
        row.repo,
        row.installation_id,
        row.head_sha,
        row.branch,
        row.open,
        row.fork,
        row.approved_sha,
        row.private,
        row.seen,
        row.head_at,
        now(),
      )
    },
    /** Log links follow the repo's visibility, so every PR of the repo takes the new value at once. */
    setRepoPrivate(repoId: number, isPrivate: boolean): void {
      run("UPDATE pull_requests SET private = ? WHERE repo_id = ?", isPrivate ? 1 : 0, repoId)
    },
    /** Open PRs of the repo with a stored build log: only their comments can carry a log link. */
    openPrsOf(repoId: number): { repo_id: number; pr_number: number }[] {
      return all(
        `SELECT p.repo_id, p.pr_number FROM pull_requests p
         WHERE p.repo_id = ? AND p.open = 1
           AND EXISTS (SELECT 1 FROM build_logs b WHERE b.repo_id = p.repo_id AND b.pr_number = p.pr_number)
         ORDER BY p.pr_number`,
        repoId,
      )
    },
    /** Forgets the last handled event so the next one for the PR is evaluated again. */
    forget(repoId: number, pr: number): void {
      run("UPDATE pull_requests SET seen = '' WHERE repo_id = ? AND pr_number = ?", repoId, pr)
    },
    syncFailures(repoId: number, pr: number, failures: number): void {
      run("UPDATE pull_requests SET sync_failures = ? WHERE repo_id = ? AND pr_number = ?", failures, repoId, pr)
    },
    app(repoId: number, pr: number, app: string): AppRow | undefined {
      const raw = one<RawAppRow>(
        "SELECT * FROM preview_apps WHERE repo_id = ? AND pr_number = ? AND app = ?",
        repoId,
        pr,
        app,
      )
      return raw && toApp(raw)
    },
    apps(repoId: number, pr: number): AppRow[] {
      return all<RawAppRow>(
        "SELECT * FROM preview_apps WHERE repo_id = ? AND pr_number = ? ORDER BY app",
        repoId,
        pr,
      ).map(toApp)
    },
    insertApp(row: Pick<AppRow, "repo_id" | "pr_number" | "app" | "connection" | "spec" | "status">): void {
      run(
        `INSERT INTO preview_apps (repo_id, pr_number, app, connection, spec, status, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        row.repo_id,
        row.pr_number,
        row.app,
        row.connection,
        JSON.stringify(row.spec),
        row.status,
        now(),
      )
    },
    /** Applies `patch` only while the row is still at generation `gen`; false when someone else moved it on. */
    update(row: Pick<AppRow, "repo_id" | "pr_number" | "app" | "gen">, patch: AppPatch, bumpGen = false): boolean {
      const { sql, values } = assignments(patch)
      return (
        run(
          `UPDATE preview_apps SET ${sql}${bumpGen ? ", gen = gen + 1" : ""}
           WHERE repo_id = ? AND pr_number = ? AND app = ? AND gen = ?`,
          ...values,
          row.repo_id,
          row.pr_number,
          row.app,
          row.gen,
        ) > 0
      )
    },
    /** Applies `patch` only while the row still holds the build `flightId`. */
    updateFlight(
      row: Pick<AppRow, "repo_id" | "pr_number" | "app">,
      flightId: string,
      patch: AppPatch,
      bumpGen = false,
    ): boolean {
      const { sql, values } = assignments(patch)
      return (
        run(
          `UPDATE preview_apps SET ${sql}${bumpGen ? ", gen = gen + 1" : ""}
           WHERE repo_id = ? AND pr_number = ? AND app = ? AND json_extract(flight, '$.id') = ?`,
          ...values,
          row.repo_id,
          row.pr_number,
          row.app,
          flightId,
        ) > 0
      )
    },
    capped(connection: string): { repo_id: number; pr_number: number }[] {
      return all(
        `SELECT DISTINCT a.repo_id, a.pr_number FROM preview_apps a
         JOIN pull_requests p ON p.repo_id = a.repo_id AND p.pr_number = a.pr_number
         WHERE a.connection = ? AND a.status = 'skipped' AND a.skip_reason = 'cap' AND p.open = 1`,
        connection,
      )
    },
    inFlight(connection: string): AppRow[] {
      return all<RawAppRow>(
        "SELECT * FROM preview_apps WHERE connection = ? AND flight IS NOT NULL ORDER BY queued_at, rowid",
        connection,
      ).map(toApp)
    },
    queued(connection: string): AppRow[] {
      return all<RawAppRow>(
        `SELECT * FROM preview_apps WHERE connection = ? AND flight IS NULL AND status = 'queued'
           AND target_sha IS NOT NULL AND teardown = 0
         ORDER BY queued_at, rowid`,
        connection,
      ).map(toApp)
    },
    toTearDown(connection: string): AppRow[] {
      return all<RawAppRow>(
        `SELECT * FROM preview_apps WHERE connection = ? AND teardown = 1 AND flight IS NULL AND status != 'torn-down'
         ORDER BY rowid`,
        connection,
      ).map(toApp)
    },
    /** Apps that hold, or are about to hold, a provider app on the connection, outside the given PR. */
    liveElsewhere(connection: string, repoId: number, pr: number): number {
      return (
        one<{ n: number }>(
          `SELECT count(*) AS n FROM preview_apps
           WHERE connection = ? AND NOT (repo_id = ? AND pr_number = ?)
             AND (app_ref IS NOT NULL OR flight IS NOT NULL OR (status = 'queued' AND teardown = 0))`,
          connection,
          repoId,
          pr,
        )?.n ?? 0
      )
    },
    pendingConnections(): string[] {
      return all<{ connection: string }>(
        `SELECT DISTINCT connection FROM preview_apps
         WHERE flight IS NOT NULL OR (status = 'queued' AND teardown = 0) OR (teardown = 1 AND status != 'torn-down')`,
      ).map((r) => r.connection)
    },
    /** Open PRs ordered by (repo, number), starting after the given one. */
    openPrsAfter(repoId: number, pr: number, limit: number): PrRow[] {
      return all<PrRow>(
        `SELECT * FROM pull_requests WHERE open = 1 AND (repo_id, pr_number) > (?, ?)
         ORDER BY repo_id, pr_number LIMIT ?`,
        repoId,
        pr,
        limit,
      )
    },
    outboxPrs(): { repo_id: number; pr_number: number }[] {
      return all("SELECT DISTINCT repo_id, pr_number FROM github_outbox")
    },
    report(row: Omit<OutboxRow, "id" | "attempts">): void {
      run(
        "INSERT INTO github_outbox (repo_id, pr_number, app, sha, status, url, detail) VALUES (?, ?, ?, ?, ?, ?, ?)",
        row.repo_id,
        row.pr_number,
        row.app,
        row.sha,
        row.status,
        row.url,
        row.detail,
      )
    },
    outbox(repoId: number, pr: number): OutboxRow[] {
      return all<OutboxRow>("SELECT * FROM github_outbox WHERE repo_id = ? AND pr_number = ? ORDER BY id", repoId, pr)
    },
    sent(id: number): void {
      run("DELETE FROM github_outbox WHERE id = ?", id)
    },
    attempted(id: number): number {
      return (
        one<{ attempts: number }>(
          "UPDATE github_outbox SET attempts = attempts + 1 WHERE id = ? RETURNING attempts",
          id,
        )?.attempts ?? 0
      )
    },
    dropOutbox(repoId: number, pr: number): void {
      run("DELETE FROM github_outbox WHERE repo_id = ? AND pr_number = ?", repoId, pr)
    },
    objects(repoId: number, pr: number, app: string, sha: string): GitHubObjects | undefined {
      return one<GitHubObjects>(
        "SELECT check_run_id, deployment_id FROM github_objects WHERE repo_id = ? AND pr_number = ? AND app = ? AND sha = ?",
        repoId,
        pr,
        app,
        sha,
      )
    },
    deployments(repoId: number, pr: number, app: string): number[] {
      return all<{ deployment_id: number }>(
        `SELECT deployment_id FROM github_objects
         WHERE repo_id = ? AND pr_number = ? AND app = ? AND deployment_id IS NOT NULL`,
        repoId,
        pr,
        app,
      ).map((r) => r.deployment_id)
    },
    saveObjects(repoId: number, pr: number, app: string, sha: string, objects: Partial<GitHubObjects>): void {
      run(
        `INSERT INTO github_objects (repo_id, pr_number, app, sha, check_run_id, deployment_id) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (repo_id, pr_number, app, sha) DO UPDATE SET
           check_run_id = coalesce(excluded.check_run_id, check_run_id),
           deployment_id = coalesce(excluded.deployment_id, deployment_id)`,
        repoId,
        pr,
        app,
        sha,
        objects.check_run_id ?? null,
        objects.deployment_id ?? null,
      )
    },
    hasOpenPr(repoId: number): boolean {
      return one("SELECT 1 AS ok FROM pull_requests WHERE repo_id = ? AND open = 1 LIMIT 1", repoId) !== undefined
    },
    /**
     * Stores the Action's results only while `sha` is still the open PR's head and every app is still live, in one
     * transaction: `stale` once a push moved the head on, `gone` once the PR closed or an app was torn down.
     */
    saveActionResults(
      repoId: number,
      pr: number,
      sha: string,
      results: Record<string, unknown>,
    ): "saved" | "stale" | "gone" {
      return transaction(db, () => {
        const current = one<{ head_sha: string }>(
          "SELECT head_sha FROM pull_requests WHERE repo_id = ? AND pr_number = ? AND open = 1",
          repoId,
          pr,
        )
        if (!current) return "gone"
        if (current.head_sha !== sha) return "stale"
        for (const app of Object.keys(results)) {
          const live = one(
            `SELECT 1 AS ok FROM preview_apps WHERE repo_id = ? AND pr_number = ? AND app = ?
               AND teardown = 0 AND status != 'torn-down'`,
            repoId,
            pr,
            app,
          )
          if (!live) return "gone"
        }
        for (const [app, result] of Object.entries(results)) {
          run(
            `INSERT INTO action_results (repo_id, pr_number, app, sha, result, received_at) VALUES (?, ?, ?, ?, ?, ?)
             ON CONFLICT (repo_id, pr_number, app) DO UPDATE SET
               sha = excluded.sha, result = excluded.result, received_at = excluded.received_at`,
            repoId,
            pr,
            app,
            sha,
            JSON.stringify(result),
            now(),
          )
        }
        return "saved"
      })
    },
    timer(key: string): number | undefined {
      return one<{ job_id: number }>("SELECT job_id FROM timers WHERE key = ?", key)?.job_id
    },
    setTimer(key: string, jobId: number): void {
      run(
        "INSERT INTO timers (key, job_id) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET job_id = excluded.job_id",
        key,
        jobId,
      )
    },
  }
}
