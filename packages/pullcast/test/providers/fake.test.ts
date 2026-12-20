import assert from "node:assert/strict"
import { test } from "node:test"
import { ArchiveTooLargeError, BusyError, NotFoundError } from "../../src/providers/errors.ts"
import { FAKE_FAILING_ARCHIVE, FakeProvider, FakeStore } from "../../src/providers/fake/index.ts"
import { type AppSpec, appName, canTeardown, parseAppName } from "../../src/providers/types.ts"
import { type ContractHarness, providerContract } from "./contract.ts"

const spec = (overrides: Partial<AppSpec> = {}): AppSpec => {
  const key = { instance: "abc123", repoId: 42, pr: 7, app: "web", ...overrides }
  return {
    ...key,
    build: { kind: "dockerfile", dockerfile: "apps/web/Dockerfile" },
    port: 3000,
    host: `${key.app}-${key.repoId}-pr${key.pr}.${key.instance}.preview.test`,
    env: {},
    memoryMb: 512,
    ...overrides,
  }
}

/** Contract harness over a fake; `make` builds each adapter over the shared store, so mutants can reuse it. */
export function fakeHarness(
  make: (store: FakeStore) => FakeProvider = (store) => new FakeProvider({ store }),
): ContractHarness {
  const store = new FakeStore()
  const adapter = make(store)
  return {
    adapter,
    restart: async () => make(store),
    loseNextCreateResponse: () => {
      store.loseNextCreate = true
    },
    settle: async () => adapter.drain(),
    untilBuilding: async (deploy) => {
      while ((await adapter.status(deploy)).state === "queued" && adapter.advance()) {}
    },
    createForeignApp: async (host) => {
      const id = store.id("foreign")
      const ref = { instance: "", repoId: 0, pr: 0, app: "website", id, name: "website-production" }
      store.apps.set(id, { ref, spec: { ...spec(), ...ref, host } })
      return async () => {
        store.apps.delete(id)
      }
    },
    queuedDeploy: adapter.idOnSubmit ? "overwrites" : "refuses",
    archive: new TextEncoder().encode("ok"),
    failingArchive: FAKE_FAILING_ARCHIVE,
    spec,
    describe: async (ref) => {
      const app = store.apps.get(ref.id)
      if (!app) throw new NotFoundError(ref.name)
      const { build } = app.spec
      return {
        port: app.spec.port,
        host: app.spec.host,
        env: Object.fromEntries(Object.entries(app.spec.env).map(([k, v]) => [k, v.value])),
        memoryMb: app.spec.memoryMb,
        build:
          build.kind === "dockerfile"
            ? `dockerfile:${build.dockerfile}`
            : build.kind === "static"
              ? `static:${build.dir}`
              : build.kind,
        healthCheck: typeof app.spec.healthCheck === "string" ? app.spec.healthCheck : null,
        protect: app.spec.protect?.username ?? null,
      }
    },
    names: async () => [...store.apps.values()].map((a) => a.ref.name),
  }
}

providerContract("fake", async () => fakeHarness())
providerContract("fake without ids on submit", async () =>
  fakeHarness((store) => new FakeProvider({ store, idOnSubmit: false })),
)

test("an upload over a queued job replaces the code it builds, like Dokploy", async () => {
  const fake = new FakeProvider()
  const app = await fake.ensureApp(spec())
  const first = await fake.deploy(app, { sha: "a".repeat(40), archive: new Uint8Array([1]) })
  await fake.deploy(app, { sha: "b".repeat(40), archive: new Uint8Array([2]) })
  fake.drain()
  assert.equal((await fake.status(first)).sha, "b".repeat(40))
})

test("deploy refuses archives over the limit and apps that are gone", async () => {
  const fake = new FakeProvider({ maxArchiveBytes: 4 })
  const app = await fake.ensureApp(spec())
  await assert.rejects(fake.deploy(app, { sha: "a".repeat(40), archive: new Uint8Array(5) }), ArchiveTooLargeError)
  await fake.teardown(app)
  await assert.rejects(fake.deploy(app, { sha: "a".repeat(40), archive: new Uint8Array(1) }), NotFoundError)
})

test("a lost job does not make teardown safe", () => {
  assert.equal(canTeardown("lost"), false)
  assert.equal(canTeardown("failed"), true)
})

test("app names round-trip one to one", () => {
  const name = appName({ instance: "abc123" }, { repoId: 42, pr: 7, app: "web-admin" })
  assert.equal(name, "pc-abc123-42-pr7-web-admin")
  assert.deepEqual(parseAppName(name), { instance: "abc123", repoId: 42, pr: 7, app: "web-admin" })
  assert.deepEqual(parseAppName("pc-abc123-42-pr7-pr9-web"), { instance: "abc123", repoId: 42, pr: 7, app: "pr9-web" })
})

