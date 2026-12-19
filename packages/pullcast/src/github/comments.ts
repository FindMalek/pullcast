import type { GitHubClient } from "./client.ts"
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
  if (!sticky) {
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
