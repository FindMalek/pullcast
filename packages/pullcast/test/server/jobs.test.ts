import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { openDatabase } from "../../src/server/db.ts"
import { createJobStore } from "../../src/server/jobs.ts"
import { createLogger } from "../../src/server/log.ts"
import { createRunner } from "../../src/server/runner.ts"

const quiet = createLogger(() => {})

test("a job leased by a crashed worker is retried after the lease expires", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pullcast-jobs-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, "pullcast.db")
  let clock = 1_000_000

  const crashed = openDatabase(path)
  const id = createJobStore(crashed, { now: () => clock }).enqueue("github.pull_request", { n: 1 })
  assert.equal(createJobStore(crashed, { now: () => clock }).claim("dead-worker", 60_000)?.id, id)
  crashed.close()

  const db = openDatabase(path)
  t.after(() => db.close())
  const jobs = createJobStore(db, { now: () => clock })
  const seen: number[] = []
  const runner = createRunner({ jobs, log: quiet, owner: "fresh", handler: async (job) => void seen.push(job.id) })

  clock += 59_999
  assert.equal(await runner.runOnce(), false, "lease still held")
  clock += 1
  assert.equal(await runner.runOnce(), true)
  assert.deepEqual(seen, [id])
  const job = jobs.get(id)
  assert.equal(job?.status, "done")
  assert.equal(job?.attempts, 2)
})

test("a lease that expires on the last attempt marks the job failed", () => {
  const db = openDatabase(":memory:")
  let clock = 0
  const jobs = createJobStore(db, { now: () => clock, maxAttempts: 1 })
  const id = jobs.enqueue("k", {})
  jobs.claim("a", 10)
  clock = 10
  assert.equal(jobs.claim("b", 10), undefined)
  assert.equal(jobs.get(id)?.status, "failed")
})

test("a failing handler requeues with backoff until attempts run out", async () => {
  const db = openDatabase(":memory:")
  let clock = 0
  const jobs = createJobStore(db, { now: () => clock, maxAttempts: 2, backoffMs: () => 100 })
  const id = jobs.enqueue("k", {})
  const runner = createRunner({
    jobs,
    log: quiet,
    handler: async () => {
      throw new Error("boom")
    },
  })

  assert.equal(await runner.runOnce(), true)
  assert.equal(jobs.get(id)?.status, "queued")
  assert.equal(await runner.runOnce(), false, "still backing off")
  clock = 100
  assert.equal(await runner.runOnce(), true)
  const job = jobs.get(id)
  assert.equal(job?.status, "failed")
  assert.equal(job?.lastError, "boom")
})

test("a stale owner cannot complete a job another worker took over", () => {
  const db = openDatabase(":memory:")
  let clock = 0
  const jobs = createJobStore(db, { now: () => clock })
  const id = jobs.enqueue("k", {})
  jobs.claim("slow", 10)
  clock = 10
  jobs.claim("fast", 10)
  assert.equal(jobs.complete(id, "slow"), false)
  assert.equal(jobs.complete(id, "fast"), true)
})

test("stopping the runner releases the in-flight job without spending an attempt", async () => {
  const db = openDatabase(":memory:")
  const jobs = createJobStore(db)
  const id = jobs.enqueue("k", {})
  let started: () => void = () => {}
  const running = new Promise<void>((resolve) => {
    started = resolve
  })
  const runner = createRunner({
    jobs,
    log: quiet,
    idleMs: 5,
    handler: (_job, signal) =>
      new Promise((_resolve, reject) => {
        started()
        signal.addEventListener("abort", () => reject(new Error("aborted")))
      }),
  })
  runner.start()
  await running
  await runner.stop()
  const job = jobs.get(id)
  assert.equal(job?.status, "queued")
  assert.equal(job?.attempts, 0)
})

test("a database from a newer pullcast is refused", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pullcast-db-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, "pullcast.db")
  const db = openDatabase(path)
  db.exec("PRAGMA user_version = 999")
  db.close()
  assert.throws(() => openDatabase(path), /newer than this pullcast/)
})

test("a handler that never settles is timed out and the queue moves on", async () => {
  const db = openDatabase(":memory:")
  const jobs = createJobStore(db)
  const stuck = jobs.enqueue("k", { n: 1 })
  const next = jobs.enqueue("k", { n: 2 })
  const done: number[] = []
  const runner = createRunner({
    jobs,
    log: quiet,
    jobTimeoutMs: 20,
    handler: async (job) => {
      if (job.id === stuck) return new Promise<void>(() => {})
      done.push(job.id)
    },
  })
  assert.equal(await runner.runOnce(), true)
  const timedOut = jobs.get(stuck)
  assert.equal(timedOut?.status, "queued")
  assert.match(timedOut?.lastError ?? "", /timed out/)
  assert.equal(await runner.runOnce(), true)
  assert.deepEqual(done, [next])
})

test("a heartbeat that throws is logged instead of crashing", async () => {
  const db = openDatabase(":memory:")
  const jobs = createJobStore(db)
  jobs.enqueue("k", {})
  const errors: string[] = []
  const log = createLogger((line) => errors.push(JSON.parse(line).msg))
  const broken = {
    ...jobs,
    heartbeat: () => {
      throw new Error("SQLITE_FULL")
    },
  }
  const runner = createRunner({
    jobs: broken,
    log,
    leaseMs: 30,
    handler: () => new Promise((resolve) => setTimeout(resolve, 40)),
  })
  assert.equal(await runner.runOnce(), true)
  assert.ok(errors.includes("job heartbeat failed"))
})
