import assert from "node:assert/strict"
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { test } from "node:test"
import { toAppSpec } from "../../src/config/app-spec.ts"
import { definePreview } from "../../src/config/define.ts"
import { type ConfigValue, evaluateConfig, FunctionMarker, PluginCall } from "../../src/config/evaluate.ts"
import { appUrls, templateApps } from "../../src/config/index.ts"
import { ConfigFetchError, createConfigLoader } from "../../src/config/loader.ts"
import { ConfigSchemaError, type PreviewConfig, validateConfig } from "../../src/config/schema.ts"
import { renderTemplate } from "../../src/config/template.ts"
import { GitHubNotFoundError } from "../../src/github/errors.ts"
import { definePreview as fromPackage } from "../../src/index.ts"
import { qr, screenshot } from "../../src/plugins/index.ts"

const DOCS = join(import.meta.dirname, "../../../../apps/docs/content/docs")
/** Pages whose `ts` blocks are not config examples. */
const NON_CONFIG_TS = new Set(["providers/index"])
const FENCE_LANGUAGES = new Set(["ts", "bash", "yaml", "json", "text"])
const PAGES = readdirSync(DOCS, { recursive: true })
  .map(String)
  .filter((f) => f.endsWith(".mdx"))
  .map((f) => f.slice(0, -".mdx".length))
  .sort()

type Obj = { [key: string]: ConfigValue }
const app = (extra: Obj = {}): Obj => ({ build: { dockerfile: "Dockerfile" }, port: 3000, ...extra })
const config = (apps: Obj, extra: Obj = {}): Obj => ({ provider: "the-keep", apps, ...extra })

function issues(value: ConfigValue): Array<[string, string]> {
  try {
    validateConfig(value)
  } catch (error) {
    assert.ok(error instanceof ConfigSchemaError, String(error))
    return error.issues.map((i) => [i.path, i.message])
  }
  return []
}

interface Fence {
  info: string
  body: string
}

function fences(text: string): Fence[] {
  const out: Fence[] = []
  let open: { info: string; lines: string[] } | undefined
  for (const line of text.split("\n")) {
    const fence = /^\s*```(.*)$/.exec(line)
    if (!fence) open?.lines.push(line)
    else if (open) {
      out.push({ info: open.info, body: `${open.lines.join("\n")}\n` })
      open = undefined
    } else open = { info: fence[1]!.trim(), lines: [] }
  }
  assert.equal(open, undefined, "unclosed code fence")
  return out
}

function codeBlocks(file: string): string[] {
  const text = readFileSync(join(DOCS, `${file}.mdx`), "utf8")
  return fences(text)
    .filter((f) => f.info.split(/\s/)[0] === "ts")
    .map((f) => f.body)
}

const APP_KEYS = new Set([
  "build",
  "port",
  "health",
  "healthCheck",
  "memory",
  "dependsOn",
  "env",
  "hooks",
  "fields",
  "plugins",
  "protect",
])

/**
 * Docs show fragments (`apps: {...}`, `web: {...}`, `plugins: [...]`); each is read as data and placed in a full
 * config next to an `api` app, with a Dockerfile build and port filled in for an app that shows neither.
 */
async function docsConfig(block: string): Promise<ConfigValue> {
  if (block.includes("definePreview(")) return evaluateConfig(block)
  const lines = block.split("\n")
  const imports = lines.filter((l) => l.startsWith("import "))
  const body = lines.filter((l) => !l.startsWith("import ")).join("\n")
  const fragment = (await evaluateConfig(`${imports.join("\n")}\nexport default { ${body} }`)) as Obj
  if (fragment.apps) return config(fragment.apps as Obj)
  const keys = Object.keys(fragment)
  const apps: Obj = keys.every((k) => APP_KEYS.has(k))
    ? { web: app(fragment) }
    : Object.fromEntries(keys.map((k) => [k, app(fragment[k] as Obj)]))
  return config({ api: app(), ...apps })
}

const unknownFences = (text: string): string[] =>
  fences(text)
    .map((f) => f.info)
    .filter((info) => !FENCE_LANGUAGES.has(info.split(/\s/)[0]!))

test("every docs code fence names a known language", () => {
  assert.deepEqual(unknownFences("```typescript\na\n```\n```js\nb\n```\n```ts\nc\n```\n"), ["typescript", "js"])
  for (const page of PAGES) assert.deepEqual(unknownFences(readFileSync(join(DOCS, `${page}.mdx`), "utf8")), [], page)
})

test("every config example in the docs validates", async () => {
  const configPages = PAGES.filter((page) => !NON_CONFIG_TS.has(page))
  assert.ok(configPages.includes("plugins/index") && configPages.includes("apps"))
  const blocks = configPages.flatMap((file) => codeBlocks(file).map((block) => ({ file, block })))
  for (const { file, block } of blocks) {
    const value = await docsConfig(block)
    assert.doesNotThrow(() => validateConfig(value), `${file}.mdx:\n${block}`)
  }
  const spec = readFileSync(join(DOCS, "../../../../SPEC.md"), "utf8")
  const specBlocks = [...spec.matchAll(/```ts\n([\s\S]*?)```/g)].filter(([, b]) => b!.includes("definePreview("))
  for (const [, block] of specBlocks) {
    const value = await evaluateConfig(block!)
    assert.doesNotThrow(() => validateConfig(value), `SPEC.md:\n${block}`)
  }
  const ts = configPages.map((f) => readFileSync(join(DOCS, `${f}.mdx`), "utf8").split("```ts").length - 1)
  assert.equal(
    blocks.length,
    ts.reduce((a, b) => a + b, 0),
  )
  assert.equal(specBlocks.length, 1)
})