test("parseAppName rejects foreign names and aliases", () => {
  for (const name of [
    "website-production",
    "pc-abc123-0042-pr0007-web",
    "pc-abc123-42-pr07-web",
    "pc-abc123-99999999999999999999-pr1-web",
    "pc-abc123-9007199254740993-pr1-web",
    "pc-abc123-42-pr7-web-",
    `pc-abc123-42-pr7-${"a".repeat(50)}`,
  ]) {
    assert.equal(parseAppName(name), null, name)
  }
})

// Without ids on submit the fake mirrors the Dokploy adapter (#50): deploy records the app's row ids as a cursor,
// a job has no row (and no id) until it starts, and status reads the oldest row the cursor did not hold. No clock.
const dokployLike = () => new FakeProvider({ idOnSubmit: false })
const src = (n: string, archive: Uint8Array = new Uint8Array([1])) => ({ sha: n.repeat(40), archive })

test("without ids on submit, a queued deploy has no id until its row exists, then status reports it", async () => {
  const fake = dokployLike()
  const app = await fake.ensureApp(spec())
  const first = await fake.deploy(app, src("a"))
  fake.drain()
  const second = await fake.deploy(app, src("b", FAKE_FAILING_ARCHIVE))
  assert.equal(first.id, undefined)
  assert.equal(second.id, undefined)
  assert.deepEqual(await fake.status(second), { state: "queued" }, "the first build's row predates this deploy")
  fake.advance()
  assert.deepEqual(await fake.status(second), { state: "building", id: fake.deploys[1]!.id, sha: "b".repeat(40) })
  fake.drain()
  assert.equal((await fake.status(second)).state, "failed")
})

test("without ids on submit, status reads the oldest new row, not a later deploy's", async () => {
  const fake = dokployLike()
  const app = await fake.ensureApp(spec())
  const first = await fake.deploy(app, src("a"))
  fake.drain()
  await fake.deploy(app, src("b", FAKE_FAILING_ARCHIVE))
  fake.drain()
  assert.deepEqual(await fake.status(first), { state: "ready", id: fake.deploys[0]!.id, sha: "a".repeat(40) })
})

test("without ids on submit, another app's rows are never read", async () => {
  const fake = dokployLike()
  const web = await fake.ensureApp(spec())
  const api = await fake.ensureApp(spec({ app: "api" }))
  const mine = await fake.deploy(web, src("a"))
  await fake.deploy(api, src("b"))
  fake.store.deploys.reverse()
  fake.advance()
  assert.deepEqual(await fake.status(mine), { state: "queued" })
})

test("without ids on submit, a second deploy is refused while one is queued or building", async () => {
  const fake = dokployLike()
  const app = await fake.ensureApp(spec())
  await fake.deploy(app, src("a"))
  await assert.rejects(fake.deploy(app, src("b")), BusyError)
  fake.advance()
  await assert.rejects(fake.deploy(app, src("b")), BusyError)
  fake.drain()
  await fake.deploy(app, src("b"))
})

test("a dokploy-like deploy ref keeps only a cursor of earlier rows", async () => {
  const fake = dokployLike()
  const app = await fake.ensureApp(spec())
  await fake.deploy(app, src("a"))
  fake.drain()
  const second = await fake.deploy(app, src("b"))
  assert.deepEqual(JSON.parse(second.cursor!), { prior: [fake.deploys[0]!.id] })
})

test("lose refuses a job that is already building", async () => {
  const fake = new FakeProvider()
  const app = await fake.ensureApp(spec())
  const deploy = await fake.deploy(app, src("a"))
  fake.advance()
  assert.throws(() => fake.lose(deploy.id!), /not queued/)
})

test("logs follow the deploy with the ref's id, not the app's latest", async () => {
  const fake = new FakeProvider()
  const app = await fake.ensureApp(spec())
  const first = await fake.deploy(app, src("a"))
  fake.drain()
  await fake.deploy(app, src("b"))
  fake.drain()
  const lines: string[] = []
  for await (const line of fake.streamLogs(first, new AbortController().signal)) lines.push(line)
  assert.deepEqual(lines, [`queued ${"a".repeat(40)}`, `building ${"a".repeat(40)}`, `ready ${"a".repeat(40)}`])
})

test("a lost job never builds, reports lost, and does not hold up teardown", async () => {
  const fake = new FakeProvider()
  const app = await fake.ensureApp(spec())
  const deploy = await fake.deploy(app, { sha: "a".repeat(40), archive: new Uint8Array([1]) })
  fake.lose(deploy.id!)
  assert.equal(fake.advance(), false)
  assert.equal((await fake.status(deploy)).state, "lost")
  await fake.teardown(app)
  assert.equal(fake.apps.size, 0)
})
