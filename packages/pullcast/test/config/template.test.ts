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

test("a # anywhere in the path is refused as a fragment, even an empty one", () => {
  for (const path of ["/a?x=1#", "/a#"]) assert.throws(() => renderHookUrl(path, ctx("main")), /fragment/, path)
})

test("a dot component behind an encoded / or \\ is refused, from a value or from the path", () => {
  const cases: [string, string][] = [
    ["/api/{{branch}}/seed", "a/../b"],
    ["/api/{{branch}}/seed", "a\\..\\b"],
    ["/api/{{branch}}", "x/."],
    ["/a%2f{{branch}}", ".."],
    ["/a/{{branch}}%5Cb", ".."],
    ["/a/%2E%2e%2fb/{{branch}}", "main"],
  ]
  for (const [path, branch] of cases)
    assert.throws(() => renderHookUrl(path, ctx(branch)), /dot segment/, `${path} ${branch}`)
})

test("an encoded / next to a template is fine when no component is a dot", () => {
  assert.equal(renderHookUrl("/a%2f{{branch}}", ctx("feat/x")).pathname, "/a%2ffeat%2Fx")
  assert.equal(renderHookUrl("/a/{{branch}}", ctx("%2e%2e")).pathname, "/a/%252e%252e")
})

test("an encoded / or \\ next to a template in the query is allowed", () => {
  for (const path of ["/redirect?to=%2F{{branch}}", "/redirect?to={{branch}}%2Fsub", "/seed?path=%5C{{branch}}"])
    assert.doesNotThrow(() => renderHookUrl(path, ctx("main")), path)
})

test("a % with either case of one hex digit right before a template is refused", () => {
  for (const path of ["/a/%A{{branch}}", "/a/%e{{branch}}"])
    assert.throws(() => renderHookUrl(path, ctx("1")), /% right before/, path)
})

test("an unknown template key keeps its own error", () => {
  assert.throws(() => renderHookUrl("/a/{{nope}}", ctx("main")), /\{\{nope\}\} is not a known template/)
})

test("a path naming its own scheme or port is refused", () => {
  for (const path of [
    "https://evil.test/seed",
    "http://web-shop-pr12.preview.test/seed",
    "//web-shop-pr12.preview.test:8443/seed",
  ])
    assert.throws(() => renderHookUrl(path, ctx("main")), /preview host/, path)
})
