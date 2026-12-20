import { createHmac, timingSafeEqual } from "node:crypto"

export const LINK_LIFETIME_MS = 14 * 24 * 60 * 60 * 1000
const MAX_TOKEN_LENGTH = 512

/** What a log link grants: one build of one app of one PR, until `expires`. */
export interface LogGrant {
  build: number
  repoId: number
  pr: number
  app: string
  expires: number
}

function mac(key: Buffer, payload: string): Buffer {
  return createHmac("sha256", key).update(`pullcast-log-link-v1.${payload}`).digest()
}

export function signLogToken(key: Buffer, grant: LogGrant): string {
  const payload = Buffer.from(
    JSON.stringify([grant.build, grant.repoId, grant.pr, grant.app, grant.expires]),
    "utf8",
  ).toString("base64url")
  return `${payload}.${mac(key, payload).toString("base64url")}`
}

export type TokenCheck = { ok: true; grant: LogGrant } | { ok: false; reason: "invalid" | "expired" }

export function verifyLogToken(key: Buffer, token: string, now: number): TokenCheck {
  if (token.length > MAX_TOKEN_LENGTH) return { ok: false, reason: "invalid" }
  const match = /^([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]{43})$/.exec(token)
  if (!match) return { ok: false, reason: "invalid" }
  const [, payload, signature] = match as unknown as [string, string, string]
  const given = Buffer.from(signature, "base64url")
  const expected = mac(key, payload)
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return { ok: false, reason: "invalid" }
  let fields: unknown
  try {
    fields = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"))
  } catch {
    return { ok: false, reason: "invalid" }
  }
  if (!Array.isArray(fields) || fields.length !== 5) return { ok: false, reason: "invalid" }
  const [build, repoId, pr, app, expires] = fields as unknown[]
  if (
    !Number.isSafeInteger(build) ||
    !Number.isSafeInteger(repoId) ||
    !Number.isSafeInteger(pr) ||
    typeof app !== "string" ||
    !Number.isSafeInteger(expires)
  ) {
    return { ok: false, reason: "invalid" }
  }
  if ((expires as number) <= now) return { ok: false, reason: "expired" }
  return {
    ok: true,
    grant: { build: build as number, repoId: repoId as number, pr: pr as number, app, expires: expires as number },
  }
}
