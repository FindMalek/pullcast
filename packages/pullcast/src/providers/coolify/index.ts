import { setTimeout as sleep } from "node:timers/promises"
import { BusyError, HostConflictError, NotFoundError, ProviderError, RateLimitedError } from "../errors.ts"
import {
  type AppRef,
  type AppSpec,
  appName,
  type DeployRef,
  type DeployState,
  type DeployStatus,
  type InstanceTag,
  type ProviderAdapter,
  parseAppName,
  type SourceRef,
  TERMINAL_STATES,
} from "../types.ts"
import { CoolifyClient, CoolifyHttpError } from "./client.ts"
import { type AppTarget, appFields, checkEnv, checkSha, createBody, envBody } from "./requests.ts"

export { COOLIFY_CONTAINER_NAME_LENGTH, COOLIFY_NAME_MAX } from "./requests.ts"

export interface CoolifyOptions {
  url: string
  /** Needs `read`, `write`, `deploy` and `read:sensitive` (build logs and failure reasons are hidden without it). */
  token: string
  projectUuid: string
  serverUuid: string
  environmentName: string
  destinationUuid?: string
  /** The GitHub App Coolify clones with, as registered in Coolify (Sources). */
  githubAppUuid: string
  scheme?: "http" | "https"
  pollMs?: number
  /** How long `teardown` waits for a running build before giving up. */
  teardownTimeoutMs?: number
  fetch?: typeof fetch
  rateLimitRetries?: number
}

interface CoolifyApp {
  uuid: string
  name: string
  fqdn?: string | null
}

interface CoolifyDeployment {
  id?: number
  deployment_uuid: string
  server_id?: number | string
  status: string
  commit?: string | null
  /** A JSON array of entries, only with a `read:sensitive` token. */
  logs?: string | null
}

interface LogEntry {
  output?: string
  type?: string
  hidden?: boolean
}

const ACTIVE = new Set(["queued", "in_progress"])

const STATES: Record<string, DeployState> = {
  queued: "queued",
  in_progress: "building",
  finished: "ready",
  failed: "failed",
  "cancelled-by-user": "canceled",
  skipped: "canceled",
}

const hostOf = (fqdn: string | null | undefined): string[] =>
  (fqdn ?? "")
    .split(",")
    .map((url) => url.trim())
    .filter(Boolean)
    .map((url) => {
      try {
        return new URL(url).hostname
      } catch {
        return url
      }
    })

function parseLogs(raw: string | null | undefined): LogEntry[] | undefined {
  if (raw === undefined) return undefined
  if (!raw) return []
  try {
    const parsed = JSON.parse(raw) as unknown
    return Array.isArray(parsed) ? (parsed as LogEntry[]) : []
  } catch {
    return []
  }
}

const visibleLines = (entries: LogEntry[]): string[] =>
  entries.filter((e) => !e.hidden && typeof e.output === "string").flatMap((e) => e.output!.split("\n"))

/**
 * Coolify v4 adapter. Apps build from git through Coolify's GitHub App: `deploy` pins `git_commit_sha`, then queues a
 * deployment, which records that commit, so a later deploy never changes what an earlier one builds. Coolify runs one
 * deployment per app at a time and `concurrent_builds` per server; the rest wait in its database-backed queue.
 */
export class CoolifyProvider implements ProviderAdapter {
  readonly name = "coolify"
  readonly capabilities = {
    pinCommit: true,
    cancelQueued: true,
    // The API also cancels a started build, but it may stop one mid-rollout; not claimed until checked live.
    cancelRunning: false,
    logStream: "poll",
    compose: false,
  } as const

  private readonly client: CoolifyClient
  private readonly target: AppTarget
  private readonly pollMs: number
  private readonly teardownTimeoutMs: number
  private readonly locks = new Map<string, Promise<unknown>>()

  constructor(options: CoolifyOptions) {
    this.client = new CoolifyClient(options)
    this.target = {
      projectUuid: options.projectUuid,
      serverUuid: options.serverUuid,
      environmentName: options.environmentName,
      githubAppUuid: options.githubAppUuid,
      scheme: options.scheme ?? "https",
      ...(options.destinationUuid ? { destinationUuid: options.destinationUuid } : {}),
    }
    this.pollMs = options.pollMs ?? 3_000
    this.teardownTimeoutMs = options.teardownTimeoutMs ?? 30 * 60_000
  }

  /** Serializes calls for one app name, so two concurrent ensureApp calls create one app. */
  private async locked<T>(key: string, work: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(key) ?? Promise.resolve()
    const next = previous.catch(() => {}).then(work)
    this.locks.set(key, next)
    try {
      return await next
    } finally {
      if (this.locks.get(key) === next) this.locks.delete(key)
    }
  }

