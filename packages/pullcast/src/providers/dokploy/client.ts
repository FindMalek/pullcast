import { setTimeout as sleep } from "node:timers/promises"
import {
  ArchiveRejectedError,
  ArchiveTooLargeError,
  NotFoundError,
  ProviderError,
  RateLimitedError,
} from "../errors.ts"

export class DokployHttpError extends ProviderError {
  readonly status: number

  constructor(procedure: string, status: number, message: string) {
    super(`dokploy ${procedure}: ${status} ${message}`)
    this.status = status
  }
}

export interface DokployClientOptions {
  /** Base URL of the Dokploy panel, e.g. `https://dokploy.example.com`. */
  url: string
  apiKey: string
  fetch?: typeof fetch
  /** Retries after a 429, waiting what `Retry-After` asks (capped at 30 s), before giving up with `RateLimitedError`. */
  rateLimitRetries?: number
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
  /** Longest one request may take before it fails. Uploads are bounded by their caller instead. */
  timeoutMs?: number
}

const MAX_RETRY_WAIT_MS = 30_000

type Query = Record<string, string | number | undefined>

function retryAfterMs(header: string | null): number | undefined {
  if (!header) return undefined
  const seconds = Number(header)
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000)
  const at = Date.parse(header)
  return Number.isNaN(at) ? undefined : Math.max(0, at - Date.now())
}

/** Dokploy's REST view of its tRPC router: queries are GET with query params, mutations POST with JSON. */
export class DokployClient {
  readonly base: URL
  private readonly apiKey: string
  private readonly fetch: typeof fetch
  private readonly rateLimitRetries: number
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>
  private readonly timeoutMs: number

  constructor(options: DokployClientOptions) {
    this.base = new URL(options.url.endsWith("/") ? options.url : `${options.url}/`)
    this.apiKey = options.apiKey
    this.fetch = options.fetch ?? globalThis.fetch
    this.rateLimitRetries = options.rateLimitRetries ?? 3
    this.sleep = options.sleep ?? ((ms, signal) => sleep(ms, undefined, signal ? { signal } : {}))
    this.timeoutMs = options.timeoutMs ?? 30_000
  }

  get<T>(procedure: string, query: Query = {}, signal?: AbortSignal): Promise<T> {
    const url = new URL(`api/${procedure}`, this.base)
    for (const [k, v] of Object.entries(query)) if (v !== undefined) url.searchParams.set(k, String(v))
    return this.send<T>(procedure, url, { method: "GET", ...(signal ? { signal } : {}) })
  }

