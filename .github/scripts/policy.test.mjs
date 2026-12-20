import assert from "node:assert/strict"
import { test } from "node:test"
import { isBot } from "./policy.mjs"

test("a bot commit author with its email counts as a bot", () => {
  assert.equal(isBot("dependabot[bot] <49699333+dependabot[bot]@users.noreply.github.com>"), true)
  assert.equal(isBot("Malek <hi@example.com>"), false)
})
