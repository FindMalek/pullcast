import { MARKER } from "./state.ts"
import type { IssueComment } from "./types.ts"

/** The oldest comment carrying the marker that this GitHub App itself posted; markers from anyone else are ignored. */
export function findStickyComment<T extends IssueComment>(comments: readonly T[], appId: number | string): T | null {
  const id = Number(appId)
  if (!Number.isSafeInteger(id) || id <= 0) return null
  let found: T | null = null
  for (const comment of comments) {
    if (Number(comment.performed_via_github_app?.id) !== id) continue
    if (typeof comment.body !== "string" || !comment.body.trimStart().startsWith(MARKER)) continue
    if (!found || comment.id < found.id) found = comment
  }
  return found
}
