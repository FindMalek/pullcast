import { isRefusedHeader } from "../net/headers.ts"
import { type ConfigValue, FunctionMarker, PluginCall } from "./markers.ts"
import { checkTemplate, hookPathProblem, type TemplateRules, type TemplateScope } from "./template.ts"

/**
 * Validates what `evaluateConfig` read from `pullcast.config.ts` into a `PreviewConfig`. Every problem is reported
 * with its path (`apps.web.env.API_URL`), unknown keys included, so a typo fails when the config is read.
 */

export type EnvValue = { kind: "plain"; template: string } | { kind: "secret"; name: string; buildArg: boolean }

export type HeaderValue = { kind: "plain"; template: string } | { kind: "secret"; name: string }

export type BuildConfig =
  | { kind: "dockerfile"; dockerfile: string; context?: string }
  | { kind: "static"; dir: string }
  | { kind: "railpack"; package?: string; buildCmd?: string; startCmd?: string }

export interface HookConfig {
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE"
  /** A path template on the app's own preview host. */
  path: string
  headers: Record<string, HeaderValue>
}

export type HookName = "afterDeploy" | "beforeTeardown"

export type FieldConfig =
  | { kind: "static"; label: string; value: string; secret: boolean }
  /** A function field: never run by the server, filled in by the GitHub Action. */
  | { kind: "action"; line: number }

export interface PluginConfig {
  name: string
  options: ConfigValue
}

export interface AppConfig {
  /** The app's key in `apps`. */
  name: string
  build: BuildConfig
  port: number
  /** Path probed before Ready; `false` means Ready as soon as the provider is done. */
  health: string | false | undefined
  /** Command the provider runs in the container as its health check, or false for none. */
  healthCheck: string | false | undefined
  memoryMb: number
  dependsOn: string[]
  env: Record<string, EnvValue>
  hooks: Partial<Record<HookName, HookConfig>>
  fields: FieldConfig[]
  plugins: PluginConfig[]
  protect: boolean
}

export interface PreviewConfig {
  provider: string
  skip: { drafts: boolean; bots: boolean; paths: string[] }
  apps: Record<string, AppConfig>
}

export interface SchemaIssue {
  path: string
  message: string
}

export class ConfigSchemaError extends Error {
  readonly issues: SchemaIssue[]

  /** Paths and messages can echo attacker-chosen keys, so each is clipped and the message stays under ~4 KB. */
  constructor(issues: SchemaIssue[]) {
    const clipped = issues.map((i) => ({ path: clip(i.path), message: clip(i.message) }))
    const lines: string[] = []
    let size = 0
    for (const i of clipped.slice(0, 10)) {
      const line = i.path ? `${i.path}: ${i.message}` : i.message
      if (size + line.length > 3500) break
      lines.push(line)
      size += line.length + 1
    }
    const more = clipped.length - lines.length
    super(`invalid pullcast config:\n${lines.join("\n")}${more > 0 ? `\n...and ${more} more` : ""}`)
    this.issues = clipped
  }
}

function clip(text: string): string {
  return text.length > 500 ? `${text.slice(0, 500)}...` : text
}

export const SCHEMA_LIMITS = {
  apps: 20,
  env: 100,
  fields: 20,
  headers: 20,
  plugins: 10,
  skipPaths: 100,
  text: 4096,
  label: 60,
  fieldValue: 200,
}

const APP_NAME = /^[a-z0-9](?:[a-z0-9-]{0,22}[a-z0-9])?$/
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/
const HEADER_NAME = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,64}$/
/** Header names that are object prototype keys, refused so a copy into a plain object can't reach the prototype. */
const PROTOTYPE_KEYS = new Set(["__proto__", "constructor", "prototype"])
const SECRET_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/
const REPO_PATH = /^(?!\/)(?!.*(?:^|\/)\.\.(?:\/|$))[A-Za-z0-9._@+/-]{1,256}$/
/** Same-authority paths: one leading `/`, never `//` or `/\\`, which `new URL(path, base)` reads as another host. */
export const HEALTH_PATH = /^\/(?![/\\])[A-Za-z0-9._~/-]{0,255}$/
const PACKAGE = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/i
const MEMORY = /^(\d{1,6})([mg])$/i
const REQUEST =
  /^(GET|POST|PUT|PATCH|DELETE) (\/(?![/\\])[A-Za-z0-9._~%{}/-]{0,1023}(?:\?[A-Za-z0-9._~%{}/=&+,-]{0,1023})?)$/
