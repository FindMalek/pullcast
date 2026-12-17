import assert from "node:assert/strict"
import { test } from "node:test"
import { FakeProvider } from "../../src/providers/fake/index.ts"
import { type AppSpec, appName, parseAppName } from "../../src/providers/types.ts"
import { providerContract } from "./contract.ts"

const spec = (overrides: Partial<AppSpec> = {}): AppSpec => ({
  instance: "abc123",
  repoId: 42,
  pr: 7,
  app: "web",
  build: { kind: "dockerfile", dockerfile: "apps/web/Dockerfile" },
  port: 3000,
  host: "web-pr7.preview.test",
  env: {},
  memoryMb: 512,
  ...overrides,
})

providerContract("fake", async () => {
  const adapter = new FakeProvider()
  return { adapter, archive: new Uint8Array(), spec, settle: async () => adapter.drain() }
})

test("fake refuses teardown while a build runs, like the spec forbids", async () => {
  const fake = new FakeProvider()
  const app = await fake.ensureApp(spec())
  await fake.deploy(app, { sha: "b".repeat(40), archive: new Uint8Array() })
  await assert.rejects(fake.teardown(app), /while a build is running/)
})

test("app names round-trip and reject foreign names", () => {
  const name = appName({ instance: "abc123" }, { repoId: 42, pr: 7, app: "web-admin" })
  assert.equal(name, "pc-abc123-42-pr7-web-admin")
  assert.deepEqual(parseAppName(name), { instance: "abc123", repoId: 42, pr: 7, app: "web-admin" })
  assert.equal(parseAppName("website-production"), null)
})
