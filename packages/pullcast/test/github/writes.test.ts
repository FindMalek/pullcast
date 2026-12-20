import assert from "node:assert/strict"
import { test } from "node:test"
import {
  createDeployment,
  type IssueComment,
  type PreviewStatus,
  setDeploymentStatus,
  upsertCheckRun,
  upsertComment,
} from "../../src/github/index.ts"
import { fakeGitHub, repo } from "./fake.ts"

const API = "https://api.github.com/repos/acme/shop"

test("check run is created on first sight and updated in place", async () => {
  const { client, apiCalls } = fakeGitHub([
    (call) =>
      call.method === "GET"
        ? { body: { check_runs: [] } }
        : call.method === "POST"
          ? { status: 201, body: { id: 99 } }
          : { body: { id: 99 } },
  ])
  const id = await upsertCheckRun(client, { repo, sha: "abc123", app: "web", status: "queued" })
  assert.equal(id, 99)
  await upsertCheckRun(client, {
    repo,
    sha: "abc123",
    app: "web",
    status: "ready",
    checkRunId: id,
    previewUrl: "https://web-shop-pr12.preview.example.com",
    logUrl: "https://pullcast.example.com/logs/1?t=sig",
  })

  const [lookup, create, update] = apiCalls()
  assert.equal(lookup!.url, `${API}/commits/abc123/check-runs?check_name=pullcast+%2F+web&app_id=4242&filter=latest`)
  assert.equal(create!.method, "POST")
  assert.equal(create!.url, `${API}/check-runs`)
  assert.deepEqual(create!.body, {
    name: "pullcast / web",
    head_sha: "abc123",
    status: "queued",
    output: { title: "Queued", summary: "**Queued**" },
  })
  assert.equal(update!.method, "PATCH")
  assert.equal(update!.url, `${API}/check-runs/99`)
  const body = update!.body as Record<string, unknown> & { output: { summary: string } }
  assert.equal(body.status, "completed")
  assert.equal(body.conclusion, "success")
  assert.equal(body.details_url, "https://pullcast.example.com/logs/1?t=sig")
  assert.match(body.output.summary, /Preview: <https:\/\/web-shop-pr12\.preview\.example\.com\/>/)
  assert.equal("head_sha" in body, false)
})

test("check run status and conclusion per preview status", async () => {
  const expected: Record<PreviewStatus, [string, string | undefined]> = {
    queued: ["queued", undefined],
    building: ["in_progress", undefined],
    ready: ["completed", "success"],
    "hook-failed": ["completed", "success"],
    failed: ["completed", "failure"],
    unhealthy: ["completed", "failure"],
    canceled: ["completed", "cancelled"],
    lost: ["completed", "failure"],
    superseded: ["completed", "neutral"],
    skipped: ["completed", "neutral"],
    "torn-down": ["completed", "neutral"],
  }
  const { client, apiCalls } = fakeGitHub([() => ({ body: { id: 1 } })])
  for (const [status, [ghStatus, conclusion]] of Object.entries(expected)) {
    await upsertCheckRun(client, { repo, sha: "s", app: "web", status: status as PreviewStatus, checkRunId: 1 })
    const body = apiCalls().at(-1)!.body as { status: string; conclusion?: string }
    assert.deepEqual([body.status, body.conclusion], [ghStatus, conclusion], status)
  }
})

