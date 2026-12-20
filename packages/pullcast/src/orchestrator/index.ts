import { matchesGlob } from "node:path"
import { type AppStatus, type CommentApp, findStickyComment, MAX_APPS, renderComment } from "../comment/index.ts"
import {
  createDeployment,
  type GitHubClient,
  GitHubNotFoundError,
  type IssueComment,
  type PreviewStatus,
  type RepoRef,
  setDeploymentStatus,
  upsertCheckRun,
  upsertComment,
} from "../github/index.ts"
import { probeHealth } from "../net/safe-fetch.ts"
import {
  type AppRef,
  ArchiveTooLargeError,
  appName,
  canTeardown,
  type DeployRef,
  type DeployStatus,
  HostConflictError,
  type ProviderAdapter,
  TERMINAL_STATES,
} from "../providers/index.ts"
import { transaction } from "../server/db.ts"
import type { Job } from "../server/jobs.ts"
import type { JobHandler } from "../server/runner.ts"
import { PayloadError, type PullRequestView, readEvent, readPullRequest } from "./events.ts"
import { appSpec, previewHost, SpecError } from "./spec.ts"
import { type AppRow, createStore, type Flight, type OutboxRow, type PrRow } from "./store.ts"
import type { AppConfig, Connection, OrchestratorOptions, PreviewConfig, RepoCoords } from "./types.ts"

export { PayloadError, type PullRequestView, readEvent } from "./events.ts"
export { previewHost, SpecError } from "./spec.ts"
export type * from "./types.ts"

export const TICK_JOB = "orchestrator.tick"
export const SYNC_JOB = "orchestrator.sync"

const APP_NAME = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/
const MAX_FAILURES = 5
const SYNC_RETRY_MS = 30_000
const WRITE_PERMISSIONS = new Set(["admin", "maintain", "write"])
const FORK_WARNING = "approved fork commit: it builds with the base config's env and secrets"

type SkipReason = NonNullable<AppRow["skip_reason"]>
type Container =
  string | { id: string; running: boolean; healthy?: boolean; health?: "healthy" | "unhealthy" | "starting" | "none" }

export interface Orchestrator {
  handler: JobHandler
  /** Schedules work left from a previous run: in-flight builds, queued apps, teardowns, unsent GitHub writes. */
  resume(): void
}

/** Only a queued build may be dropped: a running one always finishes. */
function cancelsQueued(adapter: ProviderAdapter): boolean {
  const caps = adapter.capabilities as { cancel?: boolean; cancelQueued?: boolean }
  return adapter.cancel !== undefined && (caps.cancelQueued ?? caps.cancel ?? false)
}

/**
 * The build serves once a container that was not there before deploy is running and not unhealthy; with a
 * healthcheck it must have passed it (`starting` does not count).
 */
function newContainerUp(current: readonly Container[], before: readonly string[]): boolean {
  return current.some((c) => {
    if (typeof c === "string") return !before.includes(c)
    if (before.includes(c.id) || !c.running) return false
    if (c.health !== undefined) return c.health === "healthy" || c.health === "none"
    return c.healthy !== false
  })
}

/** The provider refused the upload because a build of the app is still queued or running: nothing was sent. */
const isBusy = (error: unknown): boolean => error instanceof Error && error.name === "BusyError"

/** The commit an app waits to build, when no build of it was submitted yet. */
const unsubmitted = (row: AppRow): string | null =>
  row.teardown === 0 && row.target_sha !== null && row.target_sha !== row.flight?.sha ? row.target_sha : null

const containerId = (c: Container): string => (typeof c === "string" ? c : c.id)