test("the configuration page example reads into the documented shape", async () => {
  const [block] = codeBlocks("configuration")
  const parsed = validateConfig(await evaluateConfig(block!))
  const web = parsed.apps.web!
  assert.deepEqual(web.env.NEXT_PUBLIC_API_URL, { kind: "plain", template: "{{apps.api.url}}" })
  assert.deepEqual(parsed.apps.api!.env.DATABASE_URL, { kind: "secret", name: "PREVIEW_DATABASE_URL", buildArg: false })
  assert.equal(parsed.apps.api!.memoryMb, 512)
  assert.deepEqual(web.dependsOn, ["api"])
  assert.deepEqual(web.plugins, [{ name: "qr", options: null }])
  assert.deepEqual(parsed.skip, { drafts: true, bots: true, paths: ["docs/**", "*.md"] })
})

test("errors name the exact path", () => {
  const cases: Array<[ConfigValue, string, RegExp]> = [
    [config({ web: app({ prot: true }) }), "apps.web.prot", /unknown key/],
    [config({ web: app({ port: 70000 }) }), "apps.web.port", /port number/],
    [config({ web: app({ build: { dockerfile: "../Dockerfile" } }) }), "apps.web.build.dockerfile", /inside the repo/],
    [config({ web: app({ build: { dockerfile: "D", static: "dist" } }) }), "apps.web.build", /exactly one/],
    [config({ web: app({ env: { API: "{{apps.nope.url}}" } }) }), "apps.web.env.API", /not in this config/],
    [
      config({ web: app({ fields: [{ label: "L", value: "{{hooks.beforeTeardown.x}}" }] }) }),
      "apps.web.fields[0].value",
      /not a known template/,
    ],
    [config({ web: app({ env: { API: "{{pr" } }) }), "apps.web.env.API", /malformed/],
    [config({ web: app({ env: { API: "{{hooks.afterDeploy.x}}" } }) }), "apps.web.env.API", /only available in fields/],
    [config({ web: app({ env: { K: { secret: "S", buildArgs: true } } }) }), "apps.web.env.K.buildArgs", /unknown key/],
    [
      config({ web: app({ fields: [{ label: "L", value: "{{hooks.afterDeploy.email}}" }] }) }),
      "apps.web.fields[0].value",
      /does not define/,
    ],
    [
      config({ web: app({ hooks: { afterDeploy: { request: "SEED /x" } } }) }),
      "apps.web.hooks.afterDeploy.request",
      /METHOD/,
    ],
    [config({ web: app({ hooks: { onDeploy: { request: "GET /" } } }) }), "apps.web.hooks.onDeploy", /unknown key/],
    [config({ web: app({ dependsOn: ["api"] }) }), "apps.web.dependsOn[0]", /not an app/],
    [config({ a: app({ dependsOn: ["b"] }), b: app({ dependsOn: ["a"] }) }), "apps.b.dependsOn", /cycle: a -> b -> a/],
    [config({ web: app({ memory: "lots" }) }), "apps.web.memory", /512m/],
    [config({ web: app({ health: "health" }) }), "apps.web.health", /a path/],
    [config({ web: app({ plugins: [new PluginCall("qr", { size: 2 })] }) }), "apps.web.plugins[0]", /no options/],
    [config({ web: app({ plugins: ["qr"] }) }), "apps.web.plugins[0]", /plugin call/],
    [config({ web: app({ plugins: [qr(), qr()] }) }), "apps.web.plugins[1]", /listed twice/],
    [config({ Web: app() }), "apps.Web", /lowercase/],
    [config({}), "apps", /at least one/],
    [{ apps: { web: app() } }, "provider", /must be a string/],
    [config({ web: app() }, { skip: { draft: true } }), "skip.draft", /unknown key/],
  ]
  for (const [value, path, message] of cases) {
    const found = issues(value)
    assert.ok(
      found.some(([p, m]) => p === path && message.test(m)),
      `expected ${path} ~ ${message}, got ${JSON.stringify(found)}`,
    )
  }
})

