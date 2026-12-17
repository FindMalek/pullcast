import assert from "node:assert/strict"
import { test } from "node:test"
import { ConfigError, evaluateConfig } from "../../src/config/evaluate.ts"

const header = `import { definePreview } from "pullcast"\nimport { qr } from "pullcast/plugins"\n`

test("evaluates the spec's example config as data and keeps functions unrun", () => {
  globalThis.__pullcastRan = false
  const config = evaluateConfig(`${header}
const port = 3000
export default definePreview({
  provider: "the-keep",
  apps: {
    web: {
      build: { dockerfile: "apps/web/Dockerfile" },
      port,
      env: { NEXT_PUBLIC_API_URL: "{{apps.api.url}}", NEG: -1 } as const,
      fields: [
        { label: "Admin", value: \`{{url}}/admin\` },
        async (ctx: unknown) => { globalThis.__pullcastRan = true; return [] },
      ],
      plugins: [qr()],
    },
  },
} satisfies object)
`)
  const web = (config as any).apps.web
  assert.equal(web.port, 3000)
  assert.equal(web.env.NEG, -1)
  assert.equal(web.fields[0].value, "{{url}}/admin")
  assert.equal(web.fields[1].kind, "function")
  assert.match(web.fields[1].source, /__pullcastRan = true/)
  assert.deepEqual(web.plugins[0], { kind: "plugin", name: "qr", options: null })
  assert.equal(globalThis.__pullcastRan, false)
})

const hostile: Record<string, string> = {
  "computed key": `export default { ["a" + "b"]: 1 }`,
  getter: `export default { get port() { return 1 } }`,
  "__proto__ key": `export default { __proto__: { polluted: true } }`,
  "quoted __proto__ key": `export default { "__proto__": { polluted: true } }`,
  "constructor key": `export default { constructor: 1 }`,
  "object spread": `const base = { a: 1 }\nexport default { ...base }`,
  "array spread": `const xs = [1]\nexport default [...xs]`,
  "local import": `import { apps } from "./apps"\nexport default { apps }`,
  "node import": `import { readFileSync } from "node:fs"\nexport default { x: readFileSync }`,
  "dynamic import": `export default { x: import("node:fs") }`,
  "process.env": `export default { token: process.env.GITHUB_TOKEN }`,
  "member access": `const a = { b: 1 }\nexport default { x: a.b }`,
  "template substitution": "const s = 'x'\nexport default { x: `${s}` }",
  "call of a non-import": `export default { x: fetch("https://evil.example") }`,
  "Object.fromEntries": `export default Object.fromEntries([["a", 1]])`,
  "unknown pullcast export": `import { exec } from "pullcast"\nexport default exec("rm -rf /")`,
  "default import": `import pullcast from "pullcast"\nexport default pullcast`,
  "let binding": `let x = 1\nexport default { x }`,
  "top-level side effect": `console.log("hi")\nexport default {}`,
  class: `export default class X {}`,
  regex: `export default { x: /a/ }`,
  "new expression": `export default { x: new Date() }`,
  "tagged template": "export default { x: String.raw`a` }",
  "duplicate key": `export default { a: 1, a: 2 }`,
  "no default export": `const a = 1`,
  "two default exports": `export default {}\nexport default {}`,
  "deep nesting": `export default ${"[".repeat(40)}${"]".repeat(40)}`,
  "huge array": `export default [${Array(1001).fill(0).join(",")}]`,
  "oversized source": `export default "${"a".repeat(300 * 1024)}"`,
  "invalid syntax": `export default {`,
}

for (const [name, source] of Object.entries(hostile)) {
  test(`rejects ${name}`, () => {
    assert.throws(() => evaluateConfig(source), ConfigError)
  })
}

test("errors name the path and line", () => {
  try {
    evaluateConfig(`export default {\n  apps: {\n    web: { port: process.env.PORT },\n  },\n}`)
    assert.fail("expected an error")
  } catch (error) {
    assert.ok(error instanceof ConfigError)
    assert.equal(error.path, "apps.web.port")
    assert.equal(error.line, 3)
  }
})

test("the evaluated object has no prototype tricks", () => {
  const config = evaluateConfig(`export default { toString: "x", hasOwnProperty: 1 }`) as Record<string, unknown>
  assert.equal(config.toString, "x")
  assert.equal(({} as Record<string, unknown>).polluted, undefined)
})

declare global {
  var __pullcastRan: boolean
}
