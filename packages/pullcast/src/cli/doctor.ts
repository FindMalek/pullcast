import { lstat } from "node:fs/promises"
import { join } from "node:path"
import { ConfigError, type ConfigValue, evaluateConfig, FunctionMarker, PluginCall } from "../config/evaluate.ts"
import { ConfigSchemaError, validateConfig } from "../config/schema.ts"
import { clean, nodeFs, type WorkspaceFs } from "../workspace/index.ts"
import { parseArgs } from "./args.ts"
import { CONFIG_FILE, rootProblem } from "./root.ts"

export const DOCTOR_USAGE = `usage: pullcast doctor

Checks ${CONFIG_FILE} at the repo root without running it: that it parses, names a provider, matches
the config schema, and that every app has a build source in the repo and a port. Exits 1 when something
is wrong.`

type Status = "pass" | "warn" | "fail"
const MAX_NAME_WIDTH = 60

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

  const misplaced = await rootProblem(cwd)
  if (misplaced) {
    console.error(misplaced)
    return 1
  }

  const checks = (await runChecks(cwd)).map((c) => ({ ...c, name: clean(c.name), detail: clean(c.detail) }))
  const width = Math.min(Math.max(...checks.map((c) => c.name.length), "check".length), MAX_NAME_WIDTH)
  console.log(`${"check".padEnd(width)}  result  detail`)
  for (const check of checks) console.log(`${check.name.padEnd(width)}  ${check.status.padEnd(6)}  ${check.detail}`)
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
  const fs = nodeFs(cwd)
  // through the repo fs: a config that is a symlink out of the repo, a FIFO, a device or over 1 MB is never read
  const source = await fs.readFile(CONFIG_FILE)
  if (source === undefined) {
    const present = await lstat(join(cwd, CONFIG_FILE)).then(
      () => true,
      () => false,
    )
    const detail = present
      ? `${CONFIG_FILE} is not a regular file in the repo under 1 MB`
      : `no ${CONFIG_FILE} here, run pullcast init`
    return [{ name: "config", status: "fail", detail }]
  }
  let config: ConfigValue
  try {
    config = await evaluateConfig(source)
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error
    return [{ name: "config", status: "fail", detail: error.message }]
  }
  const checks: Check[] = [{ name: "config", status: "pass", detail: `${CONFIG_FILE} parses as data` }]
  const provider = record(config)?.provider
  checks.push(
    provider === undefined
      ? { name: "provider", status: "fail", detail: 'no provider: add provider: "<name>" from your Pullcast server' }
      : typeof provider === "string"
        ? { name: "provider", status: "pass", detail: provider }
        : { name: "provider", status: "fail", detail: "provider must be a string" },
  )
  try {
    validateConfig(config)
    checks.push({ name: "schema", status: "pass", detail: "matches the config schema" })
  } catch (error) {
    if (!(error instanceof ConfigSchemaError)) throw error
    for (const issue of error.issues) {
      if (issue.path === "provider" && provider === undefined) continue
      if (issue.path === "provider") checks[1] = { name: "provider", status: "fail", detail: issue.message }
      else checks.push({ name: issue.path || "config", status: "fail", detail: issue.message })
    }
  }
  const apps = record(record(config)?.apps)
  if (!apps || Object.keys(apps).length === 0) {
    checks.push({ name: "apps", status: "fail", detail: "no apps: add at least one under apps" })
    return checks
  }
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
  const railpack = build?.railpack
  const path = typeof dockerfile === "string" ? dockerfile : typeof staticDir === "string" ? staticDir : undefined
  const badPath = path === undefined ? undefined : pathProblem(path)
  if (badPath) {
    checks.push({ name: `${at}.build`, status: "fail", detail: badPath })
  } else if (typeof dockerfile === "string") {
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
  } else if (railpack !== undefined) {
    checks.push({ name: `${at}.build`, status: "pass", detail: "railpack" })
  } else {
    checks.push({
      name: `${at}.build`,
      status: "fail",
      detail: "needs build: { dockerfile }, { static } or { railpack }",
    })
  }

  const port = app.port ?? (typeof staticDir === "string" ? 80 : undefined)
  checks.push(
    typeof port === "number" && Number.isInteger(port) && port > 0 && port < 65536
      ? { name: `${at}.port`, status: "pass", detail: String(port) }
      : { name: `${at}.port`, status: "fail", detail: "needs a port between 1 and 65535" },
  )

  const health = app.health
  if (typeof health === "string" && health.startsWith("/")) {
    checks.push({ name: `${at}.health`, status: "pass", detail: health })
  } else if (health === false) {
    checks.push({ name: `${at}.health`, status: "pass", detail: "off: Ready once the provider is done" })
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

/** The server builds on Linux from the repo root, so only relative posix paths inside the repo work there. */
function pathProblem(path: string): string | undefined {
  if (path.includes("\\")) return `${path}: use / in paths, not \\`
  if (path.startsWith("/") || /^[A-Za-z]:/.test(path)) return `${path}: must be relative to the repo root`
  if (path.split("/").includes("..")) return `${path}: must stay inside the repo, no ..`
  return undefined
}

function record(value: ConfigValue | undefined): Record<string, ConfigValue> | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined
  if (value instanceof FunctionMarker || value instanceof PluginCall) return undefined
  return value
}
