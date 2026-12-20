import { createPublicKey, type KeyObject, verify } from "node:crypto"
import { ActionContractError } from "./types.ts"

export const GITHUB_OIDC_ISSUER = "https://token.actions.githubusercontent.com"
export const GITHUB_OIDC_JWKS_URL = `${GITHUB_OIDC_ISSUER}/.well-known/jwks`

export const DEFAULT_SKEW_SECONDS = 60

const MAX_TOKEN_LENGTH = 8192
const MAX_JWKS_BYTES = 256 * 1024
const B64URL_RE = /^[A-Za-z0-9_-]+$/

export interface GithubOidcClaims {
  iss: string
  aud: string | string[]
  sub: string
  jti: string
  exp: number
  iat: number
  nbf?: number
  repository: string
  repository_id: string
  repository_owner_id?: string
  event_name: string
  ref: string
  sha: string
  head_ref?: string
  base_ref?: string
  run_id?: string
  workflow_ref?: string
  [claim: string]: unknown
}

export interface JwksCacheOptions {
  url?: string
  fetch?: typeof fetch
  ttlMs?: number
  maxStaleMs?: number
  minRefetchIntervalMs?: number
  timeoutMs?: number
  now?: () => number
}

export class JwksCache {
  readonly #url: string
  readonly #fetch: typeof fetch
  readonly #ttlMs: number
  readonly #maxStaleMs: number
  readonly #minRefetchIntervalMs: number
  readonly #timeoutMs: number
  readonly #now: () => number
  #keys = new Map<string, KeyObject>()
  #loadedAt = Number.NEGATIVE_INFINITY
  #nextRefreshAt = Number.NEGATIVE_INFINITY
  #missRefetchAt = Number.NEGATIVE_INFINITY
  #lastRefreshFailed = false
  #inflight: Promise<void> | null = null

  constructor(options: JwksCacheOptions = {}) {
    this.#url = options.url ?? GITHUB_OIDC_JWKS_URL
    this.#fetch = options.fetch ?? globalThis.fetch
    this.#ttlMs = options.ttlMs ?? 60 * 60 * 1000
    this.#maxStaleMs = options.maxStaleMs ?? 24 * 60 * 60 * 1000
    this.#minRefetchIntervalMs = options.minRefetchIntervalMs ?? 60 * 1000
    this.#timeoutMs = options.timeoutMs ?? 5000
    this.#now = options.now ?? Date.now
  }

  async getKey(kid: string): Promise<KeyObject | null> {
    let refreshed = false
    if (this.#now() >= this.#nextRefreshAt) {
      await this.#refresh()
      refreshed = true
    }
    if (this.#now() - this.#loadedAt > this.#maxStaleMs) {
      throw new ActionContractError("keys_unavailable", "could not load GitHub's signing keys")
    }
    const cached = this.#keys.get(kid)
    if (cached) return cached
    if (!refreshed && this.#now() - this.#missRefetchAt >= this.#minRefetchIntervalMs) {
      this.#missRefetchAt = this.#now()
      await this.#refresh()
    }
    const key = this.#keys.get(kid)
    // While GitHub is unreachable an unknown kid may be a rotated key: worth a retry, not a final 401.
    if (!key && this.#lastRefreshFailed) {
      throw new ActionContractError("keys_unavailable", "could not load GitHub's signing keys")
    }
    return key ?? null
  }

