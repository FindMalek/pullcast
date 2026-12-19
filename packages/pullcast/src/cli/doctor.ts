import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { ConfigError, type ConfigValue, evaluateConfig, FunctionMarker, PluginCall } from "../config/evaluate.ts"
import { clean, nodeFs, type WorkspaceFs } from "../workspace/index.ts"
import { parseArgs } from "./args.ts"
import { CONFIG_FILE } from "./init.ts"

export const DOCTOR_USAGE = `usage: pullcast doctor

Checks ${CONFIG_FILE} in this directory without running it: that it parses, and that every app has a
build source in the repo and a port. Exits 1 when something is wrong.`

type Status = "pass" | "warn" | "fail"
interface Check {
  name: string
  status: Status
  detail: string
}

export async function doctor(argv: string[], cwd: string): Promise<number> {
  const args = parseArgs(argv, ["--help", "-h"])
  if (args.flags.has("--help") || args.flags.has("-h")) {
    console.log(DOCTOR_USAGE)
    return 0
  }
  if (args.errors.length > 0) {
    console.error(`${args.errors.join("\n")}\n\n${DOCTOR_USAGE}`)
    return 1
  }

  const checks = await runChecks(cwd)
  const width = Math.max(...checks.map((c) => c.name.length), "check".length)
  console.log(`${"check".padEnd(width)}  result  detail`)
  for (const check of checks) {
    console.log(`${clean(check.name).padEnd(width)}  ${check.status.padEnd(6)}  ${clean(check.detail)}`)
  }
  const failed = checks.filter((c) => c.status === "fail").length
  const warned = checks.filter((c) => c.status === "warn").length
  console.log(
    failed > 0
      ? `\n${failed} problem${failed === 1 ? "" : "s"} to fix${warned ? `, ${warned} warning${warned === 1 ? "" : "s"}` : ""}`
      : `\nall good${warned ? ` (${warned} warning${warned === 1 ? "" : "s"})` : ""}`,
  )
  return failed > 0 ? 1 : 0
}

async function runChecks(cwd: string): Promise<Check[]> {
  let source: string
  try {
    source = await readFile(join(cwd, CONFIG_FILE), "utf8")
  } catch {
    return [{ name: "config", status: "fail", detail: `no ${CONFIG_FILE} here, run pullcast init` }]
  }
  let config: ConfigValue
  try {
    config = await evaluateConfig(source)
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error
    return [{ name: "config", status: "fail", detail: error.message }]
  }
  // TODO(#4): validate against the config schema once it lands; until then only what is checked below.
  const checks: Check[] = [{ name: "config", status: "pass", detail: `${CONFIG_FILE} parses as data` }]
  const apps = record(record(config)?.apps)
  if (!apps || Object.keys(apps).length === 0) {
    checks.push({ name: "apps", status: "fail", detail: "no apps: add at least one under apps" })
    return checks
  }
  const fs = nodeFs(cwd)
  for (const [name, raw] of Object.entries(apps)) {
    checks.push(...(await checkApp(fs, name, record(raw))))
  }
  return checks
}

async function checkApp(fs: WorkspaceFs, name: string, app: Record<string, ConfigValue> | undefined): Promise<Check[]> {
  const at = `apps.${name}`
  if (!app) return [{ name: at, status: "fail", detail: "must be an object" }]
  const checks: Check[] = []
  const build = record(app.build)
  const dockerfile = build?.dockerfile
  const staticDir = build?.static
  if (typeof dockerfile === "string") {
    const found = (await fs.readFile(dockerfile)) !== undefined
    checks.push(
      found
        ? { name: `${at}.build`, status: "pass", detail: dockerfile }
        : { name: `${at}.build`, status: "fail", detail: `${dockerfile} not found in the repo` },
    )
  } else if (typeof staticDir === "string") {
    const found = (await fs.list(staticDir)) !== undefined
    checks.push(
      found
        ? { name: `${at}.build`, status: "pass", detail: `static ${staticDir}` }
        : { name: `${at}.build`, status: "fail", detail: `${staticDir} is not a directory in the repo` },
    )
  } else {
    checks.push({ name: `${at}.build`, status: "fail", detail: "needs build: { dockerfile } or build: { static }" })
  }

  const port = app.port
  checks.push(
    typeof port === "number" && Number.isInteger(port) && port > 0 && port < 65536
      ? { name: `${at}.port`, status: "pass", detail: String(port) }
      : { name: `${at}.port`, status: "fail", detail: "needs a port between 1 and 65535" },
  )

  const health = app.health
  if (typeof health === "string" && health.startsWith("/")) {
    checks.push({ name: `${at}.health`, status: "pass", detail: health })
  } else if (health === undefined || health === null) {
    checks.push({
      name: `${at}.health`,
      status: "warn",
      detail: "no health path: Ready can't tell your app's 404 from the proxy's",
    })
  } else {
    checks.push({ name: `${at}.health`, status: "fail", detail: 'must be a path starting with "/"' })
  }
  return checks
}

function record(value: ConfigValue | undefined): Record<string, ConfigValue> | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined
  if (value instanceof FunctionMarker || value instanceof PluginCall) return undefined
  return value
}