test("limits are enforced", () => {
  const many = Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`a${i}`, app()]))
  assert.ok(issues(config(many)).some(([p]) => p === "apps"))
  const fields = Array.from({ length: 21 }, () => ({ label: "L", value: "v" }))
  assert.ok(issues(config({ web: app({ fields }) })).some(([p]) => p === "apps.web.fields"))
})

test("templates never reach keys, and filled values are not expanded again", () => {
  assert.ok(issues(config({ web: app({ env: { "{{pr}}": "x" } }) })).some(([p]) => p === "apps.web.env.{{pr}}"))
  const header = { afterDeploy: { request: "POST /seed", headers: { "x-{{pr}}": "1" } } }
  assert.ok(
    issues(config({ web: app({ hooks: header }) })).some(([p]) => p === "apps.web.hooks.afterDeploy.headers.x-{{pr}}"),
  )
  assert.ok(issues(config({ "{{pr}}": app() })).length > 0)

  const parsed = validateConfig(config({ web: app({ env: { BRANCH: "{{branch}}", SHA: "{{shortSha}}" } }) }))
  const spec = toAppSpec({
    config: parsed.apps.web!,
    app: "web",
    instance: "abc123",
    repoId: 1,
    pr: 2,
    sha: "a".repeat(40),
    branch: "x}}{{sha}} Y=1",
    hosts: { web: "web-repo-pr2.preview.test" },
    secret: () => undefined,
  })
  assert.deepEqual(Object.keys(spec.env), ["BRANCH", "SHA"])
  assert.equal(spec.env.BRANCH!.value, "x}}{{sha}} Y=1")
  assert.equal(spec.env.SHA!.value, "aaaaaaa")
})

test("toAppSpec fills templates, resolves secrets and maps the build", () => {
  const parsed = validateConfig(
    config({
      api: app({ build: { railpack: { package: "api", startCmd: "node dist/main.js" } }, health: false }),
      web: app({
        dependsOn: ["api"],
        env: { API: "{{apps.api.url}}/v1", TOKEN: { secret: "T" }, KEY: { secret: "K", buildArg: true } },
        health: "/health",
        healthCheck: { command: "true" },
        memory: "1g",
      }),
    }),
  )
  const base = {
    instance: "abc123",
    repoId: 1,
    pr: 2,
    sha: "b".repeat(40),
    branch: "main",
    hosts: { web: "web.preview.test", api: "api.preview.test" },
    secret: (name: string) => ({ T: "t0k", K: "k3y" })[name],
  }
  const web = toAppSpec({ ...base, app: "web", config: parsed.apps.web! })
  assert.deepEqual(web.env, {
    API: { value: "https://api.preview.test/v1", buildArg: true },
    TOKEN: { value: "t0k", buildArg: false },
    KEY: { value: "k3y", buildArg: true },
  })
  assert.equal(web.memoryMb, 1024)
  assert.equal(web.health, "/health")
  assert.equal(web.healthCheck, "true")
  const api = toAppSpec({ ...base, app: "api", config: parsed.apps.api! })
  assert.deepEqual(api.build, { kind: "railpack", package: "api", startCmd: "node dist/main.js" })
  assert.equal(api.health, undefined)
  assert.throws(
    () => toAppSpec({ ...base, app: "web", config: parsed.apps.web!, secret: () => undefined }),
    /secret T is not set/,
  )
})

