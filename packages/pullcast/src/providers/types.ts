/** Identifies the Pullcast server that owns a provider app, so two servers on one provider never touch each other's apps. */
export interface InstanceTag {
  instance: string
}

export interface AppKey {
  repoId: number
  pr: number
  app: string
}

export type BuildSpec =
  | { kind: "dockerfile"; dockerfile: string; context?: string }
  | { kind: "static"; dir: string }
  /**
   * `package` scopes a pnpm workspace build and start to one package and its dependencies; `buildCmd` and `startCmd`
   * replace the commands railpack would pick.
   */
  | { kind: "railpack"; package?: string; buildCmd?: string; startCmd?: string }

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
  /** Path the orchestrator probes before reporting Ready; adapters only route it. */
  health?: string
  /** Command the provider runs inside the container as its health check, or false for none; default derives one from `health`. */
  healthCheck?: string | false
  /** Basic auth in front of the preview host; the probe sends the same credentials. */
  protect?: { username: string; password: string }
  /**
   * Where a provider that builds from git (Coolify) clones from: `owner/name` and a branch that exists in it, such as
   * the PR's base branch. The commit is fetched by SHA, so a fork's head works too. Archive-upload providers ignore it.
   */
  git?: { repository: string; branch: string }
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

/**
 * Single-use: once `status` reports a terminal state the ref is dead. Never resubmit its sha or keep polling it, since a
 * stale ref read after later builds of the same app may describe one of those builds instead.
 */
export interface DeployRef {
  app: AppRef
  sha: string
  /** Provider deployment id once known; providers that return none on submit fill it in from `status`. */
  id?: string
  submittedAt: number
  /** Provider-defined state needed to find this deploy again (e.g. ids that existed before it); persist it with the ref. */
  cursor?: string
}

export type DeployState = "pending" | "queued" | "building" | "ready" | "failed" | "canceled" | "lost"

/** `ready` means the provider finished the build, not that the app is healthy: the orchestrator gates Ready on its probe. */
export interface DeployStatus {
  state: DeployState
  id?: string
  /** The commit the provider built, when it can tell; differs from the submitted sha if a later upload overwrote a queued job. */
  sha?: string
  /** At least this many builds are ahead in the provider's queue, when it exposes one (it may hide some). */
  ahead?: number
  /** May quote the build log, so it is masked like the log before it is shown anywhere. */
  error?: string
}

/** States the orchestrator stops polling at. */
export const TERMINAL_STATES: ReadonlySet<DeployState> = new Set(["ready", "failed", "canceled", "lost"])

/** A `lost` job may still sit in the provider's queue, so it does not make teardown safe. */
export function canTeardown(state: DeployState): boolean {
  return state === "ready" || state === "failed" || state === "canceled"
}

export interface ProviderCapabilities {
  pinCommit: boolean
  /** A build still waiting in the provider's queue can be dropped. */
  cancelQueued: boolean
  /** A build that already started can be stopped. */
  cancelRunning: boolean
  logStream: "stream" | "poll"
  compose: boolean
}

/** Every call takes the caller's job signal, so a timed-out job stops touching the provider. */
export interface ProviderAdapter {
  readonly name: string
  readonly capabilities: ProviderCapabilities
  ensureApp(spec: AppSpec, signal?: AbortSignal): Promise<AppRef>
  /** May throw `BusyError` while the app already has a build queued or running. */
  deploy(ref: AppRef, source: SourceRef, signal?: AbortSignal): Promise<DeployRef>
  status(ref: DeployRef, signal?: AbortSignal): Promise<DeployStatus>
  /** Present when either cancel capability is; throws for a state the capabilities exclude. */
  cancel?(ref: DeployRef, signal?: AbortSignal): Promise<void>
  streamLogs(ref: DeployRef, signal: AbortSignal): AsyncIterable<string>
  list(owner: InstanceTag, signal?: AbortSignal): Promise<AppRef[]>
  /** Waits until no build of the app is running, deletes it, verifies it is gone. A gone app is not an error. */
  teardown(ref: AppRef, signal?: AbortSignal): Promise<void>
  /**
   * The app's containers. The orchestrator snapshots them before deploy; the new build is serving once a container
   * not in the snapshot is running with health `healthy` or `none`, and only then does the HTTP probe count.
   */
  snapshotContainers?(ref: AppRef, signal?: AbortSignal): Promise<ContainerInfo[]>
  /**
   * Called once a build is found unhealthy. `older` means the last healthy build keeps serving, even across a restart;
   * `stopped` means the adapter took the preview down, because a restart would boot the broken build.
   */
  afterUnhealthy?(ref: AppRef, signal?: AbortSignal): Promise<"older" | "stopped">
}

export interface ContainerInfo {
  id: string
  running: boolean
  /** From the container's health check; `none` when it has none. `starting` is not serving yet. */
  health: "healthy" | "unhealthy" | "starting" | "none"
}

export { ArchiveRejectedError, BusyError } from "./errors.ts"

export const MAX_APP_NAME_LENGTH = 63

const INSTANCE = /^[a-z0-9]{6}$/
const APP_SLUG = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/
const NAME = /^pc-([a-z0-9]{6})-([1-9]\d{0,15})-pr([1-9]\d{0,15})-([a-z0-9](?:[a-z0-9-]*[a-z0-9])?)$/

const isId = (n: number): boolean => Number.isSafeInteger(n) && n > 0

/**
 * `pc-<instance>-<repoId>-pr<n>-<app>`: stable across retries, unique per server, repo, PR and app.
 * Throws on anything `parseAppName` would not read back, so every app created can be found by `list`.
 */
export function appName(tag: InstanceTag, key: AppKey): string {
  if (!INSTANCE.test(tag.instance))
    throw new Error(`instance must be 6 chars of [a-z0-9], got ${JSON.stringify(tag.instance)}`)
  if (!isId(key.repoId)) throw new Error(`repoId must be a positive safe integer, got ${key.repoId}`)
  if (!isId(key.pr)) throw new Error(`pr must be a positive safe integer, got ${key.pr}`)
  if (!APP_SLUG.test(key.app)) throw new Error(`app must be a lowercase [a-z0-9-] slug, got ${JSON.stringify(key.app)}`)
  const name = `pc-${tag.instance}-${key.repoId}-pr${key.pr}-${key.app}`
  if (name.length > MAX_APP_NAME_LENGTH) throw new Error(`app name ${name} is longer than ${MAX_APP_NAME_LENGTH} chars`)
  return name
}

/** Reads a name written by `appName`; anything else, including aliases with leading zeros, is foreign. */
export function parseAppName(name: string): (InstanceTag & AppKey) | null {
  if (name.length > MAX_APP_NAME_LENGTH) return null
  const match = NAME.exec(name)
  if (!match) return null
  const [, instance, repoId, pr, app] = match
  const parsed = { instance: instance!, repoId: Number(repoId), pr: Number(pr), app: app! }
  return isId(parsed.repoId) && isId(parsed.pr) ? parsed : null
}
