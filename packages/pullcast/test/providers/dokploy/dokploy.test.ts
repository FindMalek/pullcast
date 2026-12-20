import assert from "node:assert/strict"
import { after, test } from "node:test"
import { setTimeout as sleep } from "node:timers/promises"
import { parseEnv } from "node:util"
import {
  type DokployOptions,
  DokployProvider,
  type WebSocketWithHeaders,
} from "../../../src/providers/dokploy/index.ts"
import {
  ArchiveRejectedError,
  ArchiveTooLargeError,
  BusyError,
  HostConflictError,
  NotFoundError,
  ProviderError,
  RateLimitedError,
} from "../../../src/providers/errors.ts"
import type { AppSpec } from "../../../src/providers/types.ts"
import { type ContractHarness, providerContract } from "../contract.ts"
import { FAIL_MARKER, FakeDokploy, SYMLINK_MARKER } from "./fake-server.ts"

const servers: FakeDokploy[] = []
after(() => Promise.all(servers.map((s) => s.close())))

const sha = (c: string): string => c.repeat(40)
const zip = (text: string): Uint8Array => new TextEncoder().encode(text)

async function until(condition: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 2000
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await sleep(2)
  }
}

const spec = (overrides: Partial<AppSpec> = {}): AppSpec => {
  const key = { instance: "abc123", repoId: 42, pr: 7, app: "web", ...overrides }
  return {
    ...key,
    build: { kind: "dockerfile", dockerfile: "apps/web/Dockerfile" },
    port: 3000,
    host: `${key.app}-${key.repoId}-pr${key.pr}.${key.instance}.preview.test`,
    env: {},
    memoryMb: 512,
    health: "/health",
    ...overrides,
  }
}

async function setup(options: Partial<DokployOptions> = {}) {
  const fake = await FakeDokploy.start()
  servers.push(fake)
  const make = () =>
    new DokployProvider({
      url: fake.url,
      apiKey: fake.apiKey,
      projectId: fake.projectId,
      environmentId: fake.environmentId,
      pollMs: 5,
      logGraceMs: 200,
      ...options,
    })
  return { fake, make, adapter: make() }
}

async function dokployHarness(): Promise<ContractHarness> {
  const { fake, make, adapter } = await setup()
  return {
    adapter,
    restart: async () => make(),
    loseNextCreateResponse: () => {
      fake.loseNextCreate = true
    },
    settle: async () => fake.drain(),
    untilBuilding: async (deploy) => {
      while (
        fake.queue.some((j) => j.data.applicationId === deploy.app.id && j.state === "waiting") &&
        fake.advance()
      ) {}
    },
    createForeignApp: async (host) => {
      const remove = fake.addForeignApp(host)
      return async () => remove()
    },
    queuedDeploy: "refuses",
    archive: zip("ok"),
    failingArchive: zip(FAIL_MARKER),
    spec,
    describe: async (ref) => {
      const domain = fake.domainOf(ref.id)
      const app = fake.apps.get(ref.id)
      if (!domain || !app) throw new NotFoundError(ref.name)
      const s = app.settings as {
        env?: string
        memoryLimit?: string
        buildType?: string
        dockerfile?: string | null
        publishDirectory?: string
        healthCheckSwarm?: { Test: string[] } | null
      }
      return {
        port: domain.port ?? 0,
        host: domain.host,
        env: { ...parseEnv(s.env ?? "") } as Record<string, string>,
        memoryMb: Number(s.memoryLimit) / 1024 / 1024,
        build: [s.buildType, s.dockerfile ?? s.publishDirectory].filter(Boolean).join(":"),
        healthCheck: s.healthCheckSwarm?.Test[1] ?? null,
        protect: null,
      }
    },
    names: async () => fake.appsOf(fake.environmentId).map((a) => a.name),
  }
}

providerContract("dokploy", dokployHarness)

test("queued deploys report their place in the server-wide queue", async () => {
  const { adapter } = await setup()
  const a = await adapter.ensureApp(spec({ app: "a" }))
  const b = await adapter.ensureApp(spec({ app: "b" }))
  const first = await adapter.deploy(a, { sha: sha("a"), archive: zip("ok") })
  const second = await adapter.deploy(b, { sha: sha("b"), archive: zip("ok") })
  assert.deepEqual(await adapter.status(first), { state: "queued", ahead: 0 })
  assert.deepEqual(await adapter.status(second), { state: "queued", ahead: 1 })
})

test("a job that vanishes from the queue without a deployment row is lost", async () => {
  const { fake, adapter } = await setup()
  const app = await adapter.ensureApp(spec())
  const deploy = await adapter.deploy(app, { sha: sha("a"), archive: zip("ok") })
  fake.queue.length = 0
  assert.equal((await adapter.status(deploy)).state, "lost")
})

test("status follows the row the deploy's job created, not older or newer ones", async () => {
  const { fake, adapter } = await setup()
  const app = await adapter.ensureApp(spec())
  await adapter.deploy(app, { sha: sha("a"), archive: zip("ok") })
  fake.drain()
  const deploy = await adapter.deploy(app, { sha: sha("b"), archive: zip(FAIL_MARKER) })
  fake.advance()
  const building = await adapter.status(deploy)
  assert.equal(building.state, "building")
  fake.drain()
  await adapter.deploy(app, { sha: sha("c"), archive: zip("ok") })
  fake.drain()
  assert.deepEqual(await adapter.status(deploy), {
    state: "failed",
    id: building.id,
    error: "Initializing deployment\nBuilding image\nerror: build failed",
  })
})

test("a failed build's reason is the sanitised tail of its log, since Dokploy leaves errorMessage null", async () => {
  const { fake, adapter } = await setup()
  const app = await adapter.ensureApp(spec())
  const deploy = await adapter.deploy(app, { sha: sha("a"), archive: zip(FAIL_MARKER) })
  fake.advance()
  const row = fake.rows.at(-1)!
  fake.logs.set(
    row.logPath,
    `${Array.from({ length: 30 }, (_, i) => `step ${i}`).join("\n")}\n\x1b[31m${"x".repeat(3000)}\x07\x1b[0m\n`,
  )
  fake.drain()
  const error = (await adapter.status(deploy)).error ?? ""
  assert.ok(error.startsWith("…"))
  assert.ok(error.length <= 2001)
  assert.ok(!error.includes("\x07") && !error.includes("\x1b"))
  assert.deepEqual(fake.called("deployment.readLogs").at(-1)?.query.tail, "20")
})

