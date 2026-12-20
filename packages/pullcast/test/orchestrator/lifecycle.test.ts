import assert from "node:assert/strict"
import { test } from "node:test"
import type { ProbeHealthOptions } from "../../src/net/safe-fetch.ts"
import { FAKE_FAILING_ARCHIVE, FakeProvider } from "../../src/providers/fake/index.ts"
import {
  type AppRef,
  BusyError,
  type ContainerInfo,
  type DeployRef,
  type SourceRef,
} from "../../src/providers/index.ts"
import { createLogger } from "../../src/server/log.ts"
import { createPruner } from "../../src/server/prune.ts"
import { config, repository, setup, sha } from "./harness.ts"

const HOST = "web-shop-pr12.preview.test"

test("an opened pr gets a ready comment, check run and deployment", async () => {
  const h = setup()
  h.pr("opened", 12, sha(1))
  await h.run()
  assert.match(h.comment(), /\| web \| Building \|/)
  assert.equal(h.gh.check("web", sha(1))?.status, "in_progress")

  h.fake.drain()
  await h.run()
  assert.match(h.comment(), new RegExp(`\\| web \\| Ready \\| \\[${HOST.replaceAll(".", "\\.")}\\]`))
  assert.equal(h.gh.check("web", sha(1))?.conclusion, "success")
  assert.deepEqual(h.probes, [`https://${HOST}/health`])
  const [deployment] = h.gh.deployments
  assert.equal(deployment?.environment, "Preview / web")
  assert.deepEqual(
    h.gh.statuses.map((s) => s.state),
    ["in_progress", "success"],
  )
  assert.equal(h.gh.statuses.at(-1)?.environment_url, `https://${HOST}/`)
  assert.equal(h.gh.comments.length, 1)
})

test("newest push wins: queued commits are replaced, a running build finishes first", async () => {
  const h = setup()
  h.pr("opened", 12, sha(1))
  h.pr("synchronize", 12, sha(2))
  await h.run()
  assert.deepEqual(
    h.fake.deploys.map((d) => d.sha),
    [sha(2)],
  )
  assert.equal(h.gh.check("web", sha(1)), undefined, "a head that moved before handling is never queued")

  h.pr("synchronize", 12, sha(3))
  await h.run()
  assert.equal(h.gh.check("web", sha(3))?.status, "queued")
  h.pr("synchronize", 12, sha(4))
  await h.run()
  assert.equal(h.fake.deploys.length, 1, "no upload over a build that is still queued or running")
  h.fake.drain()
  await h.run()
  h.fake.drain()
  await h.run()
  assert.deepEqual(
    h.fake.deploys.map((d) => d.sha),
    [sha(2), sha(4)],
  )
  assert.equal(h.gh.check("web", sha(2))?.conclusion, "neutral", "the finished older build is superseded")
  assert.equal(h.gh.check("web", sha(3))?.conclusion, "neutral")
  assert.equal(h.gh.check("web", sha(4))?.conclusion, "success")
  assert.match(h.comment(), /\| web \| Ready \|/)
})

test("a build that crashes on boot is failed (unhealthy)", async () => {
  const h = setup({ unhealthy: new Set([HOST]) })
  h.pr("opened", 12, sha(1))
  await h.run()
  h.fake.drain()
  await h.run()
  assert.match(h.comment(), /\| web \| Failed \(unhealthy\) \|/)
  assert.equal(h.gh.check("web", sha(1))?.conclusion, "failure")
  assert.equal(h.gh.statuses.at(-1)?.state, "failure")
})

/** A provider that stops unhealthy previews, with the new containers it reports and the apps it stopped. */
function stopping() {
  const fake = new FakeProvider()
  const stopped: string[] = []
  const containers: ContainerInfo[] = []
  const provider = Object.assign(Object.create(fake) as FakeProvider, {
    async snapshotContainers() {
      return [...containers]
    },
    async afterUnhealthy(ref: AppRef) {
      stopped.push(ref.name)
      return "stopped" as const
    },
  })
  return { fake, provider, stopped, containers }
}

