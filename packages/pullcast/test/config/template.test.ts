import assert from "node:assert/strict"
import { test } from "node:test"
import { renderHookUrl, type TemplateContext } from "../../src/config/template.ts"

const ctx = (branch: string, url = "https://web-shop-pr12.preview.test"): TemplateContext => ({
  url,
  pr: 12,
  sha: "a".repeat(40),
  branch,
  apps: {},
})

test("a filled branch stays one encoded path segment", () => {
  const url = renderHookUrl("/api/seed/{{branch}}/run", ctx("a/%2e%2e/b#x"))
  assert.equal(url.href, "https://web-shop-pr12.preview.test/api/seed/a%2F%252e%252e%2Fb%23x/run")
})

test("a filled value in the query can't add parameters", () => {
  const url = renderHookUrl("/seed?branch={{branch}}&pr={{pr}}", ctx("x&admin=1"))
  assert.deepEqual(
    [...url.searchParams],
    [
      ["branch", "x&admin=1"],
      ["pr", "12"],
    ],
  )
})

test("a branch that is a dot segment is refused instead of moving the request up a level", () => {
  assert.throws(() => renderHookUrl("/api/{{branch}}/seed", ctx("..")), /dot segment/)
})

test("a path that names another host is refused", () => {
  assert.throws(() => renderHookUrl("//evil.test/seed", ctx("main")), /preview host/)
})

test("a branch that fills a whole segment with . or .. is refused, also at the end of the path", () => {
  assert.throws(() => renderHookUrl("/api/{{branch}}/seed", ctx(".")), /dot segment/)
  assert.throws(() => renderHookUrl("/api/seed/{{branch}}", ctx("..")), /dot segment/)
})

test("a literal encoded dot segment is refused", () => {
  assert.throws(() => renderHookUrl("/a/%2e%2e/b", ctx("main")), /dot segment/)
})

test("a fragment in the path is refused as a fragment", () => {
  assert.throws(() => renderHookUrl("/a#b", ctx("main")), /fragment/)
})

test("a % right before a template is refused, since the value would finish its escape", () => {
  assert.throws(() => renderHookUrl("/seed/%{{branch}}", ctx("2e")), /% right before/)
  assert.throws(() => renderHookUrl("/seed/%2{{branch}}", ctx("e")), /% right before/)
})

test("a lone brace in the path says so", () => {
  assert.throws(() => renderHookUrl("/a{b", ctx("main")), /\{ or \} outside/)
})

test("the preview url must be plain https on its root, and its port is kept", () => {
  for (const url of ["http://web.preview.test", "https://u:p@web.preview.test", "https://web.preview.test/sub"])
    assert.throws(() => renderHookUrl("/seed", ctx("main", url)), /https:\/\/<host>/, url)
  assert.equal(
    renderHookUrl("/seed", ctx("main", "https://web.preview.test:8443")).href,
    "https://web.preview.test:8443/seed",
  )
})

test("a branch that is not valid Unicode gets the hook's own error", () => {
  assert.throws(
    () => renderHookUrl("/seed/{{branch}}", ctx("\ud800")),
    (error: Error) => !(error instanceof URIError) && /not valid Unicode/.test(error.message),
  )
})
