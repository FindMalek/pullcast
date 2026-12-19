import { randomUUID } from "node:crypto"
import type { Job, JobStore } from "./jobs.ts"
import type { Logger } from "./log.ts"

export type JobHandler = (job: Job, signal: AbortSignal) => Promise<void>

export interface RunnerOptions {
  jobs: JobStore
  handler: JobHandler
  log: Logger
  owner?: string
  leaseMs?: number
  idleMs?: number
  jobTimeoutMs?: number
}

export interface Runner {
  runOnce(): Promise<boolean>
  wake(): void
  start(): void
  stop(): Promise<void>
}

export function createRunner(options: RunnerOptions): Runner {
  const { jobs, handler, log } = options
  const owner = options.owner ?? randomUUID()
  const leaseMs = options.leaseMs ?? 60_000
  const idleMs = options.idleMs ?? 1000
  const jobTimeoutMs = options.jobTimeoutMs ?? 15 * 60_000
  const controller = new AbortController()
  let loop: Promise<void> | undefined
  let wake: (() => void) | undefined

  async function runOnce(): Promise<boolean> {
    const job = jobs.claim(owner, leaseMs)
    if (!job) return false
    const beat = setInterval(() => {
      try {
        if (!jobs.heartbeat(job.id, owner, leaseMs)) log.warn("job lease lost", { jobId: job.id })
      } catch (error) {
        log.error("job heartbeat failed", { jobId: job.id, error })
      }
    }, leaseMs / 3)
    const jobController = new AbortController()
    const onStop = () => jobController.abort(new Error("runner stopped"))
    controller.signal.addEventListener("abort", onStop, { once: true })
    const deadline = setTimeout(
      () => jobController.abort(new Error(`job timed out after ${jobTimeoutMs} ms`)),
      jobTimeoutMs,
    )
    const aborted = new Promise<never>((_resolve, reject) => {
      jobController.signal.addEventListener("abort", () => reject(jobController.signal.reason), { once: true })
    })
    try {
      await Promise.race([handler(job, jobController.signal), aborted])
      if (!jobs.complete(job.id, owner)) log.warn("job finished after its lease was lost", { jobId: job.id })
    } catch (error) {
      if (controller.signal.aborted) {
        jobs.release(job.id, owner)
        log.info("job released on shutdown", { jobId: job.id })
        return true
      }
      const message = error instanceof Error ? error.message : String(error)
      jobs.fail(job.id, owner, message, job.attempts)
      log.error("job failed", { jobId: job.id, kind: job.kind, attempt: job.attempts, error: message })
    } finally {
      clearInterval(beat)
      clearTimeout(deadline)
      controller.signal.removeEventListener("abort", onStop)
    }
    return true
  }

  const sleep = (ms: number) =>
    new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, ms)
      wake = () => {
        clearTimeout(timer)
        resolve()
      }
    })

  return {
    runOnce,
    wake() {
      wake?.()
    },
    start() {
      if (loop) return
      loop = (async () => {
        while (!controller.signal.aborted) {
          let worked = false
          try {
            worked = await runOnce()
          } catch (error) {
            log.error("job runner error", { error })
          }
          if (!worked && !controller.signal.aborted) await sleep(idleMs)
        }
      })()
    },
    async stop() {
      controller.abort()
      wake?.()
      await loop
    },
  }
}
