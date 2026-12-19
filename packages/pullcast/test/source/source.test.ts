import assert from "node:assert/strict"
import { randomBytes } from "node:crypto"
import { test } from "node:test"
import { gzipSync } from "node:zlib"
import { githubSource, SourceError, tarballToZip } from "../../src/source/index.ts"
import { fakeGitHub } from "../github/fake.ts"
import { chunks, tar, tgz, unzip } from "./fixtures.ts"

const T = "acme-shop-0123456"
const zipOf = async (gz: Buffer, options: Parameters<typeof tarballToZip>[1] = {}) => {
  const out = await tarballToZip(chunks(gz), options)
  return { files: unzip(out.archive), skipped: out.skipped }
}
const text = (files: Map<string, { data: Buffer }>, path: string) => files.get(path)?.data.toString()

test("a github tarball becomes a zip rooted at the repo, modes and unicode names kept", async () => {
  const { files, skipped } = await zipOf(
    tgz([
      { path: `${T}/`, type: "5" },
      { path: `${T}/package.json`, data: "{}" },
      { path: `${T}/bin/run.sh`, data: "#!/bin/sh\n", mode: 0o755 },
      { path: `${T}/docs/über ☃.md`, data: "snow".repeat(500) },
    ]),
  )
  assert.deepEqual([...files.keys()], ["bin/run.sh", "docs/über ☃.md", "package.json"])
  assert.equal(files.get("bin/run.sh")?.mode, 0o755)
  assert.equal(text(files, "docs/über ☃.md"), "snow".repeat(500))
  assert.deepEqual(skipped, [])
})

test("symlinks inside the repo are copied; escaping, absolute, looping and dangling ones are dropped", async () => {
  const { files, skipped } = await zipOf(
    tgz([
      { path: `${T}/shared/config.json`, data: "cfg" },
      { path: `${T}/shared/nested/a.txt`, data: "a" },
      { path: `${T}/apps/web/config.json`, type: "2", linkname: "../../shared/config.json" },
      { path: `${T}/apps/web/shared`, type: "2", linkname: "../../shared" },
      { path: `${T}/escape`, type: "2", linkname: "../../../etc/passwd" },
      { path: `${T}/absolute`, type: "2", linkname: "/etc/passwd" },
      { path: `${T}/loop-a`, type: "2", linkname: "loop-b" },
      { path: `${T}/loop-b`, type: "2", linkname: "loop-a" },
      { path: `${T}/dangling`, type: "2", linkname: "nowhere" },
      { path: `${T}/through`, type: "2", linkname: "apps/web/shared/nested/a.txt" },
    ]),
  )
  assert.equal(text(files, "apps/web/config.json"), "cfg")
  assert.equal(text(files, "apps/web/shared/nested/a.txt"), "a")
  assert.equal(text(files, "through"), "a")
  for (const gone of ["escape", "absolute", "loop-a", "loop-b", "dangling"]) assert.ok(!files.has(gone), gone)
  assert.equal(skipped.length, 5)
  assert.match(skipped.join("\n"), /escape -> \.\.\/\.\.\/\.\.\/etc\/passwd/)
})

test("traversal and platform-specific paths never reach the zip", async () => {
  const { files, skipped } = await zipOf(
    tgz([
      { path: `${T}/ok.txt`, data: "ok" },
      { path: `${T}/../evil.txt`, data: "x" },
      { path: "/etc/cron.d/evil", data: "x" },
      { path: `${T}/C:\\Windows\\evil`, data: "x" },
      { path: `${T}/C:evil`, data: "x" },
      { path: `${T}/a/./b`, data: "x" },
    ]),
  )
  assert.deepEqual([...files.keys()], ["ok.txt"])
  assert.equal(skipped.length, 5)
})

test("hard links, fifos and devices are left out", async () => {
  const { files, skipped } = await zipOf(
    tgz([
      { path: `${T}/real`, data: "r" },
      { path: `${T}/hard`, type: "1", linkname: `${T}/real` },
      { path: `${T}/fifo`, type: "6" },
      { path: `${T}/tty`, type: "3" },
    ]),
  )
  assert.deepEqual([...files.keys()], ["real"])
  assert.deepEqual(skipped, ["hard (hard link)", "fifo (special file)", "tty (special file)"])
})

test("a duplicate path keeps the last entry once", async () => {
  const { files } = await zipOf(
    tgz([
      { path: `${T}/a`, data: "first" },
      { path: `${T}/a`, data: "second" },
      { path: `${T}/b`, type: "2", linkname: "a" },
      { path: `${T}/b`, data: "file wins" },
    ]),
  )
  assert.equal(text(files, "a"), "second")
  assert.equal(text(files, "b"), "file wins")
})

