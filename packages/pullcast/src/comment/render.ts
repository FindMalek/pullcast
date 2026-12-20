import { escapeText, fencedLines, link, MAX_VALUE_LENGTH, safeUrl } from "./escape.ts"
import { encodeState, MARKER, MAX_APPS } from "./state.ts"
import type { CommentApp, CommentField, CommentState } from "./types.ts"

// GitHub caps bodies at 65536 characters; bytes plus headroom stays under that however it counts.
export const MAX_COMMENT_BYTES = 64000
export const MAX_FIELDS_PER_APP = 20
export const MAX_NOTES_PER_APP = 10

const MASK = "••••••••"

const SKIP_LABELS = {
  fork: "fork",
  draft: "draft",
  bot: "bot",
  paths: "paths",
  dependency: "failed dependency",
  cap: "preview limit reached",
  name: "app name must be a lowercase slug of at most 63 characters",
} as const

function statusLabel(app: CommentApp): string {
  switch (app.status) {
    case "queued":
      return app.queuePosition ? `Queued (position ${app.queuePosition})` : "Queued"
    case "building":
      return "Building"
    case "ready":
      return "Ready"
    case "hook-failed":
      return "Ready, hook failed"
    case "failed":
      return app.stopped ? "Failed, preview stopped" : "Failed"
    case "unhealthy":
      return app.stopped ? "Failed (unhealthy), preview stopped" : "Failed (unhealthy)"
    case "canceled":
      return "Canceled"
    case "lost":
      return "Lost"
    case "superseded":
      return "Superseded"
    case "skipped":
      return app.skipReason ? `Skipped (${SKIP_LABELS[app.skipReason]})` : "Skipped"
    case "torn-down":
      return "Torn down"
  }
}

function formatTime(iso: string | undefined): string {
  if (!iso) return "-"
  const date = new Date(iso)
  return Number.isNaN(date.getTime()) ? "-" : `${date.toISOString().slice(0, 16).replace("T", " ")} UTC`
}

function previewCell(app: CommentApp): string {
  const url = safeUrl(app.url)
  if (!url) return "-"
  const text = url.pathname === "/" && !url.search ? url.host : `${url.host}${url.pathname}${url.search}`
  return link(escapeText(text, MAX_VALUE_LENGTH), url)
}

function logsCell(app: CommentApp): string {
  const url = safeUrl(app.logsUrl)
  return url ? link("Logs", url) : "-"
}

function fieldValue(field: CommentField, app: CommentApp): string {
  const value = safeUrl(field.value)
  const host = safeUrl(app.url)
  const text = escapeText(field.value)
  if (value && host && value.protocol === "https:" && host.protocol === "https:" && value.host === host.host) {
    return link(text, value)
  }
  return text
}

function fieldsSection(app: CommentApp): string {
  const all = app.fields ?? []
  const fields = all.slice(0, MAX_FIELDS_PER_APP)
  const plain = fields.filter((f) => !f.secret)
  const secret = fields.filter((f) => f.secret)
  const lines = [`#### ${escapeText(app.name)}`, ""]
  if (plain.length > 0) {
    lines.push("| Field | Value |", "| --- | --- |")
    for (const f of plain) lines.push(`| ${escapeText(f.label)} | ${fieldValue(f, app)} |`)
    lines.push("")
  }
  if (secret.length > 0) {
    lines.push("<details>", `<summary>Secret fields (${secret.length})</summary>`, "")
    lines.push("| Field | Value |", "| --- | --- |")
    for (const f of secret) lines.push(`| ${escapeText(f.label)} | ${MASK} |`)
    lines.push("", "Values are on the log page after GitHub sign-in.", "", "</details>", "")
  }
  if (all.length > fields.length) {
    lines.push(`${all.length - fields.length} more fields not shown (limit ${MAX_FIELDS_PER_APP} per app).`, "")
  }
  return lines.join("\n")
}

function notesSection(app: CommentApp): string {
  const all = app.notes ?? []
  const shown = all.slice(0, MAX_NOTES_PER_APP)
  const lines = [`<details>`, `<summary>${escapeText(app.name)}: ${all.length} notes</summary>`, "", fencedLines(shown)]
  if (all.length > shown.length) lines.push("", `+${all.length - shown.length} more`)
  lines.push("", "</details>", "")
  return lines.join("\n")
}

