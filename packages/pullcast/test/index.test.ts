import assert from "node:assert/strict"
import { test } from "node:test"
import { VERSION } from "../src/index.ts"

test("exports a version", () => {
  assert.match(VERSION, /^\d+\.\d+\.\d+/)
})
