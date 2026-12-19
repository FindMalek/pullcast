import type { AppSpec, BuildSpec, EnvVar } from "../providers/types.ts"
import { type AppConfig, ConfigSchemaError } from "./schema.ts"
import { renderTemplate, type TemplateContext, templateApps } from "./template.ts"

export interface AppSpecInput {
  /** The app's entry in a validated `PreviewConfig`. */
  config: AppConfig
  app: string
  instance: string
  repoId: number
  pr: number
  sha: string
  branch: string
  /** Preview hosts by app name: this app and every app its env templates name, at least. */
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

function hostOf(input: AppSpecInput, app: string, path: string): string {
  const host = Object.hasOwn(input.hosts, app) ? input.hosts[app] : undefined
  if (!host) throw new ConfigSchemaError([{ path, message: `no preview host for app ${app}` }])
  return host
}

/** The provider's view of one validated app: templates filled, secrets resolved. */
export function toAppSpec(input: AppSpecInput): AppSpec {
  const app = input.config
  if (app.name !== input.app) throw new Error(`apps.${app.name} is not the config of app ${input.app}`)
  const host = hostOf(input, input.app, `apps.${input.app}`)
  const apps: Record<string, string> = {}
  for (const [name, value] of Object.entries(app.env)) {
    if (value.kind !== "plain") continue
    for (const other of templateApps(value.template))
      apps[other] = `https://${hostOf(input, other, `apps.${input.app}.env.${name}`)}`
  }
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