const probeUnless = (unhealthy: Set<string>) => async (o: ProbeHealthOptions) =>
  (await o.isNewContainer?.()) && !unhealthy.has(o.allowedHost)
    ? { state: "ready" as const, status: 200 }
    : { state: "unhealthy" as const, status: 502 }

test("a build whose container never comes up is stopped, and the next good build brings it back", async () => {
  const { fake, provider, stopped, containers } = stopping()
  const h = setup({ provider, probeImpl: probeUnless(new Set()) })
  h.pr("opened", 12, sha(1))
  await h.run()
  fake.drain()
  await h.run()
  assert.deepEqual(stopped, ["pc-abc123-77-pr12-web"])
  assert.match(h.comment(), /\| web \| Failed \(unhealthy\), preview stopped \| - \|/)
  assert.match(h.comment(), /a restart would boot the failing build/)
  assert.doesNotMatch(h.comment(), /No rollback on in-place redeploy/)
  assert.equal(h.gh.check("web", sha(1))?.conclusion, "failure")

  h.pr("synchronize", 12, sha(2))
  await h.run()
  containers.push({ id: "new", running: true, health: "healthy" })
  fake.drain()
  await h.run()
  assert.match(h.comment(), new RegExp(`\\| web \\| Ready \\| \\[${HOST.replaceAll(".", "\\.")}\\]`))
  assert.deepEqual(stopped, ["pc-abc123-77-pr12-web"])
})

test("a build whose container is up but fails the probe through the router keeps serving", async () => {
  const { fake, provider, stopped, containers } = stopping()
  const h = setup({ provider, probeImpl: probeUnless(new Set([HOST])) })
  h.pr("opened", 12, sha(1))
  await h.run()
  containers.push({ id: "new", running: true, health: "healthy" })
  fake.drain()
  await h.run()
  assert.deepEqual(stopped, [])
  assert.match(h.comment(), new RegExp(`\\| web \\| Failed \\(unhealthy\\) \\| \\[${HOST.replaceAll(".", "\\.")}\\]`))
  assert.match(h.comment(), /No rollback on in-place redeploy/)
})

test("a stopped preview stays marked stopped when the next push fails to build", async () => {
  const { fake, provider, containers } = stopping()
  const h = setup({ provider, probeImpl: probeUnless(new Set()) })
  h.pr("opened", 12, sha(1))
  await h.run()
  fake.drain()
  await h.run()
  provider.deploy = async (ref: AppRef, source: SourceRef) =>
    fake.deploy(ref, { ...source, archive: FAKE_FAILING_ARCHIVE })
  h.pr("synchronize", 12, sha(2))
  await h.run()
  fake.drain()
  await h.run()
  assert.match(h.comment(), /\| web \| Failed, preview stopped \| - \|/)

  provider.deploy = (ref: AppRef, source: SourceRef) => fake.deploy(ref, source)
  h.pr("synchronize", 12, sha(3))
  await h.run()
  containers.push({ id: "new", running: true, health: "healthy" })
  fake.drain()
  await h.run()
  assert.match(h.comment(), /\| web \| Ready \|/)
  assert.doesNotMatch(h.comment(), /stopped/)
})

test("a stopped preview that is torn down and reopened does not carry the stopped marker", async () => {
  const { fake, provider } = stopping()
  const h = setup({ provider, probeImpl: probeUnless(new Set()) })
  h.pr("opened", 12, sha(1))
  await h.run()
  fake.drain()
  await h.run()
  h.pr("closed", 12, sha(1))
  await h.run()
  provider.deploy = async (ref: AppRef, source: SourceRef) =>
    fake.deploy(ref, { ...source, archive: FAKE_FAILING_ARCHIVE })
  h.pr("reopened", 12, sha(2))
  await h.run()
  fake.drain()
  await h.run()
  assert.match(h.comment(), /\| web \| Failed \|/)
})

