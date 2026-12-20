import assert from "node:assert/strict"
import { test } from "node:test"
import { ArchiveTooLargeError, NotFoundError } from "../../src/providers/errors.ts"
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
      while (store.deploys.find((d) => d.id === deploy.id)?.state === "queued" && adapter.advance()) {}
    },
    createForeignApp: async (host) => {
      const id = store.id("foreign")
      const ref = { instance: "", repoId: 0, pr: 0, app: "website", id, name: "website-production" }
      store.apps.set(id, { ref, spec: { ...spec(), ...ref, host } })
      return async () => {
        store.apps.delete(id)
      }
    },
    queuedDeploy: "overwrites",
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

test("without ids on submit, status finds the newest deploy since the submit and reports its id", async () => {
  let clock = 1000
  const fake = new FakeProvider({ idOnSubmit: false, now: () => clock })
  const app = await fake.ensureApp(spec())
  const first = await fake.deploy(app, { sha: "a".repeat(40), archive: new Uint8Array([1]) })
  fake.drain()
  clock += 10
  const second = await fake.deploy(app, { sha: "b".repeat(40), archive: FAKE_FAILING_ARCHIVE })
  assert.equal(first.id, undefined)
  assert.equal(second.id, undefined)
  assert.deepEqual(await fake.status(second), { state: "queued", id: fake.deploys[1]!.id })
  fake.drain()
  assert.equal((await fake.status(second)).state, "failed")
  assert.equal((await fake.status({ ...first, id: fake.deploys[0]!.id })).state, "ready")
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
