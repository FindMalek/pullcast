import assert from "node:assert/strict"
import { test } from "node:test"
import {
  type CommentApp,
  type CommentState,
  MARKER,
  MAX_COMMENT_BYTES,
  parseComment,
  renderComment,
} from "../../src/index.ts"

const PREVIEW = "https://web-pr-12.preview.example.com"

function withFields(fields: CommentApp["fields"], app: Partial<CommentApp> = {}): CommentState {
  return { version: 1, apps: [{ name: "web", status: "ready", url: PREVIEW, ...app, fields }] }
}

function rowOf(body: string, label: string): string {
  const row = body.split("\n").find((line) => line.startsWith(`| ${label} |`))
  assert.ok(row, `no row for ${label}`)
  return row
}

test("starts with the marker and embeds the state", () => {
  const body = renderComment(withFields(undefined))
  assert.ok(body.startsWith(`${MARKER}\n`))
  assert.match(body, /<!-- pullcast:state [A-Za-z0-9_-]+ -->\n$/)
})

test("pipes in labels and values do not split table cells", () => {
  const row = rowOf(renderComment(withFields([{ label: "a", value: "x | y || z" }])), "a")
  assert.equal(row.split("|").length - 1, 3)
})

test("html, backticks and markdown links stay literal", () => {
  const body = renderComment(
    withFields([{ label: "v", value: '<img src=x onerror=alert(1)> `code` [click](https://evil.example) **b** "q"' }]),
  )
  const row = rowOf(body, "v")
  assert.ok(!row.includes("<img"))
  assert.ok(!row.includes("`"))
  assert.ok(!row.includes("[click]"))
  assert.ok(!row.includes("**"))
})

