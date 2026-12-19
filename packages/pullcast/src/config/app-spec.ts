import type { AppSpec, BuildSpec, EnvVar } from "../providers/types.ts"
import { type AppConfig, ConfigSchemaError } from "./schema.ts"
import { renderTemplate, type TemplateContext } from "./template.ts"

export interface AppSpecInput {
  /** The app's entry in a validated `PreviewConfig`. */
  config: AppConfig
  app: string
  instance: string
  repoId: number
  pr: number
  sha: string
  branch: string
  /** Preview host of every app in the config, this one included. */
  hosts: Record<string, string>
  /** Reads a secret from the repo's store. */
  secret: (name: string) => string | undefined
  /** Basic auth credentials, required when the app sets `protect`. */
  protect?: { username: string; password: string }
}

function build(config: AppConfig["build"]): BuildSpec {
  switch (config.kind) {
    case "dockerfile":
      return {
        kind: "dockerfile",
        dockerfile: config.dockerfile,
        ...(config.context ? { context: config.context } : {}),
      }
    case "static":
      return { kind: "static", dir: config.dir }
    case "railpack": {
      const { kind: _, ...rest } = config
      return { kind: "railpack", ...rest }
    }
  }
}

/** The provider's view of one validated app: templates filled, secrets resolved. */
export function toAppSpec(input: AppSpecInput): AppSpec {
  const app = input.config
  const host = input.hosts[input.app]
  if (!host) throw new Error(`no preview host for app ${input.app}`)
  const apps: Record<string, string> = {}
  for (const [name, h] of Object.entries(input.hosts)) apps[name] = `https://${h}`
  const ctx: TemplateContext = { url: `https://${host}`, pr: input.pr, sha: input.sha, branch: input.branch, apps }

  const env: Record<string, EnvVar> = {}
  for (const [name, value] of Object.entries(app.env)) {
    if (value.kind === "plain") {
      env[name] = { value: renderTemplate(value.template, ctx), buildArg: true }
      continue
    }
    const secret = input.secret(value.name)
    if (secret === undefined)
      throw new ConfigSchemaError([
        { path: `apps.${input.app}.env.${name}`, message: `secret ${value.name} is not set for this repo` },
      ])
    env[name] = { value: secret, buildArg: value.buildArg }
  }
  if (app.protect && !input.protect)
    throw new ConfigSchemaError([
      { path: `apps.${input.app}.protect`, message: "no basic auth credentials for this app" },
    ])

  return {
    instance: input.instance,
    repoId: input.repoId,
    pr: input.pr,
    app: input.app,
    build: build(app.build),
    port: app.port,
    host,
    env,
    memoryMb: app.memoryMb,
    ...(app.health ? { health: app.health } : {}),
    ...(app.healthCheck !== undefined ? { healthCheck: app.healthCheck } : {}),
    ...(app.protect && input.protect ? { protect: input.protect } : {}),
  }
}
