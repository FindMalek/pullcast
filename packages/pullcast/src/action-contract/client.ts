import { isIPv4 } from "node:net"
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

/**
 * A newer commit was pushed, or (`gone`) the preview was torn down after the run saw it: the run's results must be
 * dropped, not retried.
 */
export interface Stale {
  stale: true
  gone?: true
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

export interface PostOptions {
  /** The whole post, retries of failed attempts included. */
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
/** fetch's own network failure, a timeout or a retryable 5xx: worth another try. A bug's TypeError is not. */
const transient = (error: unknown) =>
  error instanceof TransientError ||
  error instanceof RetryableContractError ||
  (error instanceof TypeError && error.message === "fetch failed") ||
  isTimeout(error)
const isTimeout = (error: unknown) => error instanceof DOMException && error.name === "TimeoutError"

class TransientError extends Error {
  readonly status: number | undefined

  constructor(message: string, status?: number) {
    super(message)
    this.status = status
  }
}

/** A 5xx that names a contract code (`keys_unavailable`): retried, and the code is kept if it never clears. */
class RetryableContractError extends ActionContractError {}

/** A 500 may be a blip, but one that keeps coming is a bug on the server and is not retried past this. */
const MAX_INTERNAL_ERRORS = 3
const RETRY_CAP_MS = 30_000

/** Tracks failed tries for one wait; `pause` is the backoff before the next try, or undefined when it must not retry. */
function backoff() {
  let failures = 0
  let internal = 0
  return {
    reset() {
      failures = 0
      internal = 0
    },
    pause(error: unknown): number | undefined {
      if (!transient(error)) return undefined
      if (error instanceof TransientError && error.status === 500 && ++internal >= MAX_INTERNAL_ERRORS) return undefined
      return Math.min(1000 * 2 ** failures++, RETRY_CAP_MS)
    },
  }
}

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
const LOOPBACK = new Set(["localhost", "[::1]"])
/** With live apps listed the wait can run long; with none, the server likely never planned this PR. */
const NO_APPS_WAIT_MS = 2 * 60_000
/** The runner can see the push before the server's webhook does, so a first `stale_sha` gets a few more looks. */
const EARLY_STALE_TRIES = 3
const EARLY_STALE_MS = 5_000

function serverBase(serverUrl: string): string {
  const url = new URL(serverUrl)
  // An IPv4 literal only: `127.evil.example` and `127.0.0.1.nip.io` are names anyone can point anywhere.
  const loopback = LOOPBACK.has(url.hostname) || (isIPv4(url.hostname) && url.hostname.startsWith("127."))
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
    if (res.status >= 500) {
      if (code) throw new RetryableContractError(code as ActionErrorCode, message)
      throw new TransientError(message, res.status)
    }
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
      const retry = backoff()
      let answered = false
      let staleTries = 0
      let emptySince: number | undefined
      for (;;) {
        let pause: number | undefined = wait.intervalMs ?? 10_000
        let failed: unknown
        try {
          const answer = await preview(target)
          retry.reset()
          if ("stale" in answer) {
            if (answered || ++staleTries > EARLY_STALE_TRIES) return answer
            pause = EARLY_STALE_MS
          } else {
            if (
              answer === null ||
              typeof answer.apps !== "object" ||
              answer.apps === null ||
              Array.isArray(answer.apps)
            )
              throw new Error("pullcast sent a preview without an apps object")
            answered = true
            const apps = Object.values(answer.apps)
            if (apps.length > 0 && !apps.some((app) => SETTLING.has(app.status))) return answer
            if (apps.length > 0) emptySince = undefined
            else emptySince ??= now()
            if (emptySince !== undefined && emptySince + NO_APPS_WAIT_MS <= now())
              throw new Error(
                `pullcast listed no apps for this preview for ${NO_APPS_WAIT_MS / 60_000} min; check that the server reads this repo's pullcast.config.ts`,
              )
          }
        } catch (error) {
          // #158: a PR closed or torn down after the run saw its preview answers 404; that is a drop, not a failure.
          if (answered && error instanceof ActionContractError && error.code === "preview_not_found")
            return { stale: true, gone: true }
          pause = retry.pause(error)
          if (pause === undefined) throw error
          failed = error
        }
        if (now() + pause > deadline) throw failed ?? new Error(`preview still building after ${timeoutMs} ms`)
        await sleep(pause)
      }
    },

    /** Checks the body against the contract first, so a bad plugin fails here with the reason, not as a 422. */
    async postResults(results: ActionResultsRequest, post: PostOptions = {}): Promise<ActionResultsAccepted | Stale> {
      const body = JSON.stringify(parseActionResultsRequest(results))
      const bytes = Buffer.byteLength(body)
      if (bytes > LIMITS.bodyBytes) {
        throw new ActionContractError("payload_too_large", `results are ${bytes} bytes, over ${LIMITS.bodyBytes}`)
      }
      const deadline = now() + (post.timeoutMs ?? 5 * 60_000)
      const retry = backoff()
      for (;;) {
        try {
          return await call<ActionResultsAccepted>(ACTION_RESULTS_PATH, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body,
          })
        } catch (error) {
          if (error instanceof ActionContractError && error.code === "preview_not_found")
            return { stale: true, gone: true }
          const pause = retry.pause(error)
          if (pause === undefined || now() + pause > deadline) throw error
          await sleep(pause)
        }
      }
    },
  }
}

export type ActionClient = ReturnType<typeof createActionClient>
