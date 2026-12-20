import { DEFAULT_SKEW_SECONDS, type GithubOidcClaims, type VerifyOidcOptions, verifyGithubOidcToken } from "./oidc.ts"
import { ActionContractError, type ActionRepo } from "./types.ts"

export interface ActionPreview {
  headSha: string
  headRef: string
  mergeSha: string | null
  defaultBranch: string
  apps: string[]
}

export interface ActionPreviewLookup {
  isInstalled(repositoryId: number): boolean | Promise<boolean>
  allowsPullRequestTarget?(repositoryId: number): boolean | Promise<boolean>
  findPreview(repositoryId: number, pr: number): ActionPreview | null | Promise<ActionPreview | null>
  isMergeCommitOf?(repositoryId: number, mergeSha: string, headSha: string): boolean | Promise<boolean>
}

export interface ReplayStore {
  remember(jti: string, expiresAtSeconds: number): boolean | Promise<boolean>
}

export class MemoryReplayStore implements ReplayStore {
  readonly #seen = new Map<string, number>()
  readonly #now: () => number

  constructor(now: () => number = Date.now) {
    this.#now = now
  }

  remember(jti: string, expiresAtSeconds: number): boolean {
    const nowSeconds = this.#now() / 1000
    for (const [seen, expiresAt] of this.#seen) {
      if (expiresAt <= nowSeconds) this.#seen.delete(seen)
    }
    if (this.#seen.has(jti)) return false
    this.#seen.set(jti, expiresAtSeconds)
    return true
  }
}

export interface ActionTarget {
  repo: ActionRepo
  pr: number
  sha: string
  apps?: string[]
}

export interface ActionAuthOptions extends VerifyOidcOptions {
  lookup: ActionPreviewLookup
  replay: ReplayStore
}

function mismatch(message: string): never {
  throw new ActionContractError("claims_mismatch", message)
}

export function bearerToken(authorization: string | undefined | null): string {
  const match = /^Bearer ([^\s]+)$/.exec(authorization ?? "")
  if (!match) throw new ActionContractError("invalid_token", "expected Authorization: Bearer <token>")
  return match[1]!
}

export async function verifyActionToken(
  authorization: string | undefined | null,
  options: ActionAuthOptions,
): Promise<GithubOidcClaims> {
  return verifyGithubOidcToken(bearerToken(authorization), options)
}

export async function checkActionClaims(claims: GithubOidcClaims, options: ActionAuthOptions): Promise<number> {
  const repositoryId = Number(claims.repository_id)
  if (!/^[1-9]\d{0,15}$/.test(claims.repository_id) || !Number.isSafeInteger(repositoryId)) {
    mismatch("repository_id is not a GitHub id")
  }
  if (!(await options.lookup.isInstalled(repositoryId))) {
    throw new ActionContractError("repo_not_installed", "repository is not installed on this instance")
  }
  if (claims.event_name === "pull_request") return repositoryId
  if (claims.event_name === "pull_request_target") {
    let allowed: unknown
    try {
      allowed = await options.lookup.allowsPullRequestTarget?.(repositoryId)
    } catch {
      mismatch("could not check whether pull_request_target is enabled")
    }
    if (allowed === true) return repositoryId
    mismatch("pull_request_target is not enabled for this repository")
  }
  mismatch("event_name must be pull_request")
}

export async function authorizeAction(
  claims: GithubOidcClaims,
  target: ActionTarget,
  options: ActionAuthOptions,
): Promise<ActionPreview> {
  const { lookup } = options
  if (claims.repository_id !== String(target.repo.id)) mismatch("repository_id does not match the request")
  if (claims.repository.toLowerCase() !== target.repo.fullName.toLowerCase()) {
    mismatch("repository does not match the request")
  }
  await checkActionClaims(claims, options)

  const preview = await lookup.findPreview(target.repo.id, target.pr)
  if (!preview) throw new ActionContractError("preview_not_found", `no preview for PR #${target.pr}`)
  if (target.sha !== preview.headSha) {
    throw new ActionContractError("stale_sha", "sha is not the preview's current head")
  }

  if (claims.head_ref !== preview.headRef) mismatch("head_ref is not this pull request's branch")
  if (claims.event_name === "pull_request") {
    if (claims.ref !== `refs/pull/${target.pr}/merge`) mismatch("ref is not this pull request")
    const mergeOk =
      claims.sha === preview.mergeSha ||
      (await lookup.isMergeCommitOf?.(target.repo.id, claims.sha, preview.headSha)) === true
    if (!mergeOk) mismatch("token sha is not a merge commit of the current head")
  } else if (claims.ref !== `refs/heads/${preview.defaultBranch}`) {
    mismatch("ref is not the default branch")
  }

  const unknown = (target.apps ?? []).filter((app) => !preview.apps.includes(app))
  if (unknown.length > 0) {
    throw new ActionContractError("invalid_request", `unknown apps: ${unknown.join(", ")}`)
  }

  const keepUntil = claims.exp + (options.skewSeconds ?? DEFAULT_SKEW_SECONDS)
  if (!(await options.replay.remember(claims.jti, keepUntil))) {
    throw new ActionContractError("replayed_token", "token was already used")
  }
  return preview
}
