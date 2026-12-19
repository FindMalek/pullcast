export const MAX_LINE_CHARS = 8 * 1024
const MIN_SECRET_LENGTH = 4
const MASK = "***"

/** Token shapes worth masking even when nobody told us the value. */
const TOKEN_PATTERNS: [RegExp, string][] = [
  [/\bgh[pousr]_[A-Za-z0-9]{20,}/g, MASK],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}/g, MASK],
  [/\bglpat-[A-Za-z0-9_-]{20,}/g, MASK],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}/g, MASK],
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, MASK],
  [/\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{10,}/g, MASK],
  [/\bsk-[A-Za-z0-9_-]{20,}/g, MASK],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, MASK],
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, `Bearer ${MASK}`],
  [/\bBasic\s+[A-Za-z0-9+/]{12,}={0,2}/g, `Basic ${MASK}`],
  [/\b([a-z][a-z0-9+.-]*:\/\/)[^/\s:@]+:[^/\s@]+@/gi, `$1${MASK}@`],
  [
    /\b((?:[A-Za-z0-9_]*_)?(?:api[_-]?key|token|secret|password|passwd|authorization)["']?\s*[:=]\s*["']?)[^\s"',;]{6,}/gi,
    `$1${MASK}`,
  ],
]

/** Drops terminal escape sequences and control characters other than tab. */
export function stripControls(line: string): string {
  let out = ""
  for (let i = 0; i < line.length; i++) {
    const code = line.charCodeAt(i)
    if (code === 0x1b) {
      // CSI: ESC [ params final-byte; other escapes drop ESC and the next character.
      if (line[i + 1] === "[") {
        i += 2
        while (i < line.length && !(line.charCodeAt(i) >= 0x40 && line.charCodeAt(i) <= 0x7e)) i++
      } else i++
      continue
    }
    if (code === 0x09 || (code >= 0x20 && code !== 0x7f && !(code >= 0x80 && code <= 0x9f))) out += line[i]
  }
  return out
}

export interface Redactor {
  /** One provider chunk in, clean lines out; holds state across calls (private key blocks). */
  lines(chunk: string): string[]
}

/** Exact secret values first, longest first so a secret containing another is masked whole. */
export function maskSecrets(line: string, secrets: readonly string[]): string {
  let out = line
  for (const secret of [...secrets].filter((s) => s.length >= MIN_SECRET_LENGTH).sort((a, b) => b.length - a.length)) {
    out = out.split(secret).join(MASK)
  }
  return out
}

export function redactLine(line: string, secrets: readonly string[]): string {
  let out = maskSecrets(stripControls(line), secrets)
  for (const [pattern, replacement] of TOKEN_PATTERNS) out = out.replace(pattern, replacement)
  return out.length > MAX_LINE_CHARS ? `${out.slice(0, MAX_LINE_CHARS)} [line cut]` : out
}

export function createRedactor(secrets: readonly string[]): Redactor {
  let inKey = false
  return {
    lines(chunk) {
      const out: string[] = []
      for (const raw of chunk.split(/\r\n|\r|\n/)) {
        if (/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(raw)) {
          inKey = !/-----END [A-Z ]*PRIVATE KEY-----/.test(raw)
          out.push("[private key redacted]")
          continue
        }
        if (inKey) {
          if (/-----END [A-Z ]*PRIVATE KEY-----/.test(raw)) inKey = false
          continue
        }
        out.push(redactLine(raw, secrets))
      }
      return out
    },
  }
}
