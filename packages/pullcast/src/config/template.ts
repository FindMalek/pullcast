/**
 * `{{...}}` placeholders in config strings. A template is checked when the config is read, so a typo fails
 * validation instead of a deploy, and filled in later with values that only ever land in values, never in keys.
 */

const PLACEHOLDER = /\{\{([^{}]*)\}\}/g
/** Stands in for each placeholder while checking what is left, so `{{{pr}}}` can't pass as `{}`. */
const SENTINEL = "\0"

export type TemplateScope = "env" | "field" | "hook"

export interface TemplateContext {
  /** This app's preview URL, `https://<host>`. */
  url: string
  pr: number
  sha: string
  branch: string
  /** Preview URLs of the PR's apps by name: at least every app a template names. */
  apps: Record<string, string>
  /** JSON responses of this app's hooks, by hook name. */
  hooks?: Record<string, Record<string, unknown>>
}

const BASE_KEYS = new Set(["url", "pr", "sha", "shortSha", "branch"])
const APP_URL = /^apps\.([a-z0-9](?:[a-z0-9-]*[a-z0-9])?)\.url$/
const HOOK_KEY = /^hooks\.(afterDeploy)\.([A-Za-z0-9_]{1,64})$/

export interface TemplateRules {
  scope: TemplateScope
  /** Apps in the config, for `{{apps.<name>.url}}`. */
  apps: ReadonlySet<string>
  /** Hooks this app defines, for `{{hooks.<hook>.<key>}}` in fields. */
  hooks: ReadonlySet<string>
}

/** Returns the problem with a template string, or undefined when it is valid in `rules.scope`. */
export function checkTemplate(text: string, rules: TemplateRules): string | undefined {
  const outside = text.replace(PLACEHOLDER, SENTINEL)
  if (/\{\{|\}\}/.test(outside)) return "has an unclosed or malformed {{...}}"
  if (/\{\0|\0\}/.test(outside))
    return 'has a { or } right next to a {{...}}, as in {"a":{{pr}}}; add a space: {"a": {{pr}} }'
  for (const [, raw] of text.matchAll(PLACEHOLDER)) {
    const key = raw!.trim()
    if (!key) return "has an empty {{}}"
    if (BASE_KEYS.has(key)) continue
    const app = APP_URL.exec(key)?.[1]
    if (app !== undefined) {
      if (!rules.apps.has(app)) return `{{${key}}} names an app that is not in this config`
      continue
    }
    const hook = HOOK_KEY.exec(key)?.[1]
    if (hook !== undefined) {
      if (rules.scope !== "field") return `{{${key}}} is only available in fields`
      if (!rules.hooks.has(hook)) return `{{${key}}} reads a hook this app does not define`
      continue
    }
    return `{{${key}}} is not a known template`
  }
  return undefined
}

/** Apps whose preview URL a template reads through `{{apps.<name>.url}}`. */
export function templateApps(text: string): string[] {
  const names = new Set<string>()
  for (const [, raw] of text.matchAll(PLACEHOLDER)) {
    const app = APP_URL.exec(raw!.trim())?.[1]
    if (app !== undefined) names.add(app)
  }
  return [...names]
}

/** Hooks whose response a template reads through `{{hooks.<hook>.<key>}}`. */
export function templateHooks(text: string): string[] {
  const names = new Set<string>()
  for (const [, raw] of text.matchAll(PLACEHOLDER)) {
    const hook = HOOK_KEY.exec(raw!.trim())?.[1]
    if (hook !== undefined) names.add(hook)
  }
  return [...names]
}

/**
 * Fills a template that `checkTemplate` accepted. A hook key that the response lacks becomes an empty string, and
 * line breaks and NULs in a hook value are escaped as `\n`, `\r` and `\0`. Throws when the result would still
 * hold one, since values land in env lines and headers.
 */
export function renderTemplate(text: string, ctx: TemplateContext): string {
  const out = text.replace(PLACEHOLDER, (_match, raw: string) => fill(raw.trim(), ctx))
  if (/[\0\r\n]/.test(out)) throw new Error("a filled template has a line break or NUL")
  return out
}

