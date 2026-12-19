import assert from "node:assert/strict"
import { after, test } from "node:test"
import { setTimeout as sleep } from "node:timers/promises"
import {
  COOLIFY_CONTAINER_NAME_LENGTH,
  type CoolifyOptions,
  CoolifyProvider,
} from "../../../src/providers/coolify/index.ts"
import { BusyError, HostConflictError, NotFoundError, ProviderError } from "../../../src/providers/errors.ts"
import {
  type AppRef,
  type AppSpec,
  appName,
  MAX_APP_NAME_LENGTH,
  type ProviderAdapter,
  type SourceRef,
} from "../../../src/providers/types.ts"
import { type ContractHarness, providerContract } from "../contract.ts"
import { FakeCoolify } from "./fake-server.ts"

const servers: FakeCoolify[] = []
after(() => Promise.all(servers.map((s) => s.close())))

const sha = (c: string): string => c.repeat(40)
const FAILING = new TextEncoder().encode("fails")

const spec = (overrides: Partial<AppSpec> = {}): AppSpec => {
  const key = { instance: "abc123", repoId: 42, pr: 7, app: "web", ...overrides }
  return {
    ...key,
    build: { kind: "dockerfile", dockerfile: "apps/web/Dockerfile" },
    port: 3000,
    host: `${key.app}-${key.repoId}-pr${key.pr}.${key.instance}.preview.test`,
    env: {},
    memoryMb: 512,
    git: { repository: "acme/shop", branch: "main" },
    ...overrides,
  }
}

async function setup(options: Partial<CoolifyOptions> = {}) {
  const fake = await FakeCoolify.start()
  servers.push(fake)
  const make = () =>
    new CoolifyProvider({
      url: fake.url,
      token: fake.token,
      projectUuid: fake.projectUuid,
      serverUuid: fake.serverUuid,
      environmentName: fake.environmentName,
      githubAppUuid: fake.githubAppUuid,
      pollMs: 5,
      ...options,
    })
  return { fake, make, adapter: make() }
}

/**
 * Coolify builds a commit from git, not an uploaded archive, so the contract's failing archive stands for a commit
 * that fails to build (a real run points the harness at a repo commit that does).
 */
function failingCommits(fake: FakeCoolify, adapter: ProviderAdapter): ProviderAdapter {
  return Object.assign(Object.create(adapter) as ProviderAdapter, {
    deploy(ref: AppRef, source: SourceRef, signal?: AbortSignal) {
      if (source.archive === FAILING) fake.failingCommits.add(source.sha)
      return adapter.deploy(ref, source, signal)
    },
  })
}

async function coolifyHarness(): Promise<ContractHarness> {
  const { fake, make } = await setup()
  return {
    adapter: failingCommits(fake, make()),
    restart: async () => failingCommits(fake, make()),
    loseNextCreateResponse: () => {
      fake.loseNextCreate = true
    },
    settle: async () => fake.drain(),
    untilBuilding: async (deploy) => fake.untilBuilding(deploy.id!),
    createForeignApp: async (host) => {
      const app = fake.addForeignApp("website-production", host)
      return async () => {
        app.deleted = true
      }
    },
    overwritesQueuedUpload: false,
    archive: new TextEncoder().encode("ok"),
    failingArchive: FAILING,
    spec,
    describe: async (ref) => {
      const app = fake.live().find((a) => a.uuid === ref.id)
      if (!app) throw new NotFoundError(ref.name)
      return { port: Number(app.fields.ports_exposes), host: new URL(app.fqdn!).hostname }
    },
    names: async () => fake.live().map((a) => a.name),
  }
}

providerContract("coolify", coolifyHarness)

test("names are stored as written: Coolify adds no suffix and its container names stay under 63 chars", async () => {
  const { fake, adapter } = await setup()
  const prefix = `pc-abc123-${Number.MAX_SAFE_INTEGER}-pr1-`
  const longest = spec({ repoId: Number.MAX_SAFE_INTEGER, pr: 1, app: "x".repeat(MAX_APP_NAME_LENGTH - prefix.length) })
  const ref = await adapter.ensureApp(longest)
  assert.equal(ref.name.length, MAX_APP_NAME_LENGTH)
  assert.equal(fake.apps.get(ref.id)?.name, appName(longest, longest))
  const deploy = await adapter.deploy(ref, { sha: sha("a"), archive: new Uint8Array() })
  fake.drain()
  assert.equal((await adapter.status(deploy)).state, "ready")
  const container = fake.apps.get(ref.id)?.container ?? ""
  assert.match(container, /^[a-z0-9]{24}-\d{8}T\d{6}$/)
  assert.equal(container.length, COOLIFY_CONTAINER_NAME_LENGTH)
  assert.ok(container.length <= 63)
})

