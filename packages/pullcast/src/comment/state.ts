import { APP_STATUSES, type CommentApp, type CommentField, type CommentState, SKIP_REASONS } from "./types.ts"

export const MARKER = "<!-- pullcast:comment v1 -->"

const STATE_PATTERN = /\n<!-- pullcast:state ([A-Za-z0-9_-]*) -->\s*$/
const MAX_ENCODED_STATE = 65536
export const MAX_APPS = 20
const MAX_FIELDS = 20

export function encodeState(state: CommentState): string {
  return `<!-- pullcast:state ${Buffer.from(JSON.stringify(state), "utf8").toString("base64url")} -->`
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function optionalString(value: unknown): value is string | undefined {
  return value === undefined || typeof value === "string"
}

function toField(value: unknown): CommentField | null {
  if (!isRecord(value) || typeof value.label !== "string" || typeof value.value !== "string") return null
  if (value.secret !== undefined && typeof value.secret !== "boolean") return null
  return value.secret ? { label: value.label, value: "", secret: true } : { label: value.label, value: value.value }
}

function toApp(value: unknown): CommentApp | null {
  if (!isRecord(value) || typeof value.name !== "string" || value.name === "") return null
  const status = APP_STATUSES.find((s) => s === value.status)
  if (!status) return null
  const { queuePosition, skipReason, url, logsUrl, updatedAt, fields, stopped } = value
  if (queuePosition !== undefined && !(Number.isSafeInteger(queuePosition) && (queuePosition as number) > 0)) {
    return null
  }
  const reason = SKIP_REASONS.find((r) => r === skipReason)
  if (skipReason !== undefined && !reason) return null
  if (!optionalString(url) || !optionalString(logsUrl) || !optionalString(updatedAt)) return null
  if (stopped !== undefined && typeof stopped !== "boolean") return null
  const app: CommentApp = { name: value.name, status }
  if (queuePosition !== undefined) app.queuePosition = queuePosition as number
  if (reason) app.skipReason = reason
  if (url !== undefined) app.url = url
  if (logsUrl !== undefined) app.logsUrl = logsUrl
  if (updatedAt !== undefined) app.updatedAt = updatedAt
  if (stopped) app.stopped = true
  if (fields !== undefined) {
    if (!Array.isArray(fields) || fields.length > MAX_FIELDS) return null
    const parsed = fields.map(toField)
    if (parsed.some((f) => f === null)) return null
    app.fields = parsed as CommentField[]
  }
  return app
}

function toState(value: unknown): CommentState | null {
  if (!isRecord(value) || value.version !== 1 || !Array.isArray(value.apps) || value.apps.length > MAX_APPS) {
    return null
  }
  if (!optionalString(value.sha) || !optionalString(value.branch)) return null
  const apps = value.apps.map(toApp)
  if (apps.some((a) => a === null)) return null
  const state: CommentState = { version: 1, apps: apps as CommentApp[] }
  if (value.sha !== undefined) state.sha = value.sha
  if (value.branch !== undefined) state.branch = value.branch
  return state
}

/** Reads the state embedded by `renderComment`; null when the body is not ours or the state is missing or invalid. */
export function parseComment(body: unknown): CommentState | null {
  if (typeof body !== "string" || !body.trimStart().startsWith(MARKER)) return null
  const encoded = STATE_PATTERN.exec(body)?.[1]
  if (!encoded || encoded.length > MAX_ENCODED_STATE) return null
  try {
    return toState(JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")))
  } catch {
    return null
  }
}
