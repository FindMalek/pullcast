import { setTimeout as sleep } from "node:timers/promises"
import { ArchiveTooLargeError, HostConflictError, NotFoundError, ProviderError } from "../errors.ts"
import {
  type AppRef,
  type AppSpec,
  appName,
  type DeployRef,
  type DeployStatus,
  type InstanceTag,
  type ProviderAdapter,
  parseAppName,
  type SourceRef,
  TERMINAL_STATES,
} from "../types.ts"
import { DokployClient, DokployHttpError } from "./client.ts"
import {
  appNameBase,
  buildTypeBody,
  DEFAULT_RAILPACK_VERSION,
  type DomainSettings,
  domainBody,
  environmentBody,
  updateBody,
} from "./requests.ts"

export { DokployClient, DokployHttpError } from "./client.ts"

/** Node's WebSocket (undici) takes headers; the DOM constructor type does not say so. */
export type WebSocketWithHeaders = new (url: URL, init: { headers: Record<string, string> }) => WebSocket

export interface DokployOptions {
  /** Base URL of the Dokploy panel. Call it from the same box or LAN: its proxy cuts uploads at about 60 s. */
  url: string
  /** An owner or admin key: `deployment.queueList` needs one. */
  apiKey: string
  /** The project this Pullcast instance owns; `list` reads every environment in it. */
  projectId: string
  /** Where new apps are created. */
  environmentId: string
  serverId?: string
  fetch?: typeof fetch
  WebSocket?: WebSocketWithHeaders
  railpackVersion?: string
  domain?: Partial<DomainSettings>
  /** Dokploy buffers the whole upload in memory. */
  maxArchiveBytes?: number
  uploadTimeoutMs?: number
  pollMs?: number
  /** How long streamLogs waits for the socket's first bytes once the build is over before reading the log file instead. */
  logGraceMs?: number
  teardownTimeoutMs?: number
}

interface DokployDomain {
  domainId: string
  host: string
  port?: number | null
  https?: boolean
  certificateType?: string
}

interface DokployApp {
  applicationId: string
  name: string
  appName?: string
  domains?: DokployDomain[]
}

interface DokployCompose {
  composeId: string
  name: string
  domains?: DokployDomain[]
}

interface DokployProject {
  projectId: string
  environments?: Array<{ applications?: DokployApp[]; compose?: DokployCompose[] }>
}

interface DeploymentRow {
  deploymentId: string
  status: string
  createdAt: string
  logPath?: string | null
  errorMessage?: string | null
}

interface QueueJob {
  id: string | number
  state: string
  timestamp?: number | string
  data?: { applicationId?: string }
}

interface Inspection {
  status: DeployStatus
  row?: DeploymentRow
}

const time = (value: unknown): number =>
  typeof value === "number" ? value : typeof value === "string" ? Date.parse(value) : Number.NaN

const goneIsEmpty = <T>(work: Promise<T[]>): Promise<T[]> =>
  work.catch((error) => {
    if (error instanceof NotFoundError) return []
    throw error
  })

function rowStatus(row: DeploymentRow): DeployStatus {
  const id = row.deploymentId
  switch (row.status) {
    case "done":
      return { state: "ready", id }
    case "error":
      return { state: "failed", id, ...(row.errorMessage ? { error: row.errorMessage } : {}) }
    case "cancelled":
    case "canceled":
      return { state: "canceled", id }
    default:
      return { state: "building", id }
  }
}

/** Splits socket chunks into lines; a line cut across two chunks is held until its end arrives. */
class LineBuffer {
  private rest = ""

  push(chunk: string): string[] {
    const parts = (this.rest + chunk).split(/\r?\n/)
    this.rest = parts.pop() ?? ""
    return parts
  }

  flush(): string[] {
    const rest = this.rest
    this.rest = ""
    return rest ? [rest] : []
  }
}

