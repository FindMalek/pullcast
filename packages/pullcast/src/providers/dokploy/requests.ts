import { ProviderError } from "../errors.ts"
import type { AppSpec, BuildSpec, EnvVar } from "../types.ts"

/**
 * The railpack version Dokploy v0.31.4 defaults to. Dokploy downloads it at build time (`railpack.com/install.sh` and the
 * `ghcr.io/railwayapp/railpack-frontend` image), so railpack builds need outbound internet; `null` fetches `railpack-vnull` and fails.
 */
export const DEFAULT_RAILPACK_VERSION = "0.15.4"

/** Dokploy appends `-<6 random chars>` to `appName`, and Docker service names stop at 63. */
const APP_NAME_BASE_LENGTH = 63 - 7

const SECOND_NS = 1_000_000_000
/** The path goes into a shell command, so it is kept to characters no shell reads. */
const SHELL_SAFE_PATH = /^\/[A-Za-z0-9._~/-]*$/
const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/
const PACKAGE = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/i

export function appNameBase(name: string): string {
  return name.slice(0, APP_NAME_BASE_LENGTH).replace(/-+$/, "")
}

export function buildTypeBody(applicationId: string, build: BuildSpec, railpackVersion: string) {
  const common = {
    applicationId,
    dockerfile: null as string | null,
    dockerContextPath: null as string | null,
    dockerBuildStage: null,
    herokuVersion: null,
    railpackVersion,
  }
  switch (build.kind) {
    case "dockerfile":
      return {
        ...common,
        buildType: "dockerfile",
        dockerfile: build.dockerfile,
        dockerContextPath: build.context ?? ".",
      }
    case "static":
      return { ...common, buildType: "static", publishDirectory: build.dir, isStaticSpa: false }
    case "railpack":
      return { ...common, buildType: "railpack" }
  }
}

/** Railpack runs the root build and finds no start command in a pnpm workspace unless both are set. */
function railpackEnv(build: BuildSpec): Record<string, EnvVar> {
  if (build.kind !== "railpack") return {}
  if (build.package !== undefined && !PACKAGE.test(build.package))
    throw new ProviderError(`${JSON.stringify(build.package)} is not a package name`)
  const buildCmd = build.buildCmd ?? (build.package && `pnpm --filter ${build.package}... build`)
  const startCmd = build.startCmd ?? (build.package && `pnpm --filter ${build.package} start`)
  return {
    ...(buildCmd ? { RAILPACK_BUILD_CMD: { value: buildCmd, buildArg: false } } : {}),
    ...(startCmd ? { RAILPACK_START_CMD: { value: startCmd, buildArg: false } } : {}),
  }
}

/**
 * Dokploy reads env with dotenv 16: quote so `#`, spaces and `$` survive, and refuse what dotenv can't carry. dotenv
 * reads `\'` and `\`` as escaped quotes, so a value ending in `\` would run into the next line in those forms. Only
 * double quotes expand `\n`, so line breaks need a value with neither `"` nor `\`.
 */
function envLine(key: string, value: string): string {
  if (!ENV_KEY.test(key)) throw new ProviderError(`env name ${JSON.stringify(key)} is not a valid variable name`)
  if (value.includes("${{"))
    throw new ProviderError(`env ${key} contains \`\${{\`, which Dokploy resolves as a reference to another service`)
  if (value.includes("\0")) throw new ProviderError(`env ${key} contains a NUL byte, which Dokploy cannot store`)
  const plain = !value.includes('"') && !value.includes("\\")
  if (/[\r\n]/.test(value)) {
    if (plain) return `${key}="${value.replaceAll("\n", "\\n").replaceAll("\r", "\\r")}"`
    throw new ProviderError(`env ${key} has a line break and a \`"\` or \`\\\`, which dotenv cannot carry together`)
  }
  const endsInBackslash = value.endsWith("\\")
  if (!value.includes("'") && !endsInBackslash) return `${key}='${value}'`
  if (!value.includes("`") && !endsInBackslash) return `${key}=\`${value}\``
  if (plain) return `${key}="${value}"`
  throw new ProviderError(`env ${key} mixes quote characters and backslashes Dokploy's env parser cannot keep`)
}