const KNOWN_PLUGINS = new Set(["qr", "screenshot"])
const PLANNED_PLUGINS = new Set(["lighthouse", "bundleSize"])

type Obj = { [key: string]: ConfigValue }

const isObject = (v: ConfigValue | undefined): v is Obj =>
  typeof v === "object" &&
  v !== null &&
  !Array.isArray(v) &&
  !(v instanceof FunctionMarker) &&
  !(v instanceof PluginCall)

const at = (path: string, key: string | number): string =>
  typeof key === "number" ? `${path}[${key}]` : path ? `${path}.${key}` : key

const describe = (v: ConfigValue | undefined): string =>
  v === undefined
    ? "missing"
    : v === null
      ? "null"
      : Array.isArray(v)
        ? "an array"
        : v instanceof FunctionMarker
          ? "a function"
          : v instanceof PluginCall
            ? `a ${v.name}() call`
            : typeof v

class Checker {
  readonly issues: SchemaIssue[] = []

  fail(path: string, message: string): undefined {
    this.issues.push({ path, message })
    return undefined
  }

  object(v: ConfigValue | undefined, path: string, allowed: readonly string[]): Obj | undefined {
    if (!isObject(v)) return this.fail(path, `must be an object, got ${describe(v)}`)
    for (const key of Object.keys(v)) {
      if (!allowed.includes(key)) this.fail(at(path, key), `unknown key, expected one of ${allowed.join(", ")}`)
    }
    return v
  }

  /** An object with free-form keys, each checked by the caller. */
  record(v: ConfigValue | undefined, path: string): Obj | undefined {
    return isObject(v) ? v : this.fail(path, `must be an object, got ${describe(v)}`)
  }

  string(v: ConfigValue | undefined, path: string, max = SCHEMA_LIMITS.text, allowEmpty = false): string | undefined {
    if (typeof v !== "string") return this.fail(path, `must be a string, got ${describe(v)}`)
    if (v.length === 0 && !allowEmpty) return this.fail(path, "must not be empty")
    if (v.length > max) return this.fail(path, `must be at most ${max} characters`)
    if (/[\0\r\n]/.test(v)) return this.fail(path, "must be one line")
    return v
  }

  match(v: ConfigValue | undefined, path: string, pattern: RegExp, what: string): string | undefined {
    const s = this.string(v, path)
    if (s === undefined) return undefined
    return pattern.test(s) ? s : this.fail(path, `must be ${what}, got ${JSON.stringify(s)}`)
  }

  boolean(v: ConfigValue | undefined, path: string, fallback: boolean): boolean {
    if (v === undefined) return fallback
    if (typeof v !== "boolean") {
      this.fail(path, `must be true or false, got ${describe(v)}`)
      return fallback
    }
    return v
  }

  array(v: ConfigValue | undefined, path: string, max: number): ConfigValue[] {
    if (v === undefined) return []
    if (!Array.isArray(v)) {
      this.fail(path, `must be an array, got ${describe(v)}`)
      return []
    }
    if (v.length > max) {
      this.fail(path, `must have at most ${max} entries`)
      return []
    }
    return v
  }

  template(
    v: ConfigValue | undefined,
    path: string,
    rules: TemplateRules,
    max = SCHEMA_LIMITS.text,
    allowEmpty = false,
  ) {
    const s = this.string(v, path, max, allowEmpty)
    if (s === undefined) return undefined
    const problem = checkTemplate(s, rules)
    return problem ? this.fail(path, problem) : s
  }

  /** A string run as-is by the provider, where `{{...}}` would stay literal and `${{...}}` is Dokploy's syntax. */
  command(v: ConfigValue | undefined, path: string): string | undefined {
    const s = this.string(v, path, 1024)
    if (s === undefined) return undefined
    return s.includes("{{") ? this.fail(path, "takes no {{...}} templates") : s
  }
}

