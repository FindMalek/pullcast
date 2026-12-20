import { setTimeout as sleep } from "node:timers/promises"
import { ArchiveTooLargeError, BusyError, HostConflictError, NotFoundError, ProviderError } from "../errors.ts"
import {
  type AppRef,
  type AppSpec,
  appName,
  type ContainerInfo,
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
  DEFAULT_HEALTH_CHECK,
  DEFAULT_RAILPACK_VERSION,
  type DomainSettings,
  domainBody,
  environmentBody,
  type SwarmHealthCheck,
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
  rateLimitRetries?: number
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
  /**
   * Swarm health check derived from an app's `health`; off by default, `{ enabled: true }` turns it on. An app's own
   * `healthCheck` command is sent either way. See `SwarmHealthCheck`.
   */
  healthCheck?: Partial<SwarmHealthCheck>
  /** A build running longer than this keeps `building` but carries an `error` note: Dokploy cannot stop it and it holds the build slot. */
  stuckBuildMs?: number
  /** The Dokploy server runs nothing but previews, which is the only case where `pruneImages` is safe. */
  dedicatedPreviewServer?: boolean
  /** Waits between 429 retries; replaced in tests. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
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
  data?: { applicationId?: string; serverId?: string | null }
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
  /** `application.cleanQueues` drops waiting jobs; Dokploy has no way to stop a running drop build. */
  readonly capabilities = {
    pinCommit: true,
    cancelQueued: true,
    cancelRunning: false,
    logStream: "stream",
    compose: false,
  } as const

  readonly client: DokployClient
  private readonly options: DokployOptions
  private readonly pollMs: number
  private readonly maxArchiveBytes: number
  private readonly domain: DomainSettings
  /** Jobs this process removed from the queue; after a restart they read as `lost`. */
  private readonly canceled = new Set<string>()
  /**
   * ensureApp runs one at a time per app name and deploy one at a time per app in this process, since Dokploy has no
   * create-if-absent and its busy check and upload are separate calls. Across processes the orchestrator's one job per
   * app is what keeps them apart.
   */
  private readonly locks = new Map<string, Promise<unknown>>()
  /** `appName` of apps a teardown saw, so a retry after Dokploy dropped the row still checks for its containers. */
  private readonly tornDown = new Map<string, string>()

  constructor(options: DokployOptions) {
    this.options = options
    this.client = new DokployClient(options)
    this.pollMs = options.pollMs ?? 2000
    this.maxArchiveBytes = options.maxArchiveBytes ?? 200 * 1024 * 1024
    this.domain = { https: true, certificateType: "letsencrypt", ...options.domain }
  }

  private async rowStatus(row: DeploymentRow, signal?: AbortSignal): Promise<DeployStatus> {
    const id = row.deploymentId
    switch (row.status) {
      case "done":
        return { state: "ready", id }
      case "error":
        return { state: "failed", id, error: ownReason(row.errorMessage) || (await this.failureReason(id, signal)) }
      case "cancelled":
        // Dokploy cancels every running row when it boots, so the build died with a restart.
        return { state: "lost", id, error: "dokploy restarted during the build" }
      default: {
        const runningMs = Date.now() - time(row.createdAt)
        const stuckMs = this.options.stuckBuildMs ?? 60 * 60_000
        return runningMs > stuckMs
          ? {
              state: "building",
              id,
              error: `build running for ${Math.round(runningMs / 60_000)} min and cannot be cancelled`,
            }
          : { state: "building", id }
      }
    }
  }

  async ensureApp(spec: AppSpec, signal?: AbortSignal): Promise<AppRef> {
    const name = appName(spec, spec)
    // Keyed by host too, so two apps asking for one host can't both pass the host check.
    return this.serialized(`ensure:${name}`, signal, () =>
      this.serialized(`host:${spec.host.toLowerCase()}`, signal, () => this.ensureAppOnce(spec, name, signal)),
    )
  }

  /** A waiter that aborts rejects at once; its turn still comes and is skipped, so the order holds. */
  private serialized<T>(key: string, signal: AbortSignal | undefined, work: () => Promise<T>): Promise<T> {
    const run = (this.locks.get(key) ?? Promise.resolve())
      .catch(() => {})
      .then(() => {
        signal?.throwIfAborted()
        return work()
      })
    this.locks.set(key, run)
    const done = run.finally(() => {
      if (this.locks.get(key) === run) this.locks.delete(key)
    })
    if (!signal) return done
    return new Promise<T>((resolve, reject) => {
      const onAbort = () => reject(signal.reason)
      if (signal.aborted) onAbort()
      signal.addEventListener("abort", onAbort, { once: true })
      done.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort))
    })
  }

  private async ensureAppOnce(spec: AppSpec, name: string, signal?: AbortSignal): Promise<AppRef> {
    if (spec.protect) throw new ProviderError("dokploy: basic auth (protect) is not supported yet")
    const railpackVersion = this.options.railpackVersion ?? DEFAULT_RAILPACK_VERSION
    const writes = (id: string): Array<[string, unknown]> => [
      ["application.saveBuildType", buildTypeBody(id, spec.build, railpackVersion)],
      ["application.saveEnvironment", environmentBody(id, spec)],
      ["application.update", updateBody(id, spec, { ...DEFAULT_HEALTH_CHECK, ...this.options.healthCheck })],
    ]
    writes("")

    const owner = await this.hostOwner(spec.host, name, signal)
    if (owner) throw new HostConflictError(spec.host, owner)

    const app = (await this.findByName(name, signal)) ?? (await this.create(name, signal))
    for (const [procedure, body] of writes(app.applicationId)) await this.client.post(procedure, body, signal)
    await this.ensureDomain(app.applicationId, spec, signal)
    return { instance: spec.instance, repoId: spec.repoId, pr: spec.pr, app: spec.app, id: app.applicationId, name }
  }

  /**
   * Refuses with `BusyError` while the app has a job queued or running: the upload wipes and replaces the app's code
   * directory, so it would change what a queued job builds or pull files from under a running one.
   */
  deploy(ref: AppRef, source: SourceRef, signal?: AbortSignal): Promise<DeployRef> {
    return this.serialized(`deploy:${ref.id}`, signal, () => this.deployOnce(ref, source, signal))
  }

  private async deployOnce(ref: AppRef, source: SourceRef, signal?: AbortSignal): Promise<DeployRef> {
    if (source.archive.length > this.maxArchiveBytes)
      throw new ArchiveTooLargeError(source.archive.length, this.maxArchiveBytes)
    if ((await this.queue(signal)).some((j) => j.data?.applicationId === ref.id))
      throw new BusyError(`dokploy: ${ref.name} already has a build queued or running`)
    const prior = (await this.rows(ref.id, signal)).map((r) => r.deploymentId)
    const submittedAt = Date.now()
    const timeoutMs = this.options.uploadTimeoutMs ?? 60_000
    const timeout = AbortSignal.timeout(timeoutMs)
    try {
      await this.client.upload(
        ref.id,
        source.archive,
        this.maxArchiveBytes,
        signal ? AbortSignal.any([signal, timeout]) : timeout,
      )
    } catch (error) {
      // Dokploy may have queued the build even though the answer never arrived; the next deploy's BusyError shows it.
      const proxyCut = error instanceof DokployHttpError && (error.status === 502 || error.status === 504)
      if (proxyCut || (timeout.aborted && !signal?.aborted))
        throw new ProviderError(
          `dokploy: the ${source.archive.length} byte upload did not finish in ${timeoutMs / 1000} s; run Pullcast next to Dokploy or call its internal URL`,
          { cause: error },
        )
      throw error
    }
    return { app: ref, sha: source.sha, submittedAt, cursor: JSON.stringify({ prior }) }
  }

  async status(ref: DeployRef, signal?: AbortSignal): Promise<DeployStatus> {
    if (this.canceled.has(jobKey(ref))) return { state: "canceled" }
    return (await this.inspect(ref, signal)).status
  }

  async cancel(ref: DeployRef, signal?: AbortSignal): Promise<void> {
    const before = (await this.inspect(ref, signal)).status
    if (TERMINAL_STATES.has(before.state)) return
    if (before.state !== "queued") throw new ProviderError("dokploy cannot cancel a build that is already running")
    await this.client.post("application.cleanQueues", { applicationId: ref.app.id }, signal)
    // cleanQueues reports nothing and only drops waiting jobs, so the job may have started in between.
    const after = (await this.inspect(ref, signal)).status
    if (after.state !== "lost") throw new ProviderError("dokploy started the build before it could be cancelled")
    this.canceled.add(jobKey(ref))
  }

  /** Ends quietly when aborted, and when the app is torn down mid-stream. */
  async *streamLogs(ref: DeployRef, signal: AbortSignal): AsyncIterable<string> {
    try {
      yield* this.followLogs(ref, signal)
    } catch (error) {
      if (!signal.aborted && !(error instanceof NotFoundError)) throw error
    }
  }

  private async *followLogs(ref: DeployRef, signal: AbortSignal): AsyncIterable<string> {
    let row: DeploymentRow | undefined
    for (;;) {
      if (signal.aborted) return
      const seen = await this.inspect(ref, signal)
      row = seen.row
      if (row) break
      if (TERMINAL_STATES.has(seen.status.state)) return
      if (!(await this.wait(this.pollMs, signal))) return
    }
    // Rows Dokploy fails before the build starts have no log file.
    if (!row.logPath) return
    let sent = 0
    // Counts reconnects in a row that brought nothing new; a long build may drop many times and still be followed.
    let reconnects = 0
    for (;;) {
      const before = sent
      // Dokploy's socket replays the file from its first line (`tail -n +1 -f`), so a reconnect skips what was sent.
      const socket = this.follow(ref, row.logPath, signal, sent)
      for await (const line of socket.lines) {
        sent += 1
        yield line
      }
      if (signal.aborted || socket.complete()) return
      // Only a socket that never delivers (a bad key, a wrong path) falls back to polling.
      if (sent > before) reconnects = 0
      if (!socket.delivered() || reconnects >= MAX_LOG_RECONNECTS) break
      // Back off while drops bring nothing new: pollMs, then twice the last wait, at most 16 pollMs with 5 reconnects.
      if (!(await this.wait(this.pollMs * 2 ** reconnects, signal))) return
      reconnects += 1
    }
    for await (const line of this.pollLogs(ref, row.deploymentId, sent, signal)) yield line
  }

  async list(owner: InstanceTag, signal?: AbortSignal): Promise<AppRef[]> {
    const refs: AppRef[] = []
    for (const app of await this.projectApps(signal)) {
      const parsed = parseAppName(app.name)
      if (parsed?.instance === owner.instance) refs.push({ ...parsed, id: app.applicationId, name: app.name })
    }
    return refs
  }

  /**
   * Drops the app's waiting jobs first, so a closed PR never builds, then never deletes under a running build: Dokploy
   * would drop the record and the build would still create an orphan Swarm service.
   */
  async teardown(ref: AppRef, signal?: AbortSignal): Promise<void> {
    const deadline = Date.now() + (this.options.teardownTimeoutMs ?? 30 * 60_000)
    const app = await this.client
      .get<DokployApp>("application.one", { applicationId: ref.id }, signal)
      .catch((error: unknown) => {
        if (error instanceof NotFoundError) return undefined
        throw error
      })
    if (app?.appName) this.tornDown.set(ref.id, app.appName)
    if (app) await this.client.post("application.cleanQueues", { applicationId: ref.id }, signal)
    for (;;) {
      const active = (await this.queue(signal)).some((j) => j.data?.applicationId === ref.id && j.state === "active")
      const rows = await goneIsEmpty(this.rows(ref.id, signal))
      if (!active && !rows.some((r) => r.status === "running")) break
      if (Date.now() > deadline) throw new ProviderError(`dokploy: ${ref.name} still has a build in flight`)
      await sleep(this.pollMs, undefined, signal ? { signal } : {})
    }
    try {
      await this.client.post("application.delete", { applicationId: ref.id }, signal)
    } catch (error) {
      if (!(error instanceof NotFoundError)) throw error
    }
    // A wrong base URL also 404s, so "gone" is confirmed by the project listing, not by the 404 alone.
    const apps = await this.projectApps(signal)
    if (apps.some((a) => a.applicationId === ref.id))
      throw new ProviderError(`dokploy still has ${ref.name} after deleting it`)
    // Dokploy deletes the row first and ignores a failed `docker service rm`, so the service is checked separately.
    // Best-effort: Dokploy answers `[]` whenever Docker prints anything on stderr, so a leftover can go unseen.
    const siblings = new Set(apps.flatMap((a) => (a.appName ? [a.appName] : [])))
    const stopBy = Date.now() + Math.min(this.options.teardownTimeoutMs ?? 30 * 60_000, 2 * 60_000)
    for (;;) {
      const left = await this.runningContainers(ref, siblings, signal)
      if (!left) break
      if (Date.now() > stopBy)
        throw new ProviderError(`dokploy deleted ${ref.name} but ${left} of its containers still run`)
      await sleep(this.pollMs, undefined, signal ? { signal } : {})
    }
    this.tornDown.delete(ref.id)
  }

  /**
   * Containers are matched by the `appName` this process saw. Without it (the row is gone and this process never saw
   * it), they are matched by the name prefix Pullcast chose plus Dokploy's 6-character suffix, so `-web` never matches
   * `-web-api`. Names over 56 characters are cut to a base their siblings may share: containers of apps still listed
   * are left out, and any others are refused as ambiguous.
   */
  private async runningContainers(ref: AppRef, siblings: Set<string>, signal?: AbortSignal): Promise<number> {
    const known = this.tornDown.get(ref.id)
    const base = appNameBase(ref.name)
    const service = (c: DockerContainer): string => (c.name ?? "").split(".")[0]!
    const ours = new RegExp(`^${base.replaceAll(".", "\\.")}-[a-z0-9]{6}$`)
    const running = (await this.containers(known ?? base, signal)).filter(
      (c) => c.state === "running" && (known !== undefined ? service(c) === known : ours.test(service(c))),
    )
    if (known !== undefined || base === ref.name) return running.length
    const unclaimed = running.filter((c) => !siblings.has(service(c)))
    if (unclaimed.length)
      throw new ProviderError(
        `dokploy: ${ref.name} is cut to ${base}, so its containers can't be told from a removed sibling's (${service(unclaimed[0]!)})`,
      )
    return 0
  }

  async snapshotContainers(ref: AppRef, signal?: AbortSignal): Promise<ContainerInfo[]> {
    const app = await this.client.get<DokployApp>("application.one", { applicationId: ref.id }, signal)
    if (!app.appName) throw new ProviderError(`dokploy returned ${ref.name} without its appName`)
    return (await this.containers(app.appName, signal)).map((c) => ({
      id: c.containerId,
      running: c.state === "running",
      health: containerHealth(c.status),
    }))
  }

  /**
   * Every build is tagged `<appName>:latest`, so after Swarm rolls a crashing build back the old container serves an
   * image the tag no longer names, and a reboot or OOM restart boots the broken one. Dokploy can't retag, so the preview
   * is stopped (scaled to 0) until the next build, whose service update scales it back up.
   */
  async afterUnhealthy(ref: AppRef, signal?: AbortSignal): Promise<"stopped"> {
    await this.client.post("application.stop", { applicationId: ref.id }, signal)
    return "stopped"
  }

  private containers(appName: string, signal?: AbortSignal): Promise<DockerContainer[]> {
    return this.client.get<DockerContainer[]>(
      "docker.getContainersByAppNameMatch",
      { appName, serverId: this.options.serverId },
      signal,
    )
  }

  /** Dokploy writes a failed build's reason to its log and leaves `errorMessage` empty, so the log's tail is the reason. */
  private async failureReason(deploymentId: string, signal?: AbortSignal): Promise<string> {
    let text: string
    try {
      text =
        (await this.client.get<string>("deployment.readLogs", { deploymentId, tail: FAILURE_TAIL_LINES }, signal)) ?? ""
    } catch (error) {
      if (!(error instanceof ProviderError)) throw error
      return `build failed; its log could not be read (${error.message})`
    }
    const tail = stripTerminal(text)
      .split("\n")
      .map((l) => l.trimEnd())
      .filter(Boolean)
      .slice(-FAILURE_TAIL_LINES)
      .join("\n")
    if (!tail) return "build failed with an empty log"
    return tail.length > FAILURE_MAX_CHARS ? `…${tail.slice(-FAILURE_MAX_CHARS)}` : tail
  }

  /**
   * Dokploy only offers server-wide prunes (`docker image prune --all`, `docker builder prune --all`), which also remove
   * images of stopped production services, so this refuses unless the server is declared preview-only.
   */
  async pruneImages(signal?: AbortSignal): Promise<void> {
    if (!this.options.dedicatedPreviewServer)
      throw new ProviderError(
        "dokploy: image prune is server-wide; set dedicatedPreviewServer only for a preview-only server",
      )
    const target = this.options.serverId ? { serverId: this.options.serverId } : {}
    await this.client.post("settings.cleanUnusedImages", target, signal)
    await this.client.post("settings.cleanDockerBuilder", target, signal)
  }

  private rows(applicationId: string, signal?: AbortSignal): Promise<DeploymentRow[]> {
    return this.client.get<DeploymentRow[]>("deployment.all", { applicationId }, signal)
  }

  private async queue(signal?: AbortSignal): Promise<QueueJob[]> {
    const body = await this.client.get<QueueJob[] | { queue: QueueJob[] }>("deployment.queueList", {}, signal)
    return Array.isArray(body) ? body : (body?.queue ?? [])
  }

  /**
   * A row only appears when the job starts, so until then the job is read from the queue. The queue is read first: a job
   * leaves it only after its row exists, so a deploy is never missed between the two reads. The deploy's row is the
   * oldest one that did not exist before its upload, which needs no clock shared with Dokploy.
   */
  private async inspect(ref: DeployRef, signal?: AbortSignal): Promise<Inspection> {
    const prior = priorIds(ref)
    const queue = await this.queue(signal)
    const rows = await this.rows(ref.app.id, signal)
    const row = ref.id
      ? rows.find((r) => r.deploymentId === ref.id)
      : rows.filter((r) => !prior.has(r.deploymentId)).sort((a, b) => time(a.createdAt) - time(b.createdAt))[0]
    if (row) return { status: await this.rowStatus(row, signal), row }
    if (ref.id) return { status: { state: "lost", id: ref.id, error: "dokploy no longer has this deployment" } }

    const job = queue
      .filter((j) => j.data?.applicationId === ref.app.id)
      .sort((a, b) => time(a.timestamp) - time(b.timestamp))[0]
    if (job?.state === "active") return { status: { state: "building" } }
    if (job) {
      // Jobs of other servers sit in other partitions, and Dokploy hides jobs the key can't see: a lower bound.
      const partition = job.data?.serverId ?? null
      const ahead = queue.filter(
        (j) => j !== job && (j.data?.serverId ?? null) === partition && time(j.timestamp) < time(job.timestamp),
      ).length
      return { status: { state: "queued", ahead } }
    }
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
   * The first `skip` lines are ones an earlier socket already sent.
   */
  private follow(ref: DeployRef, logPath: string, signal: AbortSignal, skip = 0) {
    const url = new URL("listen-deployment", this.client.base)
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:"
    url.searchParams.set("logPath", logPath)
    if (this.options.serverId) url.searchParams.set("serverId", this.options.serverId)
    const WS = this.options.WebSocket ?? (globalThis.WebSocket as unknown as WebSocketWithHeaders)
    const socket = new WS(url, { headers: { "x-api-key": this.options.apiKey } })
    socket.binaryType = "arraybuffer"

    const decoder = new TextDecoder()
    const buffer = new LineBuffer()
    const pending: string[] = []
    let toSkip = skip
    const queue = (lines: string[]) => {
      for (const line of lines) {
        if (toSkip > 0) toSkip -= 1
        else pending.push(line)
      }
    }
    let received = false
    let closed = false
    let ended = false
    let lastDataAt = Date.now()
    let wake: () => void = () => {}
    const notify = () => wake()
    socket.addEventListener("message", (event: MessageEvent) => {
      received = true
      lastDataAt = Date.now()
      // A multibyte character may be split across binary frames, so the decoder keeps the partial bytes.
      const chunk =
        typeof event.data === "string" ? event.data : decoder.decode(event.data as ArrayBuffer, { stream: true })
      queue(buffer.push(chunk))
      notify()
    })
    const onClose = () => {
      closed = true
      notify()
    }
    socket.addEventListener("close", onClose)
    socket.addEventListener("error", onClose)
    // Dokploy never closes this socket, so an abort closes it even if the consumer stops pulling.
    const onAbort = () => {
      socket.close()
      notify()
    }
    signal.addEventListener("abort", onAbort, { once: true })

    const grace = this.options.logGraceMs ?? 5000
    const self = this
    async function* lines(): AsyncIterable<string> {
      let terminalAt: number | undefined
      let nextPoll = Date.now() + self.pollMs
      try {
        for (;;) {
          while (pending.length && !signal.aborted) yield pending.shift()!
          if (signal.aborted || closed) return
          const now = Date.now()
          if (terminalAt === undefined && now >= nextPoll) {
            nextPoll = now + self.pollMs
            if (TERMINAL_STATES.has((await self.inspect(ref, signal)).status.state)) terminalAt = now
          }
          // A drop during that request ends this socket; quiet now proves nothing, so the reconnect reads the rest.
          if (closed) continue
          if (terminalAt !== undefined) {
            const quiet = now - lastDataAt >= self.pollMs
            if ((received && quiet) || now - terminalAt >= grace) {
              ended = received
              queue(buffer.push(decoder.decode()))
              queue(buffer.flush())
              while (pending.length) yield pending.shift()!
              return
            }
          }
          await new Promise<void>((resolve) => {
            const until = terminalAt === undefined ? Math.min(self.pollMs, nextPoll - Date.now()) : self.pollMs
            const timer = setTimeout(resolve, Math.max(1, until))
            wake = () => {
              clearTimeout(timer)
              resolve()
            }
          })
        }
      } finally {
        signal.removeEventListener("abort", onAbort)
        socket.removeEventListener("close", onClose)
        socket.removeEventListener("error", onClose)
        if (socket.readyState === socket.CONNECTING || socket.readyState === socket.OPEN) socket.close()
      }
    }
    return { lines: lines(), complete: () => ended, delivered: () => received }
  }

  /**
   * `deployment.readLogs` returns the file up to its last `LOG_WINDOW` lines, so lines already sent are skipped by
   * count. A full window may not start at the file's first line and can't be placed: the stream says so first, adds
   * the window only when nothing was sent yet (it is then the log's newest lines), and stops. Lines are split like the
   * socket's, so a count from one applies to the other: blank lines are kept, only the segment after the last line
   * break is held while the build runs.
   */
  private async *pollLogs(
    ref: DeployRef,
    deploymentId: string,
    skip: number,
    signal: AbortSignal,
  ): AsyncIterable<string> {
    let sent = skip
    for (;;) {
      if (signal.aborted) return
      const terminal = TERMINAL_STATES.has((await this.inspect(ref, signal)).status.state)
      const text = await this.client.get<string>("deployment.readLogs", { deploymentId, tail: LOG_WINDOW }, signal)
      const lines = (text ?? "").split(/\r?\n/)
      // Until the build ends the last segment may be a line still being written.
      const last = lines.pop()
      const full = lines.length + (last ? 1 : 0) >= LOG_WINDOW
      if (terminal && last) lines.push(last)
      if (full) {
        yield LOG_CUT_NOTICE
        if (sent === 0) for (const line of lines) if (!signal.aborted) yield line
        return
      }
      for (; sent < lines.length; sent += 1) {
        if (signal.aborted) return
        yield lines[sent]!
      }
      if (terminal || !(await this.wait(this.pollMs, signal))) return
    }
  }

  private async projectApps(signal?: AbortSignal): Promise<DokployApp[]> {
    const project = await this.client.get<DokployProject>("project.one", { projectId: this.options.projectId }, signal)
    return (project.environments ?? []).flatMap((e) => e.applications ?? [])
  }

  private async findByName(name: string, signal?: AbortSignal): Promise<DokployApp | undefined> {
    return (await this.projectApps(signal)).find((a) => a.name === name)
  }

  /** `appName` is passed short because Dokploy appends a random suffix; the app is found again by `name` only. */
  private async create(name: string, signal?: AbortSignal): Promise<DokployApp> {
    const created = await this.client.post<Partial<DokployApp> | undefined>(
      "application.create",
      {
        name,
        appName: appNameBase(name),
        description: "Pullcast preview",
        environmentId: this.options.environmentId,
        sourceType: "drop",
        ...(this.options.serverId ? { serverId: this.options.serverId } : {}),
      },
      signal,
    )
    if (created?.applicationId) return { ...created, applicationId: created.applicationId, name }
    const found = await this.findByName(name, signal)
    if (!found) throw new ProviderError(`dokploy created ${name} but does not list it`)
    return found
  }

  /** Traefik routes every Dokploy project from one table, so the host is checked against every service on the panel. */
  private async hostOwner(host: string, ownName: string, signal?: AbortSignal): Promise<string | undefined> {
    const wanted = host.toLowerCase()
    const projects = await this.client.get<DokployProject[]>("project.all", {}, signal)
    const services = projects.flatMap((p) =>
      (p.environments ?? []).flatMap((e) => [
        ...(e.applications ?? [])
          .filter((a) => !(a.name === ownName && p.projectId === this.options.projectId))
          .map((a) => ({
            name: a.name,
            domains: a.domains,
            load: () =>
              this.client.get<DokployDomain[]>("domain.byApplicationId", { applicationId: a.applicationId }, signal),
          })),
        ...(e.compose ?? []).map((c) => ({
          name: c.name,
          domains: c.domains,
          load: () => this.client.get<DokployDomain[]>("domain.byComposeId", { composeId: c.composeId }, signal),
        })),
      ]),
    )
    // `project.all` carries no domains, so this is one call per service: a few at a time, stopping at the first owner.
    let next = 0
    let owner: string | undefined
    const worker = async () => {
      while (owner === undefined && next < services.length) {
        const s = services[next++]!
        const domains = Array.isArray(s.domains) ? s.domains : await goneIsEmpty(s.load())
        if (domains.some((d) => d.host.toLowerCase() === wanted)) owner ??= s.name
      }
    }
    await Promise.all(Array.from({ length: HOST_SCAN_CONCURRENCY }, worker))
    return owner
  }

  /** The new host is added before stale ones are removed, so a host change never leaves the app unrouted. */
  private async ensureDomain(applicationId: string, spec: AppSpec, signal?: AbortSignal): Promise<void> {
    const domains = await this.client.get<DokployDomain[]>("domain.byApplicationId", { applicationId }, signal)
    const body = domainBody(spec, this.domain)
    const current = domains.find((d) => d.host.toLowerCase() === spec.host.toLowerCase())
    if (!current) await this.client.post("domain.create", { ...body, applicationId }, signal)
    else if (
      current.port !== spec.port ||
      current.https !== this.domain.https ||
      current.certificateType !== this.domain.certificateType
    )
      await this.client.post("domain.update", { ...body, domainId: current.domainId }, signal)
    for (const stale of domains) {
      if (stale !== current) await this.client.post("domain.delete", { domainId: stale.domainId }, signal)
    }
  }
}

