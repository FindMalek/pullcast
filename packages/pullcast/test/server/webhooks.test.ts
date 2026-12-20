import assert from "node:assert/strict"
import { createHmac } from "node:crypto"
import { test } from "node:test"
import { createApp } from "../../src/server/app.ts"
import { openDatabase } from "../../src/server/db.ts"
import { createJobStore } from "../../src/server/jobs.ts"
import { createLogger } from "../../src/server/log.ts"
import { isRepoAllowed, type RepoRef } from "../../src/server/settings.ts"
import { eventRepos } from "../../src/server/webhooks.ts"

const SECRET = "webhook-secret"

function setup(
  options: {
    maxBodyBytes?: number
    secret?: string
    maxAttempts?: number
    isRepoAllowed?: (owner: string, name: string) => boolean
  } = {},
) {
  const db = openDatabase(":memory:")
  const jobs = createJobStore(db, { maxAttempts: options.maxAttempts })
  const lines: string[] = []
  const secret = "secret" in options ? options.secret : SECRET
  const app = createApp({
    db,
    jobs,
    log: createLogger((line) => lines.push(line)),
    webhookSecret: () => secret,
    maxBodyBytes: options.maxBodyBytes,
    ...(options.isRepoAllowed ? { isRepoAllowed: (r: RepoRef) => options.isRepoAllowed!(r.owner, r.name) } : {}),
  })
  const jobCount = () => (db.prepare("SELECT count(*) AS n FROM jobs").get() as { n: number }).n
  return { app, db, jobs, lines, jobCount }
}

const sign = (body: string, secret = SECRET) => `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`

function deliver(
  app: ReturnType<typeof setup>["app"],
  event: string,
  payload: unknown,
  headers: Record<string, string | undefined> = {},
) {
  const body = JSON.stringify(payload)
  const all: Record<string, string | undefined> = {
    "content-type": "application/json",
    "x-github-event": event,
    "x-github-delivery": "72d3162e-cc78-11e3-81ab-4c9367dc0958",
    "x-hub-signature-256": sign(body),
    ...headers,
  }
  const clean = Object.fromEntries(Object.entries(all).filter(([, v]) => v !== undefined)) as Record<string, string>
  return app.request("/webhooks/github", { method: "POST", body, headers: clean })
}

const opened = { action: "opened", number: 12, pull_request: { head: { sha: "a1b2c3" } }, repository: { id: 1 } }

test("valid signature enqueues a job and returns 202", async () => {
  const { app, jobs, jobCount } = setup()
  const res = await deliver(app, "pull_request", opened)
  assert.equal(res.status, 202)
  assert.equal(jobCount(), 1)
  const job = jobs.claim("w", 1000)!
  assert.equal(job.kind, "github.pull_request")
  assert.deepEqual((job.payload as { payload: unknown }).payload, opened)
})

test("invalid signature is rejected without storing anything", async () => {
  const { app, db, jobCount } = setup()
  const res = await deliver(app, "pull_request", opened, { "x-hub-signature-256": sign("other body") })
  assert.equal(res.status, 401)
  assert.equal(jobCount(), 0)
  assert.equal((db.prepare("SELECT count(*) AS n FROM deliveries").get() as { n: number }).n, 0)
})

test("signature from a different secret is rejected", async () => {
  const { app, jobCount } = setup()
  const body = JSON.stringify(opened)
  const res = await deliver(app, "pull_request", opened, { "x-hub-signature-256": sign(body, "wrong") })
  assert.equal(res.status, 401)
  assert.equal(jobCount(), 0)
})

test("missing or malformed signature header is rejected", async () => {
  const { app, jobCount } = setup()
  for (const header of [undefined, "", "sha1=abc", "sha256=zz", `${sign(JSON.stringify(opened))}00`]) {
    const res = await deliver(app, "pull_request", opened, { "x-hub-signature-256": header })
    assert.equal(res.status, 401, `header ${header}`)
  }
  assert.equal(jobCount(), 0)
})

test("no configured webhook secret refuses every delivery", async () => {
  const { app, jobCount } = setup({ secret: undefined })
  const res = await deliver(app, "pull_request", opened, { "x-hub-signature-256": sign(JSON.stringify(opened), "") })
  assert.equal(res.status, 503)
  assert.equal(jobCount(), 0)
})

