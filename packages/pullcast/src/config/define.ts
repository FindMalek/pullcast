import type { PluginCall } from "./markers.ts"

/** The shape authors write in `pullcast.config.ts`; the server reads it as data and validates it with `validateConfig`. */

export type SecretRef = { secret: string }

export type EnvInput = string | (SecretRef & { buildArg?: boolean })

export type BuildInput =
  | { dockerfile: string; context?: string }
  | { static: string }
  | { railpack: true | { package?: string; buildCmd?: string; startCmd?: string } }

export type PathInput = `/${string}`

export interface HookInput {
  /** `"<METHOD> /path"`, sent to the app's own preview host. */
  request: `${"GET" | "POST" | "PUT" | "PATCH" | "DELETE"} ${PathInput}`
  headers?: Record<string, string | SecretRef>
}

export interface FieldInput {
  label: string
  value: string
  secret?: boolean
}

export interface FieldContext {
  url: string
  pr: number
  sha: string
  branch: string
}

/** Runs only in the optional GitHub Action, never on the server. */
export type FieldFunction = (ctx: FieldContext) => FieldInput[] | Promise<FieldInput[]>

/** What a `pullcast/plugins` factory such as `qr()` returns. */
export type PluginInput = PluginCall

interface AppOptions {
  health?: PathInput | false
  healthCheck?: { command: string } | false
  memory?: `${bigint}${"m" | "g" | "M" | "G"}`
  dependsOn?: string[]
  env?: Record<string, EnvInput>
  hooks?: { afterDeploy?: HookInput; beforeTeardown?: HookInput }
  fields?: Array<FieldInput | FieldFunction>
  plugins?: PluginInput[]
  protect?: boolean
}

/** `port` is required unless the build is static, which serves on 80. */
export type AppInput = AppOptions &
  ({ build: { static: string }; port?: number } | { build: Exclude<BuildInput, { static: string }>; port: number })

export interface PreviewInput {
  provider: string
  skip?: { drafts?: boolean; bots?: boolean; paths?: string[] }
  apps: Record<string, AppInput>
}

/** Types the config; the server never calls it, it reads the argument as data. */
export function definePreview<const T extends PreviewInput>(config: T): T {
  return config
}
