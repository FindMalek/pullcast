import { posix } from "node:path"
import type { WorkspaceFs } from "./fs.ts"
import {
  GLOB_LIMITS,
  type GlobBudget,
  GlobBudgetError,
  isGlob,
  matches,
  type Pattern,
  parsePattern,
  parsePnpmWorkspace,
} from "./globs.ts"
import { appKey, slugify } from "./slug.ts"

export type Framework =
  "next" | "nuxt" | "astro" | "sveltekit" | "react-router" | "remix" | "vite" | "hono" | "fastify" | "express"

export interface DiscoveredApp {
  /** Slugified and unique; the key under `apps` in pullcast.config.ts. */
  name: string
  packageName?: string
  /** Repo-relative, "." for a single-app repo. */
  dir: string
  kind: "dockerfile" | "framework" | "static"
  dockerfile?: string
  framework?: Framework
  port: number
  health: string | null
  healthReason?: string
}

export interface Discovery {
  manager: "pnpm" | "npm" | "yarn" | "bun" | "unknown"
  turbo: boolean
  monorepo: boolean
  apps: DiscoveredApp[]
  skipped: { name: string; dir: string; reason: string }[]
  /** Packages whose names slugify to the same app name; the later ones got a numeric suffix. */
  collisions: { slug: string; dirs: string[] }[]
  warnings: string[]
}

export const DISCOVERY_LIMITS = {
  depth: 8,
  dirs: 5000,
  packages: 500,
  globSteps: 2_000_000,
  healthFiles: 200,
  healthDirs: 500,
}

interface PackageJson {
  name?: unknown
  scripts?: Record<string, unknown>
  dependencies?: Record<string, unknown>
  devDependencies?: Record<string, unknown>
  workspaces?: unknown
  packageManager?: unknown
}

const FRAMEWORK_PORT: Record<Framework, number> = {
  next: 3000,
  nuxt: 3000,
  astro: 4321,
  sveltekit: 3000,
  "react-router": 3000,
  remix: 3000,
  vite: 4173,
  hono: 3000,
  fastify: 3000,
  express: 3000,
}
const API_FRAMEWORKS = new Set<Framework>(["hono", "fastify", "express"])
/** Not searched for health routes or Next pages inside a package; workspace globs only skip node_modules. */
const SKIP_DIRS = new Set(["node_modules", "dist", "build", "out", "coverage", "public"])
const SOURCE_FILE = /\.(?:[cm]?[jt]s|[jt]sx)$/
const HEALTH_PREFERENCE = ["/health", "/healthz", "/api/health", "/api/healthz"]

/** Finds deployable apps in a repo without running any of its code. */
export async function discoverApps(fs: WorkspaceFs, options: { rootName?: string } = {}): Promise<Discovery> {
  const warnings: string[] = []
  const rootNames = new Set((await fs.list("."))?.map((e) => e.name))
  const rootPkg = parseJson(await fs.readFile("package.json"))
  const turbo = rootNames.has("turbo.json")

  let rawPatterns: string[] | undefined
  if (rootNames.has("pnpm-workspace.yaml")) {
    const parsed = parsePnpmWorkspace((await fs.readFile("pnpm-workspace.yaml")) ?? "")
    rawPatterns = parsed.patterns
    if (parsed.error) {
      warnings.push(`pnpm-workspace.yaml packages not read (${clean(parsed.error)}), write it as a plain list`)
    } else if (rawPatterns.length === 0) warnings.push("pnpm-workspace.yaml has no packages list")
  } else if (rootPkg?.workspaces !== undefined) {
    rawPatterns = workspaceList(rootPkg.workspaces)
    if (!rawPatterns) warnings.push("package.json workspaces is neither a list nor { packages: [...] }")
  }
  if (turbo && !rawPatterns?.length) warnings.push("turbo.json found but no workspace packages are declared")

  const discovery: Discovery = {
    manager: detectManager(rootNames, rootPkg),
    turbo,
    monorepo: Boolean(rawPatterns?.length),
    apps: [],
    skipped: [],
    collisions: [],
    warnings,
  }

  const packages: { dir: string; pkg: PackageJson | undefined }[] = []
  if (rawPatterns?.length) {
    for (const dir of await expand(fs, rawPatterns, warnings)) {
      const pkg = parseJson(await fs.readFile(posix.join(dir, "package.json")))
      if (!pkg) warnings.push(`${clean(dir)}/package.json is not valid JSON, skipped`)
      else packages.push({ dir, pkg })
    }
  } else {
    packages.push({ dir: ".", pkg: rootPkg })
  }

  for (const { dir, pkg } of packages) {
    if (Array.from(dir).some(unsafe)) {
      discovery.skipped.push({
        name: clean(posix.basename(dir)),
        dir: clean(dir),
        reason: "directory name has control characters",
      })
      continue
    }
    const fallback = dir === "." ? (options.rootName ?? "app") : posix.basename(dir)
    const packageName = typeof pkg?.name === "string" && pkg.name !== "" ? pkg.name : undefined
    const result = await classify(fs, dir, pkg, packageName ?? fallback, fallback)
    if ("reason" in result) {
      discovery.skipped.push({ name: clean(packageName ?? fallback), dir, reason: result.reason })
    } else discovery.apps.push(packageName ? { ...result, packageName } : result)
  }
  discovery.collisions = dedupeNames(discovery.apps)
  return discovery
}