/**
 * Dokploy v0.31 over its REST API. Builds go in as zip uploads to the app's drop source, so the exact
 * commit is built. `ready` from `status` only means Dokploy issued the Swarm update: Dokploy reports
 * `done` before the new container listens and also for a build that crashes on boot, so the
 * orchestrator must gate Ready on its own probe of the preview host.
 */
export class DokployProvider implements ProviderAdapter {
  readonly name = "dokploy"
  /** Only queued builds can be cancelled; Dokploy has no way to stop a running drop build. */
  readonly capabilities = { pinCommit: true, cancel: true, logStream: "stream", compose: false } as const

  readonly client: DokployClient
  private readonly options: DokployOptions
  private readonly pollMs: number
  private readonly maxArchiveBytes: number
  private readonly domain: DomainSettings
  /** Jobs this process removed from the queue; after a restart they read as `lost`. */
  private readonly canceled = new Set<string>()

  constructor(options: DokployOptions) {
    this.options = options
    this.client = new DokployClient(options)
    this.pollMs = options.pollMs ?? 2000
    this.maxArchiveBytes = options.maxArchiveBytes ?? 200 * 1024 * 1024
    this.domain = { https: true, certificateType: "letsencrypt", ...options.domain }
  }

  async ensureApp(spec: AppSpec): Promise<AppRef> {
    const name = appName(spec, spec)
    if (spec.protect) throw new ProviderError("dokploy: basic auth (protect) is not supported yet")
    const railpackVersion = this.options.railpackVersion ?? DEFAULT_RAILPACK_VERSION
    const writes = (id: string): Array<[string, unknown]> => [
      ["application.saveBuildType", buildTypeBody(id, spec.build, railpackVersion)],
      ["application.saveEnvironment", environmentBody(id, spec)],
      ["application.update", updateBody(id, spec)],
    ]
    writes("")

    const owner = await this.hostOwner(spec.host, name)
    if (owner) throw new HostConflictError(spec.host, owner)

    const app = (await this.findByName(name)) ?? (await this.create(name))
    for (const [procedure, body] of writes(app.applicationId)) await this.client.post(procedure, body)
    await this.ensureDomain(app.applicationId, spec)
    return { instance: spec.instance, repoId: spec.repoId, pr: spec.pr, app: spec.app, id: app.applicationId, name }
  }

  async deploy(ref: AppRef, source: SourceRef): Promise<DeployRef> {
    if (source.archive.length > this.maxArchiveBytes)
      throw new ArchiveTooLargeError(source.archive.length, this.maxArchiveBytes)
    const startedAt = Date.now()
    const timeoutMs = this.options.uploadTimeoutMs ?? 60_000
    try {
      await this.client.upload(ref.id, source.archive, this.maxArchiveBytes, AbortSignal.timeout(timeoutMs))
    } catch (error) {
      const proxyCut = error instanceof DokployHttpError && (error.status === 502 || error.status === 504)
      if (proxyCut || (error instanceof Error && error.name === "TimeoutError"))
        throw new ProviderError(
          `dokploy: the ${source.archive.length} byte upload did not finish in ${timeoutMs / 1000} s; run Pullcast next to Dokploy or call its internal URL`,
          { cause: error },
        )
      throw error
    }
    // The job's enqueue time is on Dokploy's clock, the same one that stamps deployment rows.
    const job = (await this.queue())
      .filter((j) => j.data?.applicationId === ref.id)
      .sort((a, b) => time(b.timestamp) - time(a.timestamp))[0]
    const enqueuedAt = time(job?.timestamp)
    return { app: ref, sha: source.sha, submittedAt: Number.isNaN(enqueuedAt) ? startedAt : enqueuedAt }
  }

  async status(ref: DeployRef): Promise<DeployStatus> {
    if (this.canceled.has(jobKey(ref))) return { state: "canceled" }
    return (await this.inspect(ref)).status
  }

