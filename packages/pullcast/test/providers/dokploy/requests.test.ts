import assert from "node:assert/strict"
import { test } from "node:test"
import { parse } from "dotenv"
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
  assert.deepEqual(
    { ...healthCheckSwarm, Test: undefined },
    { Test: undefined, Interval: 5e9, Timeout: 3e9, StartPeriod: 120e9, Retries: 3 },
  )
  assert.throws(() => updateBody("a", { memoryMb: 1, port: 0, health: "/h" }, on), ProviderError)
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
  assert.throws(line("pa${{ss"), ProviderError)
  assert.throws(
    () =>
      environmentBody("a", { build: { kind: "static", dir: "dist" }, env: { "A-B": { value: "x", buildArg: false } } }),
    ProviderError,
  )
  assert.throws(line("'`\""), ProviderError)
  assert.throws(line("C:\\build\\"), ProviderError)
  assert.throws(line("a\0b"), ProviderError)
  assert.throws(line('a\n"b'), ProviderError)
})

test("a multi-line value such as a PEM key survives dotenv", () => {
  const pem = "-----BEGIN KEY-----\nabc+/=\n-----END KEY-----\n"
  const { env } = environmentBody("a", {
    build: { kind: "static", dir: "dist" },
    env: { KEY: { value: pem, buildArg: false }, NEXT: { value: "#x", buildArg: false } },
  })
  assert.deepEqual(parse(env), { KEY: pem, NEXT: "#x" })
  assert.equal(env.split("\n").length, 2, "one line per variable")
})

test("every env Pullcast sends parses back to the same values with Dokploy's dotenv, or is refused", () => {
  const alphabet = [
    "'",
    "`",
    '"',
    "\\",
    "#",
    " ",
    "$",
    "{",
    "}",
    "=",
    "a",
    "Z",
    "é",
    "\t",
    "\n",
    "\r",
    ";",
    "!",
    "n",
    "\x7f",
  ]
  let seed = 12345
  const random = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0
    return seed / 2 ** 32
  }
  const value = () =>
    Array.from({ length: Math.floor(random() * 8) }, () => alphabet[Math.floor(random() * alphabet.length)]).join("")
  let sent = 0
  for (let i = 0; i < 20_000; i++) {
    const env: AppSpec["env"] = {}
    for (let k = 0; k < 1 + Math.floor(random() * 3); k++) env[`K${k}`] = { value: value(), buildArg: random() < 0.5 }
    let body: ReturnType<typeof environmentBody>
    try {
      body = environmentBody("a", { build: { kind: "dockerfile", dockerfile: "Dockerfile" }, env })
    } catch (error) {
      assert.ok(error instanceof ProviderError)
      continue
    }
    sent += 1
    const values = (filter: (v: { buildArg: boolean }) => boolean) =>
      Object.fromEntries(
        Object.entries(env)
          .filter(([, v]) => filter(v))
          .map(([k, v]) => [k, v.value]),
      )
    assert.deepEqual(
      parse(body.env),
      values(() => true),
      body.env,
    )
    assert.deepEqual(
      parse(body.buildArgs),
      values((v) => v.buildArg),
      body.buildArgs,
    )
  }
  assert.ok(sent > 15_000, `only ${sent} of 20000 envs were accepted`)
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
    { id: "c-new", running: true, health: "healthy" },
    { id: "c-plain", running: true, health: "none" },
  ])
})

const answering =
  (status: number, body: unknown): typeof fetch =>
  async () =>
    new Response(JSON.stringify(body), { status })

test("a 400 names the fields Dokploy's validation refused", async () => {
  const client = new DokployClient({
    url: "https://dokploy.test",
    apiKey: "k",
    fetch: answering(400, {
      message: "Input validation failed",
      code: "BAD_REQUEST",
      issues: [{ path: ["dockerfile"], message: "Invalid path" }],
    }),
  })
  await assert.rejects(
    client.post("application.saveBuildType", {}),
    /Input validation failed: dockerfile: Invalid path/,
  )
})

test("a 401 on a call that names a server says the serverId may be the cause", async () => {
  const client = new DokployClient({
    url: "https://dokploy.test",
    apiKey: "k",
    fetch: answering(401, { message: "x" }),
  })
  await assert.rejects(client.get("docker.getContainersByAppNameMatch", { appName: "a", serverId: "s" }), /serverId/)
  await assert.rejects(client.get("project.all"), (error: Error) => !error.message.includes("serverId"))
})

test("a 400 without issues falls back to zod's field errors", async () => {
  const client = new DokployClient({
    url: "https://dokploy.test",
    apiKey: "k",
    fetch: answering(400, {
      message: "Input validation failed",
      data: { zodError: { fieldErrors: { port: ["Too big"] } } },
    }),
  })
  await assert.rejects(client.post("domain.create", {}), /Input validation failed: port: Too big/)
})

test("a 401 on a POST that names a server says the serverId may be the cause", async () => {
  const client = new DokployClient({
    url: "https://dokploy.test",
    apiKey: "k",
    fetch: answering(401, { message: "x" }),
  })
  await assert.rejects(client.post("application.create", { name: "a", serverId: "s" }), /serverId/)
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

test("an app's own health check command is sent even with the derived check off", () => {
  const off = { enabled: false, startPeriodMs: 120_000 }
  const body = updateBody("a", { memoryMb: 1, port: 3000, health: "/h", healthCheck: "pgrep node" }, off)
  assert.deepEqual(body.healthCheckSwarm?.Test, ["CMD-SHELL", "pgrep node"])
})

test("by default an app with only `health` gets no Swarm health check", () => {
  assert.equal(updateBody("a", { memoryMb: 1, port: 3000, health: "/h" }).healthCheckSwarm, null)
})

test("explicit railpack commands win over the package-derived ones", () => {
  const body = environmentBody("a", {
    build: { kind: "railpack", package: "web", startCmd: "node server.js" },
    env: {},
  })
  assert.equal(body.env, "RAILPACK_BUILD_CMD='pnpm --filter web... build'\nRAILPACK_START_CMD='node server.js'")
})

test("a dokploy call that hangs fails after its timeout, and a redirect is never followed", {
  timeout: 5_000,
}, async () => {
  const seen: RequestInit[] = []
  const hang = new DokployClient({
    url: "https://dokploy.test",
    apiKey: "k",
    timeoutMs: 20,
    fetch: (async (_url: string | URL | Request, init?: RequestInit) => {
      seen.push(init ?? {})
      return new Promise<Response>((_resolve, reject) =>
        init?.signal?.addEventListener("abort", () => reject(init.signal!.reason)),
      )
    }) as typeof fetch,
  })
  await assert.rejects(hang.get("project.all"), (error: Error) => {
    assert.ok(error instanceof ProviderError)
    assert.match(error.message, /no answer in 20 ms/)
    return true
  })
  assert.equal(seen[0]?.redirect, "manual")

  const moved = new DokployClient({
    url: "https://dokploy.test",
    apiKey: "k",
    fetch: (async () =>
      new Response(null, { status: 302, headers: { location: "https://evil.test/" } })) as typeof fetch,
  })
  await assert.rejects(moved.get("project.all"), /302 redirected/)
})
