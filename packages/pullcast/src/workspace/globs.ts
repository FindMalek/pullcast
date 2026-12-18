export interface Pattern {
  negated: boolean
  segments: string[]
}

export const GLOB_LIMITS = { patterns: 100, segments: 32, segmentLength: 255 }

/**
 * Reads the top-level `packages` list of a pnpm-workspace.yaml: a block list or a flow list of plain or
 * quoted strings. Anything else (anchors, aliases, tags, block scalars, maps) is refused with an error
 * rather than half-read.
 */
export function parsePnpmWorkspace(text: string): { patterns: string[]; error?: string } {
  const lines = text.replace(/^﻿/, "").split(/\r?\n/)
  const start = lines.findIndex((line) => /^(?:packages|"packages"|'packages')\s*:/.test(line))
  if (start === -1) return { patterns: [] }
  const first = lines[start]!.replace(/^(?:packages|"packages"|'packages')\s*:/, "")
  const body = [first]
  for (const line of lines.slice(start + 1)) {
    if (/^[^\s#\-[\]]/.test(line) || /^(?:---|\.\.\.)\s*$/.test(line)) break
    body.push(line)
  }
  const value = body.map(stripComment).join("\n").trim()
  try {
    if (value === "") return { patterns: [] }
    if (value.startsWith("[")) return { patterns: parseFlow(value) }
    return { patterns: parseBlock(value) }
  } catch (error) {
    return { patterns: [], error: (error as Error).message }
  }
}

function parseBlock(value: string): string[] {
  const out: string[] = []
  for (const line of value.split("\n")) {
    if (line.trim() === "") continue
    const item = /^\s*-(?:\s+(.*))?$/.exec(line)
    if (!item) throw new Error(`unsupported line ${JSON.stringify(line.trim())}`)
    out.push(parseScalar((item[1] ?? "").trim()))
  }
  return out
}

function parseFlow(value: string): string[] {
  const items: (string | undefined)[] = []
  let item = ""
  let quoted: string | undefined
  const finish = () => {
    const trimmed = item.trim()
    items.push(quoted ?? (trimmed === "" ? undefined : parseScalar(trimmed)))
    item = ""
    quoted = undefined
  }
  let i = 1
  while (i < value.length) {
    const ch = value[i]!
    if (ch === '"' || ch === "'") {
      if (item.trim() !== "" || quoted !== undefined) throw new Error("unexpected quote in flow list")
      const end = readQuoted(value, i)
      quoted = end.text
      i = end.next
      continue
    }
    if (ch === ",") finish()
    else if (ch === "]") {
      if (value.slice(i + 1).trim() !== "") throw new Error("text after the flow list")
      finish()
      if (items.at(-1) === undefined) items.pop()
      if (items.includes(undefined)) throw new Error("empty item in flow list")
      return items as string[]
    } else if (quoted !== undefined && !/\s/.test(ch)) throw new Error("text after a quoted item")
    else if (ch === "[" || ch === "{") throw new Error("nested collections are not supported")
    else item += ch
    i += 1
  }
  throw new Error("flow list is not closed")
}

function readQuoted(text: string, start: number): { text: string; next: number } {
  const quote = text[start]
  let out = ""
  let i = start + 1
  while (i < text.length) {
    const ch = text[i]!
    if (quote === "'" && ch === "'") {
      if (text[i + 1] === "'") {
        out += "'"
        i += 2
        continue
      }
      return { text: out, next: i + 1 }
    }
    if (quote === '"' && ch === "\\") {
      out += text[i + 1] ?? ""
      i += 2
      continue
    }
    if (quote === '"' && ch === '"') return { text: out, next: i + 1 }
    if (ch === "\n") throw new Error("quoted item spans lines")
    out += ch
    i += 1
  }
  throw new Error("unterminated quote")
}

function parseScalar(raw: string): string {
  if (raw === "") throw new Error("empty list item")
  if (raw.startsWith('"') || raw.startsWith("'")) {
    const { text, next } = readQuoted(raw, 0)
    if (raw.slice(next).trim() !== "") throw new Error("text after a quoted item")
    return text
  }
  if (/^[&*!|>[{@`%]/.test(raw) || /:(\s|$)/.test(raw)) throw new Error(`unsupported value ${JSON.stringify(raw)}`)
  return raw
}

function stripComment(line: string): string {
  let quote: string | undefined
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    if (quote) {
      if (quote === '"' && ch === "\\") i += 1
      else if (ch === quote) quote = undefined
    } else if (ch === '"' || ch === "'") quote = ch
    else if (ch === "#" && (i === 0 || /\s/.test(line[i - 1]!))) return line.slice(0, i)
  }
  return line
}

/** Undefined for patterns that point outside the repo (absolute or `..`) or exceed the limits. */
export function parsePattern(raw: string): Pattern | undefined {
  let text = raw.trim()
  const negated = text.startsWith("!")
  if (negated) text = text.slice(1)
  text = text.replace(/\\/g, "/")
  if (text.startsWith("/") || /^[a-zA-Z]:/.test(text)) return undefined
  const segments: string[] = []
  for (const segment of text.split("/")) {
    if (segment === "" || segment === ".") continue
    if (segment === "**" && segments.at(-1) === "**") continue
    segments.push(segment)
  }
  if (segments.includes("..")) return undefined
  if (segments.length > GLOB_LIMITS.segments || segments.some((s) => s.length > GLOB_LIMITS.segmentLength)) {
    return undefined
  }
  return { negated, segments }
}

export function isGlob(segment: string): boolean {
  return /[*?]/.test(segment)
}

/** `*` and `?` within one path segment, in O(pattern x name) without backtracking blowups. */
function matchSegment(pattern: string, name: string): boolean {
  let p = 0
  let n = 0
  let star = -1
  let resume = 0
  while (n < name.length) {
    if (p < pattern.length && (pattern[p] === "?" || pattern[p] === name[n])) {
      p += 1
      n += 1
    } else if (p < pattern.length && pattern[p] === "*") {
      star = p
      resume = n
      p += 1
    } else if (star !== -1) {
      p = star + 1
      resume += 1
      n = resume
    } else {
      return false
    }
  }
  while (p < pattern.length && pattern[p] === "*") p += 1
  return p === pattern.length
}

export function matches(pattern: string[], path: string[]): boolean {
  const memo = new Map<number, boolean>()
  const step = (i: number, j: number): boolean => {
    const key = i * (path.length + 1) + j
    const cached = memo.get(key)
    if (cached !== undefined) return cached
    let result: boolean
    if (i === pattern.length) result = j === path.length
    else if (pattern[i] === "**") result = step(i + 1, j) || (j < path.length && step(i, j + 1))
    else result = j < path.length && matchSegment(pattern[i]!, path[j]!) && step(i + 1, j + 1)
    memo.set(key, result)
    return result
  }
  return step(0, 0)
}
