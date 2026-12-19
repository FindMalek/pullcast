import assert from "node:assert/strict"
import { test } from "node:test"
import { createRedactor, MAX_LINE_CHARS, redactLine } from "../../src/server/logs/redact.ts"

test("every token shape is masked", () => {
  const cases: [string, string][] = [
    ["ghp_0123456789abcdefghij0123", "ghp_0123"],
    ["ghs_0123456789abcdefghij0123", "ghs_0123"],
    ["github_pat_0123456789abcdefghij_xyz", "github_pat_0123"],
    ["glpat-0123456789abcdefghij", "glpat-0123"],
    ["xoxb-1234567890-abcdef", "xoxb-1234"],
    ["AKIAABCDEFGHIJKLMNOP", "AKIAABCD"],
    ["sk_live_0123456789abc", "sk_live_0123"],
    ["sk-proj0123456789abcdefghij", "sk-proj0123"],
    ["eyJhbGciOiJI.eyJzdWIiOiIx.c2lnbmF0dXJl", "eyJhbGciOiJI"],
    ["Authorization: Bearer abcdefghijklmnop", "abcdefghijklmnop"],
    ["Authorization: Basic dXNlcjpwYXNzd29yZA==", "dXNlcjpwYXNz"],
    ["git clone https://user:hunter2pass@github.com/a/b", "hunter2pass"],
    ["DATABASE_PASSWORD=correcthorse", "correcthorse"],
    ['"api_key": "abcdef123456"', "abcdef123456"],
  ]
  for (const [line, leak] of cases) {
    const out = redactLine(`x ${line} y`, [])
    assert.ok(!out.includes(leak), `${leak} leaked from ${out}`)
    assert.match(out, /\*\*\*/)
  }
})

test("private key blocks are dropped, pgp included", () => {
  for (const kind of ["RSA PRIVATE KEY", "PRIVATE KEY", "OPENSSH PRIVATE KEY", "PGP PRIVATE KEY BLOCK"]) {
    const out = createRedactor([]).lines(`before\n-----BEGIN ${kind}-----\nS3CRETBODY\n-----END ${kind}-----\nafter`)
    assert.deepEqual(out, ["before", "[private key redacted]", "after"], kind)
  }
})

test("secret values are masked whole, short ones are left alone", () => {
  assert.equal(redactLine("pw hunter22 and hunter22x", ["hunter22", "hunter22x"]), "pw *** and ***")
  assert.equal(redactLine("production build", ["prod"]), "production build")
})

test("terminal escapes are stripped before masking, so an escape cannot split a secret", () => {
  assert.equal(redactLine("\u001b[31mhun\u001b]0;title\u0007ter22\u001b[0m", ["hunter22"]), "***")
})

test("a long hostile line is cut and stays fast", () => {
  for (const unit of ["a.", "a-", "eyJ-", "a://b:", "token=", "a_", "-----BEGIN "]) {
    const line = unit.repeat(Math.ceil(100_000 / unit.length))
    const start = performance.now()
    const out = createRedactor(["secretvalue"]).lines(line)
    const ms = performance.now() - start
    assert.ok(ms < 200, `${unit} took ${ms} ms`)
    assert.ok((out[0]?.length ?? 0) <= MAX_LINE_CHARS + 20)
  }
})
