import assert from "node:assert/strict"
import { test } from "node:test"
import type { PreviewConfig } from "../../src/orchestrator/index.ts"
import { FakeProvider } from "../../src/providers/fake/index.ts"
import {
  type AppRef,
  BusyError,
  type ContainerInfo,
  type DeployRef,
  NotFoundError,
  ProviderError,
  type SourceRef,
} from "../../src/providers/index.ts"
import type { Job } from "../../src/server/jobs.ts"
import { T0 } from "../github/fake.ts"
import { config, pullRequest, repository, setup, sha } from "./harness.ts"

type Harness = ReturnType<typeof setup>

const row = (h: Harness, n = 12, app = "web") =>
  h.gh.comments
    .find((c) => c.issue === n)
    ?.body.split("\n")
    .find((l) => l.startsWith(`| ${app} `)) ?? ""
const count = (h: Harness, sql: string) => (h.db.prepare(sql).get() as { n: number }).n
const shas = (fake: FakeProvider) => fake.deploys.map((d) => d.sha.slice(-1))

function command(h: Harness, login: string, n = 12) {
  h.deliver("issue_comment", {
    action: "created",
    issue: { number: n, pull_request: {} },
    comment: { body: "/pullcast deploy", user: { login }, created_at: new Date(h.clock.now).toISOString() },
    repository,
    installation: { id: 5 },
  })
}

const job = (kind: string, payload: unknown): Job => ({
  id: 9999,
  kind,
  payload,
  status: "running",
  attempts: 1,
  maxAttempts: 5,
  leaseOwner: "x",
  leaseUntil: null,
  lastError: null,
})
const event = (action: string, n: number, head: string, opts: Parameters<typeof pullRequest>[2] = {}) => ({
  event: "pull_request",
  payload: { action, number: n, pull_request: pullRequest(n, head, opts), repository, installation: { id: 5 } },
})

function override(fake: FakeProvider, methods: object): FakeProvider {
  return Object.assign(Object.create(fake) as FakeProvider, methods)
}

// GitHub reporting

test("a provider error longer than a check run allows is capped, and the pr still reaches torn down", async () => {
  const fake = new FakeProvider()
  const provider = override(fake, {
    async status(ref: DeployRef) {
      const s = await fake.status(ref)
      return s.state === "ready" ? { state: "failed" as const, id: s.id, error: "x".repeat(70_000) } : s
    },
  })
  const h = setup({
    provider,
    routes: [
      (call) => {
        const summary = (call.body as { output?: { summary?: string } } | undefined)?.output?.summary
        return summary && Buffer.byteLength(summary) > 65_535
          ? { status: 422, body: { message: "too long" } }
          : undefined
      },
    ],
  })
  h.pr("opened", 12, sha(1))
  await h.run()
  fake.drain()
  await h.run()
  assert.match(row(h), /\| Failed \|/)
  assert.equal(h.gh.check("web", sha(1))?.conclusion, "failure")
  h.pr("closed", 12, sha(1))
  await h.run(50)
  assert.match(row(h), /Torn down/)
  assert.equal(count(h, "SELECT count(*) AS n FROM github_outbox"), 0)
})

test("a refused deployment write does not hold back the sticky comment, and is dropped after a few tries", async () => {
  let posts = 0
  const h = setup({
    routes: [
      (call) => {
        if (call.method !== "POST" || !call.url.endsWith("/deployments")) return undefined
        posts++
        return { status: 403, body: { message: "Resource not accessible by integration" } }
      },
    ],
  })
  h.pr("opened", 12, sha(1))
  await h.run()
  h.fake.drain()
  await h.advance(3_600_000)
  assert.equal(h.gh.comments.length, 1)
  assert.match(row(h), /\| Ready \|/)
  assert.ok(posts <= 6, `deployment POSTed ${posts} times`)
  assert.equal(count(h, "SELECT count(*) AS n FROM github_outbox"), 0)
})

test("a write to a github object that is gone is dropped at once", async () => {
  let writes = 0
  const h = setup({
    routes: [
      (call) => {
        if (call.method === "GET" || !call.url.includes("/check-runs")) return undefined
        writes++
        return { status: 404, body: { message: "Not Found" } }
      },
    ],
  })
  h.pr("opened", 12, sha(1))
  await h.run()
  h.fake.drain()
  await h.advance(3_600_000)
  assert.match(row(h), /\| Ready \|/)
  assert.equal(writes, 3, "queued, building and ready, once each")
})

test("a repo gone from github stops the writes instead of retrying them forever", async () => {
  let gone = false
  const h = setup({
    routes: [
      (call) => (gone && call.url.includes("/repos/") ? { status: 404, body: { message: "Not Found" } } : undefined),
    ],
  })
  h.pr("opened", 12, sha(1))
  await h.run()
  gone = true
  const mark = h.ghCalls.length
  h.fake.drain()
  await h.run(20)
  const before = count(h, "SELECT count(*) AS n FROM jobs")
  await h.advance(24 * 3_600_000)
  assert.ok(count(h, "SELECT count(*) AS n FROM jobs") - before < 10)
  const lists = h.ghCalls.slice(mark).filter((c) => c.method === "GET" && c.url.includes("/issues/12/comments"))
  assert.equal(lists.length, 1)
})

test("a rate limit's retry time is honoured", async () => {
  let until = 0
  let hits = 0
  const h = setup({
    routes: [
      (call) => {
        if (call.method !== "POST" || !call.url.endsWith("/check-runs")) return undefined
        hits++
        return h.clock.now < until
          ? {
              status: 403,
              body: { message: "You have exceeded a secondary rate limit" },
              headers: { "retry-after": "600" },
            }
          : undefined
      },
    ],
  })
  until = h.clock.now + 600_000
  h.pr("opened", 12, sha(1))
  await h.advance(10_000)
  h.fake.drain()
  await h.advance(589_000)
  assert.equal(hits, 1)
})

test("check runs never show internal addresses from the probe", async () => {
  const h = setup({
    useRealProbe: true,
    probeOptions: { timeoutMs: 1, intervalMs: 1, resolve: async () => [{ address: "10.20.30.40", family: 4 }] },
  })
  h.pr("opened", 12, sha(1))
  await h.run()
  h.fake.drain()
  await h.run()
  const runs = JSON.stringify(h.gh.checkRuns)
  assert.match(row(h), /Failed \(unhealthy\)/)
  assert.doesNotMatch(runs, /10\.20\.30\.40/)
})

test("check runs and deployments never show the repo's secret values", async () => {
  const fake = new FakeProvider()
  const provider = override(fake, {
    async status(ref: DeployRef) {
      const s = await fake.status(ref)
      return s.state === "ready" ? { state: "failed" as const, id: s.id, error: "auth failed with hunter2-token" } : s
    },
  })
  const h = setup({
    provider,
    secret: () => "hunter2-token",
    configs: () => ({ ...config, apps: { web: { ...config.apps.web!, env: { TOKEN: { secret: "TOKEN" } } } } }),
  })
  h.pr("opened", 12, sha(1))
  await h.run()
  fake.drain()
  await h.run()
  assert.match(row(h), /\| Failed \|/)
  assert.doesNotMatch(JSON.stringify(h.ghCalls.map((c) => c.body)), /hunter2-token/)
})

