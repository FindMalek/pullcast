import { createHash } from "node:crypto"
import { isIP } from "node:net"
import type { DatabaseSync } from "node:sqlite"
import type { Context, Hono } from "hono"
import { createAppJwt, createGitHubApp } from "../github/client.ts"
import { GitHubError } from "../github/errors.ts"
import { isForbiddenAddress, type SafeFetchOptions, type SafeFetchResponse, safeFetch } from "../net/safe-fetch.ts"
import type { Logger } from "./log.ts"
import type { SecretStore } from "./secrets.ts"
import {
  type AllowEntry,
  type Allowlist,
  type AllowNames,
  allowlistText,
  clearIdChanges,
  clearRefused,
  deleteRepoSecret,
  isRepoAllowed,
  isRepoName,
  MAX_SECRET_BYTES,
  parseAllowlist,
  parseDomain,
  parseServerId,
  readIdChanges,
  readRefused,
  readRepoNames,
  readSeenNames,
  readSettings,
  repoScope,
  SECRET_NAME,
  saveSettings,
  setRepoSecret,
} from "./settings.ts"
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
const PKCE_COOKIE = "pullcast_pkce"
const SESSION_MS = 12 * 60 * 60 * 1000
const PROVIDER = "provider:dokploy"
/** Where the hash of the `pullcast doctor --server` token lives; the token itself is shown once and never stored. */
const DOCTOR_TOKEN = { scope: "settings", name: "doctor_token_sha256" }
/** `/api/doctor` answers at most this many calls a minute, wrong tokens included; each one may call Dokploy and GitHub. */
const DOCTOR_PER_MINUTE = 20
const TEST_TIMEOUT_MS = 10_000
const MAX_INSTALLATION_PAGES = 20
/** New allowlist names are looked up on GitHub in parallel; this keeps one save inside the request timeout. */
const MAX_NEW_ENTRIES = 20
const GITHUB_DOWN = "GitHub didn't answer, try again."

/** Why a name could not be pinned: GitHub said it isn't there, or GitHub failed and the answer is unknown. */
class LookupError extends Error {
  readonly kind: "missing" | "unavailable"
  constructor(kind: "missing" | "unavailable") {
    super(kind === "missing" ? "the App is not installed there" : "GitHub did not answer")
    this.kind = kind
  }
}
const NOTICES: Record<string, string> = {
  provider: "Dokploy connection saved.",
  previews: "Preview settings saved.",
  allowlist: "Allowed repos saved.",
  secret: "Secret saved.",
  "secret-deleted": "Secret deleted.",
}
/** Dokploy usually sits on a private network or the same host; link-local and cloud metadata stay refused. */
const PROVIDER_ALLOWED_CIDRS = [
  "10.0.0.0/8",
  "172.16.0.0/12",
  "192.168.0.0/16",
  "127.0.0.0/8",
  "100.64.0.0/10",
  "::1/128",
  "fc00::/7",
]

export interface AdminOptions {
  db: DatabaseSync
  secrets: SecretStore
  log: Logger
  envPublicUrl: string | undefined
  /** Extra admins besides the App's owner (needed when an organization owns the App). */
  admins: Admins
  fetch: typeof fetch
  /** Calls to the operator's Dokploy; pinned to the resolved address. */
  providerFetch?: (options: SafeFetchOptions) => Promise<SafeFetchResponse>
  now?: () => number
}

export interface Admins {
  ids: Set<number>
  logins: Set<string>
}

interface Session {
  userId: number
  login: string
  csrf: string
}

/** Numeric entries are user ids and only ever match an id: GitHub logins can be all digits. */
export function parseAdmins(raw: string | undefined): Admins {
  const admins: Admins = { ids: new Set(), logins: new Set() }
  for (const entry of (raw ?? "").split(",").map((e) => e.trim().toLowerCase())) {
    if (!entry) continue
    if (/^\d+$/.test(entry)) admins.ids.add(Number(entry))
    else admins.logins.add(entry)
  }
  return admins
}

const hashId = (id: string) => createHash("sha256").update(id).digest("hex")

export function readProvider(secrets: SecretStore): { url?: string; apiKey?: string } {
  return { url: secrets.get(PROVIDER, "url"), apiKey: secrets.get(PROVIDER, "api_key") }
}

function parseProviderUrl(raw: string): string | undefined {
  try {
    const url = new URL(raw.trim())
    if ((url.protocol !== "https:" && url.protocol !== "http:") || url.username || url.password) return undefined
    if (url.search || url.hash) return undefined
    const host = url.hostname.replace(/^\[|\]$/g, "")
    if (isIP(host) && isForbiddenAddress(host, PROVIDER_ALLOWED_CIDRS)) return undefined
    return url.href.replace(/\/+$/, "")
  } catch {
    return undefined
  }
}