test("a header declaring a huge size is refused before reading it", async () => {
  const gz = gzipSync(tar([{ path: `${T}/big`, size: "77777777777\0" }], { end: false }))
  await assert.rejects(
    tarballToZip(chunks(gz)),
    (e: Error) => e instanceof SourceError && /declares an entry/.test(e.message),
  )
})

test("a zip bomb stops at the unpacked cap", async () => {
  const gz = tgz([{ path: `${T}/zeros`, data: Buffer.alloc(8 * 1024 * 1024) }])
  assert.ok(gz.length < 64 * 1024)
  await assert.rejects(
    tarballToZip(chunks(gz), { limits: { maxUnpackedBytes: 1024 * 1024 } }),
    (e: Error) => e instanceof SourceError,
  )
})

test("the download, entry and zip caps hold", async () => {
  const many = tgz(Array.from({ length: 30 }, (_, i) => ({ path: `${T}/f${i}`, data: `${i}` })))
  await assert.rejects(tarballToZip(chunks(many), { limits: { maxDownloadBytes: 100 } }), /over 100 bytes/)
  await assert.rejects(tarballToZip(chunks(many), { limits: { maxEntries: 10 } }), /over 10 entries/)
  const noisy = tgz([{ path: `${T}/r`, data: randomBytes(4096) }])
  await assert.rejects(tarballToZip(chunks(noisy), { limits: { maxZipBytes: 1024 } }), /zip is over/)
})

test("a context root narrows and re-roots the zip", async () => {
  const { files } = await zipOf(
    tgz([
      { path: `${T}/apps/web/Dockerfile`, data: "FROM x" },
      { path: `${T}/apps/api/Dockerfile`, data: "FROM y" },
    ]),
    { root: "apps/web" },
  )
  assert.deepEqual([...files.keys()], ["Dockerfile"])
  await assert.rejects(zipOf(tgz([{ path: `${T}/a`, data: "" }]), { root: "../x" }), /not a repo path/)
})

const SHA = "0123456789abcdef0123456789abcdef01234567"
const repo = { id: 1, owner: "acme", name: "shop", installationId: 7 }

function source(location: string, codeload: (url: string, init?: RequestInit) => Response) {
  const gh = fakeGitHub([
    (call) => (call.url.endsWith(`/tarball/${SHA}`) ? { status: 302, headers: { location } } : undefined),
  ])
  const fetched: string[] = []
  const fetcher = githubSource({
    github: (id, signal) => gh.app.installation(id, signal),
    fetch: (async (input: string | URL, init?: RequestInit) => {
      fetched.push(String(input))
      return codeload(String(input), init)
    }) as typeof fetch,
  })
  return { fetcher, fetched }
}

test("the tarball is fetched from the codeload redirect without following further redirects", async () => {
  const url = `https://codeload.github.com/acme/shop/legacy.tar.gz/${SHA}?token=t`
  let redirect: RequestRedirect | undefined
  const { fetcher } = source(url, (_u, init) => {
    redirect = init?.redirect
    return new Response(tgz([{ path: `${T}/index.js`, data: "1" }]))
  })
  const out = await fetcher.fetch(repo, SHA, new AbortController().signal)
  assert.deepEqual([...unzip(out.archive).keys()], ["index.js"])
  assert.equal(redirect, "manual")
})

test("a redirect anywhere but codeload is refused before any request", async () => {
  for (const location of [
    "https://evil.example/acme/shop.tgz",
    "http://codeload.github.com/acme/shop",
    "https://codeload.github.com.evil.example/x",
    "https://codeload.github.com:8443/x",
  ]) {
    const { fetcher, fetched } = source(location, () => new Response("x"))
    await assert.rejects(fetcher.fetch(repo, SHA, new AbortController().signal), /codeload/)
    assert.deepEqual(fetched, [])
  }
  const { fetcher } = source(
    `https://codeload.github.com/x/${SHA}`,
    () => new Response(null, { status: 302, headers: { location: "https://evil.example" } }),
  )
  await assert.rejects(fetcher.fetch(repo, SHA, new AbortController().signal), /codeload answered 302/)
})

test("long paths from pax and gnu headers are read", async () => {
  const record = (key: string, value: string) => {
    const body = ` ${key}=${value}\n`
    let length = body.length + 1
    while (`${length}${body}`.length !== length) length++
    return `${length}${body}`
  }
  const deep = `${T}/${"d".repeat(80)}/${"e".repeat(80)}/file.ts`
  const { files } = await zipOf(
    tgz([
      { path: "PaxHeader", type: "x", data: record("path", deep) },
      { path: `${T}/truncated`, data: "pax" },
      { path: "././@LongLink", type: "L", data: `${T}/${"g".repeat(150)}\0` },
      { path: `${T}/also-truncated`, data: "gnu" },
    ]),
  )
  assert.equal(text(files, `${"d".repeat(80)}/${"e".repeat(80)}/file.ts`), "pax")
  assert.equal(text(files, "g".repeat(150)), "gnu")
})
