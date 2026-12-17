import assert from "node:assert/strict"
import { createHmac, randomBytes } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { createLogger, type Job, startServer } from "../../src/server/index.ts"

test("a replayed webhook over HTTP reaches the job handler", async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), "pullcast-serve-"))
  t.after(() => rmSync(dataDir, { recursive: true, force: true }))
  const lines: string[] = []
  let deliver: (job: Job) => void = () => {}
  const handled = new Promise<Job>((resolve) => {
    deliver = resolve
  })
  const server = await startServer({
    dataDir,
    port: 0,
    hostname: "127.0.0.1",
    env: { PULLCAST_SECRET_KEY: randomBytes(32).toString("base64"), PULLCAST_WEBHOOK_SECRET: "s3cret" },
    log: createLogger((line) => lines.push(line)),
    handler: async (job) => deliver(job),
  })
  t.after(() => server.close())
  const base = `http://127.0.0.1:${server.address.port}`

  assert.equal((await fetch(`${base}/healthz`)).status, 200)

  const body = JSON.stringify({ action: "synchronize", number: 4, repository: { id: 7 } })
  const res = await fetch(`${base}/webhooks/github`, {
    method: "POST",
    body,
    headers: {
      "x-github-event": "pull_request",
      "x-github-delivery": "replay-1",
      "x-hub-signature-256": `sha256=${createHmac("sha256", "s3cret").update(body).digest("hex")}`,
    },
  })
  assert.equal(res.status, 202)
  const job = await handled
  assert.equal(job.kind, "github.pull_request")
  assert.ok(!lines.join("\n").includes("s3cret"))
})
