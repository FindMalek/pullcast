import { createHash } from "node:crypto"
import type { DatabaseSync } from "node:sqlite"
import type { Context, Hono } from "hono"
import { createAppJwt } from "../github/client.ts"
import type { Logger } from "./log.ts"
import type { SecretStore } from "./secrets.ts"
import { type AppConfig, readAppConfig } from "./setup.ts"
import {
  clearCookie,
  escapeHtml,
  page,
  randomToken,
  readCookie,
  readForm,
  redirect,
  safeEqual,
  setCookie,
} from "./web.ts"

const GITHUB = "https://github.com"
const GITHUB_API = "https://api.github.com"
const SESSION_COOKIE = "pullcast_session"
const OAUTH_COOKIE = "pullcast_oauth"
const SESSION_MS = 12 * 60 * 60 * 1000
const PROVIDER = "provider:dokploy"
const TEST_TIMEOUT_MS = 10_000

export interface AdminOptions {
  db: DatabaseSync
  secrets: SecretStore
  log: Logger
  envPublicUrl: string | undefined
  /** Extra GitHub logins allowed in besides the App's owner (needed when an organization owns the App). */
  admins: string[]
  fetch: typeof fetch
  now?: () => number
}

interface Session {
  userId: number
  login: string
  csrf: string
}

export const parseAdmins = (raw: string | undefined): string[] =>
  (raw ?? "")
    .split(",")
    .map((login) => login.trim().toLowerCase())
    .filter(Boolean)

const hashId = (id: string) => createHash("sha256").update(id).digest("hex")

export function readProvider(secrets: SecretStore): { url?: string; apiKey?: string } {
  return { url: secrets.get(PROVIDER, "url"), apiKey: secrets.get(PROVIDER, "api_key") }
}

function parseProviderUrl(raw: string): string | undefined {
  try {
    const url = new URL(raw.trim())
    if ((url.protocol !== "https:" && url.protocol !== "http:") || url.username || url.password) return undefined
    if (url.search || url.hash) return undefined
    return url.href.replace(/\/+$/, "")
  } catch {
    return undefined
  }
}

async function getJson(
  doFetch: typeof fetch,
  url: string,
  init: RequestInit,
): Promise<{ status: number; body: unknown }> {
  const res = await doFetch(url, { redirect: "manual", signal: AbortSignal.timeout(TEST_TIMEOUT_MS), ...init })
  const body = await res.json().catch(() => undefined)
  return { status: res.status, body }
}

