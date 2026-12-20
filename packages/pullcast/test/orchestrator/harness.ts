import type { DatabaseSync } from "node:sqlite"
import type { ProbeHealthOptions, ProbeResult, SafeFetchOptions, SafeFetchResponse } from "../../src/net/safe-fetch.ts"
import {
  type BuildLogs,
  createOrchestrator,
  type PreviewConfig,
  type RepoCoords,
} from "../../src/orchestrator/index.ts"
import { FakeProvider } from "../../src/providers/fake/index.ts"
import type { ProviderAdapter } from "../../src/providers/index.ts"
import { createJobStore, createLogger, createRunner, openDatabase } from "../../src/server/index.ts"
import { type Call, fakeGitHub, T0 } from "../github/fake.ts"

export const sha = (n: number) => n.toString(16).padStart(40, "0")
export const APP_ID = 4242
const API = "https://api.github.com/repos/acme/shop"

export const config: PreviewConfig = {
  provider: "keep",
  apps: { web: { build: { dockerfile: "apps/web/Dockerfile" }, port: 3000, health: "/health" } },
}

interface CheckRun {
  id: number
  name: string
  head_sha: string
  status: string
  conclusion?: string
  app: { id: number }
}

/** GitHub's side for one repo: comments, check runs, deployments and their statuses, kept in memory. */
function githubState() {
  const comments: { id: number; issue: number; body: string; performed_via_github_app: { id: number } }[] = []
  const checkRuns: CheckRun[] = []
  const deployments: { id: number; sha: string; environment: string; performed_via_github_app: { id: number } }[] = []
  const statuses: { deployment: number; state: string; environment_url?: string }[] = []
  const permissions = new Map<string, string>()
  const pulls = new Map<number, ReturnType<typeof pullRequest>>()
  /** What GitHub says about the repo now, whatever the deliveries in flight carry. */
  const repo = { private: false }
  let seq = 100
  const route = (call: Call) => {
    const path = call.url.startsWith(API) ? call.url.slice(API.length) : undefined
    if (path === undefined) return undefined
    if (path === "") return { body: { ...repository, private: repo.private } }
    const body = call.body as Record<string, unknown>
    const m1 = /^\/issues\/(\d+)\/comments/.exec(path)
    if (m1) {
      const issue = Number(m1[1])
      if (call.method === "GET") return { body: comments.filter((c) => c.issue === issue) }
      const c = { id: ++seq, issue, body: String(body.body), performed_via_github_app: { id: APP_ID } }
      comments.push(c)
      return { status: 201, body: c }
    }
    const m2 = /^\/issues\/comments\/(\d+)$/.exec(path)
    if (m2) {
      const c = comments.find((x) => x.id === Number(m2[1]))!
      c.body = String(body.body)
      return { body: c }
    }
    const m3 = /^\/commits\/([0-9a-f]+)\/check-runs/.exec(path)
    if (m3) {
      return { body: { check_runs: checkRuns.filter((r) => r.head_sha === m3[1]) } }
    }
    if (path === "/check-runs" && call.method === "POST") {
      const run = { ...(body as object), id: ++seq, app: { id: APP_ID } } as CheckRun
      checkRuns.push(run)
      return { status: 201, body: run }
    }
    const m4 = /^\/check-runs\/(\d+)$/.exec(path)
    if (m4) {
      const run = checkRuns.find((r) => r.id === Number(m4[1]))!
      Object.assign(run, body)
      return { body: run }
    }
    if (path.startsWith("/deployments?")) {
      const q = new URL(call.url).searchParams
      return { body: deployments.filter((d) => d.sha === q.get("sha") && d.environment === q.get("environment")) }
    }
    if (path === "/deployments") {
      const d = {
        id: ++seq,
        sha: String(body.ref),
        environment: String(body.environment),
        performed_via_github_app: { id: APP_ID },
      }
      deployments.push(d)
      return { status: 201, body: d }
    }
    const m5 = /^\/deployments\/(\d+)\/statuses$/.exec(path)
    if (m5) {
      statuses.push({ deployment: Number(m5[1]), ...(body as { state: string }) })
      return { status: 201, body: {} }
    }
    const m6 = /^\/collaborators\/([^/]+)\/permission$/.exec(path)
    if (m6) {
      return { body: { permission: permissions.get(m6[1]!) ?? "read" } }
    }
    if (/^\/pulls\/\d+\/files/.test(path)) return { body: [] }
    const m7 = /^\/pulls\/(\d+)$/.exec(path)
    if (m7) {
      const pr = pulls.get(Number(m7[1]))
      return pr
        ? { body: { ...pr, base: { ...pr.base, repo: { ...pr.base.repo, private: repo.private } } } }
        : undefined
    }
    return undefined
  }
  const check = (app: string, head: string) =>
    checkRuns.find((r) => r.name === `pullcast / ${app}` && r.head_sha === head)
  return { comments, checkRuns, deployments, statuses, permissions, pulls, repo, route, check }
}

