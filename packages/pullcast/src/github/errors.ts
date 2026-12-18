export class GitHubError extends Error {
  readonly status: number
  readonly method: string
  readonly path: string

  constructor(status: number, method: string, path: string, message: string) {
    super(`GitHub ${method} ${path} failed with ${status}: ${message}`)
    this.name = "GitHubError"
    this.status = status
    this.method = method
    this.path = path
  }
}

/** 404 or 410: the PR, repo, installation or resource is gone; the orchestrator should stop writing to it. */
export class GitHubNotFoundError extends GitHubError {
  constructor(status: number, method: string, path: string, message: string) {
    super(status, method, path, message)
    this.name = "GitHubNotFoundError"
  }
}

/** 403 that is not a rate limit: the App lacks a permission or the installation is suspended. */
export class GitHubPermissionError extends GitHubError {
  constructor(status: number, method: string, path: string, message: string) {
    super(status, method, path, message)
    this.name = "GitHubPermissionError"
  }
}

export class GitHubRateLimitError extends GitHubError {
  /** Epoch ms after which a retry may succeed. */
  readonly retryAt: number

  constructor(status: number, method: string, path: string, message: string, retryAt: number) {
    super(status, method, path, message)
    this.name = "GitHubRateLimitError"
    this.retryAt = retryAt
  }
}