function workspaceList(value: unknown): string[] | undefined {
  const list = Array.isArray(value) ? value : (value as { packages?: unknown } | null)?.packages
  if (!Array.isArray(list)) return undefined
  return list.filter((item): item is string => typeof item === "string")
}

function detectManager(rootNames: Set<string>, pkg: PackageJson | undefined): Discovery["manager"] {
  const declared = typeof pkg?.packageManager === "string" ? pkg.packageManager.split("@")[0] : undefined
  if (declared === "pnpm" || declared === "npm" || declared === "yarn" || declared === "bun") return declared
  if (rootNames.has("pnpm-workspace.yaml") || rootNames.has("pnpm-lock.yaml")) return "pnpm"
  if (rootNames.has("yarn.lock")) return "yarn"
  if (rootNames.has("bun.lock") || rootNames.has("bun.lockb")) return "bun"
  if (rootNames.has("package-lock.json")) return "npm"
  return "unknown"
}

async function expand(fs: WorkspaceFs, rawPatterns: string[], warnings: string[]): Promise<string[]> {
  const positives: Pattern[] = []
  const negatives: Pattern[] = []
  if (rawPatterns.length > GLOB_LIMITS.patterns) {
    warnings.push(`only the first ${GLOB_LIMITS.patterns} of ${rawPatterns.length} workspace patterns are read`)
  }
  const isNegation = (raw: string) => raw.trim().startsWith("!")
  let dropped = rawPatterns.slice(GLOB_LIMITS.patterns).filter(isNegation).length
  let refusedNegation = false
  for (const raw of rawPatterns.slice(0, GLOB_LIMITS.patterns)) {
    const pattern = parsePattern(raw)
    if (typeof pattern === "string") {
      warnings.push(`workspace pattern ${clean(raw)} ${pattern}, ignored`)
      refusedNegation ||= isNegation(raw)
    } else if (!pattern.negated) positives.push(pattern)
    else if (negatives.length < GLOB_LIMITS.negations) negatives.push(pattern)
    else dropped += 1
  }
  if (dropped > 0) {
    warnings.push(`only ${GLOB_LIMITS.negations} negated workspace patterns are read, ${dropped} ignored`)
  }
  // Skipping a negation would list packages the repo excludes, so fail closed instead.
  if (dropped > 0 || refusedNegation) {
    warnings.push("a negated workspace pattern could not be read, so no packages are listed; fix the patterns")
    return []
  }

  const found = new Set<string>()
  const budget: GlobBudget = { steps: DISCOVERY_LIMITS.globSteps }
  try {
    await walkPatterns(fs, positives, negatives, found, budget, warnings)
  } catch (error) {
    if (!(error instanceof GlobBudgetError)) throw error
    warnings.push("workspace patterns took too long to match, the app list may be incomplete; simplify them")
  }
  return [...found].sort()
}

