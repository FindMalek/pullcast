import assert from "node:assert/strict"
import { syncBuiltinESMExports } from "node:module"
import { test } from "node:test"
import workerThreads from "node:worker_threads"
import { evaluateConfig } from "../../src/config/evaluate.ts"

const slow = `export default () => /${"(?:(?<a>x)|(?<a>y))".repeat(13_000)}/`
const valid = `export default { a: 1 }`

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
  await assert.rejects(evaluateConfig(valid, { queueTimeoutMs: 100 }), /waited longer than 100 ms/)
  await Promise.allSettled(running)
})

test("the queue is capped", async () => {
  const running = [evaluateConfig(slow, { timeoutMs: 300 }), evaluateConfig(slow, { timeoutMs: 300 })]
  const queued = Array.from({ length: 32 }, () => evaluateConfig(valid))
  await assert.rejects(evaluateConfig(valid), /busy/)
  await Promise.allSettled(running)
  assert.equal((await Promise.allSettled(queued)).filter((r) => r.status === "fulfilled").length, 32)
})
