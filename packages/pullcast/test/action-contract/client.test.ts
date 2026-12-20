import assert from "node:assert/strict"
import { test } from "node:test"
import {
  ACTION_PREVIEW_PATH,
  ACTION_RESULTS_PATH,
  type ActionAppStatus,
  ActionContractError,
  type ActionResultsRequest,
  createActionClient,
  githubIdToken,
} from "../../src/action-contract/index.ts"

const SHA = "a".repeat(40)
const TARGET = { repo: { id: 42, fullName: "octo/site" }, pr: 7, sha: SHA }
const RESULTS: ActionResultsRequest = {
  version: 1,
  repo: { id: 42, fullName: "octo/site" },
  pr: 7,
  sha: SHA,
  apps: { web: { fields: [{ label: "Bundle", value: "120 kB" }], plugins: [] } },
}

/** A Pullcast server as the contract describes it, behind the Action's fetch. */
function fakeServer(options: { statuses?: ActionAppStatus[]; head?: string } = {}) {
  const statuses = [...(options.statuses ?? ["ready"])]
  const requests: { method: string; url: URL; token: string; body?: unknown }[] = []
  let minted = 0
  const idToken = async (audience: string) => `token-${++minted}-${audience}`
  const error = (status: number, code: string) => Response.json({ error: code, message: code }, { status })
  const fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input))
    const token = new Headers(init?.headers).get("authorization")?.replace(/^Bearer /, "") ?? ""
    const body = init?.body ? JSON.parse(String(init.body)) : undefined
    requests.push({ method: init?.method ?? "GET", url, token, body })
    if (!token.endsWith("-pullcast:abc123")) return error(401, "invalid_token")
    if (requests.some((r, i) => i < requests.length - 1 && r.token === token)) return error(401, "replayed_token")
    const head = options.head ?? SHA
    if (url.pathname === ACTION_PREVIEW_PATH) {
      if (url.searchParams.get("sha") !== head) return error(409, "stale_sha")
      const status = statuses.length > 1 ? statuses.shift()! : statuses[0]!
      return Response.json({ pr: 7, sha: head, apps: { web: { status, url: "https://web.preview.test" } } })
    }
    if (url.pathname === ACTION_RESULTS_PATH && init?.method === "POST") {
      if ((body as ActionResultsRequest).sha !== head) return error(409, "stale_sha")
      return Response.json({ accepted: true, apps: Object.keys((body as ActionResultsRequest).apps) })
    }
    return error(404, "preview_not_found")
  }
  const client = createActionClient({
    serverUrl: "https://pullcast.test/",
    instanceId: "abc123",
    idToken,
    fetch,
    sleep: async () => {},
  })
  return { client, requests }
}

test("the OIDC token is requested from the runner with the instance audience", async () => {
  const calls: { url: string; auth: string | null }[] = []
  const mint = githubIdToken(
    {
      ACTIONS_ID_TOKEN_REQUEST_URL: "https://runner.test/token?api-version=2.0",
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: "runner-secret",
    },
    async (input, init) => {
      calls.push({ url: String(input), auth: new Headers(init?.headers).get("authorization") })
      return Response.json({ value: "id-token" })
    },
  )
  assert.equal(await mint("pullcast:abc123"), "id-token")
  assert.deepEqual(calls, [
    {
      url: "https://runner.test/token?api-version=2.0&audience=pullcast%3Aabc123",
      auth: "Bearer runner-secret",
    },
  ])
  await assert.rejects(githubIdToken({})("pullcast:abc123"), /id-token: write/)
})

test("preview polling waits until no app is queued or building, with a fresh token per request", async () => {
  const { client, requests } = fakeServer({ statuses: ["queued", "building", "ready"] })
  const preview = await client.waitForPreview(TARGET)
  assert.deepEqual(preview, { pr: 7, sha: SHA, apps: { web: { status: "ready", url: "https://web.preview.test" } } })
  assert.equal(requests.length, 3)
  assert.equal(new Set(requests.map((r) => r.token)).size, 3)
  assert.deepEqual(Object.fromEntries(requests[0]!.url.searchParams), {
    repo_id: "42",
    repo: "octo/site",
    pr: "7",
    sha: SHA,
  })
})

test("preview polling gives up after its deadline", async () => {
  const { client } = fakeServer({ statuses: ["building"] })
  await assert.rejects(client.waitForPreview(TARGET, { attempts: 3 }), /still building after 3 checks/)
})

test("results are posted and accepted", async () => {
  const { client, requests } = fakeServer()
  assert.deepEqual(await client.postResults(RESULTS), { accepted: true, apps: ["web"] })
  assert.equal(requests[0]!.method, "POST")
  assert.deepEqual(requests[0]!.body, RESULTS)
})

test("a newer push makes both calls report stale instead of failing", async () => {
  const { client } = fakeServer({ head: "b".repeat(40) })
  assert.deepEqual(await client.waitForPreview(TARGET), { stale: true })
  assert.deepEqual(await client.postResults(RESULTS), { stale: true })
})

test("other server errors surface with their contract code", async () => {
  const client = createActionClient({
    serverUrl: "https://pullcast.test",
    instanceId: "abc123",
    idToken: async () => "token",
    fetch: async () => Response.json({ error: "invalid_token", message: "audience mismatch" }, { status: 401 }),
  })
  await assert.rejects(client.postResults(RESULTS), (error) => {
    assert.ok(error instanceof ActionContractError)
    assert.equal(error.code, "invalid_token")
    return true
  })
})

test("results that break the contract are refused before they are sent", async () => {
  const { client, requests } = fakeServer()
  const bad = { ...RESULTS, apps: { web: { fields: [{ label: "x", value: "y", extra: 1 }], plugins: [] } } }
  await assert.rejects(client.postResults(bad as unknown as ActionResultsRequest), ActionContractError)
  assert.equal(requests.length, 0)
})