  async cancel(ref: DeployRef): Promise<void> {
    const before = (await this.inspect(ref)).status
    if (TERMINAL_STATES.has(before.state)) return
    if (before.state !== "queued") throw new ProviderError("dokploy cannot cancel a build that is already running")
    await this.client.post("application.cleanQueues", { applicationId: ref.app.id })
    const after = (await this.inspect(ref)).status
    if (after.state !== "lost") throw new ProviderError("dokploy started the build before it could be cancelled")
    this.canceled.add(jobKey(ref))
  }

  async *streamLogs(ref: DeployRef, signal: AbortSignal): AsyncIterable<string> {
    let row: DeploymentRow | undefined
    for (;;) {
      if (signal.aborted) return
      const seen = await this.inspect(ref)
      row = seen.row
      if (row) break
      if (TERMINAL_STATES.has(seen.status.state)) return
      if (!(await this.wait(this.pollMs, signal))) return
    }
    let yielded = 0
    if (row.logPath) {
      const socket = this.follow(ref, row.logPath, signal)
      for await (const line of socket.lines) {
        yielded += 1
        yield line
      }
      if (signal.aborted || socket.complete()) return
    }
    for await (const line of this.pollLogs(ref, row.deploymentId, yielded, signal)) yield line
  }

  async list(owner: InstanceTag): Promise<AppRef[]> {
    const refs: AppRef[] = []
    for (const app of await this.projectApps()) {
      const parsed = parseAppName(app.name)
      if (parsed?.instance === owner.instance) refs.push({ ...parsed, id: app.applicationId, name: app.name })
    }
    return refs
  }

  /** Never deletes under a queued or running build: Dokploy would drop the record and the build would still create an orphan Swarm service. */
  async teardown(ref: AppRef): Promise<void> {
    const deadline = Date.now() + (this.options.teardownTimeoutMs ?? 30 * 60_000)
    for (;;) {
      const rows = await goneIsEmpty(this.rows(ref.id))
      const queued = (await this.queue()).some((j) => j.data?.applicationId === ref.id)
      if (!queued && !rows.some((r) => r.status === "running")) break
      if (Date.now() > deadline) throw new ProviderError(`dokploy: ${ref.name} still has a build in flight`)
      await sleep(this.pollMs)
    }
    try {
      await this.client.post("application.delete", { applicationId: ref.id })
    } catch (error) {
      if (!(error instanceof NotFoundError)) throw error
    }
    try {
      await this.client.get("application.one", { applicationId: ref.id })
    } catch (error) {
      if (error instanceof NotFoundError) return
      throw error
    }
    throw new ProviderError(`dokploy still has ${ref.name} after deleting it`)
  }

  async snapshotContainers(ref: AppRef): Promise<string[]> {
    const app = await this.client.get<DokployApp>("application.one", { applicationId: ref.id })
    if (!app.appName) throw new ProviderError(`dokploy returned ${ref.name} without its appName`)
    const containers = await this.client.get<Array<{ containerId: string }>>("docker.getContainersByAppNameMatch", {
      appName: app.appName,
      serverId: this.options.serverId,
    })
    return containers.map((c) => c.containerId).sort()
  }

  private rows(applicationId: string): Promise<DeploymentRow[]> {
    return this.client.get<DeploymentRow[]>("deployment.all", { applicationId })
  }

  private async queue(): Promise<QueueJob[]> {
    const body = await this.client.get<QueueJob[] | { queue: QueueJob[] }>("deployment.queueList")
    return Array.isArray(body) ? body : (body?.queue ?? [])
  }

