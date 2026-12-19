import assert from "node:assert/strict"
import { test } from "node:test"
import { renderHookUrl, type TemplateContext } from "../../src/config/template.ts"

const ctx = (branch: string): TemplateContext => ({
  url: "https://web-shop-pr12.preview.test",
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
