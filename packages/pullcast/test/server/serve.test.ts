import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import { createHmac, randomBytes } from "node:crypto"
import { chmodSync, mkdtempSync, rmSync } from "node:fs"
import { request } from "node:http"
import { connect } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import {
  createLogger,
  createSecretStore,
  dataDirError,
  type Job,
  openDatabase,
  startServer,
} from "../../src/server/index.ts"
import { saveSettings } from "../../src/server/settings.ts"

test("a replayed webhook over HTTP reaches the job handler", async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), "pullcast-serve-"))
  t.after(() => rmSync(dataDir, { recursive: true, force: true }))
  const lines: string[] = []
  let deliver: (job: Job) => void = () => {}
  const handled = new Promise<Job>((resolve) => {
    deliver = resolve
  })
  const key = randomBytes(32)
  const seed = openDatabase(join(dataDir, "pullcast.db"))
  saveSettings(createSecretStore(seed, key), {
    allow: { entries: [{ kind: "account", id: 1001, name: "acme" }], legacy: [] },
  })
  seed.close()
  const server = await startServer({
    dataDir,
    port: 0,
    hostname: "127.0.0.1",
    env: { PULLCAST_SECRET_KEY: key.toString("base64"), PULLCAST_WEBHOOK_SECRET: "s3cret" },
    log: createLogger((line) => lines.push(line)),
    handler: async (job) => deliver(job),
  })
  t.after(() => server.close())
  const base = `http://127.0.0.1:${server.address.port}`

  assert.equal((await fetch(`${base}/healthz`)).status, 200)

  const push = (owner: string, delivery: string, ownerId = 1001) => {
    const body = JSON.stringify({
      action: "synchronize",
      number: 4,
      repository: { id: 7, name: "shop", owner: { login: owner, id: ownerId } },
    })
    return fetch(`${base}/webhooks/github`, {
      method: "POST",
      body,
      headers: {
        "x-github-event": "pull_request",
        "x-github-delivery": delivery,
        "x-hub-signature-256": `sha256=${createHmac("sha256", "s3cret").update(body).digest("hex")}`,
      },
    })
  }
  assert.equal((await push("evil", "replay-0", 2002)).status, 204, "outside the stored allowlist")
  assert.equal((await push("acme", "replay-00", 2002)).status, 204, "an account renamed onto an allowed login")
  assert.equal((await push("acme", "replay-1")).status, 202)
  const job = await handled
  assert.equal(job.kind, "github.pull_request")
  assert.ok(!lines.join("\n").includes("s3cret"))

  const declared = await new Promise<{ status: string; closed: boolean }>((resolve) => {
    const socket = connect(server.address.port, "127.0.0.1")
    let response = ""
    socket.on("data", (chunk) => {
      response += chunk.toString()
    })
    socket.on("error", () => {})
    socket.on("close", () => resolve({ status: response.split("\r\n")[0] ?? "", closed: true }))
    socket.write("POST /webhooks/github HTTP/1.1\r\nHost: x\r\nContent-Length: 50000000\r\n\r\n")
  })
  assert.match(declared.status, / 413 /)

  const sent = await new Promise<number>((resolve) => {
    const req = request({
      host: "127.0.0.1",
      port: server.address.port,
      method: "POST",
      path: "/webhooks/github",
      headers: { "transfer-encoding": "chunked" },
    })
    const chunk = Buffer.alloc(256 * 1024, 0x61)
    let count = 0
    let closed = false
    req.on("error", () => {})
    req.on("close", () => {
      closed = true
      resolve(count)
    })
    const pump = () => {
      while (!closed && count < 64) {
        count++
        if (!req.write(chunk)) return void req.once("drain", pump)
      }
      if (!closed) req.end()
    }
    pump()
  })
  assert.ok(sent < 64, `server kept reading a chunked flood (${sent} chunks)`)
})

test("serve refuses an empty PORT instead of binding a random one", () => {
  const cli = fileURLToPath(new URL("../../src/cli/index.ts", import.meta.url))
  const result = spawnSync(process.execPath, [cli, "serve"], { env: { ...process.env, PORT: "" }, encoding: "utf8" })
  assert.equal(result.status, 1)
  assert.match(result.stderr, /invalid PORT/)
})

