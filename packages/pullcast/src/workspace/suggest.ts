import { posix } from "node:path"
import type { DiscoveredApp } from "./discover.ts"
import { appKey } from "./slug.ts"

export const MAX_SUGGESTED_APPS = 50

/**
 * Source of a pullcast.config.ts for the discovered apps. Only literals, so the server's static
 * evaluator accepts it as written; hints that need a human are comments, which the evaluator ignores.
 */
export function suggestConfig(apps: DiscoveredApp[], options: { provider?: string } = {}): string {
  const lines = ['import { definePreview } from "pullcast"', "", "export default definePreview({"]
  if (options.provider) lines.push(`  provider: ${str(options.provider)},`)
  if (apps.length === 0) {
    lines.push("  apps: {},")
  } else {
    lines.push("  apps: {")
    const sorted = [...apps].sort((a, b) => a.name.localeCompare(b.name))
    for (const app of sorted.slice(0, MAX_SUGGESTED_APPS)) {
      lines.push(`    ${key(appKey(app.name))}: {`)
      if (app.kind === "static") {
        lines.push(`      build: { static: ${str(app.dir)} },`)
      } else if (app.dockerfile) {
        lines.push(`      build: { dockerfile: ${str(app.dockerfile)} },`)
      } else {
        lines.push(
          `      build: { dockerfile: ${str(posix.join(app.dir, "Dockerfile"))} }, // no Dockerfile yet: add one, the build context is the repo root`,
        )
      }
      lines.push(`      port: ${app.port},`)
      if (app.health === null)
        lines.push(`      // health: ${oneLine(app.healthReason ?? "set a route that returns 2xx")}`)
      else lines.push(`      health: ${str(app.health)},`)
      lines.push("    },")
    }
    if (sorted.length > MAX_SUGGESTED_APPS) {
      lines.push(`    // ${sorted.length - MAX_SUGGESTED_APPS} more apps found, add the ones you want to preview`)
    }
    lines.push("  },")
  }
  lines.push("})", "")
  return lines.join("\n")
}

/** Brackets escaped: the evaluator's pre-parse nesting check counts them even inside strings. */
function str(value: string): string {
  return JSON.stringify(value).replace(/[()[\]{}]/g, (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`)
}

function key(name: string): string {
  return /^[A-Za-z_$][\w$]*$/.test(name) ? name : str(name)
}

function oneLine(text: string): string {
  return text.replace(/[\r\n\u2028\u2029]+/g, " ")
}
