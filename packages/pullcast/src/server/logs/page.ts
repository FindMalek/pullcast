/** No inline script or style anywhere: the page's only script and stylesheet are the files below. */
export const LOG_PAGE_CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "connect-src 'self'",
  "img-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join("; ")

/** The token is in the URL: never leak it in a Referer, never cache the page. */
export const LOG_PAGE_HEADERS: Record<string, string> = {
  "content-security-policy": LOG_PAGE_CSP,
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
  "cache-control": "no-store",
  "cross-origin-opener-policy": "same-origin",
  "cross-origin-resource-policy": "same-origin",
}

export function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`)
}

export interface LogPageInput {
  title: string
  subtitle: string
  lines: readonly string[]
  /** Sequence number of the last line rendered; the script streams from there. */
  after: number
  /** The build is done and every line is in `lines`, so there is nothing to stream. */
  complete: boolean
}

export function renderLogPage(input: LogPageInput): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>${escapeHtml(input.title)}</title>
<link rel="stylesheet" href="/logs/assets/log.css">
<script src="/logs/assets/log.js" defer></script>
</head>
<body>
<header><h1>${escapeHtml(input.title)}</h1><p>${escapeHtml(input.subtitle)}</p></header>
<pre id="log" data-after="${input.after}" data-done="${input.complete ? "1" : "0"}">${input.lines.map(escapeHtml).join("\n")}</pre>
<p id="status">${input.complete ? "Build finished." : "Loading…"}</p>
</body>
</html>
`
}

export function renderMessagePage(title: string, message: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="referrer" content="no-referrer">
<title>${escapeHtml(title)}</title>
<link rel="stylesheet" href="/logs/assets/log.css">
</head>
<body><h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p></body>
</html>
`
}

/**
 * Reads the stream with fetch rather than EventSource, so a refused stream (429, expired link) shows why and offers
 * a retry instead of dying silently. Lines go in as text nodes only: nothing from a log is ever parsed as HTML.
 */
export const LOG_PAGE_SCRIPT = `"use strict"
;(() => {
  const pre = document.getElementById("log")
  const status = document.getElementById("status")
  if (!pre || !status || pre.dataset.done === "1") return
  const token = new URLSearchParams(location.search).get("t") || ""
  let after = Number(pre.dataset.after || "0")
  const retry = document.createElement("button")
  retry.type = "button"
  retry.textContent = "Retry"
  retry.hidden = true
  status.after(retry)
  const show = (text, canRetry) => {
    status.textContent = text
    retry.hidden = !canRetry
  }
  const append = (line) => {
    const atBottom = window.innerHeight + window.scrollY >= document.body.scrollHeight - 40
    pre.append((pre.textContent ? "\\n" : "") + line)
    if (atBottom) window.scrollTo(0, document.body.scrollHeight)
  }
  const handle = (block) => {
    let event = "message"
    let id = ""
    const data = []
    for (const field of block.split("\\n")) {
      if (field.startsWith(":")) continue
      const at = field.indexOf(":")
      const name = at < 0 ? field : field.slice(0, at)
      const value = at < 0 ? "" : field.slice(at + 1).replace(/^ /, "")
      if (name === "event") event = value
      else if (name === "data") data.push(value)
      else if (name === "id") id = value
    }
    if (event === "line") {
      append(data.join("\\n"))
      if (id) after = Number(id)
    } else if (event === "end") {
      show(data.join("\\n") || "Build finished.", false)
      return true
    }
    return false
  }
  const connect = async () => {
    show("Streaming…", false)
    let response
    try {
      const url = "/logs/stream?t=" + encodeURIComponent(token) + "&after=" + after
      response = await fetch(url, { cache: "no-store", credentials: "omit" })
    } catch {
      show("Connection lost.", true)
      return
    }
    if (response.status === 429) {
      show("Too many people are watching this log right now. Close other tabs, then retry.", true)
      return
    }
    if (!response.ok || !response.body) {
      show((await response.text()) || "This log can't be streamed.", response.status >= 500)
      return
    }
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader()
    let buffer = ""
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        buffer += value
        let cut = buffer.indexOf("\\n\\n")
        while (cut >= 0) {
          const block = buffer.slice(0, cut)
          buffer = buffer.slice(cut + 2)
          if (handle(block)) return
          cut = buffer.indexOf("\\n\\n")
        }
      }
    } catch {}
    show("Connection lost.", true)
  }
  retry.addEventListener("click", () => void connect())
  void connect()
})()
`

export const LOG_PAGE_STYLE = `body{margin:0;font:14px/1.5 system-ui,sans-serif;background:#0b0d10;color:#e6e6e6}
header{padding:16px 20px;border-bottom:1px solid #222}
h1{font-size:16px;margin:0}
header p,#status{color:#9aa0a6;margin:4px 0 0}
pre{margin:0;padding:16px 20px;font:12px/1.5 ui-monospace,monospace;white-space:pre-wrap;word-break:break-all}
#status{padding:8px 20px 0}
button{margin:8px 20px 24px}
`
