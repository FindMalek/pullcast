import { Worker } from "node:worker_threads"
import {
  ConfigError,
  type ConfigValue,
  FunctionMarker,
  LIMITS,
  PluginCall,
  type Wire,
  type WorkerReply,
} from "./walk.ts"

/**
 * Reads `pullcast.config.ts` as data without running it. The server evaluates configs from pull requests, so
 * the walk runs in a worker with a hard timeout: type stripping and parsing can be driven into stack overflows,
 * wasm traps that break every later call, and quadratic time by input.
 */

export { ConfigError, type ConfigValue, FunctionMarker, LIMITS, PluginCall }

const MAX_WORKERS = 2
const MAX_WAITING = 32
const WORKER_URL = new URL(import.meta.url.endsWith(".ts") ? "./worker.ts" : "./worker.js", import.meta.url)
const RESOURCE_LIMITS = { maxOldGenerationSizeMb: 128, maxYoungGenerationSizeMb: 32, stackSizeMb: 4 }
const MAX_TIMER_MS = 2 ** 31 - 1

const idle: Worker[] = []
const waiting: { start: () => void }[] = []
let busy = 0

/** The evaluator had no room for the config: the config itself may be fine, so try again later. */
export class ConfigBusyError extends Error {
  readonly retryable = true

  constructor(message: string) {
    super(message)
    this.name = "ConfigBusyError"
  }
}

export interface EvaluateOptions {
  /** How long one config may run once a worker picks it up. */
  timeoutMs?: number
  /** How long a config may wait for a free worker. */
  queueTimeoutMs?: number
  /** Aborting drops the config from the queue, or stops its worker, and rejects with the signal's reason. */
  signal?: AbortSignal
}

/** The timeouts to use, or a RangeError for one setTimeout cannot keep; callers holding options check them early. */
export function evaluateTimeouts(options: Omit<EvaluateOptions, "signal">): {
  timeoutMs: number
  queueTimeoutMs: number
} {
  return {
    timeoutMs: delay("timeoutMs", options.timeoutMs ?? 2000),
    queueTimeoutMs: delay("queueTimeoutMs", options.queueTimeoutMs ?? 60_000),
  }
}

export async function evaluateConfig(source: string, options: EvaluateOptions = {}): Promise<ConfigValue> {
  const { timeoutMs, queueTimeoutMs } = evaluateTimeouts(options)
  if (Buffer.byteLength(source) > LIMITS.sourceBytes) throw new ConfigError("config is larger than 256 KB", "", 1)
  const { signal } = options
  signal?.throwIfAborted()
  await acquire(queueTimeoutMs, signal)
  let worker: Worker
  try {
    worker = idle.pop() ?? spawn()
  } catch (error) {
    release(undefined, true)
    throw error
  }
  const reply = await run(worker, source, timeoutMs, signal)
  if ("error" in reply) throw new ConfigError(reply.error.reason, reply.error.path, reply.error.line)
  return decode(reply.value)
}

/** setTimeout fires at once on NaN, a negative delay or one past 2^31 - 1 ms, so those are refused up front. */
function delay(name: string, ms: number): number {
  if (!Number.isFinite(ms) || ms <= 0 || ms > MAX_TIMER_MS)
    throw new RangeError(`${name} must be more than 0 and at most ${MAX_TIMER_MS} ms, got ${ms}`)
  return ms
}

function acquire(queueTimeoutMs: number, signal: AbortSignal | undefined): Promise<void> {
  if (busy < MAX_WORKERS) {
    busy += 1
    return Promise.resolve()
  }
  if (waiting.length >= MAX_WAITING) {
    return Promise.reject(new ConfigBusyError("config evaluator is busy, try again later"))
  }
  return new Promise((resolve, reject) => {
    const done = () => {
      clearTimeout(timer)
      signal?.removeEventListener("abort", onAbort)
    }
    const drop = (error: unknown) => {
      done()
      const i = waiting.indexOf(waiter)
      if (i >= 0) waiting.splice(i, 1)
      reject(error)
    }
    const onAbort = () => drop(signal?.reason)
    const waiter = {
      start: () => {
        done()
        resolve()
      },
    }
    const timer = setTimeout(
      () => drop(new ConfigBusyError(`config waited longer than ${queueTimeoutMs} ms for the evaluator`)),
      queueTimeoutMs,
    )
    waiting.push(waiter)
    signal?.addEventListener("abort", onAbort, { once: true })
  })
}

function spawn(): Worker {
  const worker = new Worker(WORKER_URL, { resourceLimits: RESOURCE_LIMITS, env: {} })
  worker.unref()
  worker.once("exit", () => {
    const i = idle.indexOf(worker)
    if (i >= 0) idle.splice(i, 1)
  })
  return worker
}

function release(worker: Worker | undefined, recycle: boolean): void {
  if (recycle) void worker?.terminate()
  else if (worker) idle.push(worker)
  const next = waiting.shift()
  if (next) next.start()
  else busy -= 1
}

function run(worker: Worker, source: string, timeoutMs: number, signal: AbortSignal | undefined): Promise<WorkerReply> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      release(worker, false)
      reject(signal.reason)
      return
    }
    const settle = (recycle: boolean) => {
      clearTimeout(timer)
      signal?.removeEventListener("abort", onAbort)
      worker.off("message", onMessage).off("error", onError).off("exit", onExit)
      release(worker, recycle)
    }
    const onAbort = () => {
      settle(true)
      reject(signal?.reason)
    }
    const onMessage = (message: { reply: WorkerReply; recycle: boolean }) => {
      settle(message.recycle)
      resolve(message.reply)
    }
    const onError = (error: Error) => {
      settle(true)
      reject(new ConfigError(`config could not be evaluated: ${error.message}`, "", 1))
    }
    const onExit = (code: number) => {
      settle(true)
      reject(new ConfigError(`config could not be evaluated: worker exited with code ${code}`, "", 1))
    }
    const timer = setTimeout(() => {
      settle(true)
      reject(new ConfigError(`config took longer than ${timeoutMs} ms to evaluate`, "", 1))
    }, timeoutMs)
    worker.on("message", onMessage).on("error", onError).on("exit", onExit)
    signal?.addEventListener("abort", onAbort, { once: true })
    try {
      worker.postMessage(source)
    } catch (error) {
      settle(true)
      reject(error)
    }
  })
}

function decode(wire: Wire): ConfigValue {
  if (!Array.isArray(wire)) return wire
  switch (wire[0]) {
    case "a":
      return wire[1].map(decode)
    case "f":
      return new FunctionMarker(wire[1], wire[2])
    case "p":
      return new PluginCall(wire[1], decode(wire[2]))
    case "o": {
      const out: Record<string, ConfigValue> = Object.create(null)
      for (const [key, child] of wire[1]) out[key] = decode(child)
      return out
    }
  }
}
