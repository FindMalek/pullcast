import assert from "node:assert/strict"
import { test } from "node:test"
import { escapeText } from "../../src/comment/escape.ts"
import type { Resolver, SafeFetchOptions, SafeFetchResponse } from "../../src/net/safe-fetch.ts"
import { runHook } from "../../src/orchestrator/hooks.ts"
import type { PreviewConfig } from "../../src/orchestrator/index.ts"
import { config, pullRequest, repository, setup, sha } from "./harness.ts"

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
  const resolve: Resolver = async () => [{ address: "10.0.0.7", family: 4 }]
  const h = setup({
    configs: () => seeded,
    secret: (repo, name) => (repo === repository.id && name === "SEED_KEY" ? "seed-secret" : undefined),
    probeOptions: { allowedCidrs: ["10.0.0.0/8"], resolve, ca: "operator-ca" },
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
  assert.equal(call.resolve, resolve, "and so do the operator's resolver")
  assert.equal(call.ca, "operator-ca", "and CA")
  assert.ok(call.signal instanceof AbortSignal, "the job's abort signal cancels the hook")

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

const storedFields = (h: ReturnType<typeof setup>): [string, string][] => {
  const { fields } = h.db.prepare("SELECT fields FROM preview_apps WHERE app = 'web'").get() as { fields: string }
  return (JSON.parse(fields) as { label: string; value: string }[]).map((f) => [f.label, f.value])
}

async function readyWith(response: SafeFetchResponse | (() => SafeFetchResponse)) {
  const h = setup({
    configs: () => seeded,
    secret: () => "seed-secret",
    hookFetch: async () => (typeof response === "function" ? response() : response),
  })
  h.pr("opened", 12, sha(1))
  await h.run()
  h.fake.drain()
  await h.run()
  return h
}

test("a secret header the hook echoes back is redacted before it reaches a field", async () => {
  const h = await readyWith(answer(200, { email: "seed-secret", password: "x" }))
  assert.ok(!h.comment().includes("seed-secret"), "not in the comment or its embedded state")
  assert.deepEqual(storedFields(h)[1], ["Login", "[secret]"])
})

test("a hook value longer than a field holds is clipped before it is stored", async () => {
  const h = await readyWith(answer(200, { email: "a".repeat(500) }))
  assert.equal(storedFields(h)[1]?.[1], "a".repeat(200))
})

test("fields that read a failed hook are left out instead of shown empty", async () => {
  const h = await readyWith(answer(500, "boom"))
  assert.deepEqual(
    storedFields(h).map(([label]) => label),
    ["Admin"],
  )
})

test("a 3xx or 4xx answer fails the hook", async () => {
  for (const status of [302, 404]) {
    const h = await readyWith(answer(status, { email: "dev@acme.test" }))
    assert.match(h.comment(), /Ready, hook failed/, String(status))
    assert.match(JSON.stringify(h.gh.check("web", sha(1))), new RegExp(`afterDeploy answered ${status}`))
  }
})

test("redelivering the webhook of a build whose hook failed builds it again", async () => {
  let calls = 0
  const h = await readyWith(() => answer(++calls === 1 ? 500 : 200, {}))
  assert.match(h.comment(), /Ready, hook failed/)
  h.pr("opened", 12, sha(1))
  await h.run()
  h.fake.drain()
  await h.run()
  assert.equal(h.fake.deploys.length, 2)
  assert.match(h.comment(), /\| web \| Ready \|/)
})

test("an approved fork build warns that its hooks get the base config's secret headers", async () => {
  const h = setup({ configs: () => seeded, secret: () => "seed-secret", hookFetch: async () => answer(200, {}) })
  h.pr("opened", 12, sha(1), { fork: true })
  await h.run()
  h.gh.permissions.set("maintainer", "write")
  h.gh.pulls.set(12, pullRequest(12, sha(1), { fork: true }))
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
  assert.match(JSON.stringify(h.gh.check("web", sha(1))), /hook secret headers/)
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

test("redaction covers nested and numeric echoes, longest secret first, and skips secrets under 4 characters", async () => {
  const secrets: Record<string, string> = { A: "abcd", B: "abcdefgh", N: "12345", Q: 'q"uote', S: "xyz" }
  const ran = await runHook(
    "afterDeploy",
    {
      method: "POST",
      path: "/seed",
      headers: Object.fromEntries(Object.keys(secrets).map((name) => [`x-${name}`, { kind: "secret" as const, name }])),
    },
    { url: "https://web.preview.test", pr: 1, sha: sha(1), branch: "main", apps: {} },
    {
      secret: (name) => secrets[name],
      fetch: async () =>
        answer(200, { nested: { deep: ["abcdefgh", 'q"uote'] }, num: 12345, long: "abcdefgh", short: "xyz" }),
    },
  )
  assert.ok(ran.ok)
  assert.deepEqual(ran.response, {
    nested: '{"deep":["[secret]","[secret]"]}',
    num: "[secret]",
    long: "[secret]",
    short: "xyz",
  })
})

test("a fork build without hook secret headers gets the plain fork warning", async () => {
  const h = setup()
  h.pr("opened", 12, sha(1), { fork: true })
  await h.run()
  h.gh.permissions.set("maintainer", "write")
  h.gh.pulls.set(12, pullRequest(12, sha(1), { fork: true }))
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
  const check = JSON.stringify(h.gh.check("web", sha(1)))
  assert.match(check, /approved fork commit/)
  assert.doesNotMatch(check, /hook secret headers/)
})

for (const [kind, warned] of [
  ["plain", false],
  ["secret", true],
] as const) {
  test(`a fork build whose hook has only a ${kind} header ${warned ? "names" : "doesn't name"} hook secret headers`, async () => {
    const value =
      kind === "secret" ? { kind: "secret" as const, name: "SEED_KEY" } : { kind: "plain" as const, template: "{{pr}}" }
    const only: PreviewConfig = {
      ...config,
      apps: {
        web: {
          ...seeded.apps.web!,
          hooks: { afterDeploy: { method: "POST", path: "/seed", headers: { "x-a": value } } },
        },
      },
    }
    const h = setup({ configs: () => only, secret: () => "seed-secret", hookFetch: async () => answer(200, {}) })
    h.pr("opened", 12, sha(1), { fork: true })
    await h.run()
    h.gh.permissions.set("maintainer", "write")
    h.gh.pulls.set(12, pullRequest(12, sha(1), { fork: true }))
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
    const check = JSON.stringify(h.gh.check("web", sha(1)))
    assert.match(check, /approved fork commit/)
    assert.equal(/hook secret headers/.test(check), warned)
  })
}
