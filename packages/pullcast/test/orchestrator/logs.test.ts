import assert from "node:assert/strict"
import { test } from "node:test"
import type { BuildLogKey, BuildLogs } from "../../src/orchestrator/index.ts"
import { FakeProvider } from "../../src/providers/fake/index.ts"
import type { AppRef, DeployRef, SourceRef } from "../../src/providers/index.ts"
import { createLogger } from "../../src/server/log.ts"
import { createLogService } from "../../src/server/logs/service.ts"
import { config, pullRequest, repository, setup, sha } from "./harness.ts"

const realLogs = (db: Parameters<typeof createLogService>[0]["db"], provider: unknown, now: () => number) =>
  createLogService({
    db,
    key: Buffer.alloc(32, 1),
    publicUrl: "https://pullcast.test",
    adapter: () => provider as never,
    secret: () => undefined,
    log: createLogger(() => {}),
    now,
  })

const detailsUrl = (h: ReturnType<typeof setup>) =>
  (h.gh.check("web", sha(1)) as { details_url?: string } | undefined)?.details_url

test("a private repo's check run and comment link the build's signed log page", async () => {
  const h = setup({ private: true, logs: realLogs })
  h.pr("opened", 12, sha(1))
  await h.run()
  h.fake.drain()
  await h.run()
  const link = detailsUrl(h) ?? ""
  assert.match(link, /^https:\/\/pullcast\.test\/logs\?t=[\w-]+\.[\w-]{43}$/)
  assert.ok(h.comment().includes(link), "the comment links the same page")
})

test("a public repo gets no log link anywhere", async () => {
  const h = setup({ logs: realLogs })
  h.pr("opened", 12, sha(1))
  await h.run()
  h.fake.drain()
  await h.run()
  assert.equal(h.gh.check("web", sha(1))?.conclusion, "success")
  assert.equal(detailsUrl(h), undefined)
  assert.doesNotMatch(h.comment(), /\/logs/)
})

test("the log service hears of each build with its secret env names, and of its end", async () => {
  const calls: { kind: string; key: BuildLogKey; secretNames?: string[] }[] = []
  const logs: BuildLogs = {
    started: (build) => calls.push({ kind: "started", key: build, secretNames: build.secretNames }),
    finished: (key) => calls.push({ kind: "finished", key }),
    link: () => undefined,
  }
  const web = { ...config.apps.web!, env: { DB_URL: { secret: "DB_URL" }, MODE: "preview" } }
  const h = setup({
    logs: () => logs,
    secret: (_repo, name) => (name === "DB_URL" ? "postgres://u:p@db/x" : undefined),
    configs: () => ({ ...config, apps: { web } }),
  })
  h.pr("opened", 12, sha(1))
  await h.run()
  h.fake.drain()
  await h.run()
  assert.deepEqual(
    calls.map((c) => c.kind),
    ["started", "finished"],
  )
  assert.deepEqual(calls[0]?.secretNames, ["DB_URL"])
  const pick = ({ repoId, pr, app, sha, submittedAt }: BuildLogKey) => ({ repoId, pr, app, sha, submittedAt })
  assert.deepEqual(pick(calls[1]!.key), pick(calls[0]!.key))
})

test("a failing log service never stops a deploy", async () => {
  const boom = () => {
    throw new Error("log store down")
  }
  const h = setup({ private: true, logs: () => ({ started: boom, finished: boom, link: boom }) })
  h.pr("opened", 12, sha(1))
  await h.run()
  h.fake.drain()
  await h.run()
  assert.equal(h.gh.check("web", sha(1))?.conclusion, "success")
  assert.match(h.comment(), /\| web \| Ready \|/)
  assert.ok(h.lines.some((line) => line.includes("build log not started")))
  assert.ok(h.lines.some((line) => line.includes("build log not finished")))
  assert.ok(h.lines.some((line) => line.includes("log link not signed")))
})

test("a build whose id only shows up in its status is handed to the log service again with the id", async () => {
  const fake = new FakeProvider()
  const provider = Object.assign(Object.create(fake) as FakeProvider, {
    async deploy(ref: AppRef, source: SourceRef): Promise<DeployRef> {
      const { id: _id, ...deployed } = await fake.deploy(ref, source)
      return deployed
    },
    async status(ref: DeployRef) {
      return fake.status({ ...ref, id: ref.id ?? fake.deploys.at(-1)?.id })
    },
  })
  const started: (string | undefined)[] = []
  const logs: BuildLogs = {
    started: (build) => started.push(build.deploy.id),
    finished: () => {},
    link: () => undefined,
  }
  const h = setup({ provider, logs: () => logs })
  h.pr("opened", 12, sha(1))
  await h.run()
  await h.run()
  assert.deepEqual(started, [undefined, fake.deploys[0]?.id])
})

