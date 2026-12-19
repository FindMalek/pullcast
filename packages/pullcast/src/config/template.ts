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
  /** Preview URLs of the PR's apps by name. */
  apps: Record<string, string>
  /** JSON responses of this app's hooks, by hook name. */
  hooks?: Record<string, Record<string, unknown>>
}

const BASE_KEYS = new Set(["url", "pr", "sha", "shortSha", "branch"])
const APP_URL = /^apps\.([a-z0-9](?:[a-z0-9-]*[a-z0-9])?)\.url$/
const HOOK_KEY = /^hooks\.(afterDeploy)\.([A-Za-z0-9_]{1,64})$/

export interface TemplateRules {
  scope: TemplateScope
  /** This app's dependencies, for `{{apps.<name>.url}}`. */
  apps: ReadonlySet<string>
  /** Hooks this app defines, for `{{hooks.<hook>.<key>}}` in fields. */
  hooks: ReadonlySet<string>
}

/** Returns the problem with a template string, or undefined when it is valid in `rules.scope`. */
export function checkTemplate(text: string, rules: TemplateRules): string | undefined {
  const outside = text.replace(PLACEHOLDER, SENTINEL)
  if (/\{\{|\}\}|\{\0|\0\}/.test(outside)) return "has an unclosed or malformed {{...}}"
  for (const [, raw] of text.matchAll(PLACEHOLDER)) {
    const key = raw!.trim()
    if (!key) return "has an empty {{}}"
    if (BASE_KEYS.has(key)) continue
    const app = APP_URL.exec(key)?.[1]
    if (app !== undefined) {
      if (!rules.apps.has(app)) return `{{${key}}} names an app that is not in this app's dependsOn`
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

/**
 * Fills a template that `checkTemplate` accepted. A hook key that the response lacks becomes an empty string.
 * Throws when the result would hold a line break or NUL, since values land in env lines and headers.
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
    return value === undefined || value === null ? "" : typeof value === "string" ? value : JSON.stringify(value)
  }
  throw new Error(`{{${key}}} is not a known template`)
}

/**
 * Builds a hook's URL from its `request` path on this app's preview host (`ctx.url`). Each filled value is encoded as
 * one URI component, so a branch like `a/%2e%2e/b#x` stays inside its segment and can't add segments, a query or a
 * fragment. Throws when the URL would leave the preview host or the parser would rewrite the path (a `..` segment).
 */
export function renderHookUrl(path: string, ctx: TemplateContext): URL {
  const rendered = path.replace(PLACEHOLDER, (_match, raw: string) => encodeURIComponent(fill(raw.trim(), ctx)))
  const base = new URL(ctx.url)
  const url = new URL(rendered, base)
  if (url.origin !== base.origin) throw new Error("a hook request must stay on the preview host")
  if (url.pathname !== rendered.split("?")[0] || url.hash) throw new Error("a filled hook path has a dot segment")
  return url
}
