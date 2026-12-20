import type { DatabaseSync } from "node:sqlite"
import type { Context, Hono } from "hono"
import type { ContentfulStatusCode } from "hono/utils/http-status"
import {
  ACTION_PREVIEW_PATH,
  ACTION_RESULTS_PATH,
  type ActionAppStatus,
  type ActionAuthOptions,
  ActionContractError,
  type ActionPreviewLookup,
  type ActionPreviewResponse,
  authorizeAction,
  checkActionClaims,
  checkContentLength,
  JwksCache,
  LIMITS,
  parseActionResultsJson,
  type ReplayStore,
  verifyActionToken,
} from "../action-contract/index.ts"
import type { AppStatus } from "../comment/index.ts"
import { type GitHubClient, GitHubNotFoundError } from "../github/index.ts"
import { createStore, type PrRow } from "../orchestrator/store.ts"
import { readCapped } from "./web.ts"

export interface ActionRoutesOptions {
  db: DatabaseSync
  /** `pullcast:<instanceId>`, the audience the Action asks GitHub for. */
  audience: () => string
  /** A client for the PR's installation, to read a merge commit's parents. */
  github: (installationId: number) => GitHubClient | undefined
  jwks?: JwksCache
  now?: () => number
}

const SHA = /^[0-9a-f]{40}$/
const ID = /^[1-9]\d{0,15}$/

const STATUS: Record<AppStatus, ActionAppStatus> = {
  queued: "queued",
  building: "building",
  ready: "ready",
  "hook-failed": "failed",
  failed: "failed",
  unhealthy: "failed",
  canceled: "failed",
  lost: "failed",
  superseded: "superseded",
  skipped: "skipped",
  "torn-down": "torn-down",
}

export function createReplayStore(db: DatabaseSync, now: () => number): ReplayStore {
  const prune = db.prepare("DELETE FROM action_tokens WHERE expires_at <= ?")
  const insert = db.prepare("INSERT OR IGNORE INTO action_tokens (jti, expires_at) VALUES (?, ?)")
  return {
    remember(jti, expiresAtSeconds) {
      prune.run(Math.floor(now() / 1000))
      return Number(insert.run(jti, expiresAtSeconds).changes) > 0
    },
  }
}

const positiveId = (raw: string | undefined, name: string): number => {
  const value = Number(raw)
  if (!raw || !ID.test(raw) || !Number.isSafeInteger(value)) {
    throw new ActionContractError("invalid_request", `${name} must be a positive integer`)
  }
  return value
}

export function mountAction(app: Hono, options: ActionRoutesOptions): void {
  const now = options.now ?? Date.now
  const store = createStore(options.db, now)
  const jwks = options.jwks ?? new JwksCache()
  const replay = createReplayStore(options.db, now)

  /** One per request: `isMergeCommitOf` reads the PR row `findPreview` just loaded. */
  function authOptions(): ActionAuthOptions {
    let pr: PrRow | undefined
    const lookup: ActionPreviewLookup = {
      isInstalled: (repoId) => store.hasOpenPr(repoId),
      findPreview(repoId, number) {
        pr = store.pr(repoId, number)
        if (pr?.open !== 1) return null
        const apps = store.apps(repoId, number).filter((a) => a.teardown === 0 && a.status !== "torn-down")
        return {
          headSha: pr.head_sha,
          headRef: pr.branch,
          mergeSha: null,
          defaultBranch: "",
          apps: apps.map((a) => a.app),
        }
      },
      async isMergeCommitOf(_repoId, mergeSha, headSha) {
        const client = pr && SHA.test(mergeSha) ? options.github(pr.installation_id) : undefined
        if (!pr || !client) return false
        try {
          const commit = await client.request<{ parents?: { sha?: unknown }[] }>(
            "GET",
            `/repos/${pr.owner}/${pr.repo}/commits/${mergeSha}`,
          )
          return (commit.parents ?? []).some((parent) => parent.sha === headSha)
        } catch (error) {
          if (error instanceof GitHubNotFoundError) return false
          throw error
        }
      },
    }
    return { audience: options.audience(), jwks, lookup, replay, now }
  }

  const fail = (c: Context, error: unknown) => {
    if (!(error instanceof ActionContractError)) throw error
    return c.json(error.toResponse(), error.status as ContentfulStatusCode)
  }

  app.get(ACTION_PREVIEW_PATH, async (c) => {
    try {
      const auth = authOptions()
      const claims = await verifyActionToken(c.req.header("authorization"), auth)
      const repo = { id: positiveId(c.req.query("repo_id"), "repo_id"), fullName: c.req.query("repo") ?? "" }
      const pr = positiveId(c.req.query("pr"), "pr")
      const sha = c.req.query("sha") ?? ""
      if (!SHA.test(sha)) throw new ActionContractError("invalid_request", "sha must be 40 lowercase hex")
      await authorizeAction(claims, { repo, pr, sha }, auth)
      const apps: ActionPreviewResponse["apps"] = {}
      for (const row of store.apps(repo.id, pr)) apps[row.app] = { status: STATUS[row.status], url: row.url }
      return c.json({ pr, sha, apps } satisfies ActionPreviewResponse)
    } catch (error) {
      return fail(c, error)
    }
  })

  app.post(ACTION_RESULTS_PATH, async (c) => {
    try {
      checkContentLength(c.req.header("content-length"))
      const auth = authOptions()
      const claims = await verifyActionToken(c.req.header("authorization"), auth)
      await checkActionClaims(claims, auth)
      const body = await readCapped(c.req.raw, LIMITS.bodyBytes)
      if (!body) throw new ActionContractError("payload_too_large", `body over ${LIMITS.bodyBytes} bytes`)
      const request = parseActionResultsJson(Buffer.from(body).toString("utf8"))
      const apps = Object.keys(request.apps)
      await authorizeAction(claims, { repo: request.repo, pr: request.pr, sha: request.sha, apps }, auth)
      if (!store.saveActionResults(request.repo.id, request.pr, request.sha, request.apps)) {
        throw new ActionContractError("stale_sha", "a newer commit was pushed while the results were checked")
      }
      return c.json({ accepted: true, apps })
    } catch (error) {
      return fail(c, error)
    }
  })
}
