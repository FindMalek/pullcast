import { chmodSync, closeSync, openSync } from "node:fs"
import { DatabaseSync } from "node:sqlite"

/**
 * Keyed by schema version. Open PRs each claim a version, so one can land before a lower one: every version is
 * applied once whether or not the ones below it ran, which needs migrations that do not depend on each other.
 */
export const MIGRATIONS: Readonly<Record<number, string>> = {
  1: `
  CREATE TABLE meta (
    key TEXT PRIMARY KEY,
    value BLOB NOT NULL
  );
  CREATE TABLE deliveries (
    guid TEXT PRIMARY KEY,
    event TEXT NOT NULL,
    action TEXT,
    received_at INTEGER NOT NULL,
    job_id INTEGER REFERENCES jobs(id)
  );
  CREATE TABLE jobs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    kind TEXT NOT NULL,
    payload TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'done', 'failed')),
    attempts INTEGER NOT NULL DEFAULT 0,
    max_attempts INTEGER NOT NULL,
    run_after INTEGER NOT NULL,
    lease_owner TEXT,
    lease_until INTEGER,
    last_error TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX jobs_claimable ON jobs (status, run_after);
  CREATE TABLE previews (
    repo_id INTEGER NOT NULL,
    pr_number INTEGER NOT NULL,
    app TEXT NOT NULL,
    status TEXT NOT NULL,
    head_sha TEXT,
    provider_ref TEXT,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (repo_id, pr_number, app)
  );
  CREATE TABLE secrets (
    scope TEXT NOT NULL,
    name TEXT NOT NULL,
    value BLOB NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (scope, name)
  );
  `,
  2: `
  DROP TABLE previews;
  CREATE TABLE pull_requests (
    repo_id INTEGER NOT NULL,
    pr_number INTEGER NOT NULL,
    owner TEXT NOT NULL,
    repo TEXT NOT NULL,
    installation_id INTEGER NOT NULL,
    head_sha TEXT NOT NULL,
    branch TEXT NOT NULL,
    open INTEGER NOT NULL,
    fork INTEGER NOT NULL,
    approved_sha TEXT,
    seen TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (repo_id, pr_number)
  );
  CREATE TABLE preview_apps (
    repo_id INTEGER NOT NULL,
    pr_number INTEGER NOT NULL,
    app TEXT NOT NULL,
    connection TEXT NOT NULL,
    spec TEXT NOT NULL,
    status TEXT NOT NULL,
    skip_reason TEXT,
    sha TEXT,
    target_sha TEXT,
    teardown INTEGER NOT NULL DEFAULT 0,
    queued_at INTEGER,
    gen INTEGER NOT NULL DEFAULT 0,
    flight TEXT,
    app_ref TEXT,
    resubmitted INTEGER NOT NULL DEFAULT 0,
    failures INTEGER NOT NULL DEFAULT 0,
    url TEXT,
    flagged TEXT,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (repo_id, pr_number, app)
  );
  CREATE INDEX preview_apps_connection ON preview_apps (connection, status);
  CREATE TABLE github_outbox (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    repo_id INTEGER NOT NULL,
    pr_number INTEGER NOT NULL,
    app TEXT NOT NULL,
    sha TEXT NOT NULL,
    status TEXT NOT NULL,
    url TEXT,
    detail TEXT
  );
  CREATE TABLE github_objects (
    repo_id INTEGER NOT NULL,
    pr_number INTEGER NOT NULL,
    app TEXT NOT NULL,
    sha TEXT NOT NULL,
    check_run_id INTEGER,
    deployment_id INTEGER,
    PRIMARY KEY (repo_id, pr_number, app, sha)
  );
  CREATE TABLE timers (
    key TEXT PRIMARY KEY,
    job_id INTEGER NOT NULL
  );
  `,
  5: `
  CREATE INDEX deliveries_received ON deliveries (received_at);
  CREATE INDEX deliveries_job ON deliveries (job_id);
  CREATE INDEX jobs_finished ON jobs (status, updated_at);
  `,
}

export function transaction<T>(db: DatabaseSync, fn: () => T): T {
  db.exec("BEGIN IMMEDIATE")
  try {
    const result = fn()
    db.exec("COMMIT")
    return result
  } catch (error) {
    db.exec("ROLLBACK")
    throw error
  }
}

export function openDatabase(path: string): DatabaseSync {
  if (path !== ":memory:") {
    closeSync(openSync(path, "a", 0o600))
    chmodSync(path, 0o600)
  }
  const db = new DatabaseSync(path, { timeout: 5000 })
  try {
    // Only takes effect on a new, empty database, and only before WAL is on; older ones keep auto_vacuum off.
    db.exec("PRAGMA auto_vacuum = INCREMENTAL")
    db.exec("PRAGMA journal_mode = WAL")
    db.exec("PRAGMA foreign_keys = ON")
    db.exec("PRAGMA synchronous = NORMAL")
    migrate(db)
  } catch (error) {
    db.close()
    throw error
  }
  return db
}

export function migrate(db: DatabaseSync, migrations: Readonly<Record<number, string>> = MIGRATIONS): void {
  const versions = Object.keys(migrations)
    .map(Number)
    .sort((a, b) => a - b)
  const latest = versions.at(-1) ?? 0
  const current = (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version
  if (current > latest) {
    throw new Error(`database schema v${current} is newer than this pullcast (v${latest}); upgrade pullcast`)
  }
  const readApplied = (): number[] => {
    if (current === 0) return []
    const row = db.prepare("SELECT value FROM meta WHERE key = 'migrations'").get() as { value: string } | undefined
    // Databases from before this record ran every version up to user_version.
    return row ? JSON.parse(String(row.value)) : versions.filter((v) => v <= current)
  }
  const applied = new Set(readApplied())
  for (const version of versions) {
    if (applied.has(version)) continue
    transaction(db, () => {
      db.exec(migrations[version]!)
      applied.add(version)
      db.prepare(
        "INSERT INTO meta (key, value) VALUES ('migrations', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
      ).run(JSON.stringify([...applied].sort((a, b) => a - b)))
      db.exec(`PRAGMA user_version = ${Math.max(current, version)}`)
    })
  }
}