  async #refresh(): Promise<void> {
    this.#inflight ??= this.#load().finally(() => {
      this.#inflight = null
    })
    try {
      await this.#inflight
      this.#lastRefreshFailed = false
    } catch {
      this.#lastRefreshFailed = true
      this.#nextRefreshAt = Math.max(this.#nextRefreshAt, this.#now() + this.#minRefetchIntervalMs)
    }
  }

  async #load(): Promise<void> {
    const res = await this.#fetch(this.#url, { signal: AbortSignal.timeout(this.#timeoutMs) })
    if (!res.ok) throw new Error(`JWKS responded ${res.status}`)
    const raw = await res.text()
    if (raw.length > MAX_JWKS_BYTES) throw new Error("JWKS too large")
    const body = JSON.parse(raw) as { keys?: unknown }
    if (!Array.isArray(body.keys)) throw new Error("JWKS has no keys")
    const keys = new Map<string, KeyObject>()
    for (const jwk of body.keys as Record<string, unknown>[]) {
      if (typeof jwk !== "object" || jwk === null) continue
      if (jwk.kty !== "RSA" || typeof jwk.kid !== "string" || typeof jwk.n !== "string" || typeof jwk.e !== "string") {
        continue
      }
      if (jwk.use !== undefined && jwk.use !== "sig") continue
      if (jwk.alg !== undefined && jwk.alg !== "RS256") continue
      try {
        keys.set(jwk.kid, createPublicKey({ key: { kty: "RSA", n: jwk.n, e: jwk.e }, format: "jwk" }))
      } catch {}
    }
    if (keys.size === 0) throw new Error("JWKS has no usable keys")
    this.#keys = keys
    this.#loadedAt = this.#now()
    this.#nextRefreshAt = this.#loadedAt + this.#ttlMs
  }
}

export interface VerifyOidcOptions {
  audience: string
  jwks: JwksCache
  issuer?: string
  skewSeconds?: number
  now?: () => number
}

function invalid(message: string): never {
  throw new ActionContractError("invalid_token", message)
}

function decodeJson(segment: string, what: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(Buffer.from(segment, "base64url").toString("utf8"))
    if (typeof value === "object" && value !== null && !Array.isArray(value)) return value as Record<string, unknown>
  } catch {}
  invalid(`malformed ${what}`)
}

const REQUIRED_STRING_CLAIMS = ["iss", "sub", "jti", "repository", "repository_id", "event_name", "ref", "sha"] as const

export async function verifyGithubOidcToken(token: string, options: VerifyOidcOptions): Promise<GithubOidcClaims> {
  if (token.length > MAX_TOKEN_LENGTH) invalid("token too long")
  const parts = token.split(".")
  if (parts.length !== 3 || !parts.every((part) => B64URL_RE.test(part))) invalid("not a compact JWS")
  const [headerB64, payloadB64, signatureB64] = parts as [string, string, string]

  const header = decodeJson(headerB64, "header")
  if (header.alg !== "RS256") invalid("alg must be RS256")
  if (header.typ !== undefined && header.typ !== "JWT") invalid("typ must be JWT")
  if (header.crit !== undefined) invalid("crit is not supported")
  if (typeof header.kid !== "string" || header.kid.length === 0 || header.kid.length > 128) invalid("missing kid")

  const key = await options.jwks.getKey(header.kid)
  if (!key) invalid("unknown signing key")
  const signed = Buffer.from(`${headerB64}.${payloadB64}`, "ascii")
  if (!verify("sha256", signed, key, Buffer.from(signatureB64, "base64url"))) invalid("bad signature")

  const claims = decodeJson(payloadB64, "payload")
  for (const name of REQUIRED_STRING_CLAIMS) {
    if (typeof claims[name] !== "string" || claims[name] === "") invalid(`missing ${name}`)
  }
  if (claims.iss !== (options.issuer ?? GITHUB_OIDC_ISSUER)) invalid("wrong issuer")
  const aud = claims.aud
  const audOk = aud === options.audience || (Array.isArray(aud) && aud.length > 0 && aud.includes(options.audience))
  if (!audOk) invalid("wrong audience")

  const now = Math.floor((options.now ?? Date.now)() / 1000)
  const skew = options.skewSeconds ?? DEFAULT_SKEW_SECONDS
  for (const name of ["exp", "iat"] as const) {
    if (typeof claims[name] !== "number" || !Number.isFinite(claims[name])) invalid(`missing ${name}`)
  }
  if (claims.nbf !== undefined && (typeof claims.nbf !== "number" || !Number.isFinite(claims.nbf))) {
    invalid("bad nbf")
  }
  if ((claims.exp as number) + skew <= now) throw new ActionContractError("token_expired", "token expired")
  if ((claims.iat as number) - skew > now) invalid("token issued in the future")
  if (claims.nbf !== undefined && (claims.nbf as number) - skew > now) invalid("token not valid yet")

  return claims as GithubOidcClaims
}