function fill(key: string, ctx: TemplateContext): string {
  switch (key) {
    case "url":
      return ctx.url
    case "pr":
      return String(ctx.pr)
    case "sha":
      return ctx.sha
    case "shortSha":
      return ctx.sha.slice(0, 7)
    case "branch":
      return ctx.branch
  }
  const app = APP_URL.exec(key)?.[1]
  if (app !== undefined) {
    const url = Object.hasOwn(ctx.apps, app) ? ctx.apps[app] : undefined
    if (url === undefined) throw new Error(`no preview URL for app ${app}`)
    return url
  }
  const hook = HOOK_KEY.exec(key)
  if (hook) {
    const response = ctx.hooks && Object.hasOwn(ctx.hooks, hook[1]!) ? ctx.hooks[hook[1]!] : undefined
    const value = response && Object.hasOwn(response, hook[2]!) ? response[hook[2]!] : undefined
    const text = value === undefined || value === null ? "" : typeof value === "string" ? value : JSON.stringify(value)
    return text.replace(/[\0\r\n]/g, (c) => (c === "\n" ? "\\n" : c === "\r" ? "\\r" : "\\0"))
  }
  throw new Error(`{{${key}}} is not a known template`)
}

/**
 * What is wrong with a hook's `request` path outside its templates, or undefined. A `%` or `%X` right before a template
 * would join the filled value into a percent escape, and a lone `{` or `}` would be escaped by the URL parser. Dot
 * segments, encoded separators included, are checked on the filled path by `renderHookUrl`.
 */
export function hookPathProblem(path: string): string | undefined {
  if (path.includes("#")) return "can't carry a fragment"
  if (/%[0-9A-Fa-f]?\{\{/.test(path)) return "has a % right before a {{...}} template"
  if (/[{}]/.test(path.replace(PLACEHOLDER, SENTINEL))) return "has a { or } outside a {{...}} template"
  return undefined
}

/**
 * Servers that decode `%2F` and `%5C` before routing read them as separators, so a `..` between them, from a filled
 * value like `a/../b` or from the path itself, climbs a level there even though the URL parser leaves it alone.
 */
function hasDotComponent(pathname: string): boolean {
  return pathname.split(/\/|%2f|%5c/i).some((part) => {
    const dots = part.replace(/%2e/gi, ".")
    return dots === "." || dots === ".."
  })
}

/**
 * Builds a hook's URL from its `request` path on this app's preview host (`ctx.url`, which must be `https://<host>`).
 * Each filled value is encoded as one URI component, so a branch like `a/%2e%2e/b#x` stays inside its segment and
 * can't add segments, a query or a fragment. Throws when the URL would leave the preview host, carry a fragment, or
 * have its path rewritten by the parser (a `.` or `..` segment).
 */
export function renderHookUrl(path: string, ctx: TemplateContext): URL {
  const base = new URL(ctx.url)
  if (base.protocol !== "https:" || base.pathname !== "/" || base.username || base.password || base.search || base.hash)
    throw new Error("a preview URL for hooks must be https://<host> with no path or credentials")
  const problem = hookPathProblem(path)
  if (problem) throw new Error(`a hook path ${problem}`)
  let rendered: string
  try {
    rendered = path.replace(PLACEHOLDER, (_match, raw: string) => encodeURIComponent(fill(raw.trim(), ctx)))
  } catch (error) {
    if (error instanceof URIError) throw new Error("a filled hook path value is not valid Unicode", { cause: error })
    throw error
  }
  const url = new URL(rendered, base)
  if (url.origin !== base.origin) throw new Error("a hook request must stay on the preview host")
  if (url.hash) throw new Error("a hook path can't carry a fragment")
  if (url.pathname !== rendered.split("?")[0] || hasDotComponent(url.pathname))
    throw new Error("a hook path has a dot segment")
  return url
}
