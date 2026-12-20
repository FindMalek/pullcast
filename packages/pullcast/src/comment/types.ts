export const APP_STATUSES = [
  "queued",
  "building",
  "ready",
  "hook-failed",
  "failed",
  "unhealthy",
  "canceled",
  "lost",
  "superseded",
  "skipped",
  "torn-down",
] as const

export type AppStatus = (typeof APP_STATUSES)[number]

export const SKIP_REASONS = ["fork", "draft", "bot", "paths", "dependency", "cap", "name"] as const

export type SkipReason = (typeof SKIP_REASONS)[number]

export interface CommentField {
  label: string
  value: string
  secret?: boolean
}

export interface CommentApp {
  name: string
  status: AppStatus
  queuePosition?: number
  skipReason?: SkipReason
  url?: string
  logsUrl?: string
  updatedAt?: string
  fields?: CommentField[]
  /** An app the provider stopped after an unhealthy build, so it serves nothing until a build passes. */
  stopped?: boolean
  /** Plain-text remarks about the build, e.g. source entries left out; display only, never embedded in the state. */
  notes?: string[]
}

export interface CommentState {
  version: 1
  sha?: string
  branch?: string
  apps: CommentApp[]
}

export interface IssueComment {
  id: number
  body?: string | null
  performed_via_github_app?: { id: number } | null
}