export const repository = { id: 77, name: "shop", owner: { login: "acme" }, full_name: "acme/shop" }

export function pullRequest(
  number: number,
  head: string,
  opts: { fork?: boolean; draft?: boolean; bot?: boolean; state?: "open" | "closed"; updatedAt?: number } = {},
) {
  return {
    number,
    updated_at: new Date(opts.updatedAt ?? T0).toISOString(),
    state: opts.state ?? "open",
    draft: opts.draft ?? false,
    user: { login: opts.bot ? "renovate[bot]" : "dev", type: opts.bot ? "Bot" : "User" },
    head: {
      sha: head,
      ref: "feature/x",
      repo: opts.fork ? { id: 900, full_name: "evil/shop" } : { id: repository.id, full_name: "acme/shop" },
    },
    base: { sha: sha(0xba5e), ref: "main", repo: { id: repository.id, full_name: "acme/shop" } },
  }
}

export function setup(
  options: {
    provider?: ProviderAdapter
    unhealthy?: Set<string>
    jobTimeoutMs?: number
    maxLiveApps?: number
    lostAfterMs?: number
    routes?: ((call: Call) => { status?: number; body?: unknown; headers?: Record<string, string> } | undefined)[]
    connections?: Record<string, { adapter: ProviderAdapter; domain: string; maxLiveApps?: number }>
    probeImpl?: (probe: ProbeHealthOptions) => Promise<ProbeResult>
    hookFetch?: (request: SafeFetchOptions) => Promise<SafeFetchResponse>
    probeOptions?: Partial<ProbeHealthOptions>
    pollMs?: number
    stuckAfterMs?: number
    allowConnection?: (name: string, repo: RepoCoords) => boolean
    secret?: (repoId: number, name: string) => string | undefined
    useRealProbe?: boolean
    backoff?: number
    configs?: (sha: string) => PreviewConfig | null
    private?: boolean
    logs?: (db: DatabaseSync, provider: ProviderAdapter, now: () => number) => BuildLogs
    reconcileMs?: number
    reconcileBatch?: number
  } = {},
) {
  const db = openDatabase(":memory:")
  const clock = { now: T0 }
  const now = () => clock.now
  const jobs = createJobStore(db, { now, backoffMs: () => options.backoff ?? 0 })
  const lines: string[] = []
  const log = createLogger((line) => lines.push(line))
  const fake = new FakeProvider()
  const other = new FakeProvider()
  const provider = options.provider ?? fake
  const gh = githubState()
  gh.repo.private = options.private === true
  const { app, calls: ghCalls } = fakeGitHub([...(options.routes ?? []), gh.route])
  const configLoads: string[] = []
  const logs = options.logs?.(db, provider, now)
  const probes: string[] = []
  const orchestrator = createOrchestrator({
    db,
    jobs,
    log,
    now,
    instance: "abc123",
    ...(logs ? { logs } : {}),
    ...(options.lostAfterMs ? { lostAfterMs: options.lostAfterMs } : {}),
    github: (id, signal) => app.installation(id, signal),
    config: {
      async load(_repo: RepoCoords, at: string) {
        configLoads.push(at)
        return options.configs ? options.configs(at) : config
      },
    },
    source: { fetch: async (_repo, at) => new TextEncoder().encode(`zip of ${at}`) },
    ...(options.pollMs ? { pollMs: options.pollMs } : {}),
    reconcileMs: options.reconcileMs ?? 0,
    ...(options.reconcileBatch ? { reconcileBatch: options.reconcileBatch } : {}),
    ...(options.stuckAfterMs ? { stuckAfterMs: options.stuckAfterMs } : {}),
    ...(options.allowConnection ? { allowConnection: options.allowConnection } : {}),
    ...(options.secret ? { secret: options.secret } : {}),
    ...(options.probeOptions ? { probeOptions: options.probeOptions } : {}),
    ...(options.hookFetch ? { hookFetch: options.hookFetch } : {}),
    connection: (name) =>
      options.connections
        ? options.connections[name]
        : name === "keep"
          ? {
              adapter: provider,
              domain: "preview.test",
              ...(options.maxLiveApps ? { maxLiveApps: options.maxLiveApps } : {}),
            }
          : name === "other"
            ? { adapter: other, domain: "other.test" }
            : undefined,
    ...(options.useRealProbe
      ? {}
      : {
          probe:
            options.probeImpl ??
            (async (probe: ProbeHealthOptions): Promise<ProbeResult> => {
              probes.push(probe.url)
              return options.unhealthy?.has(probe.allowedHost)
                ? { state: "unhealthy", status: 502 }
                : { state: "ready", status: 200 }
            }),
        }),
  })
  const runner = createRunner({
    jobs,
    handler: orchestrator.handler,
    log,
    leaseMs: 60_000,
    ...(options.jobTimeoutMs ? { jobTimeoutMs: options.jobTimeoutMs } : {}),
  })
  let delivery = 0
  const nextRunAt = () =>
    (db.prepare("SELECT min(run_after) AS at FROM jobs WHERE status = 'queued'").get() as { at: number | null }).at

  return {
    db,
    orchestrator,
    ghCalls,
    fake,
    other,
    gh,
    lines,
    clock,
    jobs,
    runner,
    configLoads,
    probes,
    deliver(event: string, payload: unknown) {
      jobs.enqueue(`github.${event}`, { delivery: `d-${++delivery}`, event, payload })
    },
    pr(action: string, number: number, head: string, opts: Parameters<typeof pullRequest>[2] = {}) {
      const pr = pullRequest(number, head, {
        updatedAt: clock.now,
        ...opts,
        ...(action === "closed" ? { state: "closed" } : {}),
      })
      gh.pulls.set(number, pr)
      const repo = options.private ? { ...repository, private: true } : repository
      this.deliver("pull_request", { action, number, pull_request: pr, repository: repo, installation: { id: 5 } })
    },
    /** Runs due jobs, moving the clock to the next scheduled one, until nothing is queued or `steps` run out. */
    async run(steps = 40) {
      for (let i = 0; i < steps; i++) {
        if (await runner.runOnce()) continue
        const at = nextRunAt()
        if (at === null) return
        clock.now = Math.max(clock.now, at)
      }
    },
    /** Runs jobs as their time comes for `ms` of simulated time, or until none is left. */
    async advance(ms: number, maxSteps = 20_000) {
      const end = clock.now + ms
      for (let i = 0; i < maxSteps && clock.now < end; i++) {
        if (await runner.runOnce()) continue
        const at = nextRunAt()
        if (at === null) return
        clock.now = Math.max(clock.now, at)
      }
    },
    comment: () => gh.comments[0]?.body ?? "",
  }
}