test("a closed ready pr marks its deployment inactive without calling the serving commit superseded", async () => {
  const h = setup()
  h.pr("opened", 12, sha(1))
  await h.run()
  h.fake.drain()
  await h.run()
  const before = h.ghCalls.length
  h.pr("closed", 12, sha(1))
  await h.run()
  const after = h.ghCalls.slice(before)
  const titles = after
    .filter((c) => c.url.includes("/check-runs") && c.method !== "GET")
    .map((c) => (c.body as { output?: { title: string } }).output?.title)
  const states = after.filter((c) => c.url.includes("/statuses")).map((c) => (c.body as { state: string }).state)
  assert.ok(!titles.includes("Superseded"), String(titles))
  assert.ok(states.includes("inactive"), String(states))
})

test("a push to a ready pr leaves the serving commit's check green until the new build ends", async () => {
  const h = setup()
  h.pr("opened", 12, sha(1))
  await h.run()
  h.fake.drain()
  await h.run()
  h.pr("synchronize", 12, sha(2))
  await h.run(4)
  assert.equal(h.gh.check("web", sha(1))?.conclusion, "success")
})

// provider failures

test("an app the provider is busy with backs off and lets the next app build", async () => {
  const fake = new FakeProvider()
  const provider = override(fake, {
    async deploy(ref: AppRef, source: SourceRef): Promise<DeployRef> {
      if (ref.pr === 12) throw new BusyError("busy")
      return fake.deploy(ref, source)
    },
  })
  const h = setup({ provider })
  h.pr("opened", 12, sha(1))
  h.pr("opened", 13, sha(2))
  await h.advance(3_600_000)
  assert.deepEqual(shas(fake), ["2"])
  assert.ok(h.gh.checkRuns.filter((r) => r.head_sha === sha(1)).every((r) => r.status !== "in_progress"))
})

test("an app the provider stays busy with is retried every half minute, not every poll", async () => {
  let attempts = 0
  const provider = override(new FakeProvider(), {
    async deploy(): Promise<DeployRef> {
      attempts++
      throw new BusyError("busy")
    },
  })
  const h = setup({ provider })
  h.pr("opened", 12, sha(1))
  await h.advance(600_000)
  assert.ok(attempts >= 10 && attempts <= 25, `${attempts} uploads in 10 minutes`)
})

test("a build the provider no longer knows releases its slot and lets teardown run", async () => {
  const fake = new FakeProvider()
  let deleted = false
  const provider = override(fake, {
    async status(ref: DeployRef) {
      if (deleted) throw new NotFoundError(`no app ${ref.app.id}`)
      return fake.status(ref)
    },
  })
  const h = setup({ provider })
  h.pr("opened", 12, sha(1))
  h.pr("opened", 13, sha(2))
  await h.advance(60_000)
  deleted = true
  fake.apps.clear()
  await h.advance(60_000)
  assert.equal(count(h, "SELECT count(*) AS n FROM preview_apps WHERE flight IS NOT NULL"), 0)
  fake.drain()
  h.pr("closed", 12, sha(1))
  await h.advance(3_600_000)
  assert.equal(count(h, "SELECT count(*) AS n FROM preview_apps WHERE flight IS NOT NULL"), 0)
  assert.match(row(h), /Torn down/)
})

test("a status call that keeps failing ends the build as lost", async () => {
  const fake = new FakeProvider()
  let calls = 0
  const provider = override(fake, {
    async status() {
      calls++
      throw new ProviderError("dokploy answered 502")
    },
  })
  const h = setup({ provider })
  h.pr("opened", 12, sha(1))
  await h.advance(24 * 3_600_000)
  assert.equal(count(h, "SELECT count(*) AS n FROM preview_apps WHERE flight IS NOT NULL"), 0)
  assert.match(row(h), /Lost/)
  assert.ok(calls < 100, `status called ${calls} times`)
})

test("a failing teardown backs off", async () => {
  const fake = new FakeProvider()
  let calls = 0
  const provider = override(fake, {
    async teardown() {
      calls++
      throw new ProviderError("dokploy still has the app after deleting it")
    },
  })
  const h = setup({ provider })
  h.pr("opened", 12, sha(1))
  await h.run()
  fake.drain()
  await h.run()
  h.pr("closed", 12, sha(1))
  await h.advance(3_600_000)
  assert.ok(calls > 1 && calls < 20, `teardown called ${calls} times in an hour`)
})

test("a tick that hangs past its job timeout does not end the tick chain", async () => {
  const fake = new FakeProvider()
  let hang = false
  const provider = override(fake, {
    async status(ref: DeployRef) {
      if (hang) return new Promise<never>(() => {})
      return fake.status(ref)
    },
  })
  const h = setup({ provider, jobTimeoutMs: 30 })
  h.pr("opened", 12, sha(1))
  await h.run(6)
  hang = true
  await h.run(40)
  hang = false
  fake.drain()
  await h.advance(3_600_000)
  assert.match(row(h), /\| Ready \|/)
})

test("a resubmitted build that fails before upload is not resubmitted again", async () => {
  const fake = new FakeProvider()
  let ensure = 0
  const provider = override(fake, {
    async status() {
      return { state: "lost" as const }
    },
    async ensureApp(spec: Parameters<FakeProvider["ensureApp"]>[0]) {
      if (++ensure === 2) throw new Error("provider 500")
      return fake.ensureApp(spec)
    },
  })
  const h = setup({ provider, lostAfterMs: 60_000 })
  h.pr("opened", 12, sha(1))
  await h.advance(6 * 3_600_000)
  assert.equal(fake.deploys.length, 2)
})

test("a queued build is cancelled when a newer push arrives", async () => {
  const fake = new FakeProvider()
  let cancels = 0
  const cancelling = new Set<string>()
  const provider = override(fake, {
    capabilities: { pinCommit: true, cancel: true, logStream: "stream", compose: false },
    // The cancel takes effect after one more status read, as on a provider that cancels asynchronously.
    async cancel(ref: DeployRef) {
      cancels++
      if (fake.deploys.find((x) => x.id === ref.id)?.state !== "queued") throw new Error("already started")
      cancelling.add(ref.id ?? "")
    },
    async status(ref: DeployRef) {
      const d = fake.deploys.find((x) => x.id === ref.id)
      if (d && cancelling.delete(ref.id ?? "")) {
        d.state = "canceled"
        fake.store.notify()
        return { state: "queued" as const, id: ref.id }
      }
      return fake.status(ref)
    },
  })
  const h = setup({ provider })
  h.pr("opened", 12, sha(1))
  await h.run()
  h.pr("synchronize", 12, sha(2))
  await h.run(20)
  fake.drain()
  await h.run()
  assert.deepEqual(
    fake.deploys.map((d) => `${d.sha.slice(-1)}:${d.state}`),
    ["1:canceled", "2:ready"],
  )
  assert.match(row(h), /\| Ready \|/)
  assert.equal(cancels, 1)
})