test("a fork pr is skipped until a writer comments /pullcast deploy, and a new push needs approval again", async () => {
  const h = setup()
  h.pr("opened", 12, sha(1), { fork: true })
  await h.run()
  assert.match(h.comment(), /\| web \| Skipped \(fork\) \|/)
  assert.deepEqual(h.configLoads, [sha(0xba5e)], "forks read the base config")
  assert.equal(h.fake.deploys.length, 0)

  h.clock.now += 1000
  const command = (login: string) =>
    h.deliver("issue_comment", {
      action: "created",
      issue: { number: 12, pull_request: {} },
      comment: { body: "/pullcast deploy", user: { login }, created_at: new Date(h.clock.now).toISOString() },
      repository,
      installation: { id: 5 },
    })
  const { pullRequest } = await import("./harness.ts")
  h.gh.pulls.set(12, pullRequest(12, sha(1), { fork: true }))
  command("drive-by")
  await h.run()
  assert.equal(h.fake.deploys.length, 0, "a non-writer cannot approve")

  h.gh.permissions.set("maintainer", "write")
  command("maintainer")
  await h.run()
  h.fake.drain()
  await h.run()
  assert.equal(h.fake.deploys.length, 1)
  assert.match(h.comment(), /\| web \| Ready \|/)

  h.pr("synchronize", 12, sha(2), { fork: true })
  await h.run()
  assert.equal(h.fake.deploys.length, 1)
  assert.match(h.comment(), /\| web \| Skipped \(fork\) \|/)
})

test("closing mid-build waits for the build, then tears down", async () => {
  const h = setup()
  h.pr("opened", 12, sha(1))
  await h.run()
  h.pr("closed", 12, sha(1))
  await h.run()
  assert.ok(!h.fake.calls.includes("teardown"), "never delete under a running build")
  assert.equal(h.fake.apps.size, 1)

  h.fake.drain()
  await h.run()
  assert.equal(h.fake.apps.size, 0)
  assert.match(h.comment(), /\| web \| Torn down \|/)
  assert.equal(h.gh.statuses.at(-1)?.state, "inactive")
  assert.equal(h.probes.length, 0, "a superseded build is not probed")
})

test("a timed-out job and its retry deploy once", async () => {
  const fake = new FakeProvider()
  let release: () => void = () => {}
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const provider = Object.assign(Object.create(fake) as FakeProvider, {
    async deploy(ref: AppRef, source: SourceRef): Promise<DeployRef> {
      await gate
      return fake.deploy(ref, source)
    },
  })
  const h = setup({ provider, jobTimeoutMs: 50 })
  h.pr("opened", 12, sha(1))
  await h.run(3)
  assert.match(h.lines.join("\n"), /job timed out/)
  await h.run(10)
  assert.equal(fake.deploys.length, 0)

  release()
  await new Promise((resolve) => setImmediate(resolve))
  await h.run(10)
  assert.equal(fake.deploys.length, 1)
  fake.drain()
  await h.run()
  assert.equal(fake.deploys.length, 1)
  assert.match(h.comment(), /\| web \| Ready \|/)
})

test("a redelivered webhook under a new delivery id does nothing", async () => {
  const h = setup()
  h.pr("opened", 12, sha(1))
  await h.run()
  h.fake.drain()
  await h.run()
  const writes = h.gh.statuses.length + h.gh.checkRuns.length
  h.pr("opened", 12, sha(1))
  await h.run()
  assert.equal(h.configLoads.length, 1)
  assert.equal(h.fake.deploys.length, 1)
  assert.equal(h.gh.statuses.length + h.gh.checkRuns.length, writes)
})

test("a payload that does not match its event is dropped", async () => {
  const h = setup()
  h.deliver("pull_request", { action: "opened", number: 12, repository, installation: { id: 5 } })
  await h.run()
  assert.match(h.lines.join("\n"), /webhook payload rejected/)
  assert.equal(h.configLoads.length, 0)
})

test("past the live app cap a pr is skipped with the reason", async () => {
  const h = setup({ maxLiveApps: 1 })
  h.pr("opened", 12, sha(1))
  h.pr("opened", 13, sha(2))
  await h.run()
  assert.equal(h.fake.deploys.length, 1)
  assert.ok(h.gh.comments.some((c) => /Skipped \(preview limit reached\)/.test(c.body)))
})

