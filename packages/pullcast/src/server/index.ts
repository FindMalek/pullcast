import { randomBytes } from "node:crypto"
import { mkdirSync } from "node:fs"
import type { AddressInfo } from "node:net"
import { join } from "node:path"
import type { DatabaseSync } from "node:sqlite"
import { serve as listen, type ServerType } from "@hono/node-server"
import type { ProviderAdapter } from "../providers/index.ts"
import { createApp } from "./app.ts"
import { openDatabase } from "./db.ts"
import { createJobStore, type JobStore } from "./jobs.ts"
import { createLogger, type Logger } from "./log.ts"
import { createLogService, type LogService } from "./logs/service.ts"
import { createRunner, type JobHandler, type Runner } from "./runner.ts"
import { createSecretStore, hasEncryptedData, loadSecretKey, type SecretStore } from "./secrets.ts"

export { createApp } from "./app.ts"
export { openDatabase } from "./db.ts"
export { createJobStore, type Job, type JobStore } from "./jobs.ts"
export { createLogger, type Logger } from "./log.ts"
export { createLogService, LOG_LIMITS, type LogService } from "./logs/service.ts"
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
  createHandler?: (deps: { db: DatabaseSync; jobs: JobStore; log: Logger; logs: LogService }) => JobHandler
  /** The provider adapter behind a connection name, for log streaming. */
  logAdapter?: (connection: string) => ProviderAdapter | undefined
}

/** Server-wide secrets that must never show in a build log. */
const APP_SECRET_NAMES = ["webhook_secret", "private_key", "client_secret"]

function trustedProxies(value: string | undefined): number {
  if (value === undefined || value === "") return 0
  const count = Number(value)
  if (!Number.isInteger(count) || count < 0 || count > 10) {
    throw new Error("PULLCAST_TRUSTED_PROXIES must be a whole number of proxies from 0 to 10")
  }
  return count
}

/** The log link key lives in the secret store, so rotating the store key rotates nothing else. */
function logLinkKey(secrets: SecretStore): Buffer {
  const stored = secrets.get("app", "log_link_key")
  if (stored) return Buffer.from(stored, "base64")
  const key = randomBytes(32)
  secrets.set("app", "log_link_key", key.toString("base64"))
  return key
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
  let logs: LogService | undefined
  try {
    const { key, source } = loadSecretKey(env, options.dataDir, !hasEncryptedData(db))
    if (source === "generated") log.warn("generated a new secret key file; back it up", { dataDir: options.dataDir })
    const secrets = createSecretStore(db, key)
    const jobs = createJobStore(db)
    logs = createLogService({
      db,
      key: logLinkKey(secrets),
      publicUrl: env.PULLCAST_PUBLIC_URL ?? "",
      trustedProxies: trustedProxies(env.PULLCAST_TRUSTED_PROXIES),
      adapter: (connection) => options.logAdapter?.(connection),
      secret: (repoId, name) => secrets.get(`repo:${repoId}`, name),
      globalSecrets: () =>
        [
          ...APP_SECRET_NAMES.map((name) => secrets.get("app", name)),
          secrets.get("provider:dokploy", "api_key"),
          env.PULLCAST_WEBHOOK_SECRET,
        ].filter((value) => value !== undefined),
      log,
    })
    const handler = options.handler ?? options.createHandler?.({ db, jobs, log, logs })
    runner = handler ? createRunner({ jobs, handler, log }) : undefined
    const app = createApp({
      db,
      jobs,
      log,
      webhookSecret: () => secrets.get("app", "webhook_secret") ?? env.PULLCAST_WEBHOOK_SECRET,
      onEnqueue: () => runner?.wake(),
      mount: (hono) => logs?.mount(hono),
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
        logs?.close()
        await new Promise<void>((resolve) => server?.close(() => resolve()) ?? resolve())
        db.close()
      },
    }
  } catch (error) {
    await runner?.stop()
    logs?.close()
    server?.close()
    db.close()
    throw error
  }
}