const privateFlags = (h: ReturnType<typeof setup>) =>
  (
    h.db.prepare("SELECT private FROM pull_requests WHERE repo_id = 77 ORDER BY pr_number").all() as {
      private: number
    }[]
  ).map((r) => r.private)

const visibility = (h: ReturnType<typeof setup>, action: "publicized" | "privatized") =>
  h.deliver("repository", {
    action,
    repository: { ...repository, private: action === "privatized" },
    installation: { id: 5 },
  })

test("a repo going public takes the log links of all its PRs away at once, and going private brings them back", async () => {
  const h = setup({ private: true, logs: realLogs })
  h.pr("opened", 12, sha(1))
  h.pr("opened", 13, sha(2))
  await h.run()
  assert.deepEqual(privateFlags(h), [1, 1])
  h.db.exec(
    "CREATE TEMP TABLE copy AS SELECT * FROM pull_requests WHERE pr_number = 12; UPDATE copy SET repo_id = 78, repo = 'other'; INSERT INTO pull_requests SELECT * FROM copy; DROP TABLE copy",
  )
  const otherRepo = () => h.db.prepare("SELECT private FROM pull_requests WHERE repo_id = 78").get()
  h.gh.repo.private = false
  visibility(h, "publicized")
  await h.run()
  assert.deepEqual(privateFlags(h), [0, 0])
  assert.deepEqual({ ...otherRepo() }, { private: 1 }, "another repo's PRs keep their flag")
  h.gh.repo.private = true
  visibility(h, "privatized")
  await h.run()
  assert.deepEqual(privateFlags(h), [1, 1])
})

for (const [truth, late] of [
  [false, "privatized"],
  [true, "publicized"],
] as const) {
  test(`visibility events out of order settle on what GitHub says now (${truth ? "private" : "public"})`, async () => {
    const h = setup({ private: true, logs: realLogs })
    h.pr("opened", 12, sha(1))
    await h.run()
    h.gh.repo.private = truth
    visibility(h, late === "privatized" ? "publicized" : "privatized")
    visibility(h, late)
    await h.run()
    assert.deepEqual(privateFlags(h), [truth ? 1 : 0])
  })
}

test("a late pull_request delivery that still says private doesn't reopen links on a repo gone public", async () => {
  const h = setup({ private: true, logs: realLogs })
  h.pr("opened", 12, sha(1))
  await h.run()
  h.gh.repo.private = false
  visibility(h, "publicized")
  await h.run()
  const pr = pullRequest(12, sha(2))
  h.gh.pulls.set(12, pr)
  h.deliver("pull_request", {
    action: "synchronize",
    number: 12,
    pull_request: pr,
    repository: { ...repository, private: true },
    installation: { id: 5 },
  })
  await h.run()
  assert.deepEqual(privateFlags(h), [0])
})

test("a /pullcast deploy delivery that still says private doesn't reopen links on a repo gone public", async () => {
  const h = setup({ private: true, logs: realLogs })
  h.pr("opened", 12, sha(1), { fork: true })
  await h.run()
  h.gh.repo.private = false
  visibility(h, "publicized")
  await h.run()
  h.gh.permissions.set("maintainer", "write")
  h.deliver("issue_comment", {
    action: "created",
    issue: { number: 12, pull_request: {} },
    comment: { body: "/pullcast deploy", user: { login: "maintainer" } },
    repository: { ...repository, private: true },
    installation: { id: 5 },
  })
  await h.run()
  assert.deepEqual(privateFlags(h), [0])
})

test("a repo going public loses its log links even while GitHub can't confirm it", async () => {
  let down = false
  const h = setup({
    private: true,
    logs: realLogs,
    routes: [
      (call) => (down && call.url === "https://api.github.com/repos/acme/shop" ? { status: 503, body: {} } : undefined),
    ],
  })
  h.pr("opened", 12, sha(1))
  await h.run()
  assert.deepEqual(privateFlags(h), [1])
  h.fake.drain()
  await h.run()
  assert.match(h.comment(), /\/logs\?t=/)
  down = true
  h.gh.repo.private = false
  visibility(h, "publicized")
  await h.run(3)
  assert.deepEqual(privateFlags(h), [0])
  await h.advance(60_000)
  assert.doesNotMatch(h.comment(), /\/logs\?t=/, "the comment drops its link too")
})

for (const [what, answer] of [
  ["without `private`", { ...repository }],
  ["for another repo id", { ...repository, id: 78, private: true }],
] as const) {
  test(`a repo answer ${what} leaves log links off`, async () => {
    let answer_: object | undefined
    const h = setup({
      private: true,
      logs: realLogs,
      routes: [
        (call) => (answer_ && call.url === "https://api.github.com/repos/acme/shop" ? { body: answer_ } : undefined),
      ],
    })
    h.pr("opened", 12, sha(1))
    await h.run()
    answer_ = answer
    visibility(h, "privatized")
    await h.run()
    assert.deepEqual(privateFlags(h), [0])
  })
}

