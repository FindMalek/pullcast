#!/usr/bin/env node
const USAGE =
  "usage: pullcast serve\n\nenv: PORT (3000), HOST (0.0.0.0), PULLCAST_DATA_DIR (./data), PULLCAST_SECRET_KEY, PULLCAST_PUBLIC_URL, PULLCAST_ADMINS"
const SERVE_NODE_MAJOR = 26

async function serve(): Promise<void> {
  let server: { close(): Promise<void> } | undefined
  let stopping = false
  const stop = () => {
    if (!server) return
    server.close().then(
      () => process.exit(0),
      () => process.exit(1),
    )
  }
  const onSignal = () => {
    if (stopping) return
    stopping = true
    stop()
  }
  process.once("SIGTERM", onSignal)
  process.once("SIGINT", onSignal)
  const major = Number(process.versions.node.split(".")[0])
  if (major < SERVE_NODE_MAJOR) {
    console.error(
      `pullcast serve needs Node ${SERVE_NODE_MAJOR} or newer (node:sqlite), found ${process.versions.node}`,
    )
    process.exit(1)
  }
  const { startServer } = await import("../server/index.ts")
  const rawPort = process.env.PORT ?? "3000"
  const port = Number(rawPort)
  if (!/^\d{1,5}$/.test(rawPort) || port > 65535) {
    console.error(`invalid PORT: ${process.env.PORT}`)
    process.exit(1)
  }
  server = await startServer({
    dataDir: process.env.PULLCAST_DATA_DIR ?? "./data",
    port,
    hostname: process.env.HOST ?? "0.0.0.0",
  })
  if (stopping) stop()
}

const [command] = process.argv.slice(2)
if (command === "serve") {
  serve().catch((error: unknown) => {
    console.error(`pullcast serve failed: ${error instanceof Error ? error.message : String(error)}`)
    process.exit(1)
  })
} else if (command === "--help" || command === "-h") {
  console.log(USAGE)
} else {
  console.error(USAGE)
  process.exit(1)
}
