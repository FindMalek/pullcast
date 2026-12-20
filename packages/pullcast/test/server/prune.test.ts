import assert from "node:assert/strict"
import { createHmac } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { test } from "node:test"
import { createApp } from "../../src/server/app.ts"
import { openDatabase } from "../../src/server/db.ts"
import { createJobStore } from "../../src/server/jobs.ts"
import { createLogger } from "../../src/server/log.ts"
import { createPruner, FORGET_TABLES, PRUNE_JOB } from "../../src/server/prune.ts"
import { createRunner } from "../../src/server/runner.ts"

const DAY = 24 * 60 * 60_000
const quiet = createLogger(() => {})

function setup(
  db: DatabaseSync = openDatabase(":memory:"),
  extra: {
    batchSize?: number
    maxRowsPerTable?: number
    maxAttempts?: number
    closedPrMs?: number
    forgetPrMs?: number
  } = {},
) {
  const clock = { t: 100 * DAY }
  const now = () => clock.t
  const { maxAttempts = 1, ...limits } = extra
  const jobs = createJobStore(db, { now, maxAttempts })
  const lines: string[] = []
  const pruner = createPruner({ db, jobs, log: createLogger((line) => lines.push(line)), now, ...limits })
  const count = (table: string) => (db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n
  return { db, clock, jobs, pruner, lines, count }
}

function finishedJob(jobs: ReturnType<typeof createJobStore>, status: "done" | "failed"): number {
  const id = jobs.enqueue("orchestrator.tick", {})
  assert.equal(jobs.claim("w", 1000)?.id, id)
  if (status === "done") jobs.complete(id, "w")
  else jobs.fail(id, "w", "boom", 1)
  assert.equal(jobs.get(id)?.status, status)
  return id
}

function closedPr(db: DatabaseSync, pr: number, open: number, updatedAt: number): void {
  db.prepare(
    `INSERT INTO pull_requests (repo_id, pr_number, owner, repo, installation_id, head_sha, branch, open, fork, seen,
       updated_at) VALUES (1, ?, 'o', 'r', 1, 'sha', 'b', ?, 0, '[]', ?)`,
  ).run(pr, open, updatedAt)
  db.prepare(
    "INSERT INTO github_objects (repo_id, pr_number, app, sha, check_run_id, deployment_id) VALUES (1, ?, 'web', 'sha', 1, 2)",
  ).run(pr)
}

test("prunes old rows, keeps fresh ones and logs table sizes", async () => {
  const { db, clock, jobs, pruner, lines, count } = setup()
  const delivery = db.prepare("INSERT INTO deliveries (guid, event, received_at, job_id) VALUES (?, 'e', ?, ?)")
  delivery.run("old", clock.t - 8 * DAY, null)
  delivery.run("fresh", clock.t - 6 * DAY, null)

  clock.t -= 8 * DAY
  const oldDone = finishedJob(jobs, "done")
  const oldFailed = finishedJob(jobs, "failed")
  const linked = finishedJob(jobs, "failed")
  delivery.run("links-old-job", clock.t + 2 * DAY, linked)
  clock.t += 8 * DAY
  const freshDone = finishedJob(jobs, "done")
  const queued = jobs.enqueue("orchestrator.tick", {}, clock.t + DAY)
  db.prepare("INSERT INTO timers (key, job_id) VALUES (?, ?)").run("tick:done", freshDone)
  db.prepare("INSERT INTO timers (key, job_id) VALUES (?, ?)").run("tick:live", queued)
  closedPr(db, 1, 0, clock.t - 8 * DAY)
  closedPr(db, 2, 0, clock.t - 1 * DAY)
  closedPr(db, 3, 1, clock.t - 30 * DAY)

  const deleted = await pruner.prune()

  assert.deepEqual(deleted, { deliveries: 1, jobs: 2, timers: 1, github_objects: 1, pull_requests: 0, preview_apps: 0 })
  const guids = db
    .prepare("SELECT guid FROM deliveries ORDER BY guid")
    .all()
    .map((r) => r.guid)
  assert.deepEqual(guids, ["fresh", "links-old-job"])
  assert.equal(jobs.get(oldDone), undefined)
  assert.equal(jobs.get(oldFailed), undefined)
  assert.equal(jobs.get(linked)?.status, "failed", "a delivery can still requeue it")
  assert.equal(jobs.get(freshDone)?.status, "done")
  assert.deepEqual(
    db
      .prepare("SELECT key FROM timers")
      .all()
      .map((r) => r.key),
    ["tick:live"],
  )
  assert.deepEqual(
    db
      .prepare("SELECT pr_number FROM github_objects ORDER BY pr_number")
      .all()
      .map((r) => r.pr_number),
    [2, 3],
  )
  assert.equal(count("pull_requests"), 3)
  const logged = JSON.parse(lines.find((line) => line.includes("database pruned")) ?? "{}")
  assert.equal(logged.rows.deliveries, 2)
  assert.equal(logged.rows.jobs, 3)
  assert.ok(logged.rows.bytes > 0)
})

test("a redelivery is deduped inside the window and accepted again after it", async () => {
  const { db, clock, jobs, pruner } = setup()
  const app = createApp({ db, jobs, log: quiet, webhookSecret: () => "s", now: () => clock.t })
  const body = JSON.stringify({ action: "opened", number: 1, repository: { id: 1 } })
  const send = () =>
    app.request("/webhooks/github", {
      method: "POST",
      body,
      headers: {
        "x-github-event": "pull_request",
        "x-github-delivery": "d-1",
        "x-hub-signature-256": `sha256=${createHmac("sha256", "s").update(body).digest("hex")}`,
      },
    })
  assert.equal((await send()).status, 202)
  clock.t += 6 * DAY
  await pruner.prune()
  assert.equal((await send()).status, 200, "duplicate")
  clock.t += 2 * DAY
  await pruner.prune()
  assert.equal((await send()).status, 202)
})

test("never touches queued or running jobs however old", async () => {
  const { clock, jobs, pruner } = setup()
  const queued = jobs.enqueue("orchestrator.tick", {})
  const running = jobs.enqueue("orchestrator.sync", {}, clock.t - 1)
  assert.equal(jobs.claim("w", 365 * DAY)?.id, running)
  clock.t += 300 * DAY
  await pruner.prune()
  assert.equal(jobs.get(queued)?.status, "queued")
  assert.equal(jobs.get(running)?.status, "running")
})

test("deletes in bounded batches and leaves the rest for the next run", async () => {
  const { db, clock, pruner, count } = setup(openDatabase(":memory:"), { batchSize: 2, maxRowsPerTable: 4 })
  const delivery = db.prepare("INSERT INTO deliveries (guid, event, received_at) VALUES (?, 'e', ?)")
  for (let i = 0; i < 5; i++) delivery.run(`g${i}`, clock.t - 8 * DAY)
  assert.equal((await pruner.prune()).deliveries, 4)
  assert.equal(count("deliveries"), 1)
  assert.equal((await pruner.prune()).deliveries, 1)
  assert.equal(count("deliveries"), 0)
})

test("batches of github objects step past the rows they keep", async () => {
  const { db, clock, pruner } = setup(openDatabase(":memory:"), { batchSize: 1 })
  for (let pr = 1; pr <= 5; pr++) closedPr(db, pr, pr % 2, clock.t - 8 * DAY)
  assert.equal((await pruner.prune()).github_objects, 2)
  assert.deepEqual(
    db
      .prepare("SELECT pr_number FROM github_objects ORDER BY pr_number")
      .all()
      .map((r) => r.pr_number),
    [1, 3, 5],
  )
})

test("keeps github objects of a closed PR with an outbox row or a live app", async () => {
  const { db, clock, pruner } = setup()
  for (let pr = 1; pr <= 3; pr++) closedPr(db, pr, 0, clock.t - 8 * DAY)
  db.prepare(
    "INSERT INTO github_outbox (repo_id, pr_number, app, sha, status) VALUES (1, 1, 'web', 'sha', 'queued')",
  ).run()
  db.prepare(
    "INSERT INTO preview_apps (repo_id, pr_number, app, connection, spec, status, updated_at) VALUES (1, 2, 'web', 'c', '{}', 'building', 0)",
  ).run()
  assert.equal((await pruner.prune()).github_objects, 1)
  assert.deepEqual(
    db
      .prepare("SELECT pr_number FROM github_objects ORDER BY pr_number")
      .all()
      .map((r) => r.pr_number),
    [1, 2],
  )
})

test("the prune job re-arms itself and survives a crash mid-run", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pullcast-prune-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, "pullcast.db")
  const queuedPrunes = (db: DatabaseSync) =>
    db.prepare("SELECT run_after FROM jobs WHERE kind = ? AND status = 'queued'").all(PRUNE_JOB) as {
      run_after: number
    }[]

  const crashed = setup(openDatabase(path), { maxAttempts: 3 })
  crashed.pruner.schedule(crashed.clock.t)
  crashed.pruner.schedule(crashed.clock.t)
  assert.equal(queuedPrunes(crashed.db).length, 1, "scheduling twice queues one job")
  const first = crashed.jobs.claim("dead-worker", 60_000)
  assert.equal(first?.kind, PRUNE_JOB)
  crashed.db.close()

  const { db, clock, jobs, pruner } = setup(openDatabase(path), { maxAttempts: 3 })
  t.after(() => db.close())
  const others: string[] = []
  const runner = createRunner({
    jobs,
    log: quiet,
    owner: "fresh",
    handler: pruner.wrap(async (job) => void others.push(job.kind)),
  })
  clock.t += 60_000
  assert.equal(await runner.runOnce(), true)
  assert.equal(jobs.get(first!.id)?.status, "done")
  assert.deepEqual(others, [])
  assert.deepEqual(
    queuedPrunes(db).map((r) => r.run_after),
    [clock.t + 60 * 60_000],
  )

  jobs.enqueue("github.pull_request", {})
  assert.equal(await runner.runOnce(), true)
  assert.deepEqual(others, ["github.pull_request"])
})