test("a build lost without a trace is resubmitted once with the same commit", async () => {
  const fake = new FakeProvider()
  let uploads = 0
  const provider = Object.assign(Object.create(fake) as FakeProvider, {
    async deploy(ref: AppRef, source: SourceRef): Promise<DeployRef> {
      uploads++
      if (uploads === 1) throw new Error("socket hang up")
      return fake.deploy(ref, source)
    },
  })
  const h = setup({ provider, lostAfterMs: 60_000 })
  h.pr("opened", 12, sha(1))
  await h.run(60)
  assert.equal(uploads, 2)
  assert.deepEqual(
    fake.deploys.map((d) => d.sha),
    [sha(1)],
  )
  fake.drain()
  await h.run()
  assert.match(h.comment(), /\| web \| Ready \|/)
})

test("a webhook delivered after close does not bring the preview back", async () => {
  const h = setup()
  h.pr("opened", 12, sha(1))
  await h.run()
  h.fake.drain()
  await h.run()
  h.pr("closed", 12, sha(1))
  await h.run()
  const { pullRequest, repository: repo } = await import("./harness.ts")
  h.deliver("pull_request", {
    action: "synchronize",
    number: 12,
    pull_request: pullRequest(12, sha(1)),
    repository: repo,
    installation: { id: 5 },
  })
  await h.run()
  assert.equal(h.fake.apps.size, 0)
  assert.match(h.comment(), /\| web \| Torn down \|/)
})

test("one app that keeps failing does not block other prs on the connection", async () => {
  const fake = new FakeProvider()
  const provider = Object.assign(Object.create(fake) as FakeProvider, {
    async ensureApp(spec: Parameters<FakeProvider["ensureApp"]>[0]) {
      if (spec.pr === 12) throw new Error("provider 500")
      return fake.ensureApp(spec)
    },
  })
  const h = setup({ provider })
  h.pr("opened", 12, sha(1))
  h.pr("opened", 13, sha(2))
  await h.run(80)
  assert.deepEqual(
    fake.deploys.map((d) => d.sha),
    [sha(2)],
  )
  fake.drain()
  await h.run(80)
  assert.ok(h.gh.comments.some((c) => /\| web \| Failed \|/.test(c.body)))
})

test("a build the provider calls lost is only torn down after the bounded wait", async () => {
  const fake = new FakeProvider()
  const provider = Object.assign(Object.create(fake) as FakeProvider, {
    async status() {
      return { state: "lost" as const }
    },
  })
  const h = setup({ provider, lostAfterMs: 60_000 })
  h.pr("opened", 12, sha(1))
  await h.run(3)
  h.pr("closed", 12, sha(1))
  await h.run(5)
  assert.ok(!fake.calls.includes("teardown"), "a lost build may still sit in the provider's queue")
  fake.drain()
  await h.run(40)
  assert.ok(fake.calls.includes("teardown"))
  assert.equal(fake.deploys.length, 1)
})

test("a provider busy with the app gets the upload again later", async () => {
  const fake = new FakeProvider()
  let calls = 0
  const provider = Object.assign(Object.create(fake) as FakeProvider, {
    async deploy(ref: AppRef, source: SourceRef): Promise<DeployRef> {
      if (++calls === 1) throw new BusyError("a build of this app is still queued")
      return fake.deploy(ref, source)
    },
  })
  const h = setup({ provider })
  h.pr("opened", 12, sha(1))
  await h.run(10)
  assert.equal(calls, 2)
  fake.drain()
  await h.run()
  assert.match(h.comment(), /\| web \| Ready \|/)
})

test("a lost build of a commit the pr moved past is not resubmitted", async () => {
  const fake = new FakeProvider()
  const provider = Object.assign(Object.create(fake) as FakeProvider, {
    async status(ref: DeployRef) {
      return ref.sha === sha(1) ? { state: "lost" as const } : fake.status(ref)
    },
  })
  const h = setup({ provider, lostAfterMs: 60_000 })
  h.pr("opened", 12, sha(1))
  await h.run(3)
  h.pr("synchronize", 12, sha(2))
  await h.run(40)
  assert.deepEqual(
    fake.deploys.map((d) => d.sha),
    [sha(1), sha(2)],
  )
})

