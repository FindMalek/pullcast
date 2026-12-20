import assert from "node:assert/strict"
import { test } from "node:test"
import { setTimeout as sleep } from "node:timers/promises"
import { BusyError, HostConflictError, NotFoundError, ProviderError } from "../../src/providers/errors.ts"
import {
  type AppKey,
  type AppRef,
  type AppSpec,
  type DeployRef,
  MAX_APP_NAME_LENGTH,
  type ProviderAdapter,
  TERMINAL_STATES,
} from "../../src/providers/types.ts"

export interface ContractHarness {
  adapter: ProviderAdapter
  /** A new adapter over the same provider, as after a server crash and restart. */
  restart(): Promise<ProviderAdapter>
  /** The next app create succeeds on the provider but its response never reaches the adapter. */
  loseNextCreateResponse(): void
  /** Waits until the provider has finished every submitted build (polls a real provider, drains a fake). */
  settle(): Promise<void>
  /** Waits until `deploy` is building (polls a real provider, steps a fake), leaving it unfinished. */
  untilBuilding(deploy: DeployRef): Promise<void>
  /** Creates an app outside Pullcast's naming that serves `host`; returns its cleanup. */
  createForeignApp(host: string): Promise<() => Promise<void>>
  /** What a deploy does while the app already has one queued: refuse with `BusyError`, or replace the queued job's code. */
  queuedDeploy: "refuses" | "overwrites"
  /** A zip that builds into an app answering on `spec.port`. */
  archive: Uint8Array
  /** A zip whose build fails. */
  failingArchive: Uint8Array
  /** A spec with a host derived from its key, so specs for different keys never collide. */
  spec(overrides?: Partial<AppSpec>): AppSpec
  /** The app's settings as the provider stores them. */
  describe(ref: AppRef): Promise<AppSettings>
  /** Every app name the provider holds in the instance's scope, Pullcast's or not. */
  names(): Promise<string[]>
}

/** Provider-neutral view of what an app runs with. */
export interface AppSettings {
  port: number
  host: string
  /** Runtime env, name to value. */
  env: Record<string, string>
  memoryMb: number
  /** `kind:file` for a dockerfile, `kind:dir` for static, `kind` for railpack. */
  build: string
  /** The health check command the provider runs, or null for none. */
  healthCheck: string | null
  /** The basic auth username in front of the host, or null for none. */
  protect: string | null
}

const sha = (c: string): string => c.repeat(40)

async function within<T>(ms: number, work: Promise<T>, what: string): Promise<T> {
  const timeout = new AbortController()
  try {
    return await Promise.race([
      work,
      sleep(ms, undefined, { signal: timeout.signal }).then(() => {
        throw new Error(`${what} did not finish in ${ms} ms`)
      }),
    ])
  } finally {
    timeout.abort()
  }
}

async function drainLogs(logs: AsyncIterable<string>): Promise<string[]> {
  const lines: string[] = []
  for await (const line of logs) lines.push(line)
  return lines
}

