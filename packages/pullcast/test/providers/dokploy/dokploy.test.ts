import assert from "node:assert/strict"
import { after, test } from "node:test"
import { setTimeout as sleep } from "node:timers/promises"
import { type DokployOptions, DokployProvider } from "../../../src/providers/dokploy/index.ts"
import {
  ArchiveRejectedError,
  ArchiveTooLargeError,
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
    archive: zip("ok"),
    failingArchive: zip(FAIL_MARKER),
    spec,
    describe: async (ref) => {
      const domain = fake.domainOf(ref.id)
      if (!domain) throw new NotFoundError(ref.name)
      return { port: domain.port ?? 0, host: domain.host }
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
  await adapter.deploy(app, { sha: sha("c"), archive: zip("ok") })
  fake.drain()
  assert.deepEqual(await adapter.status(deploy), { state: "failed", id: building.id, error: "Error: build failed" })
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
})

test("teardown waits out the build so Dokploy leaves no orphan service", async () => {
  const { fake, adapter } = await setup()
  const app = await adapter.ensureApp(spec())
  await adapter.deploy(app, { sha: sha("a"), archive: zip("ok") })
  fake.advance()
  const teardown = adapter.teardown(app)
  await sleep(30)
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
  await sleep(20)
  assert.equal(fake.openSockets, 0)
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
  await sleep(30)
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

test("a 429 carries Retry-After", async () => {
  const fetch429: typeof fetch = async () =>
    new Response(JSON.stringify({ message: "slow down" }), { status: 429, headers: { "retry-after": "3" } })
  const adapter = new DokployProvider({
    url: "http://dokploy.test",
    apiKey: "k",
    projectId: "p",
    environmentId: "e",
    fetch: fetch429,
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