test("redelivery of the same GUID enqueues once", async () => {
  const { app, jobCount } = setup()
  assert.equal((await deliver(app, "pull_request", opened)).status, 202)
  const again = await deliver(app, "pull_request", opened)
  assert.equal(again.status, 200)
  assert.deepEqual(await again.json(), { ok: true, duplicate: true })
  assert.equal(jobCount(), 1)
})

test("redelivering a permanently failed job requeues it with fresh attempts", async () => {
  const { app, jobs, jobCount } = setup({ maxAttempts: 1 })
  await deliver(app, "pull_request", opened)
  const job = jobs.claim("w", 1000)!
  jobs.fail(job.id, "w", "provider down", job.attempts)
  assert.equal(jobs.get(job.id)?.status, "failed")

  assert.equal((await deliver(app, "pull_request", opened)).status, 202)
  assert.equal(jobCount(), 1)
  const revived = jobs.get(job.id)!
  assert.equal(revived.status, "queued")
  assert.equal(revived.attempts, 0)
})

test("oversized body is rejected with 413, declared or streamed", async () => {
  const { app, jobCount } = setup({ maxBodyBytes: 64 })
  const big = { ...opened, padding: "x".repeat(200) }
  assert.equal((await deliver(app, "pull_request", big)).status, 413)

  const body = JSON.stringify(big)
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(body))
      controller.close()
    },
  })
  const res = await app.request("/webhooks/github", {
    method: "POST",
    body: stream,
    duplex: "half",
    headers: { "x-github-event": "pull_request", "x-github-delivery": "d-1", "x-hub-signature-256": sign(body) },
  } as RequestInit)
  assert.equal(res.status, 413)
  assert.equal(jobCount(), 0)
})

test("unknown events and unhandled actions return 204 without a job", async () => {
  const { app, jobCount } = setup()
  assert.equal((await deliver(app, "star", { action: "created" }, { "x-github-delivery": "d-1" })).status, 204)
  const labeled = { ...opened, action: "labeled" }
  assert.equal((await deliver(app, "pull_request", labeled, { "x-github-delivery": "d-2" })).status, 204)
  assert.equal(jobCount(), 0)
})

test("issue comments enqueue only for /pullcast deploy on a pull request", async () => {
  const { app, jobCount } = setup()
  const comment = (body: string, pr = true) => ({
    action: "created",
    issue: pr ? { number: 3, pull_request: { url: "x" } } : { number: 3 },
    comment: { body },
  })
  assert.equal((await deliver(app, "issue_comment", comment("nice"), { "x-github-delivery": "c-1" })).status, 204)
  const onIssue = comment("/pullcast deploy", false)
  assert.equal((await deliver(app, "issue_comment", onIssue, { "x-github-delivery": "c-2" })).status, 204)
  const lookalike = comment("/pullcast deployed")
  assert.equal((await deliver(app, "issue_comment", lookalike, { "x-github-delivery": "c-3" })).status, 204)
  const ok = comment("  /pullcast deploy\n")
  assert.equal((await deliver(app, "issue_comment", ok, { "x-github-delivery": "c-4" })).status, 202)
  assert.equal(jobCount(), 1)
})

test("installation events enqueue and ping answers without a job", async () => {
  const { app, jobCount } = setup()
  const install = { action: "created", installation: { id: 9 } }
  assert.equal((await deliver(app, "installation", install, { "x-github-delivery": "i-1" })).status, 202)
  const repos = { action: "added", installation: { id: 9 } }
  assert.equal((await deliver(app, "installation_repositories", repos, { "x-github-delivery": "i-2" })).status, 202)
  assert.equal((await deliver(app, "ping", { zen: "hi" }, { "x-github-delivery": "i-3" })).status, 200)
  assert.equal(jobCount(), 2)
})

test("repository events enqueue only for a visibility change", async () => {
  const { app, jobCount } = setup()
  const repo = (action: string) => ({ action, repository: { id: 77, private: false }, installation: { id: 9 } })
  assert.equal((await deliver(app, "repository", repo("publicized"), { "x-github-delivery": "r-1" })).status, 202)
  assert.equal((await deliver(app, "repository", repo("privatized"), { "x-github-delivery": "r-2" })).status, 202)
  assert.equal((await deliver(app, "repository", repo("edited"), { "x-github-delivery": "r-3" })).status, 204)
  assert.equal(jobCount(), 2)
})