function oldBigJobs(db: DatabaseSync, clock: { t: number }, jobs: ReturnType<typeof createJobStore>): void {
  const big = { pad: "x".repeat(8000) }
  for (let i = 0; i < 1000; i++) jobs.enqueue("github.pull_request", big, clock.t - 8 * DAY)
  db.prepare("UPDATE jobs SET status = 'done', updated_at = ?").run(clock.t - 8 * DAY)
}

const freePages = (db: DatabaseSync) =>
  (db.prepare("PRAGMA freelist_count").get() as { freelist_count: number }).freelist_count

test("vacuums every freed page in chunks, yielding between them", async () => {
  const { db, clock, jobs, pruner } = setup()
  oldBigJobs(db, clock, jobs)
  const events: string[] = []
  const exec = db.exec.bind(db)
  db.exec = (sql: string) => {
    if (sql.includes("incremental_vacuum")) {
      events.push("vacuum")
      setImmediate(() => events.push("tick"))
    }
    exec(sql)
  }
  assert.equal((await pruner.prune()).jobs, 1000)
  assert.equal(freePages(db), 0)
  const chunks = events.filter((e) => e === "vacuum").length
  assert.ok(chunks > 1, `${chunks} chunk`)
  assert.ok(!events.join().includes("vacuum,vacuum"), events.join())
})