test("deployment goes to the shared per-app environment and never retires older ones", async () => {
  const { client, apiCalls } = fakeGitHub([
    (call) =>
      call.method === "GET"
        ? { body: [{ id: 1, performed_via_github_app: { id: 99 } }] }
        : call.url.endsWith("/deployments")
          ? { status: 201, body: { id: 555 } }
          : { status: 201, body: {} },
  ])
  const id = await createDeployment(client, { repo, sha: "abc123", app: "web" })
  assert.equal(id, 555)
  await setDeploymentStatus(client, {
    repo,
    deploymentId: id,
    status: "ready",
    environmentUrl: "https://web-shop-pr12.preview.example.com",
    logUrl: "https://pullcast.example.com/logs/1",
  })
  await setDeploymentStatus(client, { repo, deploymentId: id, status: "torn-down" })

  const [lookup, create, ready, teardown] = apiCalls()
  assert.equal(lookup!.url, `${API}/deployments?sha=abc123&environment=Preview+%2F+web`)
  assert.equal(create!.url, `${API}/deployments`)
  assert.deepEqual(create!.body, {
    ref: "abc123",
    environment: "Preview / web",
    transient_environment: true,
    production_environment: false,
    auto_merge: false,
    required_contexts: [],
  })
  assert.equal(ready!.url, `${API}/deployments/555/statuses`)
  assert.deepEqual(ready!.body, {
    state: "success",
    auto_inactive: false,
    environment_url: "https://web-shop-pr12.preview.example.com/",
    log_url: "https://pullcast.example.com/logs/1",
  })
  assert.deepEqual(teardown!.body, { state: "inactive", auto_inactive: false })
})

test("sticky comment is created once, then edited in place across pages", async () => {
  const mine = (comments: readonly IssueComment[]) =>
    comments.find((comment) => comment.performed_via_github_app?.id === 4242) ?? null
  const page2: IssueComment[] = [{ id: 31, body: "old", performed_via_github_app: { id: 4242 } }]
  let existing: IssueComment[] = []
  const { client, apiCalls } = fakeGitHub([
    (call) =>
      call.method === "GET" && call.url.endsWith("/issues/12/comments?per_page=100")
        ? {
            body: existing.length ? [{ id: 1, body: "hi" }] : [],
            headers: existing.length
              ? { link: `<${API}/issues/12/comments?per_page=100&page=2>; rel="next"` }
              : undefined,
          }
        : call.method === "GET" && call.url.endsWith("page=2")
          ? { body: existing }
          : call.method === "POST"
            ? { status: 201, body: { id: 31 } }
            : { body: {} },
  ])

  assert.deepEqual(await upsertComment(client, { repo, pr: 12, body: "new", findSticky: mine }), {
    id: 31,
    created: true,
  })
  existing = page2
  assert.deepEqual(await upsertComment(client, { repo, pr: 12, body: "newer", findSticky: mine }), {
    id: 31,
    created: false,
  })
  const writes = apiCalls().filter((call) => call.method !== "GET")
  assert.deepEqual(
    writes.map((call) => [call.method, call.url, call.body]),
    [
      ["POST", `${API}/issues/12/comments`, { body: "new" }],
      ["PATCH", `${API}/issues/comments/31`, { body: "newer" }],
    ],
  )
})

test("a sticky comment edit that fails for another reason posts no second comment", async () => {
  const mine = (comments: readonly IssueComment[]) =>
    comments.find((comment) => comment.performed_via_github_app?.id === 4242) ?? null
  const { client, apiCalls } = fakeGitHub([
    (call) =>
      call.method === "GET"
        ? { body: [{ id: 31, body: "old", performed_via_github_app: { id: 4242 } }] }
        : call.method === "PATCH"
          ? { status: 422, body: { message: "Validation Failed" } }
          : { status: 201, body: { id: 32 } },
  ])

  await assert.rejects(upsertComment(client, { repo, pr: 12, body: "new", findSticky: mine }))
  assert.ok(!apiCalls().some((call) => call.method === "POST"))
})

