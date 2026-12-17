/** Identifies the Pullcast server that owns a provider app, so two servers on one provider never touch each other's apps. */
export interface InstanceTag {
  instance: string
}

export interface AppKey {
  repoId: number
  pr: number
  app: string
}

export type BuildSpec = { kind: "dockerfile"; dockerfile: string; context?: string } | { kind: "static"; dir: string }

export interface EnvVar {
  value: string
  /** Secrets are runtime-only unless the config opts in. */
  buildArg: boolean
}

export interface AppSpec extends InstanceTag, AppKey {
  build: BuildSpec
  port: number
  host: string
  env: Record<string, EnvVar>
  memoryMb: number
}

export interface AppRef extends InstanceTag, AppKey {
  /** The provider's own id for the app. */
  id: string
  /** The deterministic tag Pullcast looks apps up by. */
  name: string
}

export interface SourceRef {
  sha: string
  /** A zip of the repo at `sha`, symlinks already resolved. */
  archive: Uint8Array
}

export interface DeployRef {
  app: AppRef
  sha: string
  /** Provider deployment id once known; providers that return none on submit fill it in from `status`. */
  id?: string
  submittedAt: number
}

export type DeployState = "pending" | "queued" | "building" | "ready" | "failed" | "canceled" | "lost"

export interface DeployStatus {
  state: DeployState
  id?: string
  error?: string
}

export const TERMINAL_STATES: ReadonlySet<DeployState> = new Set(["ready", "failed", "canceled", "lost"])

export interface ProviderCapabilities {
  pinCommit: boolean
  cancel: boolean
  logStream: "stream" | "poll"
  compose: boolean
}

export interface ProviderAdapter {
  readonly name: string
  readonly capabilities: ProviderCapabilities
  ensureApp(spec: AppSpec): Promise<AppRef>
  deploy(ref: AppRef, source: SourceRef): Promise<DeployRef>
  status(ref: DeployRef): Promise<DeployStatus>
  cancel?(ref: DeployRef): Promise<void>
  streamLogs(ref: DeployRef, signal: AbortSignal): AsyncIterable<string>
  list(owner: InstanceTag): Promise<AppRef[]>
  teardown(ref: AppRef): Promise<void>
}

/** `pc-<instance>-<repoId>-pr<n>-<app>`: stable across retries, unique per server, repo, PR and app. */
export function appName(tag: InstanceTag, key: AppKey): string {
  return `pc-${tag.instance}-${key.repoId}-pr${key.pr}-${key.app}`
}

export function parseAppName(name: string): (InstanceTag & AppKey) | null {
  const match = /^pc-([a-z0-9]{6})-(\d+)-pr(\d+)-([a-z0-9][a-z0-9-]*)$/.exec(name)
  if (!match) return null
  const [, instance, repoId, pr, app] = match
  return { instance: instance!, repoId: Number(repoId), pr: Number(pr), app: app! }
}
