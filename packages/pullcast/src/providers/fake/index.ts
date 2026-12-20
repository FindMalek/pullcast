import { ArchiveTooLargeError, HostConflictError, NotFoundError } from "../errors.ts"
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

interface FakeApp {
  ref: AppRef
  spec: AppSpec
  /** The last uploaded code; a queued job builds whatever is here when it starts, like Dokploy. */
  code?: SourceRef
}

interface FakeDeploy {
  id: string
  appId: string
  /** The sha the caller submitted. */
  sha: string
  submittedAt: number
  /** The code actually built, read from the app when the build starts. */
  built?: SourceRef
  state: DeployState
  logs: string[]
}

export const FAKE_FAILING_ARCHIVE: Uint8Array = new TextEncoder().encode("pullcast-fake:fail")

/** The provider's side of the fake. Outlives adapters, so a test can restart the adapter over the same apps. */
export class FakeStore {
  readonly apps = new Map<string, FakeApp>()
  readonly deploys: FakeDeploy[] = []
  /** Next app create is stored but its response is lost, as if the caller crashed before reading it. */
  loseNextCreate = false
  private seq = 0
  private waiters: Array<() => void> = []

  id(prefix: string): string {
    this.seq += 1
    return `${prefix}-${this.seq}`
  }

  /** Resolves on the next change to any build. */
  changed(): Promise<void> {
    return new Promise((resolve) => this.waiters.push(resolve))
  }

  notify(): void {
    const waiters = this.waiters
    this.waiters = []
    for (const resolve of waiters) resolve()
  }
}

export interface FakeProviderOptions {
  store?: FakeStore
  /** Decides each build when it starts; the default fails builds of `FAKE_FAILING_ARCHIVE`. */
  outcome?: (sha: string, app: AppRef, archive: Uint8Array) => "ready" | "failed"
  maxArchiveBytes?: number
  /** False returns deploys without an id, like Dokploy: status finds the newest deploy of the app since the submit. */
  idOnSubmit?: boolean
  now?: () => number
}

const sameBytes = (a: Uint8Array, b: Uint8Array): boolean =>
  a.length === b.length && a.every((byte, i) => byte === b[i])

const running = (d: FakeDeploy): boolean => d.state === "queued" || d.state === "building"

/**
 * In-memory provider for tests. Builds do not progress on their own: call `advance()` to move every
 * queued build to building and every building one to its outcome, one build at a time like Dokploy.
 */
export class FakeProvider implements ProviderAdapter {
  readonly name = "fake"
  readonly capabilities = {
    pinCommit: true,
    cancelQueued: false,
    cancelRunning: false,
    logStream: "stream",
    compose: false,
  } as const

  readonly store: FakeStore
  readonly calls: string[] = []
  private readonly outcome: NonNullable<FakeProviderOptions["outcome"]>
  private readonly maxArchiveBytes: number
  private readonly idOnSubmit: boolean
  private readonly now: () => number

  constructor(options: FakeProviderOptions = {}) {
    this.store = options.store ?? new FakeStore()
    this.outcome =
      options.outcome ?? ((_sha, _app, archive) => (sameBytes(archive, FAKE_FAILING_ARCHIVE) ? "failed" : "ready"))
    this.maxArchiveBytes = options.maxArchiveBytes ?? 200 * 1024 * 1024
    this.idOnSubmit = options.idOnSubmit ?? true
    this.now = options.now ?? Date.now
  }

  get apps(): Map<string, FakeApp> {
    return this.store.apps
  }

  get deploys(): FakeDeploy[] {
    return this.store.deploys
  }

  async ensureApp(spec: AppSpec): Promise<AppRef> {
    this.calls.push("ensureApp")
    const name = appName(spec, spec)
    const clash = [...this.apps.values()].find((a) => a.spec.host === spec.host && a.ref.name !== name)
    if (clash) throw new HostConflictError(spec.host, clash.ref.name)
    const existing = [...this.apps.values()].find((a) => a.ref.name === name)
    if (existing) {
      existing.spec = spec
      return existing.ref
    }
    const ref: AppRef = {
      instance: spec.instance,
      repoId: spec.repoId,
      pr: spec.pr,
      app: spec.app,
      id: this.store.id("app"),
      name,
    }
    this.apps.set(ref.id, { ref, spec })
    if (this.store.loseNextCreate) {
      this.store.loseNextCreate = false
      throw new Error("fake: create response lost")
    }
    return ref
  }

