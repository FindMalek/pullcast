export const ACTION_RESULTS_PATH = "/api/action/results"
export const ACTION_PREVIEW_PATH = "/api/action/preview"
export const ACTION_CONTRACT_VERSION = 1

export const LIMITS = {
  bodyBytes: 12 * 1024 * 1024,
  apps: 50,
  appName: 63,
  fieldsPerApp: 20,
  fieldLabel: 60,
  fieldValue: 200,
  pluginsPerApp: 10,
  pluginName: 32,
  itemsPerPlugin: 10,
  itemLabel: 100,
  itemText: 200,
  itemPath: 200,
  imageBytes: 2 * 1024 * 1024,
  imageBytesTotal: 8 * 1024 * 1024,
  imagesPerRequest: 20,
  repoFullName: 140,
} as const

export const IMAGE_CONTENT_TYPES = ["image/png", "image/jpeg", "image/webp"] as const
export type ImageContentType = (typeof IMAGE_CONTENT_TYPES)[number]

export interface ActionRepo {
  id: number
  fullName: string
}

export interface ActionField {
  label: string
  value: string
  secret?: boolean
}

export interface ActionImage {
  contentType: ImageContentType
  base64: string
}

export interface ActionPluginItem {
  label: string
  path?: string
  text?: string
  image?: ActionImage
}

export interface ActionPluginOutput {
  plugin: string
  items: ActionPluginItem[]
}

export interface ActionAppResult {
  fields: ActionField[]
  plugins: ActionPluginOutput[]
}

export interface ActionResultsRequest {
  version: typeof ACTION_CONTRACT_VERSION
  repo: ActionRepo
  pr: number
  sha: string
  apps: Record<string, ActionAppResult>
}

export interface ActionResultsAccepted {
  accepted: true
  apps: string[]
}

export type ActionAppStatus = "queued" | "building" | "ready" | "failed" | "superseded" | "skipped" | "torn-down"

export interface ActionPreviewResponse {
  pr: number
  sha: string
  apps: Record<string, { status: ActionAppStatus; url: string | null }>
}

export type ActionErrorCode =
  | "invalid_request"
  | "payload_too_large"
  | "invalid_token"
  | "token_expired"
  | "replayed_token"
  | "keys_unavailable"
  | "unavailable"
  | "claims_mismatch"
  | "repo_not_installed"
  | "preview_not_found"
  | "stale_sha"

export interface ActionErrorResponse {
  error: ActionErrorCode
  message: string
}

export const ACTION_ERROR_STATUS: Record<ActionErrorCode, number> = {
  invalid_request: 422,
  payload_too_large: 413,
  invalid_token: 401,
  token_expired: 401,
  replayed_token: 401,
  keys_unavailable: 503,
  unavailable: 503,
  claims_mismatch: 403,
  repo_not_installed: 403,
  preview_not_found: 404,
  stale_sha: 409,
}

export class ActionContractError extends Error {
  readonly code: ActionErrorCode

  constructor(code: ActionErrorCode, message: string) {
    super(message)
    this.name = "ActionContractError"
    this.code = code
  }

  get status(): number {
    return ACTION_ERROR_STATUS[this.code]
  }

  toResponse(): ActionErrorResponse {
    return { error: this.code, message: this.message }
  }
}
