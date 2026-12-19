import { createHmac, timingSafeEqual } from "node:crypto"

const SIGNATURE = /^sha256=[0-9a-f]{64}$/

export function verifySignature(secret: string, body: Uint8Array, header: string | undefined | null): boolean {
  if (!secret || !header || !SIGNATURE.test(header)) return false
  const expected = Buffer.from(`sha256=${createHmac("sha256", secret).update(body).digest("hex")}`)
  return timingSafeEqual(expected, Buffer.from(header))
}

const PR_ACTIONS = new Set(["opened", "synchronize", "reopened", "closed", "ready_for_review"])
const DEPLOY_COMMAND = /^\/pullcast deploy(\s|$)/

type Payload = Record<string, unknown>
export const asObject = (value: unknown): Payload | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Payload) : undefined

export type EventDecision = "enqueue" | "ping" | "ignore"

export function classifyEvent(event: string, payload: Payload): EventDecision {
  if (event === "ping") return "ping"
  if (event === "pull_request") return PR_ACTIONS.has(String(payload.action)) ? "enqueue" : "ignore"
  if (event === "issue_comment") {
    const isPr = asObject(asObject(payload.issue)?.pull_request) !== undefined
    const body = asObject(payload.comment)?.body
    return payload.action === "created" && isPr && typeof body === "string" && DEPLOY_COMMAND.test(body.trim())
      ? "enqueue"
      : "ignore"
  }
  if (event === "installation" || event.startsWith("installation_")) return "enqueue"
  return "ignore"
}

export interface EventRepo {
  owner: string
  name: string
}

const splitFullName = (value: unknown): EventRepo | undefined => {
  if (typeof value !== "string") return undefined
  const [owner, name, ...rest] = value.split("/")
  return owner && name && rest.length === 0 ? { owner, name } : undefined
}

/**
 * The repos an event would make Pullcast act on: a PR's or comment's repo, or the repos an installation adds.
 * Undefined for events that only remove access, which always go through so cleanup still runs.
 */
export function eventRepos(event: string, payload: Payload): EventRepo[] | undefined {
  if (event === "pull_request" || event === "issue_comment") {
    const repo = asObject(payload.repository)
    const owner = asObject(repo?.owner)?.login
    return typeof owner === "string" && typeof repo?.name === "string" ? [{ owner, name: repo.name }] : []
  }
  const list =
    event === "installation" && payload.action === "created"
      ? payload.repositories
      : event === "installation_repositories" && payload.action === "added"
        ? payload.repositories_added
        : undefined
  if (list === undefined) return undefined
  if (!Array.isArray(list)) return []
  return list.flatMap((r) => splitFullName(asObject(r)?.full_name) ?? [])
}