test("cancel drops a queued job and refuses a running one", async () => {
  const { fake, adapter } = await setup()
  const app = await adapter.ensureApp(spec())
  const queued = await adapter.deploy(app, { sha: sha("a"), archive: zip("ok") })
  await adapter.cancel(queued)
  assert.equal((await adapter.status(queued)).state, "canceled")
  assert.equal(fake.queue.length, 0)

  const running = await adapter.deploy(app, { sha: sha("b"), archive: zip("ok") })
  fake.advance()
  await assert.rejects(adapter.cancel(running), ProviderError)
  assert.equal(fake.queue.length, 1)
  assert.equal(fake.called("application.cleanQueues").length, 1)
})

test("teardown waits out the build so Dokploy leaves no orphan service", async () => {
  const { fake, adapter } = await setup()
  const app = await adapter.ensureApp(spec())
  await adapter.deploy(app, { sha: sha("a"), archive: zip("ok") })
  fake.advance()
  const polls = fake.called("deployment.all").length
  const teardown = adapter.teardown(app)
  await until(() => fake.called("deployment.all").length >= polls + 3, "teardown to poll")
  assert.ok(fake.apps.has(app.id), "deleted under a running build")
  fake.drain()
  await teardown
  assert.equal(fake.apps.has(app.id), false)
  assert.deepEqual(fake.orphans, [])
})

test("streamLogs reads a finished build's log and closes the socket Dokploy leaves open", async () => {
  const { fake, adapter } = await setup()
  const app = await adapter.ensureApp(spec())
  const deploy = await adapter.deploy(app, { sha: sha("a"), archive: zip("ok") })
  fake.drain()
  const lines: string[] = []
  for await (const line of adapter.streamLogs(deploy, new AbortController().signal)) lines.push(line)
  assert.deepEqual(lines, ["Initializing deployment", "Building image", "Docker Deployed: done"])
  await until(() => fake.openSockets === 0, "the socket to close")
})

test("streamLogs follows a running build to its end", async () => {
  const { fake, adapter } = await setup()
  const app = await adapter.ensureApp(spec())
  const deploy = await adapter.deploy(app, { sha: sha("a"), archive: zip("ok") })
  fake.advance()
  const lines: string[] = []
  const following = (async () => {
    for await (const line of adapter.streamLogs(deploy, new AbortController().signal)) lines.push(line)
  })()
  await until(() => fake.openSockets === 1, "the socket to open")
  fake.drain()
  await following
  assert.deepEqual(lines, ["Initializing deployment", "Building image", "Docker Deployed: done"])
})

test("streamLogs reads the log file when the socket closes without data, as with a rejected key", async () => {
  const withoutKey = class extends WebSocket {
    constructor(url: URL) {
      super(url)
    }
  }
  const { fake, adapter } = await setup({ WebSocket: withoutKey })
  const app = await adapter.ensureApp(spec())
  const deploy = await adapter.deploy(app, { sha: sha("a"), archive: zip("ok") })
  fake.drain()
  const lines: string[] = []
  for await (const line of adapter.streamLogs(deploy, new AbortController().signal)) lines.push(line)
  assert.deepEqual(lines, ["Initializing deployment", "Building image", "Docker Deployed: done"])
  assert.ok(fake.called("deployment.readLogs").length > 0)
})

test("deploy maps Dokploy's refusals to typed errors", async () => {
  const { fake, adapter } = await setup({ maxArchiveBytes: 100 })
  const app = await adapter.ensureApp(spec())
  await assert.rejects(adapter.deploy(app, { sha: sha("a"), archive: new Uint8Array(101) }), ArchiveTooLargeError)
  assert.equal(fake.called("application.dropDeployment").length, 0)
  fake.uploadLimit = 5
  await assert.rejects(adapter.deploy(app, { sha: sha("a"), archive: new Uint8Array(6) }), ArchiveTooLargeError)
  fake.uploadLimit = Number.POSITIVE_INFINITY
  await assert.rejects(adapter.deploy(app, { sha: sha("a"), archive: zip(SYMLINK_MARKER) }), ArchiveRejectedError)
  assert.equal(fake.queue.length, 0)
  await adapter.teardown(app)
  await assert.rejects(adapter.deploy(app, { sha: sha("a"), archive: zip("ok") }), NotFoundError)
})

test("a 429 past the retries carries Retry-After", async () => {
  const fetch429: typeof fetch = async () =>
    new Response(JSON.stringify({ message: "slow down" }), { status: 429, headers: { "retry-after": "3" } })
  const adapter = new DokployProvider({
    url: "http://dokploy.test",
    apiKey: "k",
    projectId: "p",
    environmentId: "e",
    fetch: fetch429,
    rateLimitRetries: 0,
  })
  const error = await adapter.list({ instance: "abc123" }).catch((e: unknown) => e)
  assert.ok(error instanceof RateLimitedError)
  assert.equal(error.retryAfterMs, 3000)
})

test("ensureApp refuses a host held by any service on the panel, including other projects and compose", async () => {
  const { fake, adapter } = await setup()
  await assert.rejects(adapter.ensureApp(spec({ host: "www.example.test" })), HostConflictError)
  await assert.rejects(adapter.ensureApp(spec({ host: "STACK.example.test" })), HostConflictError)
  assert.equal(fake.called("application.create").length, 0)
})

test("a host change adds the new domain before removing the old one", async () => {
  const { fake, adapter } = await setup()
  const app = await adapter.ensureApp(spec())
  await adapter.ensureApp(spec({ host: "moved.preview.test" }))
  const writes = fake.calls
    .filter((c) => c.procedure.startsWith("domain.") && c.method === "POST")
    .map((c) => c.procedure)
  assert.deepEqual(writes, ["domain.create", "domain.create", "domain.delete"])
  assert.equal(fake.domainOf(app.id)?.host, "moved.preview.test")
})

test("snapshotContainers changes once a new build is serving", async () => {
  const { fake, adapter } = await setup()
  const app = await adapter.ensureApp(spec())
  await adapter.deploy(app, { sha: sha("a"), archive: zip("ok") })
  fake.drain()
  const before = await adapter.snapshotContainers(app)
  await adapter.deploy(app, { sha: sha("b"), archive: zip("ok") })
  fake.drain()
  assert.notDeepEqual(await adapter.snapshotContainers(app), before)
})

test("status finds the deploy's row without trusting Dokploy's clock", async () => {
  const { fake, adapter } = await setup()
  fake.clockSkewMs = -60_000
  const app = await adapter.ensureApp(spec())
  const deploy = await adapter.deploy(app, { sha: sha("a"), archive: zip("ok") })
  fake.drain()
  assert.equal((await adapter.status(deploy)).state, "ready")
})

