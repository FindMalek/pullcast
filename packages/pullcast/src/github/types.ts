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

/**
 * Untrusted text as a fenced code block, the only markdown context where GitHub renders no mentions, issue links,
 * autolinks, headings or math. The fence outgrows any backtick run inside; control and bidi characters are dropped.
 */
export function codeBlock(text: string): string {
  const clean = text.replace(/\r\n?/g, "\n").replace(/[^\P{Cc}\n\t]|\p{Cf}/gu, "")
  const longest = Math.max(0, ...Array.from(clean.matchAll(/`+/g), (match) => match[0].length))
  const fence = "`".repeat(Math.max(3, longest + 1))
  return `${fence}text\n${clean}\n${fence}`
}

/** The URL normalised (credentials removed; `<` `>` and spaces percent-encoded) when it is http(s), else null. */
export function linkOrNull(value: string | undefined): string | null {
  if (!value || !URL.canParse(value)) return null
  const url = new URL(value)
  url.username = ""
  url.password = ""
  return url.protocol === "https:" || url.protocol === "http:" ? url.href : null
}

/** Cuts to at most `max` UTF-16 units without leaving half a surrogate pair. */
export function truncate(text: string, max: number): string {
  if (text.length <= max) return text
  const cut = text.slice(0, max)
  const last = cut.charCodeAt(cut.length - 1)
  return last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut
}
