import type { GitHubClient } from "./client.ts"
import { GitHubNotFoundError } from "./errors.ts"
import { type IssueComment, type RepoRef, repoPath } from "./types.ts"

export interface UpsertCommentInput<T extends IssueComment> {
  repo: RepoRef
  pr: number
  body: string
  findSticky: (comments: readonly T[]) => T | null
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
  const comments = await client.paginate<T>(`${base}/issues/${input.pr}/comments`)
  const sticky = input.findSticky(comments)
  if (sticky && sticky.body !== input.body) {
    try {
      await client.request("PATCH", `${base}/issues/comments/${sticky.id}`, { body: input.body })
    } catch (error) {
      // Deleted after the list was read: post a new one. Only a 404 on the list or the POST means the PR is gone.
      if (!(error instanceof GitHubNotFoundError)) throw error
      return post()
    }
  }
  return sticky ? { id: sticky.id, created: false } : post()

  async function post(): Promise<UpsertCommentResult> {
    const created = await client.request<{ id: number }>("POST", `${base}/issues/${input.pr}/comments`, {
      body: input.body,
    })
    return { id: created.id, created: true }
  }
}