test("deploy refuses while the app has a build queued, since the upload replaces its code", async () => {
  const { fake, adapter } = await setup()
  const app = await adapter.ensureApp(spec())
  await adapter.deploy(app, { sha: sha("a"), archive: zip("ok") })
  await assert.rejects(adapter.deploy(app, { sha: sha("b"), archive: zip("ok") }), BusyError)
  assert.equal(fake.called("application.dropDeployment").length, 1)
})

test("a Dokploy restart reads as lost, for running and queued deploys alike", async () => {
  const { fake, adapter } = await setup()
  const a = await adapter.ensureApp(spec({ app: "a" }))
  const b = await adapter.ensureApp(spec({ app: "b" }))
  const running = await adapter.deploy(a, { sha: sha("a"), archive: zip("ok") })
  const queued = await adapter.deploy(b, { sha: sha("b"), archive: zip("ok") })
  fake.advance()
  fake.restart()
  assert.equal((await adapter.status(running)).state, "lost")
  assert.equal((await adapter.status(queued)).state, "lost")
})

test("queue position only counts jobs bound for the same server", async () => {
  const { fake, adapter: local } = await setup()
  const remote = new DokployProvider({
    url: fake.url,
    apiKey: fake.apiKey,
    projectId: fake.projectId,
    environmentId: fake.environmentId,
    serverId: "srv-previews",
    pollMs: 5,
  })
  const prod = await local.ensureApp(spec({ app: "prod" }))
  const preview = await remote.ensureApp(spec({ app: "preview" }))
  await local.deploy(prod, { sha: sha("a"), archive: zip("ok") })
  const deploy = await remote.deploy(preview, { sha: sha("b"), archive: zip("ok") })
  assert.deepEqual(await remote.status(deploy), { state: "queued", ahead: 0 })
})

test("a 429 is retried after Retry-After", async () => {
  let calls = 0
  const limited: typeof fetch = async () => {
    calls += 1
    return calls === 1
      ? new Response("{}", { status: 429, headers: { "retry-after": "0" } })
      : new Response(JSON.stringify({ environments: [] }))
  }
  const options = { url: "http://dokploy.test", apiKey: "k", projectId: "p", environmentId: "e" }
  assert.deepEqual(await new DokployProvider({ ...options, fetch: limited }).list({ instance: "abc123" }), [])
  assert.equal(calls, 2)
})

test("snapshotContainers reads health from Docker's status text", async () => {
  const { fake, adapter } = await setup()
  const app = await adapter.ensureApp(spec())
  await adapter.deploy(app, { sha: sha("a"), archive: zip("ok") })
  fake.drain()
  const health = async (status: string) => {
    fake.containerStatus = status
    const [container] = await adapter.snapshotContainers(app)
    assert.equal(container?.running, true)
    return container?.health
  }
  assert.equal(await health("Up 19 hours (healthy)"), "healthy")
  assert.equal(await health("Up 3 seconds (unhealthy)"), "unhealthy")
  assert.equal(await health("Up 2 seconds (health: starting)"), "starting")
  assert.equal(await health("Up 5 seconds"), "none")
})

test("image prune is refused unless the server is declared preview-only", async () => {
  const { fake, adapter } = await setup()
  await assert.rejects(adapter.pruneImages(), ProviderError)
  assert.equal(fake.calls.filter((c) => c.procedure.startsWith("settings.")).length, 0)
})

test("teardown does not take a 404 from delete as proof the app is gone", async () => {
  const notFound: typeof fetch = (input, init) =>
    String(input).includes("application.delete")
      ? Promise.resolve(new Response(JSON.stringify({ message: "Not Found" }), { status: 404 }))
      : fetch(input, init)
  const { fake, adapter } = await setup({ fetch: notFound })
  const app = await adapter.ensureApp(spec())
  await assert.rejects(adapter.teardown(app), ProviderError)
  assert.ok(fake.apps.has(app.id))
})

test("cancel refuses when the job starts between its check and cleanQueues", async () => {
  let fake: FakeDokploy | undefined
  const startFirst: typeof fetch = (input, init) => {
    if (String(input).endsWith("/application.cleanQueues")) fake!.advance()
    return fetch(input, init)
  }
  const { fake: started, adapter } = await setup({ fetch: startFirst })
  fake = started
  const app = await adapter.ensureApp(spec())
  const deploy = await adapter.deploy(app, { sha: sha("a"), archive: zip("ok") })
  await assert.rejects(adapter.cancel(deploy), /started the build before it could be cancelled/)
  assert.equal((await adapter.status(deploy)).state, "building")
})

test("status reads the queue before the rows, so a job finishing between the reads is not lost", async () => {
  let fake: FakeDokploy | undefined
  let armed = false
  const between: typeof fetch = async (input, init) => {
    const res = await fetch(input, init)
    const path = new URL(String(input)).pathname
    if (armed && (path.endsWith("/deployment.queueList") || path.endsWith("/deployment.all"))) {
      armed = false
      fake!.drain()
    }
    return res
  }
  const { fake: started, adapter } = await setup({ fetch: between })
  fake = started
  const app = await adapter.ensureApp(spec())
  const deploy = await adapter.deploy(app, { sha: sha("a"), archive: zip("ok") })
  armed = true
  assert.equal((await adapter.status(deploy)).state, "ready")
})

test("a build running past stuckBuildMs stays building with a note", async () => {
  const { fake, adapter } = await setup({ stuckBuildMs: 1 })
  const app = await adapter.ensureApp(spec())
  const deploy = await adapter.deploy(app, { sha: sha("a"), archive: zip("ok") })
  fake.advance()
  await sleep(10)
  const status = await adapter.status(deploy)
  assert.equal(status.state, "building")
  assert.match(status.error ?? "", /cannot be cancelled/)
})

test("teardown gives up at its deadline behind a hung build", { timeout: 5000 }, async () => {
  const { fake, adapter } = await setup({ teardownTimeoutMs: 50 })
  const app = await adapter.ensureApp(spec())
  await adapter.deploy(app, { sha: sha("a"), archive: zip("ok") })
  fake.advance()
  await assert.rejects(adapter.teardown(app), /still has a build in flight/)
  assert.ok(fake.apps.has(app.id))
})

test("teardown drops a queued build instead of waiting behind another app's hung one", { timeout: 5000 }, async () => {
  const { fake, adapter } = await setup({ teardownTimeoutMs: 2000 })
  const hung = await adapter.ensureApp(spec({ app: "hung" }))
  const mine = await adapter.ensureApp(spec({ app: "mine" }))
  await adapter.deploy(hung, { sha: sha("a"), archive: zip("ok") })
  fake.advance()
  await adapter.deploy(mine, { sha: sha("b"), archive: zip("ok") })
  await adapter.teardown(mine)
  assert.equal(fake.apps.has(mine.id), false)
  assert.ok(!fake.queue.some((j) => j.data.applicationId === mine.id))
})

