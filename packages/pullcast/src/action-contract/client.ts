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
}

export interface WaitOptions {
  intervalMs?: number
  attempts?: number
}

/**
 * Mints tokens the way `core.getIDToken` does, from the runner's request URL and token, which the runner sets only
 * for a job with `permissions: id-token: write`.
 */
export function githubIdToken(
  env: Record<string, string | undefined> = process.env,
  doFetch: Fetch = fetch,
): (audience: string) => Promise<string> {
  return async (audience) => {
    const url = env.ACTIONS_ID_TOKEN_REQUEST_URL
    const token = env.ACTIONS_ID_TOKEN_REQUEST_TOKEN
    if (!url || !token) throw new Error("no OIDC token available: give the job `permissions: id-token: write`")
    const res = await doFetch(`${url}&audience=${encodeURIComponent(audience)}`, {
      headers: { authorization: `Bearer ${token}`, accept: "application/json" },
    })
    if (!res.ok) throw new Error(`the runner refused an OIDC token: ${res.status}`)
    const { value } = (await res.json()) as { value?: unknown }
    if (typeof value !== "string" || value === "") throw new Error("the runner sent no OIDC token")
    return value
  }
}

const SETTLING = new Set(["queued", "building"])

export function createActionClient(options: ActionClientOptions) {
  const doFetch = options.fetch ?? fetch
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
  const base = options.serverUrl.replace(/\/+$/, "")
  const audience = `pullcast:${options.instanceId}`

  async function call<T>(path: string, init: RequestInit = {}): Promise<T | Stale> {
    const token = await options.idToken(audience)
    const headers = new Headers(init.headers)
    headers.set("authorization", `Bearer ${token}`)
    const res = await doFetch(`${base}${path}`, { ...init, headers })
    if (res.ok) return (await res.json()) as T
    const body = (await res.json().catch(() => ({}))) as { error?: unknown; message?: unknown }
    const code = typeof body.error === "string" && body.error in ACTION_ERROR_STATUS ? body.error : undefined
    if (code === "stale_sha") return { stale: true }
    const message = typeof body.message === "string" ? body.message : `pullcast answered ${res.status}`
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

    /** `target.sha` is the PR head, not the merge commit GitHub checks out for `pull_request`. Polls until no app is queued or building; a failed or skipped app counts as settled. */
    async waitForPreview(target: ActionTarget, wait: WaitOptions = {}): Promise<ActionPreviewResponse | Stale> {
      const attempts = wait.attempts ?? 120
      for (let i = 1; ; i++) {
        const answer = await preview(target)
        if ("stale" in answer) return answer
        if (!Object.values(answer.apps).some((app) => SETTLING.has(app.status))) return answer
        if (i >= attempts) throw new Error(`preview still building after ${attempts} checks`)
        await sleep(wait.intervalMs ?? 10_000)
      }
    },

    /** Checks the body against the contract first, so a bad plugin fails here with the reason, not as a 422. */
    async postResults(results: ActionResultsRequest): Promise<ActionResultsAccepted | Stale> {
      const body = parseActionResultsRequest(results)
      return call<ActionResultsAccepted>(ACTION_RESULTS_PATH, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      })
    },
  }
}

export type ActionClient = ReturnType<typeof createActionClient>
