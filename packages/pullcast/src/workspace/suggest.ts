import type { DiscoveredApp } from "./discover.ts"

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
    for (const app of [...apps].sort((a, b) => a.name.localeCompare(b.name))) {
      lines.push(`    ${key(app.name)}: {`)
      if (app.kind === "static") {
        lines.push(`      build: { static: ${str(app.dir)} },`)
      } else if (app.dockerfile) {
        lines.push(`      build: { dockerfile: ${str(app.dockerfile)} },`)
      } else {
        lines.push(
          `      build: { dockerfile: ${str(`${app.dir}/Dockerfile`)} }, // no Dockerfile yet: add one, the build context is the repo root`,
        )
      }
      lines.push(`      port: ${app.port},`)
      if (app.health === null)
        lines.push(`      // health: ${oneLine(app.healthReason ?? "set a route that returns 2xx")}`)
      else lines.push(`      health: ${str(app.health)},`)
      lines.push("    },")
    }
    lines.push("  },")
  }
  lines.push("})", "")
  return lines.join("\n")
}

function str(value: string): string {
  return JSON.stringify(value)
}

function key(name: string): string {
  return /^[A-Za-z_$][\w$]*$/.test(name) ? name : str(name)
}

function oneLine(text: string): string {
  return text.replace(/[\r\n\u2028\u2029]+/g, " ")
}