test("teardown fails when Dokploy deletes the row but leaves the service running", async () => {
  const { fake, adapter } = await setup({ teardownTimeoutMs: 50 })
  const app = await adapter.ensureApp(spec())
  fake.leaveServiceOnDelete = true
  await assert.rejects(adapter.teardown(app), /containers still run/)
})

test("a 429 waits what Retry-After asks, capped at 30 s", async () => {
  const waits: number[] = []
  const limited = (retryAfter: string): typeof fetch => {
    let calls = 0
    return async () => {
      calls += 1
      return calls === 1
        ? new Response("{}", { status: 429, headers: { "retry-after": retryAfter } })
        : new Response(JSON.stringify({ environments: [] }))
    }
  }
  const options = { url: "http://dokploy.test", apiKey: "k", projectId: "p", environmentId: "e" }
  const sleep = async (ms: number) => {
    waits.push(ms)
  }
  await new DokployProvider({ ...options, sleep, fetch: limited("2") }).list({ instance: "abc123" })
  await new DokployProvider({ ...options, sleep, fetch: limited("3600") }).list({ instance: "abc123" })
  assert.deepEqual(waits, [2000, 30_000])
})

test("streamLogs authenticates the socket and names the server, so it never falls back to polling", async () => {
  const { fake, adapter } = await setup({ serverId: "srv-previews" })
  const app = await adapter.ensureApp(spec())
  const deploy = await adapter.deploy(app, { sha: sha("a"), archive: zip("ok") })
  fake.drain()
  const lines: string[] = []
  for await (const line of adapter.streamLogs(deploy, new AbortController().signal)) lines.push(line)
  assert.deepEqual(lines, ["Initializing deployment", "Building image", "Docker Deployed: done"])
  assert.deepEqual(
    fake.sockets.map(({ at: _, ...socket }) => socket),
    [{ apiKey: fake.apiKey, serverId: "srv-previews" }],
  )
  assert.deepEqual(fake.called("deployment.readLogs"), [])
})

test("an upload that outlasts uploadTimeoutMs is reported as a slow upload", { timeout: 5000 }, async () => {
  const hang: typeof fetch = (input, init) =>
    String(input).includes("dropDeployment")
      ? new Promise((_, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal?.reason)))
      : fetch(input, init)
  const { adapter } = await setup({ fetch: hang, uploadTimeoutMs: 50 })
  const app = await adapter.ensureApp(spec())
  await assert.rejects(adapter.deploy(app, { sha: sha("a"), archive: zip("ok") }), /did not finish in 0.05 s/)
})

test("a proxy 502 or 504 on upload is reported as a slow upload", async () => {
  for (const status of [502, 504]) {
    const cut: typeof fetch = (input, init) =>
      String(input).includes("dropDeployment")
        ? Promise.resolve(new Response("Bad Gateway", { status }))
        : fetch(input, init)
    const { adapter } = await setup({ fetch: cut })
    const app = await adapter.ensureApp(spec())
    await assert.rejects(adapter.deploy(app, { sha: sha("a"), archive: zip("ok") }), /run Pullcast next to Dokploy/)
  }
})

test("teardown waits for a job that started before Dokploy wrote its row", { timeout: 5000 }, async () => {
  const { fake, adapter } = await setup({ teardownTimeoutMs: 50 })
  const app = await adapter.ensureApp(spec())
  await adapter.deploy(app, { sha: sha("a"), archive: zip("ok") })
  fake.queue[0]!.state = "active"
  await assert.rejects(adapter.teardown(app), /still has a build in flight/)
  assert.ok(fake.apps.has(app.id))
})

test("teardown drops a second job queued behind the running one, so it never builds", async () => {
  const { fake, adapter } = await setup()
  const app = await adapter.ensureApp(spec())
  await adapter.deploy(app, { sha: sha("a"), archive: zip("ok") })
  fake.advance()
  await adapter.client.upload(app.id, zip("ok"), 1000)
  const teardown = adapter.teardown(app)
  await until(() => fake.called("application.cleanQueues").length === 1, "cleanQueues")
  fake.drain()
  await teardown
  assert.equal(fake.rows.filter((r) => r.applicationId === app.id).length, 1)
})

test("teardown passes on why Dokploy refused the delete", async () => {
  const refuse: typeof fetch = (input, init) =>
    String(input).includes("application.delete")
      ? Promise.resolve(new Response(JSON.stringify({ message: "boom" }), { status: 500 }))
      : fetch(input, init)
  const { adapter } = await setup({ fetch: refuse })
  const app = await adapter.ensureApp(spec())
  await assert.rejects(adapter.teardown(app), /boom/)
})

test("an https or certificate change updates the existing domain", async () => {
  const { fake, adapter } = await setup()
  const app = await adapter.ensureApp(spec())
  const plain = new DokployProvider({
    url: fake.url,
    apiKey: fake.apiKey,
    projectId: fake.projectId,
    environmentId: fake.environmentId,
    domain: { https: false, certificateType: "none" },
  })
  await plain.ensureApp(spec())
  assert.equal(fake.domainOf(app.id)?.https, false)
  assert.equal(fake.domainOf(app.id)?.certificateType, "none")
})

test("an archive of exactly maxArchiveBytes is uploaded", async () => {
  const { fake, adapter } = await setup({ maxArchiveBytes: 100 })
  const app = await adapter.ensureApp(spec())
  await adapter.deploy(app, { sha: sha("a"), archive: new Uint8Array(100) })
  assert.equal(fake.called("application.dropDeployment").length, 1)
})

test("jobs queued in the same millisecond are not counted ahead of each other", async () => {
  const { fake, adapter } = await setup()
  const a = await adapter.ensureApp(spec({ app: "a" }))
  const b = await adapter.ensureApp(spec({ app: "b" }))
  const first = await adapter.deploy(a, { sha: sha("a"), archive: zip("ok") })
  const second = await adapter.deploy(b, { sha: sha("b"), archive: zip("ok") })
  fake.queue[1]!.timestamp = fake.queue[0]!.timestamp
  assert.equal((await adapter.status(first)).ahead, 0)
  assert.equal((await adapter.status(second)).ahead, 0)
})

test("ensureApp compares hosts without case and checks same-named apps in other projects", async () => {
  const { fake, adapter } = await setup()
  const removeMixed = fake.addForeignApp("Foreign.Example.Test")
  await assert.rejects(adapter.ensureApp(spec({ host: "foreign.example.test" })), HostConflictError)
  removeMixed()
  fake.addForeignApp(spec().host, "pc-abc123-42-pr7-web")
  await assert.rejects(adapter.ensureApp(spec()), HostConflictError)
})