test("static builds serve on port 80 unless told otherwise", () => {
  const parsed = validateConfig(config({ docs: { build: { static: "apps/docs/out" } } }))
  assert.equal(parsed.apps.docs!.port, 80)
})

test("function fields are kept for the Action, never run", () => {
  const parsed = validateConfig(config({ web: app({ fields: [new FunctionMarker("async () => []", 9)] }) }))
  assert.deepEqual(parsed.apps.web!.fields, [{ kind: "action", line: 9 }])
})

test("definePreview is the identity and is exported from the package", () => {
  const input = { provider: "p", apps: { web: { build: { dockerfile: "Dockerfile" }, port: 3000 } } }
  assert.equal(definePreview(input), input)
  assert.equal(fromPackage, definePreview)
})

test("the loader reads the config at a sha, and a repo without one gets null", async () => {
  const source = 'export default { provider: "p", apps: { web: { build: { dockerfile: "Dockerfile" }, port: 3000 } } }'
  const paths: string[] = []
  const loader = (body: unknown) =>
    createConfigLoader({
      github: () => ({
        appId: 1,
        request: async <T>(_method: string, path: string) => {
          paths.push(path)
          if (body instanceof Error) throw body
          return body as T
        },
        paginate: async () => [],
      }),
    })
  const repo = { owner: "o", name: "r", installationId: 1 }
  const signal = new AbortController().signal
  const file = {
    type: "file",
    encoding: "base64",
    size: source.length,
    content: Buffer.from(source).toString("base64"),
  }
  const loaded = (await loader(file).load(repo, "c".repeat(40), signal)) as PreviewConfig
  assert.equal(loaded.apps.web!.port, 3000)
  assert.equal(paths[0], `/repos/o/r/contents/pullcast.config.ts?ref=${"c".repeat(40)}`)
  await assert.rejects(loader([]).load(repo, "c".repeat(40), signal), /not a file/)
})

test("pages skipped by the example check exist and hold only non-config ts", () => {
  for (const page of NON_CONFIG_TS) {
    assert.ok(PAGES.includes(page), page)
    for (const block of codeBlocks(page)) assert.ok(!/\b(apps|definePreview)\b/.test(block), `${page}.mdx`)
  }
})

test("a config full of unclosed placeholders validates in linear time", () => {
  const s = `{{${" ".repeat(4090)}`
  const env = Object.fromEntries(Array.from({ length: 85 }, (_, i) => [`E${i}`, s]))
  const apps = Object.fromEntries(Array.from({ length: 3 }, (_, a) => [`a${a}`, app({ env })]))
  const start = performance.now()
  const found = issues(config(apps))
  assert.ok(performance.now() - start < 500, `took ${performance.now() - start} ms`)
  assert.equal(found.length, 255)
})

test("hook, health and screenshot paths stay on the app's own host", () => {
  const hook = (request: string) => app({ hooks: { afterDeploy: { request } } })
  for (const request of [
    "POST //evil.com/x",
    "GET /\\evil.com",
    "GET //web-r-pr1.p.test:3000/api/x",
    "GET /\u0001x",
    "GET /a\\b",
    "GET /a@b:2375",
    "POST /seed/%{{branch}}",
    "POST /seed/%2{{branch}}",
    "POST /seed?x=%{{pr}}",
    "POST /a{b",
    "POST /a}b",
  ]) {
    assert.ok(
      issues(config({ web: hook(request) })).some(([p]) => p === "apps.web.hooks.afterDeploy.request"),
      request,
    )
  }
  for (const request of [
    "POST /api/dev/seed",
    "GET /",
    "POST /seed/{{pr}}?sha={{sha}}&x=1",
    "DELETE /a%20b",
    "POST /seed%2F{{branch}}",
  ]) {
    assert.deepEqual(issues(config({ web: hook(request) })), [], request)
  }
  for (const health of ["//evil.com", "/\\evil", "/health?x=1"])
    assert.ok(
      issues(config({ web: app({ health }) })).some(([p]) => p === "apps.web.health"),
      health,
    )
  const shot = new PluginCall("screenshot", { paths: ["/", "//evil.com"] })
  assert.ok(
    issues(config({ web: app({ plugins: [shot] }) })).some(([p]) => p === "apps.web.plugins[0].options.paths[1]"),
  )
})