test("env values Coolify would change are refused before anything is written", async () => {
  const { fake, adapter } = await setup()
  const bad: Record<string, string>[] = [
    { A: "trailing\n" },
    { A: "\nleading" },
    { A: "cr\r" },
    { A: "crlf\r\nlines" },
    { A: "nul\0" },
    { A: "{{ team.DB_PASSWORD }}" },
    { A: "x{{project.KEY}}y" },
    { "1A": "x" },
    { "A.B": "x" },
  ]
  for (const env of bad) {
    const entries = Object.fromEntries(Object.entries(env).map(([k, value]) => [k, { value, buildArg: false }]))
    await assert.rejects(adapter.ensureApp(spec({ env: entries })), ProviderError, JSON.stringify(env))
  }
  assert.equal(fake.calls.length, 0)
})

test("multi-line values such as a PEM key are stored exactly, trailing newline included", async () => {
  const { fake, adapter } = await setup()
  const pem = "-----BEGIN PRIVATE KEY-----\nMIIEvQ$IBADANBg\\kqh'kiG9w0\n-----END PRIVATE KEY-----\n"
  const ref = await adapter.ensureApp(spec({ env: { KEY: { value: pem, buildArg: true } } }))
  const env = fake.apps.get(ref.id)!.envs.find((e) => e.key === "KEY")
  assert.equal(env?.value, pem)
  assert.equal(env?.is_multiline, true)
  assert.equal(env?.is_literal, true)
})

test("env is sent literal, build args only when asked, and keys the spec dropped are deleted", async () => {
  const { fake, adapter } = await setup()
  const tricky = `it's "quoted" $HOME \\ #not-a-comment`
  const ref = await adapter.ensureApp(
    spec({ env: { TRICKY: { value: tricky, buildArg: false }, PUBLIC_URL: { value: "https://x", buildArg: true } } }),
  )
  const envs = () => Object.fromEntries(fake.apps.get(ref.id)!.envs.map((e) => [e.key, e]))
  assert.equal(envs().TRICKY?.value, tricky)
  assert.equal(envs().TRICKY?.is_literal, true)
  assert.equal(envs().TRICKY?.is_buildtime, false)
  assert.equal(envs().PUBLIC_URL?.is_buildtime, true)
  await adapter.ensureApp(spec({ env: { PUBLIC_URL: { value: "https://y", buildArg: true } } }))
  assert.deepEqual(Object.keys(envs()), ["PUBLIC_URL"])
  assert.equal(envs().PUBLIC_URL?.value, "https://y")
})

test("create pins the build to git, turns off Coolify's own deploys, health check and domain", async () => {
  const { fake, adapter } = await setup()
  await adapter.ensureApp(
    spec({ build: { kind: "dockerfile", dockerfile: "apps/web/Dockerfile", context: "apps/web" }, memoryMb: 768 }),
  )
  const body = fake.called("POST", "/api/v1/applications/private-github-app")[0]?.body as Record<string, unknown>
  assert.equal(body.git_repository, "acme/shop")
  assert.equal(body.base_directory, "/apps/web")
  assert.equal(body.dockerfile_location, "/Dockerfile")
  assert.equal(body.ports_exposes, "3000")
  assert.equal(body.limits_memory, "768m")
  assert.equal(body.domains, "https://web-42-pr7.abc123.preview.test")
  for (const off of ["instant_deploy", "autogenerate_domain", "is_auto_deploy_enabled", "health_check_enabled"]) {
    assert.equal(body[off], false, off)
  }
  assert.equal(body.is_git_shallow_clone_enabled, true)
  await assert.rejects(
    adapter.ensureApp(
      spec({ app: "api", build: { kind: "dockerfile", dockerfile: "Dockerfile", context: "apps/api" } }),
    ),
    /must sit inside its context/,
  )
  await assert.rejects(adapter.ensureApp(spec({ app: "nogit", git: undefined })), /needs git.repository/)
})

test("a host only Coolify knows about (a service, the instance) is a HostConflictError", async () => {
  const { fake, adapter } = await setup()
  fake.reservedHosts.add("coolify.preview.test")
  await assert.rejects(adapter.ensureApp(spec({ host: "coolify.preview.test" })), HostConflictError)
  assert.equal(fake.live().length, 0)
})

test("a later deploy never changes the commit an earlier queued one builds", async () => {
  const { fake, adapter } = await setup()
  const app = await adapter.ensureApp(spec())
  const first = await adapter.deploy(app, { sha: sha("1"), archive: new Uint8Array() })
  const second = await adapter.deploy(app, { sha: sha("2"), archive: new Uint8Array() })
  assert.equal((await adapter.status(first)).state, "building")
  const queued = await adapter.status(second)
  assert.equal(queued.state, "queued")
  assert.equal(queued.ahead, 1)
  fake.drain()
  assert.equal((await adapter.status(first)).sha, sha("1"))
  assert.equal((await adapter.status(second)).sha, sha("2"))
})