export function validateConfig(value: ConfigValue): PreviewConfig {
  const c = new Checker()
  const root = c.object(value, "", ["provider", "skip", "apps"])
  if (!root) throw new ConfigSchemaError(c.issues)

  const provider = c.match(root.provider, "provider", /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/, "a connection name")
  const skipObj = root.skip === undefined ? {} : c.object(root.skip, "skip", ["drafts", "bots", "paths"])
  const skip = {
    drafts: c.boolean(skipObj?.drafts, "skip.drafts", true),
    bots: c.boolean(skipObj?.bots, "skip.bots", true),
    paths: c
      .array(skipObj?.paths, "skip.paths", SCHEMA_LIMITS.skipPaths)
      .map((p, i) => c.string(p, at("skip.paths", i), 256))
      .filter((p): p is string => p !== undefined),
  }

  const apps: Record<string, AppConfig> = {}
  const appsObj = c.record(root.apps, "apps")
  const names = appsObj ? Object.keys(appsObj) : []
  if (appsObj && names.length === 0) c.fail("apps", "must define at least one app")
  if (names.length > SCHEMA_LIMITS.apps) c.fail("apps", `must have at most ${SCHEMA_LIMITS.apps} apps`)
  const known = new Set(names)
  for (const name of names.slice(0, SCHEMA_LIMITS.apps)) {
    const path = at("apps", name)
    if (!APP_NAME.test(name)) {
      c.fail(path, "app names are lowercase letters, digits and dashes, at most 24 characters")
      continue
    }
    const app = appConfig(c, appsObj![name], name, known)
    if (app) apps[name] = app
  }
  checkCycles(c, apps)

  if (c.issues.length > 0 || provider === undefined) throw new ConfigSchemaError(c.issues)
  return { provider, skip, apps }
}

