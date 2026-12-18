import assert from "node:assert/strict"
import { test } from "node:test"
import {
  checkContentLength,
  LIMITS,
  parseActionResultsJson,
  parseActionResultsRequest,
} from "../../src/action-contract/index.ts"

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]).toString("base64")

function body(apps: Record<string, unknown> = {}) {
  return {
    version: 1,
    repo: { id: 42, fullName: "octo/site" },
    pr: 7,
    sha: "a".repeat(40),
    apps: {
      web: {
        fields: [{ label: "Bundle", value: "120 kB" }],
        plugins: [
          {
            plugin: "screenshot",
            items: [{ label: "home", path: "/", image: { contentType: "image/png", base64: PNG } }],
          },
        ],
      },
      ...apps,
    },
  }
}

function invalid(input: unknown, message: RegExp) {
  assert.throws(() => parseActionResultsRequest(input), { code: "invalid_request", message })
}

test("accepts a well-formed request", () => {
  assert.deepEqual(JSON.parse(JSON.stringify(parseActionResultsRequest(body()))), body())
})

test("keeps app names like constructor off Object.prototype", () => {
  const parsed = parseActionResultsRequest(body({ constructor: { fields: [], plugins: [] } }))
  assert.equal(parsed.apps.toString, undefined)
})

test("rejects unknown keys at any depth", () => {
  invalid({ ...body(), extra: 1 }, /unknown key "extra"/)
  invalid(body({ api: { fields: [{ label: "a", value: "b", html: "<b>" }], plugins: [] } }), /unknown key "html"/)
})

test("rejects app names that are not slugs, including __proto__", () => {
  invalid(
    JSON.parse(
      `{"version":1,"repo":{"id":1,"fullName":"o/r"},"pr":1,"sha":"${"a".repeat(40)}","apps":{"__proto__":{"fields":[],"plugins":[]}}}`,
    ),
    /invalid format/,
  )
  invalid(body({ "../x": { fields: [], plugins: [] } }), /invalid format/)
})

test("caps fields per app and value length", () => {
  const many = Array.from({ length: LIMITS.fieldsPerApp + 1 }, () => ({ label: "a", value: "b" }))
  invalid(body({ api: { fields: many, plugins: [] } }), /at most 20 entries/)
  invalid(body({ api: { fields: [{ label: "a", value: "x".repeat(201) }], plugins: [] } }), /at most 200 characters/)
})

test("rejects a short or uppercase sha and a non-integer pr", () => {
  invalid({ ...body(), sha: "A".repeat(40) }, /body.sha/)
  invalid({ ...body(), pr: 1.5 }, /body.pr/)
})

test("rejects protocol-relative and absolute plugin paths", () => {
  for (const path of ["//evil.example", "/\\evil.example/x", "https://evil.example/", "/a b"]) {
    invalid(body({ api: { fields: [], plugins: [{ plugin: "screenshot", items: [{ label: "x", path }] }] } }), /path/)
  }
})

test("rejects an image whose bytes do not match its content type", () => {
  const html = Buffer.from("<html><script>").toString("base64")
  const item = { label: "x", image: { contentType: "image/png", base64: html } }
  invalid(body({ api: { fields: [], plugins: [{ plugin: "screenshot", items: [item] }] } }), /not image\/png/)
})

test("rejects huge invalid base64 with a contract error, not a crash", () => {
  const item = { label: "x", image: { contentType: "image/png", base64: `${"A".repeat(5e6)}!` } }
  invalid(body({ api: { fields: [], plugins: [{ plugin: "screenshot", items: [item] }] } }), /image over/)
})

test("rejects images over the total budget", () => {
  const big = Buffer.alloc(LIMITS.imageBytes)
  Buffer.from(PNG, "base64").copy(big)
  const item = { label: "x", image: { contentType: "image/png", base64: big.toString("base64") } }
  const plugins = [{ plugin: "screenshot", items: [item, item, item, item, item] }]
  invalid(body({ api: { fields: [], plugins } }), /in total/)
})

test("rejects an oversized raw body before parsing", () => {
  assert.throws(() => parseActionResultsJson(" ".repeat(LIMITS.bodyBytes + 1)), { code: "payload_too_large" })
})

test("rejects control, bidi, lone surrogate and comment text in fields", () => {
  for (const value of ["a\u0000b", "a‮b", "a\ud800b", "x<!--y", "line\nbreak"]) {
    invalid(body({ api: { fields: [{ label: "a", value }], plugins: [] } }), /value/)
  }
})

test("caps images per request", () => {
  const item = { label: "x", image: { contentType: "image/png", base64: PNG } }
  const plugins = [
    { plugin: "screenshot", items: Array(10).fill(item) },
    { plugin: "shots", items: Array(10).fill(item) },
  ]
  invalid(body({ api: { fields: [], plugins } }), /at most 20 images/)
})

test("rejects a Content-Length over the cap before reading", () => {
  assert.throws(() => checkContentLength(String(LIMITS.bodyBytes + 1)), { code: "payload_too_large" })
  assert.throws(() => checkContentLength("-1"), { code: "invalid_request" })
})