test("streamLogs splits CRLF lines", async () => {
  const { fake, adapter } = await setup()
  const app = await adapter.ensureApp(spec())
  const deploy = await adapter.deploy(app, { sha: sha("a"), archive: zip("ok") })
  fake.drain()
  fake.logs.set(fake.rows.at(-1)!.logPath, "one\r\ntwo\r\n")
  const lines: string[] = []
  for await (const line of adapter.streamLogs(deploy, new AbortController().signal)) lines.push(line)
  assert.deepEqual(lines, ["one", "two"])
})

test("streamLogs opens no socket for a row without a log file", async () => {
  const { fake, adapter } = await setup()
  const app = await adapter.ensureApp(spec())
  const deploy = await adapter.deploy(app, { sha: sha("a"), archive: zip("ok") })
  fake.drain()
  fake.rows.at(-1)!.logPath = ""
  for await (const _ of adapter.streamLogs(deploy, new AbortController().signal)) assert.fail("no log expected")
  assert.deepEqual(fake.sockets, [])
})

test("streamLogs ends quietly when aborted during a request", async () => {
  const abort = new AbortController()
  let polls = 0
  const abortMidPoll: typeof fetch = (input, init) => {
    if (String(input).endsWith("/deployment.queueList") && ++polls === 3) abort.abort()
    return fetch(input, init)
  }
  const { adapter } = await setup({ fetch: abortMidPoll })
  const app = await adapter.ensureApp(spec())
  const deploy = await adapter.deploy(app, { sha: sha("a"), archive: zip("ok") })
  for await (const _ of adapter.streamLogs(deploy, abort.signal)) assert.fail("no log expected")
  assert.ok(abort.signal.aborted)
})

test("a remote server's containers are read with its serverId", async () => {
  const { fake, adapter } = await setup({ serverId: "srv-previews" })
  const app = await adapter.ensureApp(spec())
  await adapter.deploy(app, { sha: sha("a"), archive: zip("ok") })
  fake.drain()
  assert.equal((await adapter.snapshotContainers(app)).length, 1)
})

test("image prune on a preview-only server clears unused images and the build cache there", async () => {
  const { fake, adapter } = await setup({ serverId: "srv-previews", dedicatedPreviewServer: true })
  await adapter.pruneImages()
  assert.deepEqual(
    fake.calls.filter((c) => c.procedure.startsWith("settings.")).map((c) => [c.procedure, c.body]),
    [
      ["settings.cleanUnusedImages", { serverId: "srv-previews" }],
      ["settings.cleanDockerBuilder", { serverId: "srv-previews" }],
    ],
  )
})

test("ensureApp finds the app by name when create answers without it", async () => {
  const empty: typeof fetch = async (input, init) => {
    const res = await fetch(input, init)
    return String(input).endsWith("/application.create") ? new Response("") : res
  }
  const { fake, adapter } = await setup({ fetch: empty })
  const app = await adapter.ensureApp(spec())
  assert.ok(fake.apps.has(app.id))
})

test("a teardown retry after Dokploy dropped the row still finds the running service", async () => {
  const { fake, make, adapter } = await setup({ teardownTimeoutMs: 50 })
  const app = await adapter.ensureApp(spec())
  await adapter.deploy(app, { sha: sha("a"), archive: zip("ok") })
  fake.drain()
  fake.leaveServiceOnDelete = true
  await assert.rejects(adapter.teardown(app), /containers still run/)
  await assert.rejects(adapter.teardown(app), /containers still run/)
  await assert.rejects(make().teardown(app), /containers still run/)
})

test("teardown after a restart ignores another app's containers that share the name prefix", async () => {
  const { fake, make, adapter } = await setup()
  const web = await adapter.ensureApp(spec({ app: "web" }))
  const api = await adapter.ensureApp(spec({ app: "web-api" }))
  await adapter.deploy(api, { sha: sha("a"), archive: zip("ok") })
  fake.drain()
  fake.apps.delete(web.id)
  await make().teardown(web)
  assert.ok(fake.apps.has(api.id))
})

test("an aborted log stream closes its socket even when nobody pulls again", async () => {
  const { fake, adapter } = await setup()
  const app = await adapter.ensureApp(spec())
  const deploy = await adapter.deploy(app, { sha: sha("a"), archive: zip("ok") })
  fake.advance()
  const abort = new AbortController()
  const logs = adapter.streamLogs(deploy, abort.signal)[Symbol.asyncIterator]()
  assert.equal((await logs.next()).value, "Initializing deployment")
  abort.abort()
  await until(() => fake.openSockets === 0, "the socket to close")
  assert.equal((await logs.next()).done, true)
})

test("an aborted teardown stops waiting for the build", { timeout: 5000 }, async () => {
  const { fake, adapter } = await setup({ pollMs: 60_000 })
  const app = await adapter.ensureApp(spec())
  await adapter.deploy(app, { sha: sha("a"), archive: zip("ok") })
  fake.advance()
  const abort = new AbortController()
  const reads = fake.called("deployment.all").length
  const teardown = adapter.teardown(app, abort.signal)
  await until(() => fake.called("deployment.all").length > reads, "the first poll")
  await sleep(20)
  abort.abort()
  await assert.rejects(teardown, { name: "AbortError" })
  assert.ok(fake.apps.has(app.id))
})

test("a caller abort during upload is not reported as a slow upload", { timeout: 5000 }, async () => {
  const abort = new AbortController()
  const hang: typeof fetch = (input, init) => {
    if (!String(input).includes("dropDeployment")) return fetch(input, init)
    abort.abort()
    return new Promise((_, reject) => {
      if (init?.signal?.aborted) reject(init.signal.reason)
      init?.signal?.addEventListener("abort", () => reject(init.signal?.reason))
    })
  }
  const { adapter } = await setup({ fetch: hang })
  const app = await adapter.ensureApp(spec())
  await assert.rejects(adapter.deploy(app, { sha: sha("a"), archive: zip("ok") }, abort.signal), { name: "AbortError" })
})

test("calls made with an aborted signal never reach Dokploy", async () => {
  const { fake, adapter } = await setup()
  const app = await adapter.ensureApp(spec())
  const deploy = await adapter.deploy(app, { sha: sha("a"), archive: zip("ok") })
  const before = fake.calls.length
  const aborted = AbortSignal.abort()
  await assert.rejects(adapter.status(deploy, aborted), { name: "AbortError" })
  await assert.rejects(adapter.list({ instance: "abc123" }, aborted), { name: "AbortError" })
  await assert.rejects(adapter.ensureApp(spec(), aborted), { name: "AbortError" })
  assert.equal(fake.calls.length, before)
})

