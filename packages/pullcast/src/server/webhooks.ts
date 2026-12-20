import { createHmac, timingSafeEqual } from "node:crypto"

const SIGNATURE = /^sha256=[0-9a-f]{64}$/

export function verifySignature(secret: string, body: Uint8Array, header: string | undefined | null): boolean {
  if (!secret || !header || !SIGNATURE.test(header)) return false
  const expected = Buffer.from(`sha256=${createHmac("sha256", secret).update(body).digest("hex")}`)
  return timingSafeEqual(expected, Buffer.from(header))
}

const PR_ACTIONS = new Set(["opened", "synchronize", "reopened", "closed", "ready_for_review", "converted_to_draft"])
const DEPLOY_COMMAND = /^\/pullcast deploy(\s|$)/
/** Visibility changes, and the moves that change the name the repo is read under. */
const VISIBILITY_ACTIONS = new Set(["publicized", "privatized", "renamed", "transferred"])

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