test("a retried job reuses this App's check run and deployment instead of creating duplicates", async () => {
  const { client, apiCalls } = fakeGitHub([
    (call) =>
      call.url.includes("/check-runs?")
        ? {
            body: {
              check_runs: [
                { id: 5, name: "pullcast / web", app: { id: 1 } },
                { id: 6, name: "pullcast / web", app: { id: 4242 } },
              ],
            },
          }
        : call.url.includes("/deployments?")
          ? { body: [{ id: 7, performed_via_github_app: { id: 4242 } }] }
          : { body: { id: 6 } },
  ])
  assert.equal(await upsertCheckRun(client, { repo, sha: "abc", app: "web", status: "building" }), 6)
  assert.equal(await createDeployment(client, { repo, sha: "abc", app: "web" }), 7)
  const writes = apiCalls().filter((call) => call.method !== "GET")
  assert.deepEqual(
    writes.map((call) => [call.method, call.url]),
    [["PATCH", `${API}/check-runs/6`]],
  )
})

test("untrusted detail and urls cannot inject markdown, and descriptions keep surrogate pairs whole", async () => {
  const { client, apiCalls } = fakeGitHub([() => ({ body: { id: 1 } })])
  await upsertCheckRun(client, {
    repo,
    sha: "s",
    app: "web",
    status: "failed",
    checkRunId: 1,
    detail: "@team fixes #1 mailto:a@b.co $x$\r\n===\n```\n</pre>\u202e\u0007",
    previewUrl: "javascript:alert(1)",
    logUrl: "https://user:pw@pullcast.example.com/logs/1?t=a>b",
  })
  const { output, details_url } = apiCalls().at(-1)!.body as { output: { summary: string }; details_url: string }
  assert.equal(
    output.summary,
    "**Failed**\n\nLogs: <https://pullcast.example.com/logs/1?t=a%3Eb>\n\n" +
      "````text\n@team fixes #1 mailto:a@b.co $x$\n===\n```\n</pre>\n````",
  )
  assert.equal(details_url, "https://pullcast.example.com/logs/1?t=a%3Eb")

  await setDeploymentStatus(client, { repo, deploymentId: 1, status: "failed", description: `${"a".repeat(139)}😀` })
  assert.equal((apiCalls().at(-1)!.body as { description: string }).description, "a".repeat(139))
})

const MARK = "<!-- pullcast -->"
const mine = (comments: readonly IssueComment[]) =>
  comments.find((c) => c.performed_via_github_app?.id === 4242 && c.body?.startsWith(MARK)) ?? null

/** One PR's comments on GitHub; ids 31 (ours) and 32 (a human's) exist, `endless` links comment pages forever. */
function commentsOn(options: { endless?: boolean; status?: Record<number, number>; deletedOnPatch?: boolean } = {}) {
  const comments = new Map<number, IssueComment>([
    [31, { id: 31, issue_url: `${API}/issues/12`, body: `${MARK} a`, performed_via_github_app: { id: 4242 } }],
    [32, { id: 32, issue_url: `${API}/issues/12`, body: "lgtm", performed_via_github_app: null }],
    [33, { id: 33, issue_url: `${API}/issues/7`, body: `${MARK} pr 7`, performed_via_github_app: { id: 4242 } }],
  ])
  return fakeGitHub([
    (call) => {
      const byId = /\/issues\/comments\/(\d+)$/.exec(call.url)
      if (byId) {
        const id = Number(byId[1])
        const status = options.status?.[id]
        if (status && call.method === "GET") return { status, body: { message: "nope" } }
        const comment = comments.get(id)
        if (!comment) return { status: 404, body: { message: "Not Found" } }
        if (call.method === "PATCH" && options.deletedOnPatch) {
          comments.delete(id)
          return { status: 404, body: { message: "Not Found" } }
        }
        if (call.method === "PATCH") comment.body = (call.body as { body: string }).body
        return { body: comment }
      }
      if (call.method === "GET" && call.url.includes("/issues/12/comments")) {
        if (!options.endless) return { body: [...comments.values()] }
        return { body: [], headers: { link: `<${API}/issues/12/comments?page=2>; rel="next"` } }
      }
      if (call.method === "POST") return { status: 201, body: { id: 40 } }
      return undefined
    },
  ])
}

