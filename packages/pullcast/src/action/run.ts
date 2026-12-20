import { readFileSync } from "node:fs"
import { registerHooks } from "node:module"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import {
  type ActionAppResult,
  type ActionField,
  type ActionPluginItem,
  createActionClient,
  githubIdToken,
  LIMITS,
} from "../action-contract/index.ts"
import { CONFIG_FILE, evaluateConfig, type FieldContext, type FieldInput, validateConfig } from "../config/index.ts"
import { qrPng } from "./qr.ts"

type Fetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>

export interface RunDeps {
  fetch?: Fetch
  idToken?: (audience: string) => Promise<string>
  sleep?: (ms: number) => Promise<void>
  log?: { info: (message: string) => void; warn: (message: string) => void }
  /** How long one function field may run; the default is 30 s. */
  fieldTimeoutMs?: number
}

export type RunOutcome = "posted" | "stale" | "nothing" | "skipped"

const FIELD_TIMEOUT_MS = 30_000

const PLUGIN_NOT_YET = { label: "Not yet", text: "the action does not run browser plugins yet" }

/** `qr()` needs no browser, so it runs here; the rest wait for Chromium. */
function pluginItems(name: string, url: string): ActionPluginItem[] {
  if (name !== "qr") return [PLUGIN_NOT_YET]
  try {
    const image = { contentType: "image/png" as const, base64: qrPng(url).toString("base64") }
    // A url past the item limit is cut in the text, with an ellipsis to say so; the code itself holds all of it.
    const text =
      url.length > LIMITS.itemText
        ? `${safeText(url, LIMITS.itemText - 1, "preview URL")}…`
        : safeText(url, LIMITS.itemText, "preview URL")
    return [{ label: "QR code", text, image }]
  } catch (error) {
    return [
      {
        label: "QR error",
        text: safeText(
          describe(error),
          LIMITS.itemText,
          "the QR code could not be made",
        ),
      },
    ]
  }
}

// The config may import only "pullcast" and "pullcast/plugins" (the evaluator refuses anything else), so those two
// resolve to this copy of the package even when the repo has not installed it.
const ext = import.meta.url.endsWith(".ts") ? ".ts" : ".js"
const OWN_MODULES: Record<string, string> = {
  pullcast: new URL(`../index${ext}`, import.meta.url).href,
  "pullcast/plugins": new URL(`../plugins/index${ext}`, import.meta.url).href,
}
// Pinned at load: config code runs before later imports resolve, and could replace Object.hasOwn.
const hasOwn = Object.hasOwn
let hooked = false
function resolveOwnModules(): void {
  if (hooked) return
  hooked = true
  registerHooks({
    resolve: (specifier, context, next) =>
      hasOwn(OWN_MODULES, specifier)
        ? { url: OWN_MODULES[specifier]!, shortCircuit: true }
        : next(specifier, context),
  })
}

const LINE_BREAKS = /\r\n|[\r\n\t\v\f\u0085\u2028\u2029]/g
// What the contract's free-text check refuses: control and bidi characters, and lone surrogates.
const UNSAFE =
  /[\p{Cc}\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/gu

/**
 * Makes field text pass the contract check instead of failing the whole post: line breaks become spaces, control and
 * bidi characters, lone surrogates and `<!--` go, and the text is cut to `max` UTF-16 units, the validator's measure,
 * without splitting a pair. Empty text gets `fallback`.
 */
function safeText(input: string, max: number, fallback: string): string {
  let out = input.replace(LINE_BREAKS, " ").replace(UNSAFE, "")
  while (out.includes("<!--")) out = out.replaceAll("<!--", "")
  out = out.trim()
  if (out.length > max) {
    out = out.slice(0, max)
    if (/[\ud800-\udbff]$/.test(out)) out = out.slice(0, -1)
  }
  return out || fallback
}

function required(env: Record<string, string | undefined>, name: string, input: string): string {
  const value = env[name]
  if (!value) throw new Error(`missing ${input} (${name})`)
  return value
}

const FIELD_ERROR = "Field error"

/** A thrown value's text; a null-prototype object or a throwing `toString` must not crash the run. */
function describe(error: unknown): string {
  try {
    return error instanceof Error ? String(error.message) : String(error)
  } catch {
    return "unknown error"
  }
}

async function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`the field function did not finish in ${ms} ms`)), ms)
  })
  try {
    return await Promise.race([work, timeout])
  } finally {
    clearTimeout(timer)
  }
}

/** Keeps the first fields up to the cap, but never drops an error to make room. */
function cap(fields: ActionField[]): ActionField[] {
  if (fields.length <= LIMITS.fieldsPerApp) return fields
  const errors = fields.filter((f) => f.label === FIELD_ERROR).slice(0, LIMITS.fieldsPerApp)
  let room = LIMITS.fieldsPerApp - errors.length
  return fields.filter((f) => (f.label === FIELD_ERROR ? errors.includes(f) : room-- > 0))
}