async function walkPatterns(
  fs: WorkspaceFs,
  positives: Pattern[],
  negatives: Pattern[],
  found: Set<string>,
  budget: GlobBudget,
  warnings: string[],
): Promise<void> {
  const visited = new Set<string>()
  let resolved = 0
  for (const pattern of positives) {
    const prefixLength = pattern.segments.findIndex((s) => isGlob(s))
    const prefix = prefixLength === -1 ? pattern.segments : pattern.segments.slice(0, prefixLength)
    const maxDepth = pattern.segments.includes("**") ? DISCOVERY_LIMITS.depth : pattern.segments.length
    const startReal = await fs.realpath(prefix.join("/") || ".")
    if (startReal === undefined) continue
    const queue: { logical: string[]; real: string }[] = [{ logical: prefix, real: startReal }]
    while (queue.length > 0) {
      const { logical, real } = queue.shift()!
      if (visited.size >= DISCOVERY_LIMITS.dirs) {
        warnings.push(`stopped after ${DISCOVERY_LIMITS.dirs} directories, narrow the workspace patterns`)
        return
      }
      const key = `${pattern.segments.join("/")}\0${real}`
      if (visited.has(key)) continue
      visited.add(key)
      if (
        matches(pattern.segments, logical, budget) &&
        !negatives.some((n) => matches(n.segments, logical, budget)) &&
        !found.has(real) &&
        (await fs.readFile(posix.join(real, "package.json"))) !== undefined
      ) {
        if (found.size >= DISCOVERY_LIMITS.packages) {
          warnings.push(`stopped after ${DISCOVERY_LIMITS.packages} packages`)
          return
        }
        found.add(real)
      }
      if (logical.length >= maxDepth) continue
      for (const entry of (await fs.list(real)) ?? []) {
        if (entry.name.startsWith(".") || entry.name === "node_modules" || entry.type === "file") continue
        const childLogical = [...logical, entry.name]
        let childReal = posix.join(real, entry.name)
        if (entry.type === "symlink") {
          const target = await fs.realpath(childReal)
          if (target === undefined) {
            warnings.push(
              `${clean(childLogical.join("/"))} is a symlink that does not resolve inside the repo, ignored`,
            )
            continue
          }
          if (++resolved > DISCOVERY_LIMITS.dirs) {
            warnings.push(`stopped after resolving ${DISCOVERY_LIMITS.dirs} symlinks`)
            return
          }
          childReal = target
        }
        queue.push({ logical: childLogical, real: childReal })
      }
    }
  }
}

async function classify(
  fs: WorkspaceFs,
  dir: string,
  pkg: PackageJson | undefined,
  rawName: string,
  dirName: string,
): Promise<Omit<DiscoveredApp, "packageName"> | { reason: string }> {
  const name = appKey(slugify(rawName) || slugify(dirName) || "app")
  const dockerfile = await findDockerfile(fs, dir, [name, slugify(dirName)])
  const hasIndexHtml = (await fs.readFile(posix.join(dir, "index.html"))) !== undefined
  const framework = await detectFramework(fs, dir, pkg, hasIndexHtml)
  if (!dockerfile && !framework && !hasIndexHtml) {
    return { reason: "no Dockerfile, known framework or index.html" }
  }
  const kind = dockerfile ? "dockerfile" : framework ? "framework" : "static"
  const dockerText = dockerfile ? ((await fs.readFile(dockerfile)) ?? "") : ""
  const exposed = exposedPort(dockerText)
  const port = exposed ?? (framework ? FRAMEWORK_PORT[framework] : kind === "static" ? 80 : 3000)

  const app: Omit<DiscoveredApp, "packageName"> = { name, dir, kind, port, health: "/" }
  if (dockerfile) app.dockerfile = dockerfile
  if (framework) app.framework = framework
  const healthcheck = healthcheckPath(dockerText, port)
  if (healthcheck) return { ...app, health: healthcheck }

  const pages = framework === "next" ? await nextPages(fs, dir) : "yes"
  const isWeb = kind === "static" || (framework !== undefined && !API_FRAMEWORKS.has(framework) && pages === "yes")
  if (isWeb) return app

  const route = await findHealthRoute(fs, dir)
  if (route) return { ...app, health: route }
  const why =
    pages === "unknown"
      ? "this Next app is too big to tell whether it renders pages"
      : pages === "no"
        ? "this Next app has route handlers but no pages, and no /health or /healthz route"
        : framework
          ? `no /health or /healthz route found in this ${framework} API`
          : "could not tell if this is a web app or an API"
  return { ...app, health: null, healthReason: `${why}; set health to a route that returns 2xx` }
}