const HOST_SCAN_CONCURRENCY = 6
const FAILURE_TAIL_LINES = 20
const FAILURE_MAX_CHARS = 2000
// biome-ignore lint/suspicious/noControlCharactersInRegex: strips terminal escapes from build logs
const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]/g
// biome-ignore lint/suspicious/noControlCharactersInRegex: strips terminal control bytes from build logs
const CONTROL = /[\x00-\x08\x0b-\x1f\x7f]/g
/** `deployment.readLogs` serves at most this many lines from the end of the file. */
const LOG_WINDOW = 10_000

const stripTerminal = (text: string): string => text.replace(ANSI, "").replace(/\r\n?/g, "\n").replace(CONTROL, "")

const LOG_CUT_NOTICE = `pullcast: this log has at least ${LOG_WINDOW.toLocaleString("en-US")} lines, as many as Dokploy serves while polling; the full log is in Dokploy`
/** Socket reconnects in a row with no new line, each replaying the file and waiting twice as long as the last; past this the log file is polled instead. */
const MAX_LOG_RECONNECTS = 5
const C1 = /[\x80-\x9f]/g

/** Dokploy's own `errorMessage` may carry a raw command output, so it gets the same cleaning as the log tail. */
function ownReason(message: string | null | undefined): string {
  const points = Array.from(
    stripTerminal(message ?? "")
      .replace(C1, "")
      .trim(),
  )
  return points.length > FAILURE_MAX_CHARS ? `${points.slice(0, FAILURE_MAX_CHARS).join("")}…` : points.join("")
}

interface DockerContainer {
  containerId: string
  name?: string
  state?: string
  status?: string
}

/** Docker's status reads `Up 3 minutes (healthy)`, `(unhealthy)` or `(health: starting)`, and has no parens without a check. */
function containerHealth(status: string | undefined): ContainerInfo["health"] {
  const match = /\((healthy|unhealthy|health: starting)\)/.exec(status ?? "")?.[1]
  if (match === "health: starting") return "starting"
  return match === "healthy" || match === "unhealthy" ? match : "none"
}

const jobKey = (ref: DeployRef): string => `${ref.app.id}@${ref.submittedAt}`

function priorIds(ref: DeployRef): Set<string> {
  if (!ref.cursor) throw new ProviderError("dokploy: deploy ref has no cursor; persist the one deploy returned")
  const parsed = JSON.parse(ref.cursor) as { prior?: unknown }
  if (!Array.isArray(parsed.prior)) throw new ProviderError("dokploy: deploy ref cursor is not one this adapter wrote")
  return new Set(parsed.prior.map(String))
}
