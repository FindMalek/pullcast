import assert from "node:assert/strict"
import { test } from "node:test"
import { type CommentState, findStickyComment, MARKER, parseComment, renderComment } from "../../src/index.ts"

const state: CommentState = {
  version: 1,
  sha: "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2",
  branch: "feat/ünïcode-✓",
  apps: [
    {
      name: "web",
      status: "queued",
      queuePosition: 2,
      url: "https://web-pr-1.example.com",
      logsUrl: "https://app.example.com/logs/1",
      updatedAt: "2026-12-17T04:14:28.310Z",
      fields: [{ label: "Admin", value: "https://web-pr-1.example.com/admin" }],
    },
    { name: "api", status: "skipped", skipReason: "fork" },
  ],
}

function withState(json: string): string {
  return `${MARKER}\n<!-- pullcast:state ${Buffer.from(json).toString("base64url")} -->`
}

test("round trips the state", () => {
  assert.deepEqual(parseComment(renderComment(state)), state)
})

test("returns null for bodies that are not ours or carry garbage state", () => {
  const inputs: unknown[] = [
    undefined,
    null,
    42,
    "",
    "<!-- pullcast:state e30 -->",
    `${MARKER}\nno state`,
    `${MARKER}\n<!-- pullcast:state !!! -->`,
    `${MARKER}\n<!-- pullcast:state ${"A".repeat(70000)} -->`,
    withState("not json"),
    `${withState('{"version":1,"apps":[]}')}\ntrailing text`,
    withState("null"),
    withState("[]"),
    withState('{"version":2,"apps":[]}'),
    withState('{"version":1}'),
    withState('{"version":1,"apps":[{"name":"web","status":"exploded"}]}'),
    withState('{"version":1,"apps":[{"name":"web","status":"queued","queuePosition":-1}]}'),
    withState('{"version":1,"apps":[{"name":"web","status":"ready","fields":[{"label":1,"value":"x"}]}]}'),
    withState('{"version":1,"apps":[{"name":"web","status":"ready","url":{}}]}'),
  ]
  for (const input of inputs) assert.equal(parseComment(input), null, String(input).slice(0, 80))
})

test("drops unknown keys and never pollutes prototypes", () => {
  const parsed = parseComment(
    withState(
      '{"version":1,"__proto__":{"polluted":true},"providerId":"x","apps":[{"name":"web","status":"ready","__proto__":{"polluted":true},"appId":"secret"}]}',
    ),
  )
  assert.deepEqual(parsed, { version: 1, apps: [{ name: "web", status: "ready" }] })
  assert.equal(({} as Record<string, unknown>).polluted, undefined)
})

test("blanks secret values even if a comment edit put one in the state", () => {
  const parsed = parseComment(
    withState(
      '{"version":1,"apps":[{"name":"web","status":"ready","fields":[{"label":"p","value":"s3","secret":true}]}]}',
    ),
  )
  assert.deepEqual(parsed?.apps[0]?.fields, [{ label: "p", value: "", secret: true }])
})

test("findStickyComment trusts only this app's comments with the marker", () => {
  const body = renderComment(state)
  const comments = [
    { id: 1, body, performed_via_github_app: null },
    { id: 2, body, performed_via_github_app: { id: 999 } },
    { id: 3, body: "hello", performed_via_github_app: { id: 42 } },
    { id: 4, body: null, performed_via_github_app: { id: 42 } },
    { id: 6, body, performed_via_github_app: { id: 42 } },
    { id: 5, body, performed_via_github_app: { id: 42 } },
  ]
  assert.equal(findStickyComment(comments, 42)?.id, 5)
  assert.equal(findStickyComment(comments.slice(0, 4), 42), null)
  assert.equal(findStickyComment([], 42), null)
  assert.equal(findStickyComment([{ id: 7, body: `\n ${body}`, performed_via_github_app: { id: 42 } }], "42")?.id, 7)
})
