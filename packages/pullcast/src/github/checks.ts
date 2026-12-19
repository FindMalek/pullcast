import type { GitHubClient } from "./client.ts"
import { codeBlock, linkOrNull, type PreviewStatus, type RepoRef, repoPath, truncateBytes } from "./types.ts"

/** GitHub refuses an `output.summary` over 65535; counted in bytes, the stricter reading. */
export const MAX_SUMMARY_BYTES = 65_535
/** `codeBlock` adds at most two 9-backtick fences, "text" and two newlines; the summary joins it with "\n\n". */
const DETAIL_OVERHEAD_BYTES = 9 + 4 + 1 + 1 + 9 + 2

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
  /** Id returned by an earlier call for the same app and SHA; omitted, an existing run of ours is looked up first. */
  checkRunId?: number
  previewUrl?: string
  logUrl?: string
  detail?: string
}

export function checkRunName(app: string): string {
  return `pullcast / ${app}`
}

async function findCheckRun(client: GitHubClient, input: CheckRunInput): Promise<number | undefined> {
  const name = checkRunName(input.app)
  const query = new URLSearchParams({ check_name: name, app_id: String(client.appId), filter: "latest" })
  const { check_runs } = await client.request<{
    check_runs: { id: number; name: string; app?: { id: number } | null }[]
  }>("GET", `${repoPath(input.repo)}/commits/${encodeURIComponent(input.sha)}/check-runs?${query}`)
  return check_runs.find((run) => run.name === name && String(run.app?.id) === String(client.appId))?.id
}

/** Creates or updates the app's check run and returns its id for the caller to keep. */
export async function upsertCheckRun(client: GitHubClient, input: CheckRunInput): Promise<number> {
  const state = CHECK_STATES[input.status]
  const previewUrl = linkOrNull(input.previewUrl)
  const logUrl = linkOrNull(input.logUrl)
  const head = [
    `**${state.title}**`,
    previewUrl ? `Preview: <${previewUrl}>` : null,
    logUrl ? `Logs: <${logUrl}>` : null,
  ]
    .filter((line) => line !== null)
    .join("\n\n")
  const room = MAX_SUMMARY_BYTES - Buffer.byteLength(head) - DETAIL_OVERHEAD_BYTES
  const detail = input.detail && room > 0 ? truncateBytes(input.detail, room) : ""
  const summary = truncateBytes(detail ? `${head}\n\n${codeBlock(detail)}` : head, MAX_SUMMARY_BYTES)
  const body = {
    name: checkRunName(input.app),
    status: state.conclusion ? "completed" : state.inProgress ? "in_progress" : "queued",
    ...(state.conclusion ? { conclusion: state.conclusion } : {}),
    ...(logUrl ? { details_url: logUrl } : {}),
    output: { title: state.title, summary },
  }
  const base = `${repoPath(input.repo)}/check-runs`
  const checkRunId = input.checkRunId ?? (await findCheckRun(client, input))
  const run =
    checkRunId === undefined
      ? await client.request<{ id: number }>("POST", base, { ...body, head_sha: input.sha })
      : await client.request<{ id: number }>("PATCH", `${base}/${checkRunId}`, body)
  return run.id
}