export function environmentBody(applicationId: string, spec: Pick<AppSpec, "env" | "build">) {
  const env = { ...spec.env, ...railpackEnv(spec.build) }
  const keys = Object.keys(env).sort()
  return {
    applicationId,
    env: keys.map((k) => envLine(k, env[k]!.value)).join("\n"),
    buildArgs: keys
      .filter((k) => env[k]!.buildArg)
      .map((k) => envLine(k, env[k]!.value))
      .join("\n"),
    buildSecrets: null,
    createEnvFile: false,
  }
}

/**
 * The check derived from `health` is off by default: it runs `sh` in the preview image and needs one of wget, curl or
 * node, which shell-less, distroless and `python:*-slim` images lack, so every container would stay unhealthy and Swarm
 * would roll it back. An app's own `healthCheck` command is always sent.
 */
export interface SwarmHealthCheck {
  /** Derive a check from `health`; off leaves the image's own HEALTHCHECK, if any. */
  enabled: boolean
  /** At least the orchestrator's Ready window, or Swarm kills a slow-booting app before Pullcast gives up on it. */
  startPeriodMs: number
}

export const DEFAULT_HEALTH_CHECK: SwarmHealthCheck = { enabled: false, startPeriodMs: 120_000 }

/**
 * With a check, Swarm's start-first update keeps the old container until the new one is healthy and rolls back one that
 * crashes. It runs inside the preview image, so it tries wget, curl, then node. `null` leaves the image's own check.
 */
export function healthCheckSwarm(
  port: number,
  health: string | undefined,
  check: SwarmHealthCheck,
  command?: string | false,
) {
  if (command === false) return null
  if (command !== undefined) {
    if (/[\r\n]/.test(command)) throw new ProviderError("health check command must be one line")
    return { Test: ["CMD-SHELL", command], ...swarmTimings(check) }
  }
  if (!health || !check.enabled) return null
  const path = health.startsWith("/") ? health : `/${health}`
  if (!SHELL_SAFE_PATH.test(path))
    throw new ProviderError(`health path ${JSON.stringify(health)} may only use letters, digits and ._~/-`)
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new ProviderError(`port ${port} is out of range`)
  const url = `http://127.0.0.1:${port}${path}`
  const probe = [
    `wget -q -O /dev/null ${url}`,
    `curl -fsS -o /dev/null ${url}`,
    `node -e "fetch('${url}').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"`,
  ].join(" || ")
  return {
    Test: ["CMD-SHELL", `${probe} || exit 1`],
    ...swarmTimings(check),
  }
}

const swarmTimings = (check: SwarmHealthCheck) => ({
  Interval: 5 * SECOND_NS,
  Timeout: 3 * SECOND_NS,
  StartPeriod: Math.ceil(check.startPeriodMs / 1000) * SECOND_NS,
  Retries: 3,
})

export function updateBody(
  applicationId: string,
  spec: Pick<AppSpec, "memoryMb" | "port" | "health" | "healthCheck">,
  check: SwarmHealthCheck = DEFAULT_HEALTH_CHECK,
) {
  if (!Number.isSafeInteger(spec.memoryMb) || spec.memoryMb <= 0)
    throw new ProviderError(`memoryMb must be a positive integer, got ${spec.memoryMb}`)
  return {
    applicationId,
    memoryLimit: String(spec.memoryMb * 1024 * 1024),
    healthCheckSwarm: healthCheckSwarm(spec.port, spec.health, check, spec.healthCheck),
  }
}

export interface DomainSettings {
  https: boolean
  certificateType: "letsencrypt" | "none" | "custom"
}

export function domainBody(spec: Pick<AppSpec, "host" | "port">, settings: DomainSettings) {
  return {
    host: spec.host,
    path: "/",
    port: spec.port,
    https: settings.https,
    certificateType: settings.certificateType,
    domainType: "application",
  }
}