test("schema errors stay short when keys are huge", () => {
  const huge = Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`${i}${"k".repeat(24_000)}`, 1]))
  try {
    validateConfig(config({ web: app(huge) }))
    assert.fail("expected an error")
  } catch (error) {
    assert.ok(error instanceof ConfigSchemaError)
    assert.ok(error.message.length <= 4200, `message is ${error.message.length} characters`)
    for (const issue of error.issues) assert.ok(issue.path.length <= 503 && issue.message.length <= 503)
  }
})

test("stray braces around a placeholder are rejected", () => {
  // biome-ignore lint/suspicious/noTemplateCurlyInString: Dokploy's literal ${{...}} syntax
  for (const value of ["{{{pr}}}", "${{{branch}}}", "{{pr}}}", "{{{pr}}"])
    assert.ok(issues(config({ web: app({ env: { A: value } }) })).length > 0, value)
  assert.ok(issues(config({ web: app({ env: { A: '{"a":{{pr}}}' } }) })).some(([, m]) => m.includes('{"a": {{pr}} }')))
  for (const value of ['{"a":"{{pr}}"}', "{ {{pr}} }", "{{ pr }}"])
    assert.deepEqual(issues(config({ web: app({ env: { A: value } }) })), [], value)
})

test("hook headers keep odd names, refuse duplicates and proxy headers", () => {
  const hooks = (headers: Obj) => ({ hooks: { afterDeploy: { request: "POST /seed", headers } } })
  const parsed = validateConfig(config({ web: app(hooks({ "X-Seed": { secret: "S" }, Authorization: "x" })) }))
  const headers = parsed.apps.web!.hooks.afterDeploy!.headers
  assert.deepEqual(Object.keys(headers), ["x-seed", "authorization"])
  assert.equal(Object.getPrototypeOf(headers), null)
  for (const name of ["__PROTO__", "constructor", "Prototype"])
    assert.ok(
      issues(config({ web: app(hooks({ [name]: "1" })) })).some(
        ([p]) => p === `apps.web.hooks.afterDeploy.headers.${name}`,
      ),
      name,
    )
  assert.ok(issues(config({ web: app(hooks({ "X-A": "1", "x-a": "2" })) })).some(([, m]) => /twice/.test(m)))
  const refused = ["Upgrade", "Cookie", "X-Forwarded-For", "Forwarded", "Proxy-Authorization", "TE", "Expect"]
  refused.push("Content-Length", "Transfer-Encoding", "Connection", "Trailer")
  for (const name of refused) assert.ok(issues(config({ web: app(hooks({ [name]: "1" })) })).length > 0, name)
})

test("commands take no templates", () => {
  const cases: Array<[Obj, string]> = [
    [{ healthCheck: { command: "curl {{url}}" } }, "apps.web.healthCheck.command"],
    // biome-ignore lint/suspicious/noTemplateCurlyInString: Dokploy's literal ${{...}} syntax
    [{ build: { railpack: { buildCmd: "echo ${{project.X}}" } } }, "apps.web.build.railpack.buildCmd"],
    [{ build: { railpack: { startCmd: "node {{pr}}" } } }, "apps.web.build.railpack.startCmd"],
  ]
  for (const [extra, path] of cases)
    assert.ok(
      issues(config({ web: app(extra) })).some(([p]) => p === path),
      path,
    )
})