export function createOrchestrator(options: OrchestratorOptions): Orchestrator {
  const { db, jobs, log } = options
  const now = options.now ?? Date.now
  const pollMs = options.pollMs ?? 5_000
  const debounceMs = options.commentDebounceMs ?? 2_000
  const lostAfterMs = options.lostAfterMs ?? 30 * 60_000
  const stuckAfterMs = options.stuckAfterMs ?? 60 * 60_000
  const probe = options.probe ?? probeHealth
  const store = createStore(db, now)
  const tag = { instance: options.instance }

  function schedule(key: string, kind: string, payload: unknown, at: number): void {
    const existing = store.timer(key)
    if (existing !== undefined && jobs.runNoLaterThan(existing, at)) return
    store.setTimer(key, jobs.enqueue(kind, payload, at))
  }
  const tickSoon = (connection: string, delay = 0) =>
    schedule(`tick:${connection}`, TICK_JOB, { connection }, now() + delay)
  const syncSoon = (repoId: number, pr: number) =>
    schedule(`sync:${repoId}:${pr}`, SYNC_JOB, { repoId, pr }, now() + debounceMs)

  const coords = (pr: PrRow): RepoCoords => ({
    id: pr.repo_id,
    owner: pr.owner,
    name: pr.repo,
    installationId: pr.installation_id,
  })

  function report(row: AppRow, sha: string, status: PreviewStatus, detail?: string, url?: string | null): void {
    store.report({
      repo_id: row.repo_id,
      pr_number: row.pr_number,
      app: row.app,
      sha,
      status,
      url: url ?? null,
      detail: detail ?? null,
    })
  }

  // webhooks

  async function pathsOnly(client: GitHubClient, pr: PullRequestView, patterns: readonly string[]): Promise<boolean> {
    const files = await client.paginate<{ filename: string }>(
      `/repos/${encodeURIComponent(pr.repo.owner)}/${encodeURIComponent(pr.repo.name)}/pulls/${pr.number}/files`,
    )
    return files.length > 0 && files.every((f) => patterns.some((pattern) => matchesGlob(f.filename, pattern)))
  }

  async function skipFor(
    pr: PullRequestView,
    config: PreviewConfig,
    approved: boolean,
    signal: AbortSignal,
  ): Promise<SkipReason | null> {
    if (pr.draft && config.skip?.drafts !== false) return "draft"
    if (pr.bot && config.skip?.bots !== false) return "bot"
    if (pr.fork && !approved) return "fork"
    const paths = config.skip?.paths ?? []
    if (paths.length > 0 && (await pathsOnly(options.github(pr.repo.installationId, signal), pr, paths))) return "paths"
    return null
  }

  async function onPullRequest(pr: PullRequestView, signal: AbortSignal, approvedSha?: string): Promise<void> {
    const key = [pr.repo.id, pr.number] as const
    const previous = store.pr(...key)
    const approved = approvedSha ?? (previous?.approved_sha === pr.headSha ? pr.headSha : null)
    const seen = JSON.stringify([pr.headSha, pr.draft, pr.open, approved === pr.headSha, pr.repo.private === true])
    if (previous?.seen === seen) {
      log.info("pull request event already handled", { repo: pr.repo.id, pr: pr.number, sha: pr.headSha })
      return
    }
    const prRow = {
      repo_id: pr.repo.id,
      pr_number: pr.number,
      owner: pr.repo.owner,
      repo: pr.repo.name,
      installation_id: pr.repo.installationId,
      head_sha: pr.headSha,
      branch: pr.branch,
      open: pr.open ? 1 : 0,
      fork: pr.fork ? 1 : 0,
      approved_sha: approved,
      private: pr.repo.private === true ? 1 : 0,
      seen,
    }

    let config: PreviewConfig | null = null
    let connection: Connection | undefined
    let skip: SkipReason | null = null
    if (pr.open) {
      config = await options.config.load(pr.repo, pr.fork ? pr.baseSha : pr.headSha, signal)
      connection = config ? options.connection(config.provider) : undefined
      if (config && !connection) log.warn("config names an unknown connection", { repo: pr.repo.id })
      if (config && connection && !(options.allowConnection?.(config.provider, pr.repo) ?? true)) {
        log.warn("connection not allowed for this repo", { repo: pr.repo.id, provider: config.provider })
        connection = undefined
      }
      if (config && connection) skip = await skipFor(pr, config, approved === pr.headSha, signal)
    }

    const touched = transaction(db, () => {
      if (store.pr(...key)?.seen === seen) return []
      store.savePr(prRow)
      const existing = store.apps(...key)
      if (!config || !connection) return markForTeardown(existing)
      const names = Object.keys(config.apps).filter((name) => {
        try {
          if (APP_NAME.test(name)) return appName(tag, { repoId: pr.repo.id, pr: pr.number, app: name }) !== ""
        } catch {}
        log.warn("app name is not a short lowercase slug; ignored", { repo: pr.repo.id, app: name })
        return false
      })
      const wanted = names.slice(0, MAX_APPS)
      if (names.length > wanted.length)
        log.warn(`more than ${MAX_APPS} apps; the rest are ignored`, { repo: pr.repo.id })
      const stale = markForTeardown(existing.filter((row) => !wanted.includes(row.app)))
      let live = store.liveElsewhere(config.provider, ...key)
      const max = connection.maxLiveApps ?? 20
      for (const name of wanted) {
        const row = store.app(...key, name)
        const holds = row !== undefined && (row.app_ref !== null || row.flight !== null || row.status === "queued")
        let reason = skip
        if (!reason) {
          if (!holds && live >= max) reason = "cap"
          else live++
        }
        const old = target(pr, config.provider, name, config.apps[name]!, connection.domain, row, reason)
        if (old) stale.push(old)
      }
      return [...new Set([...stale, config.provider])]
    })
    for (const name of touched) tickSoon(name)
    syncSoon(...key)
  }

  function markForTeardown(rows: AppRow[]): string[] {
    const connections: string[] = []
    for (const row of rows) {
      if (row.status === "torn-down" || (row.teardown === 1 && row.target_sha === null)) continue
      const waiting = unsubmitted(row)
      if (waiting) report(row, waiting, "superseded")
      store.update(row, { teardown: 1, target_sha: null })
      connections.push(row.connection)
    }
    return connections
  }

  function target(
    pr: PullRequestView,
    connection: string,
    name: string,
    config: AppConfig,
    domain: string,
    found: AppRow | undefined,
    skip: SkipReason | null,
  ): string | undefined {
    const spec = { config, host: previewHost(name, pr.repo.name, pr.number, domain), connection }
    if (!found) {
      store.insertApp({ repo_id: pr.repo.id, pr_number: pr.number, app: name, connection, spec, status: "queued" })
    }
    const row = found ?? store.app(pr.repo.id, pr.number, name)!
    const base = { spec, teardown: 0, ...(row.app_ref === null && row.flight === null ? { connection } : {}) }
    const waiting = unsubmitted(row)
    if (waiting && waiting !== pr.headSha) report(row, waiting, "superseded")
    if (skip) {
      store.update(row, { ...base, target_sha: null, status: "skipped", skip_reason: skip, sha: pr.headSha })
      report(row, pr.headSha, "skipped", `skipped: ${skip}`)
      return
    }
    if (found && row.target_sha === pr.headSha && row.teardown === 0 && row.connection === connection) return
    if (row.connection !== connection && (row.app_ref !== null || row.flight !== null)) {
      // The app lives on another provider: tear it down there first, then it queues on the new one.
      store.update(row, { spec, target_sha: pr.headSha, teardown: 1 })
      report(row, pr.headSha, "queued")
      return row.connection
    }
    if (row.flight !== null) {
      // A running or possibly queued build of another commit finishes first; the newest commit goes next.
      store.update(row, { ...base, target_sha: pr.headSha })
    } else {
      store.update(row, {
        ...base,
        target_sha: pr.headSha,
        status: "queued",
        skip_reason: null,
        sha: pr.headSha,
        resubmitted: 0,
        queued_at: row.status === "queued" && row.queued_at !== null ? row.queued_at : now(),
      })
    }
    report(row, pr.headSha, "queued")
  }

  async function onDeployCommand(repo: RepoCoords, number: number, login: string, signal: AbortSignal): Promise<void> {
    const client = options.github(repo.installationId, signal)
    const base = `/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}`
    const { permission } = await client.request<{ permission?: string }>(
      "GET",
      `${base}/collaborators/${encodeURIComponent(login)}/permission`,
    )
    if (!WRITE_PERMISSIONS.has(String(permission))) {
      log.info("deploy command from a non-writer ignored", { repo: repo.id, pr: number, login })
      return
    }
    const pr = await currentPullRequest(repo, number, signal)
    const known = store.pr(repo.id, number)
    if (known && known.head_sha !== pr.headSha) {
      // A push landed after the commit the writer saw; approving it would run code nobody reviewed.
      log.info("deploy command ignored: the pr moved since", { repo: repo.id, pr: number, sha: pr.headSha })
      return
    }
    if (pr.open) await onPullRequest(pr, signal, pr.headSha)
  }

  // build queue, one per connection

  async function tick(name: string, signal: AbortSignal): Promise<void> {
    const connection = options.connection(name)
    if (!connection) {
      log.error("tick for an unknown connection", { connection: name })
      return
    }
    try {
      for (const row of store.inFlight(name)) await guard(row, signal, () => poll(connection, row, signal))
      for (const row of store.toTearDown(name)) await guard(row, signal, () => tearDown(connection, row, signal))
      if (store.inFlight(name).length === 0) await submitNext(connection, name, signal)
    } finally {
      // The chain re-arms itself rather than leaning on runner retries, which give up after a few attempts.
      const pending =
        store.inFlight(name).length > 0 || store.queued(name).length > 0 || store.toTearDown(name).length > 0
      if (pending && !signal.aborted) tickSoon(name, pollMs)
    }
  }

  /**
   * Runs one app's step so its error cannot stall the rest of the connection. A row that keeps failing outside a
   * build is failed; a build in flight keeps being polled, since the provider being down says nothing about it.
   */
  async function guard(row: AppRow, signal: AbortSignal, step: () => Promise<void>): Promise<void> {
    try {
      await step()
      const after = store.app(row.repo_id, row.pr_number, row.app)
      if (after && after.failures > 0) store.update(after, { failures: 0 })
    } catch (error) {
      if (signal.aborted) throw error
      const detail = error instanceof Error ? error.message : String(error)
      log.warn("preview step failed", { repo: row.repo_id, pr: row.pr_number, app: row.app, error: detail })
      const current = store.app(row.repo_id, row.pr_number, row.app)
      if (!current) return
      const failures = current.failures + 1
      // A teardown keeps retrying (giving up would leak the provider app); so does a build that may be queued.
      if (failures < MAX_FAILURES || current.flight?.uploading || current.teardown === 1) {
        store.update(current, { failures })
        return
      }
      transaction(db, () => {
        const failed = { status: "failed" as AppStatus, flight: null, failures: 0, target_sha: null }
        if (store.update(current, failed, true) && current.sha) report(current, current.sha, "failed", detail)
      })
      syncSoon(row.repo_id, row.pr_number)
    }
  }

  function pullRequest(row: AppRow): PrRow {
    const pr = store.pr(row.repo_id, row.pr_number)
    if (!pr) throw new Error(`no pull request ${row.repo_id}#${row.pr_number}`)
    return pr
  }

  async function submitNext(connection: Connection, name: string, signal: AbortSignal): Promise<void> {
    for (const row of store.queued(name)) {
      const deps = dependencies(row)
      if (deps === "wait") continue
      if (deps === "failed") {
        transaction(db, () => {
          if (store.update(row, { status: "skipped", skip_reason: "dependency", target_sha: null })) {
            report(row, row.target_sha!, "skipped", "skipped: a dependency failed")
          }
        })
        syncSoon(row.repo_id, row.pr_number)
        continue
      }
      await guard(row, signal, () => submit(connection, row, row.target_sha!, signal))
      return
    }
  }

  function dependencies(row: AppRow): "ok" | "wait" | "failed" {
    for (const dep of row.spec.config.dependsOn ?? []) {
      const other = store.app(row.repo_id, row.pr_number, dep)
      if (!other || other.teardown === 1 || dep === row.app) return "failed"
      if (other.spec.config.dependsOn?.includes(row.app)) return "failed"
      if (other.sha !== row.target_sha || other.flight !== null) return "wait"
      if (other.status === "ready" || other.status === "hook-failed") continue
      if (other.status === "queued" || other.status === "building") return "wait"
      return "failed"
    }
    return "ok"
  }

  async function submit(
    connection: Connection,
    row: AppRow,
    sha: string,
    signal: AbortSignal,
    resubmit = false,
  ): Promise<void> {
    const flight: Flight = { sha, submittedAt: now(), uploading: false }
    const claimed = transaction(db, () => {
      if (!store.update(row, { flight, status: "building", sha, resubmitted: resubmit ? 1 : 0 }, true)) return false
      report(row, sha, "building", pullRequest(row).fork ? FORK_WARNING : undefined, row.url)
      return true
    })
    if (!claimed) return
    syncSoon(row.repo_id, row.pr_number)
    const mine = { ...row, gen: row.gen + 1 }
    const pr = pullRequest(row)
    const adapter = connection.adapter

    let ref: AppRef
    let archive: Uint8Array
    try {
      const hosts: Record<string, string> = {}
      for (const other of store.apps(row.repo_id, row.pr_number)) hosts[other.app] = other.spec.host
      const spec = appSpec({
        instance: options.instance,
        repoId: row.repo_id,
        pr: row.pr_number,
        app: row.app,
        config: row.spec.config,
        ctx: { host: row.spec.host, pr: row.pr_number, sha, branch: pr.branch, hosts },
        secret: (secretName) => options.secret?.(row.repo_id, secretName),
      })
      ref = await adapter.ensureApp(spec, signal)
      store.update(mine, { app_ref: ref })
      const containers = adapter.snapshotContainers
        ? ((await adapter.snapshotContainers(ref, signal)) as readonly Container[]).map(containerId)
        : undefined
      archive = await options.source.fetch(coords(pr), sha, signal)
      signal.throwIfAborted()
      Object.assign(flight, { uploading: true }, containers ? { containers } : {})
      // Past this point the build may exist; a later job that reclaimed the app (new gen) stops this one here.
      if (!store.update(mine, { flight })) return
    } catch (error) {
      if (isPermanent(error)) return fail(mine, sha, error)
      store.update(mine, { flight: null, status: "queued" })
      throw error
    }

    let deployed: DeployRef
    try {
      deployed = await adapter.deploy(ref, { sha, archive }, signal)
    } catch (error) {
      if (error instanceof ArchiveTooLargeError) return fail(mine, sha, error)
      if (isBusy(error)) {
        store.update(mine, { flight: null, status: "queued" })
        log.info("provider busy with this app; retrying later", { app: ref.name, sha })
        return
      }
      throw error
    }
    // Saved even when this job already timed out: the ref is what lets the retry follow the build.
    store.update(mine, { flight: { ...flight, deploy: deployed } })
    log.info("build submitted", { app: ref.name, sha, deployId: deployed.id })
    logStarted(row, flight, deployed)
  }

  /** Log keeping never stops a build: its failures are logged and dropped. */
  function logStarted(row: AppRow, flight: Flight, deploy: DeployRef): void {
    if (!options.logs) return
    const secretNames = Object.values(row.spec.config.env ?? {}).flatMap((value) =>
      typeof value === "string" ? [] : [value.secret],
    )
    const key = { repoId: row.repo_id, pr: row.pr_number, app: row.app, sha: flight.sha }
    try {
      options.logs.started({ ...key, submittedAt: flight.submittedAt, connection: row.connection, deploy, secretNames })
    } catch (error) {
      log.warn("build log not started", { ...key, error })
    }
  }

  function logFinished(row: AppRow, flight: Flight): void {
    const key = { repoId: row.repo_id, pr: row.pr_number, app: row.app, sha: flight.sha }
    try {
      options.logs?.finished({ ...key, submittedAt: flight.submittedAt })
    } catch (error) {
      log.warn("build log not finished", { ...key, error })
    }
  }

  function logLink(repoId: number, pr: number, app: string, sha: string | null): string | undefined {
    if (!sha || !options.logs) return undefined
    try {
      return options.logs.link(repoId, pr, app, sha)
    } catch (error) {
      log.warn("log link not signed", { repo: repoId, pr, app, error })
      return undefined
    }
  }

  function isPermanent(error: unknown): boolean {
    return error instanceof SpecError || error instanceof HostConflictError || error instanceof ArchiveTooLargeError
  }

  function fail(row: AppRow, sha: string, error: unknown): void {
    const detail = error instanceof Error ? error.message : String(error)
    transaction(db, () => {
      if (store.update(row, { flight: null, status: "failed" })) report(row, sha, "failed", detail)
    })
    syncSoon(row.repo_id, row.pr_number)
    log.warn("build not submitted", { repo: row.repo_id, pr: row.pr_number, app: row.app, sha, error: detail })
  }

  async function poll(connection: Connection, row: AppRow, signal: AbortSignal): Promise<void> {
    const flight = row.flight!
    if (!flight.uploading || row.app_ref === null) {
      // The job that claimed this died before uploading: nothing reached the provider, so the app queues again.
      store.update(row, { flight: null, status: "queued" }, true)
      return
    }
    if (!flight.deploy) {
      const elapsed = now() - flight.submittedAt
      // The upload never returned a ref, so the build may sit in the provider's queue with no trace we can read.
      if (elapsed > lostAfterMs) {
        return finish(
          connection,
          row,
          flight,
          { state: "lost", error: "no trace of the build on the provider" },
          signal,
        )
      }
      return
    }
    const adapter = connection.adapter
    const status = await adapter.status(flight.deploy, signal)
    const elapsed = now() - flight.submittedAt
    if (status.id && !flight.deploy.id) {
      flight.deploy = { ...flight.deploy, id: status.id }
      if (!store.update(row, { flight })) return
      logStarted(row, flight, flight.deploy)
    }
    // `lost` may still sit in the provider's queue: only after the bounded wait is it safe to tear down or overwrite.
    const settled = TERMINAL_STATES.has(status.state) && (canTeardown(status.state) || elapsed > lostAfterMs)
    if (settled) return finish(connection, row, flight, status, signal)
    if (status.state === "lost") return

    const unwanted = row.teardown === 1 || row.target_sha !== flight.sha
    if (unwanted && !flight.cancelRequested && cancelsQueued(adapter)) {
      if (status.state === "pending" || status.state === "queued") {
        await adapter.cancel!(flight.deploy, signal)
        store.update(row, { flight: { ...flight, cancelRequested: true } })
        return
      }
    }
    if (status.state === "pending" && elapsed > lostAfterMs) {
      return finish(connection, row, flight, { state: "lost", error: "no trace of the build on the provider" }, signal)
    }
    if (status.state === "building" && elapsed > stuckAfterMs && !row.flagged) {
      const flagged = `building for over ${Math.round(stuckAfterMs / 60_000)} min`
      store.update(row, { flagged })
      log.warn("build looks stuck", { app: row.app_ref.name, sha: flight.sha, flagged })
    }
  }

  async function finish(
    connection: Connection,
    row: AppRow,
    flight: Flight,
    status: DeployStatus,
    signal: AbortSignal,
  ): Promise<void> {
    logFinished(row, flight)
    const superseded = row.teardown === 1 || row.target_sha !== flight.sha
    // A cancel we asked for only drops the build when the app still wants another commit.
    const dropped = (status.state === "lost" || status.state === "canceled") && (!flight.cancelRequested || !superseded)
    // Only a lost build of the commit the PR still wants is worth resubmitting; a stale sha never goes up again.
    if (dropped && row.resubmitted === 0 && row.teardown === 0 && row.target_sha === flight.sha) {
      log.warn("build lost; resubmitting the same commit once", { app: row.app, sha: flight.sha, state: status.state })
      return submit(connection, row, flight.sha, signal, true)
    }
    let result: PreviewStatus
    let detail = status.error
    if (superseded) result = "superseded"
    else if (status.sha && status.sha !== flight.sha) {
      result = "failed"
      detail = `the provider built ${status.sha} instead of ${flight.sha}`
    } else if (status.state === "ready") {
      const health = await checkHealth(connection, row, flight, signal)
      result = health.ok ? "ready" : "unhealthy"
      if (!health.ok) detail = health.detail
    } else result = status.state as PreviewStatus

    const url = result === "ready" || result === "unhealthy" ? `https://${row.spec.host}` : row.url
    transaction(db, () => {
      const next =
        superseded && row.teardown === 0 && row.target_sha
          ? { status: "queued" as AppStatus, sha: row.target_sha, queued_at: now(), resubmitted: 0 }
          : superseded && row.teardown === 0 && row.skip_reason
            ? { status: "skipped" as AppStatus }
            : { status: result as AppStatus }
      if (!store.update(row, { flight: null, flagged: null, url, ...next })) return
      report(row, flight.sha, result, detail, url)
    })
    syncSoon(row.repo_id, row.pr_number)
    log.info("build finished", { app: row.app, sha: flight.sha, result })
  }

  async function checkHealth(
    connection: Connection,
    row: AppRow,
    flight: Flight,
    signal: AbortSignal,
  ): Promise<{ ok: true } | { ok: false; detail: string }> {
    const host = row.spec.host
    const health = row.spec.config.health ?? "/"
    const path = health.startsWith("/") ? health : `/${health}`
    const adapter = connection.adapter
    const before = flight.containers
    const ref = row.app_ref!
    const result = await probe({
      ...options.probeOptions,
      url: `https://${host}${path}`,
      allowedHost: host,
      ...(adapter.snapshotContainers && before
        ? {
            isNewContainer: async () =>
              newContainerUp((await adapter.snapshotContainers!(ref, signal)) as readonly Container[], before),
          }
        : {}),
    })
    signal.throwIfAborted()
    if (result.state === "ready") return { ok: true }
    return { ok: false, detail: result.error ?? `health check ${path} answered ${result.status}` }
  }

  async function tearDown(connection: Connection, row: AppRow, signal: AbortSignal): Promise<void> {
    const adapter = connection.adapter
    const name = appName(tag, { repoId: row.repo_id, pr: row.pr_number, app: row.app })
    const ref = row.app_ref ?? (await adapter.list(tag, signal)).find((r) => r.name === name)
    if (ref) await adapter.teardown(ref, signal)
    const moveTo = row.target_sha !== null ? row.spec.connection : undefined
    transaction(db, () => {
      if (!store.update(row, { status: "torn-down", app_ref: null, url: null, skip_reason: null })) return
      if (ref && row.sha) report(row, row.sha, "torn-down")
      if (moveTo && moveTo !== row.connection) {
        const torn = store.app(row.repo_id, row.pr_number, row.app)!
        store.update(torn, {
          connection: moveTo,
          teardown: 0,
          status: "queued",
          sha: row.target_sha,
          queued_at: now(),
          resubmitted: 0,
        })
      }
    })
    if (moveTo && moveTo !== row.connection) tickSoon(moveTo)
    syncSoon(row.repo_id, row.pr_number)
    log.info("preview torn down", { app: name, existed: ref !== undefined })
  }

  // GitHub writes, serialised and debounced per PR

  async function sync(repoId: number, number: number, signal: AbortSignal): Promise<void> {
    try {
      await write(repoId, number, signal)
    } catch (error) {
      if (signal.aborted) throw error
      // Retried on its own timer: runner retries give up after a few attempts and would strand the outbox.
      log.warn("github write failed; retrying", { repo: repoId, pr: number, error: String(error) })
      schedule(`sync:${repoId}:${number}`, SYNC_JOB, { repoId, pr: number }, now() + SYNC_RETRY_MS)
    }
  }

  async function write(repoId: number, number: number, signal: AbortSignal): Promise<void> {
    const pr = store.pr(repoId, number)
    if (!pr) return
    const client = options.github(pr.installation_id, signal)
    const repo: RepoRef = { owner: pr.owner, repo: pr.repo }
    for (const entry of store.outbox(repoId, number)) {
      try {
        await send(client, repo, entry)
      } catch (error) {
        if (!(error instanceof GitHubNotFoundError)) throw error
        log.warn("github object gone; write dropped", { repo: repoId, pr: number, app: entry.app, sha: entry.sha })
      }
      store.sent(entry.id)
    }

    const rows = store.apps(repoId, number)
    if (rows.length === 0) return
    const apps = rows.map((row): CommentApp => {
      const app: CommentApp = { name: row.app, status: row.status, updatedAt: new Date(row.updated_at).toISOString() }
      const position = row.status === "queued" ? queuePosition(row) : undefined
      if (position) app.queuePosition = position
      if (row.skip_reason && row.status === "skipped") app.skipReason = row.skip_reason
      if (row.url) app.url = row.url
      const logs = logLink(repoId, number, row.app, row.flight?.sha ?? row.sha)
      if (logs) app.logsUrl = logs
      return app
    })
    await upsertComment<IssueComment>(client, {
      repo,
      pr: number,
      body: renderComment({ version: 1, sha: pr.head_sha, branch: pr.branch, apps }),
      findSticky: (comments) => findStickyComment(comments, client.appId),
    })
  }

  async function send(client: GitHubClient, repo: RepoRef, entry: OutboxRow): Promise<void> {
    const { repo_id: repoId, pr_number: number } = entry
    const status = entry.status as PreviewStatus
    const known = store.objects(repoId, number, entry.app, entry.sha)
    const logUrl = logLink(repoId, number, entry.app, entry.sha)
    const checkRunId = await upsertCheckRun(client, {
      repo,
      sha: entry.sha,
      app: entry.app,
      status,
      ...(known?.check_run_id ? { checkRunId: known.check_run_id } : {}),
      ...(entry.url ? { previewUrl: entry.url } : {}),
      ...(logUrl ? { logUrl } : {}),
      ...(entry.detail ? { detail: entry.detail } : {}),
    })
    store.saveObjects(repoId, number, entry.app, entry.sha, { check_run_id: checkRunId })
    if (status === "torn-down") {
      for (const deploymentId of store.deployments(repoId, number, entry.app)) {
        await setDeploymentStatus(client, { repo, deploymentId, status })
      }
    } else if (status !== "queued" && status !== "skipped" && (status !== "superseded" || known?.deployment_id)) {
      const deploymentId =
        known?.deployment_id ?? (await createDeployment(client, { repo, sha: entry.sha, app: entry.app }))
      store.saveObjects(repoId, number, entry.app, entry.sha, { deployment_id: deploymentId })
      await setDeploymentStatus(client, {
        repo,
        deploymentId,
        status,
        ...(entry.url ? { environmentUrl: entry.url } : {}),
        ...(logUrl ? { logUrl } : {}),
        ...(entry.detail ? { description: entry.detail } : {}),
      })
    }
  }

  function queuePosition(row: AppRow): number | undefined {
    const queue = store.queued(row.connection)
    const index = queue.findIndex(
      (r) => r.repo_id === row.repo_id && r.pr_number === row.pr_number && r.app === row.app,
    )
    return index < 0 ? undefined : index + 1 + store.inFlight(row.connection).length
  }

  async function handle(job: Job, signal: AbortSignal): Promise<void> {
    const payload = (job.payload ?? {}) as Record<string, unknown>
    if (job.kind === TICK_JOB) return tick(String(payload.connection), signal)
    if (job.kind === SYNC_JOB) return sync(Number(payload.repoId), Number(payload.pr), signal)
    if (!job.kind.startsWith("github.")) {
      log.warn("unknown job kind", { jobId: job.id, kind: job.kind })
      return
    }
    let event: ReturnType<typeof readEvent>
    try {
      event = readEvent(String(payload.event), payload.payload)
    } catch (error) {
      if (!(error instanceof PayloadError)) throw error
      log.warn("webhook payload rejected", { jobId: job.id, kind: job.kind, error: error.message })
      return
    }
    if (event.kind === "ignore") return
    if (event.kind === "deploy_command") return onDeployCommand(event.repo, event.number, event.login, signal)
    if (event.kind === "visibility") return onVisibility(event.repo, signal)
    // Deliveries arrive out of order, so the payload only says which PR changed; its current state comes from GitHub.
    return onPullRequest(await currentPullRequest(event.pr.repo, event.pr.number, signal), signal)
  }

  async function onVisibility(repo: RepoCoords, signal: AbortSignal): Promise<void> {
    const client = options.github(repo.installationId, signal)
    const path = `/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}`
    const current = await client.request<{ id?: unknown; private?: unknown }>("GET", path)
    // The name now points at another repo (renamed or transferred): fail closed, which only takes log links away.
    store.setRepoPrivate(repo.id, current.id === repo.id && current.private === true)
  }

  async function currentPullRequest(repo: RepoCoords, number: number, signal: AbortSignal): Promise<PullRequestView> {
    const client = options.github(repo.installationId, signal)
    const path = `/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}/pulls/${number}`
    return readPullRequest(repo, await client.request("GET", path))
  }

  function resume(): void {
    for (const connection of store.pendingConnections()) tickSoon(connection)
    for (const { repo_id, pr_number } of store.outboxPrs()) syncSoon(repo_id, pr_number)
  }
  resume()

  return { handler: handle, resume }
}
