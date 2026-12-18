import type { GitHubClient } from "./client.ts"
import { GitHubError } from "./errors.ts"
import { environmentName, linkOrNull, type PreviewStatus, type RepoRef, repoPath, truncate } from "./types.ts"

type DeploymentState = "queued" | "in_progress" | "success" | "failure" | "error" | "inactive"

const DEPLOYMENT_STATES: Record<PreviewStatus, DeploymentState> = {
  queued: "queued",
  building: "in_progress",
  ready: "success",
  "hook-failed": "success",
  failed: "failure",
  unhealthy: "failure",
  canceled: "error",
  lost: "error",
  superseded: "inactive",
  skipped: "inactive",
  "torn-down": "inactive",
}

export interface CreateDeploymentInput {
  repo: RepoRef
  sha: string
  app: string
}

/** Returns this App's existing deployment for the SHA and app, or creates one, so a retried job never duplicates it. */
export async function createDeployment(client: GitHubClient, input: CreateDeploymentInput): Promise<number> {
  const path = `${repoPath(input.repo)}/deployments`
  const query = new URLSearchParams({ sha: input.sha, environment: environmentName(input.app) })
  const existing = await client.request<{ id: number; performed_via_github_app?: { id: number } | null }[]>(
    "GET",
    `${path}?${query}`,
  )
  const ours = existing.find((deployment) => String(deployment.performed_via_github_app?.id) === String(client.appId))
  if (ours) return ours.id
  const deployment = await client.request<{ id?: number; message?: string }>("POST", path, {
    ref: input.sha,
    environment: environmentName(input.app),
    transient_environment: true,
    production_environment: false,
    auto_merge: false,
    required_contexts: [],
  })
  if (typeof deployment.id !== "number") {
    throw new GitHubError(202, "POST", path, deployment.message ?? "deployment was not created")
  }
  return deployment.id
}

export interface DeploymentStatusInput {
  repo: RepoRef
  deploymentId: number
  status: PreviewStatus
  environmentUrl?: string
  logUrl?: string
  description?: string
}

/** Statuses never retire older deployments (`auto_inactive: false`); teardown passes `torn-down` for `inactive`. */
export async function setDeploymentStatus(client: GitHubClient, input: DeploymentStatusInput): Promise<void> {
  const environmentUrl = linkOrNull(input.environmentUrl)
  const logUrl = linkOrNull(input.logUrl)
  await client.request("POST", `${repoPath(input.repo)}/deployments/${input.deploymentId}/statuses`, {
    state: DEPLOYMENT_STATES[input.status],
    auto_inactive: false,
    ...(environmentUrl ? { environment_url: environmentUrl } : {}),
    ...(logUrl ? { log_url: logUrl } : {}),
    ...(input.description ? { description: truncate(input.description, 140) } : {}),
  })
}
