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
} from "../types.ts"

interface FakeApp {
  ref: AppRef
  spec: AppSpec
}

interface FakeDeploy {
  id: string
  appId: string
  sha: string
  state: DeployState
  logs: string[]
}

export interface FakeProviderOptions {
  /** Called for each deploy when it starts building; return "failed" to fail it. */
  outcome?: (sha: string, app: AppRef) => "ready" | "failed"
}

/**
 * In-memory provider for tests. Builds do not progress on their own: call `advance()` to move every
 * queued build to building and every building one to its outcome, one build at a time like Dokploy.
 */
export class FakeProvider implements ProviderAdapter {
  readonly name = "fake"
  readonly capabilities = { pinCommit: true, cancel: false, logStream: "stream", compose: false } as const

  readonly apps = new Map<string, FakeApp>()
  readonly deploys: FakeDeploy[] = []
  readonly calls: string[] = []
  private seq = 0
  private readonly outcome: NonNullable<FakeProviderOptions["outcome"]>

  constructor(options: FakeProviderOptions = {}) {
    this.outcome = options.outcome ?? (() => "ready")
  }

  async ensureApp(spec: AppSpec): Promise<AppRef> {
    this.calls.push("ensureApp")
    const name = appName(spec, spec)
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
      id: this.id("app"),
      name,
    }
    this.apps.set(ref.id, { ref, spec })
    return ref
  }

  async deploy(ref: AppRef, source: SourceRef): Promise<DeployRef> {
    this.calls.push("deploy")
    if (!this.apps.has(ref.id)) throw new Error(`fake: no app ${ref.id}`)
    const id = this.id("deploy")
    this.deploys.push({ id, appId: ref.id, sha: source.sha, state: "queued", logs: [`queued ${source.sha}`] })
    return { app: ref, sha: source.sha, id, submittedAt: Date.now() }
  }

  async status(ref: DeployRef): Promise<DeployStatus> {
    const deploy = this.deploys.find((d) => d.id === ref.id)
    if (!deploy) return { state: "pending" }
    return { state: deploy.state, id: deploy.id }
  }

  async *streamLogs(ref: DeployRef, signal: AbortSignal): AsyncIterable<string> {
    const deploy = this.deploys.find((d) => d.id === ref.id)
    if (!deploy) return
    for (const line of deploy.logs) {
      if (signal.aborted) return
      yield line
    }
  }

  async list(owner: InstanceTag): Promise<AppRef[]> {
    return [...this.apps.values()].map((a) => a.ref).filter((r) => parseAppName(r.name)?.instance === owner.instance)
  }

  async teardown(ref: AppRef): Promise<void> {
    this.calls.push("teardown")
    const running = this.deploys.some((d) => d.appId === ref.id && (d.state === "queued" || d.state === "building"))
    if (running) throw new Error(`fake: teardown of ${ref.name} while a build is running`)
    this.apps.delete(ref.id)
  }

  /** Moves the build queue one step, one build at a time. Returns false when nothing is left to do. */
  advance(): boolean {
    const building = this.deploys.find((d) => d.state === "building")
    if (building) {
      const app = this.apps.get(building.appId)
      building.state = app ? this.outcome(building.sha, app.ref) : "failed"
      building.logs.push(`${building.state} ${building.sha}`)
      return true
    }
    const next = this.deploys.find((d) => d.state === "queued")
    if (!next) return false
    next.state = "building"
    next.logs.push(`building ${next.sha}`)
    return true
  }

  /** Runs the queue until every build is terminal. */
  drain(): void {
    while (this.advance()) {}
  }

  private id(prefix: string): string {
    this.seq += 1
    return `${prefix}-${this.seq}`
  }
}
