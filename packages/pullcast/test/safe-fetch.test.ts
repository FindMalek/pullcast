import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { getEventListeners } from "node:events"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { createServer, type IncomingMessage, type Server } from "node:http"
import { createServer as createTlsServer } from "node:https"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, before, describe, test } from "node:test"
import { isForbiddenAddress, probeHealth, type Resolver, SafeFetchError, safeFetch } from "../src/net/safe-fetch.ts"

const HOST = "web-repo-pr1.preview.test"
const LOOPBACK = ["127.0.0.0/8"]
const seen: IncomingMessage[] = []
let TLS_CERT: Buffer
let TLS_KEY: Buffer
let server: Server
let tlsServer: Server
let port: number
let tlsPort: number
let healthyAfter = 0
let stallAfterFirst = 0

/** A throwaway self-signed cert for HOST, made per run so no private key is committed. */
function makeCert(): { cert: Buffer; key: Buffer } {
  const dir = mkdtempSync(join(tmpdir(), "pullcast-tls-"))
  try {
    const args = ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes"]
    args.push("-keyout", join(dir, "key.pem"), "-out", join(dir, "cert.pem"), "-days", "1")
    args.push("-subj", `/CN=${HOST}`, "-addext", `subjectAltName=DNS:${HOST}`)
    const result = spawnSync("openssl", args, { encoding: "utf8" })
    if (result.status !== 0) throw new Error(`openssl could not make a test cert: ${result.error ?? result.stderr}`)
    return { cert: readFileSync(join(dir, "cert.pem")), key: readFileSync(join(dir, "key.pem")) }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

before(async () => {
  const tls = makeCert()
  TLS_CERT = tls.cert
  TLS_KEY = tls.key
  server = createServer((req, res) => {
    seen.push(req)
    const path = new URL(req.url ?? "/", "http://x").pathname
    if (path === "/reset") return req.socket.destroy()
    if (path === "/stall-after-first") {
      if (stallAfterFirst++ > 0) return
      res.writeHead(503)
      return res.end()
    }
    if (path === "/ok") return res.end("fine")
    if (path === "/echo") {
      const chunks: Buffer[] = []
      req.on("data", (c: Buffer) => chunks.push(c))
      req.on("end", () => res.end(Buffer.concat(chunks)))
      return
    }
    if (path === "/redirect") {
      res.writeHead(302, { location: "http://169.254.169.254/latest/meta-data" })
      return res.end()
    }
    if (path === "/fail") {
      res.writeHead(503)
      return res.end("down")
    }
    if (path === "/slow") return
    if (path === "/big") {
      res.writeHead(200)
      const chunk = Buffer.alloc(64 * 1024, 97)
      for (let i = 0; i < 40; i++) res.write(chunk)
      return res.end()
    }
    if (path === "/flaky") {
      healthyAfter--
      res.writeHead(healthyAfter >= 0 ? 502 : 200)
      return res.end()
    }
    res.writeHead(404)
    res.end()
  })
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done))
  port = (server.address() as AddressInfo).port
  tlsServer = createTlsServer({ cert: TLS_CERT, key: TLS_KEY }, (req, res) => {
    seen.push(req)
    res.end("tls")
  })
  await new Promise<void>((done) => tlsServer.listen(0, "127.0.0.1", done))
  tlsPort = (tlsServer.address() as AddressInfo).port
})

after(() => {
  for (const s of [server, tlsServer]) {
    s?.closeAllConnections()
    s?.close()
  }
})

const local: Resolver = async () => [{ address: "127.0.0.1", family: 4 }]
const url = (path: string, tag?: string) => `http://${HOST}:${port}${path}${tag ? `?t=${tag}` : ""}`
const hits = (tag: string) => seen.filter((req) => req.url?.endsWith(`?t=${tag}`)).length
const resolverFor =
  (...addresses: string[]): Resolver =>
  async () =>
    addresses.map((address) => ({ address, family: address.includes(":") ? 6 : 4 }))

async function rejectsWith(promise: Promise<unknown>, code: string) {
  await assert.rejects(promise, (error: unknown) => error instanceof SafeFetchError && error.code === code)
}