for (const action of ["renamed", "transferred"]) {
  test(`a ${action} repo refreshes its stored name and installation, then its visibility`, async () => {
    const h = setup({ private: true, logs: realLogs })
    h.pr("opened", 12, sha(1))
    await h.run()
    h.db.exec("UPDATE pull_requests SET owner = 'old-owner', repo = 'old-name', installation_id = 4, private = 0")
    h.deliver("repository", { action, repository: { ...repository, private: true }, installation: { id: 5 } })
    await h.run()
    const row = h.db.prepare("SELECT owner, repo, installation_id, private FROM pull_requests").get()
    assert.deepEqual({ ...row }, { owner: "acme", repo: "shop", installation_id: 5, private: 1 })
  })
}

test("a visibility flip rewrites the comment of every open pr of the repo", async () => {
  const h = setup({ private: true, logs: realLogs })
  h.pr("opened", 12, sha(1))
  h.pr("opened", 13, sha(2))
  await h.run()
  h.fake.drain()
  await h.run()
  const bodies = () => [12, 13].map((n) => h.gh.comments.find((c) => c.issue === n)?.body ?? "")
  assert.ok(bodies().every((body) => /\/logs\?t=/.test(body)))
  h.gh.repo.private = false
  visibility(h, "publicized")
  await h.run()
  assert.ok(
    bodies().every((body) => body !== "" && !/\/logs\?t=/.test(body)),
    "no dead links left",
  )
  h.gh.repo.private = true
  visibility(h, "privatized")
  await h.run()
  assert.ok(
    bodies().every((body) => /\/logs\?t=/.test(body)),
    "links come back without a pr event",
  )
})

/** Runs the visibility job and whatever else is due now, and returns the comment syncs left queued. */
async function flip(h: ReturnType<typeof setup>) {
  await h.run(400)
  h.gh.repo.private = false
  visibility(h, "publicized")
  const flipped = () =>
    (h.db.prepare("SELECT status FROM jobs WHERE kind = 'github.repository'").get() as { status: string }).status
  while (flipped() !== "done") assert.ok(await h.runner.runOnce())
  return (
    h.db
      .prepare(
        "SELECT payload, run_after FROM jobs WHERE kind = 'orchestrator.sync' AND status = 'queued' ORDER BY run_after",
      )
      .all() as { payload: string; run_after: number }[]
  ).map((job) => ({ ...(JSON.parse(job.payload) as { repoId: number; pr: number }), at: job.run_after }))
}

test("a visibility flip resyncs only the open prs of the repo that have build logs", async () => {
  const h = setup({ private: true, logs: realLogs })
  h.pr("opened", 12, sha(1))
  h.pr("opened", 13, sha(2))
  h.pr("opened", 14, sha(3))
  await h.run()
  h.fake.drain()
  await h.run()
  h.pr("closed", 13, sha(2))
  await h.run(400)
  h.db.exec("DELETE FROM build_log_lines; DELETE FROM build_logs WHERE pr_number = 14")
  h.db.exec(
    `CREATE TEMP TABLE p AS SELECT * FROM pull_requests WHERE pr_number = 12;
     UPDATE p SET repo_id = 78, repo = 'other'; INSERT INTO pull_requests SELECT * FROM p; DROP TABLE p;
     INSERT INTO build_logs (repo_id, pr_number, app, sha, submitted_at, connection, deploy, secret_names, created_at)
       SELECT 78, pr_number, app, sha, submitted_at, connection, deploy, secret_names, created_at FROM build_logs WHERE pr_number = 12`,
  )
  assert.ok((h.db.prepare("SELECT count(*) AS n FROM build_logs WHERE pr_number = 13").get() as { n: number }).n > 0)
  const syncs = await flip(h)
  assert.deepEqual(
    syncs.map(({ repoId, pr }) => [repoId, pr]),
    [[77, 12]],
  )
})

test("a visibility flip spreads the resyncs out instead of queuing them all at once", async () => {
  const h = setup({ private: true, logs: realLogs })
  for (const n of [12, 13, 14]) h.pr("opened", n, sha(n))
  for (let i = 0; i < 3; i++) {
    await h.run()
    h.fake.drain()
  }
  const syncs = await flip(h)
  assert.equal(syncs.length, 3)
  for (let i = 1; i < syncs.length; i++) assert.ok(syncs[i]!.at - syncs[i - 1]!.at >= 1_000, JSON.stringify(syncs))
})
