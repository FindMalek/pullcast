import { createHmac, timingSafeEqual } from "node:crypto"
import type { RepoRef } from "./settings.ts"

const SIGNATURE = /^sha256=[0-9a-f]{64}$/

export function verifySignature(secret: string, body: Uint8Array, header: string | undefined | null): boolean {
  if (!secret || !header || !SIGNATURE.test(header)) return false
  const expected = Buffer.from(`sha256=${createHmac("sha256", secret).update(body).digest("hex")}`)
  return timingSafeEqual(expected, Buffer.from(header))
}

const PR_ACTIONS = new Set(["opened", "synchronize", "reopened", "closed", "ready_for_review", "converted_to_draft"])
const DEPLOY_COMMAND = /^\/pullcast deploy(\s|$)/
const VISIBILITY_ACTIONS = new Set(["publicized", "privatized"])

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
  if (event === "repository") return VISIBILITY_ACTIONS.has(String(payload.action)) ? "enqueue" : "ignore"
  if (event === "installation" || event.startsWith("installation_")) return "enqueue"
  return "ignore"
}

const numericId = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined

/** A repo from an installation event's list; its owner is the installation's account. */
function listedRepo(value: unknown, ownerId: number | undefined): RepoRef | undefined {
  const item = asObject(value)
  if (typeof item?.full_name !== "string") return undefined
  const [owner, name, ...rest] = item.full_name.split("/")
  if (!owner || !name || rest.length > 0) return undefined
  const id = numericId(item.id)
  return { ...(id ? { id } : {}), ...(ownerId ? { ownerId } : {}), owner, name }
}

/**
 * Events that only take access away or close a PR. They pass ungated, so cleanup runs for every repo, one taken off
 * the allowlist included; nothing else does.
 */
export function isRemoval(event: string, payload: Payload): boolean {
  return (
    (event === "installation" && payload.action === "deleted") ||
    (event === "installation_repositories" && payload.action === "removed") ||
    (event === "pull_request" && payload.action === "closed")
  )
}

/**
 * Where a non-removal installation event lists its repos (created, unsuspend, new_permissions_accepted, added), so
 * refused ones can be pruned before the job sees them. An event without the list names no repo and is dropped.
 */
function grantedList(event: string): "repositories" | "repositories_added" | undefined {
  if (event === "installation") return "repositories"
  if (event === "installation_repositories") return "repositories_added"
  return undefined
}

/**
 * The repos a non-removal event would make Pullcast act on: a PR's or comment's repo, or the repos an installation
 * adds. Any other event names none, so the gate drops it: a new event type has to be taught its repos first.
 */
export function eventRepos(event: string, payload: Payload): RepoRef[] {
  if (event === "pull_request" || event === "issue_comment") {
    const repo = asObject(payload.repository)
    const owner = asObject(repo?.owner)
    if (typeof owner?.login !== "string" || typeof repo?.name !== "string") return []
    const id = numericId(repo.id)
    const ownerId = numericId(owner.id)
    return [{ ...(id ? { id } : {}), ...(ownerId ? { ownerId } : {}), owner: owner.login, name: repo.name }]
  }
  const key = grantedList(event)
  const list = key ? payload[key] : undefined
  if (!Array.isArray(list)) return []
  const ownerId = numericId(asObject(asObject(payload.installation)?.account)?.id)
  return list.flatMap((r) => listedRepo(r, ownerId) ?? [])
}

/** The payload with every repo outside the allowlist taken out of the list the event grants. */
export function pruneRefused(event: string, payload: Payload, allowed: (repo: RepoRef) => boolean): Payload {
  const key = grantedList(event)
  const list = key ? payload[key] : undefined
  if (!key || !Array.isArray(list)) return payload
  const ownerId = numericId(asObject(asObject(payload.installation)?.account)?.id)
  return {
    ...payload,
    [key]: list.filter((r) => {
      const repo = listedRepo(r, ownerId)
      return repo !== undefined && allowed(repo)
    }),
  }
}
