export const MAX_VALUE_LENGTH = 200
const MAX_HREF_LENGTH = 2048

const ZWSP = "\u200b"

// Rendered as entities so markdown, HTML and table syntax stay literal text.
const ENTITY_CHARS = new Set("\\`*_{}[]()<>!|~&\"'+=^:")

function isInvisibleOrControl(code: number): boolean {
  return (
    code < 0x20 ||
    (code >= 0x7f && code <= 0x9f) ||
    code === 0x00ad ||
    code === 0x034f ||
    code === 0x061c ||
    code === 0x115f ||
    code === 0x1160 ||
    code === 0x180e ||
    code === 0x3164 ||
    code === 0xffa0 ||
    (code >= 0xd800 && code <= 0xdfff) ||
    (code >= 0xfe00 && code <= 0xfe0f) ||
    (code >= 0xe0000 && code <= 0xe007f) ||
    (code >= 0xe0100 && code <= 0xe01ef) ||
    (code >= 0x200b && code <= 0x200f) ||
    (code >= 0x202a && code <= 0x202e) ||
    (code >= 0x2060 && code <= 0x2069) ||
    code === 0xfeff
  )
}

function clean(input: string): string {
  let out = ""
  for (const ch of input.replace(/\r\n|[\r\n\t\u2028\u2029]/g, " ")) {
    if (!isInvisibleOrControl(ch.codePointAt(0)!)) out += ch
  }
  return out
}

function truncate(input: string, max: number): string {
  const chars = Array.from(input)
  return chars.length > max ? `${chars.slice(0, max - 1).join("")}…` : input
}

/**
 * Untrusted lines as a fenced code block, the one markdown context with no mentions, links or markup. Each line is
 * cleaned and cut like a table value; the fence outgrows any backtick run inside.
 */
export function fencedLines(lines: readonly string[], max = MAX_VALUE_LENGTH): string {
  const body = lines.map((line) => truncate(clean(line), max)).join("\n")
  const longest = Math.max(0, ...Array.from(body.matchAll(/`+/g), (match) => match[0].length))
  const fence = "`".repeat(Math.max(3, longest + 1))
  return `${fence}text\n${body}\n${fence}`
}

/**
 * Makes untrusted text inert inside a markdown table cell or heading: no markup, HTML, math,
 * line breaks, mentions, issue references or autolinks.
 */
export function escapeText(input: string, max = MAX_VALUE_LENGTH): string {
  const text = truncate(clean(input), max)
    .replace(/:\/\//g, `:${ZWSP}//`)
    .replace(/(www)\./gi, `$1${ZWSP}.`)
    .replace(/(gh)-(?=\d)/gi, `$1-${ZWSP}`)
  let out = ""
  for (const ch of text) {
    if (ch === ZWSP) out += "&#8203;"
    else if (ch === "@" || ch === "#") out += `&#${ch.codePointAt(0)};&#8203;`
    else if (ch === "$") out += "<span>&#36;</span>"
    else if (ENTITY_CHARS.has(ch)) out += `&#${ch.codePointAt(0)};`
    else out += ch
  }
  return out
}

export function safeUrl(input: string | undefined): URL | null {
  if (!input) return null
  try {
    const url = new URL(input)
    if (url.protocol !== "https:" && url.protocol !== "http:") return null
    url.username = ""
    url.password = ""
    return url.href.length <= MAX_HREF_LENGTH ? url : null
  } catch {
    return null
  }
}

export function link(text: string, url: URL): string {
  const href = url.href.replace(
    /[|<>\\\s]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}`,
  )
  return `[${text}](<${href}>)`
}
