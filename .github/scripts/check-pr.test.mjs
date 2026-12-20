import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { test } from "node:test"
import { subjectProblem } from "./check-pr.mjs"

const checkPr = (body) =>
  spawnSync(process.execPath, [new URL("./check-pr.mjs", import.meta.url).pathname], {
    encoding: "utf8",
    env: {
      ...process.env,
      BASE_SHA: "HEAD",
      HEAD_SHA: "HEAD",
      PR_TITLE: "fix(ci): x",
      PR_BODY: body,
      PR_AUTHOR: "dev",
    },
  })

const CODERABBIT_SUMMARY = `closes #12

<!-- This is an auto-generated comment: release notes by coderabbit.ai -->
## Summary by CodeRabbit

* **New Features**
  * Added a thing.
<!-- end of auto-generated comment: release notes by coderabbit.ai -->`

test("a pasted coderabbit summary in the pr body fails", () => {
  const run = checkPr(CODERABBIT_SUMMARY)
  assert.equal(run.status, 1)
  assert.match(run.stderr, /PR body: tool-generated summary/)
})

test("a body that only talks about coderabbit's summary passes", () => {
  const run = checkPr(
    "closes #45\n\nturns off the coderabbit high level summary so it stops appending to pr descriptions.",
  )
  assert.equal(run.status, 0, run.stderr)
})

test("github's squash suffix doesn't count as a subject word", () => {
  assert.equal(subjectProblem("test(fake): no-id deploys and lost jobs (#135)"), null)
  assert.match(subjectProblem("fix(ci): one two three four five six (#1)"), /6 words/)
  assert.match(subjectProblem("fix(ci): one two three four five (#1) six"), /7 words/)
  assert.match(subjectProblem("fix(ci): a b c d e (#abc)"), /6 words/)
  assert.match(subjectProblem("fix(ci): a b c d e (#1) (#2)"), /6 words/)
  assert.match(subjectProblem("fix(ci): add thing. (#1)"), /period/)
  assert.match(subjectProblem("fix(ci): Add thing (#1)"), /capital/)
  assert.match(subjectProblem("fix(ci): (#1)"), /type\(scope\)/)
})