test("signed but malformed requests are rejected", async () => {
  const { app, jobCount } = setup()
  assert.equal((await deliver(app, "pull_request", opened, { "x-github-delivery": undefined })).status, 400)
  assert.equal((await deliver(app, "pull_request", [1, 2])).status, 400)
  const body = "{not json"
  const res = await app.request("/webhooks/github", {
    method: "POST",
    body,
    headers: { "x-github-event": "pull_request", "x-github-delivery": "m-1", "x-hub-signature-256": sign(body) },
  })
  assert.equal(res.status, 400)
  assert.equal(jobCount(), 0)
})

test("healthz answers and no route sends CORS headers", async () => {
  const { app } = setup()
  const res = await app.request("/healthz", { headers: { origin: "https://evil.example" } })
  assert.equal(res.status, 200)
  const preflight = await app.request("/webhooks/github", {
    method: "OPTIONS",
    headers: { origin: "https://evil.example", "access-control-request-method": "POST" },
  })
  for (const r of [res, preflight]) {
    assert.equal([...r.headers.keys()].filter((k) => k.startsWith("access-control-")).length, 0)
  }
})

test("events for repos outside the allowlist never become jobs", async () => {
  const allowed = (owner: string, name: string) => `${owner}/${name}` === "acme/shop"
  const { app, jobCount, lines } = setup({ isRepoAllowed: allowed })
  const pr = (owner: string, delivery: string) =>
    deliver(
      app,
      "pull_request",
      { ...opened, repository: { id: 1, name: "shop", owner: { login: owner } } },
      { "x-github-delivery": delivery },
    )
  assert.equal((await pr("evil", "d-1")).status, 204)
  assert.equal((await deliver(app, "pull_request", opened, { "x-github-delivery": "d-2" })).status, 204, "no repo")
  assert.equal(jobCount(), 0)
  assert.ok(lines.some((l) => l.includes("outside the allowlist") && l.includes("evil/shop")))
  assert.equal((await pr("acme", "d-3")).status, 202)
  assert.equal(jobCount(), 1)
})

test("an installation adding only repos outside the allowlist is ignored; removals always go through", async () => {
  const allowed = (owner: string, name: string) => `${owner}/${name}` === "acme/shop"
  const { app, jobCount, lines } = setup({ isRepoAllowed: allowed })
  const added = (names: string[], delivery: string) =>
    deliver(
      app,
      "installation_repositories",
      { action: "added", repositories_added: names.map((full_name) => ({ full_name })) },
      { "x-github-delivery": delivery },
    )
  assert.equal((await added(["evil/one", "evil/two"], "i-1")).status, 204)
  assert.equal(jobCount(), 0)
  assert.ok(lines.some((l) => l.includes("evil/one") && l.includes("evil/two")))
  const created = { action: "created", repositories: [{ full_name: "evil/one" }] }
  assert.equal((await deliver(app, "installation", created, { "x-github-delivery": "i-2" })).status, 204)
  assert.equal(jobCount(), 0)

  assert.equal((await added(["evil/one", "acme/shop"], "i-3")).status, 202, "an allowed repo among them")
  assert.equal((await deliver(app, "installation", { action: "deleted" }, { "x-github-delivery": "i-4" })).status, 202)
  assert.equal(jobCount(), 2)
})

test("secure headers also land on responses with immutable headers", async () => {
  const db = openDatabase(":memory:")
  const app = createApp({
    db,
    jobs: createJobStore(db),
    log: createLogger(() => {}),
    webhookSecret: () => SECRET,
    routes: (routes) => {
      routes.get("/elsewhere", () => Response.redirect("https://example.test/", 302))
    },
  })
  const res = await app.request("/elsewhere")
  assert.equal(res.status, 302)
  assert.equal(res.headers.get("x-content-type-options"), "nosniff")
})

