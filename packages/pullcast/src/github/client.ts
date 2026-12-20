import { sign } from "node:crypto"
import { setTimeout as delay } from "node:timers/promises"
import {
  GitHubError,
  GitHubNotFoundError,
  GitHubPermissionError,
  GitHubRateLimitError,
  GitHubRedirectError,
} from "./errors.ts"

export interface GitHubAppOptions {
  appId: number | string
  /** PEM, PKCS#1 or PKCS#8, as GitHub hands it out. */
  privateKey: string
  baseUrl?: string
  fetch?: typeof fetch
  now?: () => number
  /** Must reject once `signal` aborts. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
  /** In [0, 1), for backoff jitter. */
  random?: () => number
  /** Longest a rate-limited request waits before its single retry; longer waits surface at once. */
  maxRateLimitWaitMs?: number
}

export interface PaginateOptions {
  maxPages?: number
  /** The endpoint's own cap on the list, past which GitHub stops linking pages; a list that reaches it may be cut. */
  maxItems?: number
}

export interface GitHubClient {
  readonly appId: number | string
  /** `path` must start with a single "/" and is resolved against the API base URL. */
  request<T>(method: string, path: string, body?: unknown): Promise<T>
  /** GET pages of a list endpoint, following the `Link: rel="next"` header, at most `maxPages` of them. */
  paginate<T>(path: string, options?: PaginateOptions): Promise<{ items: T[]; complete: boolean }>
}

export interface GitHubApp {
  jwt(): string
  installationToken(installationId: number, signal?: AbortSignal): Promise<string>
  /** Every request of the returned client, token exchange included, is aborted with `signal`. */
  installation(installationId: number, signal?: AbortSignal): GitHubClient
}

const JWT_BACKDATE_S = 60
const JWT_LIFETIME_S = 9 * 60
const TOKEN_REFRESH_MARGIN_MS = 5 * 60 * 1000
const DEFAULT_RATE_LIMIT_WAIT_MS = 60 * 1000
const DEFAULT_MAX_PAGES = 100
/** Tries per request for 5xx and network errors, the first included. */
const SERVER_ERROR_TRIES = 3
const BACKOFF_BASE_MS = 500
const IDEMPOTENT = new Set(["GET", "HEAD", "PUT", "DELETE", "PATCH"])

interface CachedToken {
  token: string
  expiresAt: number
}

function base64url(input: string | Buffer): string {
  return Buffer.from(input).toString("base64url")
}

export function createAppJwt(appId: number | string, privateKey: string, nowMs: number): string {
  const now = Math.floor(nowMs / 1000)
  const header = base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }))
  const payload = base64url(JSON.stringify({ iat: now - JWT_BACKDATE_S, exp: now + JWT_LIFETIME_S, iss: appId }))
  const pem = privateKey.includes("\\n") ? privateKey.replaceAll("\\n", "\n") : privateKey
  const signature = sign("sha256", Buffer.from(`${header}.${payload}`), pem)
  return `${header}.${payload}.${base64url(signature)}`
}