  /**
   * A row only appears when the job starts, so until then the job is read from the queue. Each upload is one job and
   * one row, so a deploy is the oldest row (or job) after its enqueue time: the newest would be a later deploy's.
   */
  private async inspect(ref: DeployRef): Promise<Inspection> {
    const pick = (rows: DeploymentRow[]): DeploymentRow | undefined =>
      ref.id
        ? rows.find((r) => r.deploymentId === ref.id)
        : rows
            .filter((r) => time(r.createdAt) >= ref.submittedAt)
            .sort((a, b) => time(a.createdAt) - time(b.createdAt))[0]
    const row = pick(await this.rows(ref.app.id))
    if (row) return { status: rowStatus(row), row }
    if (ref.id) return { status: { state: "lost", id: ref.id, error: "dokploy no longer has this deployment" } }

    const queue = await this.queue()
    const job = queue
      .filter((j) => j.data?.applicationId === ref.app.id && time(j.timestamp) >= ref.submittedAt)
      .sort((a, b) => time(a.timestamp) - time(b.timestamp))[0]
    if (job?.state === "active") return { status: { state: "building" } }
    if (job) {
      const ahead = queue.filter((j) => j !== job && time(j.timestamp) < time(job.timestamp)).length
      return { status: { state: "queued", ahead } }
    }
    // The job may have started and finished between the two reads.
    const late = pick(await this.rows(ref.app.id))
    if (late) return { status: rowStatus(late), row: late }
    return { status: { state: "lost", error: "dokploy dropped the job, likely restarted" } }
  }

  /** Resolves false when aborted. */
  private async wait(ms: number, signal: AbortSignal): Promise<boolean> {
    try {
      await sleep(ms, undefined, { signal })
      return true
    } catch {
      return false
    }
  }

