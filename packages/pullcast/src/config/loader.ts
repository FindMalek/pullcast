import type { GitHubClient } from "../github/client.ts"
import { type GitHubError, GitHubNotFoundError } from "../github/errors.ts"
import {
  type ConfigBusyError,
  ConfigError,
  type EvaluateOptions,
  evaluateConfig,
  evaluateTimeouts,
  LIMITS,
} from "./evaluate.ts"
import { type ConfigSchemaError, type PreviewConfig, validateConfig } from "./schema.ts"

export const CONFIG_FILE = "pullcast.config.ts"

export interface ConfigRepo {
  owner: string
  name: string
  installationId: number
}

/**
 * GitHub answered 404 or 410 for something other than a missing config file, such as "No commit found for the ref"
 * on a sha it hasn't indexed yet. Unlike a missing file this is no reason to drop a preview; retry later.
 */
export class ConfigFetchError extends Error {
  constructor(cause: GitHubNotFoundError) {
    super(`could not read ${CONFIG_FILE}: ${cause.message}`, { cause })
    this.name = "ConfigFetchError"
  }
}

/** Everything `ConfigLoader.load` throws on purpose. */
export type ConfigLoadError = ConfigError | ConfigBusyError | ConfigSchemaError | ConfigFetchError | GitHubError

/** Reads, evaluates and validates the config at `sha`; null when the repo has none, so the PR gets no preview. */
export interface ConfigLoader {
  load(repo: ConfigRepo, sha: string, signal: AbortSignal): Promise<PreviewConfig | null>
}

interface ContentsFile {
  type?: string
  encoding?: string
  size?: number
  content?: string
}

export function createConfigLoader(options: {
  github: (installationId: number, signal: AbortSignal) => GitHubClient
  evaluate?: Omit<EvaluateOptions, "signal">
}): ConfigLoader {
  // A bad timeout is a setup mistake: fail at startup, not on the first pull request.
  evaluateTimeouts(options.evaluate ?? {})
  return {
    async load(repo, sha, signal) {
      if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error(`not a commit sha: ${sha}`)
      const path = `/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}/contents/${CONFIG_FILE}?ref=${sha}`
      let file: ContentsFile | ContentsFile[]
      try {
        file = await options.github(repo.installationId, signal).request<ContentsFile | ContentsFile[]>("GET", path)
      } catch (error) {
        if (!(error instanceof GitHubNotFoundError) || error.method !== "GET" || error.path !== path) throw error
        if (error.status === 404 && error.apiMessage === "Not Found") return null
        throw new ConfigFetchError(error)
      }
      if (Array.isArray(file) || file.type !== "file") throw new ConfigError(`${CONFIG_FILE} is not a file`, "", 1)
      if ((file.size ?? 0) > LIMITS.sourceBytes) throw new ConfigError("config is larger than 256 KB", "", 1)
      if (file.encoding !== "base64" || typeof file.content !== "string")
        throw new ConfigError(`GitHub returned ${CONFIG_FILE} without its content`, "", 1)
      const source = Buffer.from(file.content, "base64").toString("utf8")
      signal.throwIfAborted()
      return validateConfig(await evaluateConfig(source, { ...options.evaluate, signal }))
    },
  }
}