/** Runs one app's function fields; a field that throws or hangs shows its error instead of failing the run. */
async function runFields(fns: unknown[], ctx: FieldContext, timeoutMs: number): Promise<ActionField[]> {
  const fields: ActionField[] = []
  for (const fn of fns) {
    try {
      const out = (await withTimeout(
        Promise.resolve().then(() => (fn as (ctx: FieldContext) => unknown)(ctx)),
        timeoutMs,
      )) as FieldInput[]
      if (!Array.isArray(out)) throw new Error("a field function must return an array of fields")
      for (const field of out) {
        if (typeof field?.label !== "string" || typeof field.value !== "string") {
          throw new Error("each field needs a string label and value")
        }
        fields.push({
          label: safeText(field.label, LIMITS.fieldLabel, "(no label)"),
          value: safeText(field.value, LIMITS.fieldValue, "(empty)"),
          ...(field.secret === true ? { secret: true } : {}),
        })
      }
    } catch (error) {
      const message = describe(error)
      fields.push({ label: FIELD_ERROR, value: safeText(message, LIMITS.fieldValue, "the field function threw") })
    }
  }
  return cap(fields)
}

/**
 * The Action's job: wait for the PR's preview, run the config's function fields against each ready app, and post
 * them. The config is read with the server's evaluator first, so the Action sees the same apps the server does.
 */
export async function runAction(env: Record<string, string | undefined>, deps: RunDeps = {}): Promise<RunOutcome> {
  const log = deps.log ?? { info: console.info, warn: console.warn }
  const serverUrl = required(env, "PULLCAST_SERVER_URL", "server-url")
  const instanceId = required(env, "PULLCAST_INSTANCE_ID", "instance-id")
  if (env.GITHUB_EVENT_NAME !== "pull_request")
    throw new Error(`run the action on pull_request, not ${env.GITHUB_EVENT_NAME ?? "an unknown event"}`)
  const event = JSON.parse(readFileSync(required(env, "GITHUB_EVENT_PATH", "the event file"), "utf8")) as {
    pull_request?: { number?: number; head?: { sha?: string; ref?: string; repo?: { full_name?: string } | null } }
  }
  const pr = event.pull_request
  if (!pr?.number || !pr.head?.sha || !pr.head.ref) throw new Error("run the action on a pull_request event")
  // A fork's pull_request run gets no OIDC token, and its code shouldn't hold one anyway.
  if (pr.head.repo?.full_name !== env.GITHUB_REPOSITORY) {
    log.info("::notice::pullcast: skipped, this pull request comes from a fork")
    return "skipped"
  }
  if (!deps.idToken && !(env.ACTIONS_ID_TOKEN_REQUEST_URL && env.ACTIONS_ID_TOKEN_REQUEST_TOKEN)) {
    log.info("::notice::pullcast: skipped, the job has no OIDC token; give it permissions: id-token: write")
    return "skipped"
  }
  const target = {
    repo: {
      id: Number(required(env, "GITHUB_REPOSITORY_ID", "GITHUB_REPOSITORY_ID")),
      fullName: required(env, "GITHUB_REPOSITORY", "GITHUB_REPOSITORY"),
    },
    pr: pr.number,
    sha: pr.head.sha,
  }

  const configPath = join(required(env, "GITHUB_WORKSPACE", "GITHUB_WORKSPACE"), CONFIG_FILE)
  const config = validateConfig(await evaluateConfig(readFileSync(configPath, "utf8")))

  const client = createActionClient({
    serverUrl,
    instanceId,
    idToken: deps.idToken ?? githubIdToken(env, deps.fetch),
    ...(deps.fetch ? { fetch: deps.fetch } : {}),
    ...(deps.sleep ? { sleep: deps.sleep } : {}),
  })
  const preview = await client.waitForPreview(target)
  if ("stale" in preview) {
    log.info("a newer commit was pushed; nothing to post for this one")
    return "stale"
  }

  resolveOwnModules()
  const loaded = (await import(pathToFileURL(configPath).href)) as {
    default?: { apps?: Record<string, { fields?: unknown[] }> }
  }
  const apps: Record<string, ActionAppResult> = {}
  for (const [name, app] of Object.entries(config.apps)) {
    const live = preview.apps[name]
    const wanted = app.fields.filter((f) => f.kind === "action").length
    if (wanted === 0 && app.plugins.length === 0) continue
    if (live?.status !== "ready" || !live.url) {
      log.info(`${name} is ${live?.status ?? "not in the preview"}; skipped`)
      continue
    }
    const url = live.url
    const fns = (loaded.default?.apps?.[name]?.fields ?? []).filter((f) => typeof f === "function")
    if (fns.length !== wanted) throw new Error(`${CONFIG_FILE} changed while it was read (${name} fields)`)
    apps[name] = {
      fields: await runFields(
        fns,
        { url, pr: target.pr, sha: target.sha, branch: pr.head.ref },
        deps.fieldTimeoutMs ?? FIELD_TIMEOUT_MS,
      ),
      plugins: app.plugins.map((plugin) => ({ plugin: plugin.name, items: pluginItems(plugin.name, url) })),
    }
  }
  if (Object.keys(apps).length === 0) {
    log.info("no ready app has function fields or plugins; nothing to post")
    return "nothing"
  }

  const answer = await client.postResults({ version: 1, repo: target.repo, pr: target.pr, sha: target.sha, apps })
  if ("stale" in answer) {
    log.info("a newer commit was pushed while the fields ran; results dropped")
    return "stale"
  }
  log.info(`posted results for ${answer.apps.join(", ")}`)
  return "posted"
}

if (import.meta.main) {
  try {
    await runAction(process.env)
  } catch (error) {
    console.error(`::error::${describe(error)}`)
    process.exitCode = 1
  }
  // A field may leave a live handle (an interval, an open client) that would keep the step running forever.
  process.exit(process.exitCode ?? 0)
}
