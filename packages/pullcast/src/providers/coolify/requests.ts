import { ProviderError } from "../errors.ts"
import type { AppSpec, EnvVar } from "../types.ts"

/**
 * Coolify stores `name` as given (validation: 3 to 255 chars of letters, digits, spaces and `-_.@/&()#,:+`) and adds
 * no suffix. Docker names come from the app's 24-char uuid instead: `<uuid>-<YYYYMMDDTHHMMSS>` (40 chars), so Pullcast's
 * 63-char cap on its own names is stricter than anything Coolify needs. Source: `ValidationPatterns::nameRules`,
 * `new_public_id()`, `generateApplicationContainerName()` (Coolify v4.7.12).
 */
export const COOLIFY_NAME_MAX = 255
export const COOLIFY_CONTAINER_NAME_LENGTH = 24 + 1 + 15

const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/
/** Coolify swaps `{{team.X}}`-style references for shared variables in every value, literal or not. */
const SHARED_REFERENCE = /{{\s*\w+\.[^{}\s]+\s*}}/
const PATH = /^[a-zA-Z0-9._\-/~@+]+$/
const SHA = /^[0-9a-z]{40}$/
const REPOSITORY = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/

/**
 * Coolify trims edge line breaks unless a line break is left inside (`withoutEdgeLineBreaks`), so a multi-line value
 * such as a PEM key keeps its trailing newline. Literal and multiline values reach the runtime `.env` and the
 * build-time env file through the same escaping (Coolify v4.7.12, `EnvironmentVariable`, `HasSecretManager`).
 */
const multiline = (value: string): boolean => value.replace(/^\n+|\n+$/g, "").includes("\n")

/** Refuses what Coolify would change or reject, before anything is written. */
export function checkEnv(env: Record<string, EnvVar>): void {
  for (const [key, { value }] of Object.entries(env)) {
    if (!ENV_KEY.test(key) || key.length > 255) throw new ProviderError(`env key ${JSON.stringify(key)} is not valid`)
    if (typeof value !== "string") throw new ProviderError(`env ${key} must be a string`)
    if (/[\0\r]/.test(value)) throw new ProviderError(`env ${key}: Coolify needs values without NUL or CR`)
    if (/^\n|\n$/.test(value) && !multiline(value)) {
      throw new ProviderError(`env ${key}: Coolify trims line breaks from the edges of a single-line value`)
    }
    if (SHARED_REFERENCE.test(value)) {
      throw new ProviderError(`env ${key}: Coolify would replace the {{...}} reference with a shared variable`)
    }
  }
}

export function checkSha(sha: string): void {
  if (!SHA.test(sha)) throw new ProviderError(`commit must be a full 40-char sha, got ${JSON.stringify(sha)}`)
}

const dir = (path: string): string => {
  const clean = path.replace(/^\.?\/+/, "").replace(/\/+$/, "")
  if (clean.split("/").includes("..") || (clean && !PATH.test(clean))) {
    throw new ProviderError(`path ${JSON.stringify(path)} is not one Coolify accepts`)
  }
  return clean === "." ? "" : clean
}

/** Build fields. A Dockerfile path is relative to `base_directory`, which is also the build context. */
export function buildFields(spec: AppSpec): Record<string, unknown> {
  const build = spec.build
  if (build.kind === "dockerfile") {
    const context = dir(build.context ?? "")
    const file = dir(build.dockerfile)
    if (context && !file.startsWith(`${context}/`)) {
      throw new ProviderError(`the Dockerfile ${build.dockerfile} must sit inside its context ${build.context}`)
    }
    return {
      build_pack: "dockerfile",
      base_directory: `/${context}`,
      dockerfile_location: `/${context ? file.slice(context.length + 1) : file}`,
      ports_exposes: String(spec.port),
    }
  }
  if (build.kind === "static") {
    // The static build pack serves base_directory with nginx on port 80.
    return { build_pack: "static", base_directory: `/${dir(build.dir)}`, ports_exposes: "80" }
  }
  if (build.package !== undefined) {
    throw new ProviderError("railpack builds scoped to a workspace package are not supported on Coolify yet")
  }
  return { build_pack: "railpack", base_directory: "/", ports_exposes: String(spec.port) }
}

export interface AppTarget {
  projectUuid: string
  serverUuid: string
  environmentName: string
  destinationUuid?: string
  githubAppUuid: string
  scheme: "http" | "https"
}

/** Fields both create and update take. */
export function appFields(spec: AppSpec, name: string, target: AppTarget): Record<string, unknown> {
  const git = spec.git
  if (!git || !REPOSITORY.test(git.repository) || !git.branch) {
    throw new ProviderError("Coolify builds from git: the spec needs git.repository (owner/name) and git.branch")
  }
  const fields: Record<string, unknown> = {
    name,
    github_app_uuid: target.githubAppUuid,
    git_repository: git.repository,
    git_branch: git.branch,
    ...buildFields(spec),
    domains: `${target.scheme}://${spec.host}`,
    limits_memory: `${spec.memoryMb}m`,
    // Pullcast probes the app itself; Coolify's check needs curl or wget in the image.
    health_check_enabled: false,
    is_http_basic_auth_enabled: spec.protect !== undefined,
    // A shallow clone fetches the commit by sha, so a PR head that is on no branch of the repo still builds.
    is_git_shallow_clone_enabled: true,
    is_auto_cancel_queued_deployments_enabled: false,
    is_auto_cancel_building_deployments_enabled: false,
  }
  if (spec.protect) {
    if (Buffer.byteLength(spec.protect.password) > 72) {
      throw new ProviderError("basic auth passwords over 72 bytes are cut by bcrypt; Coolify refuses them")
    }
    fields.http_basic_auth_username = spec.protect.username
    fields.http_basic_auth_password = spec.protect.password
  }
  return fields
}

export function createBody(spec: AppSpec, name: string, target: AppTarget): Record<string, unknown> {
  return {
    ...appFields(spec, name, target),
    project_uuid: target.projectUuid,
    server_uuid: target.serverUuid,
    environment_name: target.environmentName,
    ...(target.destinationUuid ? { destination_uuid: target.destinationUuid } : {}),
    instant_deploy: false,
    autogenerate_domain: false,
    is_auto_deploy_enabled: false,
    is_preview_deployments_enabled: false,
  }
}

export function envBody(env: Record<string, EnvVar>): { data: Record<string, unknown>[] } {
  return {
    data: Object.entries(env).map(([key, { value, buildArg }]) => ({
      key,
      value,
      is_preview: false,
      is_literal: true,
      is_multiline: multiline(value),
      is_runtime: true,
      is_buildtime: buildArg,
    })),
  }
}
