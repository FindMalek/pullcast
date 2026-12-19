import { mkdirSync } from "node:fs"
import type { AddressInfo } from "node:net"
import { join } from "node:path"
import type { DatabaseSync } from "node:sqlite"
import { serve as listen, type ServerType } from "@hono/node-server"
import { createApp } from "./app.ts"
import { openDatabase } from "./db.ts"
import { createJobStore, type JobStore } from "./jobs.ts"
import { createLogger, type Logger } from "./log.ts"
import { createPruner } from "./prune.ts"
import { createRunner, type JobHandler, type Runner } from "./runner.ts"
import { createSecretStore, hasEncryptedData, loadSecretKey } from "./secrets.ts"

export { createApp } from "./app.ts"
export { openDatabase } from "./db.ts"
export { createJobStore, type Job, type JobStore } from "./jobs.ts"
export { createLogger, type Logger } from "./log.ts"
export { createPruner, PRUNE_JOB, type Pruner } from "./prune.ts"
export { createRunner, type JobHandler, type Runner } from "./runner.ts"
export { createSecretStore, hasEncryptedData, loadSecretKey, type SecretStore } from "./secrets.ts"

export interface ServeOptions {
  dataDir: string
  port: number
  hostname?: string
  env?: NodeJS.ProcessEnv
  log?: Logger
  handler?: JobHandler
  /** Builds the handler once the database and job store exist, e.g. the orchestrator. */
  createHandler?: (deps: { db: DatabaseSync; jobs: JobStore; log: Logger }) => JobHandler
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
  let runner: Runner | undefined
  try {
    const { key, source } = loadSecretKey(env, options.dataDir, !hasEncryptedData(db))
    if (source === "generated") log.warn("generated a new secret key file; back it up", { dataDir: options.dataDir })
    const secrets = createSecretStore(db, key)
    const jobs = createJobStore(db)
    const handler = options.handler ?? options.createHandler?.({ db, jobs, log })
    const pruner = createPruner({ db, jobs, log })
    if (handler) pruner.schedule(Date.now())
    runner = handler ? createRunner({ jobs, handler: pruner.wrap(handler), log }) : undefined
    const app = createApp({
      db,
      jobs,
      log,
      webhookSecret: () => secrets.get("app", "webhook_secret") ?? env.PULLCAST_WEBHOOK_SECRET,
      onEnqueue: () => runner?.wake(),
    })

    const address = await new Promise<AddressInfo>((resolve, reject) => {
      server = listen(
        {
          fetch: app.fetch,
          port: options.port,
          hostname: options.hostname ?? "0.0.0.0",
          serverOptions: { headersTimeout: 10_000, requestTimeout: 30_000 },
        },
        resolve,
      )
      server.once("error", reject)
    })
    log.info("pullcast server listening", { address: address.address, port: address.port })

    if (runner) runner.start()
    else log.warn("no job handler installed; webhook jobs stay queued")
    const started = runner

    return {
      address,
      async close() {
        await started?.stop()
        await new Promise<void>((resolve) => server?.close(() => resolve()) ?? resolve())
        db.close()
      },
    }
  } catch (error) {
    await runner?.stop()
    server?.close()
    db.close()
    throw error
  }
}