test("close drops a stalled request after the grace period", { timeout: 10_000 }, async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), "pullcast-close-"))
  t.after(() => rmSync(dataDir, { recursive: true, force: true }))
  const server = await startServer({
    dataDir,
    port: 0,
    hostname: "127.0.0.1",
    env: { PULLCAST_SECRET_KEY: randomBytes(32).toString("base64"), PULLCAST_WEBHOOK_SECRET: "s3cret" },
    log: createLogger(() => {}),
    closeTimeoutMs: 200,
  })
  const socket = connect(server.address.port, "127.0.0.1")
  // If close regresses, the open socket would keep the server and the test process alive past the timeout.
  t.after(() => socket.destroy())
  socket.on("error", () => {})
  await new Promise((resolve) => socket.once("connect", resolve))
  socket.write("POST /webhooks/github HTTP/1.1\r\nHost: x\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nhello\r\n")
  await new Promise((resolve) => setTimeout(resolve, 50))
  const started = Date.now()
  await server.close()
  assert.ok(Date.now() - started < 2000, `close took ${Date.now() - started} ms`)
})

test("serve exits 0 on SIGTERM", async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), "pullcast-sigterm-"))
  t.after(() => rmSync(dataDir, { recursive: true, force: true }))
  const cli = fileURLToPath(new URL("../../src/cli/index.ts", import.meta.url))
  const child = spawn(process.execPath, [cli, "serve"], {
    env: { ...process.env, PORT: "0", HOST: "127.0.0.1", PULLCAST_DATA_DIR: dataDir },
    stdio: ["ignore", "pipe", "pipe"],
  })
  await new Promise<void>((resolve) => {
    child.stdout.on("data", (chunk: Buffer) => {
      if (chunk.toString().includes("pullcast server listening")) resolve()
    })
  })
  child.kill("SIGTERM")
  const [code, signal] = await new Promise<[number | null, string | null]>((resolve) =>
    child.once("exit", (c, s) => resolve([c, s])),
  )
  assert.deepEqual([code, signal], [0, null])
})

test("every response carries the secure headers; private pages are not cached", async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), "pullcast-headers-"))
  t.after(() => rmSync(dataDir, { recursive: true, force: true }))
  const server = await startServer({
    dataDir,
    port: 0,
    hostname: "127.0.0.1",
    env: { PULLCAST_SECRET_KEY: randomBytes(32).toString("base64") },
    log: createLogger(() => {}),
  })
  t.after(() => server.close())
  const base = `http://127.0.0.1:${server.address.port}`
  for (const path of ["/healthz", "/nope", "/setup", "/admin"]) {
    const res = await fetch(`${base}${path}`)
    assert.equal(res.headers.get("strict-transport-security"), "max-age=31536000", path)
    assert.equal(res.headers.get("x-content-type-options"), "nosniff", path)
    assert.equal(res.headers.get("referrer-policy"), "no-referrer", path)
    assert.equal(res.headers.get("x-frame-options"), "DENY", path)
  }
  assert.equal((await fetch(`${base}/admin`)).headers.get("cache-control"), "no-store")
  assert.equal((await fetch(`${base}/admin/nope`)).headers.get("cache-control"), "no-store")
  assert.equal((await fetch(`${base}/auth/login`)).headers.get("cache-control"), "no-store")
  assert.equal((await fetch(`${base}/healthz`)).headers.get("cache-control"), null)
})

test("a data directory the server can't write names the uid to fix", { skip: process.getuid?.() === 0 }, async (t) => {
  const parent = mkdtempSync(join(tmpdir(), "pullcast-eacces-"))
  chmodSync(parent, 0o500)
  t.after(() => {
    chmodSync(parent, 0o700)
    rmSync(parent, { recursive: true, force: true })
  })
  await assert.rejects(
    startServer({ dataDir: join(parent, "data"), port: 0, env: {}, log: createLogger(() => {}) }),
    /cannot write to the data directory .*EACCES.*uid \d+/,
  )
})

