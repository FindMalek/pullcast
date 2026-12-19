import type { GitHubClient } from "../github/client.ts"
import { GitHubNotFoundError } from "../github/errors.ts"
import { ConfigError, type EvaluateOptions, evaluateConfig, LIMITS } from "./evaluate.ts"
import { type PreviewConfig, validateConfig } from "./schema.ts"

export const CONFIG_FILE = "pullcast.config.ts"

export interface ConfigRepo {
  owner: string
  name: string
  installationId: number
}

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
  evaluate?: EvaluateOptions
}): ConfigLoader {
  return {
    async load(repo, sha, signal) {
      if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error(`not a commit sha: ${sha}`)
      const path = `/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}/contents/${CONFIG_FILE}?ref=${sha}`
      let file: ContentsFile | ContentsFile[]
      try {
        file = await options.github(repo.installationId, signal).request<ContentsFile | ContentsFile[]>("GET", path)
      } catch (error) {
        if (error instanceof GitHubNotFoundError) return null
        throw error
      }
      if (Array.isArray(file) || file.type !== "file") throw new ConfigError(`${CONFIG_FILE} is not a file`, "", 1)
      if ((file.size ?? 0) > LIMITS.sourceBytes) throw new ConfigError("config is larger than 256 KB", "", 1)
      if (file.encoding !== "base64" || typeof file.content !== "string")
        throw new ConfigError(`GitHub returned ${CONFIG_FILE} without its content`, "", 1)
      const source = Buffer.from(file.content, "base64").toString("utf8")
      signal.throwIfAborted()
      return validateConfig(await evaluateConfig(source, options.evaluate))
    },
  }
}