test("only removals pass the allowlist ungated; every other installation event must name an allowed repo", async () => {
  const { app, jobCount } = setup({ isRepoAllowed: () => false })
  const removed = {
    action: "removed",
    repository_selection: "selected",
    repositories_added: [],
    repositories_removed: [{ id: 2, name: "one", full_name: "evil/one" }],
  }
  const deleted = { action: "deleted", repositories: [{ id: 2, name: "one", full_name: "evil/one" }] }
  assert.equal((await deliver(app, "installation_repositories", removed, { "x-github-delivery": "r-1" })).status, 202)
  assert.equal((await deliver(app, "installation", deleted, { "x-github-delivery": "r-2" })).status, 202)
  assert.equal(jobCount(), 2)

  const others: [string, unknown][] = [
    ["installation", { action: "unsuspend", repositories: [{ full_name: "evil/one" }] }],
    ["installation", { action: "new_permissions_accepted" }],
    ["installation", { action: "suspend" }],
    ["installation_target", { action: "renamed" }],
    ["installation_repositories", { action: "added", repositories_added: [{ full_name: "acme/shop/evil" }] }],
  ]
  for (const [i, [event, payload]] of others.entries()) {
    assert.equal((await deliver(app, event, payload, { "x-github-delivery": `o-${i}` })).status, 204, event)
  }
  assert.equal(jobCount(), 2)
})

test("a /pullcast deploy comment on a repo outside the allowlist is dropped", async () => {
  const { app, jobCount } = setup({ isRepoAllowed: (owner) => owner === "acme" })
  const comment = (owner: string) => ({
    action: "created",
    issue: { number: 4, pull_request: {} },
    comment: { body: "/pullcast deploy" },
    repository: { id: 1, name: "shop", owner: { login: owner } },
  })
  assert.equal((await deliver(app, "issue_comment", comment("evil"), { "x-github-delivery": "c-1" })).status, 204)
  assert.equal(jobCount(), 0)
  assert.equal((await deliver(app, "issue_comment", comment("acme"), { "x-github-delivery": "c-2" })).status, 202)
})

test("refused repos are pruned from an installation that also adds allowed ones", async () => {
  const { app, jobs } = setup({ isRepoAllowed: (owner, name) => `${owner}/${name}` === "acme/shop" })
  const created = { action: "created", repositories: [{ full_name: "evil/secret" }, { full_name: "acme/shop" }] }
  assert.equal((await deliver(app, "installation", created)).status, 202)
  const job = jobs.claim("w", 1000)!
  assert.deepEqual((job.payload as { payload: { repositories: unknown } }).payload.repositories, [
    { full_name: "acme/shop" },
  ])
})

test("a refused delivery is not recorded, so redelivering it after allowlisting the repo works", async () => {
  let allowed = false
  const refused: string[][] = []
  const db = openDatabase(":memory:")
  const jobs = createJobStore(db)
  const app = createApp({
    db,
    jobs,
    log: createLogger(() => {}),
    webhookSecret: () => SECRET,
    isRepoAllowed: () => allowed,
    onRefused: (_event, repos) => refused.push(repos),
  })
  const pr = { ...opened, repository: { id: 1, name: "shop", owner: { login: "acme" } } }
  assert.equal((await deliver(app, "pull_request", pr)).status, 204)
  assert.deepEqual(refused, [["acme/shop"]])
  allowed = true
  assert.equal((await deliver(app, "pull_request", pr)).status, 202)
  assert.equal((await deliver(app, "pull_request", pr)).status, 200, "a second redelivery is a duplicate")
})

test("an unsuspend or new permissions event that names an allowed repo goes through", async () => {
  const { app, jobCount } = setup({ isRepoAllowed: (owner, name) => `${owner}/${name}` === "acme/shop" })
  for (const [i, action] of ["unsuspend", "new_permissions_accepted"].entries()) {
    const payload = { action, repositories: [{ full_name: "acme/shop" }] }
    assert.equal((await deliver(app, "installation", payload, { "x-github-delivery": `u-${i}` })).status, 202, action)
  }
  const nested = { action: "added", repositories_added: [{ full_name: "acme/shop/evil" }] }
  assert.equal((await deliver(app, "installation_repositories", nested, { "x-github-delivery": "u-9" })).status, 204)
  assert.equal(jobCount(), 2)
})

test("a PR closing on a repo outside the allowlist still goes through, so its previews are torn down", async () => {
  const { app, jobCount } = setup({ isRepoAllowed: () => false })
  const pr = (action: string, delivery: string) =>
    deliver(
      app,
      "pull_request",
      { ...opened, action, repository: { id: 1, name: "shop", owner: { login: "acme" } } },
      { "x-github-delivery": delivery },
    )
  assert.equal((await pr("opened", "p-1")).status, 204)
  assert.equal((await pr("closed", "p-2")).status, 202)
  assert.equal(jobCount(), 1)
})