test("concurrent deploys of one app upload once and refuse the other", async () => {
  const { fake, adapter } = await setup()
  const app = await adapter.ensureApp(spec())
  const results = await Promise.allSettled([
    adapter.deploy(app, { sha: sha("a"), archive: zip("ok") }),
    adapter.deploy(app, { sha: sha("b"), archive: zip("ok") }),
  ])
  assert.deepEqual(
    results.map((r) => r.status),
    ["fulfilled", "rejected"],
  )
  assert.equal(fake.called("application.dropDeployment").length, 1)
})

test("an ensureApp queued behind a failed one for the same name still runs", async () => {
  const { adapter } = await setup()
  const [failed, ok] = await Promise.allSettled([
    adapter.ensureApp(spec({ host: "www.example.test" })),
    adapter.ensureApp(spec()),
  ])
  assert.equal(failed.status, "rejected")
  assert.equal(ok.status, "fulfilled")
})

test("a stopped container reads as not running", async () => {
  const { fake, adapter } = await setup()
  const app = await adapter.ensureApp(spec())
  await adapter.deploy(app, { sha: sha("a"), archive: zip("ok") })
  fake.drain()
  fake.containerState = "exited"
  assert.equal((await adapter.snapshotContainers(app))[0]?.running, false)
})

test("a failed row's own errorMessage wins over the log, and an unreadable log still gives a reason", async () => {
  const noLogs: typeof fetch = (input, init) =>
    String(input).includes("deployment.readLogs")
      ? Promise.resolve(new Response(JSON.stringify({ message: "log gone" }), { status: 500 }))
      : fetch(input, init)
  const { fake, adapter } = await setup({ fetch: noLogs })
  const app = await adapter.ensureApp(spec())
  const deploy = await adapter.deploy(app, { sha: sha("a"), archive: zip(FAIL_MARKER) })
  fake.drain()
  assert.match((await adapter.status(deploy)).error ?? "", /log could not be read.*log gone/)
  fake.rows.at(-1)!.errorMessage = "could not write the log"
  assert.equal((await adapter.status(deploy)).error, "could not write the log")
})

test("a log stream ends quietly when the app is torn down under it", async () => {
  const { fake, adapter } = await setup()
  const app = await adapter.ensureApp(spec())
  const deploy = await adapter.deploy(app, { sha: sha("a"), archive: zip("ok") })
  fake.apps.delete(app.id)
  for await (const _ of adapter.streamLogs(deploy, new AbortController().signal)) assert.fail("no log expected")
})

test("an aborted teardown stops waiting for a leftover service", { timeout: 5000 }, async () => {
  const { fake, adapter } = await setup({ pollMs: 60_000 })
  const app = await adapter.ensureApp(spec())
  fake.leaveServiceOnDelete = true
  const abort = new AbortController()
  const teardown = adapter.teardown(app, abort.signal)
  await until(() => fake.called("docker.getContainersByAppNameMatch").length > 0, "the first container check")
  // By now teardown sleeps until the next check, so the abort has to reach that sleep.
  await sleep(50)
  abort.abort()
  await assert.rejects(teardown, { name: "AbortError" })
})

test("teardown does not wait on a leftover container that has stopped", async () => {
  const { fake, adapter } = await setup({ teardownTimeoutMs: 50 })
  const app = await adapter.ensureApp(spec())
  fake.leaveServiceOnDelete = true
  fake.containerState = "exited"
  await adapter.teardown(app)
  assert.equal(fake.apps.has(app.id), false)
})

test("an ensureApp waiting behind another for the same name rejects on its own abort", { timeout: 5000 }, async () => {
  let release = () => {}
  const held = new Promise<void>((resolve) => {
    release = resolve
  })
  const slow: typeof fetch = async (input, init) => {
    if (String(input).includes("project.all")) await held
    return fetch(input, init)
  }
  const { adapter } = await setup({ fetch: slow })
  const first = adapter.ensureApp(spec())
  const abort = new AbortController()
  const second = adapter.ensureApp(spec(), abort.signal)
  abort.abort()
  await assert.rejects(second, { name: "AbortError" })
  release()
  await first
})

test("an ensureApp that is already aborted rejects at once, not when its turn comes", { timeout: 5000 }, async () => {
  let release = () => {}
  const held = new Promise<void>((resolve) => {
    release = resolve
  })
  const slow: typeof fetch = async (input, init) => {
    if (String(input).includes("project.all")) await held
    return fetch(input, init)
  }
  const { adapter } = await setup({ fetch: slow })
  const first = adapter.ensureApp(spec())
  const second = adapter.ensureApp(spec(), AbortSignal.abort())
  const outcome = await Promise.race([
    second.then(
      () => "resolved",
      (e: Error) => e.name,
    ),
    sleep(200).then(() => "waiting"),
  ])
  assert.equal(outcome, "AbortError")
  release()
  await first
})

test("a failed row's own errorMessage is cut on a code point and loses C1 controls", async () => {
  const { fake, adapter } = await setup()
  const app = await adapter.ensureApp(spec())
  const deploy = await adapter.deploy(app, { sha: sha("a"), archive: zip(FAIL_MARKER) })
  fake.drain()
  fake.rows.at(-1)!.errorMessage = `\u009b31ma${"\u{1F600}".repeat(3000)}`
  const error = (await adapter.status(deploy)).error ?? ""
  assert.ok(error.isWellFormed(), "no lone surrogate")
  assert.ok(!/[\x80-\x9f]/.test(error))
  assert.equal(Array.from(error).length, 2001)
})

test("a failed row's own errorMessage is stripped of terminal bytes and capped", async () => {
  const { fake, adapter } = await setup()
  const app = await adapter.ensureApp(spec())
  const deploy = await adapter.deploy(app, { sha: sha("a"), archive: zip(FAIL_MARKER) })
  fake.drain()
  fake.rows.at(-1)!.errorMessage = `\x1b[31m${"x".repeat(3000)}\x07\x1b[0m`
  const error = (await adapter.status(deploy)).error ?? ""
  assert.ok(error.length <= 2001)
  assert.ok(!error.includes("\x07") && !error.includes("\x1b"))
})

test("two apps asking for one host at once can't both get it", async () => {
  const { adapter } = await setup()
  const host = "shared.preview.test"
  const results = await Promise.allSettled([
    adapter.ensureApp(spec({ app: "web", host })),
    adapter.ensureApp(spec({ app: "api", host })),
  ])
  assert.deepEqual(results.map((r) => r.status).sort(), ["fulfilled", "rejected"])
  assert.ok(results.some((r) => r.status === "rejected" && r.reason instanceof HostConflictError))
})

