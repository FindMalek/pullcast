import { createHash } from "node:crypto"
import type { AppSpec, BuildSpec, EnvVar } from "../providers/index.ts"
import type { AppConfig } from "./types.ts"

/** A config problem only the repo can fix; the app fails with this message instead of retrying. */
export class SpecError extends Error {}

const MAX_LABEL = 63

const slug = (value: string): string =>
  value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")

/** `<app>-<repo>-pr<n>` under the connection's wildcard domain, cut to one DNS label with a short hash. */
export function previewHost(app: string, repo: string, pr: number, domain: string): string {
  let label = `${slug(app)}-${slug(repo)}-pr${pr}`
  if (label.length > MAX_LABEL) {
    const hash = createHash("sha256").update(label).digest("hex").slice(0, 4)
    label = `${label.slice(0, MAX_LABEL - 5).replace(/-+$/, "")}-${hash}`
  }
  return `${label}.${domain}`
}

export function memoryMb(memory: string | undefined): number {
  if (memory === undefined) return 512
  const match = /^(\d{1,6})([mg])$/i.exec(memory)
  if (!match) throw new SpecError(`memory ${JSON.stringify(memory)} is not like 512m or 1g`)
  const mb = Number(match[1]) * (match[2]!.toLowerCase() === "g" ? 1024 : 1)
  if (mb < 16) throw new SpecError(`memory ${memory} is below 16m`)
  return mb
}

export interface TemplateContext {
  host: string
  pr: number
  sha: string
  branch: string
  /** Preview hosts of the other apps of the same PR. */
  hosts: Record<string, string>
}

function fill(value: string, ctx: TemplateContext): string {
  return value.replace(/\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}/g, (_match, key: string) => {
    if (key === "url") return `https://${ctx.host}`
    if (key === "pr") return String(ctx.pr)
    if (key === "sha") return ctx.sha
    if (key === "shortSha") return ctx.sha.slice(0, 7)
    if (key === "branch") return ctx.branch
    const app = /^apps\.([a-z0-9-]+)\.url$/.exec(key)?.[1]
    const host = app === undefined ? undefined : ctx.hosts[app]
    if (host !== undefined) return `https://${host}`
    throw new SpecError(`unknown template {{${key}}}`)
  })
}

function build(config: AppConfig["build"]): BuildSpec {
  if ("static" in config) return { kind: "static", dir: config.static }
  return { kind: "dockerfile", dockerfile: config.dockerfile, ...(config.context ? { context: config.context } : {}) }
}

export function appSpec(input: {
  instance: string
  repoId: number
  pr: number
  app: string
  config: AppConfig
  ctx: TemplateContext
  secret: (name: string) => string | undefined
  git?: AppSpec["git"]
}): AppSpec {
  const env: Record<string, EnvVar> = {}
  for (const [name, value] of Object.entries(input.config.env ?? {})) {
    if (typeof value === "string") {
      env[name] = { value: fill(value, input.ctx), buildArg: true }
      continue
    }
    const secret = input.secret(value.secret)
    if (secret === undefined) throw new SpecError(`secret ${value.secret} is not set for this repo`)
    env[name] = { value: secret, buildArg: value.buildArg === true }
  }
  return {
    instance: input.instance,
    repoId: input.repoId,
    pr: input.pr,
    app: input.app,
    build: build(input.config.build),
    port: input.config.port,
    host: input.ctx.host,
    env,
    memoryMb: memoryMb(input.config.memory),
    ...(input.config.health ? { health: input.config.health } : {}),
    ...(input.git ? { git: input.git } : {}),
  }
}
