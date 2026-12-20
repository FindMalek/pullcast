import type { ActionTarget } from "./authenticate.ts"
import {
  ACTION_ERROR_STATUS,
  ACTION_PREVIEW_PATH,
  ACTION_RESULTS_PATH,
  ActionContractError,
  type ActionErrorCode,
  type ActionPreviewResponse,
  type ActionResultsAccepted,
  type ActionResultsRequest,
  LIMITS,
} from "./types.ts"
import { parseActionResultsRequest } from "./validate.ts"

type Fetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>

/** A newer commit was pushed: the run's results are for an old head and must be dropped, not retried. */
export interface Stale {
  stale: true
}

export interface ActionClientOptions {
  serverUrl: string
  instanceId: string
  /** Mints one GitHub OIDC token for an audience; called once per request, since the server refuses a reused one. */
  idToken: (audience: string) => Promise<string>
  fetch?: Fetch
  sleep?: (ms: number) => Promise<void>
  now?: () => number
  /** Per request, token minting not included. */
  requestTimeoutMs?: number
}

export interface WaitOptions {
  intervalMs?: number
  /** The whole wait, retries of failed polls included. */
  timeoutMs?: number
}

export interface IdTokenOptions {
  /** Where the `::add-mask::` command goes; the runner reads it from stdout. */
  log?: (line: string) => void
  sleep?: (ms: number) => Promise<void>
  timeoutMs?: number
}

const realSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))
const MINT_TRIES = 5
/** A network error, a timeout or a 5xx: worth another try. */
const transient = (error: unknown) => error instanceof TransientError || error instanceof TypeError || isTimeout(error)
const isTimeout = (error: unknown) => error instanceof DOMException && error.name === "TimeoutError"

class TransientError extends Error {}

/**
 * Requests an OIDC token from the runner, like `core.getIDToken`: from `ACTIONS_ID_TOKEN_REQUEST_URL` with
 * `ACTIONS_ID_TOKEN_REQUEST_TOKEN`, which the runner sets only for a job with `permissions: id-token: write`.
 * Network errors and 5xx answers are retried with backoff, and the token is masked in the job log.
 */
export function githubIdToken(
  env: Record<string, string | undefined> = process.env,
  doFetch: Fetch = fetch,
  options: IdTokenOptions = {},
): (audience: string) => Promise<string> {
  const log = options.log ?? ((line: string) => process.stdout.write(`${line}\n`))
  const sleep = options.sleep ?? realSleep
  return async (audience) => {
    const url = env.ACTIONS_ID_TOKEN_REQUEST_URL
    const token = env.ACTIONS_ID_TOKEN_REQUEST_TOKEN
    if (!url || !token) throw new Error("no OIDC token available: give the job `permissions: id-token: write`")
    for (let attempt = 1; ; attempt++) {
      try {
        const res = await doFetch(`${url}&audience=${encodeURIComponent(audience)}`, {
          headers: { authorization: `Bearer ${token}`, accept: "application/json" },
          signal: AbortSignal.timeout(options.timeoutMs ?? 10_000),
        })
        if (res.status >= 500) throw new TransientError(`the runner refused an OIDC token: ${res.status}`)
        if (!res.ok) throw new Error(`the runner refused an OIDC token: ${res.status}`)
        const { value } = (await res.json()) as { value?: unknown }
        if (typeof value !== "string" || value === "") throw new Error("the runner sent no OIDC token")
        log(`::add-mask::${value}`)
        return value
      } catch (error) {
        if (!transient(error) || attempt >= MINT_TRIES) throw error
        await sleep(1000 * 2 ** (attempt - 1))
      }
    }
  }
}

const SETTLING = new Set(["queued", "building"])
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"])
/** The runner can see the push before the server's webhook does, so a first `stale_sha` gets a few more looks. */
const EARLY_STALE_TRIES = 3
const EARLY_STALE_MS = 5_000