  private apps(signal?: AbortSignal): Promise<CoolifyApp[]> {
    return this.client.request<CoolifyApp[]>("GET", "applications", { signal })
  }

  async ensureApp(spec: AppSpec, signal?: AbortSignal): Promise<AppRef> {
    const name = appName(spec, spec)
    checkEnv(spec.env)
    const fields = appFields(spec, name, this.target)
    return this.locked(name, async () => {
      const apps = await this.apps(signal)
      const clash = apps.find((a) => a.name !== name && hostOf(a.fqdn).includes(spec.host))
      if (clash) throw new HostConflictError(spec.host, clash.name)
      let uuid = apps.find((a) => a.name === name)?.uuid
      try {
        if (uuid) {
          await this.client.request("PATCH", `applications/${uuid}`, { body: fields, signal })
        } else {
          const created = await this.client.request<{ uuid: string }>("POST", "applications/private-github-app", {
            body: createBody(spec, name, this.target),
            signal,
          })
          uuid = created.uuid
        }
      } catch (error) {
        if (error instanceof CoolifyHttpError && error.status === 409) {
          throw new HostConflictError(spec.host, error.conflicts[0]?.resource_name ?? "another resource")
        }
        throw error
      }
      await this.syncEnv(uuid, spec, signal)
      const { instance, repoId, pr, app } = spec
      return { instance, repoId, pr, app, id: uuid, name }
    })
  }

  /** The bulk endpoint only upserts, so keys the spec dropped are deleted one by one. */
  private async syncEnv(uuid: string, spec: AppSpec, signal?: AbortSignal): Promise<void> {
    if (Object.keys(spec.env).length > 0) {
      await this.client.request("PATCH", `applications/${uuid}/envs/bulk`, { body: envBody(spec.env), signal })
    }
    const current = await this.client.request<{ uuid: string; key: string; is_preview?: boolean }[]>(
      "GET",
      `applications/${uuid}/envs`,
      { signal },
    )
    for (const env of current) {
      if (env.is_preview || env.key in spec.env) continue
      await this.client.request("DELETE", `applications/${uuid}/envs/${env.uuid}`, { signal }).catch((error) => {
        if (!(error instanceof NotFoundError)) throw error
      })
    }
  }

  /** The commit is app state until the deployment records it, so deploys of one app run one at a time here. */
  async deploy(ref: AppRef, source: SourceRef, signal?: AbortSignal): Promise<DeployRef> {
    checkSha(source.sha)
    return this.locked(`deploy:${ref.id}`, () => this.queue(ref, source, signal))
  }

  private async queue(ref: AppRef, source: SourceRef, signal?: AbortSignal): Promise<DeployRef> {
    await this.client.request("PATCH", `applications/${ref.id}`, { body: { git_commit_sha: source.sha }, signal })
    let answer: { deployments?: { message?: string; deployment_uuid?: string }[] }
    try {
      answer = await this.client.request("POST", "deploy", {
        query: { uuid: ref.id, force: false },
        signal,
        noRetry: true,
      })
    } catch (error) {
      if (error instanceof RateLimitedError && /queue is full/i.test(error.message)) {
        throw new BusyError(`coolify deployment queue is full: ${error.message}`)
      }
      throw error
    }
    const entry = answer.deployments?.[0]
    if (!entry?.deployment_uuid) throw new ProviderError(`coolify did not queue a deployment: ${entry?.message ?? ""}`)
    return { app: ref, sha: source.sha, id: entry.deployment_uuid, submittedAt: Date.now() }
  }

  private async deployment(ref: DeployRef, signal?: AbortSignal): Promise<CoolifyDeployment | undefined> {
    if (!ref.id) return undefined
    try {
      return await this.client.request<CoolifyDeployment>("GET", `deployments/${ref.id}`, { signal })
    } catch (error) {
      if (error instanceof NotFoundError) return undefined
      throw error
    }
  }

  async status(ref: DeployRef, signal?: AbortSignal): Promise<DeployStatus> {
    const row = await this.deployment(ref, signal)
    // Deleted with its app, or pruned: nothing says what happened to it.
    if (!row) return { state: "lost" }
    const state = STATES[row.status] ?? "lost"
    const status: DeployStatus = { state, id: row.deployment_uuid, ...(row.commit ? { sha: row.commit } : {}) }
    if (state === "queued") status.ahead = await this.ahead(row, signal)
    if (state === "failed") {
      const reason = visibleLines((parseLogs(row.logs) ?? []).filter((e) => e.type === "stderr"))
        .filter((line) => line.trim())
        .at(-1)
      if (reason) status.error = reason.slice(0, 500)
    }
    return status
  }

