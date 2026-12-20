import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { runAction } from "../../src/action/run.ts"
import type { ActionResultsRequest } from "../../src/action-contract/index.ts"
import { decodeQrPng } from "./qr-decode.ts"

const SHA = "c".repeat(40)
const MERGE = "d".repeat(40)

const CONFIG = `import { definePreview } from "pullcast"
import { qr } from "pullcast/plugins"

export default definePreview({
  provider: "keep",
  apps: {
    web: {
      build: { dockerfile: "Dockerfile" },
      port: 3000,
      fields: [
        { label: "Static", value: "server renders this" },
        ({ url, pr, sha, branch }) => [{ label: "Where", value: \`\${url} #\${pr} \${sha.slice(0, 7)} \${branch}\` }],
        async () => {
          throw new Error("boom")
        },
      ],
      plugins: [qr()],
    },
    api: { build: { dockerfile: "Dockerfile" }, port: 3001 },
  },
})
`

function workspace(t: { after: (fn: () => void) => void }, config = CONFIG, headRepo = "octo/site") {
  const dir = mkdtempSync(join(tmpdir(), "pullcast-action-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  writeFileSync(join(dir, "pullcast.config.ts"), config)
  const event = join(dir, "event.json")
  writeFileSync(
    event,
    JSON.stringify({
      number: 7,
      pull_request: { number: 7, head: { sha: SHA, ref: "feature/x", repo: { full_name: headRepo } } },
    }),
  )
  return {
    GITHUB_WORKSPACE: dir,
    GITHUB_EVENT_PATH: event,
    GITHUB_EVENT_NAME: "pull_request",
    GITHUB_REPOSITORY: "octo/site",
    GITHUB_REPOSITORY_ID: "42",
    GITHUB_SHA: MERGE,
    PULLCAST_SERVER_URL: "https://pullcast.test",
    PULLCAST_INSTANCE_ID: "abc123",
  }
}

/** The server side of the action contract: preview polling, then results, each needing a fresh token. */
function fakeServer(options: { head?: string; url?: string } = {}) {
  const posted: ActionResultsRequest[] = []
  const tokens: string[] = []
  let polls = 0
  const fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input))
    const token = new Headers(init?.headers).get("authorization") ?? ""
    if (tokens.includes(token)) return Response.json({ error: "replayed_token", message: "" }, { status: 401 })
    tokens.push(token)
    const head = options.head ?? SHA
    if (url.pathname === "/api/action/preview") {
      if (url.searchParams.get("sha") !== head)
        return Response.json({ error: "stale_sha", message: "" }, { status: 409 })
      const status = ++polls < 2 ? "building" : "ready"
      return Response.json({
        pr: 7,
        sha: head,
        apps: {
          web: { status, url: options.url ?? "https://web.preview.test" },
          api: { status: "failed", url: null },
        },
      })
    }
    const body = JSON.parse(String(init?.body)) as ActionResultsRequest
    posted.push(body)
    return Response.json({ accepted: true, apps: Object.keys(body.apps) })
  }
  let minted = 0
  const idToken = async (audience: string) => {
    assert.equal(audience, "pullcast:abc123")
    return `token-${++minted}`
  }
  return { fetch, idToken, posted }
}

const quiet = { info: () => {}, warn: () => {} }

test("the action waits for the preview, runs the function fields and posts them for the PR head", async (t) => {
  const env = workspace(t)
  const server = fakeServer()
  const outcome = await runAction(env, { ...server, sleep: async () => {}, log: quiet })
  assert.equal(outcome, "posted")
  assert.equal(server.posted.length, 1)
  const posted = server.posted[0] as unknown as {
    apps: { web: { plugins: { items: { image: { base64: string } }[] }[] } }
  }
  const qrImage = { contentType: "image/png", base64: posted.apps.web.plugins[0]!.items[0]!.image.base64 }
  assert.deepEqual(server.posted[0], {
    version: 1,
    repo: { id: 42, fullName: "octo/site" },
    pr: 7,
    sha: SHA,
    apps: {
      web: {
        fields: [
          { label: "Where", value: `https://web.preview.test #7 ${SHA.slice(0, 7)} feature/x` },
          { label: "Field error", value: "boom" },
        ],
        plugins: [{ plugin: "qr", items: [{ label: "QR code", text: "https://web.preview.test", image: qrImage }] }],
      },
    },
  })
  assert.equal(decodeQrPng(Buffer.from(qrImage.base64, "base64")), "https://web.preview.test")
})

test("a newer push drops the run's results instead of failing it", async (t) => {
  const env = workspace(t)
  const server = fakeServer({ head: "e".repeat(40) })
  assert.equal(await runAction(env, { ...server, sleep: async () => {}, log: quiet }), "stale")
  assert.equal(server.posted.length, 0)
})

test("a run without the inputs says which one is missing", async (t) => {
  const env = { ...workspace(t), PULLCAST_INSTANCE_ID: "" }
  await assert.rejects(runAction(env, { ...fakeServer(), log: quiet }), /instance-id/)
})

/** A config whose one app has exactly these function fields. */
const withFields = (fields: string) => `import { definePreview } from "pullcast"

export default definePreview({
  provider: "keep",
  apps: { web: { build: { dockerfile: "Dockerfile" }, port: 3000, fields: [${fields}] } },
})
`

