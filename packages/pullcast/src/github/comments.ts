import type { GitHubClient } from "./client.ts"
import { GitHubNotFoundError } from "./errors.ts"
import { type IssueComment, type RepoRef, repoPath } from "./types.ts"

/** Comment pages scanned for the sticky comment when its id isn't known: 3000 comments. */
export const MAX_COMMENT_PAGES = 30

export interface UpsertCommentInput<T extends IssueComment> {
  repo: RepoRef
  pr: number
  body: string
  findSticky: (comments: readonly T[]) => T | null
  /** Id this App's sticky comment had last time; updated in one request, scanned for again if it is gone. */
  knownId?: number | null
}

export interface UpsertCommentResult {
  id: number
  created: boolean
}

export async function upsertComment<T extends IssueComment>(
  client: GitHubClient,
  input: UpsertCommentInput<T>,
): Promise<UpsertCommentResult> {
  const base = repoPath(input.repo)
  if (input.knownId) {
    try {
      await client.request("PATCH", `${base}/issues/comments/${input.knownId}`, { body: input.body })
      return { id: input.knownId, created: false }
    } catch (error) {
      if (!(error instanceof GitHubNotFoundError)) throw error
    }
  }
  const { items } = await client.paginate<T>(`${base}/issues/${input.pr}/comments`, { maxPages: MAX_COMMENT_PAGES })
  const sticky = input.findSticky(items)
  if (!sticky) {
    // Not retried on a 5xx: the caller's retry scans again first, so a comment that did land isn't posted twice.
    const created = await client.request<{ id: number }>("POST", `${base}/issues/${input.pr}/comments`, {
      body: input.body,
    })
    return { id: created.id, created: true }
  }
  if (sticky.body !== input.body) {
    await client.request("PATCH", `${base}/issues/comments/${sticky.id}`, { body: input.body })
  }
  return { id: sticky.id, created: false }
}
