import assert from "node:assert/strict"
import { createServer, type IncomingMessage, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { after, before, describe, test } from "node:test"
import { isForbiddenAddress, probeHealth, type Resolver, SafeFetchError, safeFetch } from "../src/net/safe-fetch.ts"

const HOST = "web-repo-pr1.preview.test"
const LOOPBACK = ["127.0.0.0/8"]
const seen: IncomingMessage[] = []
let server: Server
let port: number
let healthyAfter = 0

before(async () => {
  server = createServer((req, res) => {
    seen.push(req)
    const path = req.url ?? "/"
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
})

after(() => {
  server.closeAllConnections()
  server.close()
})

const local: Resolver = async () => [{ address: "127.0.0.1", family: 4 }]
const url = (path: string) => `http://${HOST}:${port}${path}`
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
    const before = seen.length
    const res = await safeFetch({
      url: url("/redirect"),
      allowedHost: HOST,
      allowedPort: port,
      resolve: local,
      allowedCidrs: LOOPBACK,
    })
    assert.equal(res.status, 302)
    assert.equal(res.headers.location, "http://169.254.169.254/latest/meta-data")
    assert.equal(seen.length, before + 1)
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
    const before = seen.length
    let resolved = 0
    const resolve: Resolver = async () => {
      resolved++
      return [{ address: "127.0.0.1", family: 4 }]
    }
    await rejectsWith(
      safeFetch({
        url: `http://evil.test:${port}/echo`,
        allowedHost: HOST,
        allowedPort: port,
        headers: { "x-seed-token": "s3cret" },
        resolve,
        allowedCidrs: LOOPBACK,
      }),
      "host_mismatch",
    )
    assert.equal(resolved, 0)
    assert.equal(seen.length, before)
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
    const before = seen.length
    const base = { url: url("/ok"), allowedHost: HOST, resolve: local, allowedCidrs: LOOPBACK }
    await rejectsWith(safeFetch(base), "host_mismatch")
    await rejectsWith(safeFetch({ ...base, allowedPort: port + 1 }), "host_mismatch")
    await rejectsWith(safeFetch({ ...base, url: `http://${HOST}/ok`, allowedPort: port }), "host_mismatch")
    await rejectsWith(safeFetch({ ...base, allowedPort: 70_000 }), "bad_request")
    assert.equal(seen.length, before)
  })

  test("counts dns against the total timeout", { timeout: 2_000 }, async () => {
    const hang: Resolver = () => new Promise(() => {})
    await rejectsWith(
      safeFetch({ url: url("/ok"), allowedHost: HOST, allowedPort: port, resolve: hang, timeoutMs: 100 }),
      "timeout",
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
    const before = seen.length
    const base = { url: url("/echo"), allowedHost: HOST, allowedPort: port, resolve: local, allowedCidrs: LOOPBACK }
    for (const method of ["GET", "DELETE", "HEAD"] as const) {
      await rejectsWith(safeFetch({ ...base, method, body: "x" }), "bad_request")
    }
    assert.equal(seen.length, before)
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
    const before = seen.length
    const auth = `Basic ${Buffer.from("u:p").toString("base64")}`
    const base = { url: url("/ok"), allowedHost: HOST, allowedPort: port, resolve: local, allowedCidrs: LOOPBACK }
    await rejectsWith(safeFetch({ ...base, headers: { Authorization: auth } }), "bad_request")
    const result = await probeHealth({ ...base, basicAuth: { username: "u", password: "p" } })
    assert.equal(result.state, "unhealthy")
    assert.equal(seen.length, before)
  })

  test("rejects bad methods, crlf in headers and host overrides", async () => {
    const base = { url: url("/ok"), allowedHost: HOST, allowedPort: port, resolve: local, allowedCidrs: LOOPBACK }
    await rejectsWith(safeFetch({ ...base, method: "TRACE" as "GET" }), "bad_request")
    await rejectsWith(safeFetch({ ...base, headers: { "x-a": "1\r\nx-b: 2" } }), "bad_request")
    await rejectsWith(safeFetch({ ...base, headers: { "x a": "1" } }), "bad_request")
    await rejectsWith(safeFetch({ ...base, headers: { Host: "other.preview.test" } }), "bad_request")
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
    const before = seen.length
    const result = await probeHealth({
      url: url("/fail"),
      allowedHost: HOST,
      allowedPort: port,
      resolve: local,
      allowedCidrs: LOOPBACK,
      intervalMs: 3000,
      timeoutMs: 9000,
      ...clock(),
    })
    assert.deepEqual(result, { state: "unhealthy", status: 503 })
    assert.equal(seen.length - before, 4)
  })

  test("does not probe until the container set changed", async () => {
    const before = seen.length
    let checks = 0
    const result = await probeHealth({
      url: url("/ok"),
      allowedHost: HOST,
      allowedPort: port,
      resolve: local,
      allowedCidrs: LOOPBACK,
      isNewContainer: async () => ++checks >= 3,
      ...clock(),
    })
    assert.deepEqual(result, { state: "ready", status: 200 })
    assert.equal(checks, 3)
    assert.equal(seen.length - before, 1)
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
    assert.equal(result.state, "unhealthy")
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
    const before = seen.length
    const result = await probeHealth({
      url: url("/ok"),
      allowedHost: HOST,
      allowedPort: port,
      resolve: local,
      allowedCidrs: LOOPBACK,
      isNewContainer: async () => false,
      timeoutMs: 6000,
      ...clock(),
    })
    assert.equal(result.state, "unhealthy")
    assert.equal(seen.length, before)
  })
})
