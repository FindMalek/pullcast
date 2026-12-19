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
  done: boolean
}

export function renderLogPage(input: LogPageInput): string {
  const status = input.done ? "Build finished." : "Streaming…"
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
<pre id="log" data-after="${input.lines.length}" data-done="${input.done ? "1" : "0"}">${input.lines.map(escapeHtml).join("\n")}</pre>
<p id="status">${status}</p>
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

/** Appends lines with textContent only, so nothing from a log is ever parsed as HTML. */
export const LOG_PAGE_SCRIPT = `"use strict"
;(() => {
  const pre = document.getElementById("log")
  const status = document.getElementById("status")
  if (!pre || pre.dataset.done === "1") return
  const source = new EventSource(location.pathname + "/stream?after=" + encodeURIComponent(pre.dataset.after || "0"))
  source.addEventListener("line", (event) => {
    const atBottom = window.innerHeight + window.scrollY >= document.body.scrollHeight - 40
    pre.append((pre.textContent ? "\\n" : "") + event.data)
    if (atBottom) window.scrollTo(0, document.body.scrollHeight)
  })
  source.addEventListener("end", (event) => {
    source.close()
    status.textContent = event.data || "Build finished."
  })
  source.onerror = () => {
    status.textContent = "Connection lost, retrying…"
  }
})()
`

export const LOG_PAGE_STYLE = `body{margin:0;font:14px/1.5 system-ui,sans-serif;background:#0b0d10;color:#e6e6e6}
header{padding:16px 20px;border-bottom:1px solid #222}
h1{font-size:16px;margin:0}
header p,#status{color:#9aa0a6;margin:4px 0 0}
pre{margin:0;padding:16px 20px;font:12px/1.5 ui-monospace,monospace;white-space:pre-wrap;word-break:break-all}
#status{padding:8px 20px 24px}
`