  /** Active deployments queued earlier on the same server; others' apps can be hidden from the token, so a lower bound. */
  private async ahead(row: CoolifyDeployment, signal?: AbortSignal): Promise<number> {
    const active = await this.client.request<CoolifyDeployment[]>("GET", "deployments", { signal })
    return active.filter(
      (d) =>
        d.deployment_uuid !== row.deployment_uuid &&
        String(d.server_id) === String(row.server_id) &&
        (d.id ?? 0) < (row.id ?? 0),
    ).length
  }

  /**
   * Coolify's cancel takes queued and started builds alike, so a build that starts between the read and the cancel is
   * stopped too; there is no queued-only call to close that gap.
   */
  async cancel(ref: DeployRef, signal?: AbortSignal): Promise<void> {
    const row = await this.deployment(ref, signal)
    if (!row || !ACTIVE.has(row.status)) return
    if (row.status === "in_progress") throw new ProviderError("coolify: a started build is not cancelled")
    try {
      await this.client.request("POST", `deployments/${row.deployment_uuid}/cancel`, { signal })
    } catch (error) {
      // 400: it ended between the read and the cancel.
      if (!(error instanceof CoolifyHttpError && error.status === 400) && !(error instanceof NotFoundError)) throw error
    }
  }

  async *streamLogs(ref: DeployRef, signal: AbortSignal): AsyncIterable<string> {
    let seen = 0
    while (!signal.aborted) {
      let row: CoolifyDeployment | undefined
      try {
        row = await this.deployment(ref, signal)
      } catch (error) {
        if (signal.aborted) return
        throw error
      }
      if (!row) return
      const entries = parseLogs(row.logs)
      if (entries === undefined)
        throw new ProviderError("coolify hides build logs from this token (needs read:sensitive)")
      const lines = visibleLines(entries)
      for (const line of lines.slice(seen)) yield line
      seen = Math.max(seen, lines.length)
      if (TERMINAL_STATES.has(STATES[row.status] ?? "lost")) return
      try {
        await sleep(this.pollMs, undefined, { signal })
      } catch {
        return
      }
    }
  }

  async list(owner: InstanceTag, signal?: AbortSignal): Promise<AppRef[]> {
    const refs: AppRef[] = []
    for (const app of await this.apps(signal)) {
      const key = parseAppName(app.name)
      if (key && key.instance === owner.instance) refs.push({ ...key, id: app.uuid, name: app.name })
    }
    return refs
  }

  /**
   * Drops the app's queued builds, waits for a started one to end (deleting under it would let it finish into an
   * orphan container), deletes the app with its volumes and images, then checks the API no longer returns it.
   */
  async teardown(ref: AppRef, signal?: AbortSignal): Promise<void> {
    const deadline = Date.now() + this.teardownTimeoutMs
    while (true) {
      let page: { deployments?: CoolifyDeployment[] }
      try {
        page = await this.client.request("GET", `deployments/applications/${ref.id}`, {
          query: { take: 100 },
          signal,
        })
      } catch (error) {
        if (error instanceof NotFoundError) return
        throw error
      }
      const active = (page.deployments ?? []).filter((d) => ACTIVE.has(d.status))
      for (const d of active.filter((d) => d.status === "queued")) {
        await this.client.request("POST", `deployments/${d.deployment_uuid}/cancel`, { signal }).catch((error) => {
          if (!(error instanceof CoolifyHttpError && error.status === 400) && !(error instanceof NotFoundError)) {
            throw error
          }
        })
      }
      if (!active.some((d) => d.status === "in_progress")) break
      if (Date.now() > deadline) {
        throw new ProviderError(`coolify: a build of ${ref.name} is still running; teardown gave up`)
      }
      await sleep(this.pollMs, undefined, signal ? { signal } : {})
    }
    try {
      await this.client.request("DELETE", `applications/${ref.id}`, {
        query: {
          delete_configurations: true,
          delete_volumes: true,
          docker_cleanup: true,
          delete_connected_networks: true,
        },
        signal,
      })
    } catch (error) {
      if (error instanceof NotFoundError) return
      throw error
    }
    try {
      await this.client.request("GET", `applications/${ref.id}`, { signal })
    } catch (error) {
      if (error instanceof NotFoundError) return
      throw error
    }
    throw new ProviderError(`coolify still returns ${ref.name} after deleting it`)
  }
}