test("a reader holding the database does not stall the checkpoint or grow the wal", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pullcast-prune-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, "pullcast.db")
  const { db, clock, jobs, pruner, lines } = setup(openDatabase(path))
  t.after(() => db.close())
  oldBigJobs(db, clock, jobs)
  const reader = new DatabaseSync(path)
  t.after(() => reader.close())
  reader.exec("BEGIN")
  reader.prepare("SELECT count(*) FROM jobs").get()

  const started = performance.now()
  assert.equal((await pruner.prune()).jobs, 1000)
  assert.ok(performance.now() - started < 1000)
  assert.ok(lines.some((line) => line.includes("wal checkpoint skipped")))
  assert.ok(freePages(db) > 0, "vacuum waits for the reader")
  assert.equal((db.prepare("PRAGMA busy_timeout").get() as { timeout: number }).timeout, 5000)
})

test("an aborted prune deletes nothing", async () => {
  const { db, clock, pruner, count } = setup()
  const delivery = db.prepare("INSERT INTO deliveries (guid, event, received_at) VALUES (?, 'e', ?)")
  for (let i = 0; i < 3; i++) delivery.run(`g${i}`, clock.t - 8 * DAY)
  closedPr(db, 1, 0, clock.t - 91 * DAY)
  previewApp(db, 1, "torn-down", clock.t - 91 * DAY)
  assert.deepEqual(await pruner.prune(AbortSignal.abort()), {
    deliveries: 0,
    jobs: 0,
    timers: 0,
    github_objects: 0,
    pull_requests: 0,
    preview_apps: 0,
  })
  assert.equal(count("deliveries"), 3)
  assert.equal(count("pull_requests"), 1)
  assert.equal(count("preview_apps"), 1)
  assert.equal(count("github_objects"), 1)
})

