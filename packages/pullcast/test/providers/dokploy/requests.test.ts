import assert from "node:assert/strict"
import { test } from "node:test"
import { DokployClient } from "../../../src/providers/dokploy/client.ts"
import { DokployProvider } from "../../../src/providers/dokploy/index.ts"
import {
  appNameBase,
  buildTypeBody,
  DEFAULT_RAILPACK_VERSION,
  domainBody,
  environmentBody,
  updateBody,
} from "../../../src/providers/dokploy/requests.ts"
import { HostConflictError, ProviderError } from "../../../src/providers/errors.ts"
import type { AppSpec } from "../../../src/providers/types.ts"
import * as fixtures from "./fixtures.ts"

// Shapes below follow the calls recorded in docs/spikes/dokploy.md on Dokploy v0.31.4.

test("dropDeployment is a multipart POST with applicationId and zip, keyed by x-api-key", async () => {
  let seen: Request | undefined
  const client = new DokployClient({
    url: "https://dokploy.test",
    apiKey: "secret",
    fetch: async (input, init) => {
      seen = new Request(input, init)
      return new Response("true")
    },
  })
  await client.upload("app-1", new Uint8Array([80, 75]), 100)
  assert.equal(seen?.url, "https://dokploy.test/api/application.dropDeployment")
  assert.equal(seen?.headers.get("x-api-key"), "secret")
  const form = await seen!.formData()
  assert.equal(form.get("applicationId"), "app-1")
  const file = form.get("zip") as File
  assert.deepEqual(new Uint8Array(await file.arrayBuffer()), new Uint8Array([80, 75]))
})

test("queries are GETs with their input as query params", async () => {
  const urls: string[] = []
  const client = new DokployClient({
    url: "https://dokploy.test/",
    apiKey: "k",
    fetch: async (input) => {
      urls.push(String(input))
      return new Response("[]")
    },
  })
  await client.get("deployment.all", { applicationId: "app-1" })
  await client.get("deployment.queueList")
  assert.deepEqual(urls, [
    "https://dokploy.test/api/deployment.all?applicationId=app-1",
    "https://dokploy.test/api/deployment.queueList",
  ])
})

test("healthCheckSwarm probes the app's port and path in nanoseconds, and can be turned off", () => {
  const on = { enabled: true, startPeriodMs: 120_000 }
  const { healthCheckSwarm } = updateBody("app-1", { memoryMb: 100, port: 3000, health: "/health" }, on)
  assert.equal(healthCheckSwarm?.Test[0], "CMD-SHELL")
  assert.match(healthCheckSwarm?.Test[1] ?? "", /http:\/\/127\.0\.0\.1:3000\/health/)
  assert.equal(healthCheckSwarm?.StartPeriod, 120e9)
  assert.equal(updateBody("a", { memoryMb: 1, port: 3000, health: undefined }, on).healthCheckSwarm, null)
  assert.equal(
    updateBody("a", { memoryMb: 1, port: 3000, health: "/h" }, { ...on, enabled: false }).healthCheckSwarm,
    null,
  )
  assert.throws(() => updateBody("a", { memoryMb: 100, port: 3000, health: "/x;reboot" }, on), ProviderError)
})

test("memoryLimit is bytes as a string", () => {
  assert.equal(updateBody("a", { memoryMb: 100, port: 1, health: undefined }).memoryLimit, "104857600")
  assert.throws(() => updateBody("a", { memoryMb: 0, port: 1, health: undefined }), ProviderError)
})

test("saveBuildType always names a railpack version, since null makes Dokploy fetch railpack-vnull", () => {
  assert.deepEqual(buildTypeBody("a", { kind: "railpack" }, DEFAULT_RAILPACK_VERSION), {
    applicationId: "a",
    buildType: "railpack",
    dockerfile: null,
    dockerContextPath: null,
    dockerBuildStage: null,
    herokuVersion: null,
    railpackVersion: "0.15.4",
  })
  const docker = buildTypeBody("a", { kind: "dockerfile", dockerfile: "apps/web/Dockerfile" }, "0.15.4")
  assert.equal(docker.dockerfile, "apps/web/Dockerfile")
  assert.equal(docker.dockerContextPath, ".")
})

test("railpack in a pnpm workspace builds and starts only the app's package", () => {
  const body = environmentBody("a", { build: { kind: "railpack", package: "web" }, env: {} })
  assert.equal(
    body.env,
    "RAILPACK_BUILD_CMD='pnpm --filter web... build'\nRAILPACK_START_CMD='pnpm --filter web start'",
  )
  assert.throws(() => environmentBody("a", { build: { kind: "railpack", package: "web; rm" }, env: {} }), ProviderError)
})