export function createGitHubApp(options: GitHubAppOptions): GitHubApp {
  const baseUrl = (options.baseUrl ?? "https://api.github.com").replace(/\/+$/, "")
  const origin = new URL(baseUrl).origin
  const doFetch = options.fetch ?? fetch
  const now = options.now ?? Date.now
  const sleep = options.sleep ?? ((ms: number, signal?: AbortSignal) => delay(ms, undefined, { signal }))
  const random = options.random ?? Math.random
  const maxWait = options.maxRateLimitWaitMs ?? DEFAULT_RATE_LIMIT_WAIT_MS
  const tokens = new Map<number, CachedToken>()
  const pending = new Map<number, Promise<string>>()
  let skewMs = 0

  function resolve(path: string): string {
    if (!path.startsWith("/") || path.startsWith("//")) throw new Error(`GitHub path must start with one "/": ${path}`)
    return `${baseUrl}${path}`
  }

  function rateLimitRetryAt(res: Response, message: string): number | null {
    if (res.status !== 403 && res.status !== 429) return null
    const retryAfter = res.headers.get("retry-after")
    if (retryAfter !== null && /^\d+$/.test(retryAfter)) return now() + Number(retryAfter) * 1000
    const reset = res.headers.get("x-ratelimit-reset")
    if (res.headers.get("x-ratelimit-remaining") === "0" && reset !== null && /^\d+$/.test(reset)) {
      return Math.max(now(), Number(reset) * 1000)
    }
    if (res.status === 429 || /rate limit/i.test(message)) return now() + DEFAULT_RATE_LIMIT_WAIT_MS
    return null
  }

  /** Exponential backoff with full jitter in its upper half: 250-500 ms, 500-1000 ms, ... */
  function backoff(attempt: number): number {
    const ceiling = BACKOFF_BASE_MS * 2 ** attempt
    return Math.round(ceiling / 2 + (random() * ceiling) / 2)
  }

  async function pause(ms: number, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted()
    await sleep(ms, signal)
    signal?.throwIfAborted()
  }

  async function send(
    method: string,
    url: string,
    auth: string,
    body: unknown,
    signal?: AbortSignal,
    retryable = IDEMPOTENT.has(method),
  ): Promise<Response> {
    const path = url.startsWith(baseUrl) ? url.slice(baseUrl.length) : url
    if (new URL(url).origin !== origin) throw new Error(`refusing to send GitHub credentials to ${new URL(url).origin}`)
    let rateLimited = false
    for (let attempt = 0; ; attempt++) {
      let res: Response
      try {
        res = await doFetch(url, {
          method,
          redirect: "manual",
          ...(signal ? { signal } : {}),
          headers: {
            accept: "application/vnd.github+json",
            authorization: auth,
            "user-agent": "pullcast",
            "x-github-api-version": "2022-11-28",
            ...(body === undefined ? {} : { "content-type": "application/json" }),
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        })
      } catch (error) {
        if (signal?.aborted || !retryable || attempt + 1 >= SERVER_ERROR_TRIES) throw error
        await pause(backoff(attempt), signal)
        continue
      }
      if (res.ok) return res
      // 304 only answers a conditional request, which this client never sends: an error, not a redirect.
      if (res.status >= 300 && res.status < 400 && res.status !== 304) {
        throw new GitHubRedirectError(res.status, method, path, res.headers.get("location"))
      }

      const text = await res.text()
      let message = text
      try {
        const parsed = JSON.parse(text) as { message?: unknown }
        if (typeof parsed.message === "string") message = parsed.message
      } catch {}

      const retryAt = rateLimitRetryAt(res, message)
      if (retryAt !== null) {
        const wait = retryAt - now()
        if (rateLimited || wait > maxWait) throw new GitHubRateLimitError(res.status, method, path, message, retryAt)
        rateLimited = true
        await pause(Math.max(0, wait), signal)
        continue
      }
      if (res.status >= 500 && retryable && attempt + 1 < SERVER_ERROR_TRIES) {
        const retryAfter = res.headers.get("retry-after")
        const asked = retryAfter !== null && /^\d+$/.test(retryAfter) ? Number(retryAfter) * 1000 : 0
        await pause(Math.min(Math.max(asked, backoff(attempt)), maxWait), signal)
        continue
      }
      const error =
        res.status === 404 || res.status === 410
          ? new GitHubNotFoundError(res.status, method, path, message)
          : res.status === 403
            ? new GitHubPermissionError(res.status, method, path, message)
            : new GitHubError(res.status, method, path, message)
      const date = Date.parse(res.headers.get("date") ?? "")
      if (Number.isFinite(date)) error.serverDate = date
      throw error
    }
  }

  async function parse<T>(res: Response): Promise<T> {
    if (res.status === 204) return undefined as T
    const text = await res.text()
    return (text ? JSON.parse(text) : undefined) as T
  }

  function jwt(): string {
    return createAppJwt(options.appId, options.privateKey, now() + skewMs)
  }

  async function exchange(path: string, signal?: AbortSignal): Promise<Response> {
    try {
      return await send("POST", resolve(path), `Bearer ${jwt()}`, {}, signal, true)
    } catch (error) {
      // GitHub rejects a JWT whose iat or exp looks wrong against its own clock; retry once on its clock.
      if (!(error instanceof GitHubError) || error.status !== 401 || error.serverDate === undefined) throw error
      skewMs = error.serverDate - now()
      signal?.throwIfAborted()
      return send("POST", resolve(path), `Bearer ${jwt()}`, {}, signal, true)
    }
  }

  async function fetchToken(installationId: number, signal?: AbortSignal): Promise<string> {
    const path = `/app/installations/${installationId}/access_tokens`
    const res = await exchange(path, signal)
    const data = await parse<{ token?: unknown; expires_at?: unknown } | undefined>(res)
    const expiresAt = typeof data?.expires_at === "string" ? Date.parse(data.expires_at) : Number.NaN
    if (typeof data?.token !== "string" || !data.token || !Number.isFinite(expiresAt)) {
      throw new GitHubError(res.status, "POST", path, "malformed installation token response")
    }
    tokens.set(installationId, { token: data.token, expiresAt })
    return data.token
  }

  function installationToken(installationId: number, signal?: AbortSignal): Promise<string> {
    const cached = tokens.get(installationId)
    if (cached && now() + skewMs < cached.expiresAt - TOKEN_REFRESH_MARGIN_MS) return Promise.resolve(cached.token)
    let inflight = pending.get(installationId)
    if (!inflight) {
      inflight = fetchToken(installationId, signal).finally(() => pending.delete(installationId))
      pending.set(installationId, inflight)
    }
    return inflight
  }

  function installation(installationId: number, signal?: AbortSignal): GitHubClient {
    async function call(method: string, url: string, body?: unknown): Promise<Response> {
      signal?.throwIfAborted()
      const token = await installationToken(installationId, signal)
      try {
        return await send(method, url, `token ${token}`, body, signal)
      } catch (error) {
        if (!(error instanceof GitHubError) || error.status !== 401) throw error
        if (tokens.get(installationId)?.token === token) tokens.delete(installationId)
        signal?.throwIfAborted()
        return send(method, url, `token ${await installationToken(installationId, signal)}`, body, signal)
      }
    }

    return {
      appId: options.appId,
      async request<T>(method: string, path: string, body?: unknown): Promise<T> {
        return parse<T>(await call(method, resolve(path), body))
      },
      async paginate<T>(path: string, options?: PaginateOptions) {
        const items: T[] = []
        const maxPages = options?.maxPages ?? DEFAULT_MAX_PAGES
        let url: string | null = resolve(`${path}${path.includes("?") ? "&" : "?"}per_page=100`)
        for (let page = 0; url && page < maxPages; page++) {
          const res = await call("GET", url)
          items.push(...(await parse<T[]>(res)))
          url = nextLink(res.headers.get("link"))
        }
        const capped = options?.maxItems !== undefined && items.length >= options.maxItems
        return { items, complete: url === null && !capped }
      },
    }
  }

  return { jwt, installationToken, installation }
}

function nextLink(header: string | null): string | null {
  if (!header) return null
  for (const part of header.split(",")) {
    const match = /<([^>]+)>\s*;\s*rel="next"/.exec(part)
    if (match) return match[1]!
  }
  return null
}