test("newlines cannot start new markdown blocks", () => {
  const body = renderComment(withFields([{ label: "v", value: "a\n\n# heading\r\n| x | y | - item" }]))
  const lines = body.split("\n")
  assert.ok(!lines.some((l) => l.startsWith("# heading") || l.startsWith("- item") || l.startsWith("| x")))
  assert.match(rowOf(body, "v"), /a {2}&#35;&#8203; heading/)
})

test("mentions and email addresses never notify or link", () => {
  const body = renderComment(withFields([{ label: "@team", value: "ping @FindMalek @org/team a@b.example" }]))
  assert.ok(!body.includes("@"))
  assert.ok(body.includes("&#64;&#8203;FindMalek"))
})

test("issue and pull request references do not autolink", () => {
  const row = rowOf(renderComment(withFields([{ label: "v", value: "#123 GH-45 owner/repo#6" }])), "v")
  assert.ok(!/(?<!&)#\d/.test(row))
  assert.ok(!/GH-\d/i.test(row))
})

test("math delimiters render as plain dollars", () => {
  const row = rowOf(renderComment(withFields([{ label: "v", value: "$\\frac{1}{2}$ costs $5" }])), "v")
  assert.ok(!row.replaceAll("<span>&#36;</span>", "").includes("$"))
})

test("only https links on the preview host become links", () => {
  const body = renderComment(
    withFields([
      { label: "same", value: `${PREVIEW}/admin` },
      { label: "plain", value: "http://web-pr-12.preview.example.com/admin" },
      { label: "other", value: "https://evil.example/login" },
      { label: "lookalike", value: "https://web-pr-12.preview.example.com.evil.example/" },
      { label: "www", value: "www.evil.example" },
      { label: "js", value: "javascript:alert(1)" },
    ]),
  )
  assert.match(rowOf(body, "same"), /\]\(<https:\/\/web-pr-12\.preview\.example\.com\/admin>\)/)
  for (const label of ["plain", "other", "lookalike", "www", "js"]) {
    const row = rowOf(body, label)
    assert.ok(!row.includes("]("), label)
    assert.ok(!row.includes("://"), label)
    assert.ok(!/www\./i.test(row), label)
  }
})

test("invisible, bidi and control characters are stripped", () => {
  const hidden = ["\u202e", "\u2066", "\u0000", "\u200b", "\u00ad", "\u3164", "\ufe0f", "\u{e0041}", "\ud800"]
  const row = rowOf(renderComment(withFields([{ label: "v", value: `a${hidden.join("")}b` }])), "v")
  assert.ok(row.includes("| ab |"))
})

test("credentials in urls are dropped and huge urls are not linked", () => {
  const body = renderComment(
    withFields([{ label: "long", value: `${PREVIEW}/${"a".repeat(3000)}` }], {
      url: "https://admin:hunter2@web-pr-12.preview.example.com/",
    }),
  )
  assert.ok(!body.includes("hunter2"))
  assert.ok(!rowOf(body, "long").includes("]("))
  assert.ok(rowOf(body, "long").length < 300)
})

test("a hostile branch name renders inert", () => {
  const body = renderComment({
    version: 1,
    sha: "a1b2c3d4e5f6",
    branch: "x\n# owned <script>alert(1)</script> @FindMalek #1 [a](https://evil.example) | `b`",
    apps: [],
  })
  const line = body.split("\n").find((l) => l.startsWith("Commit"))
  assert.ok(line)
  assert.ok(line.startsWith("Commit `a1b2c3d` on branch x "))
  for (const bad of ["<script", "@", "](", "|", "`b`"]) assert.ok(!line.includes(bad), bad)
  assert.ok(!/(?<!&)#\d/.test(line))
  assert.ok(!body.split("\n").some((l) => l.startsWith("# owned")))
})

test("a sha that is not hex is not trusted inside a code span", () => {
  const body = renderComment({ version: 1, sha: "`x` @y", apps: [] })
  assert.ok(!body.includes("Commit"))
})

test("values are cut at 200 characters", () => {
  const row = rowOf(renderComment(withFields([{ label: "v", value: "a".repeat(500) }])), "v")
  assert.ok(row.includes(`${"a".repeat(199)}…`))
  assert.ok(!row.includes("a".repeat(200)))
})

test("at most 20 fields per app are shown", () => {
  const fields = Array.from({ length: 25 }, (_, i) => ({ label: `f${i}`, value: "x" }))
  const body = renderComment(withFields(fields))
  assert.ok(body.includes("| f19 |"))
  assert.ok(!body.includes("| f20 |"))
  assert.ok(body.includes("5 more fields not shown"))
  assert.equal(parseComment(body)?.apps[0]?.fields?.length, 20)
})

test("secret values are masked in a fold and never embedded", () => {
  const secret = "hunter2-very-secret"
  const body = renderComment(withFields([{ label: "Password", value: secret, secret: true }]))
  const fold = body.slice(body.indexOf("<details>"), body.indexOf("</details>"))
  assert.ok(fold.includes("| Password | ••••••••"))
  assert.ok(!body.includes(secret))
  assert.ok(
    !Buffer.from(body.match(/pullcast:state (\S+)/)![1]!, "base64url")
      .toString()
      .includes(secret),
  )
  assert.deepEqual(parseComment(body)?.apps[0]?.fields, [{ label: "Password", value: "", secret: true }])
})

test("status labels", () => {
  const cases: [Partial<CommentApp>, string][] = [
    [{ status: "queued", queuePosition: 3 }, "Queued (position 3)"],
    [{ status: "building" }, "Building"],
    [{ status: "hook-failed" }, "Ready, hook failed"],
    [{ status: "unhealthy" }, "Failed (unhealthy)"],
    [{ status: "canceled" }, "Canceled"],
    [{ status: "lost" }, "Lost"],
    [{ status: "skipped", skipReason: "dependency" }, "Skipped (failed dependency)"],
    [{ status: "torn-down" }, "Torn down"],
  ]
  for (const [app, label] of cases) {
    const body = renderComment({ version: 1, apps: [{ name: "web", status: "ready", ...app }] })
    assert.ok(rowOf(body, "web").startsWith(`| web | ${label} |`), label)
  }
})

test("the table links the preview and logs and shows the update time", () => {
  const body = renderComment({
    version: 1,
    apps: [
      {
        name: "web",
        status: "ready",
        url: `${PREVIEW}/`,
        logsUrl: "https://app.example.com/logs/1?t=abc|def",
        updatedAt: "2026-12-17T04:14:28.310Z",
      },
      { name: "api", status: "queued", url: "javascript:alert(1)", updatedAt: "garbage" },
    ],
  })
  assert.equal(
    rowOf(body, "web"),
    "| web | Ready | [web-pr-12.preview.example.com](<https://web-pr-12.preview.example.com/>) | [Logs](<https://app.example.com/logs/1?t=abc%7Cdef>) | 2026-12-17 04:14 UTC |",
  )
  assert.equal(rowOf(body, "api"), "| api | Queued | - | - | - |")
})

test("the no rollback note appears only for an unhealthy in-place redeploy", () => {
  const note = "No rollback on in-place redeploy"
  assert.ok(renderComment({ version: 1, apps: [{ name: "web", status: "unhealthy" }] }).includes(note))
  assert.ok(!renderComment({ version: 1, apps: [{ name: "web", status: "failed" }] }).includes(note))
})

test("a stopped unhealthy app says so and gets the stopped note, not the no rollback one", () => {
  const body = renderComment({ version: 1, apps: [{ name: "web", status: "unhealthy", stopped: true }] })
  assert.ok(body.includes("| web | Failed (unhealthy), preview stopped |"))
  assert.ok(body.includes("web failed the health check and was stopped"))
  assert.ok(!body.includes("No rollback on in-place redeploy"))
})

test("the stopped flag survives the comment state round trip", () => {
  const state = { version: 1 as const, apps: [{ name: "web", status: "unhealthy" as const, stopped: true }] }
  assert.equal(parseComment(renderComment(state))?.apps[0]?.stopped, true)
})

function bytes(body: string): number {
  return Buffer.byteLength(body, "utf8")
}

test("drops embedded field state before visible fields", () => {
  const fields = Array.from({ length: 20 }, (_, i) => ({ label: `f${i}`, value: "x".repeat(100) }))
  const apps = Array.from({ length: 20 }, (_, i): CommentApp => ({ name: `app${i}`, status: "ready", fields }))
  const body = renderComment({ version: 1, apps })
  assert.ok(bytes(body) <= MAX_COMMENT_BYTES)
  assert.ok(!body.includes("Some fields were left out"))
  assert.ok(body.includes("#### app19"))
  const parsed = parseComment(body)
  assert.equal(parsed?.apps.length, 20)
  assert.ok(parsed?.apps.every((a) => a.fields === undefined))
})

test("cuts field sections when they alone exceed the limit", () => {
  const fields = Array.from({ length: 20 }, (_, i) => ({ label: `f${i}`, value: "@".repeat(200) }))
  const apps = Array.from({ length: 20 }, (_, i): CommentApp => ({ name: `app${i}`, status: "ready", fields }))
  const body = renderComment({ version: 1, apps })
  assert.ok(bytes(body) <= MAX_COMMENT_BYTES)
  assert.ok(body.includes("#### app0"))
  assert.ok(body.includes("Some fields were left out"))
  assert.ok(body.includes("| app19 | Ready |"))
  assert.equal(parseComment(body)?.apps.length, 20)
})

test("shows at most 20 apps", () => {
  const apps = Array.from({ length: 25 }, (_, i): CommentApp => ({ name: `app${i}`, status: "ready" }))
  const body = renderComment({ version: 1, apps })
  assert.ok(body.includes("| app19 |"))
  assert.ok(!body.includes("| app20 |"))
  assert.ok(body.includes("5 more apps not shown."))
  assert.equal(parseComment(body)?.apps.length, 20)
})

test("cuts rows when apps alone exceed the limit", () => {
  const apps = Array.from(
    { length: 20 },
    (_, i): CommentApp => ({ name: `${i}${"@".repeat(200)}`, status: "unhealthy" }),
  )
  const body = renderComment({ version: 1, apps })
  assert.ok(bytes(body) <= MAX_COMMENT_BYTES)
  assert.ok(body.startsWith(MARKER))
  assert.match(body, /\d+ more apps not shown/)
})

test("notes render fenced, capped at 10 with a count of the rest, and stay out of the state", () => {
  const notes = ["left out: evil ``` @octocat #1\nline two", ...Array.from({ length: 13 }, (_, i) => `note ${i}`)]
  const body = renderComment({ version: 1, apps: [{ name: "web", status: "ready", notes }] })
  const fence = body.match(/^(`{3,})text$/m)?.[1] ?? ""
  assert.ok(fence.length > 3, "the fence outgrows the backticks inside")
  const block = body.slice(body.indexOf(`${fence}text`), body.lastIndexOf(fence) + fence.length)
  assert.equal(block.split("\n").length, 12, "fence, 10 notes on one line each, fence")
  assert.match(body, /\+4 more/)
  assert.ok(!body.includes("note 10"))
  assert.equal(parseComment(body)?.apps[0]?.notes, undefined)
})

test("notes are the first thing dropped to fit the size budget", () => {
  const apps: CommentApp[] = Array.from({ length: 20 }, (_, i) => ({
    name: `app${i}`,
    status: "ready",
    notes: Array.from({ length: 10 }, () => "n".repeat(300)),
    fields: Array.from({ length: 4 }, (_, j) => ({ label: `f${j}`, value: "v".repeat(150) })),
  }))
  const body = renderComment({ version: 1, apps })
  assert.ok(Buffer.byteLength(body) <= MAX_COMMENT_BYTES)
  assert.ok(!body.includes("nnnn"), "notes went first")
  assert.match(body, /#### app19/, "fields still fit")
  assert.equal(parseComment(body)?.apps.length, 20)
})