test("a prune that throws still leaves the next one queued", async () => {
  const { db, clock, jobs, pruner } = setup(openDatabase(":memory:"), { maxAttempts: 1 })
  const runner = createRunner({ jobs, log: quiet, owner: "w", handler: pruner.wrap(async () => {}) })
  pruner.schedule(clock.t)
  db.exec("DROP TABLE timers")
  assert.equal(await runner.runOnce(), true)
  const queued = db.prepare("SELECT run_after FROM jobs WHERE kind = ? AND status = 'queued'").all(PRUNE_JOB)
  assert.deepEqual(
    queued.map((r) => r.run_after),
    [clock.t + 60 * 60_000],
  )
})

function previewApp(db: DatabaseSync, pr: number, status: string, updatedAt: number): void {
  db.prepare(
    "INSERT INTO preview_apps (repo_id, pr_number, app, connection, spec, status, updated_at) VALUES (1, ?, 'web', 'c', '{}', ?, ?)",
  ).run(pr, status, updatedAt)
}

const prNumbers = (db: DatabaseSync, table: string) =>
  db
    .prepare(`SELECT DISTINCT pr_number FROM ${table} ORDER BY pr_number`)
    .all()
    .map((r) => r.pr_number)

test("forgets a pr closed and torn down 90 days ago, with its apps and github objects", async () => {
  const { db, clock, pruner } = setup(openDatabase(":memory:"), { closedPrMs: 365 * DAY })
  const old = clock.t - 91 * DAY
  closedPr(db, 1, 0, old)
  previewApp(db, 1, "torn-down", old)
  closedPr(db, 2, 0, old)
  closedPr(db, 3, 0, clock.t - 89 * DAY)
  previewApp(db, 3, "torn-down", clock.t - 89 * DAY)
  closedPr(db, 4, 1, old)
  previewApp(db, 4, "torn-down", old)
  closedPr(db, 5, 0, old)
  previewApp(db, 5, "failed", old)
  closedPr(db, 6, 0, old)
  previewApp(db, 6, "torn-down", clock.t - DAY)
  closedPr(db, 7, 0, old)
  previewApp(db, 7, "torn-down", old)
  db.prepare(
    "INSERT INTO github_outbox (repo_id, pr_number, app, sha, status) VALUES (1, 7, 'web', 'sha', 'torn-down')",
  ).run()

  const deleted = await pruner.prune()
  assert.deepEqual([deleted.pull_requests, deleted.preview_apps, deleted.github_objects], [2, 1, 2])

  assert.deepEqual(prNumbers(db, "pull_requests"), [3, 4, 5, 6, 7])
  assert.deepEqual(prNumbers(db, "preview_apps"), [3, 4, 5, 6, 7])
  assert.deepEqual(prNumbers(db, "github_objects"), [3, 4, 5, 6, 7])
})

