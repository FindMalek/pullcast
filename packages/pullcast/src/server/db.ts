import { chmodSync, closeSync, openSync } from "node:fs"
import { DatabaseSync } from "node:sqlite"

const MIGRATIONS: readonly string[] = [
  `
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
  `
  CREATE TABLE sessions (
    id_hash TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL,
    login TEXT NOT NULL,
    csrf TEXT NOT NULL,
    expires_at INTEGER NOT NULL
  );
  `,
  `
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
    head_at INTEGER NOT NULL DEFAULT 0,
    sync_failures INTEGER NOT NULL DEFAULT 0,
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
    retry_at INTEGER,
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
    detail TEXT,
    attempts INTEGER NOT NULL DEFAULT 0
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
  `
  CREATE TABLE action_tokens (
    jti TEXT PRIMARY KEY,
    expires_at INTEGER NOT NULL
  );
  CREATE TABLE action_results (
    repo_id INTEGER NOT NULL,
    pr_number INTEGER NOT NULL,
    app TEXT NOT NULL,
    sha TEXT NOT NULL,
    result TEXT NOT NULL,
    received_at INTEGER NOT NULL,
    PRIMARY KEY (repo_id, pr_number, app)
  );
  `,
  "ALTER TABLE preview_apps ADD COLUMN stopped INTEGER NOT NULL DEFAULT 0;",
  `
  ALTER TABLE preview_apps ADD COLUMN fields TEXT;
  `,
  `
  ALTER TABLE pull_requests ADD COLUMN private INTEGER NOT NULL DEFAULT 0;
  CREATE TABLE build_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    repo_id INTEGER NOT NULL,
    pr_number INTEGER NOT NULL,
    app TEXT NOT NULL,
    sha TEXT NOT NULL,
    submitted_at INTEGER NOT NULL,
    connection TEXT NOT NULL,
    deploy TEXT NOT NULL,
    secret_names TEXT NOT NULL,
    bytes INTEGER NOT NULL DEFAULT 0,
    lines INTEGER NOT NULL DEFAULT 0,
    source_lines INTEGER NOT NULL DEFAULT 0,
    terminal INTEGER NOT NULL DEFAULT 0,
    done INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    UNIQUE (repo_id, pr_number, app, sha, submitted_at)
  );
  CREATE INDEX build_logs_created ON build_logs (created_at);
  CREATE TABLE build_log_lines (
    build_id INTEGER NOT NULL REFERENCES build_logs(id) ON DELETE CASCADE,
    seq INTEGER NOT NULL,
    line TEXT NOT NULL,
    PRIMARY KEY (build_id, seq)
  );
  `,
]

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
    // Takes effect on a new file; an older one switches at its first VACUUM (see the log store's prune).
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

function migrate(db: DatabaseSync): void {
  const row = db.prepare("PRAGMA user_version").get() as { user_version: number }
  const current = row.user_version
  if (current > MIGRATIONS.length) {
    throw new Error(`database schema v${current} is newer than this pullcast (v${MIGRATIONS.length}); upgrade pullcast`)
  }
  for (let version = current; version < MIGRATIONS.length; version++) {
    transaction(db, () => {
      db.exec(MIGRATIONS[version]!)
      db.exec(`PRAGMA user_version = ${version + 1}`)
    })
  }
}
