import { parentPort } from "node:worker_threads"
import { ConfigError, encode, evaluateConfigSync, type WorkerReply } from "./evaluate.ts"

parentPort?.on("message", (source: string) => {
  let reply: WorkerReply
  let recycle = false
  try {
    reply = { value: encode(evaluateConfigSync(source)) }
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error
    reply = { error: { reason: error.reason, path: error.path, line: error.line } }
    // a failed strip can leave its wasm instance broken for every later call
    recycle = error.cause !== undefined
  }
  parentPort?.postMessage({ reply, recycle })
})