test("hosts that differ only in case take the same lock", async () => {
  const { adapter } = await setup()
  const results = await Promise.allSettled([
    adapter.ensureApp(spec({ app: "web", host: "Shared.preview.test" })),
    adapter.ensureApp(spec({ app: "api", host: "shared.preview.test" })),
  ])
  assert.deepEqual(results.map((r) => r.status).sort(), ["fulfilled", "rejected"])
})

test("teardown of a gone app ignores a sibling named with one more 6-character segment", async () => {
  const { fake, make, adapter } = await setup({ teardownTimeoutMs: 50 })
  const web = await adapter.ensureApp(spec({ app: "web" }))
  const backup = await adapter.ensureApp(spec({ app: "web-backup", host: "backup.preview.test" }))
  await adapter.deploy(backup, { sha: sha("a"), archive: zip("ok") })
  fake.drain()
  fake.apps.delete(web.id)
  await make().teardown(web)
})

test("teardown after a restart tells a long name's containers from its sibling's", async () => {
  const long = "a".repeat(40)
  const { fake, make, adapter } = await setup({ teardownTimeoutMs: 50 })
  const one = await adapter.ensureApp(spec({ app: `${long}-one` }))
  const two = await adapter.ensureApp(spec({ app: `${long}-two` }))
  await adapter.deploy(two, { sha: sha("a"), archive: zip("ok") })
  fake.drain()
  fake.apps.delete(one.id)
  await make().teardown(one)
  const base = fake.apps.get(two.id)!.appName.slice(0, -7)
  fake.strayServices.push(`${base}-zzzzzz`)
  await assert.rejects(make().teardown(one), /can't be told/)
})

test("a polled log with a full window says so before any of its lines, then stops", {
  timeout: 10_000,
}, async () => {
  const withoutKey = class extends WebSocket {
    constructor(url: URL) {
      super(url)
    }
  }
  const { fake, adapter } = await setup({ WebSocket: withoutKey })
  const app = await adapter.ensureApp(spec())
  const deploy = await adapter.deploy(app, { sha: sha("a"), archive: zip("ok") })
  fake.advance()
  const row = fake.rows.at(-1)!
  const numbered = (from: number, to: number) =>
    Array.from({ length: to - from }, (_, i) => `line ${from + i}\n`).join("")
  fake.logs.set(row.logPath, numbered(0, 10_000))
  const lines: string[] = []
  for await (const line of adapter.streamLogs(deploy, new AbortController().signal)) {
    lines.push(line)
    if (lines.length === 10_000) fake.logs.set(row.logPath, fake.logs.get(row.logPath)! + numbered(10_000, 10_015))
  }
  assert.equal(lines.length, 10_001)
  assert.match(lines[0]!, /at least 10,000 lines/)
  assert.equal(lines[1], "line 0")
  assert.equal(lines.at(-1), "line 9999")
})

const numberedLines = (from: number, to: number) =>
  Array.from({ length: to - from }, (_, i) => `line ${from + i}\n`).join("")

const rejectedKey = class extends WebSocket {
  constructor(url: URL) {
    super(url)
  }
}

test("a dropped log socket reconnects and skips the replayed lines, past 10,000 lines too", {
  timeout: 10_000,
}, async () => {
  const { fake, adapter } = await setup()
  const app = await adapter.ensureApp(spec())
  const deploy = await adapter.deploy(app, { sha: sha("a"), archive: zip("ok") })
  fake.advance()
  const row = fake.rows.at(-1)!
  fake.logs.set(row.logPath, numberedLines(0, 10_005))
  const lines: string[] = []
  for await (const line of adapter.streamLogs(deploy, new AbortController().signal)) {
    lines.push(line)
    if (lines.length === 10_005) {
      fake.dropSockets()
      fake.appendLog(row.logPath, numberedLines(10_005, 10_015))
    }
    if (lines.length === 10_015) fake.drain()
  }
  assert.equal(lines.length, 10_016)
  assert.equal(new Set(lines).size, 10_016)
  assert.equal(lines[10_014], "line 10014")
  assert.equal(lines.at(-1), "Docker Deployed: done")
})

test("a character split across two socket frames is decoded whole", async () => {
  const bytes = new TextEncoder().encode("héllo\n")
  const split = class extends EventTarget {
    readonly CONNECTING = 0
    readonly OPEN = 1
    readyState = 1
    binaryType = "blob"
    constructor(_url: URL) {
      super()
      setTimeout(() => {
        for (const part of [bytes.slice(0, 2), bytes.slice(2)])
          this.dispatchEvent(new MessageEvent("message", { data: part.buffer }))
      }, 1)
    }
    close() {
      this.readyState = 3
    }
  }
  const { fake, adapter } = await setup({ WebSocket: split as unknown as WebSocketWithHeaders })
  const app = await adapter.ensureApp(spec())
  const deploy = await adapter.deploy(app, { sha: sha("a"), archive: zip("ok") })
  fake.drain()
  const lines: string[] = []
  for await (const line of adapter.streamLogs(deploy, new AbortController().signal)) lines.push(line)
  assert.deepEqual(lines, ["héllo"])
})

test("trailing blank lines come out the same from the socket and from polling", async () => {
  const read = async (WebSocket?: typeof rejectedKey) => {
    const { fake, adapter } = await setup(WebSocket ? { WebSocket } : {})
    const app = await adapter.ensureApp(spec())
    const deploy = await adapter.deploy(app, { sha: sha("a"), archive: zip("ok") })
    fake.drain()
    fake.logs.set(fake.rows.at(-1)!.logPath, "a\n\nb\n\n\n")
    const lines: string[] = []
    for await (const line of adapter.streamLogs(deploy, new AbortController().signal)) lines.push(line)
    return lines
  }
  assert.deepEqual(await read(), ["a", "", "b", "", ""])
  assert.deepEqual(await read(rejectedKey), ["a", "", "b", "", ""])
})

test("a polled log of 9,999 lines has no note", { timeout: 10_000 }, async () => {
  const { fake, adapter } = await setup({ WebSocket: rejectedKey })
  const app = await adapter.ensureApp(spec())
  const deploy = await adapter.deploy(app, { sha: sha("a"), archive: zip("ok") })
  fake.drain()
  fake.logs.set(fake.rows.at(-1)!.logPath, numberedLines(0, 9_999))
  const lines: string[] = []
  for await (const line of adapter.streamLogs(deploy, new AbortController().signal)) lines.push(line)
  assert.equal(lines.length, 9_999)
  assert.equal(lines.at(-1), "line 9998")
})

test("a polled log that fills its window between polls gives the note, not shifted lines", {
  timeout: 10_000,
}, async () => {
  const { fake, adapter } = await setup({ WebSocket: rejectedKey })
  const app = await adapter.ensureApp(spec())
  const deploy = await adapter.deploy(app, { sha: sha("a"), archive: zip("ok") })
  fake.advance()
  const row = fake.rows.at(-1)!
  fake.logs.set(row.logPath, numberedLines(0, 9_995))
  const lines: string[] = []
  for await (const line of adapter.streamLogs(deploy, new AbortController().signal)) {
    lines.push(line)
    if (lines.length === 9_995) fake.logs.set(row.logPath, fake.logs.get(row.logPath)! + numberedLines(9_995, 10_010))
  }
  assert.equal(lines.length, 9_996)
  assert.match(lines.at(-1)!, /at least 10,000 lines/)
})

test("a socket that drops and then refuses the reconnect hands its count to polling", async () => {
  const { fake, adapter } = await setup()
  const app = await adapter.ensureApp(spec())
  const deploy = await adapter.deploy(app, { sha: sha("a"), archive: zip("ok") })
  fake.advance()
  const lines: string[] = []
  for await (const line of adapter.streamLogs(deploy, new AbortController().signal)) {
    lines.push(line)
    if (lines.length === 2) {
      fake.refuseSockets = true
      fake.dropSockets()
      setTimeout(() => fake.drain(), 50)
    }
  }
  assert.deepEqual(lines, ["Initializing deployment", "Building image", "Docker Deployed: done"])
})

const fileLines = (text: string): string[] => {
  const lines = text.split("\n")
  if (lines.at(-1) === "") lines.pop()
  return lines
}

async function followRunning(options: Partial<DokployOptions> = {}) {
  const { fake, adapter } = await setup(options)
  const app = await adapter.ensureApp(spec())
  const deploy = await adapter.deploy(app, { sha: sha("a"), archive: zip("ok") })
  fake.advance()
  const row = fake.rows.at(-1)!
  const lines: string[] = []
  const done = (async () => {
    for await (const line of adapter.streamLogs(deploy, new AbortController().signal)) lines.push(line)
  })()
  return { fake, row, lines, done }
}

test("a socket that drops while the build-end check is in flight still delivers the last lines", async () => {
  let armed = false
  let server: FakeDokploy | undefined
  let logPath = ""
  const racing: typeof fetch = async (input, init) => {
    if (armed && String(input).includes("deployment.all") && server) {
      armed = false
      server.dropSockets()
      server.appendLog(logPath, "tail one\ntail two\n")
      server.drain()
      await sleep(15)
    }
    return fetch(input, init)
  }
  const { fake, row, lines, done } = await followRunning({ fetch: racing, pollMs: 20 })
  server = fake
  logPath = row.logPath
  await until(() => lines.length >= 2, "first lines")
  await sleep(50)
  armed = true
  await done
  assert.deepEqual(lines, fileLines(fake.logs.get(row.logPath)!))
})

test("drops that each bring new lines never use up the reconnects", { timeout: 10_000 }, async () => {
  const { fake, row, lines, done } = await followRunning()
  let drops = 0
  fake.appendLog(row.logPath, "chunk 0\n")
  await until(() => lines.includes("chunk 0"), "chunk 0")
  for (drops = 1; drops <= 8; drops++) {
    fake.dropSockets()
    fake.appendLog(row.logPath, `chunk ${drops}\n`)
    await until(() => lines.includes(`chunk ${drops}`), `chunk ${drops}`)
  }
  fake.drain()
  await done
  assert.deepEqual(lines, fileLines(fake.logs.get(row.logPath)!))
  assert.equal(fake.called("deployment.readLogs").length, 0, "fell back to polling")
  assert.equal(fake.sockets.length, 9)
})

test("sockets that drop with nothing new reconnect five times with doubling waits, then poll", {
  timeout: 10_000,
}, async () => {
  const { fake, row, lines, done } = await followRunning({ pollMs: 30 })
  while (fake.called("deployment.readLogs").length === 0) {
    await until(() => fake.openSockets > 0 || fake.called("deployment.readLogs").length > 0, "a socket")
    await sleep(10)
    fake.dropSockets()
  }
  fake.drain()
  await done
  assert.deepEqual(lines, fileLines(fake.logs.get(row.logPath)!))
  assert.equal(fake.sockets.length, 6)
  // pollMs, then twice that each time: 30, 60, 120, 240, 480 ms, less a little timer slack.
  for (let i = 1; i < fake.sockets.length; i++) {
    const gap = fake.sockets[i]!.at - fake.sockets[i - 1]!.at
    assert.ok(gap >= 30 * 2 ** (i - 1) - 5, `reconnect ${i} came after ${gap} ms`)
  }
})

test("a last line without a line break is kept when the build ends", async () => {
  const { fake, row, lines, done } = await followRunning()
  await until(() => lines.length >= 2, "first lines")
  fake.drain()
  fake.appendLog(row.logPath, "last words")
  await done
  assert.equal(lines.at(-1), "last words")
})

test("bytes of an unfinished character at the end of the log come out as a replacement character", async () => {
  const cut = class extends EventTarget {
    readonly CONNECTING = 0
    readonly OPEN = 1
    readyState = 1
    binaryType = "blob"
    constructor(_url: URL) {
      super()
      const bytes = new Uint8Array([...new TextEncoder().encode("ok\n"), 0xc3])
      setTimeout(() => this.dispatchEvent(new MessageEvent("message", { data: bytes.buffer })), 1)
    }
    close() {
      this.readyState = 3
    }
  }
  const { fake, adapter } = await setup({ WebSocket: cut as unknown as WebSocketWithHeaders })
  const app = await adapter.ensureApp(spec())
  const deploy = await adapter.deploy(app, { sha: sha("a"), archive: zip("ok") })
  fake.drain()
  const lines: string[] = []
  for await (const line of adapter.streamLogs(deploy, new AbortController().signal)) lines.push(line)
  assert.deepEqual(lines, ["ok", "\uFFFD"])
})

test("an unhealthy build stops the preview, so a restart can't boot the broken latest image, until a good build", async () => {
  const { fake, adapter } = await setup()
  const app = await adapter.ensureApp(spec())
  await adapter.deploy(app, { sha: sha("a"), archive: zip("ok") })
  fake.drain()
  assert.equal((await adapter.snapshotContainers(app)).length, 1)
  await adapter.deploy(app, { sha: sha("b"), archive: zip("crashes on boot") })
  fake.drain()
  assert.equal(await adapter.afterUnhealthy(app), "stopped")
  assert.deepEqual(
    fake.called("application.stop").map((c) => c.body),
    [{ applicationId: app.id }],
  )
  assert.deepEqual(await adapter.snapshotContainers(app), [])
  await adapter.deploy(app, { sha: sha("c"), archive: zip("ok") })
  fake.drain()
  assert.equal((await adapter.snapshotContainers(app)).length, 1)
})