test("renderTemplate reads only own hook keys, escapes line breaks in hook values and refuses others", () => {
  const ctx = {
    url: "https://w",
    pr: 1,
    sha: "a".repeat(40),
    branch: "main",
    apps: {},
    hooks: { afterDeploy: { email: "e@x" } },
  }
  assert.equal(renderTemplate("{{hooks.afterDeploy.constructor}}", ctx), "")
  assert.equal(renderTemplate("{{hooks.afterDeploy.email}}", ctx), "e@x")
  assert.throws(() => renderTemplate("{{branch}}", { ...ctx, branch: "a\nb" }), /line break/)
  const hooks = { afterDeploy: { x: "a\r\nb\0" } }
  assert.equal(renderTemplate("{{hooks.afterDeploy.x}}", { ...ctx, hooks }), "a\\r\\nb\\0")
})

test("the loader returns null only for a missing config file, not other not-found answers", async () => {
  const sha = "c".repeat(40)
  const contents = `/repos/o/r/contents/pullcast.config.ts?ref=${sha}`
  const load = (error: Error) =>
    createConfigLoader({
      github: () => ({
        appId: 1,
        request: async () => {
          throw error
        },
        paginate: async () => [],
      }),
    }).load({ owner: "o", name: "r", installationId: 1 }, sha, new AbortController().signal)
  assert.equal(await load(new GitHubNotFoundError(404, "GET", contents, "Not Found")), null)
  await assert.rejects(load(new GitHubNotFoundError(404, "GET", contents, "Branch: Not Found")), ConfigFetchError)
  await assert.rejects(
    load(new GitHubNotFoundError(404, "GET", contents, "No commit found for the ref")),
    ConfigFetchError,
  )
  await assert.rejects(load(new GitHubNotFoundError(410, "GET", contents, "Not Found")), ConfigFetchError)
  const exchange = new GitHubNotFoundError(404, "POST", "/app/installations/1/access_tokens", "Not Found")
  await assert.rejects(load(exchange), (e: unknown) => e === exchange)
})

test("app urls work for any app in the config, without dependsOn", () => {
  const parsed = validateConfig(
    config({
      api: app({ env: { CORS_ORIGIN: "{{apps.web.url}}" } }),
      web: app({
        env: { API: "{{apps.api.url}}" },
        hooks: { afterDeploy: { request: "POST /x", headers: { a: "{{apps.api.url}}" } } },
      }),
    }),
  )
  const base = {
    instance: "abc123",
    repoId: 1,
    pr: 2,
    sha: "b".repeat(40),
    branch: "main",
    hosts: { web: "web.preview.test", api: "api.preview.test" },
    secret: () => undefined,
  }
  assert.equal(
    toAppSpec({ ...base, app: "api", config: parsed.apps.api! }).env.CORS_ORIGIN!.value,
    "https://web.preview.test",
  )
  assert.equal(toAppSpec({ ...base, app: "web", config: parsed.apps.web! }).env.API!.value, "https://api.preview.test")
  assert.throws(
    () => toAppSpec({ ...base, app: "web", config: parsed.apps.web!, hosts: { web: "web.preview.test" } }),
    (e: unknown) => e instanceof ConfigSchemaError && e.issues[0]!.path === "apps.web.env.API",
  )
})

test("an app named constructor needs its own host, not Object's", () => {
  const parsed = validateConfig(config({ constructor: app(), a: app({ env: { API: "{{apps.constructor.url}}" } }) }))
  assert.throws(
    () => appUrls({ config: parsed.apps.a!, app: "a", hosts: { a: "a.test" } }),
    (e: unknown) => e instanceof ConfigSchemaError && e.issues[0]!.path === "apps.a.env.API",
  )
  assert.deepEqual(appUrls({ config: parsed.apps.a!, app: "a", hosts: { a: "a.test", constructor: "c.test" } }), {
    constructor: "https://c.test",
  })
})