async function detectFramework(
  fs: WorkspaceFs,
  dir: string,
  pkg: PackageJson | undefined,
  hasIndexHtml: boolean,
): Promise<Framework | undefined> {
  if (!pkg) return undefined
  const deps = { ...asRecord(pkg.dependencies), ...asRecord(pkg.devDependencies) }
  const has = (name: string) => Object.hasOwn(deps, name)
  const scripts = Object.values(asRecord(pkg.scripts)).filter((v): v is string => typeof v === "string")
  // A ui or rpc library often depends on next for types; an app runs next or has a next.config.
  if (has("next") && (scripts.some((s) => /(^|[\s;&|(])next(\s|$)/.test(s)) || (await hasNextConfig(fs, dir)))) {
    return "next"
  }
  if (has("nuxt")) return "nuxt"
  if (has("astro")) return "astro"
  if (has("@sveltejs/kit")) return "sveltekit"
  if (has("@react-router/dev")) return "react-router"
  if (has("@remix-run/dev")) return "remix"
  // Vite library builds (a ui package) have no index.html, so they are not apps.
  if (has("vite") && hasIndexHtml) return "vite"
  // A package that only imports a server framework is a library; an app has something to run.
  const named = asRecord(pkg.scripts)
  if (!Object.hasOwn(named, "start") && !Object.hasOwn(named, "dev")) return undefined
  if (has("hono") || has("@hono/node-server")) return "hono"
  if (has("fastify")) return "fastify"
  if (has("express")) return "express"
  return undefined
}

async function hasNextConfig(fs: WorkspaceFs, dir: string): Promise<boolean> {
  const names = new Set((await fs.list(dir))?.map((e) => e.name))
  return ["js", "mjs", "cjs", "ts", "mts"].some((ext) => names.has(`next.config.${ext}`))
}

/** Whether a Next app renders pages; `pages/api` alone does not count, "unknown" when the tree is too big. */
async function nextPages(fs: WorkspaceFs, dir: string): Promise<"yes" | "no" | "unknown"> {
  let sawRouter = false
  for (const base of ["pages", "src/pages"]) {
    const entries = await fs.list(posix.join(dir, base))
    if (entries === undefined) continue
    sawRouter = true
    if (entries.some((e) => e.name !== "api")) return "yes"
  }
  let dirs = DISCOVERY_LIMITS.healthDirs
  let exhausted = false
  const walk = async (path: string, depth: number): Promise<boolean> => {
    if (dirs-- <= 0) {
      exhausted = true
      return false
    }
    for (const entry of (await fs.list(path)) ?? []) {
      if (entry.type === "file" && /^page\.(?:[jt]sx?|mdx?)$/.test(entry.name)) return true
      if (entry.type === "dir" && depth < 8 && !SKIP_DIRS.has(entry.name)) {
        if (await walk(posix.join(path, entry.name), depth + 1)) return true
      }
    }
    return false
  }
  for (const base of ["app", "src/app"]) {
    const appDir = posix.join(dir, base)
    if ((await fs.list(appDir)) === undefined) continue
    sawRouter = true
    if (await walk(appDir, 0)) return "yes"
  }
  if (exhausted) return "unknown"
  return sawRouter ? "no" : "yes"
}

async function findDockerfile(fs: WorkspaceFs, dir: string, names: string[]): Promise<string | undefined> {
  const candidates = [posix.join(dir, "Dockerfile")]
  if (dir !== ".") {
    for (const name of new Set(names.filter(Boolean))) {
      candidates.push(`Dockerfile.${name}`, `docker/${name}/Dockerfile`)
    }
  }
  for (const candidate of candidates) {
    if ((await fs.readFile(candidate)) !== undefined) return candidate
  }
  return undefined
}

function finalStage(dockerfile: string): string[] {
  const lines = dockerfile.replace(/\\\r?\n/g, " ").split(/\r?\n/)
  const lastFrom = lines.findLastIndex((line) => /^\s*FROM\s/i.test(line))
  return lines.slice(Math.max(lastFrom, 0))
}

/** First numeric EXPOSE of the final stage. */
function exposedPort(dockerfile: string): number | undefined {
  for (const line of finalStage(dockerfile)) {
    const expose = /^\s*EXPOSE\s+(.+)$/i.exec(line)
    if (!expose) continue
    for (const token of expose[1]!.trim().split(/\s+/)) {
      const port = /^(\d{1,5})(?:\/(?:tcp|udp))?$/i.exec(token)
      const value = port ? Number(port[1]) : 0
      if (value > 0 && value < 65536) return value
    }
  }
  return undefined
}

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "0.0.0.0", "[::1]"])