test("a known sticky comment is read and patched only when its body changed", async () => {
  const { client, apiCalls } = commentsOn()
  const same = await upsertComment(client, { repo, pr: 12, body: `${MARK} a`, findSticky: mine, knownId: 31 })
  assert.deepEqual(same, { id: 31, created: false })
  assert.deepEqual(
    apiCalls().map((c) => c.method),
    ["GET"],
  )
  await upsertComment(client, { repo, pr: 12, body: `${MARK} b`, findSticky: mine, knownId: 31 })
  assert.deepEqual(
    apiCalls().map((c) => c.method),
    ["GET", "GET", "PATCH"],
  )
})

test("a cached id that is gone, forbidden or not our sticky falls back to the scan", async () => {
  for (const [knownId, status] of [
    [99, undefined],
    [31, 403],
    [32, undefined],
  ] as const) {
    const { client, apiCalls } = commentsOn(status ? { status: { [knownId]: status } } : {})
    const result = await upsertComment(client, { repo, pr: 12, body: `${MARK} b`, findSticky: mine, knownId })
    assert.deepEqual(result, { id: 31, created: false }, `known ${knownId}`)
    const patches = apiCalls().filter((c) => c.method === "PATCH")
    assert.deepEqual(
      patches.map((c) => c.url),
      [`${API}/issues/comments/31`],
    )
  }
})

test("a scan that hits its page cap without finding the sticky posts nothing", async () => {
  const { client, apiCalls } = commentsOn({ endless: true })
  assert.equal(await upsertComment(client, { repo, pr: 12, body: `${MARK} b`, findSticky: mine, knownId: 99 }), null)
  assert.equal(apiCalls().filter((c) => c.method === "GET").length, 31)
  assert.equal(apiCalls().filter((c) => c.method === "POST").length, 0)
})

const summaryOf = (call: { body: unknown } | undefined) =>
  (call!.body as { output: { summary: string } }).output.summary

test("backtick runs in a detail cannot grow the fence or close it early", async () => {
  const { client, apiCalls } = fakeGitHub([() => ({ body: { id: 1 } })])
  const detail = `${"`".repeat(300)}\n[x](https://evil.example) @maintainer\n${"`".repeat(70_000)}\nend`
  await upsertCheckRun(client, { repo, sha: "s", app: "web", status: "failed", checkRunId: 1, detail })
  const summary = summaryOf(apiCalls()[0])
  const lines = summary.split("\n")
  const fence = lines.find((line) => line.endsWith("text"))!.slice(0, -4)
  assert.ok(fence.length <= 9, String(fence.length))
  assert.equal(lines.at(-1), fence)
  const inside = lines.slice(lines.indexOf(`${fence}text`) + 1, -1)
  assert.ok(inside.includes("[x](https://evil.example) @maintainer"))
  assert.ok(inside.every((line) => !line.includes(fence)))
  assert.ok(Buffer.byteLength(summary) <= 65_535)
})