test("a key that doesn't match points at the existing secret.key", async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), "pullcast-keyfile-"))
  t.after(() => rmSync(dataDir, { recursive: true, force: true }))
  const first = await startServer({ dataDir, port: 0, hostname: "127.0.0.1", env: {}, log: createLogger(() => {}) })
  await first.close()
  await assert.rejects(
    startServer({
      dataDir,
      port: 0,
      hostname: "127.0.0.1",
      env: { PULLCAST_SECRET_KEY: randomBytes(32).toString("base64") },
      log: createLogger(() => {}),
    }),
    /secret\.key exists/,
  )
  const again = await startServer({ dataDir, port: 0, hostname: "127.0.0.1", env: {}, log: createLogger(() => {}) })
  await again.close()
})

test("a request that finishes during shutdown doesn't hold its keep-alive connection open", {
  timeout: 15_000,
}, async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), "pullcast-sweep-"))
  t.after(() => rmSync(dataDir, { recursive: true, force: true }))
  const server = await startServer({
    dataDir,
    port: 0,
    hostname: "127.0.0.1",
    env: { PULLCAST_SECRET_KEY: randomBytes(32).toString("base64"), PULLCAST_WEBHOOK_SECRET: "s3cret" },
    log: createLogger(() => {}),
    closeTimeoutMs: 8_000,
  })
  const socket = connect(server.address.port, "127.0.0.1")
  t.after(() => socket.destroy())
  socket.on("error", () => {})
  await new Promise((resolve) => socket.once("connect", resolve))
  socket.write(
    "POST /webhooks/github HTTP/1.1\r\nHost: x\r\nConnection: keep-alive\r\nTransfer-Encoding: chunked\r\n\r\n2\r\n{}\r\n",
  )
  await new Promise((resolve) => setTimeout(resolve, 50))
  const started = Date.now()
  const closing = server.close()
  await new Promise((resolve) => setTimeout(resolve, 100))
  socket.write("0\r\n\r\n")
  await closing
  assert.ok(Date.now() - started < 2_000, `close waited ${Date.now() - started} ms on an idle keep-alive socket`)
})

test("a database the server can open but not write names the fix", { skip: process.getuid?.() === 0 }, async (t) => {
  const parent = mkdtempSync(join(tmpdir(), "pullcast-rodb-"))
  const dataDir = join(parent, "data")
  t.after(() => {
    chmodSync(dataDir, 0o700)
    rmSync(parent, { recursive: true, force: true })
  })
  const env = { PULLCAST_SECRET_KEY: randomBytes(32).toString("base64") }
  const first = await startServer({ dataDir, port: 0, hostname: "127.0.0.1", env, log: createLogger(() => {}) })
  await first.close()
  chmodSync(dataDir, 0o500)
  await assert.rejects(
    startServer({ dataDir, port: 0, hostname: "127.0.0.1", env, log: createLogger(() => {}) }),
    /cannot write to the data directory/,
  )
})

test("data directory errors name the fix that fits the cause", () => {
  const errno = (code: string) => Object.assign(new Error(code), { code })
  const sqlite = (errcode: number, message: string) =>
    Object.assign(new Error(message), { code: "ERR_SQLITE_ERROR", errcode })
  const text = (error: unknown) => (error instanceof Error ? error.message : "")
  assert.match(text(dataDirError(errno("EROFS"), "/data")), /read-only filesystem \(EROFS\).*Mount a writable volume/)
  assert.match(text(dataDirError(errno("EACCES"), "/data")), /chown -R 1000:1000/)
  // SQLITE_READONLY_DIRECTORY (1544) in a non-English build still reads as read-only by its code.
  assert.match(
    text(dataDirError(sqlite(1544, "Datenbank schreibgeschützt"), "/data")),
    /cannot write.*Datenbank schreibgeschützt.*chown/,
  )
  const cantOpen = text(dataDirError(sqlite(14, "unable to open database file"), "/data"))
  assert.match(cantOpen, /cannot open \/data\/pullcast\.db/)
  assert.doesNotMatch(cantOpen, /chown/)
  const other = errno("ENOSPC")
  assert.equal(dataDirError(other, "/data"), other)
})
