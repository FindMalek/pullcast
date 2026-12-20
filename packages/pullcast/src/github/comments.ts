import type { GitHubClient } from "./client.ts"
import { GitHubNotFoundError, GitHubPermissionError } from "./errors.ts"
import { type IssueComment, type RepoRef, repoPath } from "./types.ts"

/** Comment pages scanned for the sticky comment when its id isn't known: 3000 comments. */
export const MAX_COMMENT_PAGES = 30

export interface UpsertCommentInput<T extends IssueComment> {
  repo: RepoRef
  pr: number
  body: string
  findSticky: (comments: readonly T[]) => T | null
  /** Id this App's sticky comment had last time; read and checked with `findSticky`, scanned for again if it fails. */
  knownId?: number | null
}

export interface UpsertCommentResult {
  id: number
  created: boolean
}

/** Null when no sticky comment turned up in a scan that hit its page cap: posting could duplicate one past it. */
export async function upsertComment<T extends IssueComment>(
  client: GitHubClient,
  input: UpsertCommentInput<T>,
): Promise<UpsertCommentResult | null> {
  const base = repoPath(input.repo)
  const issue = `${base}/issues/${input.pr}`.toLowerCase()
  let sticky: T | null = null
  if (input.knownId) {
    try {
      const known = await client.request<T>("GET", `${base}/issues/comments/${input.knownId}`)
      // An id restored from an older database may name this App's comment on another PR.
      if (known.issue_url?.toLowerCase().endsWith(issue)) sticky = input.findSticky([known])
    } catch (error) {
      // A 403 is treated like a 404: an id this App can no longer read, e.g. after a database restore, is scanned for.
      if (!(error instanceof GitHubNotFoundError) && !(error instanceof GitHubPermissionError)) throw error
    }
  }
  if (!sticky) {
    const { items, complete } = await client.paginate<T>(`${base}/issues/${input.pr}/comments`, {
      maxPages: MAX_COMMENT_PAGES,
    })
    sticky = input.findSticky(items)
    if (!sticky && !complete) return null
  }
  // Not retried on a 5xx: the caller's retry scans again first, so a comment that did land isn't posted twice.
  const post = async (): Promise<UpsertCommentResult> => {
    const created = await client.request<{ id: number }>("POST", `${base}/issues/${input.pr}/comments`, {
      body: input.body,
    })
    return { id: created.id, created: true }
  }
  if (!sticky) return post()
  if (sticky.body !== input.body) {
    try {
      await client.request("PATCH", `${base}/issues/comments/${sticky.id}`, { body: input.body })
    } catch (error) {
      // Deleted after it was read. Only a 404 on the list or the POST means the PR itself is gone.
      if (!(error instanceof GitHubNotFoundError)) throw error
      return post()
    }
  }
  return { id: sticky.id, created: false }
}