test("only a new container that is running and healthy, or has no health check, counts as serving", async () => {
  const run = async (before: ContainerInfo[], after: ContainerInfo[]) => {
    const fake = new FakeProvider()
    let phase = 0
    const provider = override(fake, {
      async snapshotContainers() {
        return phase === 0 ? before : after
      },
    })
    const h = setup({
      provider,
      probeImpl: async (o) =>
        (await o.isNewContainer?.()) ? { state: "ready", status: 200 } : { state: "unhealthy", error: "never" },
    })
    h.pr("opened", 12, sha(1))
    await h.run()
    phase = 1
    fake.drain()
    await h.run()
    return row(h)
  }
  const old = { id: "a", running: true, health: "none" } as const
  assert.match(await run([old], [old]), /Failed \(unhealthy\)/, "old container only")
  assert.match(await run([], [{ id: "b", running: false, health: "none" }]), /Failed \(unhealthy\)/, "not running")
  assert.match(await run([], [{ id: "b", running: true, health: "starting" }]), /Failed \(unhealthy\)/, "starting")
  assert.match(await run([], [{ id: "b", running: true, health: "unhealthy" }]), /Failed \(unhealthy\)/, "unhealthy")
  assert.match(await run([old], [old, { id: "b", running: true, health: "healthy" }]), /\| Ready \|/, "healthy")
  assert.match(await run([], [{ id: "b", running: true, health: "none" }]), /\| Ready \|/, "no health check")
})

/** A build whose new container never comes up, on a provider that answers `afterUnhealthy` with `after`. */
function noContainer(after: (ref: AppRef) => Promise<"older" | "stopped">, probe?: () => Promise<void>) {
  const fake = new FakeProvider()
  const provider = override(fake, { snapshotContainers: async () => [], afterUnhealthy: after })
  const h = setup({
    provider,
    probeImpl: async (o) => {
      await probe?.()
      return (await o.isNewContainer?.()) ? { state: "ready", status: 200 } : { state: "unhealthy", error: "never" }
    },
  })
  return { fake, h }
}

async function opened({ fake, h }: { fake: FakeProvider; h: Harness }) {
  h.pr("opened", 12, sha(1))
  await h.run()
  fake.drain()
  await h.run()
}

