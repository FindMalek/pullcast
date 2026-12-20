import { randomBytes } from "node:crypto"
import { readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { DatabaseSync } from "node:sqlite"
import type { Hono } from "hono"
import { transaction } from "./db.ts"
import type { Logger } from "./log.ts"
import type { SecretStore } from "./secrets.ts"
import { clearCookie, escapeHtml, page, randomToken, readCookie, safeEqual, setCookie } from "./web.ts"

const TOKEN_FILE = "setup-token"
const STATE_COOKIE = "pullcast_setup"
const GITHUB = "https://github.com"
const GITHUB_API = "https://api.github.com"
const ACCOUNT = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/
const INSTANCE_ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789"
const CODE = /^[A-Za-z0-9_-]{1,128}$/

export const APP_PERMISSIONS = {
  checks: "write",
  deployments: "write",
  pull_requests: "write",
  issues: "write",
  contents: "read",
  metadata: "read",
} as const

// installation and installation_repositories reach every App without subscribing; GitHub refuses them here.
export const APP_EVENTS = ["pull_request", "issue_comment", "repository"] as const

export interface AppConfig {
  id: string
  slug: string
  name: string
  htmlUrl: string
  ownerLogin: string
  ownerId: number
  ownerType: string
  clientId: string
  clientSecret: string
  privateKey: string
  webhookSecret: string
  publicUrl: string
}

const FIELDS: Record<keyof AppConfig, string> = {
  id: "id",
  slug: "slug",
  name: "name",
  htmlUrl: "html_url",
  ownerLogin: "owner_login",
  ownerId: "owner_id",
  ownerType: "owner_type",
  clientId: "client_id",
  clientSecret: "client_secret",
  privateKey: "private_key",
  webhookSecret: "webhook_secret",
  publicUrl: "public_url",
}

export const isConfigured = (secrets: SecretStore): boolean => secrets.get("app", "id") !== undefined

export function readAppConfig(secrets: SecretStore): AppConfig | undefined {
  if (!isConfigured(secrets)) return undefined
  const out: Record<string, string | number> = {}
  for (const [field, name] of Object.entries(FIELDS)) out[field] = secrets.get("app", name) ?? ""
  out.ownerId = Number(out.ownerId)
  return out as unknown as AppConfig
}

export function instanceId(secrets: SecretStore): string {
  const existing = secrets.get("instance", "id")
  if (existing) return existing
  const id = Array.from(randomBytes(6), (b) => INSTANCE_ALPHABET[b % INSTANCE_ALPHABET.length]).join("")
  secrets.set("instance", "id", id)
  return id
}

/** Reuses the token across restarts so the link in an older log line keeps working until setup completes. */
export function ensureSetupToken(dataDir: string): string {
  const path = join(dataDir, TOKEN_FILE)
  try {
    const existing = readFileSync(path, "utf8").trim()
    if (/^[A-Za-z0-9_-]{32,}$/.test(existing)) return existing
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
  }
  const token = randomToken()
  writeFileSync(path, `${token}\n`, { mode: 0o600 })
  return token
}

export const removeSetupToken = (dataDir: string): void => rmSync(join(dataDir, TOKEN_FILE), { force: true })

export function buildManifest(publicUrl: string, instance: string) {
  return {
    name: `pullcast-${instance}`,
    url: publicUrl,
    description: "Pull request previews on your own server.",
    hook_attributes: { url: `${publicUrl}/webhooks/github`, active: true },
    redirect_url: `${publicUrl}/setup/callback`,
    callback_urls: [`${publicUrl}/auth/callback`],
    public: false,
    request_oauth_on_install: false,
    default_permissions: { ...APP_PERMISSIONS },
    default_events: [...APP_EVENTS],
  }
}

export interface SetupOptions {
  db: DatabaseSync
  secrets: SecretStore
  log: Logger
  dataDir: string
  envPublicUrl: string | undefined
  /** The current setup token; undefined once the App exists. */
  token: () => string | undefined
  onConfigured: () => void
  fetch: typeof fetch
}

interface Conversion {
  id: number
  slug: string
  name: string
  html_url: string
  owner: { login: string; id: number; type: string }
  client_id: string
  client_secret: string
  webhook_secret: string
  pem: string
}

function asConversion(value: unknown): Conversion | undefined {
  const v = value as Partial<Conversion> | null
  const strings = [v?.slug, v?.name, v?.html_url, v?.client_id, v?.client_secret, v?.webhook_secret, v?.pem]
  if (!v || typeof v.id !== "number" || strings.some((s) => typeof s !== "string" || s === "")) return undefined
  if (!v.owner || typeof v.owner.login !== "string" || typeof v.owner.id !== "number") return undefined
  return v as Conversion
}

const done = () =>
  page(
    "Setup is complete",
    `<p>This server already has its GitHub App. Go to <a href="/admin">the admin page</a>.</p>`,
    410,
  )

export function mountSetup(app: Hono, options: SetupOptions): void {
  const { secrets, log } = options

  app.get("/setup", (c) => {
    if (isConfigured(secrets)) return done()
    const token = c.req.query("token")
    if (!safeEqual(token, options.token())) {
      return page(
        "Setup token required",
        `<p>Open the <code>/setup?token=…</code> link printed in the server log, or read <code>setup-token</code> in the data directory.</p>`,
        403,
      )
    }
    const org = c.req.query("org")?.trim() || undefined
    if (org !== undefined && !ACCOUNT.test(org)) return page("Invalid organization", "<p>Not a GitHub login.</p>", 400)

    // No fallback to the request's Host: it would let whoever reaches the port choose the App's webhook URL.
    const publicUrl = options.envPublicUrl
    if (!publicUrl) {
      return page(
        "Set PULLCAST_PUBLIC_URL first",
        "<p>The App's webhook, setup and sign-in URLs come from <code>PULLCAST_PUBLIC_URL</code>, the https address GitHub and your browser use for this server, for example <code>https://pullcast.example.com</code>. Set it and restart, then reload this page.</p>",
        503,
      )
    }
    const manifest = buildManifest(publicUrl, instanceId(secrets))
    const state = randomToken()
    const target = org ? `${GITHUB}/organizations/${org}/settings/apps/new` : `${GITHUB}/settings/apps/new`
    const owner = org ? `the <strong>${escapeHtml(org)}</strong> organization` : "your personal account"

    const body = `
<p>Pullcast creates its own GitHub App from a manifest. GitHub shows a confirmation page; one click creates the App on ${owner} and sends its credentials back here, encrypted at rest.</p>
<table>
<tr><th>Server</th><td><code>${escapeHtml(publicUrl)}</code></td></tr>
<tr><th>Webhook</th><td><code>${escapeHtml(manifest.hook_attributes.url)}</code></td></tr>
<tr><th>Permissions</th><td>${Object.entries(APP_PERMISSIONS)
      .map(([k, v]) => `${escapeHtml(k)}: ${escapeHtml(v)}`)
      .join(", ")}</td></tr>
</table>
${
  publicUrl.startsWith("https:") || /^http:\/\/(localhost|127\.0\.0\.1)(:|$)/.test(publicUrl)
    ? ""
    : `<p class="err">This address is not https. Browsers drop the setup and sign-in cookies on plain http, so put the server behind TLS first.</p>`
}
<form method="post" action="${escapeHtml(`${target}?state=${state}`)}">
<input type="hidden" name="manifest" value="${escapeHtml(JSON.stringify(manifest))}">
<button type="submit">Create the GitHub App on ${org ? escapeHtml(org) : "my account"}</button>
</form>
<h2>Organization instead</h2>
<form method="get" action="/setup">
<input type="hidden" name="token" value="${escapeHtml(token)}">
<label>Organization login <input name="org" value="${escapeHtml(org ?? "")}" autocomplete="off"></label>
<button type="submit">Use this organization</button>
</form>`
    return page("Set up Pullcast", body, 200, [setCookie(STATE_COOKIE, state, 3600)])
  })

  app.get("/setup/callback", async (c) => {
    if (isConfigured(secrets)) return done()
    const state = c.req.query("state")
    if (!safeEqual(state, readCookie(c.req.raw, STATE_COOKIE))) {
      return page("Setup expired", "<p>Start again from the setup link in the server log.</p>", 403)
    }
    const code = c.req.query("code") ?? ""
    if (!CODE.test(code)) return page("Bad request", "<p>GitHub sent no usable code.</p>", 400)

    // Checked before the code is spent: GitHub hands the credentials out once, and without a public URL they can't be stored.
    const publicUrl = options.envPublicUrl
    if (!publicUrl)
      return page("Set PULLCAST_PUBLIC_URL first", "<p>Set it and restart, then reload this page.</p>", 503)

    let res: Response
    try {
      res = await options.fetch(`${GITHUB_API}/app-manifests/${encodeURIComponent(code)}/conversions`, {
        method: "POST",
        redirect: "manual",
        signal: AbortSignal.timeout(30_000),
        headers: {
          accept: "application/vnd.github+json",
          "user-agent": "pullcast",
          "x-github-api-version": "2022-11-28",
        },
      })
    } catch (error) {
      log.warn("app manifest conversion failed", { error })
      return page(
        "Could not reach GitHub",
        "<p>Reload this page to try again; the code stays valid for one hour.</p>",
        502,
      )
    }
    const conversion = res.ok ? asConversion(await res.json().catch(() => undefined)) : undefined
    if (!conversion) {
      log.warn("app manifest conversion failed", { status: res.status })
      return page(
        "GitHub refused the code",
        `<p>GitHub answered ${res.status}. The code is valid for one hour and works once; start again from the setup link in the server log.</p>`,
        502,
      )
    }

    const deleteUrl =
      conversion.owner.type === "Organization"
        ? `${GITHUB}/organizations/${encodeURIComponent(conversion.owner.login)}/settings/apps/${encodeURIComponent(conversion.slug)}/advanced`
        : `${GITHUB}/settings/apps/${encodeURIComponent(conversion.slug)}/advanced`
    const orphan = (why: string) =>
      `<p>${why} The App <strong>${escapeHtml(conversion.slug)}</strong> still exists on GitHub; delete it at <a href="${escapeHtml(deleteUrl)}">${escapeHtml(deleteUrl)}</a> (Danger zone, Delete GitHub App).</p>`
    let stored: boolean
    try {
      stored = transaction(options.db, () => {
        if (isConfigured(secrets)) return false
        const values: AppConfig = {
          id: String(conversion.id),
          slug: conversion.slug,
          name: conversion.name,
          htmlUrl: conversion.html_url,
          ownerLogin: conversion.owner.login,
          ownerId: conversion.owner.id,
          ownerType: conversion.owner.type,
          clientId: conversion.client_id,
          clientSecret: conversion.client_secret,
          privateKey: conversion.pem,
          webhookSecret: conversion.webhook_secret,
          publicUrl,
        }
        // id last: isConfigured keys off it.
        for (const [field, name] of Object.entries(FIELDS)) {
          if (field !== "id") secrets.set("app", name, String(values[field as keyof AppConfig]))
        }
        secrets.set("app", "id", values.id)
        return true
      })
    } catch (error) {
      log.error("storing the github app failed", { appId: conversion.id, slug: conversion.slug, error })
      return page(
        "Could not store the App",
        orphan(
          "GitHub created the App, but this server failed to save its credentials, and they can't be fetched again.",
        ),
        500,
        [clearCookie(STATE_COOKIE)],
      )
    }
    if (!stored) {
      log.warn("second github app created after setup completed", { appId: conversion.id, slug: conversion.slug })
      return page(
        "Already set up",
        orphan("Another App was stored first, and this one's credentials were discarded."),
        409,
        [clearCookie(STATE_COOKIE)],
      )
    }
    removeSetupToken(options.dataDir)
    options.onConfigured()
    log.info("github app created", { appId: conversion.id, slug: conversion.slug, owner: conversion.owner.login })

    const install = `${GITHUB}/apps/${encodeURIComponent(conversion.slug)}/installations/new`
    const body = `
<p class="ok">Created <a href="${escapeHtml(conversion.html_url)}">${escapeHtml(conversion.name)}</a>. Its private key and secrets are stored encrypted; this page is the last time setup opens.</p>
<ol>
<li><a href="${escapeHtml(install)}">Install the App</a> on the repos that should get previews.</li>
<li><a href="/admin">Sign in to the admin page</a> ${
      conversion.owner.type === "User"
        ? `as ${escapeHtml(conversion.owner.login)}`
        : "as a login listed in <code>PULLCAST_ADMINS</code> (the App belongs to an organization)"
    } and add the Dokploy connection.</li>
</ol>`
    return page("GitHub App created", body, 200, [clearCookie(STATE_COOKIE)])
  })
}
