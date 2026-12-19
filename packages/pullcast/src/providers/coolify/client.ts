import { setTimeout as sleep } from "node:timers/promises"
import { NotFoundError, ProviderError, RateLimitedError } from "../errors.ts"

export class CoolifyHttpError extends ProviderError {
  readonly status: number
  /** The `conflicts` of a 409 domain conflict, as Coolify sends them. */
  readonly conflicts: { domain?: string; resource_name?: string }[]

  constructor(what: string, status: number, message: string, conflicts: CoolifyHttpError["conflicts"] = []) {
    super(`coolify ${what}: ${status} ${message}`)
    this.status = status
    this.conflicts = conflicts
  }
}

export interface CoolifyClientOptions {
  /** Base URL of the Coolify instance, e.g. `https://coolify.example.com`; the API lives under `/api/v1`. */
  url: string
  /** API token with `read`, `write`, `deploy` and `read:sensitive` (logs are hidden without it). */
  token: string
  fetch?: typeof fetch
  /** Retries after a 429, waiting what `Retry-After` asks (capped at 30 s), before giving up with `RateLimitedError`. */
  rateLimitRetries?: number
}

export interface RequestOptions {
  query?: Record<string, string | number | boolean | undefined>
  body?: unknown
  signal?: AbortSignal | undefined
  /** Fail on the first 429 instead of waiting it out. */
  noRetry?: boolean
}

const MAX_RETRY_WAIT_MS = 30_000

function retryAfterMs(header: string | null): number | undefined {
  if (!header) return undefined
  const seconds = Number(header)
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000)
  const at = Date.parse(header)
  return Number.isNaN(at) ? undefined : Math.max(0, at - Date.now())
}

/** Laravel answers 422 with `{message, errors: {field: [messages]}}`; the field messages are what explain it. */
function describe(body: unknown, fallback: string): string {
  const b = body as { message?: unknown; errors?: unknown } | null
  const message = typeof b?.message === "string" ? b.message : fallback
  if (!b?.errors || typeof b.errors !== "object") return message
  const fields = Object.entries(b.errors as Record<string, unknown>).map(
    ([field, list]) => `${field}: ${Array.isArray(list) ? list.join(" ") : String(list)}`,
  )
  return fields.length ? `${message} (${fields.join("; ")})` : message
}

export class CoolifyClient {
  readonly base: URL
  private readonly token: string
  private readonly fetch: typeof fetch
  private readonly rateLimitRetries: number

  constructor(options: CoolifyClientOptions) {
    this.base = new URL("api/v1/", options.url.endsWith("/") ? options.url : `${options.url}/`)
    this.token = options.token
    this.fetch = options.fetch ?? globalThis.fetch
    this.rateLimitRetries = options.rateLimitRetries ?? 3
  }

  async request<T>(method: string, path: string, options: RequestOptions = {}): Promise<T> {
    const url = new URL(path.replace(/^\//, ""), this.base)
    for (const [k, v] of Object.entries(options.query ?? {})) if (v !== undefined) url.searchParams.set(k, String(v))
    const what = `${method} ${url.pathname}`
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await this.once<T>(what, url, method, options)
      } catch (error) {
        if (!(error instanceof RateLimitedError) || options.noRetry || attempt >= this.rateLimitRetries) throw error
        const wait = Math.min(error.retryAfterMs ?? 1000, MAX_RETRY_WAIT_MS)
        await sleep(wait, undefined, options.signal ? { signal: options.signal } : {})
      }
    }
  }

  private async once<T>(what: string, url: URL, method: string, options: RequestOptions): Promise<T> {
    const headers: Record<string, string> = { authorization: `Bearer ${this.token}`, accept: "application/json" }
    if (options.body !== undefined) headers["content-type"] = "application/json"
    let res: Response
    try {
      res = await this.fetch(url, {
        method,
        headers,
        ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
        ...(options.signal ? { signal: options.signal } : {}),
      })
    } catch (error) {
      if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) throw error
      throw new ProviderError(`coolify ${what}: request failed`, { cause: error })
    }
    const text = await res.text()
    let body: unknown
    try {
      body = text ? JSON.parse(text) : undefined
    } catch (error) {
      if (res.ok) {
        throw new ProviderError(`coolify ${what}: answered ${res.status} with a body that is not JSON`, {
          cause: error,
        })
      }
    }
    if (res.ok) return body as T
    const message = describe(body, text.slice(0, 300) || res.statusText)
    if (res.status === 401 || res.status === 403) {
      throw new CoolifyHttpError(
        what,
        res.status,
        `${message} (the API must be enabled and the token needs read, write, deploy and read:sensitive)`,
      )
    }
    if (res.status === 404) throw new NotFoundError(`coolify ${what}: ${message}`)
    if (res.status === 429) {
      throw new RateLimitedError(`coolify ${what}: ${message}`, retryAfterMs(res.headers.get("retry-after")))
    }
    const conflicts = (body as { conflicts?: unknown } | undefined)?.conflicts
    throw new CoolifyHttpError(what, res.status, message, Array.isArray(conflicts) ? conflicts : [])
  }
}