  /**
   * Dokploy's socket sends the whole log so far, then tails it and never closes, so the build's end comes from polling.
   * A bad key opens the socket and closes it with no data; `complete` is false then and the log file is read instead.
   */
  private follow(ref: DeployRef, logPath: string, signal: AbortSignal) {
    const url = new URL("listen-deployment", this.client.base)
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:"
    url.searchParams.set("logPath", logPath)
    const WS = this.options.WebSocket ?? (globalThis.WebSocket as unknown as WebSocketWithHeaders)
    const socket = new WS(url, { headers: { "x-api-key": this.options.apiKey } })
    socket.binaryType = "arraybuffer"

    const decoder = new TextDecoder()
    const buffer = new LineBuffer()
    const pending: string[] = []
    let received = false
    let closed = false
    let ended = false
    let lastDataAt = Date.now()
    let wake: () => void = () => {}
    const notify = () => wake()
    socket.addEventListener("message", (event: MessageEvent) => {
      received = true
      lastDataAt = Date.now()
      const chunk = typeof event.data === "string" ? event.data : decoder.decode(event.data as ArrayBuffer)
      pending.push(...buffer.push(chunk))
      notify()
    })
    const onClose = () => {
      closed = true
      notify()
    }
    socket.addEventListener("close", onClose)
    socket.addEventListener("error", onClose)
    signal.addEventListener("abort", notify, { once: true })

    const grace = this.options.logGraceMs ?? 5000
    const self = this
    async function* lines(): AsyncIterable<string> {
      let terminalAt: number | undefined
      let nextPoll = Date.now() + self.pollMs
      try {
        for (;;) {
          while (pending.length) yield pending.shift()!
          if (signal.aborted || closed) return
          const now = Date.now()
          if (terminalAt === undefined && now >= nextPoll) {
            nextPoll = now + self.pollMs
            if (TERMINAL_STATES.has((await self.inspect(ref)).status.state)) terminalAt = now
          }
          if (terminalAt !== undefined) {
            const quiet = now - lastDataAt >= self.pollMs
            if ((received && quiet) || now - terminalAt >= grace) {
              ended = received
              pending.push(...buffer.flush())
              while (pending.length) yield pending.shift()!
              return
            }
          }
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, Math.max(1, Math.min(self.pollMs, nextPoll - Date.now())))
            wake = () => {
              clearTimeout(timer)
              resolve()
            }
          })
        }
      } finally {
        signal.removeEventListener("abort", notify)
        socket.removeEventListener("close", onClose)
        socket.removeEventListener("error", onClose)
        if (socket.readyState === socket.CONNECTING || socket.readyState === socket.OPEN) socket.close()
      }
    }
    return { lines: lines(), complete: () => ended }
  }

  /** `deployment.readLogs` returns the whole file (up to 10,000 lines), so lines already sent are skipped by count. */
  private async *pollLogs(
    ref: DeployRef,
    deploymentId: string,
    skip: number,
    signal: AbortSignal,
  ): AsyncIterable<string> {
    let sent = skip
    for (;;) {
      if (signal.aborted) return
      const terminal = TERMINAL_STATES.has((await this.inspect(ref)).status.state)
      const text = await this.client.get<string>("deployment.readLogs", { deploymentId, tail: 10_000 })
      const lines = (text ?? "").split(/\r?\n/)
      // Until the build ends the last segment may be a line still being written.
      if (!terminal) lines.pop()
      else while (lines.at(-1) === "") lines.pop()
      for (; sent < lines.length; sent += 1) {
        if (signal.aborted) return
        yield lines[sent]!
      }
      if (terminal || !(await this.wait(this.pollMs, signal))) return
    }
  }

  private async projectApps(): Promise<DokployApp[]> {
    const project = await this.client.get<DokployProject>("project.one", { projectId: this.options.projectId })
    return (project.environments ?? []).flatMap((e) => e.applications ?? [])
  }

  private async findByName(name: string): Promise<DokployApp | undefined> {
    return (await this.projectApps()).find((a) => a.name === name)
  }

  /** `appName` is passed short because Dokploy appends a random suffix; the app is found again by `name` only. */
  private async create(name: string): Promise<DokployApp> {
    const created = await this.client.post<Partial<DokployApp> | undefined>("application.create", {
      name,
      appName: appNameBase(name),
      description: "Pullcast preview",
      environmentId: this.options.environmentId,
      sourceType: "drop",
      ...(this.options.serverId ? { serverId: this.options.serverId } : {}),
    })
    if (created?.applicationId) return { ...created, applicationId: created.applicationId, name }
    const found = await this.findByName(name)
    if (!found) throw new ProviderError(`dokploy created ${name} but does not list it`)
    return found
  }

  /** Traefik routes every Dokploy project from one table, so the host is checked against every service on the panel. */
  private async hostOwner(host: string, ownName: string): Promise<string | undefined> {
    const wanted = host.toLowerCase()
    const projects = await this.client.get<DokployProject[]>("project.all")
    const services = projects.flatMap((p) =>
      (p.environments ?? []).flatMap((e) => [
        ...(e.applications ?? [])
          .filter((a) => !(a.name === ownName && p.projectId === this.options.projectId))
          .map((a) => ({
            name: a.name,
            domains: a.domains,
            load: () => this.client.get<DokployDomain[]>("domain.byApplicationId", { applicationId: a.applicationId }),
          })),
        ...(e.compose ?? []).map((c) => ({
          name: c.name,
          domains: c.domains,
          load: () => this.client.get<DokployDomain[]>("domain.byComposeId", { composeId: c.composeId }),
        })),
      ]),
    )
    const owners = await Promise.all(
      services.map(async (s) => {
        const domains = Array.isArray(s.domains) ? s.domains : await goneIsEmpty(s.load())
        return domains.some((d) => d.host.toLowerCase() === wanted) ? s.name : undefined
      }),
    )
    return owners.find((o) => o !== undefined)
  }

  /** The new host is added before stale ones are removed, so a host change never leaves the app unrouted. */
  private async ensureDomain(applicationId: string, spec: AppSpec): Promise<void> {
    const domains = await this.client.get<DokployDomain[]>("domain.byApplicationId", { applicationId })
    const body = domainBody(spec, this.domain)
    const current = domains.find((d) => d.host.toLowerCase() === spec.host.toLowerCase())
    if (!current) await this.client.post("domain.create", { ...body, applicationId })
    else if (
      current.port !== spec.port ||
      current.https !== this.domain.https ||
      current.certificateType !== this.domain.certificateType
    )
      await this.client.post("domain.update", { ...body, domainId: current.domainId })
    for (const stale of domains) {
      if (stale !== current) await this.client.post("domain.delete", { domainId: stale.domainId })
    }
  }
}

const jobKey = (ref: DeployRef): string => `${ref.app.id}@${ref.submittedAt}`