test("hosts are collected for apps named in hook paths, hook headers and field values", () => {
  assert.deepEqual(templateApps("{{ apps.b.url }}/x {{apps.c.url}} {{apps.b.url}}"), ["b", "c"])
  const parsed = validateConfig(
    config({
      b: app(),
      c: app(),
      d: app(),
      a: app({
        hooks: {
          afterDeploy: {
            request: "POST /seed",
            headers: { "x-seed-key": { secret: "SEED_KEY" }, "x-origin": "{{ apps.b.url }}" },
          },
          beforeTeardown: { request: "DELETE /{{apps.c.url}}" },
        },
        fields: [new FunctionMarker("() => []", 1), { label: "D", value: "{{apps.d.url}}/admin" }],
      }),
    }),
  )
  const hosts = { a: "a.test", b: "b.test", c: "c.test", d: "d.test" }
  assert.deepEqual(appUrls({ config: parsed.apps.a!, app: "a", hosts }), {
    b: "https://b.test",
    c: "https://c.test",
    d: "https://d.test",
  })
  const missing: Array<[string, string]> = [
    ["b", "apps.a.hooks.afterDeploy.headers.x-origin"],
    ["c", "apps.a.hooks.beforeTeardown.request"],
    ["d", "apps.a.fields[1].value"],
  ]
  for (const [gone, path] of missing) {
    const { [gone as "b"]: _, ...rest } = hosts
    assert.throws(
      () =>
        toAppSpec({
          config: parsed.apps.a!,
          app: "a",
          instance: "abc123",
          repoId: 1,
          pr: 2,
          sha: "b".repeat(40),
          branch: "main",
          hosts: rest,
          secret: () => undefined,
        }),
      (e: unknown) => e instanceof ConfigSchemaError && e.issues[0]!.path === path,
      path,
    )
  }
})

test("field values are capped at 200 characters", () => {
  const field = (value: string) => config({ web: app({ fields: [{ label: "L", value }] }) })
  assert.deepEqual(issues(field("v".repeat(200))), [])
  assert.ok(issues(field("v".repeat(201))).some(([p]) => p === "apps.web.fields[0].value"))
})

test("plugins: factories return plugin calls, planned ones are rejected", () => {
  assert.deepEqual(qr(), new PluginCall("qr", null))
  assert.deepEqual(screenshot({ paths: ["/"] }), new PluginCall("screenshot", { paths: ["/"] }))
  for (const name of ["lighthouse", "bundleSize"])
    assert.ok(
      issues(config({ web: app({ plugins: [new PluginCall(name, null)] }) })).some(([, m]) => /planned/.test(m)),
    )
})

test("env takes empty strings and explains wrong types", () => {
  assert.deepEqual(validateConfig(config({ web: app({ env: { FOO: "" } }) })).apps.web!.env.FOO, {
    kind: "plain",
    template: "",
  })
  assert.ok(issues(config({ web: app({ env: { FOO: 1 } }) })).some(([, m]) => /string or \{ secret \}/.test(m)))
})

test("definePreview rejects shapes the schema refuses", () => {
  const base = { build: { dockerfile: "D" }, port: 1 }
  // @ts-expect-error memory needs a whole number
  definePreview({ provider: "p", apps: { web: { ...base, memory: "1.5g" } } })
  // @ts-expect-error health is a path
  definePreview({ provider: "p", apps: { web: { ...base, health: "health" } } })
  // @ts-expect-error a request is "<METHOD> /path"
  definePreview({ provider: "p", apps: { web: { ...base, hooks: { afterDeploy: { request: "seed" } } } } })
  // @ts-expect-error port is required unless the build is static
  definePreview({ provider: "p", apps: { web: { build: { dockerfile: "D" } } } })
  definePreview({ provider: "p", apps: { web: { build: { static: "out" } } } })
})

test("toAppSpec checks the config is the app's and that hosts exist", () => {
  const parsed = validateConfig(config({ api: app(), web: app({ dependsOn: ["api"] }) }))
  const base = {
    instance: "abc123",
    repoId: 1,
    pr: 2,
    sha: "b".repeat(40),
    branch: "main",
    hosts: { web: "web.preview.test", api: "api.preview.test" },
    secret: () => undefined,
  }
  assert.throws(() => toAppSpec({ ...base, app: "web", config: parsed.apps.api! }), /not the config of app web/)
  assert.throws(() => toAppSpec({ ...base, app: "web", config: parsed.apps.web!, hosts: {} }), ConfigSchemaError)
  const spec = toAppSpec({ ...base, app: "web", config: parsed.apps.web!, hosts: { web: "web.preview.test" } })
  assert.equal(spec.host, "web.preview.test")
})
