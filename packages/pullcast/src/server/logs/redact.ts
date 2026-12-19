export const MAX_LINE_CHARS = 8 * 1024
/** Shorter values would mask common words (`prod` in `production`); docs say so. */
export const MIN_SECRET_LENGTH = 6
const MASK = "***"

/**
 * Token shapes worth masking even when nobody told us the value. They run on lines already cut to
 * MAX_LINE_CHARS, and every part that can fail after a scan is bounded, so a hostile line stays linear-ish.
 */
const TOKEN_PATTERNS: [RegExp, string][] = [
  [/\bgh[pousr]_[A-Za-z0-9]{20,}/g, MASK],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}/g, MASK],
  [/\bglpat-[A-Za-z0-9_-]{20,}/g, MASK],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}/g, MASK],
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, MASK],
  [/\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{10,}/g, MASK],
  [/\bsk-[A-Za-z0-9_-]{20,}/g, MASK],
  [/\beyJ[A-Za-z0-9_-]{8,512}\.[A-Za-z0-9_-]{8,2048}\.[A-Za-z0-9_-]{8,}/g, MASK],
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, `Bearer ${MASK}`],
  [/\bBasic\s+[A-Za-z0-9+/]{12,}={0,2}/g, `Basic ${MASK}`],
  [/\b([a-z][a-z0-9+.-]{0,31}:\/\/)[^/\s:@]{1,256}:[^/\s@]{1,256}@/gi, `$1${MASK}@`],
  [
    /\b([A-Za-z0-9_]{0,64}?(?:api[_-]?key|token|secret|password|passwd|authorization)["']?\s{0,8}[:=]\s{0,8}["']?)[^\s"',;]{6,}/gi,
    `$1${MASK}`,
  ],
]

const KEY_BEGIN = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/
const KEY_END = /-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/

/** Drops terminal escapes (CSI, OSC and two-byte ones) and control characters other than tab. */
export function stripControls(line: string): string {
  let out = ""
  for (let i = 0; i < line.length; i++) {
    const code = line.charCodeAt(i)
    if (code === 0x1b) {
      const next = line[i + 1]
      if (next === "[") {
        i += 2
        while (i < line.length && !(line.charCodeAt(i) >= 0x40 && line.charCodeAt(i) <= 0x7e)) i++
      } else if (next === "]") {
        // OSC runs to BEL or ST (ESC \).
        i += 2
        while (i < line.length && line.charCodeAt(i) !== 0x07 && !(line[i] === "\u001b" && line[i + 1] === "\\")) i++
        if (line[i] === "\u001b") i++
      } else i++
      continue
    }
    if (code === 0x09 || (code >= 0x20 && code !== 0x7f && !(code >= 0x80 && code <= 0x9f))) out += line[i]
  }
  return out
}

/** Exact secret values, longest first so a secret containing another is masked whole. Linear in the line. */
export function maskSecrets(line: string, secrets: readonly string[]): string {
  let out = line
  for (const secret of [...secrets].filter((s) => s.length >= MIN_SECRET_LENGTH).sort((a, b) => b.length - a.length)) {
    out = out.split(secret).join(MASK)
  }
  return out
}

export function redactLine(line: string, secrets: readonly string[]): string {
  let out = maskSecrets(stripControls(line), secrets)
  const cut = out.length > MAX_LINE_CHARS
  if (cut) out = out.slice(0, MAX_LINE_CHARS)
  for (const [pattern, replacement] of TOKEN_PATTERNS) out = out.replace(pattern, replacement)
  return cut ? `${out} [line cut]` : out
}

export interface Redactor {
  /** One provider line in, the lines to keep out; holds state across calls (private key blocks). */
  lines(raw: string): string[]
}

export function createRedactor(secrets: readonly string[]): Redactor {
  let inKey = false
  return {
    lines(chunk) {
      const out: string[] = []
      for (const raw of chunk.split(/\r\n|\r|\n/)) {
        if (KEY_BEGIN.test(raw)) {
          inKey = !KEY_END.test(raw)
          out.push("[private key redacted]")
          continue
        }
        if (inKey) {
          if (KEY_END.test(raw)) inKey = false
          continue
        }
        out.push(redactLine(raw, secrets))
      }
      return out
    },
  }
}
