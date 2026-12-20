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
  LIMITS,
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
  const clock = { now: 0 }
  const client = createActionClient({
    serverUrl: "https://pullcast.test/",
    instanceId: "abc123",
    idToken,
    fetch,
    now: () => clock.now,
    sleep: async (ms) => {
      clock.now += ms
    },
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
  await assert.rejects(client.waitForPreview(TARGET, { timeoutMs: 30_000 }), /still building after 30000 ms/)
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

/** A client over a scripted server: each preview or results request takes the next answer. */
function scripted(
  answers: (Response | Error | ((init?: RequestInit) => Promise<Response>))[],
  serverUrl = "https://pullcast.test",
) {
  const clock = { now: 0 }
  const slept: number[] = []
  let calls = 0
  const client = createActionClient({
    serverUrl,
    instanceId: "abc123",
    idToken: async () => `token-${calls}`,
    fetch: async (_input, init) => {
      const next = answers[Math.min(calls++, answers.length - 1)]!
      if (next instanceof Error) throw next
      return next instanceof Response ? next.clone() : next(init)
    },
    now: () => clock.now,
    sleep: async (ms) => {
      slept.push(ms)
      clock.now += ms
    },
  })
  return { client, slept, calls: () => calls }
}
const ready = () =>
  Response.json({ pr: 7, sha: SHA, apps: { web: { status: "ready", url: "https://web.preview.test" } } })
const stale = () => Response.json({ error: "stale_sha", message: "newer head" }, { status: 409 })

const runnerEnv = {
  ACTIONS_ID_TOKEN_REQUEST_URL: "https://runner.test/token?api-version=2.0",
  ACTIONS_ID_TOKEN_REQUEST_TOKEN: "runner-secret",
}

test("the minted token is masked in the job log", async () => {
  const lines: string[] = []
  const mint = githubIdToken(runnerEnv, async () => Response.json({ value: "id-token" }), {
    log: (line) => lines.push(line),
  })
  await mint("pullcast:abc123")
  assert.deepEqual(lines, ["::add-mask::id-token"])
})

test("minting retries a runner 5xx or network error, then gives up", async () => {
  let n = 0
  const slept: number[] = []
  const mint = githubIdToken(
    runnerEnv,
    async () => {
      n++
      if (n === 1) throw new TypeError("fetch failed")
      if (n === 2) return new Response("", { status: 503 })
      return Response.json({ value: "id-token" })
    },
    { log: () => {}, sleep: async (ms) => void slept.push(ms) },
  )
  assert.equal(await mint("pullcast:abc123"), "id-token")
  assert.equal(n, 3)
  assert.equal(slept.length, 2)
  const never = githubIdToken(runnerEnv, async () => new Response("", { status: 500 }), {
    log: () => {},
    sleep: async () => {},
  })
  await assert.rejects(never("pullcast:abc123"), /500/)
  const refused = githubIdToken(runnerEnv, async () => new Response("", { status: 403 }), {
    log: () => {},
    sleep: async () => assert.fail("a 4xx is not retried"),
  })
  await assert.rejects(refused("pullcast:abc123"), /403/)
})

const hang = (init?: RequestInit) =>
  new Promise<Response>((_resolve, reject) => {
    init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true })
  })

test("a runner that never answers times out", async () => {
  const mint = githubIdToken(runnerEnv, async (_input, init) => hang(init), {
    log: () => {},
    sleep: async () => {},
    timeoutMs: 20,
  })
  await assert.rejects(mint("pullcast:abc123"), { name: "TimeoutError" })
})

test("every request to the server carries a timeout", async () => {
  const client = createActionClient({
    serverUrl: "https://pullcast.test",
    instanceId: "abc123",
    idToken: async () => "token",
    fetch: async (_input, init) => hang(init),
    requestTimeoutMs: 20,
  })
  await assert.rejects(client.preview(TARGET), { name: "TimeoutError" })
  await assert.rejects(client.postResults(RESULTS, { timeoutMs: 0 }), { name: "TimeoutError" })
})

test("preview polling rides out a 5xx or a dropped connection", async () => {
  const { client, slept } = scripted([
    new Response("bad gateway", { status: 502 }),
    new TypeError("fetch failed"),
    Response.json({ error: "keys_unavailable", message: "jwks down" }, { status: 503 }),
    ready(),
  ])
  assert.deepEqual(await client.waitForPreview(TARGET), await ready().json())
  assert.equal(slept.length, 3)
  assert.ok(slept[1]! > slept[0]!, "backs off")
})

test("preview polling stops retrying errors at its deadline", async () => {
  const { client } = scripted([new Response("down", { status: 500 })])
  await assert.rejects(client.waitForPreview(TARGET, { timeoutMs: 60_000 }), /500/)
})

test("a preview with no apps yet is still settling", async () => {
  const { client, calls } = scripted([Response.json({ pr: 7, sha: SHA, apps: {} }), ready()])
  assert.deepEqual(await client.waitForPreview(TARGET), await ready().json())
  assert.equal(calls(), 2)
})

test("a first 409 is retried briefly, since the runner can be ahead of the webhook", async () => {
  const early = scripted([stale(), stale(), ready()])
  assert.deepEqual(await early.client.waitForPreview(TARGET), await ready().json())
  const pushed = scripted([stale()])
  assert.deepEqual(await pushed.client.waitForPreview(TARGET), { stale: true })
  assert.ok(pushed.calls() > 1 && pushed.calls() <= 5)
  const later = scripted([
    Response.json({ pr: 7, sha: SHA, apps: { web: { status: "building", url: null } } }),
    stale(),
  ])
  assert.deepEqual(await later.client.waitForPreview(TARGET), { stale: true })
  assert.equal(later.calls(), 2, "a 409 after a good answer is final")
})