/** Path the final stage's HEALTHCHECK requests on this app's own port, e.g. `curl -f http://localhost:3000/health`. */
function healthcheckPath(dockerfile: string, port: number): string | undefined {
  for (const line of finalStage(dockerfile)) {
    if (!/^\s*HEALTHCHECK\s/i.test(line) || /^\s*HEALTHCHECK\s+NONE\b/i.test(line)) continue
    for (const url of line.matchAll(/\b(https?):\/\/(\[[^\]\s]*\]|[^/\s"'`:]+)(?::(\d+))?([^\s"'`|;&]*)/g)) {
      const [, scheme, host, rawPort, rest] = url
      const urlPort = rawPort ? Number(rawPort) : scheme === "https" ? 443 : 80
      if (!LOCAL_HOSTS.has(host!.toLowerCase()) || urlPort !== port) continue
      const path = rest!.replace(/[?#].*$/, "") || "/"
      if (!/^\/[A-Za-z0-9._~\-/]*$/.test(path) || path.length > 200) continue
      if (path.includes("//") || path.split("/").some((s) => s === "." || s === "..")) continue
      return path
    }
  }
  return undefined
}

async function findHealthRoute(fs: WorkspaceFs, dir: string): Promise<string | undefined> {
  const found = new Set<string>()
  let files = DISCOVERY_LIMITS.healthFiles
  let dirs = DISCOVERY_LIMITS.healthDirs
  const walk = async (path: string, depth: number): Promise<void> => {
    if (dirs-- <= 0) return
    for (const entry of (await fs.list(path)) ?? []) {
      if (files <= 0) return
      if (entry.name.startsWith(".") || SKIP_DIRS.has(entry.name) || entry.type === "symlink") continue
      const child = posix.join(path, entry.name)
      if (entry.type === "dir") {
        if (depth < 6) await walk(child, depth + 1)
        continue
      }
      if (!SOURCE_FILE.test(entry.name)) continue
      files -= 1
      const text = (await fs.readFile(child)) ?? ""
      for (const match of text.matchAll(/["'`](\/(?:api\/)?healthz?)["'`]/g)) found.add(match[1]!)
      const relativePath = dir === "." ? child : child.slice(dir.length)
      // Next pages router: pages/api/health.ts serves /api/health.
      const page = /(?:^|\/)pages\/((?:[^/]+\/)*?)(healthz?)(?:\/index)?\.[cm]?[jt]sx?$/.exec(relativePath)
      const base = entry.name.replace(SOURCE_FILE, "")
      if (page) found.add(`/${page[1]}${page[2]}`)
      else if (base === "health" || base === "healthz") found.add(`/${base}`)
      // Next app router: app/api/health/route.ts serves /api/health; (groups) are not in the URL.
      const handler = /(?:^|\/)app\/((?:[^/]+\/)*?)(healthz?)\/route\.[cm]?[jt]sx?$/.exec(relativePath)
      if (handler) {
        const prefix = handler[1]!.split("/").filter((s) => s !== "" && !/^\(.*\)$/.test(s))
        found.add(`/${[...prefix, handler[2]].join("/")}`)
      }
    }
  }
  await walk(dir, 0)
  return HEALTH_PREFERENCE.find((route) => found.has(route))
}

function dedupeNames(apps: DiscoveredApp[]): Discovery["collisions"] {
  const groups = new Map<string, DiscoveredApp[]>()
  for (const app of apps) groups.set(app.name, [...(groups.get(app.name) ?? []), app])
  const taken = new Set(groups.keys())
  const collisions: Discovery["collisions"] = []
  for (const [slug, group] of groups) {
    if (group.length < 2) continue
    collisions.push({ slug, dirs: group.map((app) => app.dir) })
    let n = 2
    for (const app of group.slice(1)) {
      while (taken.has(appKey(slug, `-${n}`))) n += 1
      app.name = appKey(slug, `-${n}`)
      taken.add(app.name)
    }
  }
  return collisions
}

/** Control characters, line separators and bidi overrides, which can disguise text in a terminal. */
function unsafe(ch: string): boolean {
  const c = ch.codePointAt(0)!
  return (
    c < 0x20 ||
    (c >= 0x7f && c <= 0x9f) ||
    c === 0x2028 ||
    c === 0x2029 ||
    (c >= 0x202a && c <= 0x202e) ||
    (c >= 0x2066 && c <= 0x2069)
  )
}

/** Repo-controlled text shown to a terminal: no unsafe characters, bounded length. */
export function clean(text: string): string {
  return Array.from(text.slice(0, 200), (ch) => (unsafe(ch) ? "?" : ch)).join("")
}

function parseJson(text: string | undefined): PackageJson | undefined {
  if (text === undefined) return undefined
  try {
    const value: unknown = JSON.parse(text.replace(/^\uFEFF/, ""))
    return value && typeof value === "object" && !Array.isArray(value) ? (value as PackageJson) : undefined
  } catch {
    return undefined
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
}