test("an adapter that keeps an older build serving leaves the preview up", async () => {
  const t = noContainer(async () => "older")
  await opened(t)
  assert.match(row(t.h), /\| Failed \(unhealthy\) \| \[web-shop-pr12/)
  assert.doesNotMatch(JSON.stringify(t.h.gh.checkRuns), /stopped/)
})

test("an adapter that fails to stop the preview leaves it up and logs it", async () => {
  const t = noContainer(async () => {
    throw new ProviderError("stop refused")
  })
  await opened(t)
  assert.match(row(t.h), /\| Failed \(unhealthy\) \| \[web-shop-pr12/)
  assert.ok(t.h.lines.some((l) => l.includes("could not stop the unhealthy preview") && l.includes("stop refused")))
})

test("a stop interrupted by the job's abort ends the job instead of reporting", async () => {
  const controller = new AbortController()
  const t = noContainer(async () => {
    controller.abort()
    throw new Error("aborted")
  })
  t.h.pr("opened", 12, sha(1))
  await t.h.run()
  t.fake.drain()
  await assert.rejects(
    t.h.orchestrator.handler(job("orchestrator.tick", { connection: "keep" }), controller.signal),
    /aborted/,
  )
  assert.equal(t.h.gh.check("web", sha(1))?.conclusion, undefined)
})

test("a container check that never answers is no reason to stop the preview", async () => {
  const fake = new FakeProvider()
  let stops = 0
  let snapshots = 0
  const provider = override(fake, {
    async snapshotContainers() {
      if (snapshots++ > 0) throw new ProviderError("docker ps failed")
      return []
    },
    async afterUnhealthy() {
      stops++
      return "stopped" as const
    },
  })
  const h = setup({
    provider,
    probeImpl: async (o) => {
      await o.isNewContainer?.().catch(() => false)
      return { state: "unhealthy", error: "never" }
    },
  })
  await opened({ fake, h })
  assert.equal(stops, 0)
  assert.match(row(h), /\| Failed \(unhealthy\) \| \[web-shop-pr12/)
})

test("the check run of a stopped preview says it was stopped", async () => {
  const t = noContainer(async () => "stopped")
  await opened(t)
  assert.match(
    JSON.stringify(t.h.gh.check("web", sha(1))),
    /never; the preview was stopped so a restart can't boot this build/,
  )
})

test("a push that lands while the probe runs still gets the failing build stopped", async () => {
  let stops = 0
  let release: () => void = () => {}
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  let probing = false
  const t = noContainer(
    async () => {
      stops++
      return "stopped"
    },
    async () => {
      if (probing) await gate
    },
  )
  t.h.pr("opened", 12, sha(1))
  await t.h.run()
  t.fake.drain()
  probing = true
  const signal = new AbortController().signal
  const tick = t.h.orchestrator.handler(job("orchestrator.tick", { connection: "keep" }), signal)
  await new Promise((resolve) => setImmediate(resolve))
  t.h.gh.pulls.set(12, pullRequest(12, sha(2)))
  await t.h.orchestrator.handler(job("github.pull_request", event("synchronize", 12, sha(2))), signal)
  release()
  await tick
  await t.h.run()
  assert.equal(stops, 1)
  assert.equal(t.h.gh.check("web", sha(1))?.conclusion, "neutral")
})

test("a provider build of another commit than submitted fails", async () => {
  const fake = new FakeProvider()
  const provider = override(fake, {
    async status(ref: DeployRef) {
      const s = await fake.status(ref)
      return s.state === "ready" ? { ...s, sha: sha(77) } : s
    },
  })
  const h = setup({ provider })
  h.pr("opened", 12, sha(1))
  await h.run()
  fake.drain()
  await h.run()
  assert.match(row(h), /\| Failed \|/)
})

test("a provider that returns no deployment id on submit still reaches ready, push after push", async () => {
  const fake = new FakeProvider({ idOnSubmit: false })
  const h = setup({ provider: fake })
  h.pr("opened", 12, sha(1))
  await h.run()
  fake.drain()
  await h.run()
  assert.match(row(h), /\| Ready \|/)
  h.pr("synchronize", 12, sha(2))
  await h.run()
  fake.drain()
  await h.run()
  assert.match(row(h), /\| Ready \|/)
  assert.equal(h.gh.check("web", sha(2))?.conclusion, "success")
  assert.deepEqual(
    fake.deploys.map((d) => `${d.sha.slice(-1)}:${d.state}`),
    ["1:ready", "2:ready"],
  )
})

test("a queued job the fake loses is waited out, then resubmitted once and built", async () => {
  const fake = new FakeProvider()
  const h = setup({ provider: fake, lostAfterMs: 60_000 })
  h.pr("opened", 12, sha(1))
  const opened = h.clock.now
  await h.run(3)
  assert.equal(fake.deploys.length, 1)
  fake.lose(fake.deploys[0]!.id)
  await h.advance(opened + 30_000 - h.clock.now)
  assert.equal(fake.deploys.length, 1, "resubmitted before the lost wait ran out")
  await h.advance(120_000)
  assert.deepEqual(
    fake.deploys.map((d) => `${d.sha.slice(-1)}:${d.state}`),
    ["1:lost", "1:queued"],
  )
  fake.drain()
  await h.run()
  assert.match(row(h), /\| Ready \|/)
})

test("a lost build is resubmitted only once", async () => {
  const fake = new FakeProvider()
  const provider = override(fake, {
    async status() {
      return { state: "lost" as const }
    },
  })
  const h = setup({ provider, lostAfterMs: 60_000 })
  h.pr("opened", 12, sha(1))
  await h.run(400)
  assert.equal(fake.deploys.length, 2)
  assert.match(row(h), /Lost/)
})

test("a long running build is flagged", async () => {
  const h = setup({ stuckAfterMs: 60_000 })
  h.pr("opened", 12, sha(1))
  await h.run(3)
  h.fake.advance()
  h.clock.now += 120_000
  await h.run(3)
  assert.match(h.lines.join("\n"), /build looks stuck/)
})

test("an app created but never persisted is found again at teardown", async () => {
  const fake = new FakeProvider()
  fake.store.loseNextCreate = true
  const h = setup({ provider: fake })
  h.pr("opened", 12, sha(1))
  await h.run(1)
  await h.runner.runOnce()
  assert.equal(fake.apps.size, 1)
  h.pr("closed", 12, sha(1))
  await h.run(40)
  assert.equal(fake.apps.size, 0)
})

// fork approval

test("a deploy command from a non-collaborator, which GitHub answers 404, is ignored like a reader's", async () => {
  let permissionCalls = 0
  const h = setup({
    routes: [
      (call) =>
        call.url.endsWith("/collaborators/stranger/permission") && ++permissionCalls
          ? { status: 404, body: { message: "Not Found" } }
          : undefined,
    ],
  })
  h.pr("opened", 12, sha(1), { fork: true })
  await h.run()
  command(h, "stranger")
  await h.run()
  assert.equal(permissionCalls, 1, "not retried")
  assert.equal(count(h, "SELECT count(*) AS n FROM jobs WHERE status != 'done'"), 0)
  assert.match(h.lines.join("\n"), /deploy command from a non-writer ignored/)
  assert.equal(h.fake.deploys.length, 0)
})

test("a deploy command approves only the head that existed when it was written", async () => {
  let permissionCalls = 0
  const h = setup({
    backoff: 1000,
    routes: [
      (call) =>
        call.url.endsWith("/permission") && ++permissionCalls === 1
          ? { status: 502, body: { message: "Bad Gateway" } }
          : undefined,
    ],
  })
  h.pr("opened", 12, sha(1), { fork: true })
  await h.run()
  h.gh.permissions.set("maintainer", "write")
  h.clock.now += 1000
  command(h, "maintainer")
  h.clock.now += 1000
  h.pr("synchronize", 12, sha(2), { fork: true })
  await h.run(40)
  h.fake.drain()
  await h.run()
  assert.deepEqual(h.fake.deploys, [])
})

test("a deploy command is ignored when the head moved past what was stored", async () => {
  const h = setup()
  h.pr("opened", 12, sha(1), { fork: true })
  await h.run()
  h.gh.permissions.set("maint", "write")
  h.gh.pulls.set(12, pullRequest(12, sha(2), { fork: true }))
  h.clock.now += 1000
  command(h, "maint")
  await h.run()
  assert.equal(h.fake.deploys.length, 0)
  assert.match(row(h), /Skipped \(fork\)/)
})

test("force-pushing back to an approved commit needs approval again", async () => {
  const h = setup()
  h.pr("opened", 12, sha(1), { fork: true })
  await h.run()
  h.gh.permissions.set("maint", "write")
  h.clock.now += 1000
  command(h, "maint")
  await h.run()
  h.fake.drain()
  await h.run()
  assert.equal(h.fake.deploys.length, 1)
  h.pr("synchronize", 12, sha(2), { fork: true })
  await h.run()
  h.pr("synchronize", 12, sha(1), { fork: true })
  await h.run()
  h.fake.drain()
  await h.run()
  assert.equal(h.fake.deploys.length, 1)
})

// webhooks

test("bot prs are skipped", async () => {
  const h = setup()
  h.pr("opened", 12, sha(1), { bot: true })
  await h.run()
  assert.match(row(h), /Skipped \(bot\)/)
  assert.equal(h.fake.deploys.length, 0)
})

test("a connection outside the allowlist gets nothing, and a failing allowlist denies", async () => {
  for (const allowConnection of [
    () => false,
    () => {
      throw new Error("allowlist unreadable")
    },
  ]) {
    const h = setup({ allowConnection })
    h.pr("opened", 12, sha(1))
    await h.run()
    assert.equal(h.fake.apps.size, 0)
    assert.equal(h.gh.comments.length, 0)
  }
})

test("a payload whose number, repo or state does not match its pull request is dropped", async () => {
  const h = setup()
  h.gh.pulls.set(12, pullRequest(12, sha(1)))
  h.deliver("pull_request", {
    action: "opened",
    number: 99,
    pull_request: pullRequest(12, sha(1)),
    repository,
    installation: { id: 5 },
  })
  const other = pullRequest(12, sha(1))
  ;(other.base.repo as { id: number }).id = 999
  h.deliver("pull_request", { action: "opened", number: 12, pull_request: other, repository, installation: { id: 5 } })
  h.deliver("pull_request", {
    action: "closed",
    number: 12,
    pull_request: pullRequest(12, sha(1)),
    repository,
    installation: { id: 5 },
  })
  await h.run()
  assert.equal(h.configLoads.length, 0)
  assert.equal(h.lines.join("\n").match(/webhook payload rejected/g)?.length, 3)
})

test("redelivering the webhook of a failed build builds it again", async () => {
  const fake = new FakeProvider({ outcome: () => "failed" })
  const h = setup({ provider: fake })
  h.pr("opened", 12, sha(1))
  await h.run()
  fake.drain()
  await h.run()
  assert.match(row(h), /\| Failed \|/)
  h.pr("opened", 12, sha(1))
  await h.run()
  fake.drain()
  await h.run()
  assert.equal(fake.deploys.length, 2)
})

test("an app name that is not a short lowercase slug shows why it was skipped", async () => {
  const h = setup({ configs: () => ({ ...config, apps: { Web: config.apps.web!, web: config.apps.web! } }) })
  h.pr("opened", 12, sha(1))
  await h.run()
  assert.match(row(h, 12, "Web"), /Skipped \(app name must be a lowercase slug/)
  assert.equal(h.gh.checkRuns.filter((r) => r.name.includes("Web")).length, 0)
  h.fake.drain()
  await h.run()
  assert.match(row(h), /\| Ready \|/)
})

// queue

test("builds go out in arrival order", async () => {
  const h = setup()
  h.pr("opened", 11, sha(9))
  await h.run(8)
  h.pr("opened", 12, sha(1))
  await h.run(8)
  h.pr("opened", 13, sha(2))
  await h.run(8)
  for (let i = 0; i < 4; i++) {
    h.fake.drain()
    await h.run()
  }
  assert.deepEqual(shas(h.fake), ["9", "1", "2"])
})

test("a push keeps its place in line, from when it was pushed", async () => {
  const h = setup()
  h.pr("opened", 11, sha(9))
  await h.run()
  h.clock.now += 10
  h.pr("opened", 12, sha(1))
  h.clock.now += 10
  h.pr("opened", 13, sha(2))
  await h.run()
  h.clock.now += 10
  h.pr("synchronize", 12, sha(4))
  await h.run()
  for (let i = 0; i < 4; i++) {
    h.fake.drain()
    await h.run()
  }
  assert.deepEqual(shas(h.fake), ["9", "4", "2"])
})

test("a push during its own build goes ahead of a pr opened after it", async () => {
  const h = setup()
  h.pr("opened", 12, sha(1))
  await h.run()
  h.clock.now += 1000
  h.pr("synchronize", 12, sha(2))
  await h.run()
  h.clock.now += 1000
  h.pr("opened", 13, sha(3))
  await h.run()
  h.fake.drain()
  await h.run()
  assert.deepEqual(shas(h.fake), ["1", "2"])
})

test("a dependsOn cycle of any length is skipped instead of waiting forever", async () => {
  const app = (dep: string) => ({ build: { dockerfile: "Dockerfile" }, port: 3000, dependsOn: [dep] })
  const h = setup({ configs: () => ({ provider: "keep", apps: { a: app("b"), b: app("c"), c: app("a") } }) })
  h.pr("opened", 12, sha(1))
  await h.advance(3_600_000)
  for (const name of ["a", "b", "c"]) assert.match(row(h, 12, name), /Skipped \(failed dependency\)/)
  assert.equal(count(h, "SELECT count(*) AS n FROM jobs WHERE status = 'queued'"), 0)
})

test("a failed dependency skips its dependants", async () => {
  const fake = new FakeProvider({ outcome: () => "failed" })
  const h = setup({
    provider: fake,
    configs: () => ({
      provider: "keep",
      apps: {
        api: { build: { dockerfile: "Dockerfile" }, port: 3000 },
        web: { build: { dockerfile: "Dockerfile" }, port: 3000, dependsOn: ["api"] },
      },
    }),
  })
  h.pr("opened", 12, sha(1))
  for (let i = 0; i < 3; i++) {
    await h.run()
    fake.drain()
  }
  await h.run()
  assert.match(row(h), /Skipped \(failed dependency\)/)
  assert.equal(fake.deploys.length, 1)
})

test("a pr turned away by the cap builds once a slot frees", async () => {
  const h = setup({ maxLiveApps: 1 })
  h.pr("opened", 12, sha(1))
  h.pr("opened", 13, sha(2))
  await h.run()
  h.fake.drain()
  await h.run()
  assert.match(row(h, 13), /preview limit reached/)
  h.pr("closed", 12, sha(1))
  await h.run()
  h.fake.drain()
  await h.run()
  assert.match(row(h, 13), /\| Ready \|/)
})

test("a failed app still holds its slot under the cap", async () => {
  const fake = new FakeProvider({ outcome: () => "failed" })
  const h = setup({ provider: fake, maxLiveApps: 1 })
  h.pr("opened", 12, sha(1))
  await h.run()
  fake.drain()
  await h.run()
  h.pr("opened", 13, sha(2))
  await h.run()
  assert.match(row(h, 13), /preview limit reached/)
})

test("a skipped head stays skipped while the older build drains", async () => {
  let docsOnly = false
  const h = setup({
    configs: (): PreviewConfig => ({ ...config, skip: { paths: ["docs/**"] } }),
    routes: [
      (c) =>
        c.url.includes("/pulls/12/files")
          ? { body: docsOnly ? [{ filename: "docs/a.md" }] : [{ filename: "src/a.ts" }] }
          : undefined,
    ],
  })
  h.pr("opened", 12, sha(1))
  await h.run()
  docsOnly = true
  h.pr("synchronize", 12, sha(2))
  await h.run()
  h.fake.drain()
  await h.run()
  assert.match(row(h), /Skipped \(paths\)/)
})

// races: a second job (a zombie past its timeout, or another process) changes the row mid-step

test("a reopen while the teardown runs ends with a preview again", async () => {
  const fake = new FakeProvider()
  let release: () => void = () => {}
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  let gated = false
  const provider = override(fake, {
    async teardown(ref: AppRef, signal?: AbortSignal) {
      if (gated) await gate
      return fake.teardown(ref, signal)
    },
  })
  const h = setup({ provider })
  h.pr("opened", 12, sha(1))
  await h.run()
  fake.drain()
  await h.run()
  gated = true
  h.pr("closed", 12, sha(1))
  await h.runner.runOnce()
  const signal = new AbortController().signal
  const tick = h.orchestrator.handler(job("orchestrator.tick", { connection: "keep" }), signal)
  await new Promise((resolve) => setImmediate(resolve))
  h.gh.pulls.set(12, pullRequest(12, sha(1)))
  await h.orchestrator.handler(job("github.pull_request", event("reopened", 12, sha(1))), signal)
  release()
  await tick
  await h.run(60)
  fake.drain()
  await h.run(60)
  assert.match(row(h), /\| Ready \|/)
})

test("a push that lands while the probe runs is built next", async () => {
  const fake = new FakeProvider()
  let probing = false
  let release: () => void = () => {}
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const h = setup({
    provider: fake,
    probeImpl: async () => {
      if (probing) await gate
      return { state: "ready", status: 200 }
    },
  })
  h.pr("opened", 12, sha(1))
  await h.run()
  fake.drain()
  probing = true
  const signal = new AbortController().signal
  const tick = h.orchestrator.handler(job("orchestrator.tick", { connection: "keep" }), signal)
  await new Promise((resolve) => setImmediate(resolve))
  h.gh.pulls.set(12, pullRequest(12, sha(2)))
  await h.orchestrator.handler(job("github.pull_request", event("synchronize", 12, sha(2))), signal)
  release()
  await tick
  await h.run(60)
  fake.drain()
  await h.run(60)
  assert.deepEqual(shas(fake), ["1", "2"])
})

// provider moves

function twoProviders() {
  const a = new FakeProvider()
  const b = new FakeProvider()
  return {
    a,
    b,
    connections: { keep: { adapter: a, domain: "preview.test" }, other: { adapter: b, domain: "other.test" } },
  }
}

test("a close during a provider move tears down and never deploys on the new provider", async () => {
  const { a, b, connections } = twoProviders()
  const h = setup({ connections, configs: (at) => ({ ...config, provider: at === sha(2) ? "other" : "keep" }) })
  h.pr("opened", 12, sha(1))
  await h.run()
  a.drain()
  await h.run()
  const signal = new AbortController().signal
  h.gh.pulls.set(12, pullRequest(12, sha(2)))
  await h.orchestrator.handler(job("github.pull_request", event("synchronize", 12, sha(2))), signal)
  h.gh.pulls.set(12, pullRequest(12, sha(2), { state: "closed" }))
  await h.orchestrator.handler(job("github.pull_request", event("closed", 12, sha(2), { state: "closed" })), signal)
  await h.run(40)
  b.drain()
  await h.run(40)
  assert.equal(b.deploys.length, 0)
  assert.equal(a.apps.size, 0)
  assert.match(row(h), /Torn down/)
})

test("a move while the old build runs lets it finish, tears it down, then deploys on the new provider", async () => {
  const { a, b, connections } = twoProviders()
  const h = setup({ connections, configs: (at) => ({ ...config, provider: at === sha(2) ? "other" : "keep" }) })
  h.pr("opened", 12, sha(1))
  await h.run()
  h.pr("synchronize", 12, sha(2))
  await h.run()
  a.drain()
  await h.run()
  b.drain()
  await h.run()
  assert.equal(a.apps.size, 0)
  assert.equal(b.deploys.length, 1)
  assert.match(row(h), /\| Ready \|/)
})

test("a move off a connection that no longer exists deploys on the new one", async () => {
  const { a, b, connections } = twoProviders()
  let provider = "keep"
  const h = setup({ connections, configs: () => ({ ...config, provider }) })
  h.pr("opened", 12, sha(1))
  await h.run()
  a.drain()
  await h.run()
  delete (connections as Partial<typeof connections>).keep
  provider = "other"
  h.pr("synchronize", 12, sha(2))
  await h.run(60)
  b.drain()
  await h.run(60)
  assert.equal(b.deploys.length, 1)
})

test("a move onto a full connection respects its cap", async () => {
  const { a, b } = twoProviders()
  const h = setup({
    connections: {
      keep: { adapter: a, domain: "preview.test" },
      other: { adapter: b, domain: "other.test", maxLiveApps: 1 },
    },
    configs: (at) => ({ ...config, provider: at === sha(9) || at === sha(2) ? "other" : "keep" }),
  })
  h.pr("opened", 13, sha(2))
  await h.run()
  b.drain()
  await h.run()
  h.pr("opened", 12, sha(1))
  await h.run()
  a.drain()
  await h.run()
  h.pr("synchronize", 12, sha(9))
  await h.run(40)
  b.drain()
  await h.run(40)
  assert.equal(count(h, "SELECT count(*) AS n FROM preview_apps WHERE connection = 'other' AND app_ref IS NOT NULL"), 1)
  assert.match(row(h), /preview limit reached/)
})

test("a draft conversion while a build runs ends skipped without probing the build", async () => {
  const h = setup()
  h.pr("opened", 12, sha(1))
  await h.run()
  h.pr("converted_to_draft", 12, sha(1), { draft: true })
  await h.run()
  h.fake.drain()
  await h.run()
  assert.match(row(h), /Skipped \(draft\)/)
  assert.equal(h.probes.length, 0)
})

test("ready for review after a draft conversion builds the same commit again", async () => {
  const h = setup()
  h.pr("opened", 12, sha(1))
  await h.run()
  h.fake.drain()
  await h.run()
  h.pr("converted_to_draft", 12, sha(1), { draft: true })
  await h.run()
  h.pr("ready_for_review", 12, sha(1))
  await h.run()
  h.fake.drain()
  await h.run()
  assert.match(row(h), /\| Ready \|/)
})

test("a finished build is picked up within one poll", async () => {
  const h = setup()
  h.pr("opened", 12, sha(1))
  await h.advance(3_000)
  h.fake.drain()
  await h.advance(10_000)
  assert.match(row(h), /\| Ready \|/)
})

test("an app that keeps failing before upload backs off, and other events do not retry it early", async () => {
  const fake = new FakeProvider()
  const provider = override(fake, {
    async ensureApp(spec: Parameters<FakeProvider["ensureApp"]>[0]) {
      if (spec.pr === 12) throw new Error("provider 500")
      return fake.ensureApp(spec)
    },
  })
  const h = setup({ provider })
  h.pr("opened", 12, sha(1))
  await h.run(3)
  for (let i = 1; i <= 6; i++) {
    h.pr(i === 1 ? "opened" : "synchronize", 13, sha(i), { draft: true })
    await h.run(2)
  }
  const status = () =>
    (h.db.prepare("SELECT status FROM preview_apps WHERE pr_number = 12").get() as { status: string }).status
  assert.equal(status(), "queued")
  await h.advance(3_600_000)
  assert.match(row(h), /\| Failed \|/)
})

/** Runs a tick by hand that stops in `ensureApp`, lets `during` change the pr, then lets the tick go on. */
async function raceSubmit(during: (h: Harness, signal: AbortSignal) => Promise<void>) {
  const fake = new FakeProvider()
  let release: () => void = () => {}
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  let gated = true
  const provider = override(fake, {
    async ensureApp(spec: Parameters<FakeProvider["ensureApp"]>[0]) {
      if (gated) await gate
      return fake.ensureApp(spec)
    },
  })
  const h = setup({ provider })
  h.pr("opened", 12, sha(1))
  await h.runner.runOnce()
  const signal = new AbortController().signal
  const tick = h.orchestrator.handler(job("orchestrator.tick", { connection: "keep" }), signal)
  await new Promise((resolve) => setImmediate(resolve))
  await during(h, signal)
  gated = false
  release()
  await tick
  await h.run(60)
  fake.drain()
  await h.run(60)
  return { h, fake }
}

test("a push while a submit is still preparing stops the older commit before upload", async () => {
  const { fake } = await raceSubmit(async (h, signal) => {
    h.gh.pulls.set(12, pullRequest(12, sha(2)))
    await h.orchestrator.handler(job("github.pull_request", event("synchronize", 12, sha(2))), signal)
  })
  assert.deepEqual(shas(fake), ["2"])
})

test("a close while a submit is still preparing uploads nothing", async () => {
  const { h, fake } = await raceSubmit(async (h, signal) => {
    h.gh.pulls.set(12, pullRequest(12, sha(1), { state: "closed" }))
    await h.orchestrator.handler(job("github.pull_request", event("closed", 12, sha(1), { state: "closed" })), signal)
  })
  assert.deepEqual(fake.deploys, [])
  assert.equal(fake.apps.size, 0)
  assert.match(row(h), /Torn down/)
})

// fork approval clocks

function commentAt(h: Harness, login: string, at: number, body = "/pullcast deploy") {
  h.deliver("issue_comment", {
    action: "created",
    issue: { number: 12, pull_request: {} },
    comment: { body, user: { login }, created_at: new Date(at).toISOString() },
    repository,
    installation: { id: 5 },
  })
}

test("a push right after a deploy command is not approved by it when this server's clock is behind GitHub's", async () => {
  const behind = 3_000
  const h = setup()
  h.gh.permissions.set("maintainer", "write")
  h.pr("opened", 12, sha(1), { fork: true, updatedAt: h.clock.now + behind })
  await h.run()
  const comment = h.clock.now + behind + 5_000
  h.clock.now = comment + 1_000 - behind
  h.pr("synchronize", 12, sha(2), { fork: true, updatedAt: comment + 1_000 })
  await h.run()
  h.clock.now = comment + 2_500 - behind
  commentAt(h, "maintainer", comment)
  await h.run()
  assert.equal(h.fake.deploys.length, 0, "the unreviewed head never deploys")
  assert.ok(h.gh.comments.some((c) => c.body.includes(`head moved to \`${sha(2).slice(0, 7)}\` after your comment`)))
})

test("a deploy command naming a sha approves only that head", async () => {
  const [reviewed, pushed] = ["a".repeat(40), "b".repeat(40)]
  const h = setup()
  h.gh.permissions.set("maintainer", "write")
  h.pr("opened", 12, reviewed, { fork: true })
  await h.run()
  h.clock.now += 1_000
  h.pr("synchronize", 12, pushed, { fork: true })
  await h.run()
  h.clock.now += 1_000
  commentAt(h, "maintainer", h.clock.now, `/pullcast deploy ${reviewed.slice(0, 7)}`)
  await h.run()
  assert.equal(h.fake.deploys.length, 0)
  assert.ok(h.gh.comments.some((c) => c.body.includes("`aaaaaaa` isn't the head of this pull request, it's `bbbbbbb`")))

  h.clock.now += 1_000
  commentAt(h, "maintainer", h.clock.now, `/pullcast deploy ${pushed.slice(0, 12)}`)
  await h.run()
  assert.deepEqual(
    h.fake.deploys.map((d) => d.sha),
    [pushed],
  )
})

// github write retries

test("a check run write that fails is retried, and the app's later writes wait for it", async () => {
  let failures = 2
  const sent: string[] = []
  const h = setup({
    routes: [
      (call) => {
        if (call.method === "GET" || !call.url.includes("/check-runs")) return undefined
        const status = (call.body as { status?: string }).status
        if (status === "queued" && failures > 0) {
          failures--
          return { status: 502, body: { message: "Bad Gateway" } }
        }
        sent.push(String(status))
        return undefined
      },
    ],
  })
  h.pr("opened", 12, sha(1))
  await h.run()
  h.fake.drain()
  await h.advance(3_600_000)
  assert.match(row(h), /\| Ready \|/)
  assert.deepEqual(
    sent.filter((status, i) => status !== sent[i - 1]),
    ["queued", "in_progress", "completed"],
  )
  assert.equal(h.gh.checkRuns.length, 1)
})

test("a sticky comment that keeps failing stops being retried after ten tries", async () => {
  let posts = 0
  const h = setup({
    routes: [
      (call) => {
        if (call.method !== "POST" || !call.url.endsWith("/issues/12/comments")) return undefined
        posts++
        return { status: 502, body: { message: "Bad Gateway" } }
      },
    ],
  })
  h.pr("opened", 12, sha(1))
  await h.run()
  h.fake.drain()
  await h.advance(24 * 3_600_000)
  assert.equal(posts, 10)
})

test("a config loader that throws leaves the live preview alone", async () => {
  const h = setup({
    configs: (at) => {
      if (at === sha(2)) throw new Error("config store down")
      return config
    },
  })
  h.pr("opened", 12, sha(1))
  await h.run()
  h.fake.drain()
  await h.run()
  assert.match(row(h), /\| Ready \|/)
  h.pr("synchronize", 12, sha(2))
  await h.advance(3_600_000)
  assert.equal(h.fake.apps.size, 1)
  assert.ok(!h.fake.calls.includes("teardown"))
  assert.equal(h.fake.deploys.length, 1)
  assert.match(row(h), /\| Ready \|/)
})

test("a push whose webhook job failed for good is picked up by the reconcile", async () => {
  let down = false
  const h = setup({
    reconcileMs: 10 * 60_000,
    configs: () => {
      if (down) throw new Error("github is down")
      return config
    },
  })
  h.pr("opened", 12, sha(1))
  await h.advance(60_000)
  assert.deepEqual(shas(h.fake), ["1"])
  down = true
  h.pr("synchronize", 12, sha(2))
  await h.advance(60_000)
  assert.equal(count(h, "SELECT count(*) AS n FROM jobs WHERE kind = 'github.pull_request' AND status = 'failed'"), 1)
  assert.deepEqual(shas(h.fake), ["1"])
  down = false
  h.fake.drain()
  await h.advance(11 * 60_000)
  h.fake.drain()
  await h.advance(60_000)
  assert.deepEqual(shas(h.fake), ["1", "2"])
})

test("the reconcile reads a bounded batch of open PRs per run and leaves settled ones alone", async () => {
  const h = setup({ reconcileMs: 10 * 60_000, reconcileBatch: 2 })
  for (const n of [12, 13, 14]) h.pr("opened", n, sha(n))
  h.pr("opened", 15, sha(15))
  h.pr("closed", 15, sha(15))
  await h.advance(60_000)
  const reads = () =>
    h.ghCalls
      .filter((c) => c.method === "GET" && /\/pulls\/\d+$/.test(c.url))
      .map((c) => Number(c.url.split("/").pop()))
  const before = reads().length
  const deploys = h.fake.deploys.length
  await h.advance(10 * 60_000)
  assert.deepEqual(reads().slice(before), [12, 13])
  await h.advance(10 * 60_000)
  assert.deepEqual(reads().slice(before), [12, 13, 14, 12])
  assert.equal(h.fake.deploys.length, deploys)
})

test("the reconcile never rebuilds a failed build whose PR has not moved", async () => {
  const fake = new FakeProvider({ outcome: () => "failed" })
  const h = setup({ provider: fake, reconcileMs: 10 * 60_000 })
  h.pr("opened", 12, sha(1))
  await h.advance(60_000)
  fake.drain()
  await h.advance(60_000)
  assert.match(row(h), /\| Failed \|/)
  await h.advance(30 * 60_000)
  fake.drain()
  await h.advance(60_000)
  assert.equal(fake.deploys.length, 1)
})

test("a deploy command whose sha is malformed is answered and approves nothing", async () => {
  const head = "c".repeat(40)
  const h = setup()
  h.gh.permissions.set("maintainer", "write")
  h.pr("opened", 12, head, { fork: true })
  await h.run()
  for (const token of [head.slice(0, 6), head.slice(0, 12).toUpperCase(), "cccccccz", "please", `${head}c`]) {
    h.clock.now += 1_000
    commentAt(h, "maintainer", h.clock.now, `/pullcast deploy ${token}`)
    await h.run()
  }
  assert.equal(h.fake.deploys.length, 0)
  assert.equal(h.gh.comments.filter((c) => c.body.includes("7 to 40 lowercase hex characters")).length, 5)
})

// reconcile

const pullReads = (h: Harness) =>
  h.ghCalls.filter((c) => c.method === "GET" && /\/pulls\/\d+$/.test(c.url)).map((c) => Number(c.url.split("/").pop()))

test("a stale read of a pull request never rolls it back to an older head", async () => {
  const h = setup({ reconcileMs: 10 * 60_000 })
  h.pr("opened", 12, sha(1))
  await h.advance(60_000)
  h.fake.drain()
  h.clock.now += 1_000
  h.pr("synchronize", 12, sha(2))
  await h.advance(60_000)
  h.fake.drain()
  await h.advance(60_000)
  h.gh.pulls.set(12, pullRequest(12, sha(1), { updatedAt: T0 }))
  await h.advance(21 * 60_000)
  assert.deepEqual(shas(h.fake), ["1", "2"])
  assert.equal((h.db.prepare("SELECT head_sha FROM pull_requests").get() as { head_sha: string }).head_sha, sha(2))
})

test("a pull request github answers 404 for three runs in a row is retired and its previews torn down", async () => {
  let gone = false
  const h = setup({
    reconcileMs: 10 * 60_000,
    routes: [
      (call) =>
        gone && call.method === "GET" && call.url.endsWith("/pulls/12")
          ? { status: 404, body: { message: "Not Found" } }
          : undefined,
    ],
  })
  h.pr("opened", 12, sha(1))
  await h.advance(60_000)
  h.fake.drain()
  await h.advance(60_000)
  gone = true
  const before = pullReads(h).length
  await h.advance(21 * 60_000)
  assert.equal(pullReads(h).length - before, 2)
  assert.equal(h.fake.apps.size, 1, "two misses are not enough")
  await h.advance(10 * 60_000)
  h.fake.drain()
  await h.advance(60_000)
  assert.equal(h.fake.apps.size, 0)
  assert.equal((h.db.prepare("SELECT open FROM pull_requests").get() as { open: number }).open, 0)
})

test("a rate limited installation waits while the reconcile reads the others", async () => {
  const h = setup({
    reconcileMs: 10 * 60_000,
    routes: [
      (call) =>
        limited && call.method === "GET" && call.url.endsWith("/pulls/12")
          ? { status: 403, body: { message: "API rate limit exceeded" }, headers: { "retry-after": "1800" } }
          : undefined,
    ],
  })
  let limited = false
  h.pr("opened", 12, sha(1))
  h.pr("opened", 14, sha(4))
  h.gh.pulls.set(13, pullRequest(13, sha(3)))
  h.deliver("pull_request", {
    action: "opened",
    number: 13,
    pull_request: pullRequest(13, sha(3)),
    repository,
    installation: { id: 6 },
  })
  await h.advance(60_000)
  limited = true
  const before = pullReads(h).length
  await h.advance(10 * 60_000)
  assert.deepEqual(pullReads(h).slice(before), [12, 13], "14 shares 12's installation and waits")
  await h.advance(10 * 60_000)
  assert.deepEqual(pullReads(h).slice(before), [12, 13, 13])
})

test("a pull request the reconcile fails to read does not stop the rest of the run", async () => {
  const h = setup({
    reconcileMs: 10 * 60_000,
    routes: [
      (call) =>
        broken && call.method === "GET" && call.url.endsWith("/pulls/12")
          ? { status: 500, body: { message: "boom" } }
          : undefined,
    ],
  })
  let broken = false
  h.pr("opened", 12, sha(1))
  h.pr("opened", 13, sha(3))
  await h.advance(60_000)
  broken = true
  const before = pullReads(h).length
  await h.advance(10 * 60_000)
  assert.deepEqual(pullReads(h).slice(before), [12, 13])
})

test("the reconcile reads each pr once per run when there are fewer than a batch", async () => {
  const h = setup({ reconcileMs: 10 * 60_000, reconcileBatch: 5 })
  h.pr("opened", 12, sha(1))
  h.pr("opened", 13, sha(3))
  await h.advance(60_000)
  h.db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('reconcile_cursor', '[77,12]')").run()
  const before = pullReads(h).length
  await h.advance(10 * 60_000)
  assert.deepEqual(pullReads(h).slice(before), [13, 12])
})

test("the reconcile cursor survives a restart and the first run comes soon after boot", async () => {
  const h = setup({ reconcileMs: 10 * 60_000, reconcileBatch: 1 })
  h.pr("opened", 12, sha(1))
  h.pr("opened", 13, sha(3))
  const boot = h.db.prepare("SELECT min(run_after) AS at FROM jobs WHERE kind = 'orchestrator.reconcile'").get() as {
    at: number
  }
  assert.ok(boot.at - T0 <= 60_000, "first run within a minute of boot")
  await h.advance(61_000)
  const cursor = h.db.prepare("SELECT value FROM meta WHERE key = 'reconcile_cursor'").get() as { value: string }
  assert.equal(cursor.value, "[77,12]")
})

test("the reconcile leaves an approved fork pr alone", async () => {
  const h = setup({ reconcileMs: 10 * 60_000 })
  h.gh.permissions.set("maintainer", "write")
  h.pr("opened", 12, sha(1), { fork: true })
  await h.advance(60_000)
  h.clock.now += 1_000
  commentAt(h, "maintainer", h.clock.now)
  await h.advance(60_000)
  assert.equal(h.fake.deploys.length, 1)
  await h.advance(20 * 60_000)
  assert.ok(!h.lines.some((line) => line.includes("reconcile found a change")))
})

test("a pull request is retired only after three 404s in a row, not three in all", async () => {
  const answers = [404, 404, 200, 404, 404]
  const h = setup({
    reconcileMs: 10 * 60_000,
    routes: [
      (call) => {
        if (!counting || call.method !== "GET" || !call.url.endsWith("/pulls/12")) return undefined
        return answers.shift() === 404 ? { status: 404, body: { message: "Not Found" } } : undefined
      },
    ],
  })
  let counting = false
  h.pr("opened", 12, sha(1))
  await h.advance(60_000)
  h.fake.drain()
  await h.advance(60_000)
  counting = true
  await h.advance(50 * 60_000)
  assert.equal(answers.length, 0)
  assert.equal(h.fake.apps.size, 1)
  assert.equal((h.db.prepare("SELECT open FROM pull_requests").get() as { open: number }).open, 1)
})