test("a 260-backtick line, or a run split by zero-width characters, still gets a fence of at most 9", async () => {
  const { client, apiCalls } = fakeGitHub([() => ({ body: { id: 1 } })])
  for (const detail of ["`".repeat(260), `${"`````\u200b".repeat(60)}\n@maintainer`]) {
    await upsertCheckRun(client, { repo, sha: "s", app: "web", status: "failed", checkRunId: 1, detail })
    const lines = summaryOf(apiCalls().at(-1)).split("\n")
    const fence = lines.find((line) => line.endsWith("text"))!.slice(0, -4)
    assert.ok(fence.length <= 9, `fence ${fence.length}`)
    assert.equal(lines.at(-1), fence)
    assert.ok(lines.slice(lines.indexOf(`${fence}text`) + 1, -1).every((line) => !line.includes(fence)))
  }
})

test("a huge failure detail is cut by bytes so the check run summary stays under GitHub's limit", async () => {
  const { client, apiCalls } = fakeGitHub([() => ({ body: { id: 1 } })])
  for (const char of ["x", "é", "語", "😀"]) {
    const detail = char.repeat(70_000)
    await upsertCheckRun(client, { repo, sha: "s", app: "web", status: "failed", checkRunId: 1, detail })
    const summary = summaryOf(apiCalls().at(-1))
    assert.ok(Buffer.byteLength(summary) <= 65_535, `${char}: ${Buffer.byteLength(summary)}`)
    assert.ok(Buffer.byteLength(summary) > 65_400, `${char} kept as much as fits`)
    assert.ok(summary.trimEnd().endsWith("```"), `${char} fence closes`)
    assert.ok(!summary.includes("\uFFFD"))
  }
})

test("a sticky comment deleted between its read and the patch is posted again", async () => {
  const { client, apiCalls } = commentsOn({ deletedOnPatch: true })
  const result = await upsertComment(client, { repo, pr: 12, body: `${MARK} b`, findSticky: mine, knownId: 31 })
  assert.deepEqual(result, { id: 40, created: true })
  assert.deepEqual(
    apiCalls().map((c) => c.method),
    ["GET", "PATCH", "POST"],
  )
})

test("a cached id naming this app's comment on another pr is not patched", async () => {
  const { client, apiCalls } = commentsOn()
  const result = await upsertComment(client, { repo, pr: 12, body: `${MARK} b`, findSticky: mine, knownId: 33 })
  assert.deepEqual(result, { id: 31, created: false })
  assert.deepEqual(
    apiCalls()
      .filter((c) => c.method === "PATCH")
      .map((c) => c.url),
    [`${API}/issues/comments/31`],
  )
})

/** One sticky comment (31) on the scanned PR; the cached id 31 answers with `issueUrl`, a PATCH with `patchStatus`. */
function cachedComment(pr: number, issueUrl: string | undefined, patchStatus?: number) {
  const sticky = { id: 31, body: `${MARK} a`, performed_via_github_app: { id: 4242 } }
  return fakeGitHub([
    (call) => {
      if (/\/issues\/comments\/31$/.test(call.url)) {
        if (call.method === "PATCH" && patchStatus) return { status: patchStatus, body: { message: "nope" } }
        return { body: { ...sticky, ...(issueUrl === undefined ? {} : { issue_url: issueUrl }) } }
      }
      if (call.method === "GET" && call.url.includes(`/issues/${pr}/comments`)) return { body: [sticky] }
      if (call.method === "POST") return { status: 201, body: { id: 40 } }
      return undefined
    },
  ])
}

test("a patch that fails for any reason but 404 is thrown, and nothing is posted", async () => {
  for (const status of [502, 403]) {
    const { client, apiCalls } = cachedComment(12, `${API}/issues/12`, status)
    await assert.rejects(upsertComment(client, { repo, pr: 12, body: `${MARK} b`, findSticky: mine, knownId: 31 }))
    assert.equal(apiCalls().filter((c) => c.method === "POST").length, 0, `patch ${status}`)
  }
})

test("a cached id is trusted only when its issue_url is this repo and pr, whatever the owner's case", async () => {
  const scans = async (pr: number, issueUrl: string | undefined, owner = "acme", name = "shop") => {
    const { client, apiCalls } = cachedComment(pr, issueUrl)
    await upsertComment(client, { repo: { owner, repo: name }, pr, body: `${MARK} b`, findSticky: mine, knownId: 31 })
    return apiCalls().some((c) => c.method === "GET" && c.url.includes(`/issues/${pr}/comments`))
  }
  assert.equal(await scans(12, "https://api.github.com/repos/NixOS/nixpkgs/issues/12", "nixos", "nixpkgs"), false)
  assert.equal(await scans(5, `${API}/issues/52`), true, "pr 5 is not pr 52")
  assert.equal(await scans(12, "https://api.github.com/repos/acme/other/issues/12"), true, "same number, other repo")
  assert.equal(await scans(12, undefined), true, "no issue_url")
})
