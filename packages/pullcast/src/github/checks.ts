import type { GitHubClient } from "./client.ts"
import { type PreviewStatus, type RepoRef, repoPath } from "./types.ts"

type CheckConclusion = "success" | "failure" | "neutral" | "cancelled"

const CHECK_STATES: Record<PreviewStatus, { title: string; conclusion?: CheckConclusion; inProgress?: true }> = {
  queued: { title: "Queued" },
  building: { title: "Building", inProgress: true },
  ready: { title: "Ready", conclusion: "success" },
  "hook-failed": { title: "Ready, hook failed", conclusion: "success" },
  failed: { title: "Failed", conclusion: "failure" },
  unhealthy: { title: "Failed (unhealthy)", conclusion: "failure" },
  canceled: { title: "Canceled", conclusion: "cancelled" },
  lost: { title: "Lost", conclusion: "failure" },
  superseded: { title: "Superseded", conclusion: "neutral" },
  skipped: { title: "Skipped", conclusion: "neutral" },
  "torn-down": { title: "Torn down", conclusion: "neutral" },
}

export interface CheckRunInput {
  repo: RepoRef
  sha: string
  app: string
  status: PreviewStatus
  /** Id returned by an earlier call for the same app and SHA; omit to create the check run. */
  checkRunId?: number
  previewUrl?: string
  logUrl?: string
  detail?: string
}

export function checkRunName(app: string): string {
  return `pullcast / ${app}`
}

/** Creates or updates the app's check run and returns its id for the caller to keep. */
export async function upsertCheckRun(client: GitHubClient, input: CheckRunInput): Promise<number> {
  const state = CHECK_STATES[input.status]
  const summary = [
    `**${state.title}**`,
    input.previewUrl ? `Preview: ${input.previewUrl}` : null,
    input.logUrl ? `Logs: ${input.logUrl}` : null,
    input.detail ?? null,
  ]
    .filter((line) => line !== null)
    .join("\n\n")
  const body = {
    name: checkRunName(input.app),
    status: state.conclusion ? "completed" : state.inProgress ? "in_progress" : "queued",
    ...(state.conclusion ? { conclusion: state.conclusion } : {}),
    ...(input.logUrl ? { details_url: input.logUrl } : {}),
    output: { title: state.title, summary },
  }
  const base = `${repoPath(input.repo)}/check-runs`
  const run =
    input.checkRunId === undefined
      ? await client.request<{ id: number }>("POST", base, { ...body, head_sha: input.sha })
      : await client.request<{ id: number }>("PATCH", `${base}/${input.checkRunId}`, body)
  return run.id
}
