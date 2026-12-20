import { createHash, randomBytes, timingSafeEqual } from "node:crypto"

const STYLE = `
body{font:15px/1.5 system-ui,sans-serif;margin:0;color:#111;background:#fafafa}
main{max-width:46rem;margin:3rem auto;padding:0 1rem}
h1{font-size:1.5rem}h2{font-size:1.1rem;margin-top:2rem}
table{border-collapse:collapse;width:100%}td,th{text-align:left;padding:.3rem .5rem;border-bottom:1px solid #ddd}
input{font:inherit;padding:.3rem;width:100%;box-sizing:border-box}label{display:block;margin:.5rem 0}
button{font:inherit;padding:.4rem .9rem;margin-top:.5rem;cursor:pointer}
.note{color:#555}.ok{color:#05612b}.err{color:#a3000b}code{background:#eee;padding:0 .2rem}
form.inline{display:inline}
`
const STYLE_HASH = createHash("sha256").update(STYLE).digest("base64")

export const CSP = [
  "default-src 'none'",
  `style-src 'sha256-${STYLE_HASH}'`,
  "img-src 'self'",
  "form-action 'self' https://github.com",
  "base-uri 'none'",
  "frame-ancestors 'none'",
].join("; ")

const SECURITY_HEADERS: Record<string, string> = {
  "content-security-policy": CSP,
  "x-frame-options": "DENY",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "cache-control": "no-store",
}

export function escapeHtml(value: unknown): string {
  return String(value).replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`)
}

export function page(title: string, body: string, status = 200, cookies: string[] = []): Response {
  const headers = new Headers({ "content-type": "text/html; charset=utf-8", ...SECURITY_HEADERS })
  for (const cookie of cookies) headers.append("set-cookie", cookie)
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)} · pullcast</title><style>${STYLE}</style></head><body><main><h1>${escapeHtml(title)}</h1>${body}</main></body></html>`
  return new Response(html, { status, headers })
}

export function redirect(location: string, cookies: string[] = [], status = 303): Response {
  const headers = new Headers({ location, ...SECURITY_HEADERS })
  for (const cookie of cookies) headers.append("set-cookie", cookie)
  return new Response(null, { status, headers })
}

export const randomToken = (bytes = 32): string => randomBytes(bytes).toString("base64url")

export function safeEqual(a: string | undefined, b: string | undefined): boolean {
  if (a === undefined || b === undefined || a === "" || b === "") return false
  const ha = createHash("sha256").update(a).digest()
  const hb = createHash("sha256").update(b).digest()
  return timingSafeEqual(ha, hb) && a === b
}

const COOKIE_VALUE = /^[A-Za-z0-9_-]{1,200}$/

/** Host-only, Secure, HttpOnly. Lax so top-level navigations back from github.com carry it. */
export function setCookie(name: string, value: string, maxAgeSeconds: number): string {
  if (value !== "" && !COOKIE_VALUE.test(value)) throw new Error("cookie value must be base64url")
  return `__Host-${name}=${value}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSeconds}`
}

export const clearCookie = (name: string): string => setCookie(name, "", 0)

export function readCookie(request: Request, name: string): string | undefined {
  const header = request.headers.get("cookie")
  if (!header) return undefined
  const wanted = `__Host-${name}`
  for (const part of header.split(";")) {
    const eq = part.indexOf("=")
    if (eq > 0 && part.slice(0, eq).trim() === wanted) {
      const value = part.slice(eq + 1).trim()
      return COOKIE_VALUE.test(value) ? value : undefined
    }
  }
  return undefined
}

/** Origin of the request as the browser saw it; trusts X-Forwarded-Proto, so only for setup-time fallback. */
export function requestOrigin(request: Request): string {
  const url = new URL(request.url)
  const proto = request.headers.get("x-forwarded-proto")?.split(",")[0]?.trim()
  if (proto === "https" || proto === "http") url.protocol = `${proto}:`
  return url.origin
}

export function parsePublicUrl(raw: string | undefined): string | undefined {
  if (raw === undefined || raw.trim() === "") return undefined
  let url: URL
  try {
    url = new URL(raw.trim())
  } catch {
    throw new Error(`PULLCAST_PUBLIC_URL is not a URL: ${raw}`)
  }
  if ((url.protocol !== "https:" && url.protocol !== "http:") || url.pathname !== "/" || url.search || url.hash) {
    throw new Error("PULLCAST_PUBLIC_URL must be an http(s) origin with no path, like https://pullcast.example.com")
  }
  if (url.username || url.password) throw new Error("PULLCAST_PUBLIC_URL must not contain credentials")
  return url.origin
}

/**
 * Cross-site defence for every non-GET request: `Sec-Fetch-Site` must say same-origin; browsers that don't send it
 * must send an `Origin` equal to ours. A request with neither is refused.
 */
export function isSameOrigin(request: Request, expectedOrigin: string): boolean {
  const site = request.headers.get("sec-fetch-site")
  if (site !== null) return site === "same-origin"
  return request.headers.get("origin") === expectedOrigin
}

/** Room for an 8 KB secret of any characters once URL-encoded (up to 9 bytes per character), plus the other fields. */
export const MAX_FORM_BYTES = 80 * 1024

export async function readCapped(request: Request, max: number): Promise<Uint8Array | undefined> {
  const declared = request.headers.get("content-length")
  if (declared !== null && Number(declared) > max) return undefined
  if (!request.body) return new Uint8Array()
  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > max) {
      await reader.cancel()
      return undefined
    }
    chunks.push(value)
  }
  return Buffer.concat(chunks)
}

export async function readForm(request: Request): Promise<URLSearchParams | "too_large" | undefined> {
  if (!request.headers.get("content-type")?.startsWith("application/x-www-form-urlencoded")) return undefined
  const body = await readCapped(request, MAX_FORM_BYTES)
  return body ? new URLSearchParams(Buffer.from(body).toString("utf8")) : "too_large"
}
