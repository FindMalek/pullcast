const REFUSED = new Set([
  "host",
  "content-length",
  "transfer-encoding",
  "connection",
  "upgrade",
  "te",
  "trailer",
  "expect",
  "forwarded",
  "cookie",
])

/** Headers a hook may not set: framing, hop-by-hop, proxy and cookie headers. */
export function isRefusedHeader(name: string): boolean {
  const lower = name.toLowerCase()
  return REFUSED.has(lower) || lower.startsWith("proxy-") || lower.startsWith("x-forwarded-")
}
