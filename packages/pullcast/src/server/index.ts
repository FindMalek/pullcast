import { randomBytes } from "node:crypto"
import { existsSync, mkdirSync } from "node:fs"
import type { Server } from "node:http"
import type { AddressInfo } from "node:net"
import { join } from "node:path"
import type { DatabaseSync } from "node:sqlite"
import { serve as listen, type ServerType } from "@hono/node-server"
import type { GitHubClient } from "../github/client.ts"
import type { ProviderAdapter } from "../providers/index.ts"
import { createGitHubApp, type GitHubApp } from "../github/index.ts"
import { mountAction } from "./action.ts"
import { mountAdmin, parseAdmins } from "./admin.ts"
import { createApp } from "./app.ts"
import { openDatabase } from "./db.ts"
import { createJobStore, type JobStore } from "./jobs.ts"
import { createLogger, type Logger } from "./log.ts"
import { createLogService, type LogService } from "./logs/service.ts"
import { createRunner, type JobHandler, type Runner } from "./runner.ts"
import { createSecretStore, hasEncryptedData, loadSecretKey, type SecretStore } from "./secrets.ts"
import { checkRepo, readSettings, recordRefused } from "./settings.ts"
import { ensureSetupToken, instanceId, isConfigured, mountSetup, readAppConfig, removeSetupToken } from "./setup.ts"
import { parsePublicUrl, requestOrigin } from "./web.ts"

export { createApp } from "./app.ts"
export { openDatabase } from "./db.ts"
export { createJobStore, type Job, type JobStore } from "./jobs.ts"
export { createLogger, type Logger } from "./log.ts"
export { createLogService, LOG_LIMITS, type LogService } from "./logs/service.ts"
export { createRunner, type JobHandler, type Runner } from "./runner.ts"
export { createSecretStore, hasEncryptedData, loadSecretKey, type SecretStore } from "./secrets.ts"
export {
  type Allowlist,
  isRepoAllowed,
  type RepoRef,
  readSettings,
  repoScope,
  repoSecret,
  type Settings,
} from "./settings.ts"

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
  /** The orchestrator's installation clients; log links then recheck the repo's visibility on GitHub. */
  github?: (installationId: number, signal: AbortSignal) => GitHubClient
  fetch?: typeof fetch
  /** How long close() lets in-flight requests finish before dropping their connections. */
  closeTimeoutMs?: number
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

const CLOSE_TIMEOUT_MS = 8_000
const IDLE_SWEEP_MS = 100

function openDataDir(dataDir: string): DatabaseSync {
  try {
    mkdirSync(dataDir, { recursive: true, mode: 0o700 })
    return openDatabase(join(dataDir, "pullcast.db"))
  } catch (error) {
    throw dataDirError(error, dataDir)
  }
}

const SQLITE_READONLY = 8
const SQLITE_CANTOPEN = 14

/** What to tell the operator when the data directory or its database can't be opened for writing. */
export function dataDirError(error: unknown, dataDir: string): unknown {
  const { code, errcode } = error as NodeJS.ErrnoException & { errcode?: unknown }
  const message = error instanceof Error ? error.message : ""
  const sqlite = code === "ERR_SQLITE_ERROR" && typeof errcode === "number" ? errcode & 0xff : undefined
  if (code === "EROFS") {
    return new Error(
      `the data directory ${dataDir} is on a read-only filesystem (EROFS). Mount a writable volume there; with a read-only root filesystem, /data must still be a volume.`,
    )
  }
  if (sqlite === SQLITE_CANTOPEN) {
    return new Error(
      `cannot open ${join(dataDir, "pullcast.db")} (${message}). Check that the directory exists and is on a local filesystem SQLite can lock.`,
    )
  }
  if (code !== "EACCES" && code !== "EPERM" && sqlite !== SQLITE_READONLY) return error
  const uid = process.getuid?.()
  return new Error(
    `cannot write to the data directory ${dataDir} (${sqlite === SQLITE_READONLY ? message : code}). The server runs as uid ${uid ?? "?"}; make the directory and pullcast.db writable by it (the image runs as uid 1000: chown -R 1000:1000 on a bind mount, or use a named volume).`,
  )
}

export interface RunningServer {
  address: AddressInfo
  close(): Promise<void>
}

