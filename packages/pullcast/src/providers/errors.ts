export class ProviderError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = new.target.name
  }
}

/** The app or deployment does not exist on the provider. */
export class NotFoundError extends ProviderError {}

export class RateLimitedError extends ProviderError {
  readonly retryAfterMs: number | undefined

  constructor(message: string, retryAfterMs?: number, options?: ErrorOptions) {
    super(message, options)
    this.retryAfterMs = retryAfterMs
  }
}

/** Dokploy buffers the whole upload, so archives above the limit are refused before upload. */
export class ArchiveTooLargeError extends ProviderError {
  readonly bytes: number
  readonly limit: number

  constructor(bytes: number, limit: number) {
    super(`archive is ${bytes} bytes, the provider accepts at most ${limit}`)
    this.bytes = bytes
    this.limit = limit
  }
}

/** The app already has a build queued or running; retry once it settles. */
export class BusyError extends ProviderError {}

/**
 * The provider can never build this spec as given, such as a git branch name it refuses; the app fails with this
 * message instead of retrying.
 */
export class SpecRejectedError extends ProviderError {}

/** The provider refused the archive's contents, such as symlink entries. */
export class ArchiveRejectedError extends ProviderError {}

/** Another app on the provider already serves the host; Traefik would split traffic between them. */
export class HostConflictError extends ProviderError {
  readonly host: string

  constructor(host: string, owner: string) {
    super(`host ${host} is already used by ${owner}`)
    this.host = host
  }
}