function embeddedState(state: CommentState, withFields: boolean): CommentState {
  const apps = state.apps.map((app): CommentApp => {
    const { fields, notes: _notes, ...rest } = app
    if (!withFields || !fields) return rest
    return {
      ...rest,
      fields: fields.slice(0, MAX_FIELDS_PER_APP).map((f) =>
        f.secret
          ? { label: Array.from(f.label).slice(0, MAX_VALUE_LENGTH).join(""), value: "", secret: true }
          : {
              label: Array.from(f.label).slice(0, MAX_VALUE_LENGTH).join(""),
              value: Array.from(f.value).slice(0, MAX_VALUE_LENGTH).join(""),
            },
      ),
    }
  })
  const out: CommentState = { version: 1, apps }
  if (state.sha !== undefined) out.sha = state.sha
  if (state.branch !== undefined) out.branch = state.branch
  return out
}

interface Budget {
  notes: boolean
  rows: number
  fieldSections: number
  state: "full" | "no-fields" | "none"
}

function render(state: CommentState, budget: Budget): string {
  const apps = state.apps.slice(0, budget.rows)
  const parts = [MARKER, "### Pullcast preview", ""]
  const sha = state.sha && /^[0-9a-f]{7,40}$/i.test(state.sha) ? `\`${state.sha.slice(0, 7)}\`` : null
  const branch = state.branch ? escapeText(state.branch) : null
  if (sha || branch) {
    parts.push([sha && `Commit ${sha}`, branch && `branch ${branch}`].filter(Boolean).join(" on "), "")
  }

  if (apps.length > 0) {
    parts.push("| App | Status | Preview | Logs | Updated |", "| --- | --- | --- | --- | --- |")
    for (const app of apps) {
      parts.push(
        `| ${escapeText(app.name)} | ${statusLabel(app)} | ${previewCell(app)} | ${logsCell(app)} | ${formatTime(app.updatedAt)} |`,
      )
    }
    parts.push("")
  }
  if (apps.length < state.apps.length) {
    parts.push(`${state.apps.length - apps.length} more apps not shown.`, "")
  }

  const stopped = apps.filter((a) => a.status === "unhealthy" && a.stopped).map((a) => escapeText(a.name))
  if (stopped.length > 0) {
    parts.push(
      `> ${stopped.join(", ")} failed the health check and ${stopped.length === 1 ? "was" : "were"} stopped, because a restart would boot the failing build. The next successful deploy brings the preview back.`,
      "",
    )
  }
  const failed = apps.filter((a) => a.status === "failed" && a.stopped).map((a) => escapeText(a.name))
  if (failed.length > 0) {
    parts.push(
      `> ${failed.join(", ")} failed to build and ${failed.length === 1 ? "stays" : "stay"} stopped from an earlier failing build. The next successful deploy brings the preview back.`,
      "",
    )
  }
  const unhealthy = apps.filter((a) => a.status === "unhealthy" && !a.stopped).map((a) => escapeText(a.name))
  if (unhealthy.length > 0) {
    parts.push(
      `> No rollback on in-place redeploy: ${unhealthy.join(", ")} failed the health check after replacing the previous build, so the preview URL serves the failing build until the next successful deploy.`,
      "",
    )
  }

  if (budget.notes) {
    for (const app of apps.filter((a) => (a.notes?.length ?? 0) > 0)) parts.push(notesSection(app))
  }

  const withFields = apps.filter((a) => (a.fields?.length ?? 0) > 0)
  for (const app of withFields.slice(0, budget.fieldSections)) parts.push(fieldsSection(app))
  if (budget.fieldSections < withFields.length) {
    parts.push("Some fields were left out to fit the GitHub comment size limit.", "")
  }

  if (budget.state !== "none") {
    parts.push(encodeState(embeddedState({ ...state, apps }, budget.state === "full")))
  }
  return `${parts.join("\n").trimEnd()}\n`
}

// Ordered so each budget renders no larger than the one before it.
function budgets(state: CommentState): Budget[] {
  const rows = Math.min(state.apps.length, MAX_APPS)
  const sections = state.apps.slice(0, rows).filter((a) => (a.fields?.length ?? 0) > 0).length
  const list: Budget[] = [
    { notes: true, rows, fieldSections: sections, state: "full" },
    { notes: false, rows, fieldSections: sections, state: "full" },
  ]
  for (let n = sections; n >= 0; n--) list.push({ notes: false, rows, fieldSections: n, state: "no-fields" })
  for (let n = rows; n >= 0; n--) list.push({ notes: false, rows: n, fieldSections: 0, state: "none" })
  return list
}

function fits(body: string): boolean {
  return Buffer.byteLength(body, "utf8") <= MAX_COMMENT_BYTES
}

/**
 * Renders the sticky PR comment for at most 20 apps. Over the size budget it drops notes, then embedded field state,
 * then field sections, then the embedded state, then rows.
 */
export function renderComment(state: CommentState): string {
  const list = budgets(state)
  let low = 0
  let high = list.length - 1
  while (low < high) {
    const mid = (low + high) >> 1
    if (fits(render(state, list[mid]!))) high = mid
    else low = mid + 1
  }
  return render(state, list[low]!)
}
