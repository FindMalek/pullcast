import assert from "node:assert/strict"
import { test } from "node:test"
import type { DiscoveredRepo } from "../../src/orchestrator/index.ts"
import type { Call } from "../github/fake.ts"
import { pullRequest, repository, setup, sha } from "./harness.ts"

type Harness = ReturnType<typeof setup>
type Reply = { status?: number; body?: unknown; headers?: Record<string, string> }

const RECONCILE_MS = 10 * 60_000
const API = "https://api.github.com"
const DAY = 24 * 60 * 60 * 1000
const shop = (id: number) => id === repository.id
const other = (id: number, name: string) => ({ ...repository, id, name, full_name: `acme/${name}` })
const limited: Reply = {
  status: 403,
  body: { message: "You have exceeded a secondary rate limit" },
  headers: { "retry-after": "3600" },
}

/** The installation a call's token was minted for, read from the token exchange that handed it out. */
function installationOf(h: Harness, call: Call): number | undefined {
  const token = /tok-(\d+)/.exec(call.authorization)?.[1]
  const exchange = token ? h.ghCalls[Number(token) - 1] : undefined
  const id = exchange ? /\/app\/installations\/(\d+)\/access_tokens$/.exec(exchange.url)?.[1] : undefined
  return id ? Number(id) : undefined
}

function page<T>(items: T[], url: URL): T[] {
  const per = Number(url.searchParams.get("per_page") ?? 30)
  const n = Number(url.searchParams.get("page") ?? 1)
  return items.slice((n - 1) * per, n * per)
}

/**
 * A GitHub that lists `repos` per installation and the open PRs of acme/shop from `h.gh.pulls`; `override` answers
 * a call first when it returns a reply.
 */
function discovering(
  options: {
    repos?: Record<number, object[]>
    allowed?: (repo: DiscoveredRepo) => boolean
    installations?: number[]
    discoverRepos?: number
    override?: (call: Call, h: Harness) => Reply | undefined
  } = {},
) {
  const repos = options.repos ?? { 5: [repository] }
  const h: Harness = setup({
    reconcileMs: RECONCILE_MS,
    ...(options.discoverRepos ? { discoverRepos: options.discoverRepos } : {}),
    discover: {
      installations: async () => options.installations ?? [5],
      allowed: options.allowed ?? ((repo) => shop(repo.id)),
    },
    routes: [
      (call) => options.override?.(call, h),
      (call) => {
        const url = new URL(call.url)
        if (url.pathname !== "/installation/repositories") return undefined
        return { body: { repositories: page(repos[installationOf(h, call) ?? 0] ?? [], url) } }
      },
      (call) => {
        const url = new URL(call.url)
        if (url.pathname !== "/repos/acme/shop/pulls") return undefined
        const state = url.searchParams.get("state")
        const open = [...h.gh.pulls.values()].filter((pr) => !state || (pr as { state: string }).state === state)
        const at = (pr: unknown) => Date.parse((pr as { updated_at: string }).updated_at)
        if (url.searchParams.get("sort") === "updated") open.sort((a, b) => at(b) - at(a))
        return { body: page(open, url) }
      },
    ],
  })
  return h
}

const listed = (h: Harness, path: string, from = 0) =>
  h.ghCalls.slice(from).filter((c) => c.method === "GET" && new URL(c.url).pathname === path).length
const stored = (h: Harness) =>
  (
    h.db.prepare("SELECT pr_number, open FROM pull_requests ORDER BY pr_number").all() as {
      pr_number: number
      open: number
    }[]
  ).map((r) => [r.pr_number, r.open])
const reconcile = (h: Harness) => h.advance(RECONCILE_MS)
const boot = (h: Harness) => h.advance(61_000)

test("a pr whose opened delivery was lost gets a preview after one reconcile pass; a closed one is ignored", async () => {
  const h = discovering()
  h.gh.pulls.set(12, pullRequest(12, sha(1)))
  h.gh.pulls.set(13, pullRequest(13, sha(2), { state: "closed" }))
  await boot(h)
  h.fake.drain()
  await h.advance(60_000)
  assert.deepEqual(
    h.fake.deploys.map((d) => d.sha),
    [sha(1)],
  )
  assert.match(h.comment(), /\| Ready \|/)
  assert.deepEqual(stored(h), [[12, 1]])
  assert.equal(listed(h, "/repos/acme/shop/pulls"), 1, "a short page is the last")
  await reconcile(h)
  const jobs = h.db.prepare("SELECT count(*) AS n FROM jobs WHERE kind = 'github.pull_request'").get() as { n: number }
  assert.equal(jobs.n, 1, "a stored open pr is not enqueued again")
})

test("a repo is allowed by its ids: one with an allowed name but another id is never listed", async () => {
  const seen: DiscoveredRepo[] = []
  const h = discovering({
    repos: { 5: [{ ...repository, id: 99 }] },
    allowed: (repo) => {
      seen.push(repo)
      return shop(repo.id) && repo.ownerId === 7
    },
  })
  h.gh.pulls.set(12, pullRequest(12, sha(1)))
  await boot(h)
  assert.deepEqual(seen, [{ id: 99, ownerId: 7, owner: "acme", name: "shop" }])
  assert.equal(listed(h, "/repos/acme/shop/pulls"), 0)
  assert.deepEqual(stored(h), [])
})

