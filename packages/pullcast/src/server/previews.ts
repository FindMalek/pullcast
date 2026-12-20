import type { DatabaseSync } from "node:sqlite"
import { ConfigError, createConfigLoader, type PreviewConfig as SchemaConfig } from "../config/index.ts"
import { createGitHubApp, type GitHubApp } from "../github/index.ts"
import { createOrchestrator, SpecError } from "../orchestrator/index.ts"
import type {
  AppConfig,
  ConfigLoader,
  Connection,
  OrchestratorOptions,
  PreviewConfig,
  SourceFetcher,
} from "../orchestrator/types.ts"
import { DokployClient, type DokployOptions, DokployProvider, type ProviderAdapter } from "../providers/index.ts"
import { readProvider } from "./admin.ts"
import type { JobStore } from "./jobs.ts"
import type { Logger } from "./log.ts"
import type { JobHandler } from "./runner.ts"
import type { SecretStore } from "./secrets.ts"
import { isRepoAllowed, readSettings, repoSecret } from "./settings.ts"
import { instanceId, readAppConfig } from "./setup.ts"

/** Orchestrator options a caller may set or replace: test fakes, and #97's `logs`. */
export type PreviewOverrides = Partial<
  Omit<OrchestratorOptions, "db" | "jobs" | "log" | "instance" | "github" | "config" | "connection">
>

export interface PreviewServiceOptions {
  db: DatabaseSync
  jobs: JobStore
  log: Logger
  secrets: SecretStore
  env: NodeJS.ProcessEnv
  /** For GitHub and Dokploy calls. */
  fetch?: typeof fetch
  /** Extra Dokploy adapter options, e.g. a shorter poll in tests. */
  dokploy?: Partial<DokployOptions>
  orchestrator?: PreviewOverrides
}

export interface PreviewService {
  handler: JobHandler
  /** The adapter behind a connection name once it is set up, e.g. for streaming build logs. */
  adapter(connection: string): ProviderAdapter | undefined
}

interface DokployProject {
  projectId: string
  name: string
  environments?: { environmentId: string; isDefault?: boolean }[]
}

// The repo source fetcher (#78) replaces this once it lands on the orchestrator branch.
const noSource: SourceFetcher = {
  async fetch() {
    throw new SpecError("this server cannot fetch repo sources yet")
  },
}

/** The orchestrator's view of a validated `pullcast.config.ts`; what it does not run yet is dropped. */
export function orchestratorConfig(config: SchemaConfig): PreviewConfig {
  const apps: Record<string, AppConfig> = {}
  for (const [name, app] of Object.entries(config.apps)) {
    if (app.build.kind === "railpack")
      throw new ConfigError("railpack builds are not supported yet", `apps.${name}.build`, 1)
    // Dropping it would put a private repo's preview on the open internet.
    if (app.protect) throw new ConfigError("protect (basic auth) is not supported yet", `apps.${name}.protect`, 1)
    const env: AppConfig["env"] = {}
    for (const [key, value] of Object.entries(app.env)) {
      env[key] = value.kind === "plain" ? value.template : { secret: value.name, buildArg: value.buildArg }
    }
    apps[name] = {
      build:
        app.build.kind === "static"
          ? { static: app.build.dir }
          : { dockerfile: app.build.dockerfile, ...(app.build.context ? { context: app.build.context } : {}) },
      port: app.port,
      ...(app.health === undefined ? {} : { health: app.health }),
      memory: `${app.memoryMb}m`,
      env,
      dependsOn: app.dependsOn,
    }
  }
  return { provider: config.provider, skip: config.skip, apps }
}

const HOSTNAME = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/
const CONNECTION_NAME = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/

/** The preview env vars, checked at startup so a typo fails the boot instead of every PR. */
export function previewEnv(env: NodeJS.ProcessEnv): { connection: string; domain?: string; serverId?: string } {
  const connection = env.PULLCAST_CONNECTION || "dokploy"
  if (!CONNECTION_NAME.test(connection)) {
    throw new Error(`PULLCAST_CONNECTION must be a lowercase name like dokploy, got ${JSON.stringify(connection)}`)
  }
  const domain = env.PULLCAST_PREVIEW_DOMAIN?.toLowerCase() || undefined
  if (domain !== undefined && !HOSTNAME.test(domain)) {
    throw new Error(
      `PULLCAST_PREVIEW_DOMAIN must be a bare hostname like preview.example.com (no scheme, wildcard, port or slash), got ${JSON.stringify(env.PULLCAST_PREVIEW_DOMAIN)}`,
    )
  }
  const serverId = env.PULLCAST_DOKPLOY_SERVER_ID || undefined
  return { connection, ...(domain ? { domain } : {}), ...(serverId ? { serverId } : {}) }
}

