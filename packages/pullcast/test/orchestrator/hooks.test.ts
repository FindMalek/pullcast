import assert from "node:assert/strict"
import { test } from "node:test"
import { escapeText } from "../../src/comment/escape.ts"
import type { SafeFetchOptions, SafeFetchResponse } from "../../src/net/safe-fetch.ts"
import type { PreviewConfig } from "../../src/orchestrator/index.ts"
import { config, setup, sha } from "./harness.ts"

const seeded: PreviewConfig = {
  ...config,
  apps: {
    web: {
      ...config.apps.web!,
      hooks: {
        afterDeploy: {
          method: "POST",
          path: "/api/dev/seed?pr={{pr}}&branch={{branch}}",
          headers: {
            "x-seed-key": { kind: "secret", name: "SEED_KEY" },
            "x-pr": { kind: "plain", template: "{{pr}}" },
          },
        },
      },
      fields: [
        { kind: "static", label: "Admin", value: "{{url}}/admin", secret: false },
        { kind: "static", label: "Login", value: "{{hooks.afterDeploy.email}}", secret: false },
        { kind: "static", label: "Password", value: "{{hooks.afterDeploy.password}}", secret: true },
        { kind: "action", line: 12 },
      ],
    },
  },
}

const answer = (status: number, body: unknown): SafeFetchResponse => ({
  status,
  headers: {},
  body: Buffer.from(typeof body === "string" ? body : JSON.stringify(body)),
  address: "203.0.113.7",
})

test("afterDeploy runs once the app is Ready and its JSON fills the fields in the comment", async () => {
  const calls: SafeFetchOptions[] = []
  const h = setup({
    configs: () => seeded,
    secret: (_repo, name) => (name === "SEED_KEY" ? "seed-secret" : undefined),
    probeOptions: { allowedCidrs: ["10.0.0.0/8"] },
    hookFetch: async (request) => {
      calls.push(request)
      return answer(200, { email: "dev@acme.test", password: "hunter2-very-secret" })
    },
  })
  h.pr("opened", 12, sha(1))
  await h.run()
  assert.equal(calls.length, 0, "no hook before the build is Ready")
  h.fake.drain()
  await h.run()

  assert.equal(calls.length, 1)
  const call = calls[0]!
  const host = new URL(call.url).host
  assert.equal(call.allowedHost, host)
  assert.equal(call.method, "POST")
  assert.equal(
    call.url,
    `https://${host}/api/dev/seed?pr=12&branch=feature%2Fx`,
    "a filled value stays one query value",
  )
  assert.deepEqual(call.headers, { "x-seed-key": "seed-secret", "x-pr": "12" })
  assert.equal(call.maxBodyBytes, 16 * 1024)
  assert.equal(call.timeoutMs, 30_000)
  assert.deepEqual(call.allowedCidrs, ["10.0.0.0/8"], "the operator's private ranges apply to hooks too")

  const comment = h.comment()
  assert.match(comment, /\| web \| Ready \|/)
  assert.ok(comment.includes(`https://${host}/admin`))
  assert.ok(comment.includes(escapeText("dev@acme.test")), "the hook value, escaped like any field")
  assert.ok(comment.includes("Password"))
  assert.ok(!comment.includes("hunter2-very-secret"), "a secret field stays out of the comment")
  const { fields } = h.db.prepare("SELECT fields FROM preview_apps WHERE app = 'web'").get() as { fields: string }
  assert.deepEqual(
    (JSON.parse(fields) as { label: string; value: string }[]).map((f) => [f.label, f.value]),
    [
      ["Admin", `https://${host}/admin`],
      ["Login", "dev@acme.test"],
      ["Password", ""],
    ],
    "a secret value is never stored, and a function field is left to the Action",
  )
  assert.equal(h.gh.check("web", sha(1))?.conclusion, "success")
})

test("a failing hook leaves the app Ready, hook failed, with its other fields", async () => {
  const h = setup({
    configs: () => seeded,
    secret: () => "seed-secret",
    hookFetch: async () => answer(500, "boom"),
  })
  h.pr("opened", 12, sha(1))
  await h.run()
  h.fake.drain()
  await h.run()
  const comment = h.comment()
  assert.match(comment, /\| web \| Ready, hook failed \|/)
  assert.match(comment, /\/admin/)
  assert.equal(h.gh.check("web", sha(1))?.conclusion, "success")
  assert.match(JSON.stringify(h.gh.check("web", sha(1))), /afterDeploy answered 500/)
  const { url } = h.db.prepare("SELECT url FROM preview_apps WHERE app = 'web'").get() as { url: string | null }
  assert.match(url ?? "", /^https:\/\/web-/, "the app is up, so it keeps its URL")
})

test("a new push hides the last build's fields until the new one is Ready", async () => {
  const h = setup({ configs: () => seeded, secret: () => "k", hookFetch: async () => answer(200, {}) })
  h.pr("opened", 12, sha(1))
  await h.run()
  h.fake.drain()
  await h.run()
  assert.match(h.comment(), /\/admin/)
  h.pr("synchronize", 12, sha(2))
  await h.run()
  assert.doesNotMatch(h.comment(), /\/admin/)
  h.fake.drain()
  await h.run()
  assert.match(h.comment(), /\/admin/)
})

test("a hook whose secret header is not set fails without a request", async () => {
  let called = false
  const h = setup({
    configs: () => seeded,
    hookFetch: async () => {
      called = true
      return answer(200, {})
    },
  })
  h.pr("opened", 12, sha(1))
  await h.run()
  h.fake.drain()
  await h.run()
  assert.equal(called, false)
  assert.match(h.comment(), /Ready, hook failed/)
  assert.match(JSON.stringify(h.gh.check("web", sha(1))), /SEED_KEY is not set/)
})