  async deploy(ref: AppRef, source: SourceRef): Promise<DeployRef> {
    this.calls.push("deploy")
    const app = this.apps.get(ref.id)
    if (!app) throw new NotFoundError(`fake: no app ${ref.id}`)
    if (source.archive.length > this.maxArchiveBytes)
      throw new ArchiveTooLargeError(source.archive.length, this.maxArchiveBytes)
    app.code = source
    const id = this.store.id("deploy")
    const submittedAt = this.now()
    this.deploys.push({
      id,
      appId: ref.id,
      sha: source.sha,
      submittedAt,
      state: "queued",
      logs: [`queued ${source.sha}`],
    })
    this.store.notify()
    return { app: ref, sha: source.sha, ...(this.idOnSubmit ? { id } : {}), submittedAt }
  }

  async status(ref: DeployRef): Promise<DeployStatus> {
    const deploy = this.find(ref)
    if (!deploy) return { state: "pending" }
    return { state: deploy.state, id: deploy.id, ...(deploy.built ? { sha: deploy.built.sha } : {}) }
  }

  /** Follows the build's log until it is terminal or `signal` aborts. */
  async *streamLogs(ref: DeployRef, signal: AbortSignal): AsyncIterable<string> {
    const deploy = this.find(ref)
    if (!deploy) return
    const aborted = new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }))
    let next = 0
    while (!signal.aborted) {
      while (next < deploy.logs.length) {
        if (signal.aborted) return
        yield deploy.logs[next++]!
      }
      if (TERMINAL_STATES.has(deploy.state)) return
      await Promise.race([this.store.changed(), aborted])
    }
  }

  async list(owner: InstanceTag): Promise<AppRef[]> {
    return [...this.apps.values()].map((a) => a.ref).filter((r) => parseAppName(r.name)?.instance === owner.instance)
  }

  async teardown(ref: AppRef, signal?: AbortSignal): Promise<void> {
    this.calls.push("teardown")
    while (this.deploys.some((d) => d.appId === ref.id && running(d))) {
      signal?.throwIfAborted()
      await this.store.changed()
    }
    signal?.throwIfAborted()
    this.apps.delete(ref.id)
  }

  /** A queued job vanishes from the queue without a build, as when Dokploy restarts: it never builds and reads `lost`. */
  lose(deployId: string): void {
    const deploy = this.deploys.find((d) => d.id === deployId)
    if (deploy?.state !== "queued") throw new Error(`fake: ${deployId} is not queued`)
    deploy.state = "lost"
    deploy.logs.push("lost")
    this.store.notify()
  }

  private find(ref: DeployRef): FakeDeploy | undefined {
    if (ref.id) return this.deploys.find((d) => d.id === ref.id)
    return this.deploys.findLast((d) => d.appId === ref.app.id && d.submittedAt >= ref.submittedAt)
  }

  /** Moves the build queue one step, one build at a time. Returns false when nothing is left to do. */
  advance(): boolean {
    const building = this.deploys.find((d) => d.state === "building")
    if (building) {
      const app = this.apps.get(building.appId)
      const built = building.built
      building.state = app && built ? this.outcome(built.sha, app.ref, built.archive) : "failed"
      building.logs.push(`${building.state} ${built?.sha}`)
      this.store.notify()
      return true
    }
    const next = this.deploys.find((d) => d.state === "queued")
    if (!next) return false
    next.state = "building"
    next.built = this.apps.get(next.appId)?.code
    next.logs.push(`building ${next.built?.sha}`)
    this.store.notify()
    return true
  }

  /** Runs the queue until every build is terminal. */
  drain(): void {
    while (this.advance()) {}
  }
}
