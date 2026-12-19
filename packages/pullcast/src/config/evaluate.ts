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

const idle: Worker[] = []
const waiting: { start: () => void }[] = []
let busy = 0

export interface EvaluateOptions {
  /** How long one config may run once a worker picks it up. */
  timeoutMs?: number
  /** How long a config may wait for a free worker. */
  queueTimeoutMs?: number
}

export async function evaluateConfig(source: string, options: EvaluateOptions = {}): Promise<ConfigValue> {
  if (Buffer.byteLength(source) > LIMITS.sourceBytes) throw new ConfigError("config is larger than 256 KB", "", 1)
  await acquire(options.queueTimeoutMs ?? 60_000)
  let worker: Worker
  try {
    worker = idle.pop() ?? spawn()
  } catch (error) {
    release(undefined, true)
    throw error
  }
  const reply = await run(worker, source, options.timeoutMs ?? 2000)
  if ("error" in reply) throw new ConfigError(reply.error.reason, reply.error.path, reply.error.line)
  return decode(reply.value)
}

function acquire(queueTimeoutMs: number): Promise<void> {
  if (busy < MAX_WORKERS) {
    busy += 1
    return Promise.resolve()
  }
  if (waiting.length >= MAX_WAITING) {
    return Promise.reject(new ConfigError("config evaluator is busy, try again later", "", 1))
  }
  return new Promise((resolve, reject) => {
    const waiter = {
      start: () => {
        clearTimeout(timer)
        resolve()
      },
    }
    const timer = setTimeout(() => {
      waiting.splice(waiting.indexOf(waiter), 1)
      reject(new ConfigError(`config waited longer than ${queueTimeoutMs} ms for the evaluator`, "", 1))
    }, queueTimeoutMs)
    waiting.push(waiter)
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

function run(worker: Worker, source: string, timeoutMs: number): Promise<WorkerReply> {
  return new Promise((resolve, reject) => {
    const settle = (recycle: boolean) => {
      clearTimeout(timer)
      worker.off("message", onMessage).off("error", onError).off("exit", onExit)
      release(worker, recycle)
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