export function mountAdmin(app: Hono, options: AdminOptions): void {
  const { db, secrets, log } = options
  const now = options.now ?? Date.now
  const insertSession = db.prepare(
    "INSERT INTO sessions (id_hash, user_id, login, csrf, expires_at) VALUES (?, ?, ?, ?, ?)",
  )
  const selectSession = db.prepare("SELECT user_id, login, csrf FROM sessions WHERE id_hash = ? AND expires_at > ?")
  const deleteSession = db.prepare("DELETE FROM sessions WHERE id_hash = ?")
  const purgeSessions = db.prepare("DELETE FROM sessions WHERE expires_at <= ?")
  const recentJobs = db.prepare(
    "SELECT id, kind, status, attempts, last_error, updated_at FROM jobs ORDER BY id DESC LIMIT 20",
  )

  const publicUrl = (config: AppConfig) => options.envPublicUrl ?? config.publicUrl

  function session(c: Context): Session | undefined {
    const id = readCookie(c.req.raw, SESSION_COOKIE)
    if (!id) return undefined
    const row = selectSession.get(hashId(id), now()) as { user_id: number; login: string; csrf: string } | undefined
    return row ? { userId: row.user_id, login: row.login, csrf: row.csrf } : undefined
  }

  function isAdmin(config: AppConfig, user: { id: number; login: string }): boolean {
    if (config.ownerType === "User" && config.ownerId === user.id) return true
    return options.admins.includes(user.login.toLowerCase()) || options.admins.includes(String(user.id))
  }

  const notSetUp = () =>
    page("Not set up", "<p>Open the setup link printed in the server log to create the GitHub App first.</p>", 404)

  /** Session and CSRF check shared by every admin mutation; the cross-site check already ran in createApp. */
  async function mutation(c: Context): Promise<{ session: Session; form: URLSearchParams } | Response> {
    const current = session(c)
    if (!current) return page("Sign in required", `<p><a href="/admin">Sign in</a> first.</p>`, 401)
    const form = await readForm(c.req.raw)
    if (!form || !safeEqual(form.get("csrf") ?? undefined, current.csrf)) {
      log.warn("admin request refused: bad csrf token", { path: c.req.path, login: current.login })
      return page("Request refused", "<p>The form expired. Reload the admin page and try again.</p>", 403)
    }
    return { session: current, form }
  }

  app.get("/auth/login", () => {
    const config = readAppConfig(secrets)
    if (!config) return notSetUp()
    const state = randomToken()
    const url = new URL(`${GITHUB}/login/oauth/authorize`)
    url.searchParams.set("client_id", config.clientId)
    url.searchParams.set("redirect_uri", `${publicUrl(config)}/auth/callback`)
    url.searchParams.set("state", state)
    url.searchParams.set("allow_signup", "false")
    return redirect(url.href, [setCookie(OAUTH_COOKIE, state, 600)], 302)
  })

  app.get("/auth/callback", async (c) => {
    const config = readAppConfig(secrets)
    if (!config) return notSetUp()
    if (!safeEqual(c.req.query("state"), readCookie(c.req.raw, OAUTH_COOKIE))) {
      return page("Sign-in expired", `<p><a href="/auth/login">Sign in again</a>.</p>`, 403)
    }
    const code = c.req.query("code")
    if (!code || code.length > 128) return page("Bad request", "<p>GitHub sent no code.</p>", 400)

    const token = await getJson(options.fetch, `${GITHUB}/login/oauth/access_token`, {
      method: "POST",
      headers: { accept: "application/json", "content-type": "application/json", "user-agent": "pullcast" },
      body: JSON.stringify({
        client_id: config.clientId,
        client_secret: config.clientSecret,
        code,
        redirect_uri: `${publicUrl(config)}/auth/callback`,
      }),
    })
    const accessToken = (token.body as { access_token?: unknown } | undefined)?.access_token
    if (typeof accessToken !== "string" || accessToken === "") {
      log.warn("oauth code exchange failed", { status: token.status })
      return page("Sign-in failed", `<p>GitHub refused the sign-in. <a href="/auth/login">Try again</a>.</p>`, 502)
    }
    const user = await getJson(options.fetch, `${GITHUB_API}/user`, {
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${accessToken}`,
        "user-agent": "pullcast",
        "x-github-api-version": "2022-11-28",
      },
    })
    const body = user.body as { id?: unknown; login?: unknown } | undefined
    if (user.status !== 200 || typeof body?.id !== "number" || typeof body.login !== "string") {
      return page("Sign-in failed", `<p>GitHub did not return the user. <a href="/auth/login">Try again</a>.</p>`, 502)
    }
    const who = { id: body.id, login: body.login }
    if (!isAdmin(config, who)) {
      log.warn("admin sign-in refused", { login: who.login, userId: who.id })
      return page(
        "Not allowed",
        `<p>${escapeHtml(who.login)} is not the App owner and is not listed in <code>PULLCAST_ADMINS</code>.</p>`,
        403,
        [clearCookie(OAUTH_COOKIE)],
      )
    }

    const id = randomToken()
    purgeSessions.run(now())
    insertSession.run(hashId(id), who.id, who.login, randomToken(), now() + SESSION_MS)
    log.info("admin signed in", { login: who.login })
    return redirect("/admin", [clearCookie(OAUTH_COOKIE), setCookie(SESSION_COOKIE, id, SESSION_MS / 1000)])
  })

  app.post("/auth/logout", async (c) => {
    const checked = await mutation(c)
    if (checked instanceof Response) return checked
    const id = readCookie(c.req.raw, SESSION_COOKIE)
    if (id) deleteSession.run(hashId(id))
    return redirect("/admin", [clearCookie(SESSION_COOKIE)])
  })

  async function dashboard(config: AppConfig, current: Session, notice = ""): Promise<Response> {
    let installations = `<p class="err">Could not load installations.</p>`
    try {
      const res = await getJson(options.fetch, `${GITHUB_API}/app/installations?per_page=100`, {
        headers: {
          accept: "application/vnd.github+json",
          authorization: `Bearer ${createAppJwt(config.id, config.privateKey, now())}`,
          "user-agent": "pullcast",
          "x-github-api-version": "2022-11-28",
        },
      })
      if (res.status === 200 && Array.isArray(res.body)) {
        const rows = (
          res.body as { id: number; account?: { login?: string; type?: string }; repository_selection?: string }[]
        )
          .map(
            (i) =>
              `<tr><td>${escapeHtml(i.account?.login ?? "?")}</td><td>${escapeHtml(i.account?.type ?? "")}</td><td>${escapeHtml(i.repository_selection ?? "")}</td><td>${escapeHtml(i.id)}</td></tr>`,
          )
          .join("")
        installations = rows
          ? `<table><tr><th>Account</th><th>Type</th><th>Repos</th><th>Id</th></tr>${rows}</table>`
          : `<p>Not installed anywhere yet.</p>`
      } else {
        log.warn("listing installations failed", { status: res.status })
      }
    } catch (error) {
      log.warn("listing installations failed", { error })
    }

    const provider = readProvider(secrets)
    const jobs = recentJobs.all() as {
      id: number
      kind: string
      status: string
      attempts: number
      last_error: string | null
      updated_at: number
    }[]
    const jobRows = jobs
      .map(
        (j) =>
          `<tr><td>${j.id}</td><td>${escapeHtml(j.kind)}</td><td>${escapeHtml(j.status)}</td><td>${j.attempts}</td><td>${escapeHtml(new Date(j.updated_at).toISOString())}</td><td>${escapeHtml((j.last_error ?? "").slice(0, 200))}</td></tr>`,
      )
      .join("")
    const csrf = `<input type="hidden" name="csrf" value="${escapeHtml(current.csrf)}">`
    const install = `${GITHUB}/apps/${encodeURIComponent(config.slug)}/installations/new`

    const body = `
<div>Signed in as ${escapeHtml(current.login)}. <form class="inline" method="post" action="/auth/logout">${csrf}<button type="submit">Sign out</button></form></div>
${notice}
<h2>GitHub App</h2>
<table>
<tr><th>Name</th><td><a href="${escapeHtml(config.htmlUrl)}">${escapeHtml(config.name)}</a></td></tr>
<tr><th>App id</th><td>${escapeHtml(config.id)}</td></tr>
<tr><th>Owner</th><td>${escapeHtml(config.ownerLogin)}</td></tr>
<tr><th>Webhook</th><td><code>${escapeHtml(`${publicUrl(config)}/webhooks/github`)}</code></td></tr>
</table>
<h2>Installations</h2>
${installations}
<p><a href="${escapeHtml(install)}">Install on more repos</a></p>
<h2>Dokploy connection</h2>
<form method="post" action="/admin/provider">${csrf}
<label>Dokploy URL <input name="url" type="url" required value="${escapeHtml(provider.url ?? "")}" placeholder="https://dokploy.example.com"></label>
<label>API key <input name="apiKey" type="password" autocomplete="off" placeholder="${provider.apiKey ? "set; leave empty to keep" : "not set"}"></label>
<button type="submit">Save</button>
</form>
<form method="post" action="/admin/provider/test">${csrf}<button type="submit"${provider.url && provider.apiKey ? "" : " disabled"}>Test connection</button></form>
<h2>Recent jobs</h2>
${jobRows ? `<table><tr><th>#</th><th>Kind</th><th>Status</th><th>Tries</th><th>Updated</th><th>Last error</th></tr>${jobRows}</table>` : "<p>No jobs yet.</p>"}`
    return page("Pullcast admin", body)
  }

  app.get("/admin", async (c) => {
    const config = readAppConfig(secrets)
    if (!config) return notSetUp()
    const current = session(c)
    if (!current) {
      return page("Pullcast admin", `<p><a href="/auth/login">Sign in with GitHub</a> as the App owner.</p>`)
    }
    const notice = c.req.query("saved") === "provider" ? `<p class="ok">Dokploy connection saved.</p>` : ""
    return dashboard(config, current, notice)
  })

  app.post("/admin/provider", async (c) => {
    const config = readAppConfig(secrets)
    if (!config) return notSetUp()
    const checked = await mutation(c)
    if (checked instanceof Response) return checked
    const url = parseProviderUrl(checked.form.get("url") ?? "")
    if (!url) {
      return dashboard(config, checked.session, `<p class="err">The Dokploy URL must be an http(s) URL.</p>`)
    }
    const apiKey = checked.form.get("apiKey")?.trim() ?? ""
    const stored = readProvider(secrets)
    // Keeping the stored key is only allowed for the same URL, so changing the URL can't send the key elsewhere.
    if (!apiKey && (!stored.apiKey || stored.url !== url)) {
      return dashboard(
        config,
        checked.session,
        `<p class="err">Enter the API key${stored.apiKey ? " again when the URL changes" : ""}.</p>`,
      )
    }
    secrets.set(PROVIDER, "url", url)
    if (apiKey) secrets.set(PROVIDER, "api_key", apiKey)
    log.info("dokploy connection saved", { login: checked.session.login, url })
    return redirect("/admin?saved=provider")
  })

  app.post("/admin/provider/test", async (c) => {
    const config = readAppConfig(secrets)
    if (!config) return notSetUp()
    const checked = await mutation(c)
    if (checked instanceof Response) return checked
    const { url, apiKey } = readProvider(secrets)
    if (!url || !apiKey) return dashboard(config, checked.session, `<p class="err">Save a URL and API key first.</p>`)
    let notice: string
    try {
      const res = await getJson(options.fetch, `${url}/api/project.all`, {
        headers: { accept: "application/json", "x-api-key": apiKey },
      })
      notice =
        res.status === 200 && Array.isArray(res.body)
          ? `<p class="ok">Connected: Dokploy answered with ${res.body.length} project(s).</p>`
          : `<p class="err">Dokploy answered HTTP ${res.status}${res.status === 401 || res.status === 403 ? " (check the API key)" : ""}.</p>`
    } catch (error) {
      const reason = error instanceof Error && error.name === "TimeoutError" ? "timed out" : "could not connect"
      notice = `<p class="err">Dokploy ${reason}.</p>`
    }
    return dashboard(config, checked.session, notice)
  })
}
