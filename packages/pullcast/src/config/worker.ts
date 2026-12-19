import { parentPort } from "node:worker_threads"
import { ConfigError, encode, evaluateConfigSync, LIMITS, type WorkerReply } from "./walk.ts"

// stripTypeScriptTypes is still experimental and warns on first use
process.removeAllListeners("warning")

parentPort?.on("message", (source: string) => {
  let reply: WorkerReply
  let recycle = false
  try {
    const value = encode(evaluateConfigSync(source))
    if (JSON.stringify(value).length > LIMITS.wireChars) throw new ConfigError("config is too large", "", 1)
    reply = { value }
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error
    reply = { error: { reason: error.reason, path: error.path, line: error.line } }
    // a failed strip can leave its wasm instance broken for every later call
    recycle = error.cause !== undefined
  }
  parentPort?.postMessage({ reply, recycle })
})
