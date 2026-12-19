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

test("a known sticky comment id is updated in one request, and scanned for again once it is gone", async () => {
  const mine = (comments: readonly IssueComment[]) =>
    comments.find((comment) => comment.performed_via_github_app?.id === 4242) ?? null
  let deleted = false
  const { client, apiCalls } = fakeGitHub([
    (call) =>
      call.method === "PATCH" && call.url.endsWith("/issues/comments/31")
        ? deleted
          ? { status: 404, body: { message: "Not Found" } }
          : { body: {} }
        : call.method === "GET" && call.url.includes("/issues/12/comments")
          ? { body: [], headers: { link: `<${API}/issues/12/comments?per_page=100&page=9>; rel="next"` } }
          : call.method === "POST"
            ? { status: 201, body: { id: 40 } }
            : undefined,
  ])
  assert.deepEqual(await upsertComment(client, { repo, pr: 12, body: "a", findSticky: mine, knownId: 31 }), {
    id: 31,
    created: false,
  })
  assert.equal(apiCalls().length, 1)

  deleted = true
  assert.deepEqual(await upsertComment(client, { repo, pr: 12, body: "b", findSticky: mine, knownId: 31 }), {
    id: 40,
    created: true,
  })
  const scans = apiCalls().filter((call) => call.method === "GET")
  assert.equal(scans.length, 30, "the scan stops at the page cap")
})

test("a huge failure detail is cut so the check run summary stays under GitHub's limit", async () => {
  const { client, apiCalls } = fakeGitHub([() => ({ body: { id: 1 } })])
  await upsertCheckRun(client, {
    repo,
    sha: "s",
    app: "web",
    status: "failed",
    checkRunId: 1,
    detail: "x".repeat(100_000),
  })
  const summary = (apiCalls()[0]!.body as { output: { summary: string } }).output.summary
  assert.ok(summary.length < 65_535, String(summary.length))
  assert.ok(summary.includes("x".repeat(60_000)))
})
