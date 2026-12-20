#!/usr/bin/env node
import { doctor } from "./doctor.ts"
import { init } from "./init.ts"

const USAGE = `usage: pullcast <command>

  init     find the apps in this repo and write pullcast.config.ts
  doctor   check pullcast.config.ts
  serve    run the Pullcast server

pullcast <command> --help for its options.
serve env: PORT (3000), HOST (0.0.0.0), PULLCAST_DATA_DIR (./data), PULLCAST_SECRET_KEY,
  PULLCAST_PUBLIC_URL, PULLCAST_ADMINS, PULLCAST_PREVIEW_DOMAIN, PULLCAST_CONNECTION (dokploy),
  PULLCAST_DOKPLOY_SERVER_ID`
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

const [command, ...rest] = process.argv.slice(2)
const local = command === "init" ? init : command === "doctor" ? doctor : undefined
if (local) {
  local(rest, process.cwd()).then(
    (code) => {
      process.exitCode = code
    },
    (error: unknown) => {
      console.error(`pullcast ${command} failed: ${error instanceof Error ? error.message : String(error)}`)
      process.exitCode = 1
    },
  )
} else if (command === "serve" && rest.length === 1 && (rest[0] === "--help" || rest[0] === "-h")) {
  console.log(USAGE)
} else if (command === "serve" && rest.length > 0) {
  console.error(`unknown option ${rest[0]}\n\n${USAGE}`)
  process.exitCode = 1
} else if (command === "serve") {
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