  post<T>(procedure: string, body: unknown, signal?: AbortSignal): Promise<T> {
    return this.send<T>(procedure, new URL(`api/${procedure}`, this.base), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      ...(signal ? { signal } : {}),
    })
  }

  /** `application.dropDeployment`: multipart with the zip as `zip`. */
  async upload(applicationId: string, archive: Uint8Array, limit: number, signal?: AbortSignal): Promise<void> {
    const form = new FormData()
    form.set("applicationId", applicationId)
    form.set("zip", new Blob([archive as Uint8Array<ArrayBuffer>], { type: "application/zip" }), "source.zip")
    // Dokploy answers 411 to a chunked body; Node's fetch sends a FormData of Blobs with its Content-Length.
    try {
      await this.send(
        "application.dropDeployment",
        new URL("api/application.dropDeployment", this.base),
        { method: "POST", body: form, ...(signal ? { signal } : {}) },
        null,
      )
    } catch (error) {
      if (error instanceof DokployHttpError && error.status === 413)
        throw new ArchiveTooLargeError(archive.length, limit)
      throw error
    }
  }

  private async send<T>(
    procedure: string,
    url: URL,
    init: RequestInit,
    timeoutMs: number | null = this.timeoutMs,
  ): Promise<T> {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await this.sendOnce<T>(procedure, url, init, timeoutMs)
      } catch (error) {
        if (!(error instanceof RateLimitedError) || attempt >= this.rateLimitRetries) throw error
        const wait = Math.min(error.retryAfterMs ?? 1000, MAX_RETRY_WAIT_MS)
        await this.sleep(wait, init.signal ?? undefined)
      }
    }
  }

  private async sendOnce<T>(procedure: string, url: URL, init: RequestInit, timeoutMs: number | null): Promise<T> {
    const timeout = timeoutMs === null ? undefined : AbortSignal.timeout(timeoutMs)
    const signals = [init.signal, timeout].filter((s): s is AbortSignal => s !== undefined && s !== null)
    const signal = signals.length > 0 ? AbortSignal.any(signals) : undefined
    let res: Response
    let text: string
    try {
      res = await this.fetch(url, {
        ...init,
        ...(signal ? { signal } : {}),
        // A redirect would replay the API key to wherever the panel points; it is an error instead.
        redirect: "manual",
        headers: { ...(init.headers as Record<string, string>), "x-api-key": this.apiKey, accept: "application/json" },
      })
      text = await res.text()
    } catch (error) {
      if (init.signal?.aborted) throw error
      if (timeout?.aborted)
        throw new ProviderError(`dokploy ${procedure}: no answer in ${timeoutMs} ms`, { cause: error })
      throw new ProviderError(`dokploy ${procedure}: request failed`, { cause: error })
    }
    if (res.ok) {
      if (!text) return undefined as T
      try {
        return JSON.parse(text) as T
      } catch (error) {
        throw new ProviderError(`dokploy ${procedure}: answered ${res.status} with a body that is not JSON`, {
          cause: error,
        })
      }
    }
    if (res.status >= 300 && res.status < 400) {
      throw new DokployHttpError(
        procedure,
        res.status,
        "redirected; set the Dokploy URL to the address the panel answers on",
      )
    }
    const message = errorMessage(text) || res.statusText
    if (res.status === 401 || res.status === 403) {
      const hint = mentionsServer(url, init)
        ? "the API key must belong to a Dokploy owner or admin, and serverId must name a server that key's organization has"
        : "the API key must belong to a Dokploy owner or admin"
      throw new DokployHttpError(procedure, res.status, `${message} (${hint})`)
    }
    if (res.status === 404) throw new NotFoundError(`dokploy ${procedure}: ${message}`)
    if (res.status === 429)
      throw new RateLimitedError(`dokploy ${procedure}: ${message}`, retryAfterMs(res.headers.get("retry-after")))
    if (/dangerous node/i.test(message)) throw new ArchiveRejectedError(`dokploy refused the archive: ${message}`)
    throw new DokployHttpError(procedure, res.status, message)
  }
}

const mentionsServer = (url: URL, init: RequestInit): boolean =>
  url.searchParams.has("serverId") || (typeof init.body === "string" && init.body.includes('"serverId"'))

interface ErrorBody {
  message?: unknown
  issues?: Array<{ path?: unknown; message?: unknown }>
  data?: { zodError?: { fieldErrors?: Record<string, unknown> } }
}

/** A 400 says only "Input validation failed"; the field and the reason are in `issues` or `data.zodError`. */
function errorMessage(text: string): string {
  let body: ErrorBody
  try {
    body = JSON.parse(text) as ErrorBody
  } catch {
    return text.slice(0, 500)
  }
  if (typeof body?.message !== "string") return text.slice(0, 500)
  const issues = (Array.isArray(body.issues) ? body.issues : []).map((i) => {
    const path = Array.isArray(i.path) ? i.path.join(".") : ""
    return path ? `${path}: ${String(i.message)}` : String(i.message)
  })
  if (!issues.length)
    for (const [field, errors] of Object.entries(body.data?.zodError?.fieldErrors ?? {}))
      issues.push(`${field}: ${Array.isArray(errors) ? errors.join(", ") : String(errors)}`)
  return (issues.length ? `${body.message}: ${issues.join("; ")}` : body.message).slice(0, 1000)
}