test("a pr converted to draft is skipped again", async () => {
  const h = setup()
  h.pr("opened", 12, sha(1))
  await h.run()
  h.fake.drain()
  await h.run()
  h.pr("converted_to_draft", 12, sha(1), { draft: true })
  await h.run()
  assert.match(h.comment(), /\| web \| Skipped \(draft\) \|/)
})

test("a config that moves to another provider tears the app down there, then deploys on the new one", async () => {
  const h = setup({ configs: (at) => ({ ...config, provider: at === sha(2) ? "other" : "keep" }) })
  h.pr("opened", 12, sha(1))
  await h.run()
  h.fake.drain()
  await h.run()
  h.pr("synchronize", 12, sha(2))
  await h.run()
  h.other.drain()
  await h.run()
  assert.equal(h.fake.apps.size, 0)
  assert.deepEqual(
    h.other.deploys.map((d) => d.sha),
    [sha(2)],
  )
  assert.match(h.comment(), /\| web \| Ready \| \[web-shop-pr12\.other\.test\]/)
})

const DAY = 24 * 60 * 60_000

async function closeAndForget(h: ReturnType<typeof setup>, number: number, head: string, fork = false) {
  h.pr("closed", number, head, { fork })
  await h.run()
  h.fake.drain()
  await h.run()
  h.clock.now += 91 * DAY
  const pruner = createPruner({ db: h.db, jobs: h.jobs, log: createLogger(() => {}), now: () => h.clock.now })
  assert.equal((await pruner.prune()).pull_requests, 1)
}

test("a pr reopened after its rows were pruned deploys again under the same comment", async () => {
  const h = setup()
  h.pr("opened", 12, sha(1))
  await h.run()
  h.fake.drain()
  await h.run()
  await closeAndForget(h, 12, sha(1))

  h.pr("reopened", 12, sha(1))
  await h.run()
  h.fake.drain()
  await h.run()
  assert.equal(h.fake.deploys.length, 2)
  assert.match(h.comment(), /\| web \| Ready \|/)
  assert.equal(h.gh.comments.length, 1)
})

test("a fork pr reopened after its rows were pruned needs a new /pullcast deploy", async () => {
  const h = setup()
  h.pr("opened", 12, sha(1), { fork: true })
  await h.run()
  h.gh.permissions.set("maintainer", "write")
  h.deliver("issue_comment", {
    action: "created",
    issue: { number: 12, pull_request: {} },
    comment: {
      body: "/pullcast deploy",
      user: { login: "maintainer" },
      created_at: new Date(h.clock.now).toISOString(),
    },
    repository,
    installation: { id: 5 },
  })
  await h.run()
  h.fake.drain()
  await h.run()
  assert.equal(h.fake.deploys.length, 1)
  await closeAndForget(h, 12, sha(1), true)

  h.pr("reopened", 12, sha(1), { fork: true })
  await h.run()
  assert.equal(h.fake.deploys.length, 1)
  assert.match(h.comment(), /\| web \| Skipped \(fork\) \|/)
})

const gitOf = (h: ReturnType<typeof setup>) => [...h.fake.apps.values()].map((a) => a.spec.git)

test("a git-building provider is told to clone the base repo at the PR's base branch", async () => {
  const h = setup()
  h.pr("opened", 12, sha(1), { base: "develop" })
  await h.run()
  assert.deepEqual(gitOf(h), [{ repository: "acme/shop", branch: "develop" }])
})

test("an approved fork clones the base repo, not the fork, and its head is built by sha", async () => {
  const h = setup()
  h.pr("opened", 12, sha(1), { fork: true })
  await h.run()
  h.gh.permissions.set("maintainer", "write")
  h.clock.now += 1000
  h.deliver("issue_comment", {
    action: "created",
    issue: { number: 12, pull_request: {} },
    comment: {
      body: "/pullcast deploy",
      user: { login: "maintainer" },
      created_at: new Date(h.clock.now).toISOString(),
    },
    repository,
    installation: { id: 5 },
  })
  await h.run()
  assert.deepEqual(gitOf(h), [{ repository: "acme/shop", branch: "main" }])
  assert.deepEqual(
    h.fake.deploys.map((d) => d.sha),
    [sha(1)],
  )
})
