import { randomBytes } from "node:crypto"
import { lstat, rename, rm, writeFile } from "node:fs/promises"
import { basename, join } from "node:path"
import {
  clean,
  type DiscoveredApp,
  type Discovery,
  discoverApps,
  MAX_SUGGESTED_APPS,
  nodeFs,
  suggestConfig,
} from "../workspace/index.ts"
import { parseArgs } from "./args.ts"
import { CONFIG_FILE, rootProblem } from "./root.ts"

export { CONFIG_FILE }
export const DOCS_URL = "https://pullcast.findmalek.engineer/docs"

export const INIT_USAGE = `usage: pullcast init [--dry-run] [--force] [--provider <name>] [--yes]

Finds the deployable apps in this repo and writes ${CONFIG_FILE}. Run it from the repo root. Nothing in
the repo is run.

  --dry-run          print the config instead of writing it
  --force            replace an existing ${CONFIG_FILE}
  --provider <name>  provider connection to use, as named on your Pullcast server
  --yes              accepted for scripts; init never prompts`

const EXISTS = `${CONFIG_FILE} already exists: run pullcast doctor to check it, or init --force to replace it`

export async function init(argv: string[], cwd: string): Promise<number> {
  const args = parseArgs(argv, ["--dry-run", "--force", "--yes", "--help", "-h"], ["--provider"])
  if (args.flags.has("--help") || args.flags.has("-h")) {
    console.log(INIT_USAGE)
    return 0
  }
  if (args.errors.length > 0) {
    console.error(`${args.errors.join("\n")}\n\n${INIT_USAGE}`)
    return 1
  }
  const misplaced = await rootProblem(cwd)
  if (misplaced) {
    console.error(misplaced)
    return 1
  }

  const target = join(cwd, CONFIG_FILE)
  const writing = !args.flags.has("--dry-run")
  const force = args.flags.has("--force")
  if (writing) {
    const existing = await lstat(target).catch(() => undefined)
    if (existing && !existing.isFile()) {
      console.error(`${CONFIG_FILE} is not a regular file (a symlink or something else): remove it, then run init`)
      return 1
    }
    if (existing && !force) {
      console.error(EXISTS)
      return 1
    }
  }

  const discovery = await discoverApps(nodeFs(cwd), { rootName: basename(cwd) })
  console.log(`found ${discovery.apps.length} app${discovery.apps.length === 1 ? "" : "s"} in ${layout(discovery)}`)
  for (const app of discovery.apps) console.log(`  + ${describe(app)}`)
  if (discovery.skipped.length > 0) {
    console.log("skipped")
    for (const skip of discovery.skipped) console.log(`  - ${clean(skip.name)} (${clean(skip.dir)}): ${skip.reason}`)
  }
  for (const collision of discovery.collisions) {
    console.log(`! ${collision.dirs.map(clean).join(", ")} all slugify to ${collision.slug}, later ones got a suffix`)
  }
  for (const warning of discovery.warnings) console.log(`! ${clean(warning)}`)
  if (discovery.apps.length > MAX_SUGGESTED_APPS) {
    console.log(
      `! only the first ${MAX_SUGGESTED_APPS} apps by name go in the config, add any of the other ${discovery.apps.length - MAX_SUGGESTED_APPS} by hand`,
    )
  }

  if (discovery.apps.length === 0) {
    console.error("no deployable apps found: add a Dockerfile to the app you want to preview, then run init again")
    return 1
  }

  const provider = args.values.get("--provider")
  const source = suggestConfig(discovery.apps, provider ? { provider } : {})
  const providerStep = 'add provider: "<name>", the provider connection on your Pullcast server'
  if (!writing) {
    if (!provider) console.log(`! no --provider: ${providerStep}`)
    console.log(`\n${source}`)
    return 0
  }
  if (!(await write(target, source, force))) {
    console.error(EXISTS)
    return 1
  }
  const steps = [
    ...(provider ? [] : [providerStep]),
    "read it over: anything after // needs a decision from you",
    "pullcast doctor checks it",
    `install the Pullcast GitHub App on this repo: ${DOCS_URL}/quickstart`,
    `commit ${CONFIG_FILE} and open a pull request, it previews itself`,
  ]
  console.log(`\nwrote ${CONFIG_FILE}\n\nnext steps\n${steps.map((s, i) => `  ${i + 1}. ${s}`).join("\n")}`)
  return 0
}

/**
 * False when the file appeared meanwhile and `force` is off. `wx` never follows a symlink; with `force`
 * the new file is renamed over the old path, which replaces a symlink planted after the check instead of
 * writing through it, and a failed write never leaves a truncated config behind.
 */
async function write(target: string, source: string, force: boolean): Promise<boolean> {
  if (!force) {
    try {
      await writeFile(target, source, { flag: "wx" })
      return true
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return false
      throw error
    }
  }
  const temp = `${target}.${randomBytes(6).toString("hex")}.tmp`
  try {
    await writeFile(temp, source, { flag: "wx" })
    await rename(temp, target)
  } finally {
    await rm(temp, { force: true })
  }
  return true
}

function layout(discovery: Discovery): string {
  if (!discovery.monorepo) return "a single-package repo"
  const manager = discovery.manager === "unknown" ? "a workspace" : `a ${discovery.manager} workspace`
  return `${manager}${discovery.turbo ? " with turborepo" : ""}`
}

function describe(app: DiscoveredApp): string {
  const build = app.dockerfile ?? (app.kind === "static" ? "static" : "no Dockerfile yet")
  const health = app.health ?? "no health path"
  const via = app.framework ? `${app.framework}, ` : ""
  return `${app.name} (${clean(app.dir)}): ${via}${clean(build)}, port ${app.port}, ${health}`
}
