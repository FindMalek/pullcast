export interface Pattern {
  negated: boolean
  segments: string[]
}

/**
 * Reads the top-level `packages` list of a pnpm-workspace.yaml. Only the shapes pnpm documents are
 * understood (a block list or a flow list of strings); no anchors, tags or other YAML features.
 */
export function parsePnpmWorkspace(text: string): string[] {
  const lines = text.split(/\r?\n/)
  const start = lines.findIndex((line) => /^packages\s*:/.test(line))
  if (start === -1) return []
  const inline = stripComment(lines[start]!.replace(/^packages\s*:/, "")).trim()
  if (inline.startsWith("[")) {
    const body = inline.replace(/^\[/, "").replace(/\]$/, "")
    return body
      .split(",")
      .map((item) => unquote(item.trim()))
      .filter((item) => item !== "")
  }
  const out: string[] = []
  for (const raw of lines.slice(start + 1)) {
    const line = stripComment(raw)
    if (line.trim() === "") continue
    const item = /^\s*-\s+(.*)$/.exec(line)
    if (item) out.push(unquote(item[1]!.trim()))
    else if (!/^\s/.test(line)) break
  }
  return out.filter((item) => item !== "")
}

function stripComment(line: string): string {
  let quote: string | undefined
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    if (quote) {
      if (ch === quote) quote = undefined
    } else if (ch === '"' || ch === "'") quote = ch
    else if (ch === "#" && (i === 0 || /\s/.test(line[i - 1]!))) return line.slice(0, i)
  }
  return line
}

function unquote(value: string): string {
  const quoted = /^(["'])(.*)\1$/.exec(value)
  return quoted ? quoted[2]! : value
}

/** Undefined for patterns that point outside the repo (absolute or `..`). */
export function parsePattern(raw: string): Pattern | undefined {
  let text = raw.trim()
  const negated = text.startsWith("!")
  if (negated) text = text.slice(1)
  text = text.replace(/\\/g, "/")
  if (text.startsWith("/") || /^[a-zA-Z]:/.test(text)) return undefined
  const segments = text.split("/").filter((s) => s !== "" && s !== ".")
  if (segments.includes("..")) return undefined
  return { negated, segments }
}

export function isGlob(segment: string): boolean {
  return /[*?]/.test(segment)
}

const segmentCache = new Map<string, RegExp>()

function segmentRegex(segment: string): RegExp {
  let regex = segmentCache.get(segment)
  if (!regex) {
    const body = segment
      .split("")
      .map((ch) => (ch === "*" ? "[^/]*" : ch === "?" ? "[^/]" : ch.replace(/[.+^${}()|[\]\\]/g, "\\$&")))
      .join("")
    regex = new RegExp(`^${body}$`)
    segmentCache.set(segment, regex)
  }
  return regex
}

export function matches(pattern: string[], path: string[], i = 0, j = 0): boolean {
  if (i === pattern.length) return j === path.length
  if (pattern[i] === "**") {
    for (let k = j; k <= path.length; k++) if (matches(pattern, path, i + 1, k)) return true
    return false
  }
  if (j === path.length) return false
  return segmentRegex(pattern[i]!).test(path[j]!) && matches(pattern, path, i + 1, j + 1)
}