function serverBase(serverUrl: string): string {
  const url = new URL(serverUrl)
  const loopback = LOOPBACK.has(url.hostname) || url.hostname.startsWith("127.")
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) {
    throw new Error(`server-url must be https (plain http only on this machine): ${url.origin}`)
  }
  return serverUrl.replace(/\/+$/, "")
}

export function createActionClient(options: ActionClientOptions) {
  const doFetch = options.fetch ?? fetch
  const sleep = options.sleep ?? realSleep
  const now = options.now ?? Date.now
  const base = serverBase(options.serverUrl)
  const audience = `pullcast:${options.instanceId}`

  async function call<T>(path: string, init: RequestInit = {}): Promise<T | Stale> {
    const token = await options.idToken(audience)
    const headers = new Headers(init.headers)
    headers.set("authorization", `Bearer ${token}`)
    const res = await doFetch(`${base}${path}`, {
      ...init,
      headers,
      signal: AbortSignal.timeout(options.requestTimeoutMs ?? 30_000),
    })
    if (res.ok) return (await res.json()) as T
    const body = (await res.json().catch(() => ({}))) as { error?: unknown; message?: unknown }
    const code =
      typeof body.error === "string" && Object.hasOwn(ACTION_ERROR_STATUS, body.error) ? body.error : undefined
    if (code === "stale_sha") return { stale: true }
    const message = `pullcast answered ${res.status}${typeof body.message === "string" ? `: ${body.message}` : ""}`
    if (res.status >= 500) throw new TransientError(message)
    if (code) throw new ActionContractError(code as ActionErrorCode, message)
    throw new Error(message)
  }

  function preview(target: ActionTarget): Promise<ActionPreviewResponse | Stale> {
    const query = new URLSearchParams({
      repo_id: String(target.repo.id),
      repo: target.repo.fullName,
      pr: String(target.pr),
      sha: target.sha,
    })
    return call<ActionPreviewResponse>(`${ACTION_PREVIEW_PATH}?${query}`)
  }

  return {
    preview,

    /**
     * `target.sha` is the PR head, not the merge commit GitHub checks out for `pull_request`. Polls until the preview
     * lists apps and none is queued or building (failed or skipped counts as settled), retrying network errors and
     * 5xx answers with backoff until the deadline.
     */
    async waitForPreview(target: ActionTarget, wait: WaitOptions = {}): Promise<ActionPreviewResponse | Stale> {
      const timeoutMs = wait.timeoutMs ?? 20 * 60_000
      const deadline = now() + timeoutMs
      let answered = false
      let staleTries = 0
      let failures = 0
      for (;;) {
        let pause = wait.intervalMs ?? 10_000
        let failed: unknown
        try {
          const answer = await preview(target)
          failures = 0
          if ("stale" in answer) {
            if (answered || ++staleTries > EARLY_STALE_TRIES) return answer
            pause = EARLY_STALE_MS
          } else {
            answered = true
            const apps = Object.values(answer.apps)
            if (apps.length > 0 && !apps.some((app) => SETTLING.has(app.status))) return answer
          }
        } catch (error) {
          if (!transient(error)) throw error
          failed = error
          pause = Math.min(1000 * 2 ** failures++, 30_000)
        }
        if (now() + pause > deadline) throw failed ?? new Error(`preview still building after ${timeoutMs} ms`)
        await sleep(pause)
      }
    },

    /** Checks the body against the contract first, so a bad plugin fails here with the reason, not as a 422. */
    async postResults(results: ActionResultsRequest): Promise<ActionResultsAccepted | Stale> {
      const body = JSON.stringify(parseActionResultsRequest(results))
      const bytes = Buffer.byteLength(body)
      if (bytes > LIMITS.bodyBytes) {
        throw new ActionContractError("payload_too_large", `results are ${bytes} bytes, over ${LIMITS.bodyBytes}`)
      }
      return call<ActionResultsAccepted>(ACTION_RESULTS_PATH, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
      })
    },
  }
}

export type ActionClient = ReturnType<typeof createActionClient>