/** The behaviour every adapter must have. Run it against a fake in CI and against real providers on dispatch. */
export function providerContract(name: string, make: () => Promise<ContractHarness>, timeoutMs = 2000): void {
  /** Runs `body`, then settles builds and tears down every app it created, even when an assertion failed. */
  const contract = (title: string, body: (h: ContractHarness, track: (ref: AppRef) => AppRef) => Promise<void>) =>
    test(`${name}: ${title}`, async () => {
      const h = await make()
      const created: AppRef[] = []
      try {
        await body(h, (ref) => {
          created.push(ref)
          return ref
        })
      } finally {
        await h.settle()
        const adapter = await h.restart()
        for (const spec of [h.spec(), h.spec({ instance: "zzzzzz" })]) {
          for (const ref of await adapter.list(spec)) created.push(ref)
        }
        for (const ref of created) await adapter.teardown(ref).catch(() => {})
      }
    })

  test(`${name}: cancel is offered exactly when the capability says so`, async () => {
    const h = await make()
    const { cancelQueued, cancelRunning } = h.adapter.capabilities
    assert.equal(typeof h.adapter.cancel === "function", cancelQueued || cancelRunning)
  })

  contract("ensureApp is idempotent by name and applies spec updates", async (h, track) => {
    const first = track(await h.adapter.ensureApp(h.spec()))
    const again = await h.adapter.ensureApp(h.spec({ port: 4000 }))
    assert.equal(again.id, first.id)
    assert.equal((await h.describe(first)).port, 4000)
    await h.adapter.ensureApp(h.spec({ host: "moved.preview.test" }))
    assert.equal((await h.describe(first)).host, "moved.preview.test")
    assert.equal((await h.adapter.list(h.spec())).filter((r) => r.name === first.name).length, 1)
  })

  contract("ensureApp applies env, memory, build and health check updates", async (h, track) => {
    const app = track(await h.adapter.ensureApp(h.spec()))
    await h.adapter.ensureApp(
      h.spec({
        env: { API_URL: { value: "https://api.preview.test", buildArg: false } },
        memoryMb: 1024,
        build: { kind: "dockerfile", dockerfile: "apps/web/Dockerfile.preview" },
        healthCheck: "test -f /tmp/ready",
      }),
    )
    const updated = await h.describe(app)
    assert.deepEqual(
      { env: updated.env, memoryMb: updated.memoryMb, build: updated.build, healthCheck: updated.healthCheck },
      {
        env: { API_URL: "https://api.preview.test" },
        memoryMb: 1024,
        build: "dockerfile:apps/web/Dockerfile.preview",
        healthCheck: "test -f /tmp/ready",
      },
    )
    await h.adapter.ensureApp(h.spec({ healthCheck: false }))
    const reset = await h.describe(app)
    assert.deepEqual(reset.env, {})
    assert.equal(reset.memoryMb, 512)
    assert.equal(reset.build, "dockerfile:apps/web/Dockerfile")
    assert.equal(reset.healthCheck, null)
  })

  contract("ensureApp applies protect, or refuses it with a ProviderError, never drops it", async (h, track) => {
    const app = track(await h.adapter.ensureApp(h.spec()))
    const applied = await h.adapter.ensureApp(h.spec({ protect: { username: "team", password: "s3cret" } })).then(
      () => true,
      (error: unknown) => {
        assert.ok(error instanceof ProviderError, String(error))
        return false
      },
    )
    if (applied) {
      assert.equal((await h.describe(app)).protect, "team")
      await h.adapter.ensureApp(h.spec())
    }
    assert.equal((await h.describe(app)).protect, null)
  })

  contract("ensureApp after a restart finds the app instead of duplicating it", async (h, track) => {
    const created = track(await h.adapter.ensureApp(h.spec()))
    const fresh = await h.restart()
    const retried = await fresh.ensureApp(h.spec())
    assert.equal(retried.id, created.id)
    assert.equal((await fresh.list(h.spec())).filter((r) => r.name === created.name).length, 1)
  })

  contract("a crash between create and persist leaves one app that the retry finds", async (h, track) => {
    h.loseNextCreateResponse()
    const before = await h.adapter.ensureApp(h.spec()).catch(() => undefined)
    const fresh = await h.restart()
    const retried = track(await fresh.ensureApp(h.spec()))
    if (before) assert.equal(before.id, retried.id)
    assert.deepEqual(
      (await fresh.list(h.spec())).filter((r) => r.name === retried.name).map((r) => r.id),
      [retried.id],
    )
  })

  contract("concurrent ensureApp calls for one name create one app", async (h, track) => {
    const [a, b] = await Promise.all([h.adapter.ensureApp(h.spec()), h.adapter.ensureApp(h.spec())])
    track(a)
    track(b)
    assert.equal(a.id, b.id)
    assert.equal((await h.adapter.list(h.spec())).filter((r) => r.name === a.name).length, 1)
  })

  contract("every name ensureApp writes is listed, and invalid keys write nothing", async (h, track) => {
    const prefix = `pc-${h.spec().instance}-`
    const longest = MAX_APP_NAME_LENGTH - `${prefix}${Number.MAX_SAFE_INTEGER}-pr1-`.length
    const valid: Partial<AppKey>[] = [
      { app: "a" },
      { app: "web-admin-2" },
      { app: "pr9-web" },
      { repoId: Number.MAX_SAFE_INTEGER, pr: 1, app: "x".repeat(longest) },
    ]
    for (const key of valid) track(await h.adapter.ensureApp(h.spec(key)))
    const invalid: Partial<AppSpec>[] = [
      { app: "Web" },
      { app: "web_admin" },
      { app: "web.admin" },
      { app: "" },
      { app: "-x" },
      { app: "x-" },
      { repoId: Number.MAX_SAFE_INTEGER, pr: 1, app: "x".repeat(longest + 1) },
      { repoId: 2 ** 53 + 2 },
      { pr: 0 },
      { pr: -1 },
      { pr: 1.5 },
      { pr: Number.NaN },
      { instance: "abc" },
      { instance: "ABC123" },
    ]
    for (const spec of invalid) {
      await assert.rejects(h.adapter.ensureApp(h.spec(spec)), Error, JSON.stringify(spec))
    }
    const listed = new Set((await h.adapter.list(h.spec())).map((r) => r.name))
    const ours = (await h.names()).filter((n) => n.startsWith("pc-"))
    assert.equal(ours.length, valid.length)
    for (const n of ours) assert.ok(listed.has(n), `${n} was written but list does not return it`)
  })

  contract("ensureApp refuses a host another app already uses", async (h, track) => {
    track(await h.adapter.ensureApp(h.spec({ app: "web", host: "taken.preview.test" })))
    await assert.rejects(h.adapter.ensureApp(h.spec({ app: "api", host: "taken.preview.test" })), HostConflictError)
    assert.ok(!(await h.adapter.list(h.spec())).some((r) => r.app === "api"))
    await assert.rejects(
      h.adapter.ensureApp(h.spec({ instance: "zzzzzz", host: "taken.preview.test" })),
      HostConflictError,
    )
  })

  contract("ensureApp refuses a host a non-Pullcast app uses", async (h) => {
    const remove = await h.createForeignApp("foreign.preview.test")
    try {
      await assert.rejects(h.adapter.ensureApp(h.spec({ host: "foreign.preview.test" })), HostConflictError)
    } finally {
      await remove()
    }
  })

  contract("list only returns apps of the asking instance", async (h, track) => {
    const mine = track(await h.adapter.ensureApp(h.spec()))
    const theirs = track(await h.adapter.ensureApp(h.spec({ instance: "zzzzzz" })))
    const listed = await h.adapter.list(h.spec())
    assert.ok(listed.some((r) => r.id === mine.id))
    assert.ok(!listed.some((r) => r.id === theirs.id))
  })

  contract("deploy builds the submitted sha to ready", async (h, track) => {
    const app = track(await h.adapter.ensureApp(h.spec()))
    const deploy = await h.adapter.deploy(app, { sha: sha("a"), archive: h.archive })
    assert.equal(deploy.sha, sha("a"))
    await h.settle()
    const status = await h.adapter.status(deploy)
    assert.equal(status.state, "ready")
    if (status.sha !== undefined) assert.equal(status.sha, sha("a"))
  })

  contract("deploy to an app that is gone throws NotFoundError", async (h, track) => {
    const app = track(await h.adapter.ensureApp(h.spec()))
    await h.adapter.teardown(app)
    await assert.rejects(h.adapter.deploy(app, { sha: sha("a"), archive: h.archive }), NotFoundError)
  })

  contract(
    "a deploy while one is queued is refused, or the status reports the sha actually built",
    async (h, track) => {
      const app = track(await h.adapter.ensureApp(h.spec()))
      const first = await h.adapter.deploy(app, { sha: sha("1"), archive: h.archive })
      const second = h.adapter.deploy(app, { sha: sha("2"), archive: h.archive })
      if (h.queuedDeploy === "refuses") {
        await assert.rejects(second, BusyError)
        return
      }
      await second
      await h.settle()
      const built = (await h.adapter.status(first)).sha
      if (built !== undefined) assert.equal(built, sha("2"))
    },
  )

  contract("a failing build reaches failed", async (h, track) => {
    const app = track(await h.adapter.ensureApp(h.spec()))
    const deploy = await h.adapter.deploy(app, { sha: sha("b"), archive: h.failingArchive })
    await h.settle()
    assert.equal((await h.adapter.status(deploy)).state, "failed")
  })

  contract("status of a second deploy is its own, not the first's", async (h, track) => {
    const app = track(await h.adapter.ensureApp(h.spec()))
    const first = await h.adapter.deploy(app, { sha: sha("c"), archive: h.failingArchive })
    await h.settle()
    const second = await h.adapter.deploy(app, { sha: sha("d"), archive: h.archive })
    await h.settle()
    assert.equal((await h.adapter.status(first)).state, "failed")
    assert.equal((await h.adapter.status(second)).state, "ready")
  })

  contract("streamLogs yields the build log and ends with the build", async (h, track) => {
    const app = track(await h.adapter.ensureApp(h.spec()))
    const deploy = await h.adapter.deploy(app, { sha: sha("e"), archive: h.archive })
    await h.settle()
    const lines = await within(
      timeoutMs,
      drainLogs(h.adapter.streamLogs(deploy, new AbortController().signal)),
      "streamLogs",
    )
    assert.ok(lines.length > 0)
  })

  contract("streamLogs follows a running build until it ends", async (h, track) => {
    const app = track(await h.adapter.ensureApp(h.spec()))
    const deploy = await h.adapter.deploy(app, { sha: sha("f"), archive: h.archive })
    const following = drainLogs(h.adapter.streamLogs(deploy, new AbortController().signal))
    await sleep(20)
    await h.settle()
    const followed = await within(timeoutMs, following, "streamLogs")
    const full = await within(
      timeoutMs,
      drainLogs(h.adapter.streamLogs(deploy, new AbortController().signal)),
      "streamLogs",
    )
    assert.deepEqual(followed, full)
  })

  contract("streamLogs stops when aborted mid-build", async (h, track) => {
    const app = track(await h.adapter.ensureApp(h.spec()))
    const deploy = await h.adapter.deploy(app, { sha: sha("f"), archive: h.archive })
    const abort = new AbortController()
    const following = drainLogs(h.adapter.streamLogs(deploy, abort.signal))
    await sleep(20)
    abort.abort()
    await within(timeoutMs, following, "aborted streamLogs")
  })

  contract("teardown waits through queued and building, then deletes", async (h, track) => {
    const app = track(await h.adapter.ensureApp(h.spec()))
    const deploy = await h.adapter.deploy(app, { sha: sha("g"), archive: h.archive })
    let done = false
    const teardown = h.adapter.teardown(app).then(() => {
      done = true
    })
    await h.untilBuilding(deploy)
    await sleep(20)
    assert.equal(done, false, "teardown returned while the build was running")
    assert.ok(
      (await h.adapter.list(h.spec())).some((r) => r.id === app.id),
      "app deleted under a running build",
    )
    await h.settle()
    await within(timeoutMs, teardown, "teardown")
    assert.ok(!(await h.adapter.list(h.spec())).some((r) => r.id === app.id))
  })

  contract("teardown waits for a second build queued behind a running one", async (h, track) => {
    const app = track(await h.adapter.ensureApp(h.spec()))
    const first = await h.adapter.deploy(app, { sha: sha("h"), archive: h.archive })
    await h.untilBuilding(first)
    const second = h.adapter.deploy(app, { sha: sha("i"), archive: h.archive })
    if (h.queuedDeploy === "refuses") {
      await assert.rejects(second, BusyError)
      return
    }
    const queued = await second
    let done = false
    const teardown = h.adapter.teardown(app).then(() => {
      done = true
    })
    await h.untilBuilding(queued)
    await sleep(20)
    assert.equal(done, false, "teardown returned while the second build was running")
    await h.settle()
    await within(timeoutMs, teardown, "teardown")
    assert.ok(TERMINAL_STATES.has((await h.adapter.status(queued)).state))
    assert.ok(!(await h.adapter.list(h.spec())).some((r) => r.id === app.id))
  })

  contract("a deploy submitted while teardown waits is refused, or teardown waits for it too", async (h, track) => {
    const app = track(await h.adapter.ensureApp(h.spec()))
    const first = await h.adapter.deploy(app, { sha: sha("j"), archive: h.archive })
    await h.untilBuilding(first)
    let done = false
    const teardown = h.adapter.teardown(app).then(() => {
      done = true
    })
    await sleep(20)
    const late = await h.adapter.deploy(app, { sha: sha("k"), archive: h.archive }).then(
      (ref) => ref,
      (error: unknown) => {
        assert.ok(error instanceof BusyError || error instanceof NotFoundError, String(error))
        return undefined
      },
    )
    if (late) {
      await h.untilBuilding(late)
      await sleep(20)
      assert.equal(done, false, "teardown returned while a deploy submitted during it was running")
    }
    await h.settle()
    await within(timeoutMs, teardown, "teardown")
    if (late) assert.ok(TERMINAL_STATES.has((await h.adapter.status(late)).state))
    assert.ok(!(await h.adapter.list(h.spec())).some((r) => r.id === app.id))
  })

  contract("concurrent teardowns of one app both succeed", async (h, track) => {
    const app = track(await h.adapter.ensureApp(h.spec()))
    const deploy = await h.adapter.deploy(app, { sha: sha("l"), archive: h.archive })
    await h.untilBuilding(deploy)
    const both = Promise.all([h.adapter.teardown(app), h.adapter.teardown(app)])
    await sleep(20)
    await h.settle()
    await within(timeoutMs, both, "concurrent teardowns")
    assert.ok(!(await h.adapter.list(h.spec())).some((r) => r.id === app.id))
  })

  contract("teardown removes the app and is a no-op once it is gone", async (h, track) => {
    const app = track(await h.adapter.ensureApp(h.spec()))
    await h.adapter.teardown(app)
    assert.ok(!(await h.adapter.list(h.spec())).some((r) => r.id === app.id))
    await h.adapter.teardown(app)
    await (await h.restart()).teardown(app)
  })
}