describe("safeFetch", () => {
  test("returns 2xx with body and sends host header for the preview host", async () => {
    const res = await safeFetch({
      url: url("/ok"),
      allowedHost: HOST,
      allowedPort: port,
      resolve: local,
      allowedCidrs: LOOPBACK,
    })
    assert.equal(res.status, 200)
    assert.equal(res.body.toString(), "fine")
    assert.equal(seen.at(-1)?.headers.host, `${HOST}:${port}`)
  })

  test("returns 3xx as-is without following the redirect", async () => {
    const res = await safeFetch({
      url: url("/redirect", "redirect"),
      allowedHost: HOST,
      allowedPort: port,
      resolve: local,
      allowedCidrs: LOOPBACK,
    })
    assert.equal(res.status, 302)
    assert.equal(res.headers.location, "http://169.254.169.254/latest/meta-data")
    assert.equal(hits("redirect"), 1)
  })

  test("returns 5xx as a response", async () => {
    const res = await safeFetch({
      url: url("/fail"),
      allowedHost: HOST,
      allowedPort: port,
      resolve: local,
      allowedCidrs: LOOPBACK,
    })
    assert.equal(res.status, 503)
  })

  test("aborts after the total timeout", async () => {
    await rejectsWith(
      safeFetch({
        url: url("/slow"),
        allowedHost: HOST,
        allowedPort: port,
        resolve: local,
        allowedCidrs: LOOPBACK,
        timeoutMs: 100,
      }),
      "timeout",
    )
  })

  test("stops when the caller's signal aborts", async () => {
    const controller = new AbortController()
    setTimeout(() => controller.abort(), 50)
    await rejectsWith(
      safeFetch({
        url: url("/slow"),
        allowedHost: HOST,
        allowedPort: port,
        resolve: local,
        allowedCidrs: LOOPBACK,
        signal: controller.signal,
      }),
      "aborted",
    )
  })

  test("aborts when the body exceeds the cap", async () => {
    await rejectsWith(
      safeFetch({
        url: url("/big"),
        allowedHost: HOST,
        allowedPort: port,
        resolve: local,
        allowedCidrs: LOOPBACK,
        maxBodyBytes: 1024 * 1024,
      }),
      "body_too_large",
    )
  })

  test("sends method, body and secret headers to the pinned host", async () => {
    const res = await safeFetch({
      url: url("/echo"),
      allowedHost: HOST,
      allowedPort: port,
      method: "POST",
      headers: { "x-seed-token": "s3cret", "content-type": "application/json" },
      body: '{"a":1}',
      resolve: local,
      allowedCidrs: LOOPBACK,
    })
    assert.equal(res.body.toString(), '{"a":1}')
    assert.equal(seen.at(-1)?.method, "POST")
    assert.equal(seen.at(-1)?.headers["x-seed-token"], "s3cret")
  })

  test("refuses a host other than the allowed one before resolving or connecting", async () => {
    let resolved = 0
    const resolve: Resolver = async () => {
      resolved++
      return [{ address: "127.0.0.1", family: 4 }]
    }
    await rejectsWith(
      safeFetch({
        url: `http://evil.test:${port}/echo?t=evil`,
        allowedHost: HOST,
        allowedPort: port,
        headers: { "x-seed-token": "s3cret" },
        resolve,
        allowedCidrs: LOOPBACK,
      }),
      "host_mismatch",
    )
    assert.equal(resolved, 0)
    assert.equal(hits("evil"), 0)
  })

  const forbidden = [
    "127.0.0.1",
    "10.1.2.3",
    "172.16.0.1",
    "192.168.1.1",
    "169.254.1.1",
    "169.254.169.254",
    "100.64.0.1",
    "0.0.0.0",
    "224.0.0.1",
    "255.255.255.255",
    "::1",
    "::",
    "fe80::1",
    "fc00::1",
    "fd12:3456::1",
    "ff02::1",
    "::ffff:127.0.0.1",
    "::ffff:10.0.0.1",
    "0:0:0:0:0:ffff:a9fe:a9fe",
    "::ffff:c0a8:101",
    "2002:7f00:1::1",
    "2002:a9fe:a9fe::",
    "64:ff9b::a00:1",
    "64:ff9b::127.0.0.1",
    "64:ff9b:1::a00:1",
    "64:ff9b:1:c0a8:1:100::",
    "2001:0:4136:e378:8000:63bf:3fff:fdd2",
    "2001::1",
  ]
  for (const address of forbidden) {
    test(`refuses ${address}`, async () => {
      await rejectsWith(
        safeFetch({ url: url("/ok"), allowedHost: HOST, allowedPort: port, resolve: resolverFor(address) }),
        "forbidden_address",
      )
    })
  }

  test("allows 6to4 and nat64 addresses that embed a public ipv4", () => {
    assert.equal(isForbiddenAddress("2002:5db8:d822::1"), false)
    assert.equal(isForbiddenAddress("64:ff9b::5db8:d822"), false)
    assert.equal(isForbiddenAddress("2002:a00:1::1", ["10.0.0.0/8"]), false)
    assert.equal(isForbiddenAddress("2001:db9::1", ["2001::/16"]), false)
    assert.equal(isForbiddenAddress("2001:0:4136:e378::1", ["2001::/16"]), true)
  })

  test("refuses when any resolved address is forbidden", async () => {
    await rejectsWith(
      safeFetch({
        url: url("/ok"),
        allowedHost: HOST,
        allowedPort: port,
        resolve: resolverFor("93.184.216.34", "10.0.0.1"),
      }),
      "forbidden_address",
    )
  })

  test("allowed cidr opts a private range in, including its mapped form", async () => {
    const res = await safeFetch({
      url: url("/ok"),
      allowedHost: HOST,
      allowedPort: port,
      resolve: resolverFor("::ffff:127.0.0.1"),
      allowedCidrs: LOOPBACK,
    })
    assert.equal(res.status, 200)
    await rejectsWith(
      safeFetch({
        url: url("/ok"),
        allowedHost: HOST,
        allowedPort: port,
        resolve: resolverFor("10.0.0.1"),
        allowedCidrs: LOOPBACK,
      }),
      "forbidden_address",
    )
  })

  test("metadata address stays refused even inside an allowed cidr", async () => {
    await rejectsWith(
      safeFetch({
        url: url("/ok"),
        allowedHost: HOST,
        allowedPort: port,
        resolve: resolverFor("169.254.169.254"),
        allowedCidrs: ["169.254.0.0/16"],
      }),
      "forbidden_address",
    )
  })

  test("resolves once and connects to the validated address", async () => {
    let calls = 0
    const resolve: Resolver = async () => {
      calls++
      return [{ address: calls === 1 ? "127.0.0.1" : "10.0.0.1", family: 4 }]
    }
    const res = await safeFetch({
      url: url("/ok"),
      allowedHost: HOST,
      allowedPort: port,
      resolve,
      allowedCidrs: LOOPBACK,
    })
    assert.equal(res.status, 200)
    assert.equal(res.address, "127.0.0.1")
    assert.equal(calls, 1)
  })

  test("refuses a port other than the scheme default or allowed port", async () => {
    const base = { url: url("/ok", "port"), allowedHost: HOST, resolve: local, allowedCidrs: LOOPBACK }
    await rejectsWith(safeFetch(base), "host_mismatch")
    await rejectsWith(safeFetch({ ...base, allowedPort: port + 1 }), "host_mismatch")
    await rejectsWith(safeFetch({ ...base, url: `http://${HOST}/ok`, allowedPort: port }), "host_mismatch")
    await rejectsWith(safeFetch({ ...base, allowedPort: 70_000 }), "bad_request")
    assert.equal(hits("port"), 0)
  })

  test("counts dns against the total timeout", { timeout: 2_000 }, async () => {
    const hang: Resolver = () => new Promise(() => {})
    await rejectsWith(
      safeFetch({ url: url("/ok"), allowedHost: HOST, allowedPort: port, resolve: hang, timeoutMs: 100 }),
      "timeout",
    )
  })

  test("leaves no abort listener behind, however the request ends", async () => {
    const base = { allowedHost: HOST, allowedPort: port, allowedCidrs: LOOPBACK }
    const cases: [string, (signal: AbortSignal, abort: () => void) => Promise<unknown>][] = [
      ["success", (signal) => safeFetch({ ...base, url: url("/ok"), resolve: local, signal })],
      [
        "dns failure",
        (signal) =>
          safeFetch({ ...base, url: url("/ok"), resolve: async () => Promise.reject(new Error("nx")), signal }),
      ],
      [
        "abort during dns",
        (signal, abort) => {
          setTimeout(abort, 20)
          return safeFetch({ ...base, url: url("/ok"), resolve: () => new Promise(() => {}), signal })
        },
      ],
      ["request failure", (signal) => safeFetch({ ...base, url: url("/reset"), resolve: local, signal })],
      [
        "abort during the request",
        (signal, abort) => {
          setTimeout(abort, 50)
          return safeFetch({ ...base, url: url("/slow"), resolve: local, signal })
        },
      ],
    ]
    for (const [name, run] of cases) {
      const controller = new AbortController()
      await run(controller.signal, () => controller.abort()).catch(() => {})
      assert.equal(getEventListeners(controller.signal, "abort").length, 0, name)
    }
  })

  test("an abort that lands just as dns answers still rejects aborted", async () => {
    const controller = new AbortController()
    // A thenable settles the lookup first and aborts right after, so the lookup wins the race with the signal aborted.
    const resolve = (() => ({
      // biome-ignore lint/suspicious/noThenProperty: a thenable on purpose
      then(done: (addresses: { address: string; family: number }[]) => void) {
        done([{ address: "127.0.0.1", family: 4 }])
        controller.abort()
      },
    })) as unknown as Resolver
    await rejectsWith(
      safeFetch({
        url: url("/ok"),
        allowedHost: HOST,
        allowedPort: port,
        resolve,
        allowedCidrs: LOOPBACK,
        signal: controller.signal,
      }),
      "aborted",
    )
  })

  test("an abort during dns rejects right away", { timeout: 2_000 }, async () => {
    const hang: Resolver = () => new Promise(() => {})
    const controller = new AbortController()
    setTimeout(() => controller.abort(), 50)
    await rejectsWith(
      safeFetch({
        url: url("/ok"),
        allowedHost: HOST,
        allowedPort: port,
        resolve: hang,
        timeoutMs: 10_000,
        signal: controller.signal,
      }),
      "aborted",
    )
  })

  test("refuses siit and every 64:ff9b:1::/48 address, even public or allowed", () => {
    const all = ["0.0.0.0/0", "::/0"]
    assert.equal(isForbiddenAddress("::ffff:0:7f00:1"), true)
    assert.equal(isForbiddenAddress("::ffff:0:5db8:d822", all), true)
    assert.equal(isForbiddenAddress("64:ff9b:1:5db8:d822::", all), true)
    assert.equal(isForbiddenAddress("64:ff9b:1::5db8:d822", all), true)
  })

  test("refuses cloud metadata addresses even inside an allowed cidr", () => {
    const all = ["0.0.0.0/0", "::/0"]
    for (const address of ["169.254.170.2", "100.100.100.200", "fd20:ce::254", "168.63.129.16", "::ffff:a83f:8110"]) {
      assert.equal(isForbiddenAddress(address, all), true, address)
    }
  })

  test("refuses a body on GET, DELETE and HEAD", async () => {
    const base = {
      url: url("/echo", "bodyless"),
      allowedHost: HOST,
      allowedPort: port,
      resolve: local,
      allowedCidrs: LOOPBACK,
    }
    for (const method of ["GET", "DELETE", "HEAD"] as const) {
      await rejectsWith(safeFetch({ ...base, method, body: "x" }), "bad_request")
    }
    assert.equal(hits("bodyless"), 0)
  })

  test("falls back to the next validated address when connect fails", async () => {
    const res = await safeFetch({
      url: url("/ok"),
      allowedHost: HOST,
      allowedPort: port,
      resolve: resolverFor("::1", "127.0.0.1"),
      allowedCidrs: [...LOOPBACK, "::1/128"],
    })
    assert.equal(res.status, 200)
    assert.equal(res.address, "127.0.0.1")
  })

  test("wraps raw type errors as safe fetch errors", async () => {
    const base = { url: url("/ok"), allowedHost: HOST, allowedPort: port, resolve: local, allowedCidrs: LOOPBACK }
    await rejectsWith(safeFetch({ ...base, headers: { "x-a": "\u0100" } }), "bad_request")
    await rejectsWith(safeFetch({ ...base, method: "POST", body: 42 as unknown as string }), "bad_request")
    await rejectsWith(safeFetch({ ...base, allowedCidrs: [7 as unknown as string] }), "bad_request")
    await rejectsWith(safeFetch({ ...base, resolve: async () => undefined as unknown as [] }), "dns_failed")
  })

  test("refuses basic auth over plain http", async () => {
    const auth = `Basic ${Buffer.from("u:p").toString("base64")}`
    const base = {
      url: url("/ok", "basic-http"),
      allowedHost: HOST,
      allowedPort: port,
      resolve: local,
      allowedCidrs: LOOPBACK,
    }
    await rejectsWith(safeFetch({ ...base, headers: { Authorization: auth } }), "bad_request")
    const result = await probeHealth({ ...base, basicAuth: { username: "u", password: "p" } })
    assert.equal(result.state, "unhealthy")
    assert.equal(hits("basic-http"), 0)
  })

  test("https defaults to port 443 and http to 80", async () => {
    const base = { allowedHost: HOST, resolve: local, allowedCidrs: LOOPBACK, ca: TLS_CERT }
    await rejectsWith(safeFetch({ ...base, url: `https://${HOST}:${tlsPort}/ok` }), "host_mismatch")
    await rejectsWith(safeFetch({ ...base, url: `http://${HOST}:443/ok` }), "host_mismatch")
    await rejectsWith(safeFetch({ ...base, url: `https://${HOST}/ok`, allowedPort: 80 }), "host_mismatch")
    await rejectsWith(safeFetch({ ...base, url: `http://${HOST}/ok`, allowedPort: 443 }), "host_mismatch")
    const open = { allowedHost: HOST, resolve: local }
    await rejectsWith(safeFetch({ ...open, url: `https://${HOST}/ok` }), "forbidden_address")
    await rejectsWith(safeFetch({ ...open, url: `http://${HOST}/ok` }), "forbidden_address")
  })

  test("never replays a request after the connection was established", async () => {
    await rejectsWith(
      safeFetch({
        url: url("/reset", "replay"),
        allowedHost: HOST,
        allowedPort: port,
        method: "POST",
        body: "x",
        resolve: resolverFor("127.0.0.1", "::ffff:127.0.0.1"),
        allowedCidrs: LOOPBACK,
      }),
      "network",
    )
    assert.equal(hits("replay"), 1)
  })

  test("keeps resolved addresses out of error messages", async () => {
    const base = { url: url("/ok"), allowedHost: HOST, allowedPort: port }
    await assert.rejects(
      safeFetch({ ...base, resolve: resolverFor("10.9.8.7") }),
      (error: unknown) => error instanceof SafeFetchError && !error.message.includes("10.9.8.7"),
    )
    await assert.rejects(
      safeFetch({ ...base, resolve: resolverFor("::1"), allowedCidrs: ["::1/128"] }),
      (error: unknown) => error instanceof SafeFetchError && error.code === "network" && !error.message.includes("::1"),
    )
  })

  test("refuses cidr prefixes that are not digits", async () => {
    const base = { url: url("/ok"), allowedHost: HOST, allowedPort: port, resolve: resolverFor("10.0.0.1") }
    for (const cidr of ["10.0.0.0/", "::/", "10.0.0.0/+8", "10.0.0.0/ 8", "10.0.0.0/0x8"]) {
      await rejectsWith(safeFetch({ ...base, allowedCidrs: [cidr] }), "bad_request")
    }
  })

  test("treats scoped ipv6 addresses as forbidden", () => {
    assert.equal(isForbiddenAddress("fe80::1%lo0"), true)
    assert.equal(isForbiddenAddress("2606:4700::1%eth0", ["::/0"]), true)
  })

  test("rejects bad methods, crlf in headers and host overrides", async () => {
    const base = { url: url("/ok"), allowedHost: HOST, allowedPort: port, resolve: local, allowedCidrs: LOOPBACK }
    await rejectsWith(safeFetch({ ...base, method: "TRACE" as "GET" }), "bad_request")
    await rejectsWith(safeFetch({ ...base, headers: { "x-a": "1\r\nx-b: 2" } }), "bad_request")
    await rejectsWith(safeFetch({ ...base, headers: { "x a": "1" } }), "bad_request")
    await rejectsWith(safeFetch({ ...base, headers: { Host: "other.preview.test" } }), "bad_request")
    await rejectsWith(safeFetch({ ...base, headers: { "X-Forwarded-For": "10.0.0.1" } }), "bad_request")
    await rejectsWith(safeFetch({ ...base, headers: { "proxy-authorization": "x" } }), "bad_request")
    await rejectsWith(safeFetch({ ...base, url: `file:///etc/passwd` }), "bad_request")
    await rejectsWith(safeFetch({ ...base, allowedCidrs: ["10.0.0.0/33"] }), "bad_request")
  })
})

