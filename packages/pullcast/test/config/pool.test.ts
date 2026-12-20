import assert from "node:assert/strict"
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
  await assert.rejects(evaluateConfig(valid), retryable(/busy/))
  await Promise.allSettled(running)
  assert.equal((await Promise.allSettled(queued)).filter((r) => r.status === "fulfilled").length, 32)
})

test("a timeout that is not a delay setTimeout can keep is refused before queueing", async () => {
  for (const key of ["timeoutMs", "queueTimeoutMs"])
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, -1, 0, 2 ** 31])
      await assert.rejects(evaluateConfig(valid, { [key]: bad }), RangeError, `${key} ${bad}`)
})

test("an already aborted signal rejects without taking a worker", async () => {
  await assert.rejects(evaluateConfig(valid, { signal: AbortSignal.abort(lost()) }), /lease lost/)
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