function appConfig(c: Checker, v: ConfigValue | undefined, name: string, apps: ReadonlySet<string>) {
  const path = at("apps", name)
  const o = c.object(v, path, [
    "build",
    "port",
    "health",
    "healthCheck",
    "memory",
    "dependsOn",
    "env",
    "hooks",
    "fields",
    "plugins",
    "protect",
  ])
  if (!o) return undefined
  const build = buildConfig(c, o.build, at(path, "build"))

  let port: number | undefined
  if (o.port === undefined && build?.kind === "static") port = 80
  else if (typeof o.port !== "number" || !Number.isInteger(o.port) || o.port < 1 || o.port > 65535)
    c.fail(at(path, "port"), `must be a port number from 1 to 65535, got ${describe(o.port)}`)
  else port = o.port

  let health: string | false | undefined
  if (o.health === false) health = false
  else if (o.health !== undefined)
    health = c.match(o.health, at(path, "health"), HEALTH_PATH, "a path like /health (letters, digits, ._~/-)")

  let healthCheck: string | false | undefined
  if (o.healthCheck === false) healthCheck = false
  else if (o.healthCheck !== undefined) {
    const hc = c.object(o.healthCheck, at(path, "healthCheck"), ["command"])
    if (hc) healthCheck = c.command(hc.command, at(path, "healthCheck.command"))
  }

  let memoryMb = 512
  if (o.memory !== undefined) {
    const m = c.match(o.memory, at(path, "memory"), MEMORY, 'a size like "512m" or "1g"')
    const match = m === undefined ? null : MEMORY.exec(m)
    if (match) {
      memoryMb = Number(match[1]) * (match[2]!.toLowerCase() === "g" ? 1024 : 1)
      if (memoryMb < 16 || memoryMb > 32 * 1024) c.fail(at(path, "memory"), "must be between 16m and 32g")
    }
  }

  const dependsOn: string[] = []
  c.array(o.dependsOn, at(path, "dependsOn"), SCHEMA_LIMITS.apps).forEach((d, i) => {
    const p = at(at(path, "dependsOn"), i)
    const dep = c.string(d, p, 64)
    if (dep === undefined) return
    if (dep === name) c.fail(p, "an app cannot depend on itself")
    else if (!apps.has(dep)) c.fail(p, `${JSON.stringify(dep)} is not an app in this config`)
    else if (dependsOn.includes(dep)) c.fail(p, `${JSON.stringify(dep)} is listed twice`)
    else dependsOn.push(dep)
  })

  const hooks = hooksConfig(c, o.hooks, at(path, "hooks"), apps)
  const rules = (scope: TemplateScope): TemplateRules => ({
    scope,
    apps,
    hooks: new Set(hooks.afterDeploy ? ["afterDeploy"] : []),
  })

  const env: Record<string, EnvValue> = {}
  const envObj = o.env === undefined ? {} : c.record(o.env, at(path, "env"))
  if (envObj) {
    const keys = Object.keys(envObj)
    if (keys.length > SCHEMA_LIMITS.env) c.fail(at(path, "env"), `must have at most ${SCHEMA_LIMITS.env} variables`)
    for (const key of keys.slice(0, SCHEMA_LIMITS.env)) {
      const p = at(at(path, "env"), key)
      if (!ENV_NAME.test(key)) {
        c.fail(p, "variable names are letters, digits and _, not starting with a digit")
        continue
      }
      const value = envObj[key]
      if (typeof value === "string") {
        const t = c.template(value, p, rules("env"), SCHEMA_LIMITS.text, true)
        if (t !== undefined) env[key] = { kind: "plain", template: t }
        continue
      }
      if (!isObject(value)) {
        c.fail(p, `must be a string or { secret }, got ${describe(value)}`)
        continue
      }
      const ref = c.object(value, p, ["secret", "buildArg"])
      const secret = ref && c.match(ref.secret, at(p, "secret"), SECRET_NAME, "a secret name")
      if (ref && secret !== undefined)
        env[key] = { kind: "secret", name: secret, buildArg: c.boolean(ref.buildArg, at(p, "buildArg"), false) }
    }
  }

  const fields: FieldConfig[] = []
  c.array(o.fields, at(path, "fields"), SCHEMA_LIMITS.fields).forEach((f, i) => {
    const p = at(at(path, "fields"), i)
    if (f instanceof FunctionMarker) {
      fields.push({ kind: "action", line: f.line })
      return
    }
    const fo = c.object(f, p, ["label", "value", "secret"])
    if (!fo) return
    const label = c.string(fo.label, at(p, "label"), SCHEMA_LIMITS.label)
    const value = c.template(fo.value, at(p, "value"), rules("field"), SCHEMA_LIMITS.fieldValue)
    if (label !== undefined && value !== undefined)
      fields.push({ kind: "static", label, value, secret: c.boolean(fo.secret, at(p, "secret"), false) })
  })

  const plugins: PluginConfig[] = []
  c.array(o.plugins, at(path, "plugins"), SCHEMA_LIMITS.plugins).forEach((pl, i) => {
    const p = at(at(path, "plugins"), i)
    if (!(pl instanceof PluginCall)) {
      c.fail(p, `must be a plugin call such as qr(), got ${describe(pl)}`)
      return
    }
    if (PLANNED_PLUGINS.has(pl.name)) {
      c.fail(p, `${pl.name}() is planned, not available yet`)
      return
    }
    if (!KNOWN_PLUGINS.has(pl.name)) {
      c.fail(p, `${pl.name}() is not a known plugin`)
      return
    }
    if (plugins.some((seen) => seen.name === pl.name)) {
      c.fail(p, `${pl.name}() is listed twice`)
      return
    }
    if (pl.name === "qr" && pl.options !== null) c.fail(p, "qr() takes no options")
    if (pl.name === "screenshot") {
      const so = c.object(pl.options, at(p, "options"), ["paths"])
      if (so)
        c.array(so.paths, at(p, "options.paths"), 20).forEach((sp, j) => {
          c.match(sp, at(at(p, "options.paths"), j), HEALTH_PATH, "a path like /pricing")
        })
    }
    plugins.push({ name: pl.name, options: pl.options })
  })

  const protect = c.boolean(o.protect, at(path, "protect"), false)
  if (!build || port === undefined) return undefined
  return { name, build, port, health, healthCheck, memoryMb, dependsOn, env, hooks, fields, plugins, protect }
}

