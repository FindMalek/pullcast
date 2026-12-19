import { lstat, writeFile } from "node:fs/promises"
import { basename, join } from "node:path"
import { clean, type DiscoveredApp, discoverApps, nodeFs, suggestConfig } from "../workspace/index.ts"
import { parseArgs } from "./args.ts"

export const CONFIG_FILE = "pullcast.config.ts"
export const DOCS_URL = "https://pullcast.findmalek.engineer/docs"

export const INIT_USAGE = `usage: pullcast init [--dry-run] [--force] [--provider <name>] [--yes]

Finds the deployable apps in this repo and writes ${CONFIG_FILE}. Nothing in the repo is run.

  --dry-run          print the config instead of writing it
  --force            overwrite an existing ${CONFIG_FILE}
  --provider <name>  provider connection to use, as named on your Pullcast server
  --yes              accepted for scripts; init never prompts`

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

  const target = join(cwd, CONFIG_FILE)
  const writing = !args.flags.has("--dry-run")
  if (writing && !args.flags.has("--force") && (await exists(target))) {
    console.error(`${CONFIG_FILE} already exists: run pullcast doctor to check it, or init --force to replace it`)
    return 1
  }

  const discovery = await discoverApps(nodeFs(cwd), { rootName: basename(cwd) })
  const layout = discovery.monorepo
    ? `${discovery.manager} workspace${discovery.turbo ? " with turborepo" : ""}`
    : "single-package repo"
  console.log(`found ${discovery.apps.length} app${discovery.apps.length === 1 ? "" : "s"} in a ${layout}`)
  for (const app of discovery.apps) console.log(`  + ${describe(app)}`)
  if (discovery.skipped.length > 0) {
    console.log("skipped")
    for (const skip of discovery.skipped) console.log(`  - ${clean(skip.name)} (${clean(skip.dir)}): ${skip.reason}`)
  }
  for (const collision of discovery.collisions) {
    console.log(`! ${collision.dirs.map(clean).join(", ")} all slugify to ${collision.slug}, later ones got a suffix`)
  }
  for (const warning of discovery.warnings) console.log(`! ${clean(warning)}`)

  if (discovery.apps.length === 0) {
    console.error("no deployable apps found: add a Dockerfile to the app you want to preview, then run init again")
    return 1
  }

  const provider = args.values.get("--provider")
  const source = suggestConfig(discovery.apps, provider ? { provider } : {})
  if (!writing) {
    console.log(`\n${source}`)
    return 0
  }
  try {
    await writeFile(target, source, { flag: args.flags.has("--force") ? "w" : "wx" })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
    console.error(`${CONFIG_FILE} already exists: run pullcast doctor to check it, or init --force to replace it`)
    return 1
  }
  console.log(`\nwrote ${CONFIG_FILE}

next steps
  1. read it over: lines starting with // need a decision from you
  2. pullcast doctor checks it
  3. install the Pullcast GitHub App on this repo: ${DOCS_URL}/quickstart
  4. commit ${CONFIG_FILE} and open a pull request, it previews itself`)
  return 0
}

function describe(app: DiscoveredApp): string {
  const build = app.dockerfile ?? (app.kind === "static" ? "static" : "no Dockerfile yet")
  const health = app.health ?? "no health path"
  const via = app.framework ? `${app.framework}, ` : ""
  return `${app.name} (${clean(app.dir)}): ${via}${clean(build)}, port ${app.port}, ${health}`
}

async function exists(path: string): Promise<boolean> {
  return lstat(path).then(
    () => true,
    () => false,
  )
}