test("discovery recovers lost deliveries without backfilling: of 40 old open prs and a recent one only the recent one", async () => {
  const h = discovering()
  for (let n = 1; n <= 40; n++) h.gh.pulls.set(n, pullRequest(n, sha(n), { updatedAt: h.clock.now - 2 * DAY }))
  h.gh.pulls.set(41, pullRequest(41, sha(41)))
  await boot(h)
  assert.deepEqual(stored(h), [[41, 1]])
})

test("newest first, the pr listing stops at the first page that reaches past the window", async () => {
  const h = discovering()
  for (let n = 1; n <= 150; n++) h.gh.pulls.set(n, pullRequest(n, sha(n), { updatedAt: h.clock.now - 2 * DAY }))
  h.gh.pulls.set(151, pullRequest(151, sha(151)))
  await boot(h)
  assert.equal(listed(h, "/repos/acme/shop/pulls"), 1)
  assert.deepEqual(stored(h), [[151, 1]])
})

test("a pr stored as closed that is open on github again (a lost reopened) is picked up", async () => {
  const h = discovering()
  h.pr("opened", 12, sha(1))
  await h.run()
  h.pr("closed", 12, sha(1))
  await h.run()
  assert.deepEqual(stored(h), [[12, 0]])
  h.gh.pulls.set(12, pullRequest(12, sha(1), { updatedAt: h.clock.now }))
  await reconcile(h)
  assert.deepEqual(stored(h), [[12, 1]])
})

test("two unseen prs of one repo are both picked up", async () => {
  const h = discovering()
  h.gh.pulls.set(12, pullRequest(12, sha(1)))
  h.gh.pulls.set(13, pullRequest(13, sha(2)))
  await boot(h)
  assert.deepEqual(stored(h), [
    [12, 1],
    [13, 1],
  ])
})

test("each run lists a bounded number of repos and the next run carries on from there", async () => {
  const h = discovering({
    repos: { 5: [other(79, "c"), repository, other(78, "b")] },
    allowed: () => true,
    discoverRepos: 1,
  })
  const order: string[] = []
  let mark = 0
  await boot(h)
  for (let run = 0; run < 4; run++) {
    if (run > 0) await reconcile(h)
    const pulls = h.ghCalls.slice(mark).filter((c) => c.url.includes("/pulls?"))
    order.push(pulls.map((c) => new URL(c.url).pathname).join(","))
    mark = h.ghCalls.length
  }
  assert.deepEqual(order, [
    "/repos/acme/shop/pulls",
    "/repos/acme/b/pulls",
    "/repos/acme/c/pulls",
    "/repos/acme/shop/pulls",
  ])
})

for (const [total, warned] of [
  [300, false],
  [301, true],
] as const) {
  test(`a listing of exactly ${total} repos is ${warned ? "" : "not "}logged as cut short`, async () => {
    const many = Array.from({ length: total }, (_, i) => other(1000 + i, `r${i}`))
    const h = discovering({ repos: { 5: many }, allowed: () => false })
    await boot(h)
    assert.equal(listed(h, "/installation/repositories"), 4)
    assert.equal(
      h.lines.some((l) => l.includes("listing cut short")),
      warned,
    )
  })
}

test("a rate limited installation is left alone until its retry time", async () => {
  let rateLimited = true
  const h = discovering({
    override: (call) => (rateLimited && call.url.startsWith(`${API}/installation/repositories`) ? limited : undefined),
  })
  await boot(h)
  assert.equal(listed(h, "/installation/repositories"), 1)
  rateLimited = false
  const mark = h.ghCalls.length
  await reconcile(h)
  assert.equal(listed(h, "/installation/repositories", mark), 0, "parked")
  await h.advance(60 * 60_000)
  assert.ok(listed(h, "/installation/repositories", mark) > 0, "back after the retry time")
})

test("a rate limit while listing one repo's prs parks the whole installation", async () => {
  const h = discovering({
    repos: { 5: [repository, other(78, "b")] },
    allowed: () => true,
    override: (call) => (call.url.startsWith(`${API}/repos/acme/shop/pulls?`) ? limited : undefined),
  })
  await boot(h)
  assert.equal(listed(h, "/repos/acme/shop/pulls"), 1)
  assert.equal(listed(h, "/repos/acme/b/pulls"), 0)
  const mark = h.ghCalls.length
  await reconcile(h)
  assert.equal(listed(h, "/installation/repositories", mark), 0)
})

test("a failed repo listing on one installation does not stop the next installation", async () => {
  const h = discovering({
    installations: [6, 5],
    repos: { 5: [repository] },
    override: (call, h) =>
      call.url.startsWith(`${API}/installation/repositories`) && installationOf(h, call) === 6
        ? { status: 403, body: { message: "Resource not accessible by integration" } }
        : undefined,
  })
  h.gh.pulls.set(12, pullRequest(12, sha(1)))
  await boot(h)
  assert.deepEqual(stored(h), [[12, 1]])
})