export async function startServer(options: ServeOptions): Promise<RunningServer> {
  const env = options.env ?? process.env
  const log = options.log ?? createLogger()
  const envPublicUrl = parsePublicUrl(env.PULLCAST_PUBLIC_URL)
  const doFetch = options.fetch ?? fetch
  const db = openDataDir(options.dataDir)
  let server: ServerType | undefined
  let runner: Runner | undefined
  let logs: LogService | undefined
  try {
    const { key, source } = loadSecretKey(env, options.dataDir, !hasEncryptedData(db))
    if (source === "generated") log.warn("generated a new secret key file; back it up", { dataDir: options.dataDir })
    let secrets: SecretStore
    try {
      secrets = createSecretStore(db, key)
    } catch (error) {
      const keyFile = join(options.dataDir, "secret.key")
      if (source === "env" && existsSync(keyFile)) {
        throw new Error(
          `PULLCAST_SECRET_KEY does not match the key this database was encrypted with, and ${keyFile} exists: the data was probably encrypted with that file's key. Unset PULLCAST_SECRET_KEY or set it to the file's contents.`,
        )
      }
      throw error
    }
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
      ...(options.github ? { github: options.github } : {}),
    })
    const handler = options.handler ?? options.createHandler?.({ db, jobs, log, logs })
    runner = handler ? createRunner({ jobs, handler, log }) : undefined

    const admins = parseAdmins(env.PULLCAST_ADMINS)
    if (admins.logins.size > 0) {
      log.warn(
        "PULLCAST_ADMINS lists logins; a login can be renamed and re-registered by someone else, so prefer numeric user ids",
        { logins: [...admins.logins] },
      )
    }
    if (!envPublicUrl) log.warn("PULLCAST_PUBLIC_URL is not set; setup and sign-in need it")

    let github: { key: string; app: GitHubApp } | undefined
    const githubApp = (): GitHubApp | undefined => {
      const config = readAppConfig(secrets)
      if (!config) return undefined
      const key = `${config.id}:${config.privateKey}`
      if (github?.key !== key) {
        github = { key, app: createGitHubApp({ appId: config.id, privateKey: config.privateKey, fetch: doFetch }) }
      }
      return github.app
    }

    let setupToken: string | undefined
    if (isConfigured(secrets)) removeSetupToken(options.dataDir)
    else setupToken = ensureSetupToken(options.dataDir)

    const app = createApp({
      db,
      jobs,
      log,
      webhookSecret: () => secrets.get("app", "webhook_secret") ?? (env.PULLCAST_WEBHOOK_SECRET || undefined),
      onEnqueue: () => runner?.wake(),
      mount: (hono) => logs?.mount(hono),
      isRepoAllowed: (repo) => checkRepo(db, readSettings(secrets).allow, repo),
      onRefused: (_event, repos, delivery) => recordRefused(db, repos, delivery),
      publicOrigin: (request) => envPublicUrl ?? readAppConfig(secrets)?.publicUrl ?? requestOrigin(request),
      routes: (routes) => {
        mountSetup(routes, {
          db,
          secrets,
          log,
          dataDir: options.dataDir,
          envPublicUrl,
          token: () => setupToken,
          onConfigured: () => {
            setupToken = undefined
          },
          fetch: doFetch,
        })
        mountAction(routes, {
          db,
          audience: () => `pullcast:${instanceId(secrets)}`,
          github: (installationId) => githubApp()?.installation(installationId),
        })
        mountAdmin(routes, {
          db,
          secrets,
          log,
          envPublicUrl,
          admins,
          fetch: doFetch,
        })
      },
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
    if (setupToken) {
      log.warn(`setup required: open ${envPublicUrl ?? ""}/setup?token=${setupToken} to create the GitHub App`)
    }

    if (runner) runner.start()
    else log.warn("no job handler installed; webhook jobs stay queued")
    const started = runner

    return {
      address,
      async close() {
        const http = server as Server | undefined
        const closed = new Promise<void>((resolve) => (http ? http.close(() => resolve()) : resolve()))
        http?.closeIdleConnections()
        // A request that finishes during the grace period leaves a keep-alive socket idle; close those as they appear.
        const sweep = setInterval(() => http?.closeIdleConnections(), IDLE_SWEEP_MS).unref()
        const hardClose = setTimeout(() => {
          log.warn("closing connections still open after the shutdown grace period")
          http?.closeAllConnections()
        }, options.closeTimeoutMs ?? CLOSE_TIMEOUT_MS)
        try {
          await started?.stop()
          logs?.close()
          await closed
        } finally {
          clearTimeout(hardClose)
          clearInterval(sweep)
          db.close()
        }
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
