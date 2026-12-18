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

/** Backslash-escapes markdown punctuation so untrusted text renders as text, with no links, html or mentions. */
export function escapeMarkdown(text: string): string {
  return text.replace(/[\\`*_{}[\]()#+\-.!|<>~@&:]/g, "\\$&")
}

/** The URL normalised (so `<` `>` and spaces are percent-encoded) when it is http(s), else null. */
export function linkOrNull(value: string | undefined): string | null {
  if (!value || !URL.canParse(value)) return null
  const url = new URL(value)
  return url.protocol === "https:" || url.protocol === "http:" ? url.href : null
}

/** Cuts to at most `max` UTF-16 units without leaving half a surrogate pair. */
export function truncate(text: string, max: number): string {
  if (text.length <= max) return text
  const cut = text.slice(0, max)
  const last = cut.charCodeAt(cut.length - 1)
  return last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut
}
