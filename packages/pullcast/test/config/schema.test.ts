import assert from "node:assert/strict"
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { test } from "node:test"
import { toAppSpec } from "../../src/config/app-spec.ts"
import { definePreview } from "../../src/config/define.ts"
import { type ConfigValue, evaluateConfig, FunctionMarker, PluginCall } from "../../src/config/evaluate.ts"
import { createConfigLoader } from "../../src/config/loader.ts"
import { ConfigSchemaError, type PreviewConfig, validateConfig } from "../../src/config/schema.ts"
import { GitHubNotFoundError } from "../../src/github/errors.ts"
import { definePreview as fromPackage } from "../../src/index.ts"

const DOCS = join(import.meta.dirname, "../../../../apps/docs/content/docs")
const CONFIG_DOCS = ["apps", "configuration", "env-and-secrets", "fields", "hooks", "quickstart", "plugins/index"]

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

function codeBlocks(file: string): string[] {
  const text = readFileSync(join(DOCS, `${file}.mdx`), "utf8")
  return [...text.matchAll(/```ts[^\n]*\n([\s\S]*?)```/g)].map((m) => m[1]!)
}

const APP_KEYS = new Set(["build", "port", "env", "fields", "hooks", "plugins", "health", "memory", "dependsOn"])

/** Docs show fragments (`apps: {...}`, `env: {...}`, `web: {...}`); each is read as data and placed in a full config. */
async function docsConfig(block: string): Promise<ConfigValue> {
  if (block.includes("definePreview(")) return evaluateConfig(block)
  const lines = block.split("\n")
  const imports = lines.filter((l) => l.startsWith("import "))
  const body = lines.filter((l) => !l.startsWith("import ")).join("\n")
  const fragment = (await evaluateConfig(`${imports.join("\n")}\nexport default { ${body} }`)) as Obj
  if (fragment.apps) return config(fragment.apps as Obj)
  const keys = Object.keys(fragment)
  // A fragment that reads hook output but shows no hooks (fields.mdx) stands for an app that defines them.
  const withHooks = (o: Obj): Obj =>
    app({
      ...(JSON.stringify(o).includes("{{hooks.") ? { hooks: { afterDeploy: { request: "POST /seed" } } } : {}),
      ...o,
    })
  const apps: Obj = keys.every((k) => APP_KEYS.has(k))
    ? { web: withHooks(fragment) }
    : Object.fromEntries(keys.map((k) => [k, withHooks(fragment[k] as Obj)]))
  return config({ api: app(), ...apps })
}

test("every config example in the docs validates", async () => {
  let checked = 0
  for (const file of CONFIG_DOCS) {
    for (const block of codeBlocks(file)) {
      const value = await docsConfig(block)
      assert.doesNotThrow(() => validateConfig(value), `${file}.mdx:\n${block}`)
      checked += 1
    }
  }
  const spec = readFileSync(join(DOCS, "../../../../SPEC.md"), "utf8")
  for (const [, block] of spec.matchAll(/```ts\n([\s\S]*?)```/g)) {
    if (!block!.includes("definePreview(")) continue
    const value = await evaluateConfig(block!)
    assert.doesNotThrow(() => validateConfig(value), `SPEC.md:\n${block}`)
    checked += 1
  }
  assert.ok(checked >= 8, `only ${checked} examples found`)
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
    [config({ web: app({ env: { API: "{{apps.nope.url}}" } }) }), "apps.web.env.API", /not in the config/],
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
  assert.equal(
    await loader(new GitHubNotFoundError(404, "GET", "/x", "Not Found")).load(repo, "c".repeat(40), signal),
    null,
  )
  await assert.rejects(loader([]).load(repo, "c".repeat(40), signal), /not a file/)
})

test("docs pages listed for the example check exist", () => {
  const files = readdirSync(DOCS, { recursive: true }).map(String)
  for (const f of CONFIG_DOCS) assert.ok(files.includes(`${f}.mdx`), f)
})
