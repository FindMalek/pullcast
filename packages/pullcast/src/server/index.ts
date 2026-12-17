import { mkdirSync } from "node:fs"
import type { AddressInfo } from "node:net"
import { join } from "node:path"
import { serve as listen, type ServerType } from "@hono/node-server"
import { createApp } from "./app.ts"
import { openDatabase } from "./db.ts"
import { createJobStore } from "./jobs.ts"
import { createLogger, type Logger } from "./log.ts"
import { createRunner, type JobHandler } from "./runner.ts"
import { createSecretStore, loadSecretKey } from "./secrets.ts"

export { createApp } from "./app.ts"
export { openDatabase } from "./db.ts"
export { createJobStore, type Job, type JobStore } from "./jobs.ts"
export { createLogger, type Logger } from "./log.ts"
export { createRunner, type JobHandler, type Runner } from "./runner.ts"
export { createSecretStore, loadSecretKey, type SecretStore } from "./secrets.ts"

export interface ServeOptions {
  dataDir: string
  port: number
  hostname?: string
  env?: NodeJS.ProcessEnv
  log?: Logger
  handler?: JobHandler
}

export interface RunningServer {
  address: AddressInfo
  close(): Promise<void>
}

export async function startServer(options: ServeOptions): Promise<RunningServer> {
  const env = options.env ?? process.env
  const log = options.log ?? createLogger()
  mkdirSync(options.dataDir, { recursive: true, mode: 0o700 })

  const db = openDatabase(join(options.dataDir, "pullcast.db"))
  let server: ServerType | undefined
  try {
    const { key, source } = loadSecretKey(env, options.dataDir)
    if (source === "generated") log.warn("generated a new secret key file; back it up", { dataDir: options.dataDir })
    const secrets = createSecretStore(db, key)
    const jobs = createJobStore(db)
    const runner = options.handler ? createRunner({ jobs, handler: options.handler, log }) : undefined
    const app = createApp({
      db,
      jobs,
      log,
      webhookSecret: () => secrets.get("app", "webhook_secret") ?? env.PULLCAST_WEBHOOK_SECRET,
      onEnqueue: () => runner?.wake(),
    })

    if (runner) runner.start()
    else log.warn("no job handler installed; webhook jobs stay queued")

    const address = await new Promise<AddressInfo>((resolve, reject) => {
      server = listen({ fetch: app.fetch, port: options.port, hostname: options.hostname ?? "0.0.0.0" }, resolve)
      server.once("error", reject)
    })
    log.info("pullcast server listening", { address: address.address, port: address.port })

    return {
      address,
      async close() {
        await runner?.stop()
        await new Promise<void>((resolve) => server?.close(() => resolve()) ?? resolve())
        db.close()
      },
    }
  } catch (error) {
    server?.close()
    db.close()
    throw error
  }
}
