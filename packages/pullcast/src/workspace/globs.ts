export interface Pattern {
  negated: boolean
  segments: string[]
}

export const GLOB_LIMITS = { patterns: 100, segments: 32, segmentLength: 255, wildcardSegmentLength: 64 }

export const OUTSIDE_REPO = "points outside the repo"
const UNSUPPORTED = /[{}[\]()]/

/** Shared work budget for every match in one discovery; `matches` throws GlobBudgetError when it runs out. */
export interface GlobBudget {
  steps: number
}

export class GlobBudgetError extends Error {}

const ESCAPES: Record<string, string> = {
  '"': '"',
  "\\": "\\",
  "/": "/",
  n: "\n",
  t: "\t",
  r: "\r",
  "0": "\0",
  " ": " ",
}
const HEX_ESCAPES: Record<string, number> = { x: 2, u: 4, U: 8 }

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
      const code = text[i + 1] ?? ""
      const width = HEX_ESCAPES[code]
      if (width !== undefined) {
        const hex = text.slice(i + 2, i + 2 + width)
        const point = /^[0-9a-fA-F]+$/.test(hex) && hex.length === width ? Number.parseInt(hex, 16) : Number.NaN
        if (!(point <= 0x10ffff)) throw new Error(`bad escape \\${code}${hex}`)
        out += String.fromCodePoint(point)
        i += 2 + width
        continue
      }
      const escaped = ESCAPES[code]
      if (escaped === undefined) throw new Error(`unsupported escape \\${code}`)
      out += escaped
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

/** A pattern, or why it was refused. */
export function parsePattern(raw: string): Pattern | string {
  let text = raw.trim()
  const negated = text.startsWith("!")
  if (negated) text = text.slice(1)
  text = text.replace(/\\/g, "/")
  if (text.startsWith("/") || /^[a-zA-Z]:/.test(text)) return OUTSIDE_REPO
  if (UNSUPPORTED.test(text))
    return "uses ( ) { } [ ], which this reader does not read, not even as literal characters; use * instead"
  const segments: string[] = []
  for (const segment of text.split("/")) {
    if (segment === "" || segment === ".") continue
    if (segment === "..") {
      if (segments.length === 0) return OUTSIDE_REPO
      if (isGlob(segments.at(-1)!)) return "uses .. after a wildcard"
      segments.pop()
      continue
    }
    if (segment === "**" && segments.at(-1) === "**") continue
    segments.push(segment)
  }
  if (
    segments.length > GLOB_LIMITS.segments ||
    segments.some((s) => s.length > GLOB_LIMITS.segmentLength) ||
    segments.some((s) => isGlob(s) && s !== "**" && s.length > GLOB_LIMITS.wildcardSegmentLength)
  ) {
    return "is too long"
  }
  return { negated, segments }
}

/**
 * The literal directories a pattern starts with, before any wildcard or syntax this reader refuses; empty when
 * it can't tell, so the pattern may reach anywhere.
 */
export function literalPrefix(raw: string): string[] {
  const prefix: string[] = []
  for (const segment of raw.trim().replace(/^!/, "").replace(/\\/g, "/").split("/")) {
    if (segment === "" || segment === ".") continue
    if (segment === "..") return []
    if (isGlob(segment) || UNSUPPORTED.test(segment)) break
    // A shorter prefix reaches more patterns, so stopping early only drops more; it also bounds the match work.
    if (segment.length > GLOB_LIMITS.segmentLength || prefix.length >= GLOB_LIMITS.segments) break
    prefix.push(segment)
  }
  return prefix
}

/** Whether `pattern` can match a path inside `prefix` (or `prefix` itself). */
export function reachesInto(pattern: string[], prefix: string[], budget: GlobBudget = { steps: Infinity }): boolean {
  for (let i = 0; i < prefix.length; i++) {
    if (i >= pattern.length) return false
    if (pattern[i] === "**") return true
    if (!matchSegment(pattern[i]!, prefix[i]!, budget)) return false
  }
  return true
}

export function isGlob(segment: string): boolean {
  return /[*?]/.test(segment)
}

/** `*` and `?` within one path segment, in O(pattern x name) without backtracking blowups. */
function matchSegment(pattern: string, name: string, budget: GlobBudget): boolean {
  let p = 0
  let n = 0
  let star = -1
  let resume = 0
  while (n < name.length) {
    if (--budget.steps < 0) throw new GlobBudgetError()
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

export function matches(pattern: string[], path: string[], budget: GlobBudget = { steps: Infinity }): boolean {
  const memo = new Map<number, boolean>()
  const step = (i: number, j: number): boolean => {
    const key = i * (path.length + 1) + j
    const cached = memo.get(key)
    if (cached !== undefined) return cached
    if (--budget.steps < 0) throw new GlobBudgetError()
    let result: boolean
    if (i === pattern.length) result = j === path.length
    else if (pattern[i] === "**") result = step(i + 1, j) || (j < path.length && step(i, j + 1))
    else result = j < path.length && matchSegment(pattern[i]!, path[j]!, budget) && step(i + 1, j + 1)
    memo.set(key, result)
    return result
  }
  return step(0, 0)
}