test("concurrent deploys to one app each build their own commit", async () => {
  const { fake, adapter } = await setup()
  const app = await adapter.ensureApp(spec())
  const deploys = await Promise.all(
    ["1", "2", "3"].map((c) => adapter.deploy(app, { sha: sha(c), archive: new Uint8Array() })),
  )
  fake.drain()
  for (const [i, d] of deploys.entries()) assert.equal((await adapter.status(d)).sha, sha(String(i + 1)))
})

test("deploying a commit already queued returns that deployment", async () => {
  const { adapter } = await setup()
  const app = await adapter.ensureApp(spec())
  const a = await adapter.deploy(app, { sha: sha("1"), archive: new Uint8Array() })
  const b = await adapter.deploy(app, { sha: sha("1"), archive: new Uint8Array() })
  assert.equal(a.id, b.id)
})

test("a full deployment queue is a BusyError, not a retry loop", async () => {
  const { fake, adapter } = await setup()
  fake.queueLimit = 0
  const app = await adapter.ensureApp(spec())
  await assert.rejects(adapter.deploy(app, { sha: sha("1"), archive: new Uint8Array() }), BusyError)
  assert.equal(fake.called("POST", "/api/v1/deploy").length, 1)
})

test("cancel drops a queued build and refuses a started one", async () => {
  const { adapter } = await setup()
  const app = await adapter.ensureApp(spec())
  const running = await adapter.deploy(app, { sha: sha("1"), archive: new Uint8Array() })
  const waiting = await adapter.deploy(app, { sha: sha("2"), archive: new Uint8Array() })
  await adapter.cancel(waiting)
  assert.equal((await adapter.status(waiting)).state, "canceled")
  await assert.rejects(adapter.cancel(running), /not cancelled/)
  assert.equal((await adapter.status(running)).state, "building")
})

test("a failed build carries the last stderr line; without read:sensitive it carries none", async () => {
  const { fake, adapter } = await setup()
  const app = await adapter.ensureApp(spec())
  fake.failingCommits.add(sha("f"))
  const deploy = await adapter.deploy(app, { sha: sha("f"), archive: new Uint8Array() })
  fake.drain()
  const status = await adapter.status(deploy)
  assert.equal(status.state, "failed")
  assert.match(status.error ?? "", /Deployment failed/)
  fake.sensitive = false
  assert.deepEqual(await adapter.status(deploy), { state: "failed", id: deploy.id, sha: sha("f") })
  await assert.rejects(async () => {
    for await (const _ of adapter.streamLogs(deploy, new AbortController().signal)) {
    }
  }, /read:sensitive/)
})

test("status of a deployment Coolify no longer has is lost", async () => {
  const { adapter } = await setup()
  const app = await adapter.ensureApp(spec())
  assert.deepEqual(await adapter.status({ app, sha: sha("1"), id: "gone", submittedAt: 0 }), { state: "lost" })
})

test("teardown drops queued builds, waits for the running one, then deletes with volumes and images", async () => {
  const { fake, adapter } = await setup()
  const app = await adapter.ensureApp(spec())
  const running = await adapter.deploy(app, { sha: sha("1"), archive: new Uint8Array() })
  const waiting = await adapter.deploy(app, { sha: sha("2"), archive: new Uint8Array() })
  let done = false
  const teardown = adapter.teardown(app).then(() => {
    done = true
  })
  await sleep(30)
  assert.equal(done, false)
  assert.equal(fake.called("DELETE", `/api/v1/applications/${app.id}`).length, 0)
  assert.equal(fake.deployments.find((d) => d.deployment_uuid === waiting.id)?.status, "cancelled-by-user")
  fake.step()
  await teardown
  assert.equal(fake.deployments.find((d) => d.deployment_uuid === running.id)?.status, "finished")
  const del = fake.called("DELETE", `/api/v1/applications/${app.id}`)[0]
  assert.deepEqual(del?.query, {
    delete_configurations: "true",
    delete_volumes: "true",
    docker_cleanup: "true",
    delete_connected_networks: "true",
  })
})

test("teardown gives up on a build that never ends instead of deleting under it", async () => {
  const { fake, adapter } = await setup({ teardownTimeoutMs: 30 })
  const app = await adapter.ensureApp(spec())
  await adapter.deploy(app, { sha: sha("1"), archive: new Uint8Array() })
  await assert.rejects(adapter.teardown(app), /still running/)
  assert.equal(fake.live().length, 1)
})

test("validation errors name the field that failed", async () => {
  const { adapter } = await setup({ githubAppUuid: "nope" })
  await assert.rejects(adapter.ensureApp(spec()), /Github App not found/)
  const { adapter: other } = await setup()
  await assert.rejects(
    other.ensureApp(spec({ build: { kind: "static", dir: "dist with space" } })),
    /not one Coolify accepts/,
  )
})

test("a token Coolify rejects says which abilities it needs", async () => {
  const { adapter } = await setup({ token: "wrong" })
  await assert.rejects(adapter.list({ instance: "abc123" }), /read, write, deploy and read:sensitive/)
})