const base64url = (bytes: Buffer) => bytes.toString("base64url")
const pkceChallenge = (verifier: string) => base64url(createHash("sha256").update(verifier).digest())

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
  const providerFetch = options.providerFetch ?? safeFetch

  function isAdmin(config: AppConfig, user: { id: number; login: string }): boolean {
    if (config.ownerType === "User" && config.ownerId === user.id) return true
    return options.admins.ids.has(user.id) || options.admins.logins.has(user.login.toLowerCase())
  }

  /** Re-checks the allowlist on every request, so removing an admin takes effect at once. */
  function session(c: Context): Session | undefined {
    const id = readCookie(c.req.raw, SESSION_COOKIE)
    if (!id) return undefined
    const row = selectSession.get(hashId(id), now()) as { user_id: number; login: string; csrf: string } | undefined
    if (!row) return undefined
    const config = readAppConfig(secrets)
    if (!config || !isAdmin(config, { id: row.user_id, login: row.login })) {
      deleteSession.run(hashId(id))
      log.warn("admin session revoked: no longer allowed", { login: row.login, userId: row.user_id })
      return undefined
    }
    return { userId: row.user_id, login: row.login, csrf: row.csrf }
  }

  const notSetUp = () =>
    page("Not set up", "<p>Open the setup link printed in the server log to create the GitHub App first.</p>", 404)

  /** Session and CSRF check shared by every admin mutation; the cross-site check already ran in createApp. */
  async function mutation(c: Context): Promise<{ session: Session; form: URLSearchParams } | Response> {
    const current = session(c)
    if (!current) return page("Sign in required", `<p><a href="/admin">Sign in</a> first.</p>`, 401)
    const form = await readForm(c.req.raw)
    if (form === "too_large") {
      return page("Too large", "<p>The form is too large. Secret values are limited to 8 KB.</p>", 413)
    }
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
    const verifier = randomToken()
    const url = new URL(`${GITHUB}/login/oauth/authorize`)
    url.searchParams.set("client_id", config.clientId)
    url.searchParams.set("redirect_uri", `${publicUrl(config)}/auth/callback`)
    url.searchParams.set("state", state)
    url.searchParams.set("code_challenge", pkceChallenge(verifier))
    url.searchParams.set("code_challenge_method", "S256")
    url.searchParams.set("allow_signup", "false")
    return redirect(url.href, [setCookie(OAUTH_COOKIE, state, 600), setCookie(PKCE_COOKIE, verifier, 600)], 302)
  })

  app.get("/auth/callback", async (c) => {
    const config = readAppConfig(secrets)
    if (!config) return notSetUp()
    if (!safeEqual(c.req.query("state"), readCookie(c.req.raw, OAUTH_COOKIE))) {
      return page("Sign-in expired", `<p><a href="/auth/login">Sign in again</a>.</p>`, 403)
    }
    const code = c.req.query("code")
    if (!code || code.length > 128) return page("Bad request", "<p>GitHub sent no code.</p>", 400)
    const verifier = readCookie(c.req.raw, PKCE_COOKIE)
    if (!verifier) return page("Sign-in expired", `<p><a href="/auth/login">Sign in again</a>.</p>`, 403)

    const token = await getJson(options.fetch, `${GITHUB}/login/oauth/access_token`, {
      method: "POST",
      headers: { accept: "application/json", "content-type": "application/json", "user-agent": "pullcast" },
      body: JSON.stringify({
        client_id: config.clientId,
        client_secret: config.clientSecret,
        code,
        redirect_uri: `${publicUrl(config)}/auth/callback`,
        code_verifier: verifier,
      }),
    })
    const accessToken = (token.body as { access_token?: unknown } | undefined)?.access_token
    if (typeof accessToken !== "string" || accessToken === "") {
      log.warn("oauth code exchange failed", { status: token.status })
      return page("Sign-in failed", `<p>GitHub refused the sign-in. <a href="/auth/login">Try again</a>.</p>`, 502)
    }
    let user: { status: number; body: unknown } | undefined
    try {
      user = await getJson(options.fetch, `${GITHUB_API}/user`, {
        headers: {
          accept: "application/vnd.github+json",
          authorization: `Bearer ${accessToken}`,
          "user-agent": "pullcast",
          "x-github-api-version": "2022-11-28",
        },
      })
    } catch (error) {
      log.warn("reading the signed-in user failed", { error })
    } finally {
      await revokeUserToken(config, accessToken)
    }
    const body = user?.body as { id?: unknown; login?: unknown } | undefined
    if (user?.status !== 200 || typeof body?.id !== "number" || typeof body.login !== "string") {
      return page("Sign-in failed", `<p>GitHub did not return the user. <a href="/auth/login">Try again</a>.</p>`, 502)
    }
    const who = { id: body.id, login: body.login }
    if (!isAdmin(config, who)) {
      log.warn("admin sign-in refused", { login: who.login, userId: who.id })
      return page(
        "Not allowed",
        `<p>${escapeHtml(who.login)} is not the App owner and is not listed in <code>PULLCAST_ADMINS</code>.</p>`,
        403,
        [clearCookie(OAUTH_COOKIE), clearCookie(PKCE_COOKIE)],
      )
    }

    const id = randomToken()
    purgeSessions.run(now())
    insertSession.run(hashId(id), who.id, who.login, randomToken(), now() + SESSION_MS)
    log.info("admin signed in", { login: who.login })
    return redirect("/admin", [
      clearCookie(OAUTH_COOKIE),
      clearCookie(PKCE_COOKIE),
      setCookie(SESSION_COOKIE, id, SESSION_MS / 1000),
    ])
  })

  /** The token only proved who signed in; nothing keeps it, so it is revoked straight away. */
  async function revokeUserToken(config: AppConfig, accessToken: string): Promise<void> {
    try {
      const res = await options.fetch(`${GITHUB_API}/applications/${encodeURIComponent(config.clientId)}/token`, {
        method: "DELETE",
        redirect: "manual",
        signal: AbortSignal.timeout(TEST_TIMEOUT_MS),
        headers: {
          accept: "application/vnd.github+json",
          authorization: `Basic ${Buffer.from(`${config.clientId}:${config.clientSecret}`).toString("base64")}`,
          "content-type": "application/json",
          "user-agent": "pullcast",
          "x-github-api-version": "2022-11-28",
        },
        body: JSON.stringify({ access_token: accessToken }),
      })
      if (res.status !== 204) log.warn("revoking the sign-in token failed", { status: res.status })
    } catch (error) {
      log.warn("revoking the sign-in token failed", { error })
    }
  }

  app.post("/auth/logout", async (c) => {
    const checked = await mutation(c)
    if (checked instanceof Response) return checked
    const id = readCookie(c.req.raw, SESSION_COOKIE)
    if (id) deleteSession.run(hashId(id))
    return redirect("/admin", [clearCookie(SESSION_COOKIE)])
  })

  async function dashboard(config: AppConfig, current: Session, notice = "", typedAllow?: string): Promise<Response> {
    let installations = `<p class="err">Could not load installations.</p>`
    try {
      const list = await listInstallations(config)
      const rows = list.items
        .map(
          (i) =>
            `<tr><td>${escapeHtml(i.account?.login ?? "?")}</td><td>${escapeHtml(i.account?.type ?? "")}</td><td>${escapeHtml(i.repository_selection ?? "")}</td><td>${escapeHtml(i.id)}</td></tr>`,
        )
        .join("")
      installations = rows
        ? `<table><tr><th>Account</th><th>Type</th><th>Repos</th><th>Id</th></tr>${rows}</table>${list.complete ? "" : `<p class="note">Showing the first ${list.items.length} installations.</p>`}`
        : `<p>Not installed anywhere yet.</p>`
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
${settingsSections(csrf, typedAllow)}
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
    const key = c.req.query("saved") ?? ""
    const saved = Object.hasOwn(NOTICES, key) ? NOTICES[key] : undefined
    const notice = saved ? `<p class="ok">${escapeHtml(saved)}</p>` : ""
    return dashboard(config, current, notice)
  })

  app.post("/admin/provider", async (c) => {
    const config = readAppConfig(secrets)
    if (!config) return notSetUp()
    const checked = await mutation(c)
    if (checked instanceof Response) return checked
    const url = parseProviderUrl(checked.form.get("url") ?? "")
    if (!url) {
      return dashboard(
        config,
        checked.session,
        `<p class="err">The Dokploy URL must be an http(s) URL, and not a link-local or metadata address.</p>`,
      )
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

  /** One request to Dokploy with the saved key, bounded by the test timeout; the answer never echoes the key. */
  async function checkProvider(url: string, apiKey: string): Promise<{ ok: boolean; detail: string }> {
    try {
      const target = new URL(url)
      const res = await providerFetch({
        url: `${url}/api/project.all`,
        allowedHost: target.hostname,
        allowedPort: target.port ? Number(target.port) : target.protocol === "https:" ? 443 : 80,
        headers: { accept: "application/json", "x-api-key": apiKey },
        allowedCidrs: PROVIDER_ALLOWED_CIDRS,
        timeoutMs: TEST_TIMEOUT_MS,
      })
      let projects: unknown
      try {
        projects = JSON.parse(res.body.toString("utf8"))
      } catch {}
      return res.status === 200 && Array.isArray(projects)
        ? { ok: true, detail: `Connected: Dokploy answered with ${projects.length} project(s).` }
        : {
            ok: false,
            detail: `Dokploy answered HTTP ${res.status}${res.status === 401 || res.status === 403 ? " (check the API key)" : ""}.`,
          }
    } catch (error) {
      const code = (error as { code?: string }).code
      log.warn("dokploy connection test failed", { code, error })
      const reason =
        code === "forbidden_address"
          ? "resolves to a link-local or metadata address, which is refused"
          : code === "timeout"
            ? "timed out"
            : "could not be reached"
      return { ok: false, detail: `Dokploy ${reason}.` }
    }
  }

  app.post("/admin/provider/test", async (c) => {
    const config = readAppConfig(secrets)
    if (!config) return notSetUp()
    const checked = await mutation(c)
    if (checked instanceof Response) return checked
    const { url, apiKey } = readProvider(secrets)
    if (!url || !apiKey) return dashboard(config, checked.session, `<p class="err">Save a URL and API key first.</p>`)
    const cleartext = url.startsWith("http:")
      ? `<p class="err">The URL is plain http, so the API key crosses the network unencrypted. Use https unless Dokploy is on this host or a private network.</p>`
      : ""
    const result = await checkProvider(url, apiKey)
    const notice = `<p class="${result.ok ? "ok" : "err"}">${escapeHtml(result.detail)}</p>`
    return dashboard(config, checked.session, cleartext + notice)
  })

  async function githubGet(url: string, authorization: string): Promise<Response> {
    return options.fetch(url, {
      redirect: "manual",
      signal: AbortSignal.timeout(TEST_TIMEOUT_MS),
      headers: {
        accept: "application/vnd.github+json",
        authorization,
        "user-agent": "pullcast",
        "x-github-api-version": "2022-11-28",
      },
    })
  }

  type Installation = {
    id: number
    account?: { login?: string; id?: number; type?: string }
    repository_selection?: string
  }

  /** The next page, undefined on the last one, null when the link points anywhere but api.github.com. */
  function nextPage(link: string | null): string | undefined | null {
    for (const part of (link ?? "").split(",")) {
      const match = /^\s*<([^>]*)>\s*;\s*rel="next"\s*$/.exec(part)
      if (!match) continue
      try {
        const url = new URL(match[1]!)
        return url.origin === GITHUB_API && !url.username && !url.password ? url.href : null
      } catch {
        return null
      }
    }
    return undefined
  }

  /** Follows `Link: rel="next"` on api.github.com only, up to a page cap. */
  async function listInstallations(config: AppConfig): Promise<{ items: Installation[]; complete: boolean }> {
    const items: Installation[] = []
    let url: string | undefined = `${GITHUB_API}/app/installations?per_page=100`
    for (let page = 0; url && page < MAX_INSTALLATION_PAGES; page++) {
      const res = await githubGet(url, `Bearer ${createAppJwt(config.id, config.privateKey, now())}`)
      const body = await res.json().catch(() => undefined)
      if (res.status !== 200 || !Array.isArray(body)) throw new Error(`GitHub answered ${res.status}`)
      items.push(...(body as Installation[]))
      const next = nextPage(res.headers.get("link"))
      if (next === null) return { items, complete: false }
      url = next
    }
    return { items, complete: url === undefined }
  }

  /** The repo's numeric id, looked up through the App's installation on it; the id is what secrets are keyed by. */
  async function resolveRepo(
    config: AppConfig,
    owner: string,
    name: string,
  ): Promise<{ id: number; ownerId: number; fullName: string }> {
    const path = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`
    const res = await githubGet(
      `${GITHUB_API}${path}/installation`,
      `Bearer ${createAppJwt(config.id, config.privateKey, now())}`,
    ).catch(() => {
      throw new LookupError("unavailable")
    })
    if (res.status === 404) throw new LookupError("missing")
    if (res.status !== 200) throw new LookupError("unavailable")
    const installation = (await res.json().catch(() => {
      throw new LookupError("unavailable")
    })) as { id?: unknown } | null
    if (typeof installation?.id !== "number") throw new LookupError("missing")
    const timed: typeof fetch = (input, init) =>
      options.fetch(input, { ...init, signal: AbortSignal.timeout(TEST_TIMEOUT_MS) })
    const app = createGitHubApp({ appId: config.id, privateKey: config.privateKey, fetch: timed, now })
    const repo = await app
      .installation(installation.id)
      .request<{ id?: unknown; full_name?: unknown; owner?: { id?: unknown } }>("GET", path)
      .catch((error: unknown) => {
        throw new LookupError(error instanceof GitHubError && error.status === 404 ? "missing" : "unavailable")
      })
    if (typeof repo.id !== "number" || typeof repo.full_name !== "string" || typeof repo.owner?.id !== "number") {
      throw new LookupError("missing")
    }
    return { id: repo.id, ownerId: repo.owner.id, fullName: repo.full_name }
  }

  function refusedHint(): string {
    const refused = readRefused(db)
    if (refused.count === 0) return ""
    const repos = refused.repos.map((r) => `<code>${escapeHtml(r)}</code>`).join(", ")
    return `<p class="err">${refused.count} event${refused.count === 1 ? "" : "s"} dropped (repo not allowed)${repos ? `, latest from ${repos}` : ""}. Add the repo below, then redeliver the event from the App's advanced settings on GitHub, push a commit, or comment <code>/pullcast deploy</code> on the pull request.</p>`
  }

  function allowTable(allow: Allowlist): string {
    const seen = readSeenNames(db)
    const changed = readIdChanges(db)
    const rows = allow.entries
      .map((e) => {
        const key = `${e.kind}:${e.id}`
        const now = seen[key]
        const note = [
          now && now !== e.name ? `renamed to <code>${escapeHtml(now)}</code>` : "",
          // Renamed, the old name now points elsewhere: re-adding it would pin that other one.
          changed.has(key)
            ? now && now !== e.name
              ? `another ${e.kind} now has this name`
              : "id changed, remove and re-add"
            : "",
        ]
          .filter(Boolean)
          .join("; ")
        return `<tr><td><code>${escapeHtml(e.name)}</code></td><td>${e.kind}</td><td>${e.id}</td><td>${note}</td></tr>`
      })
      .join("")
    const legacy = allow.legacy.length
      ? `<p class="err">Saved before entries were pinned to GitHub ids, so these allow nothing until you save the list again: ${allow.legacy
          .slice(0, 20)
          .map((n) => `<code>${escapeHtml(n)}</code>`)
          .join(", ")}.</p>`
      : ""
    return `${legacy}${rows ? `<table><tr><th>Entry</th><th>Kind</th><th>GitHub id</th><th></th></tr>${rows}</table>` : ""}`
  }

  /** Account ids by lowercase login, from the App's installations: the App can only build where it is installed. */
  async function installedAccounts(config: AppConfig): Promise<{ ids: Map<string, number>; complete: boolean }> {
    const list = await listInstallations(config).catch(() => {
      throw new LookupError("unavailable")
    })
    const ids = new Map<string, number>()
    for (const i of list.items) {
      if (typeof i.account?.login === "string" && typeof i.account.id === "number")
        ids.set(i.account.login.toLowerCase(), i.account.id)
    }
    return { ids, complete: list.complete }
  }

  /** Pins each name to its GitHub id; names already pinned keep their id, so a save never re-points them. */
  async function resolveAllowlist(
    config: AppConfig,
    names: AllowNames,
    current: Allowlist,
  ): Promise<{ ok: true; allow: Allowlist } | { ok: false; message: string }> {
    const wanted: { kind: AllowEntry["kind"]; name: string }[] = [
      ...names.accounts.map((name) => ({ kind: "account" as const, name })),
      ...names.repos.map((name) => ({ kind: "repo" as const, name })),
    ]
    const known = new Map(current.entries.map((e) => [`${e.kind}:${e.name}`, e]))
    const fresh = wanted.filter((w) => !known.has(`${w.kind}:${w.name}`))
    if (fresh.length > MAX_NEW_ENTRIES) {
      return {
        ok: false,
        message: `Add at most ${MAX_NEW_ENTRIES} new entries at a time; each is looked up on GitHub.`,
      }
    }
    let accounts: ReturnType<typeof installedAccounts> | undefined
    const resolved = await Promise.all(
      fresh.map(async (w): Promise<AllowEntry | { name: string; kind: LookupError["kind"] }> => {
        try {
          if (w.kind === "account") {
            accounts ??= installedAccounts(config)
            const { ids, complete } = await accounts
            const id = ids.get(w.name)
            // Not on the pages read is not proof it isn't installed.
            if (id === undefined) throw new LookupError(complete ? "missing" : "unavailable")
            return { ...w, id }
          }
          const [owner, repo] = w.name.split("/") as [string, string]
          return { ...w, id: (await resolveRepo(config, owner, repo)).id }
        } catch (error) {
          log.warn("allowlist entry not found", { entry: w.name, error })
          return { name: w.name, kind: error instanceof LookupError ? error.kind : "unavailable" }
        }
      }),
    )
    const failed = resolved.filter((r): r is { name: string; kind: LookupError["kind"] } => !("id" in r))
    if (failed.some((r) => r.kind === "unavailable")) return { ok: false, message: GITHUB_DOWN }
    const missing = failed.map((r) => r.name)
    if (missing.length > 0) {
      const list = missing
        .slice(0, 5)
        .map((n) => `<code>${escapeHtml(n)}</code>`)
        .join(", ")
      return { ok: false, message: `Could not find ${list} through the App. Install the App there first.` }
    }
    const added = new Map((resolved as AllowEntry[]).map((e) => [`${e.kind}:${e.name}`, e]))
    const entries = wanted.map((w) => known.get(`${w.kind}:${w.name}`) ?? added.get(`${w.kind}:${w.name}`)!)
    return { ok: true, allow: { entries, legacy: [] } }
  }

  function settingsSections(csrf: string, typedAllow?: string): string {
    const settings = readSettings(secrets)
    const allow = typedAllow ?? allowlistText(settings.allow)
    const repoNames = readRepoNames(secrets)
    const secretRows = Object.entries(repoNames)
      .flatMap(([id, fullName]) =>
        secrets
          .names(repoScope(Number(id)))
          .map(
            (name) =>
              `<tr><td>${escapeHtml(fullName)}</td><td><code>${escapeHtml(name)}</code></td><td>set</td><td><form class="inline" method="post" action="/admin/secrets/delete">${csrf}<input type="hidden" name="repoId" value="${escapeHtml(id)}"><input type="hidden" name="name" value="${escapeHtml(name)}"><button type="submit">Delete</button></form></td></tr>`,
          ),
      )
      .join("")
    return `
<h2>Previews</h2>
<form method="post" action="/admin/previews">${csrf}
<label>Preview domain <input name="domain" required value="${escapeHtml(settings.domain ?? "")}" placeholder="preview.example.com"></label>
<p class="note">Point a wildcard DNS record (<code>*.preview.example.com</code>) at Dokploy. Apps get hosts like <code>web-pr-12.preview.example.com</code>.</p>
<label>Dokploy server id <input name="serverId" value="${escapeHtml(settings.serverId ?? "")}" placeholder="empty builds on Dokploy's own host"></label>
<button type="submit">Save</button>
</form>
<h2>Allowed repos</h2>
${refusedHint()}
<p class="note">Only these build previews. One per line: <code>owner</code> for every repo of an account, or <code>owner/repo</code>. Empty allows nothing. Each entry is pinned to its GitHub id when saved, so a repo renamed or transferred onto a listed name gets nothing.</p>
${allowTable(settings.allow)}
<form method="post" action="/admin/allowlist">${csrf}
<label>Allowed <textarea name="allow" rows="6">${escapeHtml(allow)}</textarea></label>
<button type="submit">Save</button>
</form>
<h2>Repo secrets</h2>
<p class="note">Referenced as <code>{ secret: "NAME" }</code> in a repo's config. Values are encrypted and never shown again.</p>
${secretRows ? `<table><tr><th>Repo</th><th>Name</th><th>Value</th><th></th></tr>${secretRows}</table>` : "<p>No repo secrets yet.</p>"}
<form method="post" action="/admin/secrets">${csrf}
<label>Repo <input name="repo" required placeholder="owner/repo"></label>
<label>Name <input name="name" required pattern="[A-Za-z_][A-Za-z0-9_]{0,127}" placeholder="DATABASE_URL"></label>
<label>Value <input name="value" type="password" required autocomplete="off"></label>
<button type="submit">Set secret</button>
</form>
<h2>CLI token</h2>
<p class="note">For <code>pullcast doctor --server</code>: set it as <code>PULLCAST_TOKEN</code>. It can read the checks on <code>/api/doctor</code> and nothing else. ${secrets.get(DOCTOR_TOKEN.scope, DOCTOR_TOKEN.name) ? "A token is set; a new one replaces it." : "No token yet."}</p>
<form method="post" action="/admin/doctor-token">${csrf}<button type="submit">New token</button></form>`
  }

  app.post("/admin/previews", async (c) => {
    const config = readAppConfig(secrets)
    if (!config) return notSetUp()
    const checked = await mutation(c)
    if (checked instanceof Response) return checked
    const domain = parseDomain(checked.form.get("domain") ?? "")
    if (!domain) {
      return dashboard(
        config,
        checked.session,
        `<p class="err">The preview domain must be a hostname like preview.example.com.</p>`,
      )
    }
    const serverId = parseServerId(checked.form.get("serverId") ?? "")
    if (serverId === undefined) {
      return dashboard(
        config,
        checked.session,
        `<p class="err">The server id may only use letters, digits, - and _.</p>`,
      )
    }
    saveSettings(secrets, { domain, serverId })
    log.info("preview settings saved", { login: checked.session.login, domain, serverId })
    return redirect("/admin?saved=previews")
  })

  app.post("/admin/doctor-token", async (c) => {
    const config = readAppConfig(secrets)
    if (!config) return notSetUp()
    const checked = await mutation(c)
    if (checked instanceof Response) return checked
    const token = `pcd_${randomToken()}`
    secrets.set(DOCTOR_TOKEN.scope, DOCTOR_TOKEN.name, hashId(token))
    log.info("doctor token replaced", { login: checked.session.login })
    return dashboard(
      config,
      checked.session,
      `<p class="ok">New CLI token: <code>${token}</code>. Copy it now, it is not shown again.</p>`,
    )
  })

  const doctorCalls: number[] = []
  app.get("/api/doctor", async (c) => {
    const at = now()
    while (doctorCalls.length > 0 && doctorCalls[0]! <= at - 60_000) doctorCalls.shift()
    if (doctorCalls.length >= DOCTOR_PER_MINUTE) {
      return c.json({ error: "too many requests, try again in a minute" }, 429, { "retry-after": "60" })
    }
    doctorCalls.push(at)
    const given = /^Bearer (\S{1,200})$/.exec(c.req.header("authorization") ?? "")?.[1]
    const stored = secrets.get(DOCTOR_TOKEN.scope, DOCTOR_TOKEN.name)
    if (!given || !safeEqual(hashId(given), stored)) return c.json({ error: "unauthorized" }, 401)

    const checks: { name: string; status: "pass" | "warn" | "fail"; detail: string }[] = []
    const config = readAppConfig(secrets)
    if (!config) {
      checks.push({ name: "app", status: "fail", detail: "no GitHub App yet, open /setup" })
      return c.json({ checks })
    }
    checks.push({ name: "app", status: "pass", detail: `GitHub App ${config.slug}` })
    try {
      const { items } = await listInstallations(config)
      checks.push(
        items.length > 0
          ? { name: "installations", status: "pass", detail: `installed on ${items.length} account(s)` }
          : { name: "installations", status: "warn", detail: "not installed anywhere yet" },
      )
    } catch (error) {
      log.warn("doctor: listing installations failed", { error })
      checks.push({ name: "installations", status: "warn", detail: "GitHub didn't answer, try again" })
    }
    const provider = readProvider(secrets)
    if (!provider.url || !provider.apiKey) {
      checks.push({ name: "dokploy", status: "fail", detail: "no Dokploy URL and API key saved on /admin" })
    } else {
      const result = await checkProvider(provider.url, provider.apiKey)
      checks.push({ name: "dokploy", status: result.ok ? "pass" : "fail", detail: result.detail })
    }
    const settings = readSettings(secrets)
    checks.push(
      settings.domain
        ? { name: "domain", status: "pass", detail: settings.domain }
        : { name: "domain", status: "fail", detail: "no preview domain saved on /admin" },
    )
    const entries = settings.allow.entries.length
    checks.push(
      settings.allow.legacy.length > 0
        ? { name: "allowlist", status: "warn", detail: "saved before ids were pinned, save it again on /admin" }
        : entries > 0
          ? { name: "allowlist", status: "pass", detail: `${entries} entr${entries === 1 ? "y" : "ies"}` }
          : { name: "allowlist", status: "warn", detail: "empty, so no repo builds previews" },
    )
    const wanted = c.req.query("repo")
    if (wanted !== undefined) {
      const [owner, repo, ...rest] = wanted.split("/")
      if (!owner || !repo || rest.length > 0 || !isRepoName(owner, repo)) {
        checks.push({ name: "repo", status: "fail", detail: "give the repo as owner/repo" })
      } else {
        try {
          const found = await resolveRepo(config, owner, repo)
          // Matched by id, so a new repo that took an allowed repo's name is not allowed.
          checks.push(
            isRepoAllowed(settings.allow, { id: found.id, ownerId: found.ownerId, owner, name: repo })
              ? {
                  name: "repo",
                  status: "pass",
                  detail: `${owner}/${repo}: the App is installed and the repo is allowed`,
                }
              : { name: "repo", status: "fail", detail: `${owner}/${repo} is not in the allowed repos` },
          )
        } catch (error) {
          log.warn("doctor: repo lookup failed", { repo: wanted.slice(0, 200), error })
          checks.push(
            error instanceof LookupError && error.kind === "missing"
              ? { name: "repo", status: "fail", detail: `the App is not installed on ${owner}/${repo}` }
              : { name: "repo", status: "warn", detail: "GitHub didn't answer, try again" },
          )
        }
      }
    }
    return c.json({ checks })
  })

  app.post("/admin/allowlist", async (c) => {
    const config = readAppConfig(secrets)
    if (!config) return notSetUp()
    const checked = await mutation(c)
    if (checked instanceof Response) return checked
    const typed = checked.form.get("allow") ?? ""
    const parsed = parseAllowlist(typed)
    if (!parsed.ok) {
      const bad = parsed.bad
        .slice(0, 5)
        .map((b) => `<code>${escapeHtml(b.slice(0, 120))}</code>`)
        .join(", ")
      return dashboard(config, checked.session, `<p class="err">Not an owner or owner/repo: ${bad}.</p>`, typed)
    }
    const pinned = await resolveAllowlist(config, parsed.allow, readSettings(secrets).allow)
    if (!pinned.ok) return dashboard(config, checked.session, `<p class="err">${pinned.message}</p>`, typed)
    saveSettings(secrets, { allow: pinned.allow })
    clearRefused(db)
    clearIdChanges(db, pinned.allow)
    log.info("allowed repos saved", { login: checked.session.login, entries: pinned.allow.entries.length })
    return redirect("/admin?saved=allowlist")
  })

  app.post("/admin/secrets", async (c) => {
    const config = readAppConfig(secrets)
    if (!config) return notSetUp()
    const checked = await mutation(c)
    if (checked instanceof Response) return checked
    const [owner, repo, ...rest] = (checked.form.get("repo") ?? "").trim().split("/")
    const name = (checked.form.get("name") ?? "").trim()
    const value = checked.form.get("value") ?? ""
    const fail = (message: string) => dashboard(config, checked.session, `<p class="err">${message}</p>`)
    if (!owner || !repo || rest.length > 0 || !isRepoName(owner, repo)) return fail("Give the repo as owner/repo.")
    if (!SECRET_NAME.test(name)) return fail("Secret names use letters, digits and _, and do not start with a digit.")
    if (value === "" || Buffer.byteLength(value) > MAX_SECRET_BYTES) return fail("The value must be 1 byte to 8 KB.")
    let resolved: { id: number; ownerId: number; fullName: string }
    try {
      resolved = await resolveRepo(config, owner, repo)
    } catch (error) {
      log.warn("repo lookup for a secret failed", { repo: `${owner}/${repo}`.slice(0, 200), error })
      if (error instanceof LookupError && error.kind === "unavailable") return fail(GITHUB_DOWN)
      return fail("Could not find that repo through the App. Is the App installed on it?")
    }
    if (
      !isRepoAllowed(readSettings(secrets).allow, { id: resolved.id, ownerId: resolved.ownerId, owner, name: repo })
    ) {
      return fail("Add the repo to the allowed repos first.")
    }
    setRepoSecret(secrets, resolved, name, value)
    log.info("repo secret set", { login: checked.session.login, repo: resolved.fullName, name })
    return redirect("/admin?saved=secret")
  })

  app.post("/admin/secrets/delete", async (c) => {
    const config = readAppConfig(secrets)
    if (!config) return notSetUp()
    const checked = await mutation(c)
    if (checked instanceof Response) return checked
    const rawId = checked.form.get("repoId") ?? ""
    const repoId = /^[1-9][0-9]{0,15}$/.test(rawId) ? Number(rawId) : 0
    const name = checked.form.get("name") ?? ""
    if (!Number.isSafeInteger(repoId) || repoId <= 0 || !SECRET_NAME.test(name)) {
      return dashboard(config, checked.session, `<p class="err">Unknown secret.</p>`)
    }
    if (!deleteRepoSecret(secrets, repoId, name)) {
      return dashboard(config, checked.session, `<p class="err">That secret was not found.</p>`)
    }
    log.info("repo secret deleted", { login: checked.session.login, repoId, name })
    return redirect("/admin?saved=secret-deleted")
  })
}
