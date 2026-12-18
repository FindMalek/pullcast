export interface RepoRef {
  owner: string
  repo: string
}

export type PreviewStatus =
  | "queued"
  | "building"
  | "ready"
  | "hook-failed"
  | "failed"
  | "unhealthy"
  | "canceled"
  | "lost"
  | "superseded"
  | "skipped"
  | "torn-down"

export interface IssueComment {
  id: number
  body?: string | null
  performed_via_github_app?: { id: number } | null
}

export function repoPath(repo: RepoRef): string {
  return `/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.repo)}`
}

export function environmentName(app: string): string {
  return `Preview / ${app}`
}
