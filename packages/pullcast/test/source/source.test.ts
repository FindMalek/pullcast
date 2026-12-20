import assert from "node:assert/strict"
import { randomBytes } from "node:crypto"
import { mock, test } from "node:test"
import zlib, { gzipSync } from "node:zlib"
import { githubSource, repoPath, SourceError, tarballToZip } from "../../src/source/index.ts"
import { readTar } from "../../src/source/tar.ts"
import { fakeGitHub } from "../github/fake.ts"
import { chunks, paxRecord, tar, tgz, unzip } from "./fixtures.ts"

const T = "acme-shop-0123456"
const zipOf = async (gz: Buffer, options: Parameters<typeof tarballToZip>[1] = {}) => {
  const out = await tarballToZip(chunks(gz), options)
  return { files: unzip(out.archive), skipped: out.skipped }
}
const text = (files: Map<string, { data: Buffer }>, path: string) => files.get(path)?.data.toString()

test("a github tarball becomes a zip rooted at the repo, modes kept, names dokploy cannot extract left out", async () => {
  const { files, skipped } = await zipOf(
    tgz([
      { path: `${T}/`, type: "5" },
      { path: `${T}/package.json`, data: "{}" },
      { path: `${T}/bin/run.sh`, data: "#!/bin/sh\n", mode: 0o755 },
      { path: `${T}/src/app/[slug]/(group)/page.tsx`, data: "snow".repeat(500) },
      { path: `${T}/docs/über ☃.md`, data: "snow" },
      { path: `${T}/app/routes/$id.tsx`, data: "x" },
      { path: `${T}/__MACOSX/._package.json`, data: "x" },
    ]),
  )
  assert.deepEqual([...files.keys()], ["bin/run.sh", "package.json", "src/app/[slug]/(group)/page.tsx"])
  assert.equal(files.get("bin/run.sh")?.mode, 0o755)
  assert.equal(text(files, "src/app/[slug]/(group)/page.tsx"), "snow".repeat(500))
  assert.deepEqual(skipped, [
    "__MACOSX/._package.json (name the provider cannot extract)",
    "app/routes/$id.tsx (name the provider cannot extract)",
    "docs/über ☃.md (name the provider cannot extract)",
  ])
})

test("long symlink targets are left out unresolved, and over-long or over-deep paths fail the source", async () => {
  const { files, skipped } = await zipOf(
    tgz([
      { path: `${T}/a/b`, data: "b" },
      { path: "PaxHeader", type: "x", data: paxRecord("linkpath", `${"a/".repeat(50_000)}b`) },
      { path: `${T}/link`, type: "2" },
    ]),
  )
  assert.deepEqual([...files.keys()], ["a/b"])
  assert.match(skipped[0]!, /^link -> a\/a\/.*… \(link target over 4096 bytes\)$/)
  for (const [path, reason] of [
    [`${"p".repeat(200)}/${"q".repeat(201)}`, /over 400 bytes/],
    [`${"d/".repeat(64)}f`, /over 64 folders deep/],
    ["n".repeat(256), /name over 255 bytes/],
  ] as const) {
    await assert.rejects(
      zipOf(tgz([{ path: "PaxHeader", type: "x", data: paxRecord("path", `${T}/${path}`) }, { path: `${T}/x` }])),
      (e: Error) => e instanceof SourceError && reason.test(e.message),
    )
  }
})

test("a name too long for a zip header is a source error, not a crash", async () => {
  const gz = tgz([
    { path: "PaxHeader", type: "x", data: paxRecord("path", `${T}/${"n/".repeat(35_000)}x`) },
    { path: `${T}/x`, data: "x" },
  ])
  await assert.rejects(tarballToZip(chunks(gz)), SourceError)
})

test("symlink copies share one compression and never hold the event loop", async () => {
  const size = 24 * 1024 * 1024
  const big = randomBytes(size)
  for (let i = 0; i < size; i++) big[i] = big[i]! & 1 ? 0x61 : 0x62
  const links = Array.from({ length: 7 }, (_, i) => ({ path: `${T}/copy${i}`, type: "2", linkname: "big.txt" }))
  const gz = gzipSync(tar([{ path: `${T}/big.txt`, data: big }, ...links]), { level: 1 })
  let gap = 0
  let last = performance.now()
  const timer = setInterval(() => {
    const now = performance.now()
    gap = Math.max(gap, now - last)
    last = now
  }, 5)
  let out: Awaited<ReturnType<typeof tarballToZip>>
  try {
    out = await tarballToZip(chunks(gz), { limits: { maxUnpackedBytes: 1024 * 1024 * 1024 } })
    await new Promise((resolve) => setTimeout(resolve, 20))
  } finally {
    clearInterval(timer)
  }
  const files = unzip(out.archive)
  assert.equal(files.size, 8)
  assert.ok(files.get("copy6")?.data.equals(big))
  assert.ok(gap < 500, `event loop blocked for ${Math.round(gap)} ms`)
})

