import assert from "node:assert/strict"
import { getEventListeners, once } from "node:events"
import { syncBuiltinESMExports } from "node:module"
import { test } from "node:test"
import workerThreads from "node:worker_threads"
import { ConfigBusyError, ConfigError, evaluateConfig } from "../../src/config/evaluate.ts"
import { createConfigLoader } from "../../src/config/loader.ts"

const slow = `export default () => /${"(?:(?<a>x)|(?<a>y))".repeat(13_000)}/`
const valid = `export default { a: 1 }`
const retryable = (pattern: RegExp) => (error: Error) =>
  error instanceof ConfigBusyError && !(error instanceof ConfigError) && pattern.test(error.message)
const lost = () => new Error("lease lost")

// runs first, while the pool has no idle worker to reuse
test("a worker that fails to start frees its slot", async () => {
  const RealWorker = workerThreads.Worker
  workerThreads.Worker = function failingWorker() {
    throw new Error("ERR_WORKER_INIT_FAILED")
  } as unknown as typeof RealWorker
  syncBuiltinESMExports()
  try {
    await assert.rejects(evaluateConfig(valid), /ERR_WORKER_INIT_FAILED/)
    await assert.rejects(evaluateConfig(valid), /ERR_WORKER_INIT_FAILED/)
  } finally {
    workerThreads.Worker = RealWorker
    syncBuiltinESMExports()
  }
  assert.deepEqual({ ...((await evaluateConfig(valid)) as object) }, { a: 1 })
})

test("a config that waits too long for a worker is rejected", async () => {
  const running = [evaluateConfig(slow, { timeoutMs: 1000 }), evaluateConfig(slow, { timeoutMs: 1000 })]
  await assert.rejects(evaluateConfig(valid, { queueTimeoutMs: 100 }), retryable(/waited longer than 100 ms/))
  await Promise.allSettled(running)
})

test("the queue is capped", async () => {
  const running = [evaluateConfig(slow, { timeoutMs: 300 }), evaluateConfig(slow, { timeoutMs: 300 })]
  const queued = Array.from({ length: 32 }, () => evaluateConfig(valid))
  await assert.rejects(evaluateConfig(valid), (error: Error) => {
    assert.ok(retryable(/busy/)(error))
    assert.equal((error as ConfigBusyError).retryable, true)
    return true
  })
  await Promise.allSettled(running)
  assert.equal((await Promise.allSettled(queued)).filter((r) => r.status === "fulfilled").length, 32)
})

test("a timeout that is not a delay setTimeout can keep is refused before queueing", async () => {
  for (const key of ["timeoutMs", "queueTimeoutMs"])
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, -1, 0, 2 ** 31])
      await assert.rejects(evaluateConfig(valid, { [key]: bad }), RangeError, `${key} ${bad}`)
})

test("an already aborted signal rejects without taking a worker or a queue place", async () => {
  const running = [evaluateConfig(slow, { timeoutMs: 500 }), evaluateConfig(slow, { timeoutMs: 500 })]
  const queued = Array.from({ length: 31 }, () => evaluateConfig(valid))
  // the two running configs spawn their workers a tick later, so wait before counting
  await new Promise((resolve) => setTimeout(resolve, 50))
  const RealWorker = workerThreads.Worker
  let spawned = 0
  workerThreads.Worker = function countingWorker(...args: ConstructorParameters<typeof RealWorker>) {
    spawned++
    return new RealWorker(...args)
  } as unknown as typeof RealWorker
  syncBuiltinESMExports()
  try {
    await assert.rejects(evaluateConfig(valid, { signal: AbortSignal.abort(lost()) }), /lease lost/)
  } finally {
    workerThreads.Worker = RealWorker
    syncBuiltinESMExports()
  }
  assert.equal(spawned, 0)
  queued.push(evaluateConfig(valid))
  await assert.rejects(evaluateConfig(valid), retryable(/busy/))
  await Promise.allSettled(running)
  assert.equal((await Promise.allSettled(queued)).filter((r) => r.status === "fulfilled").length, 32)
})

/** Two slow configs at once finish within one timeout only when both worker slots are free. */
async function bothSlotsFree(): Promise<void> {
  const started = Date.now()
  await Promise.allSettled([evaluateConfig(slow, { timeoutMs: 700 }), evaluateConfig(slow, { timeoutMs: 700 })])
  assert.ok(Date.now() - started < 1300, "a worker slot leaked")
}

test("an abort right after the call, before a free slot is used, rejects at once and frees the slot", async () => {
  const controller = new AbortController()
  const pending = evaluateConfig(slow, { timeoutMs: 3000, signal: controller.signal })
  controller.abort(lost())
  const started = Date.now()
  await assert.rejects(pending, /lease lost/)
  assert.ok(Date.now() - started < 200)
  assert.equal(getEventListeners(controller.signal, "abort").length, 0)
  await bothSlotsFree()
})

test("an abort during the queued hand-off, after the slot is granted, rejects and frees the slot", async () => {
  const running = [evaluateConfig(slow, { timeoutMs: 300 }), evaluateConfig(slow, { timeoutMs: 300 })]
  const controller = new AbortController()
  const { signal } = controller
  const remove = signal.removeEventListener.bind(signal)
  let handedOff = false
  // The queue drops its abort listener exactly when it hands the slot over; abort right there.
  signal.removeEventListener = ((...args: Parameters<typeof remove>) => {
    remove(...args)
    if (!handedOff) {
      handedOff = true
      controller.abort(lost())
    }
  }) as typeof signal.removeEventListener
  const waiter = evaluateConfig(slow, { timeoutMs: 3000, signal })
  await assert.rejects(waiter, /lease lost/)
  assert.ok(handedOff)
  await Promise.allSettled(running)
  assert.equal(getEventListeners(signal, "abort").length, 0)
  await bothSlotsFree()
})