async function postedFields(t: { after: (fn: () => void) => void }, fields: string, deps: object = {}) {
  const server = fakeServer()
  const outcome = await runAction(workspace(t, withFields(fields)), {
    ...server,
    sleep: async () => {},
    log: quiet,
    ...deps,
  })
  assert.equal(outcome, "posted")
  return server.posted[0]!.apps.web!.fields
}

test("a bad field is normalized so it never sinks the good one next to it", async (t) => {
  const fields = await postedFields(
    t,
    `() => [{ label: "Good", value: "fine" }],
    () => [{ label: "Lines", value: "a\\nb\\r\\nc\\td" }],
    () => [{ label: "Empty", value: "" }],
    () => [{ label: "Sneaky", value: "<!<!----x\\u202eevil\\ud800ok" }],
    () => { throw new Error("") },
    () => { throw new Error("first\\nsecond") },
    () => [{ label: "", value: "no label" }]`,
  )
  assert.deepEqual(fields, [
    { label: "Good", value: "fine" },
    { label: "Lines", value: "a b c d" },
    { label: "Empty", value: "(empty)" },
    { label: "Sneaky", value: "xevilok" },
    { label: "Field error", value: "the field function threw" },
    { label: "Field error", value: "first second" },
    { label: "(no label)", value: "no label" },
  ])
})

test("fields are clipped by UTF-16 length without splitting a surrogate pair", async (t) => {
  const fields = await postedFields(
    t,
    `() => [
      { label: "x".repeat(70), value: "😀".repeat(150) },
      { label: "odd", value: "a" + "😀".repeat(150) },
    ]`,
  )
  assert.equal(fields[0]!.label, "x".repeat(60))
  assert.equal(fields[0]!.value, "😀".repeat(100))
  assert.equal(fields[1]!.value, `a${"😀".repeat(99)}`)
})

test("a field function that never settles times out as a field error", async (t) => {
  const fields = await postedFields(t, `() => new Promise(() => {}), () => [{ label: "After", value: "still runs" }]`, {
    fieldTimeoutMs: 20,
  })
  assert.deepEqual(fields, [
    { label: "Field error", value: "the field function did not finish in 20 ms" },
    { label: "After", value: "still runs" },
  ])
})

test("capping at 20 fields keeps the field errors", async (t) => {
  const fields = await postedFields(
    t,
    `() => Array.from({ length: 22 }, (_, i) => ({ label: "n" + i, value: "v" })), () => { throw new Error("late") }`,
  )
  assert.equal(fields.length, 20)
  assert.deepEqual(fields.at(-1), { label: "Field error", value: "late" })
  assert.equal(fields[18]!.label, "n18")
})

test("only pull_request events run", async (t) => {
  const env = { ...workspace(t), GITHUB_EVENT_NAME: "pull_request_target" }
  await assert.rejects(runAction(env, { ...fakeServer(), log: quiet }), /pull_request/)
})

test("a fork pr, or a job without id-token: write, is skipped with a notice before any request", async (t) => {
  const notices: string[] = []
  const log = { info: (m: string) => notices.push(m), warn: (m: string) => notices.push(m) }
  const calls: string[] = []
  const fetch = async (input: string | URL | Request) => {
    calls.push(String(input))
    return new Response("{}")
  }
  const fork = await runAction(workspace(t, CONFIG, "evil/site"), { ...fakeServer(), fetch, log })
  assert.equal(fork, "skipped")
  const noOidc = await runAction(workspace(t), { fetch, log })
  assert.equal(noOidc, "skipped")
  assert.deepEqual(calls, [])
  assert.match(notices.join("\n"), /fork/)
  assert.match(notices.join("\n"), /id-token: write/)
})

async function postedPlugins(t: { after: (fn: () => void) => void }, url: string) {
  const config = `import { definePreview } from "pullcast"
import { qr, screenshot } from "pullcast/plugins"

export default definePreview({
  provider: "keep",
  apps: { web: { build: { dockerfile: "Dockerfile" }, port: 3000, plugins: [screenshot({ paths: ["/"] }), qr()] } },
})
`
  const server = fakeServer({ url })
  assert.equal(await runAction(workspace(t, config), { ...server, sleep: async () => {}, log: quiet }), "posted")
  return server.posted[0]!.apps.web!.plugins
}

test("screenshot() never gets a QR code, and a long url is cut in the text but whole in the code", async (t) => {
  const url = `https://web.preview.test/${"p".repeat(250)}`
  const [shot, code] = await postedPlugins(t, url)
  assert.deepEqual(shot, {
    plugin: "screenshot",
    items: [{ label: "Not yet", text: "the action does not run browser plugins yet" }],
  })
  const item = code!.items[0]!
  assert.equal(item.text, `${url.slice(0, 199)}…`)
  assert.equal(decodeQrPng(Buffer.from(item.image!.base64, "base64")), url)
})

test("a url too long for a QR code posts a QR error instead of failing the run", async (t) => {
  const [, code] = await postedPlugins(t, `https://web.preview.test/${"p".repeat(2400)}`)
  assert.equal(code!.items.length, 1)
  assert.equal(code!.items[0]!.label, "QR error")
  assert.equal(code!.items[0]!.image, undefined)
})
