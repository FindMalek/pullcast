import type { RepoCoords } from "./types.ts"

/** The webhook signature covers only the body, so every field the orchestrator reads is checked here. */
export class PayloadError extends Error {}

type Obj = Record<string, unknown>

const SHA = /^[0-9a-f]{40}$/
const SHA_PREFIX = /^[0-9a-f]{7,40}$/
// Enterprise managed users carry an `_shortcode` suffix.
const LOGIN = /^[A-Za-z0-9_-]{1,100}(\[bot\])?$/
const REPO_NAME = /^[A-Za-z0-9._-]{1,100}$/

function obj(value: unknown, path: string): Obj {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    throw new PayloadError(`${path} is not an object`)
  return value as Obj
}

function id(value: unknown, path: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0)
    throw new PayloadError(`${path} is not an id`)
  return value
}

function str(value: unknown, path: string, pattern?: RegExp, max = 255): string {
  if (typeof value !== "string" || value.length === 0 || value.length > max || (pattern && !pattern.test(value))) {
    throw new PayloadError(`${path} is not a valid string`)
  }
  return value
}

function repoCoords(payload: Obj): RepoCoords {
  const repository = obj(payload.repository, "repository")
  const owner = obj(repository.owner, "repository.owner")
  return {
    id: id(repository.id, "repository.id"),
    ...(owner.id === undefined ? {} : { ownerId: id(owner.id, "repository.owner.id") }),
    owner: str(owner.login, "repository.owner.login", LOGIN),
    name: str(repository.name, "repository.name", REPO_NAME),
    installationId: id(obj(payload.installation, "installation").id, "installation.id"),
  }
}

export interface PullRequestView {
  repo: RepoCoords
  number: number
  headSha: string
  baseSha: string
  /** The branch the PR merges into; it lives in the base repo, so a git-building provider can clone it. */
  baseBranch: string
  branch: string
  fork: boolean
  draft: boolean
  bot: boolean
  open: boolean
  /** GitHub's `updated_at`, on GitHub's clock like a comment's `created_at`; never earlier than the head's push. */
  updatedAt: number
}

function time(value: unknown, path: string): number {
  const at = Date.parse(str(value, path))
  if (!Number.isFinite(at)) throw new PayloadError(`${path} is not a time`)
  return at
}

/** A `pull_request` object, from a webhook or `GET /pulls/:n`, checked against the repo it belongs to. */
export function readPullRequest(repo: RepoCoords, value: unknown): PullRequestView {
  const pr = obj(value, "pull_request")
  const head = obj(pr.head, "pull_request.head")
  const base = obj(pr.base, "pull_request.base")
  const baseRepo = obj(base.repo, "pull_request.base.repo")
  if (id(baseRepo.id, "pull_request.base.repo.id") !== repo.id)
    throw new PayloadError("pull request is for another repo")
  const headRepo = head.repo === null ? null : obj(head.repo, "pull_request.head.repo")
  const baseOwner = baseRepo.owner === undefined ? undefined : obj(baseRepo.owner, "pull_request.base.repo.owner")
  // Fresh from GitHub on every read, so a PR stored before owner ids were kept still matches an account entry.
  const ownerId = baseOwner?.id === undefined ? repo.ownerId : id(baseOwner.id, "pull_request.base.repo.owner.id")
  const user = obj(pr.user, "pull_request.user")
  const state = str(pr.state, "pull_request.state")
  if (state !== "open" && state !== "closed") throw new PayloadError("pull_request.state is unknown")
  return {
    repo: ownerId === undefined ? repo : { ...repo, ownerId },
    number: id(pr.number, "pull_request.number"),
    headSha: str(head.sha, "pull_request.head.sha", SHA),
    baseSha: str(base.sha, "pull_request.base.sha", SHA),
    baseBranch: str(base.ref, "pull_request.base.ref"),
    branch: str(head.ref, "pull_request.head.ref"),
    fork: headRepo === null || id(headRepo.id, "pull_request.head.repo.id") !== repo.id,
    draft: pr.draft === true,
    bot: user.type === "Bot",
    open: state === "open",
    updatedAt: time(pr.updated_at, "pull_request.updated_at"),
  }
}

export type OrchestratorEvent =
  | { kind: "pull_request"; pr: PullRequestView }
  | { kind: "deploy_command"; repo: RepoCoords; number: number; login: string; createdAt: number; sha?: string }
  | { kind: "ignore"; reason: string }

const OPEN_ACTIONS = new Set(["opened", "synchronize", "reopened", "ready_for_review", "converted_to_draft"])

export function readEvent(event: string, value: unknown): OrchestratorEvent {
  const payload = obj(value, "payload")
  if (event === "pull_request") {
    const action = str(payload.action, "action")
    if (!OPEN_ACTIONS.has(action) && action !== "closed") return { kind: "ignore", reason: `action ${action}` }
    const repo = repoCoords(payload)
    const pr = readPullRequest(repo, payload.pull_request)
    if (id(payload.number, "number") !== pr.number) throw new PayloadError("number does not match pull_request")
    if (action === "closed" ? pr.open : !pr.open)
      throw new PayloadError(`action ${action} on a ${pr.open ? "open" : "closed"} pr`)
    return { kind: "pull_request", pr }
  }
  if (event === "issue_comment") {
    if (payload.action !== "created") return { kind: "ignore", reason: "comment not created" }
    const issue = obj(payload.issue, "issue")
    obj(issue.pull_request, "issue.pull_request")
    const comment = obj(payload.comment, "comment")
    const body = str(comment.body, "comment.body", undefined, 65536)
    const command = /^\/pullcast deploy(?:\s+(\S+))?(?:\s|$)/.exec(body.trim())
    if (!command) return { kind: "ignore", reason: "not a deploy command" }
    const named = command[1]?.toLowerCase()
    return {
      kind: "deploy_command",
      repo: repoCoords(payload),
      number: id(issue.number, "issue.number"),
      login: str(obj(comment.user, "comment.user").login, "comment.user.login", LOGIN),
      createdAt: time(comment.created_at, "comment.created_at"),
      ...(named && SHA_PREFIX.test(named) ? { sha: named } : {}),
    }
  }
  return { kind: "ignore", reason: `event ${event}` }
}
