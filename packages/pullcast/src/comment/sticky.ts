import { MARKER } from "./state.ts"
import type { IssueComment } from "./types.ts"

/** The oldest comment carrying the marker that this GitHub App itself posted; markers from anyone else are ignored. */
export function findStickyComment<T extends IssueComment>(comments: readonly T[], appId: number): T | null {
  let found: T | null = null
  for (const comment of comments) {
    if (comment.performed_via_github_app?.id !== appId) continue
    if (typeof comment.body !== "string" || !comment.body.startsWith(MARKER)) continue
    if (!found || comment.id < found.id) found = comment
  }
  return found
}