describe("probeHealth", () => {
  const clock = () => {
    let t = 0
    return {
      now: () => t,
      sleep: async (ms: number) => {
        t += ms
      },
    }
  }

  test("ready on an unfollowed redirect", async () => {
    const result = await probeHealth({
      url: url("/redirect"),
      allowedHost: HOST,
      allowedPort: port,
      resolve: local,
      allowedCidrs: LOOPBACK,
    })
    assert.deepEqual(result, { state: "ready", status: 302 })
  })

  test("retries until healthy", async () => {
    healthyAfter = 2
    const result = await probeHealth({
      url: url("/flaky"),
      allowedHost: HOST,
      allowedPort: port,
      resolve: local,
      allowedCidrs: LOOPBACK,
      ...clock(),
    })
    assert.deepEqual(result, { state: "ready", status: 200 })
  })

  test("unhealthy with the last status after the timeout", async () => {
    const result = await probeHealth({
      url: url("/fail", "last"),
      allowedHost: HOST,
      allowedPort: port,
      resolve: local,
      allowedCidrs: LOOPBACK,
      intervalMs: 3000,
      timeoutMs: 9000,
      ...clock(),
    })
    assert.deepEqual(result, { state: "unhealthy", status: 503 })
    assert.equal(hits("last"), 3)
  })

  test("does not probe until the container set changed", async () => {
    let checks = 0
    const result = await probeHealth({
      url: url("/ok", "isnew"),
      allowedHost: HOST,
      allowedPort: port,
      resolve: local,
      allowedCidrs: LOOPBACK,
      isNewContainer: async () => ++checks >= 3,
      ...clock(),
    })
    assert.deepEqual(result, { state: "ready", status: 200 })
    assert.equal(checks, 3)
    assert.equal(hits("isnew"), 1)
  })

  test("bounds a hanging new-container check by the deadline", { timeout: 2_000 }, async () => {
    const result = await probeHealth({
      url: url("/ok"),
      allowedHost: HOST,
      allowedPort: port,
      resolve: local,
      allowedCidrs: LOOPBACK,
      isNewContainer: () => new Promise(() => {}),
      timeoutMs: 100,
    })
    assert.deepEqual(result, { state: "unhealthy", error: "new container check timed out" })
  })

  test("caps each new-container check at the request timeout", { timeout: 2_000 }, async () => {
    let checks = 0
    const result = await probeHealth({
      url: url("/ok"),
      allowedHost: HOST,
      allowedPort: port,
      resolve: local,
      allowedCidrs: LOOPBACK,
      requestTimeoutMs: 50,
      isNewContainer: () => (++checks === 1 ? new Promise(() => {}) : Promise.resolve(true)),
      ...clock(),
    })
    assert.deepEqual(result, { state: "ready", status: 200 })
  })

  test("keeps the last new-container error in the result", async () => {
    const result = await probeHealth({
      url: url("/ok"),
      allowedHost: HOST,
      allowedPort: port,
      resolve: local,
      allowedCidrs: LOOPBACK,
      isNewContainer: async () => {
        throw new Error("docker down")
      },
      timeoutMs: 6000,
      ...clock(),
    })
    assert.deepEqual(result, { state: "unhealthy", error: "new container check failed: docker down" })
  })

  test("a long new-container error is cut to one short line", async () => {
    const result = await probeHealth({
      url: url("/ok"),
      allowedHost: HOST,
      allowedPort: port,
      resolve: local,
      allowedCidrs: LOOPBACK,
      isNewContainer: async () => {
        throw new Error(`docker\r\ndown ${"x".repeat(500)}`)
      },
      timeoutMs: 6000,
      ...clock(),
    })
    const error = result.state === "unhealthy" ? (result.error ?? "") : ""
    assert.match(error, /^new container check failed: docker down x+…$/)
    assert.ok(error.length <= "new container check failed: ".length + 201, `${error.length} chars`)
  })

  test("no second probe starts with less than a second left before the deadline", async () => {
    const result = await probeHealth({
      url: url("/fail", "floor"),
      allowedHost: HOST,
      allowedPort: port,
      resolve: local,
      allowedCidrs: LOOPBACK,
      intervalMs: 600,
      timeoutMs: 1_500,
      ...clock(),
    })
    assert.deepEqual(result, { state: "unhealthy", status: 503 })
    assert.equal(hits("floor"), 1)
  })

  test("a deadline-clamped timeout keeps the last real status", { timeout: 5_000 }, async () => {
    stallAfterFirst = 0
    const result = await probeHealth({
      url: url("/stall-after-first", "clamped"),
      allowedHost: HOST,
      allowedPort: port,
      resolve: local,
      allowedCidrs: LOOPBACK,
      requestTimeoutMs: 1_500,
      intervalMs: 3000,
      timeoutMs: 4000,
      ...clock(),
    })
    assert.deepEqual(result, { state: "unhealthy", status: 503 })
    assert.equal(hits("clamped"), 2)
  })

  test("https sends basic auth with a trusted ca", async () => {
    const result = await probeHealth({
      url: `https://${HOST}:${tlsPort}/ok?t=tls`,
      allowedHost: HOST,
      allowedPort: tlsPort,
      resolve: local,
      allowedCidrs: LOOPBACK,
      ca: TLS_CERT,
      basicAuth: { username: "u", password: "p" },
    })
    assert.deepEqual(result, { state: "ready", status: 200 })
    const req = seen.find((r) => r.url?.endsWith("?t=tls"))
    assert.equal(req?.headers.authorization, `Basic ${Buffer.from("u:p").toString("base64")}`)
  })

  test("a throwing new-container check means not new yet", async () => {
    let checks = 0
    const result = await probeHealth({
      url: url("/ok"),
      allowedHost: HOST,
      allowedPort: port,
      resolve: local,
      allowedCidrs: LOOPBACK,
      isNewContainer: async () => {
        if (++checks < 2) throw new Error("docker down")
        return true
      },
      ...clock(),
    })
    assert.deepEqual(result, { state: "ready", status: 200 })
  })

  test("stops on a forbidden address instead of retrying", async () => {
    let resolved = 0
    const result = await probeHealth({
      url: url("/ok"),
      allowedHost: HOST,
      allowedPort: port,
      resolve: async () => {
        resolved++
        return [{ address: "10.0.0.1", family: 4 }]
      },
      ...clock(),
    })
    assert.equal(result.state, "unhealthy")
    assert.equal(resolved, 1)
  })

  test("unhealthy when the new container never appears", async () => {
    const result = await probeHealth({
      url: url("/ok", "never"),
      allowedHost: HOST,
      allowedPort: port,
      resolve: local,
      allowedCidrs: LOOPBACK,
      isNewContainer: async () => false,
      timeoutMs: 6000,
      ...clock(),
    })
    assert.equal(result.state, "unhealthy")
    assert.equal(hits("never"), 0)
  })
})