test("no abort listener is left behind on any way a config settles", async () => {
  const listeners = (c: AbortController) => getEventListeners(c.signal, "abort").length
  let c = new AbortController()
  await evaluateConfig(valid, { signal: c.signal })
  assert.equal(listeners(c), 0, "success")
  c = new AbortController()
  await assert.rejects(evaluateConfig(slow, { timeoutMs: 300, signal: c.signal }))
  assert.equal(listeners(c), 0, "timeout")
  const running = [evaluateConfig(slow, { timeoutMs: 1200 }), evaluateConfig(slow, { timeoutMs: 1200 })]
  c = new AbortController()
  await assert.rejects(evaluateConfig(valid, { queueTimeoutMs: 100, signal: c.signal }), ConfigBusyError)
  assert.equal(listeners(c), 0, "queue timeout")
  c = new AbortController()
  const queued = evaluateConfig(valid, { signal: c.signal })
  c.abort(lost())
  await assert.rejects(queued, /lease lost/)
  assert.equal(listeners(c), 0, "aborted while queued")
  c = new AbortController()
  const later = evaluateConfig(valid, { signal: c.signal })
  await Promise.allSettled(running)
  await later
  assert.equal(listeners(c), 0, "queued, then run")
  c = new AbortController()
  const busy = evaluateConfig(slow, { timeoutMs: 3000, signal: c.signal })
  await new Promise((resolve) => setTimeout(resolve, 50))
  c.abort(lost())
  await assert.rejects(busy, /lease lost/)
  assert.equal(listeners(c), 0, "aborted while running")
})

/** The worker the next config is posted to, so a test can watch it exit. */
function nextWorker(): Promise<InstanceType<typeof workerThreads.Worker>> {
  const proto = workerThreads.Worker.prototype
  const post = proto.postMessage
  return new Promise((resolve) => {
    proto.postMessage = function (this: InstanceType<typeof workerThreads.Worker>, ...args) {
      proto.postMessage = post
      resolve(this)
      return post.apply(this, args)
    } as typeof post
  })
}

const exits = (worker: InstanceType<typeof workerThreads.Worker>) =>
  Promise.race([once(worker, "exit").then(() => true), new Promise((r) => setTimeout(() => r(false), 2000))])

test("aborting a running config terminates its worker thread", async () => {
  const worker = nextWorker()
  const controller = new AbortController()
  const pending = evaluateConfig(slow, { timeoutMs: 20_000, signal: controller.signal })
  const exited = exits(await worker)
  await new Promise((resolve) => setTimeout(resolve, 100))
  controller.abort(lost())
  await assert.rejects(pending, /lease lost/)
  assert.equal(await exited, true)
})

test("a config past its timeout has its worker thread terminated", async () => {
  const worker = nextWorker()
  const pending = evaluateConfig(slow, { timeoutMs: 200 })
  const exited = exits(await worker)
  await assert.rejects(pending, /took longer/)
  assert.equal(await exited, true)
})

test("the largest delay setTimeout keeps is accepted", async () => {
  const max = 2 ** 31 - 1
  assert.deepEqual({ ...((await evaluateConfig(valid, { timeoutMs: max, queueTimeoutMs: max })) as object) }, { a: 1 })
})

test("the loader refuses a bad evaluator timeout when it is created", () => {
  const github = () => ({ appId: 1, request: async <T>() => ({}) as T, paginate: async () => [] })
  for (const key of ["timeoutMs", "queueTimeoutMs"])
    assert.throws(() => createConfigLoader({ github, evaluate: { [key]: 0 } }), RangeError, key)
})

test("aborting drops a waiting config from the queue", async () => {
  const running = [evaluateConfig(slow, { timeoutMs: 1500 }), evaluateConfig(slow, { timeoutMs: 1500 })]
  const controller = new AbortController()
  const waiter = evaluateConfig(valid, { signal: controller.signal })
  const started = Date.now()
  controller.abort(lost())
  await assert.rejects(waiter, /lease lost/)
  assert.ok(Date.now() - started < 500)
  const queued = Array.from({ length: 32 }, () => evaluateConfig(valid))
  await Promise.allSettled(running)
  assert.equal((await Promise.allSettled(queued)).filter((r) => r.status === "fulfilled").length, 32)
})

test("aborting stops a running config and frees its worker", async () => {
  const controller = new AbortController()
  const started = Date.now()
  setTimeout(() => controller.abort(lost()), 100)
  await assert.rejects(evaluateConfig(slow, { timeoutMs: 5000, signal: controller.signal }), /lease lost/)
  assert.ok(Date.now() - started < 2000)
  const both = await Promise.all([evaluateConfig(valid), evaluateConfig(valid)])
  assert.deepEqual(
    both.map((v) => ({ ...(v as object) })),
    [{ a: 1 }, { a: 1 }],
  )
})

test("the loader hands its signal to the evaluator", async () => {
  const loader = createConfigLoader({
    github: () => ({
      appId: 1,
      request: async <T>() =>
        ({ type: "file", encoding: "base64", size: slow.length, content: Buffer.from(slow).toString("base64") }) as T,
      paginate: async () => [],
    }),
    evaluate: { timeoutMs: 5000 },
  })
  const controller = new AbortController()
  const started = Date.now()
  setTimeout(() => controller.abort(lost()), 100)
  await assert.rejects(
    loader.load({ owner: "o", name: "r", installationId: 1 }, "c".repeat(40), controller.signal),
    /lease lost/,
  )
  assert.ok(Date.now() - started < 2000)
})