function buildConfig(c: Checker, v: ConfigValue | undefined, path: string): BuildConfig | undefined {
  const o = c.object(v, path, ["dockerfile", "context", "static", "railpack"])
  if (!o) return undefined
  const kinds = ["dockerfile", "static", "railpack"].filter((k) => o[k] !== undefined)
  if (kinds.length !== 1) return c.fail(path, "must set exactly one of dockerfile, static, railpack")
  if (o.context !== undefined && kinds[0] !== "dockerfile")
    return c.fail(at(path, "context"), "only goes with dockerfile")
  const repoPath = (x: ConfigValue | undefined, p: string) =>
    c.match(x, p, REPO_PATH, "a relative path inside the repo")
  if (kinds[0] === "dockerfile") {
    const dockerfile = repoPath(o.dockerfile, at(path, "dockerfile"))
    const context = o.context === undefined ? undefined : repoPath(o.context, at(path, "context"))
    if (dockerfile === undefined || (o.context !== undefined && context === undefined)) return undefined
    return { kind: "dockerfile", dockerfile, ...(context ? { context } : {}) }
  }
  if (kinds[0] === "static") {
    const dir = repoPath(o.static, at(path, "static"))
    return dir === undefined ? undefined : { kind: "static", dir }
  }
  if (o.railpack === true) return { kind: "railpack" }
  const r = c.object(o.railpack, at(path, "railpack"), ["package", "buildCmd", "startCmd"])
  if (!r) return undefined
  const out: BuildConfig = { kind: "railpack" }
  if (r.package !== undefined) {
    const pkg = c.match(r.package, at(path, "railpack.package"), PACKAGE, "a package name")
    if (pkg === undefined) return undefined
    out.package = pkg
  }
  for (const key of ["buildCmd", "startCmd"] as const) {
    if (r[key] === undefined) continue
    const cmd = c.command(r[key], at(path, `railpack.${key}`))
    if (cmd === undefined) return undefined
    out[key] = cmd
  }
  return out
}

function hooksConfig(c: Checker, v: ConfigValue | undefined, path: string, apps: ReadonlySet<string>) {
  const hooks: Partial<Record<HookName, HookConfig>> = {}
  if (v === undefined) return hooks
  const o = c.object(v, path, ["afterDeploy", "beforeTeardown"])
  if (!o) return hooks
  const rules: TemplateRules = { scope: "hook", apps, hooks: new Set() }
  for (const name of ["afterDeploy", "beforeTeardown"] as const) {
    if (o[name] === undefined) continue
    const p = at(path, name)
    const h = c.object(o[name], p, ["request", "headers"])
    if (!h) continue
    const request = c.match(h.request, at(p, "request"), REQUEST, '"<METHOD> /path", e.g. "POST /api/dev/seed"')
    const parsed = request === undefined ? null : REQUEST.exec(request)
    if (parsed) {
      const problem = checkTemplate(parsed[2]!, rules) ?? hookPathProblem(parsed[2]!)
      if (problem) c.fail(at(p, "request"), problem)
    }
    const headers: Record<string, HeaderValue> = Object.create(null)
    const ho = h.headers === undefined ? {} : c.record(h.headers, at(p, "headers"))
    if (ho) {
      const keys = Object.keys(ho)
      if (keys.length > SCHEMA_LIMITS.headers) c.fail(at(p, "headers"), `must have at most ${SCHEMA_LIMITS.headers}`)
      for (const key of keys.slice(0, SCHEMA_LIMITS.headers)) {
        const hp = at(at(p, "headers"), key)
        if (!HEADER_NAME.test(key) || isRefusedHeader(key) || PROTOTYPE_KEYS.has(key.toLowerCase())) {
          c.fail(hp, "is not a header name a hook may set")
          continue
        }
        if (Object.hasOwn(headers, key.toLowerCase())) {
          c.fail(hp, `${key.toLowerCase()} is set twice`)
          continue
        }
        const value = ho[key]
        if (typeof value === "string") {
          const t = c.template(value, hp, rules, 1024)
          if (t !== undefined) headers[key.toLowerCase()] = { kind: "plain", template: t }
          continue
        }
        const ref = c.object(value, hp, ["secret"])
        const secret = ref && c.match(ref.secret, at(hp, "secret"), SECRET_NAME, "a secret name")
        if (secret !== undefined) headers[key.toLowerCase()] = { kind: "secret", name: secret }
      }
    }
    if (parsed) hooks[name] = { method: parsed[1] as HookConfig["method"], path: parsed[2]!, headers }
  }
  return hooks
}

function checkCycles(c: Checker, apps: Record<string, AppConfig>): void {
  const state = new Map<string, "visiting" | "done">()
  const visit = (name: string, trail: string[]): void => {
    if (state.get(name) === "done") return
    if (state.get(name) === "visiting") {
      const cycle = [...trail.slice(trail.indexOf(name)), name]
      c.fail(`apps.${trail.at(-1)}.dependsOn`, `dependency cycle: ${cycle.join(" -> ")}`)
      return
    }
    state.set(name, "visiting")
    for (const dep of apps[name]?.dependsOn ?? []) visit(dep, [...trail, name])
    state.set(name, "done")
  }
  for (const name of Object.keys(apps)) visit(name, [])
}