test("batches of closed prs keep the ones that don't qualify (resuming past them only saves a rescan)", async () => {
  const { db, clock, pruner } = setup(openDatabase(":memory:"), { batchSize: 1 })
  for (let pr = 1; pr <= 5; pr++) closedPr(db, pr, pr % 2, clock.t - 91 * DAY)
  assert.equal((await pruner.prune()).pull_requests, 2)
  assert.deepEqual(prNumbers(db, "pull_requests"), [1, 3, 5])
})

test("forgets at most maxRowsPerTable prs a run and leaves the rest for the next", async () => {
  const { db, clock, pruner, count } = setup(openDatabase(":memory:"), { batchSize: 1, maxRowsPerTable: 2 })
  for (let pr = 1; pr <= 3; pr++) closedPr(db, pr, 0, clock.t - 91 * DAY)
  assert.equal((await pruner.prune()).pull_requests, 2)
  assert.equal(count("pull_requests"), 1)
  assert.equal((await pruner.prune()).pull_requests, 1)
  assert.equal(count("pull_requests"), 0)
})

test("forgetting a pr deletes at most maxRowsPerTable github objects a run, and the pr goes with its last one", async () => {
  // 365 days: only the forget deletes them; 7: the closed-pr drain spends the cap first.
  for (const closedPrMs of [365 * DAY, 7 * DAY]) {
    const { db, clock, pruner, count } = setup(openDatabase(":memory:"), { maxRowsPerTable: 2, closedPrMs })
    closedPr(db, 1, 0, clock.t - 91 * DAY)
    const object = db.prepare(
      "INSERT INTO github_objects (repo_id, pr_number, app, sha, check_run_id, deployment_id) VALUES (1, 1, 'web', ?, 1, 2)",
    )
    object.run("sha2")
    object.run("sha3")
    const first = await pruner.prune()
    assert.deepEqual([first.github_objects, first.pull_requests], [2, 0])
    assert.equal(count("pull_requests"), 1)
    const second = await pruner.prune()
    assert.deepEqual([second.github_objects, second.pull_requests], [1, 1])
    assert.equal(count("pull_requests"), 0)
  }
})

test("a pr or app touched exactly forgetPrMs ago is kept, a millisecond older is forgotten", async () => {
  const { db, clock, pruner } = setup()
  const edge = clock.t - 90 * DAY
  closedPr(db, 1, 0, edge)
  closedPr(db, 2, 0, edge - 1)
  closedPr(db, 3, 0, edge - 1)
  previewApp(db, 3, "torn-down", edge)
  closedPr(db, 4, 0, edge - 1)
  previewApp(db, 4, "torn-down", edge - 1)
  assert.equal((await pruner.prune()).pull_requests, 2)
  assert.deepEqual(prNumbers(db, "pull_requests"), [1, 3])
})

test("forgetPrMs sets how long a closed pr is kept", async () => {
  const { db, clock, pruner } = setup(openDatabase(":memory:"), { forgetPrMs: 30 * DAY })
  closedPr(db, 1, 0, clock.t - 31 * DAY)
  closedPr(db, 2, 0, clock.t - 29 * DAY)
  assert.equal((await pruner.prune()).pull_requests, 1)
  assert.deepEqual(prNumbers(db, "pull_requests"), [2])
})

test("every table keyed by pr is emptied when a pr is forgotten", () => {
  const db = openDatabase(":memory:")
  const tables = db
    .prepare("SELECT name FROM sqlite_schema WHERE type = 'table'")
    .all()
    .map((r) => String(r.name))
    .filter((table) => {
      const columns = db
        .prepare("SELECT name FROM pragma_table_info(?)")
        .all(table)
        .map((c) => c.name)
      return columns.includes("repo_id") && columns.includes("pr_number")
    })
  assert.deepEqual(tables.sort(), [...FORGET_TABLES].sort())
})
