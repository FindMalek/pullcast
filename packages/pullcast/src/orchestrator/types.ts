import type { DatabaseSync } from "node:sqlite"
import type { FieldConfig, HookConfig } from "../config/schema.ts"
import type { GitHubClient } from "../github/index.ts"
import type { ProbeHealthOptions, ProbeResult, SafeFetchOptions, SafeFetchResponse } from "../net/safe-fetch.ts"
import type { ProviderAdapter } from "../providers/index.ts"
import type { JobStore } from "../server/jobs.ts"
import type { Logger } from "../server/log.ts"

export interface DiscoveredRepo {
  id: number
  ownerId: number
  owner: string
  name: string
}

export interface RepoCoords {
  id: number
  owner: string
  name: string
  installationId: number
}

export type EnvValue = string | { secret: string; buildArg?: boolean }

export interface AppConfig {
  build: { dockerfile: string; context?: string } | { static: string }
  port: number
  health?: string
  memory?: string
  env?: Record<string, EnvValue>
  dependsOn?: string[]
  /** Run after the app is Ready; `beforeTeardown` is not run yet. */
  hooks?: { afterDeploy?: HookConfig }
  /** Static fields are filled in at Ready; function fields are the GitHub Action's. */
  fields?: FieldConfig[]
}

/** The validated data of `pullcast.config.ts`; functions are already dropped by the evaluator. */
export interface PreviewConfig {
  provider: string
  skip?: { drafts?: boolean; bots?: boolean; paths?: string[] }
  apps: Record<string, AppConfig>
}

/**
 * Reads and evaluates the config at `sha`; null only when the repo has no config, so the PR gets no preview and its
 * apps are torn down. A failed read must throw, never return null.
 */
export interface ConfigLoader {
  load(repo: RepoCoords, sha: string, signal: AbortSignal): Promise<PreviewConfig | null>
}

/** A zip of the repo at `sha`, symlinks resolved, ready for `ProviderAdapter.deploy`. */
export interface SourceFetcher {
  fetch(repo: RepoCoords, sha: string, signal: AbortSignal): Promise<Uint8Array>
}

/** A provider connection set up by the operator. One connection is one provider server and one build queue. */
export interface Connection {
  adapter: ProviderAdapter
  /** Wildcard domain previews live under, e.g. `preview.example.com`. */
  domain: string
  /** Live preview apps the server may hold; spec default 20. */
  maxLiveApps?: number
}

export interface OrchestratorOptions {
  db: DatabaseSync
  jobs: JobStore
  log: Logger
  /** 6-char id minted at setup; part of every provider app name. */
  instance: string
  github: (installationId: number, signal: AbortSignal) => GitHubClient
  config: ConfigLoader
  source: SourceFetcher
  connection: (name: string) => Connection | undefined
  /** The operator's allowlist; defaults to allowing every repo. */
  allowConnection?: (name: string, repo: RepoCoords) => boolean
  secret?: (repoId: number, name: string) => string | undefined
  probe?: (options: ProbeHealthOptions) => Promise<ProbeResult>
  /** Extra options for every health probe (allowed private ranges, resolver). */
  probeOptions?: Partial<ProbeHealthOptions>
  /** Sends `afterDeploy` requests; its allowed ranges and resolver come from `probeOptions`. */
  hookFetch?: (request: SafeFetchOptions) => Promise<SafeFetchResponse>
  now?: () => number
  pollMs?: number
  /**
   * How often open PRs are compared with GitHub, so a push whose webhook job failed for good still builds; 0 turns
   * it off. Each run reads at most `reconcileBatch` PRs, picking up where the last run stopped.
   */
  reconcileMs?: number
  reconcileBatch?: number
  /**
   * Lets the reconcile recover open PRs whose delivery was lost (a first `opened`, a `reopened`): each run lists the
   * open PRs of allowed repos of these installations. It does not backfill: only PRs updated within
   * `discoverWindowMs` are picked up, older ones get a preview on their next push. Without it only stored open PRs
   * are reconciled.
   */
  discover?: {
    installations: (signal: AbortSignal) => Promise<number[]>
    /** Matched by ids, which a rename or transfer keeps, never by name alone. */
    allowed: (repo: DiscoveredRepo) => boolean
  }
  /** How recent a PR's last update must be for discovery to pick it up; default 24 hours. */
  discoverWindowMs?: number
  /** Repos whose open PRs one reconcile run lists; a cursor carries on from there on the next run. Default 20. */
  discoverRepos?: number
  commentDebounceMs?: number
  /** A submitted build with no provider trace for this long is `lost`; spec minimum 30 min. */
  lostAfterMs?: number
  /** A build running this long is flagged in the log; it keeps running. */
  stuckAfterMs?: number
}
