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
}

export type RunOutcome = "posted" | "stale" | "nothing"

const PLUGIN_NOT_YET = { label: "Not yet", text: "the action does not run browser plugins yet" }

/** `qr()` needs no browser, so it runs here; the rest wait for Chromium. */
function pluginItems(name: string, url: string): ActionPluginItem[] {
  if (name !== "qr") return [PLUGIN_NOT_YET]
  try {
    const image = { contentType: "image/png" as const, base64: qrPng(url).toString("base64") }
    return [{ label: "QR code", text: clip(url, LIMITS.itemText), image }]
  } catch (error) {
    return [{ label: "QR error", text: clip(error instanceof Error ? error.message : String(error), LIMITS.itemText) }]
  }
}

// The config may import only "pullcast" and "pullcast/plugins" (the evaluator refuses anything else), so those two
// resolve to this copy of the package even when the repo has not installed it.
const ext = import.meta.url.endsWith(".ts") ? ".ts" : ".js"
const OWN_MODULES: Record<string, string> = {
  pullcast: new URL(`../index${ext}`, import.meta.url).href,
  "pullcast/plugins": new URL(`../plugins/index${ext}`, import.meta.url).href,
}
let hooked = false
function resolveOwnModules(): void {
  if (hooked) return
  hooked = true
  registerHooks({
    resolve: (specifier, context, next) =>
      specifier in OWN_MODULES ? { url: OWN_MODULES[specifier]!, shortCircuit: true } : next(specifier, context),
  })
}

const clip = (text: string, max: number): string => ([...text].length > max ? [...text].slice(0, max).join("") : text)

function required(env: Record<string, string | undefined>, name: string, input: string): string {
  const value = env[name]
  if (!value) throw new Error(`missing ${input} (${name})`)
  return value
}

/** Runs one app's function fields; a field that throws shows its error instead of failing the run. */
async function runFields(fns: unknown[], ctx: FieldContext): Promise<ActionField[]> {
  const fields: ActionField[] = []
  for (const fn of fns) {
    try {
      const out = (await (fn as (ctx: FieldContext) => unknown)(ctx)) as FieldInput[]
      if (!Array.isArray(out)) throw new Error("a field function must return an array of fields")
      for (const field of out) {
        if (typeof field?.label !== "string" || typeof field.value !== "string") {
          throw new Error("each field needs a string label and value")
        }
        fields.push({
          label: clip(field.label, LIMITS.fieldLabel),
          value: clip(field.value, LIMITS.fieldValue),
          ...(field.secret === true ? { secret: true } : {}),
        })
      }
    } catch (error) {
      fields.push({ label: "Field error", value: clip(error instanceof Error ? error.message : String(error), 200) })
    }
  }
  return fields.slice(0, LIMITS.fieldsPerApp)
}

/**
 * The Action's job: wait for the PR's preview, run the config's function fields against each ready app, and post
 * them. The config is read with the server's evaluator first, so the Action sees the same apps the server does.
 */
export async function runAction(env: Record<string, string | undefined>, deps: RunDeps = {}): Promise<RunOutcome> {
  const log = deps.log ?? { info: console.info, warn: console.warn }
  const serverUrl = required(env, "PULLCAST_SERVER_URL", "server-url")
  const instanceId = required(env, "PULLCAST_INSTANCE_ID", "instance-id")
  const event = JSON.parse(readFileSync(required(env, "GITHUB_EVENT_PATH", "the event file"), "utf8")) as {
    pull_request?: { number?: number; head?: { sha?: string; ref?: string } }
  }
  const pr = event.pull_request
  if (!pr?.number || !pr.head?.sha || !pr.head.ref) throw new Error("run the action on a pull_request event")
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
      fields: await runFields(fns, { url, pr: target.pr, sha: target.sha, branch: pr.head.ref }),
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
  runAction(process.env).catch((error: unknown) => {
    console.error(`::error::${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 1
  })
}
