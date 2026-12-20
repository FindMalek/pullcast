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
  /** Preview hosts by app name: this app and every app its templates name, at least. */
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

function hostOf(input: Pick<AppSpecInput, "hosts">, app: string, path: string): string {
  const host = Object.hasOwn(input.hosts, app) ? input.hosts[app] : undefined
  if (!host) throw new ConfigSchemaError([{ path, message: `no preview host for app ${app}` }])
  return host
}

/**
 * Preview URLs of every app that this app's env, hook paths, hook headers and field values name through
 * `{{apps.<name>.url}}`, for `TemplateContext.apps`. Throws a `ConfigSchemaError` at the first template whose app has
 * no host.
 */
export function appUrls(input: Pick<AppSpecInput, "config" | "app" | "hosts">): Record<string, string> {
  const path = `apps.${input.app}`
  const templates: Array<[string, string]> = []
  for (const [name, value] of Object.entries(input.config.env))
    if (value.kind === "plain") templates.push([`${path}.env.${name}`, value.template])
  for (const [hook, config] of Object.entries(input.config.hooks)) {
    templates.push([`${path}.hooks.${hook}.request`, config.path])
    for (const [name, value] of Object.entries(config.headers))
      if (value.kind === "plain") templates.push([`${path}.hooks.${hook}.headers.${name}`, value.template])
  }
  input.config.fields.forEach((field, i) => {
    if (field.kind === "static") templates.push([`${path}.fields[${i}].value`, field.value])
  })
  const apps: Record<string, string> = {}
  for (const [at, template] of templates)
    for (const other of templateApps(template)) apps[other] = `https://${hostOf(input, other, at)}`
  return apps
}

/** The provider's view of one validated app: templates filled, secrets resolved. */
export function toAppSpec(input: AppSpecInput): AppSpec {
  const app = input.config
  if (app.name !== input.app) throw new Error(`apps.${app.name} is not the config of app ${input.app}`)
  const host = hostOf(input, input.app, `apps.${input.app}`)
  const apps = appUrls(input)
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