test("tiny files are stored rather than deflated", async () => {
  const { files } = await zipOf(
    tgz([
      { path: `${T}/tiny`, data: "a".repeat(400) },
      { path: `${T}/big`, data: "a".repeat(4000) },
    ]),
  )
  assert.equal(files.get("tiny")?.method, 0)
  assert.equal(files.get("big")?.method, 8)
})

test("skipped notes are capped in number and length, control characters stripped", async () => {
  const links = Array.from({ length: 60 }, (_, i) => ({
    path: `${T}/l${i}`,
    type: "2",
    linkname: `../\u001b[31m${"x".repeat(90)}`,
  }))
  const { skipped } = await zipOf(tgz([{ path: `${T}/ok`, data: "ok" }, ...links]))
  assert.equal(skipped.length, 50)
  assert.equal(skipped.at(-1), "11 more")
  for (const note of skipped) {
    assert.ok(note.length <= 200, note)
    assert.doesNotMatch(note, /\p{Cc}/u)
  }
  assert.match(skipped[0]!, /^l0 -> \.\.\/\[31mx+… \(points outside the repo or loops\)$/)
})

test("links inside a linked folder are followed too", async () => {
  const { files, skipped } = await zipOf(
    tgz([
      { path: `${T}/vendor/foo/file.txt`, data: "f" },
      { path: `${T}/vendor/foo/file-link`, type: "2", linkname: "file.txt" },
      { path: `${T}/vendor/foo/sub`, type: "2", linkname: "../bar" },
      { path: `${T}/vendor/bar/x.txt`, data: "x" },
      { path: `${T}/vendor/foo/up`, type: "2", linkname: ".." },
      { path: `${T}/lib/foo`, type: "2", linkname: "../vendor/foo" },
    ]),
  )
  assert.equal(text(files, "lib/foo/file-link"), "f")
  assert.equal(text(files, "lib/foo/sub/x.txt"), "x")
  assert.equal(text(files, "vendor/foo/sub/x.txt"), "x")
  assert.ok(![...files.keys()].some((path) => path.includes("/up/")))
  assert.deepEqual(skipped, [
    "vendor/foo/up -> .. (points outside the repo or loops)",
    "lib/foo/up -> .. (points outside the repo or loops)",
  ])
})

test("each distinct file is compressed once however many symlinks copy it", async () => {
  const deflate = mock.method(zlib, "deflateRaw")
  try {
    const links = Array.from({ length: 5 }, (_, i) => ({ path: `${T}/copy${i}`, type: "2", linkname: "a.txt" }))
    const { files } = await zipOf(tgz([{ path: `${T}/a.txt`, data: "abc".repeat(2000) }, ...links]))
    assert.equal(files.size, 6)
    assert.equal(deflate.mock.callCount(), 1)
  } finally {
    deflate.mock.restore()
  }
})

test("a file over the crc slice size keeps a correct crc", async () => {
  const data = randomBytes(5 * 1024 * 1024)
  const { files } = await zipOf(tgz([{ path: `${T}/big.bin`, data }]))
  assert.ok(files.get("big.bin")?.data.equals(data))
})

test("ustar prefix paths, as git archive writes them past 100 bytes, are joined", async () => {
  const dir = `${T}/${"p".repeat(40)}`
  const { files } = await zipOf(tgz([{ path: "n".repeat(99), prefix: dir, data: "x" }]))
  assert.deepEqual([...files.keys()], [`${"p".repeat(40)}/${"n".repeat(99)}`])
})

test("a tree with more path components than the cap fails before building it", async () => {
  const gz = tgz(
    Array.from({ length: 20 }, (_, i) => [
      { path: "PaxHeader", type: "x", data: paxRecord("path", `${T}/${i}/${"d/".repeat(55)}f`) },
      { path: `${T}/x`, data: "x" },
    ]).flat(),
  )
  await assert.rejects(tarballToZip(chunks(gz), { limits: { maxEntries: 50 } }), /too many path components/)
})

test("doubling symlink chains resolve each link once", { timeout: 10_000 }, async () => {
  const links = Array.from({ length: 30 }, (_, i) => ({
    path: `${T}/L${i + 1}`,
    type: "2",
    linkname: `L${i}/L${i}`,
  }))
  const { files, skipped } = await zipOf(
    tgz([{ path: `${T}/ok`, data: "ok" }, { path: `${T}/L0`, type: "2", linkname: "." }, ...links]),
  )
  assert.deepEqual([...files.keys()], ["ok"])
  assert.equal(skipped.length, 31)
})

test("symlink fan-out stops at the visit budget", { timeout: 10_000 }, async () => {
  const layers = Array.from({ length: 26 }, (_, i) => [
    { path: `${T}/l${i}/a`, type: "2", linkname: `../l${i + 1}` },
    { path: `${T}/l${i}/b`, type: "2", linkname: `../l${i + 1}` },
  ]).flat()
  await assert.rejects(
    zipOf(tgz([{ path: `${T}/ok`, data: "ok" }, ...layers, { path: `${T}/l26/x`, type: "2", linkname: "nowhere" }])),
    /symlinks expand to over/,
  )
})

test("many links into one over-long chain are each answered without walking it again", {
  timeout: 10_000,
}, async () => {
  const climb = "m/".repeat(2000)
  const chain = Array.from({ length: 45 }, (_, i) => [
    { path: "PaxHeader", type: "x", data: paxRecord("linkpath", `${climb}${i === 44 ? "ok" : `c${i + 1}`}`) },
    { path: `${T}/c${i}`, type: "2", linkname: "x" },
  ]).flat()
  const fan = Array.from({ length: 40_000 }, (_, i) => ({ path: `${T}/f${i}`, type: "2", linkname: "c0" }))
  const { files, skipped } = await zipOf(
    tgz([{ path: `${T}/ok`, data: "ok" }, { path: `${T}/m`, type: "2", linkname: "." }, ...chain, ...fan]),
    { limits: { maxUnpackedBytes: 1024 * 1024 * 1024 } },
  )
  assert.equal(files.size, 40)
  assert.ok(files.has("c6") && !files.has("c5"))
  assert.equal(skipped.length, 50)
})

test("a link chain of 40 hops resolves and one of 41 does not, whichever order links are met", async () => {
  const chain = (n: number) => [
    { path: `${T}/target.txt`, data: "t" },
    ...Array.from({ length: n }, (_, i) => ({
      path: `${T}/c${i}`,
      type: "2",
      linkname: i === n - 1 ? "target.txt" : `c${i + 1}`,
    })),
  ]
  for (const [n, order] of [
    [40, 1],
    [40, -1],
    [41, 1],
    [41, -1],
  ] as const) {
    const specs = chain(n)
    const { files } = await zipOf(tgz(order === 1 ? specs : [specs[0]!, ...specs.slice(1).reverse()]))
    assert.equal(files.has("c0"), n === 40, `${n} hops, order ${order}`)
    assert.ok(files.has("c1"))
  }
})

test("the unpacked cap counts the whole archive, not each entry", async () => {
  const gz = tgz(Array.from({ length: 3 }, (_, i) => ({ path: `${T}/f${i}`, data: Buffer.alloc(400 * 1024) })))
  await assert.rejects(
    tarballToZip(chunks(gz), { limits: { maxUnpackedBytes: 1024 * 1024 } }),
    /over 1048576 bytes uncompressed/,
  )
})

test("corrupt checksums, truncated bodies and bad pax headers are source errors", async () => {
  const good = tar([{ path: `${T}/a`, data: "a".repeat(512) }])
  const corrupt = Buffer.from(good)
  corrupt[1024 + 10] = 0x41
  await assert.rejects(tarballToZip(chunks(gzipSync(corrupt))), /corrupt header/)
  await assert.rejects(tarballToZip(chunks(gzipSync(good.subarray(0, 1024 + 512 + 100)))), /truncated inside an entry/)
  const link = tar([{ path: `${T}/l`, type: "2", linkname: "a", data: Buffer.alloc(1024) }], { end: false })
  await assert.rejects(tarballToZip(chunks(gzipSync(link.subarray(0, link.length - 512)))), /truncated inside an entry/)
  const hexSize = tgz([
    { path: "PaxHeader", type: "x", data: paxRecord("size", "0x10") },
    { path: `${T}/a`, data: "a" },
  ])
  await assert.rejects(tarballToZip(chunks(hexSize)), /corrupt pax header/)
  const huge = tgz([
    { path: "PaxHeader", type: "x", data: paxRecord("comment", "c".repeat(1024 * 1024)) },
    { path: `${T}/a` },
  ])
  await assert.rejects(tarballToZip(chunks(huge)), /oversized header/)
})

test("names near Dokploy's 500-character limit count its suffixed app folder", async () => {
  const name = (n: number) => `${"a".repeat(200)}/${"b".repeat(n - 201)}`
  const { files, skipped } = await zipOf(
    tgz([
      { path: "PaxHeader", type: "x", data: paxRecord("path", `${T}/${name(398)}`) },
      { path: `${T}/x`, data: "1" },
      { path: "PaxHeader", type: "x", data: paxRecord("path", `${T}/${name(399)}`) },
      { path: `${T}/y`, data: "2" },
    ]),
  )
  assert.ok(files.has(name(398)))
  assert.ok(!files.has(name(399)))
  assert.equal(skipped.length, 1)
})

test("a repo whose every file has an illegal name says so", async () => {
  await assert.rejects(
    zipOf(tgz([{ path: `${T}/$a`, data: "a" }])),
    /only files whose names the provider cannot extract/,
  )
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

test("a kept file body owns its memory instead of pinning a shared pool slab", async () => {
  const bodies = []
  for await (const entry of readTar(chunks(tar([{ path: `${T}/a`, data: "x".repeat(600) }])), {
    maxBytes: 1 << 20,
    maxEntries: 10,
  })) {
    if (entry.type === "file") bodies.push(entry.data)
  }
  assert.deepEqual(
    bodies.map((b) => b.buffer.byteLength),
    [600],
  )
})

test("only the trailing run of slashes is stripped from a path", () => {
  assert.equal(repoPath(`${T}/a/b`), "a/b")
  assert.equal(repoPath(`${T}/a/b///`), "a/b")
  assert.equal(repoPath(`${T}/a//b/`), null)
})

test("a pre-aborted signal stops the build before the tarball is read", async () => {
  let pulled = 0
  async function* source() {
    pulled++
    yield tgz([{ path: `${T}/a`, data: "a" }])
  }
  const signal = AbortSignal.abort()
  await assert.rejects(tarballToZip(source(), { signal }), { name: "AbortError" })
  assert.equal(pulled, 0)
})

test("the signal is checked while symlinks resolve and for every zip entry", async () => {
  const files = Array.from({ length: 5000 }, (_, i) => ({ path: `${T}/f${i}`, data: "x" }))
  const signal = new AbortController().signal
  const checks = new Map<string, number>()
  signal.throwIfAborted = () => {
    const caller = new Error().stack?.split("\n")[2]?.trim().split(" ")[1] ?? "?"
    checks.set(caller, (checks.get(caller) ?? 0) + 1)
  }
  await tarballToZip(chunks(tgz(files)), { signal })
  assert.deepEqual(Object.fromEntries(checks), { materialize: 1, walk: 1, writeZip: 5000 })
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

test("limits that are not finite positive numbers fall back to the defaults", async () => {
  const gz = tgz([{ path: `${T}/big`, data: Buffer.alloc(300 * 1024 * 1024) }])
  await assert.rejects(
    tarballToZip(chunks(gz), { limits: { maxUnpackedBytes: Number.NaN, maxEntries: undefined } }),
    /over the 268435456 byte cap/,
  )
})

test("folders do not count towards the entry cap", async () => {
  const dirs = Array.from({ length: 5 }, (_, i) => ({ path: `${T}/d${i}/`, type: "5" }))
  const files = Array.from({ length: 3 }, (_, i) => ({ path: `${T}/d${i}/f`, data: "f" }))
  const out = await zipOf(tgz([...dirs, ...files]), { limits: { maxEntries: 4 } })
  assert.equal(out.files.size, 3)
})

test("an archive ends only at two zero blocks, and pax size applies to files only", async () => {
  const stray = Buffer.concat([
    tar([{ path: `${T}/a`, data: "a" }], { end: false }),
    Buffer.alloc(512),
    tar([{ path: `${T}/b`, data: "b" }]),
  ])
  await assert.rejects(tarballToZip(chunks(gzipSync(stray))), /stray zero block/)
  await assert.rejects(
    tarballToZip(chunks(gzipSync(tar([{ path: `${T}/a`, data: "a" }], { end: false })))),
    /truncated/,
  )

  const smuggled = tar([{ path: `${T}/smuggled.sh`, data: "" }], { end: false }).subarray(1024)
  const { files } = await zipOf(
    tgz([
      { path: `${T}/ok.txt`, data: "ok" },
      { path: "PaxHeader", type: "x", data: paxRecord("size", "0") },
      { path: `${T}/link`, type: "2", linkname: "ok.txt", data: smuggled },
    ]),
  )
  assert.deepEqual([...files.keys()], ["link", "ok.txt"])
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
  const sibling = await zipOf(
    tgz([
      { path: `${T}/web/a`, data: "a" },
      { path: `${T}/web2/b`, data: "b" },
    ]),
    { root: "web" },
  )
  assert.deepEqual([...sibling.files.keys()], ["a"])
  const whole = await zipOf(tgz([{ path: `${T}/a`, data: "" }]), { root: "." })
  assert.deepEqual([...whole.files.keys()], ["a"])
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

test("a renamed repo's 301 is followed once through the API, then only codeload is fetched", async () => {
  const moved = `https://api.github.com/repositories/99/tarball/${SHA}`
  const gh = fakeGitHub([
    (call) =>
      call.url.endsWith(`/repos/acme/shop/tarball/${SHA}`) ? { status: 301, headers: { location: moved } } : undefined,
    (call) =>
      call.url === moved
        ? { status: 302, headers: { location: `https://codeload.github.com/x/${SHA}?token=t` } }
        : undefined,
  ])
  const fetched: string[] = []
  const fetcher = githubSource({
    github: (id, signal) => gh.app.installation(id, signal),
    fetch: (async (input: string | URL) => {
      fetched.push(String(input))
      return new Response(tgz([{ path: `${T}/index.js`, data: "1" }]))
    }) as typeof fetch,
  })
  const out = await fetcher.fetch(repo, SHA, new AbortController().signal)
  assert.deepEqual([...unzip(out.archive).keys()], ["index.js"])
  assert.deepEqual(fetched, [`https://codeload.github.com/x/${SHA}?token=t`])

  const elsewhere = source("https://api.github.com/repositories/99/contents", () => new Response("x"))
  await assert.rejects(elsewhere.fetcher.fetch(repo, SHA, new AbortController().signal), /codeload/)
})

test("a sha that is not 40 hex characters is refused before any request", async () => {
  const { fetcher, fetched } = source(`https://codeload.github.com/x/${SHA}`, () => new Response("x"))
  for (const sha of ["main", SHA.toUpperCase(), `${SHA}0`, "../../x"]) {
    await assert.rejects(fetcher.fetch(repo, sha, new AbortController().signal), /not a commit sha/)
  }
  assert.deepEqual(fetched, [])
})

test("a 301 is followed only to this commit's id-based tarball path on the API host", async () => {
  const other = "fedcba9876543210fedcba9876543210fedcba98"
  for (const location of [
    `http://api.github.com/repositories/99/tarball/${SHA}`,
    `https://api.github.com.evil.example/repositories/99/tarball/${SHA}`,
    `https://user:pw@api.github.com/repositories/99/tarball/${SHA}`,
    `https://api.github.com/repositories/99/tarball/${other}`,
    `https://api.github.com/repositories/0/tarball/${SHA}`,
    `https://api.github.com/repositories/99/tarball/${SHA}?x=1`,
    `https://api.github.com/repos/acme/shop/tarball/${SHA}`,
  ]) {
    const gh = fakeGitHub([
      (call) =>
        call.url.endsWith(`/repos/acme/shop/tarball/${SHA}`) ? { status: 301, headers: { location } } : undefined,
      () => ({ status: 302, headers: { location: `https://codeload.github.com/x/${SHA}` } }),
    ])
    const fetcher = githubSource({
      github: (id, signal) => gh.app.installation(id, signal),
      fetch: (async () => new Response(tgz([{ path: `${T}/a`, data: "a" }]))) as unknown as typeof fetch,
    })
    await assert.rejects(fetcher.fetch(repo, SHA, new AbortController().signal), /codeload/, location)
    assert.equal(gh.apiCalls().length, 1, location)
  }
})

test("a codeload error response's body is cancelled", async () => {
  let cancelled = false
  const body = new ReadableStream({
    cancel: () => {
      cancelled = true
    },
  })
  const { fetcher } = source(`https://codeload.github.com/x/${SHA}`, () => new Response(body, { status: 404 }))
  await assert.rejects(fetcher.fetch(repo, SHA, new AbortController().signal), /codeload answered 404/)
  assert.equal(cancelled, true)
})

test("long paths from pax and gnu headers are read", async () => {
  const record = paxRecord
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
