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

  constructor(options: DokployClientOptions) {
    this.base = new URL(options.url.endsWith("/") ? options.url : `${options.url}/`)
    this.apiKey = options.apiKey
    this.fetch = options.fetch ?? globalThis.fetch
    this.rateLimitRetries = options.rateLimitRetries ?? 3
  }

  get<T>(procedure: string, query: Query = {}): Promise<T> {
    const url = new URL(`api/${procedure}`, this.base)
    for (const [k, v] of Object.entries(query)) if (v !== undefined) url.searchParams.set(k, String(v))
    return this.send<T>(procedure, url, { method: "GET" })
  }

  post<T>(procedure: string, body: unknown): Promise<T> {
    return this.send<T>(procedure, new URL(`api/${procedure}`, this.base), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    })
  }

  /** `application.dropDeployment`: multipart with the zip as `zip`. */
  async upload(applicationId: string, archive: Uint8Array, limit: number, signal?: AbortSignal): Promise<void> {
    const form = new FormData()
    form.set("applicationId", applicationId)
    form.set("zip", new Blob([archive as Uint8Array<ArrayBuffer>], { type: "application/zip" }), "source.zip")
    // Dokploy answers 411 to a chunked multipart body, so the form is encoded up front and sent with its length.
    const encoded = new Response(form)
    const body = new Uint8Array(await encoded.arrayBuffer())
    try {
      await this.send("application.dropDeployment", new URL("api/application.dropDeployment", this.base), {
        method: "POST",
        headers: { "content-type": encoded.headers.get("content-type")! },
        body,
        ...(signal ? { signal } : {}),
      })
    } catch (error) {
      if (error instanceof DokployHttpError && error.status === 413)
        throw new ArchiveTooLargeError(archive.length, limit)
      throw error
    }
  }

  private async send<T>(procedure: string, url: URL, init: RequestInit): Promise<T> {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await this.sendOnce<T>(procedure, url, init)
      } catch (error) {
        if (!(error instanceof RateLimitedError) || attempt >= this.rateLimitRetries) throw error
        const wait = Math.min(error.retryAfterMs ?? 1000, MAX_RETRY_WAIT_MS)
        await sleep(wait, undefined, init.signal ? { signal: init.signal } : {})
      }
    }
  }

  private async sendOnce<T>(procedure: string, url: URL, init: RequestInit): Promise<T> {
    let res: Response
    try {
      res = await this.fetch(url, {
        ...init,
        headers: { ...(init.headers as Record<string, string>), "x-api-key": this.apiKey, accept: "application/json" },
      })
    } catch (error) {
      if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) throw error
      throw new ProviderError(`dokploy ${procedure}: request failed`, { cause: error })
    }
    const text = await res.text()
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
    const message = errorMessage(text) || res.statusText
    if (res.status === 401 || res.status === 403)
      throw new DokployHttpError(
        procedure,
        res.status,
        `${message} (the API key must belong to a Dokploy owner or admin)`,
      )
    if (res.status === 404) throw new NotFoundError(`dokploy ${procedure}: ${message}`)
    if (res.status === 429)
      throw new RateLimitedError(`dokploy ${procedure}: ${message}`, retryAfterMs(res.headers.get("retry-after")))
    if (/dangerous node/i.test(message)) throw new ArchiveRejectedError(`dokploy refused the archive: ${message}`)
    throw new DokployHttpError(procedure, res.status, message)
  }
}

function errorMessage(text: string): string {
  try {
    const body = JSON.parse(text) as { message?: unknown }
    if (typeof body?.message === "string") return body.message
  } catch {}
  return text.slice(0, 500)
}