/** The instance's own Dokploy project, created on first use, and its default environment. */
async function dokployProject(client: DokployClient, name: string, signal: AbortSignal) {
  const find = async () => (await client.get<DokployProject[]>("project.all", {}, signal)).find((p) => p.name === name)
  let project = await find()
  if (!project) {
    await client.post("project.create", { name, description: "Pullcast previews" }, signal)
    project = await find()
  }
  const environment = project?.environments?.find((e) => e.isDefault) ?? project?.environments?.[0]
  if (!project || !environment) throw new Error(`Dokploy project ${name} has no environment`)
  return { projectId: project.projectId, environmentId: environment.environmentId }
}

/**
 * Wires the orchestrator to what setup and /admin stored: the GitHub App and the Dokploy connection. Both are read
 * again on every job, so a change in /admin takes effect without a restart.
 */
export function createPreviewService(options: PreviewServiceOptions): PreviewService {
  const { secrets, env, log } = options
  const doFetch = options.fetch ?? fetch
  const fromEnv = previewEnv(env)
  const connectionName = fromEnv.connection
  // What /admin saved wins over the env, read per job like the Dokploy key.
  const target = () => {
    const settings = readSettings(secrets)
    return { domain: settings.domain ?? fromEnv.domain, serverId: settings.serverId ?? fromEnv.serverId }
  }

  let github: { key: string; app: GitHubApp } | undefined
  function githubApp(): GitHubApp {
    const config = readAppConfig(secrets)
    if (!config) throw new Error("the GitHub App is not set up yet; finish /setup")
    const key = `${config.id}\n${config.privateKey}`
    if (github?.key !== key) {
      github = { key, app: createGitHubApp({ appId: config.id, privateKey: config.privateKey, fetch: doFetch }) }
    }
    return github.app
  }
  const client: OrchestratorOptions["github"] = (installationId, signal) =>
    githubApp().installation(installationId, signal)

  let dokploy: { key: string; adapter: DokployProvider } | undefined
  /**
   * Follows what /admin stored. A failure (Dokploy down, a mistyped key) never fails the job: the last good adapter
   * keeps serving, or the connection stays unset and the orchestrator holds and retries.
   */
  async function refreshDokploy(signal: AbortSignal): Promise<void> {
    const { url, apiKey } = readProvider(secrets)
    const { domain, serverId } = target()
    if (!url || !apiKey || !domain) return
    const key = [url, apiKey, serverId ?? ""].join("\n")
    if (dokploy?.key === key) return
    const base = { url, apiKey, fetch: doFetch, ...(serverId ? { serverId } : {}), ...options.dokploy }
    try {
      const project = await dokployProject(new DokployClient(base), `pullcast-${instance}`, signal)
      dokploy = { key, adapter: new DokployProvider({ ...base, ...project }) }
      log.info("dokploy connection ready", { url, projectId: project.projectId })
    } catch (error) {
      if (signal.aborted) throw error
      log.warn(dokploy ? "dokploy connection not updated; keeping the last one" : "dokploy connection not ready", {
        url,
        error: String(error),
      })
    }
  }

  function adapter(name: string): ProviderAdapter | undefined {
    return name === connectionName && target().domain ? dokploy?.adapter : undefined
  }

  const instance = instanceId(secrets)
  const loader = createConfigLoader({ github: client })
  const config: ConfigLoader = {
    async load(repo, sha, signal) {
      try {
        const loaded = await loader.load(repo, sha, signal)
        return loaded && orchestratorConfig(loaded)
      } catch (error) {
        // Retrying a config the repo got wrong changes nothing; the PR is told instead.
        if (error instanceof ConfigError) throw new SpecError(error.message)
        throw error
      }
    },
  }
  const orchestrator = createOrchestrator({
    db: options.db,
    jobs: options.jobs,
    log,
    instance,
    github: client,
    config,
    source: noSource,
    connection: (name): Connection | undefined => {
      const found = adapter(name)
      const { domain } = target()
      return found && domain ? { adapter: found, domain } : undefined
    },
    // Checked again when each job runs: a repo taken off the list after its webhook was queued builds nothing.
    allowConnection: (_name, repo) => isRepoAllowed(readSettings(secrets).allow, repo),
    secret: (repoId, name) => repoSecret(secrets, repoId, name),
    ...options.orchestrator,
  })

  return {
    async handler(job, signal) {
      await refreshDokploy(signal)
      return orchestrator.handler(job, signal)
    },
    adapter,
  }
}