test("only refused events that allowlisting would fix are counted, with their delivery id", async () => {
  const refused: [string, string[], string][] = []
  const db = openDatabase(":memory:")
  const app = createApp({
    db,
    jobs: createJobStore(db),
    log: createLogger(() => {}),
    webhookSecret: () => SECRET,
    isRepoAllowed: () => false,
    onRefused: (event, repos, delivery) => refused.push([event, repos, delivery]),
  })
  const unfixable: [string, unknown][] = [
    ["installation", { action: "suspend", repositories: [{ full_name: "evil/one" }] }],
    ["installation_target", { action: "renamed" }],
    ["installation", { action: "new_permissions_accepted" }],
  ]
  for (const [i, [event, payload]] of unfixable.entries()) {
    assert.equal((await deliver(app, event, payload, { "x-github-delivery": `u-${i}` })).status, 204, event)
  }
  assert.deepEqual(refused, [])
  const pr = { ...opened, repository: { id: 1, name: "shop", owner: { login: "evil" } } }
  await deliver(app, "pull_request", pr, { "x-github-delivery": "p-1" })
  assert.deepEqual(refused, [["pull_request", ["evil/shop"], "p-1"]])
})

test("redelivering a failed job's GUID after its repo left the allowlist stays a duplicate", async () => {
  let allowed = true
  const { app, jobs } = setup({ maxAttempts: 1, isRepoAllowed: () => allowed })
  const pr = { ...opened, repository: { id: 1, name: "shop", owner: { login: "acme" } } }
  assert.equal((await deliver(app, "pull_request", pr)).status, 202)
  const job = jobs.claim("w", 1000)!
  jobs.fail(job.id, "w", "provider down", job.attempts)
  allowed = false
  const again = await deliver(app, "pull_request", pr)
  assert.equal(again.status, 200)
  assert.deepEqual(await again.json(), { ok: true, duplicate: true })
  assert.equal(jobs.get(job.id)?.status, "failed", "a repo no longer allowed is not revived")
})

test("events name repos by their GitHub ids", () => {
  assert.deepEqual(
    eventRepos("installation_repositories", {
      action: "added",
      installation: { account: { id: 1001, login: "acme" } },
      repositories_added: [{ id: 77, full_name: "acme/shop" }, { full_name: "acme/no-id" }],
    }),
    [
      { id: 77, ownerId: 1001, owner: "acme", name: "shop" },
      { ownerId: 1001, owner: "acme", name: "no-id" },
    ],
  )
  assert.deepEqual(
    eventRepos("pull_request", { repository: { id: 77, name: "shop", owner: { id: "1001", login: "acme" } } }),
    [{ id: 77, owner: "acme", name: "shop" }],
    "a non-numeric id is no id",
  )
})

test("an installation is pruned by repo and account ids, not names", async () => {
  const db = openDatabase(":memory:")
  const jobs = createJobStore(db)
  const allow = {
    entries: [
      { kind: "repo" as const, id: 90, name: "acme/shop" },
      { kind: "account" as const, id: 3003, name: "friend" },
    ],
    legacy: [],
  }
  const app = createApp({
    db,
    jobs,
    log: createLogger(() => {}),
    webhookSecret: () => SECRET,
    isRepoAllowed: (r) => isRepoAllowed(allow, r),
  })
  const added = (accountId: number) => ({
    action: "added",
    installation: { id: 1, account: { id: accountId, login: "acme" } },
    repositories_added: [
      { id: 90, full_name: "acme/shop" },
      { id: 91, full_name: "acme/shop-renamed-onto" },
      { full_name: "acme/no-id" },
    ],
  })
  assert.equal(
    (await deliver(app, "installation_repositories", added(1001), { "x-github-delivery": "p-1" })).status,
    202,
  )
  const job = jobs.claim("w", 1000)!
  assert.deepEqual((job.payload as { payload: { repositories_added: unknown } }).payload.repositories_added, [
    { id: 90, full_name: "acme/shop" },
  ])
  assert.equal(
    (await deliver(app, "installation_repositories", added(3003), { "x-github-delivery": "p-2" })).status,
    202,
  )
  const all = jobs.claim("w", 1000)!
  assert.equal(
    (all.payload as { payload: { repositories_added: unknown[] } }).payload.repositories_added.length,
    3,
    "an allowed account keeps every repo it owns",
  )
})