test("the server must be https unless it is on this machine", () => {
  const make = (serverUrl: string) => () =>
    createActionClient({ serverUrl, instanceId: "abc123", idToken: async () => "t" })
  assert.throws(make("http://pullcast.example.com"), /https/)
  assert.throws(make("ftp://pullcast.example.com"), /https/)
  for (const ok of [
    "https://pullcast.example.com",
    "http://localhost:3000",
    "http://127.0.0.1:3000",
    "http://[::1]:3000",
  ])
    assert.doesNotThrow(make(ok), ok)
})

test("an error code that is only an Object prototype key is not a contract code", async () => {
  const { client } = scripted([Response.json({ error: "constructor", message: "odd" }, { status: 400 })])
  await assert.rejects(client.postResults(RESULTS), (error) => !(error instanceof ActionContractError))
})

test("a body over the request cap is refused before it is sent", async () => {
  const png = Buffer.alloc(LIMITS.imageBytes)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png)
  const image = { contentType: "image/png" as const, base64: png.toString("base64") }
  const item = (i: number) => ({ label: "l".repeat(100), text: "t".repeat(200), path: `/${"p".repeat(198)}${i}` })
  const apps: ActionResultsRequest["apps"] = {}
  for (let a = 0; a < 30; a++)
    apps[`app${a}`] = {
      fields: [],
      plugins: Array.from({ length: 10 }, (_, p) => ({
        plugin: `p${p}`,
        items: Array.from({ length: 10 }, (_, i) => (a === 0 && p === 0 && i < 4 ? { ...item(i), image } : item(i))),
      })),
    }
  const { client, calls } = scripted([Response.json({ accepted: true, apps: [] })])
  await assert.rejects(client.postResults({ ...RESULTS, apps }), (error) => {
    assert.ok(error instanceof ActionContractError)
    assert.equal(error.code, "payload_too_large")
    return true
  })
  assert.equal(calls(), 0)
})

test("posting results rides out a 5xx or a dropped connection, but a contract refusal is final", async () => {
  const flaky = scripted([
    new Response("bad gateway", { status: 502 }),
    new TypeError("fetch failed"),
    Response.json({ accepted: true, apps: ["web"] }),
  ])
  assert.deepEqual(await flaky.client.postResults(RESULTS), { accepted: true, apps: ["web"] })
  assert.equal(flaky.calls(), 3)
  const replayed = scripted([Response.json({ error: "replayed_token", message: "used" }, { status: 401 })])
  await assert.rejects(replayed.client.postResults(RESULTS), { code: "replayed_token" })
  assert.equal(replayed.calls(), 1)
  const pushed = scripted([stale()])
  assert.deepEqual(await pushed.client.postResults(RESULTS), { stale: true })
  assert.equal(pushed.calls(), 1)
})

test("posting results gives up at its deadline", async () => {
  const { client, calls } = scripted([new Response("bad gateway", { status: 502 })])
  await assert.rejects(client.postResults(RESULTS, { timeoutMs: 60_000 }), /502/)
  assert.ok(calls() > 1)
})

test("a 500 that keeps coming is not retried", async () => {
  const { client, calls } = scripted([new Response("boom", { status: 500 })])
  await assert.rejects(client.waitForPreview(TARGET), /500/)
  assert.equal(calls(), 3)
})

test("a 5xx with a contract code keeps the code once retries run out", async () => {
  const { client } = scripted([Response.json({ error: "keys_unavailable", message: "jwks down" }, { status: 503 })])
  await assert.rejects(client.waitForPreview(TARGET, { timeoutMs: 60_000 }), (error) => {
    assert.ok(error instanceof ActionContractError)
    assert.equal(error.code, "keys_unavailable")
    return true
  })
})

test("a malformed 200 fails at once instead of being retried", async () => {
  const { client, calls } = scripted([Response.json({ pr: 7, sha: SHA })])
  await assert.rejects(client.waitForPreview(TARGET), /without an apps object/)
  assert.equal(calls(), 1)
})

test("a preview that lists no apps for 2 minutes stops the wait with the reason", async () => {
  const { client } = scripted([Response.json({ pr: 7, sha: SHA, apps: {} })])
  await assert.rejects(client.waitForPreview(TARGET), /no apps for this preview for 2 min/)
})

test("a preview torn down after it was seen is dropped, not failed", async () => {
  const notFound = () => Response.json({ error: "preview_not_found", message: "closed" }, { status: 404 })
  const building = Response.json({ pr: 7, sha: SHA, apps: { web: { status: "building", url: null } } })
  const closed = scripted([building, notFound()])
  assert.deepEqual(await closed.client.waitForPreview(TARGET), { stale: true, gone: true })
  const never = scripted([notFound()])
  await assert.rejects(never.client.waitForPreview(TARGET), { code: "preview_not_found" })
  const post = scripted([notFound()])
  assert.deepEqual(await post.client.postResults(RESULTS), { stale: true, gone: true })
})

test("plain http is only for an IPv4 loopback literal, not a name that starts with 127", () => {
  const make = (serverUrl: string) => () =>
    createActionClient({ serverUrl, instanceId: "abc123", idToken: async () => "t" })
  assert.throws(make("http://127.evil.example"), /https/)
  assert.throws(make("http://127.0.0.1.nip.io"), /https/)
  assert.doesNotThrow(make("http://127.0.0.2:3000"))
})