test("secrets stay runtime-only unless marked as build args, and values are quoted for dotenv", () => {
  const body = environmentBody("a", {
    build: { kind: "dockerfile", dockerfile: "Dockerfile" },
    env: {
      API_URL: { value: "https://api.test/#x", buildArg: true },
      TOKEN: { value: "it's $secret", buildArg: false },
    },
  })
  assert.equal(body.env, "API_URL='https://api.test/#x'\nTOKEN=`it's $secret`")
  assert.equal(body.buildArgs, "API_URL='https://api.test/#x'")
  assert.equal(body.createEnvFile, false)
  const line = (value: string) => () =>
    environmentBody("a", { build: { kind: "static", dir: "dist" }, env: { X: { value, buildArg: false } } })
  assert.throws(line("a\nb"), ProviderError)
  assert.throws(line("pa${{ss"), ProviderError)
  assert.throws(line("'`\""), ProviderError)
})

test("the domain matches the spike's domain.create call", () => {
  assert.deepEqual(
    domainBody({ host: "web-site-pr1.preview.test", port: 80 }, { https: true, certificateType: "letsencrypt" }),
    {
      host: "web-site-pr1.preview.test",
      path: "/",
      port: 80,
      https: true,
      certificateType: "letsencrypt",
      domainType: "application",
    },
  )
})

test("appName leaves room for Dokploy's random suffix within Docker's 63 chars", () => {
  const base = appNameBase(`pc-abc123-42-pr7-${"x".repeat(38)}-y`)
  assert.ok(base.length + "-abcdef".length <= 63)
  assert.ok(!base.endsWith("-"))
})

const recorded =
  (routes: Record<string, unknown>): typeof fetch =>
  async (input) => {
    const procedure = new URL(String(input)).pathname.replace(/^\/api\//, "")
    if (!(procedure in routes)) return new Response(JSON.stringify(fixtures.notFound), { status: 404 })
    return new Response(JSON.stringify(routes[procedure]))
  }

const provider = (routes: Record<string, unknown>) =>
  new DokployProvider({
    url: "https://dokploy.test",
    apiKey: "k",
    projectId: "proj-pc",
    environmentId: "env-pc",
    fetch: recorded(routes),
  })

test("recorded project.one: list keeps only this instance's apps", async () => {
  const refs = await provider({ "project.one": fixtures.projectOne }).list({ instance: "ctrct1" })
  assert.deepEqual(refs, [
    { instance: "ctrct1", repoId: 42, pr: 7, app: "web", id: "app-1", name: "pc-ctrct1-42-pr7-web" },
  ])
})

test("recorded project.all carries no domains, so hosts are read per app and per compose", async () => {
  const adapter = provider({
    "project.all": fixtures.projectAll,
    "domain.byApplicationId": fixtures.domainByApplicationId,
    "domain.byComposeId": fixtures.domainByComposeId,
  })
  const spec: AppSpec = {
    instance: "ctrct1",
    repoId: 42,
    pr: 7,
    app: "web",
    build: { kind: "dockerfile", dockerfile: "Dockerfile" },
    port: 80,
    host: "stack.example.test",
    env: {},
    memoryMb: 64,
  }
  await assert.rejects(adapter.ensureApp(spec), HostConflictError)
})

test("recorded container list: running, and healthy only when the status says so", async () => {
  const adapter = provider({
    "application.one": { applicationId: "app-1", appName: "web-x1y2z3" },
    "docker.getContainersByAppNameMatch": fixtures.containersByAppNameMatch,
  })
  const ref = { instance: "ctrct1", repoId: 42, pr: 7, app: "web", id: "app-1", name: "pc-ctrct1-42-pr7-web" }
  assert.deepEqual(await adapter.snapshotContainers(ref), [
    { id: "c-new", running: true, healthy: true },
    { id: "c-plain", running: true },
  ])
})

test("an app's own health check command replaces the derived one, and false sends none", () => {
  const on = { enabled: true, startPeriodMs: 120_000 }
  const custom = updateBody("a", { memoryMb: 1, port: 3000, health: "/h", healthCheck: "pgrep node" }, on)
  assert.deepEqual(custom.healthCheckSwarm?.Test, ["CMD-SHELL", "pgrep node"])
  assert.equal(
    updateBody("a", { memoryMb: 1, port: 3000, health: "/h", healthCheck: false }, on).healthCheckSwarm,
    null,
  )
})

test("explicit railpack commands win over the package-derived ones", () => {
  const body = environmentBody("a", {
    build: { kind: "railpack", package: "web", startCmd: "node server.js" },
    env: {},
  })
  assert.equal(body.env, "RAILPACK_BUILD_CMD='pnpm --filter web... build'\nRAILPACK_START_CMD='node server.js'")
})
