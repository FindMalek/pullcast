import { randomUUID } from "node:crypto"
import { matchesGlob } from "node:path"
import {
  type AppStatus,
  type CommentApp,
  type CommentField,
  findStickyComment,
  MAX_APPS,
  renderComment,
} from "../comment/index.ts"
import type { TemplateContext } from "../config/template.ts"
import {
  createDeployment,
  type GitHubClient,
  GitHubError,
  GitHubNotFoundError,
  GitHubRateLimitError,
  type IssueComment,
  type PreviewStatus,
  type RepoRef,
  setDeploymentStatus,
  upsertCheckRun,
  upsertComment,
} from "../github/index.ts"
import { probeHealth, safeFetch } from "../net/safe-fetch.ts"
import {
  type AppRef,
  ArchiveTooLargeError,
  appName,
  BusyError,
  type ContainerInfo,
  canTeardown,
  type DeployRef,
  type DeployStatus,
  HostConflictError,
  NotFoundError,
  type ProviderAdapter,
  TERMINAL_STATES,
} from "../providers/index.ts"
import { transaction } from "../server/db.ts"
import type { Job } from "../server/jobs.ts"
import type { JobHandler } from "../server/runner.ts"
import { PayloadError, type PullRequestView, readEvent, readPullRequest } from "./events.ts"
import { renderFields, runHook } from "./hooks.ts"
import { appSpec, previewHost, SpecError } from "./spec.ts"
import { type AppPatch, type AppRow, createStore, type Flight, type OutboxRow, type PrRow } from "./store.ts"
import type { AppConfig, Connection, DiscoveredRepo, OrchestratorOptions, PreviewConfig, RepoCoords } from "./types.ts"

export { PayloadError, type PullRequestView, readEvent } from "./events.ts"
export { previewHost, SpecError } from "./spec.ts"
export type * from "./types.ts"

export const TICK_JOB = "orchestrator.tick"
export const SYNC_JOB = "orchestrator.sync"
export const RECHECK_JOB = "orchestrator.recheck"
export const RECONCILE_JOB = "orchestrator.reconcile"
const RECONCILE_CURSOR = "reconcile_cursor"
const RECONCILE_READ_MS = 30_000
const RETIRE_AFTER_MISSES = 3
/** Pages of 100 read per listing, for an installation's repos and for a repo's open PRs. */
const DISCOVER_PAGES = 3
const DISCOVER_CURSOR = "discover_cursor"
const DISCOVER_WINDOW_MS = 24 * 60 * 60 * 1000
const BOOT_RECONCILE_MS = 60_000

const APP_NAME = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/
const MAX_FAILURES = 5
const MAX_STATUS_FAILURES = 30
const SYNC_RETRY_MS = 30_000
const MAX_BACKOFF_MS = 30 * 60_000
const BUSY_RETRY_MS = 30_000
/** Tries for a GitHub write that keeps failing: a refusal (403, 422) is not going to change, a 5xx may. */
const REFUSED_TRIES = 3
const WRITE_TRIES = 10
const MAX_DETAIL_BYTES = 60_000
const WRITE_PERMISSIONS = new Set(["admin", "maintain", "write"])
const FORK_WARNING = "approved fork commit: it builds with the base config's env and secrets"
const FORK_HOOK_WARNING = `${FORK_WARNING}, and gets its hook secret headers`
/** Redelivering the webhook of a commit whose build ended in one of these builds it again. */
const RERUN = new Set<AppStatus>(["failed", "unhealthy", "lost", "canceled", "hook-failed"])
/** The deployment's public description: fixed text, never provider output. */
const DESCRIPTIONS: Partial<Record<PreviewStatus, string>> = {
  failed: "build failed",
  unhealthy: "health check failed",
  lost: "the provider lost the build",
  canceled: "build canceled",
  "hook-failed": "a hook failed",
}

type SkipReason = NonNullable<AppRow["skip_reason"]>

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

/** The build serves once a container that was not there before deploy runs and passed its health check, if any. */
function newContainerUp(current: readonly ContainerInfo[], before: readonly string[]): boolean {
  return current.some((c) => !before.includes(c.id) && c.running && (c.health === "healthy" || c.health === "none"))
}

/** The commit an app waits to build, when no build of it was submitted yet; a built commit is not waiting. */
function unsubmitted(row: AppRow): string | null {
  if (row.teardown === 1 || row.target_sha === null) return null
  if (row.flight) return row.target_sha !== row.flight.sha ? row.target_sha : null
  return row.status === "queued" ? row.target_sha : null
}

const IP_ADDRESS = /\b(?:\d{1,3}\.){3}\d{1,3}\b|\[?\b(?:[0-9a-f]{0,4}:){2,7}[0-9a-f]{0,4}\b\]?/gi

function capBytes(text: string, max: number): string {
  if (Buffer.byteLength(text) <= max) return text
  const { read } = new TextEncoder().encodeInto(text, new Uint8Array(max))
  return text.slice(0, read)
}

/** Backoff for the `n`th consecutive failure, from `base` up to 30 minutes. */
const backoff = (base: number, n: number): number => Math.min(base * 2 ** Math.max(0, n - 1), MAX_BACKOFF_MS)

export function createOrchestrator(options: OrchestratorOptions): Orchestrator {
  const { db, jobs, log } = options
  const now = options.now ?? Date.now
  const pollMs = options.pollMs ?? 5_000
  const debounceMs = options.commentDebounceMs ?? 2_000
  const lostAfterMs = options.lostAfterMs ?? 30 * 60_000
  const stuckAfterMs = options.stuckAfterMs ?? 60 * 60_000
  const reconcileMs = options.reconcileMs ?? 10 * 60_000
  const reconcileBatch = options.reconcileBatch ?? 20
  /** Consecutive 404s per PR in the reconcile; a PR GitHub keeps denying is retired. */
  const missing = new Map<string, number>()
  /** Per installation, when GitHub's rate limit lets the reconcile read its PRs again. */
  const limited = new Map<number, number>()
  const probe = options.probe ?? probeHealth
  const hookFetch = options.hookFetch ?? safeFetch
  const store = createStore(db, now)
  const tag = { instance: options.instance }
  /** Earliest next GitHub write per PR after a failure or a rate limit; new reports do not pull it earlier. */
  const syncHold = new Map<string, number>()

  function schedule(key: string, kind: string, payload: unknown, at: number): void {
    const existing = store.timer(key)
    if (existing !== undefined && jobs.runNoLaterThan(existing, at)) return
    store.setTimer(key, jobs.enqueue(kind, payload, at))
  }
  const tickSoon = (connection: string, delay = 0) =>
    schedule(`tick:${connection}`, TICK_JOB, { connection }, now() + delay)
  function syncSoon(repoId: number, pr: number): void {
    const key = `sync:${repoId}:${pr}`
    schedule(key, SYNC_JOB, { repoId, pr }, Math.max(now() + debounceMs, syncHold.get(key) ?? 0))
  }

  const coords = (pr: PrRow): RepoCoords => ({
    id: pr.repo_id,
    owner: pr.owner,
    name: pr.repo,
    installationId: pr.installation_id,
  })

  /** Provider errors and probe output may hold secret values and internal addresses; neither reaches GitHub. */
  function publicDetail(row: AppRow, detail: string): string {
    let text = detail
    for (const value of Object.values(row.spec.config.env ?? {})) {
      if (typeof value === "string") continue
      const secret = options.secret?.(row.repo_id, value.secret)
      if (secret && secret.length >= 4) text = text.replaceAll(secret, "[secret]")
    }
    return capBytes(text.replace(IP_ADDRESS, "[address]"), MAX_DETAIL_BYTES)
  }

  function report(row: AppRow, sha: string, status: PreviewStatus, detail?: string, url?: string | null): void {
    store.report({
      repo_id: row.repo_id,
      pr_number: row.pr_number,
      app: row.app,
      sha,
      status,
      url: url ?? null,
      detail: detail ? publicDetail(row, detail) : null,
    })
  }

  // webhooks

  async function pathsOnly(client: GitHubClient, pr: PullRequestView, patterns: readonly string[]): Promise<boolean> {
    // GitHub lists at most 3000 files; an incomplete list can't prove every change is in the skipped paths.
    const { items: files, complete } = await client.paginate<{ filename: string }>(
      `/repos/${encodeURIComponent(pr.repo.owner)}/${encodeURIComponent(pr.repo.name)}/pulls/${pr.number}/files`,
      { maxPages: 30, maxItems: 3000 },
    )
    return (
      complete && files.length > 0 && files.every((f) => patterns.some((pattern) => matchesGlob(f.filename, pattern)))
    )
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

  function allowed(connection: string, repo: RepoCoords): boolean {
    try {
      return options.allowConnection?.(connection, repo) ?? true
    } catch (error) {
      log.error("connection allowlist failed; denying", { repo: repo.id, connection, error: String(error) })
      return false
    }
  }

  const validName = (repoId: number, pr: number, name: string): boolean => {
    try {
      return APP_NAME.test(name) && appName(tag, { repoId, pr, app: name }) !== ""
    } catch {
      return false
    }
  }

  const seenOf = (pr: PullRequestView, approved: string | null): string =>
    JSON.stringify([pr.headSha, pr.draft, pr.open, approved === pr.headSha])

  /** The event was handled already, unless it redelivers a commit whose build failed: that builds it again. */
  function handled(pr: PullRequestView, seen: string): boolean {
    if (store.pr(pr.repo.id, pr.number)?.seen !== seen) return false
    return !store
      .apps(pr.repo.id, pr.number)
      .some((row) => row.teardown === 0 && row.sha === pr.headSha && RERUN.has(row.status))
  }

  async function onPullRequest(pr: PullRequestView, signal: AbortSignal, approvedSha?: string): Promise<void> {
    const key = [pr.repo.id, pr.number] as const
    const previous = store.pr(...key)
    const approved = approvedSha ?? (previous?.approved_sha === pr.headSha ? pr.headSha : null)
    const seen = seenOf(pr, approved)
    if (handled(pr, seen)) {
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
      seen,
      // GitHub's clock, the one a deploy command's `created_at` is on: this server's clock may be behind it.
      head_at: previous?.head_sha === pr.headSha ? previous.head_at : pr.updatedAt,
    }

    let config: PreviewConfig | null = null
    let connection: Connection | undefined
    let skip: SkipReason | null = null
    if (pr.open) {
      config = await options.config.load(pr.repo, pr.fork ? pr.baseSha : pr.headSha, signal)
      connection = config ? options.connection(config.provider) : undefined
      if (config && !connection) log.warn("config names an unknown connection", { repo: pr.repo.id })
      if (config && connection && !allowed(config.provider, pr.repo)) {
        log.warn("connection not allowed for this repo", { repo: pr.repo.id, provider: config.provider })
        connection = undefined
      }
      if (config && connection) skip = await skipFor(pr, config, approved === pr.headSha, signal)
    }

    const touched = transaction(db, () => {
      if (handled(pr, seen)) return []
      store.savePr(prRow)
      const existing = store.apps(...key)
      if (!config || !connection) return markForTeardown(existing)
      const names = Object.keys(config.apps)
      const wanted = names.slice(0, MAX_APPS)
      if (names.length > wanted.length)
        log.warn(`more than ${MAX_APPS} apps; the rest are ignored`, { repo: pr.repo.id })
      const stale = markForTeardown(existing.filter((row) => !wanted.includes(row.app)))
      let live = store.liveElsewhere(config.provider, ...key)
      const max = connection.maxLiveApps ?? 20
      for (const name of wanted) {
        const row = store.app(...key, name)
        const holds = row !== undefined && (row.app_ref !== null || row.flight !== null || row.status === "queued")
        let reason = validName(pr.repo.id, pr.number, name) ? skip : "name"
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
      store.update(row, { teardown: 1, target_sha: null, retry_at: null }, true)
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
    // Always the base repo: a fork's head commit is fetched from it by SHA, and the provider's own GitHub App (never a
    // token in a URL) is what grants access to it.
    const git = { repository: `${pr.repo.owner}/${pr.repo.name}`, branch: pr.baseBranch }
    const spec = { config, host: previewHost(name, pr.repo.name, pr.number, domain), connection, git }
    if (!found) {
      store.insertApp({ repo_id: pr.repo.id, pr_number: pr.number, app: name, connection, spec, status: "queued" })
    }
    const row = found ?? store.app(pr.repo.id, pr.number, name)!
    let base: AppPatch = {
      spec,
      teardown: 0,
      retry_at: null,
      ...(row.app_ref === null && row.flight === null ? { connection } : {}),
    }
    let flying = row.flight !== null
    if (row.connection !== connection && (row.app_ref !== null || row.flight !== null)) {
      if (options.connection(row.connection) && !skip) {
        // The app lives on another provider: tear it down there first, then it queues on the new one.
        store.update(row, { spec, target_sha: pr.headSha, teardown: 1, retry_at: null }, true)
        report(row, pr.headSha, "queued")
        return row.connection
      }
      if (!options.connection(row.connection)) {
        log.warn("the app's connection is gone; its provider app is left behind", { app: row.app, old: row.connection })
        base = { ...base, connection, app_ref: null, flight: null, stopped: 0 }
        flying = false
      }
    }
    const waiting = unsubmitted(row)
    if (waiting && waiting !== pr.headSha) report(row, waiting, "superseded")
    if (skip) {
      store.update(row, { ...base, target_sha: null, status: "skipped", skip_reason: skip, sha: pr.headSha }, true)
      if (skip !== "name") report(row, pr.headSha, "skipped", `skipped: ${skip}`)
      return
    }
    const current = row.target_sha === pr.headSha && row.teardown === 0 && row.connection === connection
    if (found && current && !RERUN.has(row.status)) return
    if (flying) {
      // A running or possibly queued build of another commit finishes first; the newest commit goes next, keeping
      // the app's place in line.
      store.update(row, { ...base, target_sha: pr.headSha }, true)
    } else {
      store.update(
        row,
        {
          ...base,
          target_sha: pr.headSha,
          status: "queued",
          skip_reason: null,
          sha: pr.headSha,
          resubmitted: 0,
          queued_at: row.status === "queued" && row.queued_at !== null ? row.queued_at : now(),
        },
        true,
      )
    }
    report(row, pr.headSha, "queued")
  }

  async function onDeployCommand(
    repo: RepoCoords,
    number: number,
    login: string,
    createdAt: number,
    named: string | undefined,
    malformed: boolean,
    signal: AbortSignal,
  ): Promise<void> {
    const client = options.github(repo.installationId, signal)
    const base = `/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}`
    const reply = async (body: string) => {
      try {
        await client.request("POST", `${base}/issues/${number}/comments`, { body })
      } catch (error) {
        log.warn("deploy command reply not posted", { repo: repo.id, pr: number, error })
      }
    }
    let permission: string | undefined
    try {
      ;({ permission } = await client.request<{ permission?: string }>(
        "GET",
        `${base}/collaborators/${encodeURIComponent(login)}/permission`,
      ))
    } catch (error) {
      // GitHub answers 404 for someone who isn't a collaborator at all: no write access, not a failure to retry.
      if (!(error instanceof GitHubNotFoundError)) throw error
    }
    if (!WRITE_PERMISSIONS.has(String(permission))) {
      log.info("deploy command from a non-writer ignored", { repo: repo.id, pr: number, login })
      return
    }
    if (malformed) {
      log.info("deploy command ignored: not a commit sha", { repo: repo.id, pr: number, login })
      await reply("`/pullcast deploy` takes the commit you reviewed as 7 to 40 lowercase hex characters. comment again")
      return
    }
    const pr = await currentPullRequest(repo, number, signal)
    const known = store.pr(repo.id, number)
    // The command approves the head the writer saw: one this server knew before the comment was written. A push
    // after the comment, or one not processed yet, is code nobody reviewed.
    const moved = !known || known.head_sha !== pr.headSha || known.head_at >= createdAt
    if (moved || (named !== undefined && !pr.headSha.startsWith(named))) {
      log.info("deploy command ignored: the head moved since the comment", { repo: repo.id, pr: number, login })
      const head = pr.headSha.slice(0, 7)
      const body = moved
        ? `head moved to \`${head}\` after your comment, comment again to deploy it`
        : `\`${named}\` isn't the head of this pull request, it's \`${head}\` now. comment again to deploy it`
      await reply(body)
      return
    }
    if (pr.open) await onPullRequest(pr, signal, pr.headSha)
  }

  // build queue, one per connection

  const due = (row: AppRow): boolean => row.retry_at === null || row.retry_at <= now()

  /** Delay to the next tick the connection needs, or null when it has nothing left to do. */
  function nextTick(name: string): number | null {
    if (store.inFlight(name).length > 0) return pollMs
    const waiting = [...store.queued(name), ...store.toTearDown(name)]
    if (waiting.length === 0) return null
    const at = Math.min(...waiting.map((row) => row.retry_at ?? 0))
    return Math.max(pollMs, at - now())
  }

  async function tick(name: string, signal: AbortSignal): Promise<void> {
    const connection = options.connection(name)
    if (!connection) {
      log.error("tick for an unknown connection", { connection: name })
      return
    }
    // A successor exists before any provider call: a tick that hangs past its job timeout never ends the chain.
    if (nextTick(name) !== null) tickSoon(name, Math.max(pollMs, 60_000))
    try {
      for (const row of store.inFlight(name)) await guard(row, signal, () => poll(connection, row, signal))
      for (const row of store.toTearDown(name)) {
        if (due(row)) await guard(row, signal, () => tearDown(connection, row, signal))
      }
      if (store.inFlight(name).length === 0) await submitNext(connection, name, signal)
    } finally {
      const delay = nextTick(name)
      if (delay !== null && !signal.aborted) tickSoon(name, delay)
    }
  }

  /**
   * Runs one app's step so its error cannot stall the rest of the connection. A row that keeps failing outside a
   * build is failed; a build in flight keeps being polled, since the provider being down says nothing about it.
   */
  async function guard<T>(row: AppRow, signal: AbortSignal, step: () => Promise<T>): Promise<T | undefined> {
    try {
      const result = await step()
      const after = store.app(row.repo_id, row.pr_number, row.app)
      if (after && after.failures > 0) store.update(after, { failures: 0 })
      return result
    } catch (error) {
      if (signal.aborted) throw error
      const detail = error instanceof Error ? error.message : String(error)
      log.warn("preview step failed", { repo: row.repo_id, pr: row.pr_number, app: row.app, error: detail })
      const current = store.app(row.repo_id, row.pr_number, row.app)
      if (!current) return
      const failures = current.failures + 1
      // A teardown keeps retrying (giving up would leak the provider app); so does a build that may be queued.
      if (failures < MAX_FAILURES || current.flight?.uploading || current.teardown === 1) {
        store.update(current, { failures, retry_at: now() + backoff(pollMs, failures) })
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
      if (!due(row)) continue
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
      // A provider still busy with this app leaves the slot to the next app in line.
      if ((await guard(row, signal, () => submit(connection, row, row.target_sha!, signal))) !== "busy") return
    }
  }

  function inCycle(row: AppRow): boolean {
    const visited = new Set<string>()
    const pending = [...(row.spec.config.dependsOn ?? [])]
    while (pending.length > 0) {
      const dep = pending.pop()!
      if (dep === row.app) return true
      if (visited.has(dep)) continue
      visited.add(dep)
      pending.push(...(store.app(row.repo_id, row.pr_number, dep)?.spec.config.dependsOn ?? []))
    }
    return false
  }

  function dependencies(row: AppRow): "ok" | "wait" | "failed" {
    if (inCycle(row)) return "failed"
    for (const dep of row.spec.config.dependsOn ?? []) {
      const other = store.app(row.repo_id, row.pr_number, dep)
      if (!other || other.teardown === 1) return "failed"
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
  ): Promise<"busy" | undefined> {
    const flight: Flight = { id: randomUUID(), sha, submittedAt: now(), uploading: false }
    if (!store.update(row, { flight, sha, retry_at: null, ...(resubmit ? { resubmitted: 1 } : {}) }, true)) return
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
        ...(row.spec.git ? { git: row.spec.git } : {}),
      })
      ref = await adapter.ensureApp(spec, signal)
      store.updateFlight(row, flight.id, { app_ref: ref })
      const containers = adapter.snapshotContainers
        ? (await adapter.snapshotContainers(ref, signal)).map((c) => c.id)
        : undefined
      archive = await options.source.fetch(coords(pr), sha, signal)
      signal.throwIfAborted()
      Object.assign(flight, { uploading: true }, containers ? { containers } : {})
      // Past this point the build may exist; a newer target or a later job that reclaimed the app stops this one here.
      if (!store.update(mine, { flight })) return
    } catch (error) {
      if (isPermanent(error)) return fail(row, flight, error)
      store.updateFlight(row, flight.id, { flight: null, status: "queued" })
      throw error
    }

    let deployed: DeployRef
    try {
      deployed = await adapter.deploy(ref, { sha, archive }, signal)
    } catch (error) {
      if (error instanceof ArchiveTooLargeError) return fail(row, flight, error)
      if (error instanceof BusyError) {
        store.updateFlight(row, flight.id, { flight: null, status: "queued", retry_at: now() + BUSY_RETRY_MS }, true)
        log.info("provider busy with this app; trying the next one", { app: ref.name, sha })
        return "busy"
      }
      throw error
    }
    // Saved even when this job already timed out: the ref is what lets the retry follow the build.
    transaction(db, () => {
      if (store.updateFlight(row, flight.id, { flight: { ...flight, deploy: deployed }, status: "building" })) {
        report(row, sha, "building", pr.fork ? forkWarning(row) : undefined, row.url)
      }
    })
    syncSoon(row.repo_id, row.pr_number)
    log.info("build submitted", { app: ref.name, sha, deployId: deployed.id })
  }

  function forkWarning(row: AppRow): string {
    const headers = Object.values(row.spec.config.hooks?.afterDeploy?.headers ?? {})
    return headers.some((value) => value.kind === "secret") ? FORK_HOOK_WARNING : FORK_WARNING
  }

  function isPermanent(error: unknown): boolean {
    return error instanceof SpecError || error instanceof HostConflictError || error instanceof ArchiveTooLargeError
  }

  function fail(row: AppRow, flight: Flight, error: unknown): undefined {
    const detail = error instanceof Error ? error.message : String(error)
    transaction(db, () => {
      if (store.updateFlight(row, flight.id, { flight: null, status: "failed" })) {
        report(row, flight.sha, "failed", detail)
      }
    })
    syncSoon(row.repo_id, row.pr_number)
    log.warn("build not submitted", {
      repo: row.repo_id,
      pr: row.pr_number,
      app: row.app,
      sha: flight.sha,
      error: detail,
    })
    return undefined
  }

  async function poll(connection: Connection, row: AppRow, signal: AbortSignal): Promise<void> {
    const flight = row.flight!
    if (!flight.uploading || row.app_ref === null) {
      // The job that claimed this died before uploading: nothing reached the provider, so the app queues again.
      store.updateFlight(row, flight.id, { flight: null, status: "queued" }, true)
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
    let status: DeployStatus
    try {
      status = await adapter.status(flight.deploy, signal)
    } catch (error) {
      if (signal.aborted) throw error
      if (error instanceof NotFoundError) {
        return finish(
          connection,
          row,
          flight,
          { state: "lost", error: "the provider no longer knows the build" },
          signal,
        )
      }
      const statusFailures = (flight.statusFailures ?? 0) + 1
      log.warn("build status unavailable", {
        app: row.app,
        sha: flight.sha,
        failures: statusFailures,
        error: String(error),
      })
      if (statusFailures >= MAX_STATUS_FAILURES) {
        return finish(
          connection,
          row,
          flight,
          { state: "lost", error: "the provider kept failing to report the build" },
          signal,
        )
      }
      store.updateFlight(row, flight.id, { flight: { ...flight, statusFailures } })
      return
    }
    const elapsed = now() - flight.submittedAt
    if ((status.id && !flight.deploy.id) || flight.statusFailures) {
      flight.deploy = status.id && !flight.deploy.id ? { ...flight.deploy, id: status.id } : flight.deploy
      flight.statusFailures = 0
      if (!store.updateFlight(row, flight.id, { flight })) return
    }
    // `lost` may still sit in the provider's queue: only after the bounded wait is it safe to tear down or overwrite.
    const settled = TERMINAL_STATES.has(status.state) && (canTeardown(status.state) || elapsed > lostAfterMs)
    if (settled) return finish(connection, row, flight, status, signal)
    if (status.state === "lost") return

    const unwanted = row.teardown === 1 || row.target_sha !== flight.sha
    if (unwanted && !flight.cancelRequested && cancelsQueued(adapter)) {
      if (status.state === "pending" || status.state === "queued") {
        await adapter.cancel!(flight.deploy, signal)
        store.updateFlight(row, flight.id, { flight: { ...flight, cancelRequested: true } })
        return
      }
    }
    if (status.state === "pending" && elapsed > lostAfterMs) {
      return finish(connection, row, flight, { state: "lost", error: "no trace of the build on the provider" }, signal)
    }
    if (status.state === "building" && elapsed > stuckAfterMs && !row.flagged) {
      const flagged = `building for over ${Math.round(stuckAfterMs / 60_000)} min`
      store.updateFlight(row, flight.id, { flagged })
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
    const wanted = (r: AppRow) => r.teardown === 0 && r.target_sha === flight.sha
    // A cancel we asked for only drops the build when the app still wants another commit.
    const dropped = (status.state === "lost" || status.state === "canceled") && (!flight.cancelRequested || wanted(row))
    // Only a lost build of the commit the PR still wants is worth resubmitting; a stale sha never goes up again.
    if (dropped && row.resubmitted === 0 && wanted(row)) {
      log.warn("build lost; resubmitting the same commit once", { app: row.app, sha: flight.sha, state: status.state })
      await submit(connection, row, flight.sha, signal, true)
      return
    }
    let result: PreviewStatus
    let detail = status.error
    let fields: CommentField[] | null = null
    let stopped = false
    if (!wanted(row)) result = "superseded"
    else if (status.sha && status.sha !== flight.sha) {
      result = "failed"
      detail = `the provider built ${status.sha} instead of ${flight.sha}`
    } else if (status.state === "ready") {
      const health = await checkHealth(connection, row, flight, signal)
      result = health.ok ? "ready" : "unhealthy"
      if (!health.ok) {
        detail = health.detail
        // Only a container that crashed or never came up is worth stopping; a probe stuck at the router is not.
        stopped = health.container && (await stopUnhealthy(connection, row, signal))
      } else {
        const ready = await afterReady(row, flight, signal)
        fields = ready.fields
        if (ready.detail !== undefined) {
          result = "hook-failed"
          detail = ready.detail
        }
      }
    } else result = status.state as PreviewStatus
    if (stopped) detail = `${detail ?? "unhealthy"}; the preview was stopped so a restart can't boot this build`

    // A push or a close may have landed while the probe ran: what the app wants is read again before writing.
    const outcome = transaction(db, () => {
      const fresh = store.app(row.repo_id, row.pr_number, row.app)
      if (!fresh || fresh.flight?.id !== flight.id) return undefined
      const superseded = !wanted(fresh)
      const final: PreviewStatus = superseded ? "superseded" : result
      const up = final === "ready" || final === "hook-failed"
      const url = up || final === "unhealthy" ? (stopped ? null : `https://${fresh.spec.host}`) : fresh.url
      const next =
        superseded && fresh.teardown === 0 && fresh.target_sha
          ? { status: "queued" as AppStatus, sha: fresh.target_sha, resubmitted: 0 }
          : superseded && fresh.teardown === 0 && fresh.skip_reason
            ? { status: "skipped" as AppStatus }
            : { status: final as AppStatus }
      // A build that reached the provider as ready had its service updated, which scales a stopped preview back up.
      const down = stopped ? 1 : status.state === "ready" ? 0 : fresh.stopped
      const patch = { flight: null, flagged: null, url, stopped: down, fields: up ? fields : null, ...next }
      if (!store.update(fresh, patch, true)) return undefined
      report(fresh, flight.sha, final, superseded ? undefined : detail, url)
      return final
    })
    if (outcome === undefined) return
    syncSoon(row.repo_id, row.pr_number)
    log.info("build finished", { app: row.app, sha: flight.sha, result: outcome })
  }

  /** Runs `afterDeploy` and fills the fields; a hook failure is the detail of `Ready, hook failed`. */
  async function afterReady(
    row: AppRow,
    flight: Flight,
    signal: AbortSignal,
  ): Promise<{ fields: CommentField[]; detail?: string }> {
    const ctx: TemplateContext = {
      url: `https://${row.spec.host}`,
      pr: row.pr_number,
      sha: flight.sha,
      branch: store.pr(row.repo_id, row.pr_number)?.branch ?? "",
      apps: Object.fromEntries(store.apps(row.repo_id, row.pr_number).map((r) => [r.app, `https://${r.spec.host}`])),
    }
    const hook = row.spec.config.hooks?.afterDeploy
    let detail: string | undefined
    if (hook) {
      const { allowedCidrs, resolve, ca } = options.probeOptions ?? {}
      const ran = await runHook("afterDeploy", hook, ctx, {
        fetch: hookFetch,
        secret: (name) => options.secret?.(row.repo_id, name),
        network: { allowedCidrs, resolve, ca },
        signal,
      })
      signal.throwIfAborted()
      if (ran.ok) ctx.hooks = { afterDeploy: ran.response }
      else detail = ran.detail
    }
    const fields = renderFields(row.spec.config.fields, ctx, (label, error) =>
      log.warn("field not filled", { app: row.app, label, error: String(error) }),
    )
    return detail === undefined ? { fields } : { fields, detail }
  }

  /** Lets the adapter deal with a broken build; false when it keeps an older build serving or can't say. */
  async function stopUnhealthy(connection: Connection, row: AppRow, signal: AbortSignal): Promise<boolean> {
    const adapter = connection.adapter
    if (!adapter.afterUnhealthy) return false
    try {
      return (await adapter.afterUnhealthy(row.app_ref!, signal)) === "stopped"
    } catch (error) {
      if (signal.aborted) throw error
      log.warn("could not stop the unhealthy preview", { app: row.app, error: String(error) })
      return false
    }
  }

  async function checkHealth(
    connection: Connection,
    row: AppRow,
    flight: Flight,
    signal: AbortSignal,
  ): Promise<{ ok: true } | { ok: false; detail: string; container: boolean }> {
    const host = row.spec.host
    const health = row.spec.config.health ?? "/"
    const path = health.startsWith("/") ? health : `/${health}`
    const adapter = connection.adapter
    const before = flight.containers
    const ref = row.app_ref!
    // The last answer of the container check; unknown when it never answered or the adapter can't list containers.
    let up: boolean | undefined
    const result = await probe({
      ...options.probeOptions,
      url: `https://${host}${path}`,
      allowedHost: host,
      ...(adapter.snapshotContainers && before
        ? {
            isNewContainer: async () => {
              up = newContainerUp(await adapter.snapshotContainers!(ref, signal), before)
              return up
            },
          }
        : {}),
    })
    signal.throwIfAborted()
    if (result.state === "ready") return { ok: true }
    const detail = result.error ?? `health check ${path} answered ${result.status}`
    return { ok: false, detail, container: up === false }
  }

  async function tearDown(connection: Connection, row: AppRow, signal: AbortSignal): Promise<void> {
    const adapter = connection.adapter
    let name: string | undefined
    try {
      name = appName(tag, { repoId: row.repo_id, pr: row.pr_number, app: row.app })
    } catch {}
    const ref = row.app_ref ?? (name ? (await adapter.list(tag, signal)).find((r) => r.name === name) : undefined)
    if (ref) await adapter.teardown(ref, signal)
    const moveTo = row.target_sha !== null ? row.spec.connection : undefined
    const moving = moveTo !== undefined && moveTo !== row.connection
    const done = transaction(db, () => {
      const patch = {
        status: "torn-down" as AppStatus,
        app_ref: null,
        url: null,
        stopped: 0,
        skip_reason: null,
        retry_at: null,
      }
      if (!store.update(row, patch, true)) return false
      if (ref && row.sha) report(row, row.sha, "torn-down")
      if (moving) {
        const torn = store.app(row.repo_id, row.pr_number, row.app)!
        const max = options.connection(moveTo)?.maxLiveApps ?? 20
        if (store.liveElsewhere(moveTo, row.repo_id, row.pr_number) >= max) {
          store.update(torn, {
            connection: moveTo,
            teardown: 0,
            status: "skipped",
            skip_reason: "cap",
            sha: row.target_sha,
            target_sha: null,
          })
          report(torn, row.target_sha!, "skipped", "skipped: cap")
        } else {
          store.update(torn, {
            connection: moveTo,
            teardown: 0,
            status: "queued",
            sha: row.target_sha,
            queued_at: now(),
            resubmitted: 0,
          })
        }
      }
      return true
    })
    if (!done) return
    if (moving) tickSoon(moveTo)
    syncSoon(row.repo_id, row.pr_number)
    if (ref) recheckCapped(row.connection)
    log.info("preview torn down", { app: name ?? row.app, existed: ref !== undefined })
  }

  /** A freed slot goes to PRs the cap turned away: each is evaluated again from its current state. */
  function recheckCapped(connection: string): void {
    for (const { repo_id, pr_number } of store.capped(connection)) {
      store.forget(repo_id, pr_number)
      schedule(`recheck:${repo_id}:${pr_number}`, RECHECK_JOB, { repoId: repo_id, pr: pr_number }, now())
    }
  }

  /**
   * Compares a bounded batch of open PRs with GitHub and handles any that moved without us hearing of it: a webhook
   * job that failed for good, or a `GET /pulls` that was stale right after a push.
   */
  async function reconcile(signal: AbortSignal): Promise<void> {
    // The successor exists before any GitHub call: a run that hangs past its job timeout never ends the chain.
    reconcileLater()
    try {
      // Kept across restarts, so PRs late in the order are still reached when the server restarts often.
      const reconciled = JSON.parse(store.meta(RECONCILE_CURSOR) ?? "[0,0]") as [number, number]
      let batch = store.openPrsAfter(...reconciled, reconcileBatch)
      if (batch.length < reconcileBatch) {
        const seen = new Set(batch.map((pr) => `${pr.repo_id}:${pr.pr_number}`))
        const wrapped = store.openPrsAfter(0, 0, reconcileBatch - batch.length)
        batch = [...batch, ...wrapped.filter((pr) => !seen.has(`${pr.repo_id}:${pr.pr_number}`))]
      }
      for (const stored of batch) {
        store.setMeta(RECONCILE_CURSOR, JSON.stringify([stored.repo_id, stored.pr_number]))
        if ((limited.get(stored.installation_id) ?? 0) > now()) continue
        const key = `${stored.repo_id}:${stored.pr_number}`
        try {
          const read = AbortSignal.any([signal, AbortSignal.timeout(RECONCILE_READ_MS)])
          const current = await currentPullRequest(coords(stored), stored.pr_number, read)
          missing.delete(key)
          // A lagging replica answers with an older PR than the event that set the head; acting on it rolls back.
          if (current.updatedAt < stored.head_at) continue
          const approved = stored.approved_sha === current.headSha ? current.headSha : null
          if (stored.seen !== "" && stored.seen === seenOf(current, approved)) continue
          log.info("reconcile found a change", { repo: stored.repo_id, pr: stored.pr_number, sha: current.headSha })
          await onPullRequest(current, signal)
        } catch (error) {
          if (signal.aborted) throw error
          if (error instanceof GitHubRateLimitError) {
            // Only this installation waits; the others have their own limits.
            limited.set(stored.installation_id, error.retryAt)
            log.warn("reconcile rate limited", { installation: stored.installation_id, retryAt: error.retryAt })
            continue
          }
          if (error instanceof GitHubNotFoundError) {
            const misses = (missing.get(key) ?? 0) + 1
            missing.set(key, misses)
            if (misses >= RETIRE_AFTER_MISSES) {
              missing.delete(key)
              log.warn("pull request gone from github; retiring it", { repo: stored.repo_id, pr: stored.pr_number })
              await onPullRequest(retired(stored), signal)
            }
            continue
          }
          log.warn("reconcile failed for a pull request", {
            repo: stored.repo_id,
            pr: stored.pr_number,
            error: String(error),
          })
        }
      }
      await discover(signal)
    } catch (error) {
      if (signal.aborted) throw error
      log.warn("reconcile stopped early", { error: String(error) })
    }
  }

  /**
   * Recovers lost deliveries: enqueues the normal `opened` flow for each recently updated open PR of an allowed repo
   * that is not stored as open. At most `discoverRepos` repos are listed per run, carrying on from the last one.
   */
  async function discover(signal: AbortSignal): Promise<void> {
    if (!options.discover) return
    const { installations, allowed } = options.discover
    const since = now() - (options.discoverWindowMs ?? DISCOVER_WINDOW_MS)
    const parked = (installationId: number) => (limited.get(installationId) ?? 0) > now()
    const park = (installationId: number, error: GitHubRateLimitError) => {
      limited.set(installationId, error.retryAt)
      log.warn("reconcile rate limited", { installation: installationId, retryAt: error.retryAt })
    }

    const targets: { installationId: number; raw: Record<string, unknown>; repo: DiscoveredRepo }[] = []
    for (const installationId of await installations(signal)) {
      if (parked(installationId)) continue
      try {
        const repos = await listPages<Record<string, unknown>>(
          installationId,
          "/installation/repositories",
          (body) => (body as { repositories?: Record<string, unknown>[] }).repositories ?? [],
          signal,
        )
        for (const raw of repos) {
          const repo = discovered(raw)
          if (repo && allowed(repo)) targets.push({ installationId, raw, repo })
        }
      } catch (error) {
        if (signal.aborted) throw error
        if (error instanceof GitHubRateLimitError) park(installationId, error)
        else log.warn("reconcile could not list repos", { installation: installationId, error: String(error) })
      }
    }

    // In repo id order from where the last run stopped, so every repo is reached however many there are.
    targets.sort((a, b) => a.repo.id - b.repo.id)
    const cursor = Number(store.meta(DISCOVER_CURSOR) ?? 0)
    const next = targets.findIndex((t) => t.repo.id > cursor)
    const ordered = next < 0 ? targets : [...targets.slice(next), ...targets.slice(0, next)]
    for (const { installationId, raw, repo } of ordered.slice(0, options.discoverRepos ?? 20)) {
      store.setMeta(DISCOVER_CURSOR, String(repo.id))
      if (parked(installationId)) continue
      const path = `/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}/pulls?state=open&sort=updated&direction=desc`
      let pulls: Record<string, unknown>[]
      try {
        // Newest first: a page ending before the window has nothing older worth reading.
        pulls = await listPages<Record<string, unknown>>(
          installationId,
          path,
          (body) => body as [],
          signal,
          (page) => {
            const last = page.at(-1)
            return last !== undefined && !(Date.parse(String(last.updated_at)) >= since)
          },
        )
      } catch (error) {
        if (signal.aborted) throw error
        if (error instanceof GitHubRateLimitError) park(installationId, error)
        // One repo GitHub refuses (gone since the listing, no access) does not hide the others.
        else log.warn("reconcile could not list pull requests", { repo: repo.id, error: String(error) })
        continue
      }
      for (const pull of pulls) {
        const number = Number(pull.number)
        if (!(Date.parse(String(pull.updated_at)) >= since)) continue
        // A PR stored as closed but open on GitHub lost its `reopened`.
        if (store.pr(repo.id, number)?.open === 1) continue
        log.info("reconcile found a pull request it missed", { repo: repo.id, pr: number })
        const payload = {
          action: "opened",
          number,
          pull_request: pull,
          repository: raw,
          installation: { id: installationId },
        }
        const delivery = `reconcile:${repo.id}:${number}`
        schedule(delivery, "github.pull_request", { delivery, event: "pull_request", payload }, now())
      }
    }
  }

  function discovered(raw: Record<string, unknown>): DiscoveredRepo | undefined {
    const owner = raw.owner as { id?: unknown; login?: unknown } | undefined
    const repo = { id: raw.id, ownerId: owner?.id, owner: owner?.login, name: raw.name }
    const ids = [repo.id, repo.ownerId].every((v) => typeof v === "number" && Number.isSafeInteger(v) && v > 0)
    return ids && typeof repo.owner === "string" && typeof repo.name === "string" ? (repo as DiscoveredRepo) : undefined
  }

  /**
   * Reads up to DISCOVER_PAGES pages of 100, or until `enough` says so. A listing that may go on is logged only when
   * one more item exists past the last page.
   */
  async function listPages<T>(
    installationId: number,
    path: string,
    items: (body: unknown) => T[],
    signal: AbortSignal,
    enough: (page: T[]) => boolean = () => false,
  ): Promise<T[]> {
    const sep = path.includes("?") ? "&" : "?"
    const get = (query: string) =>
      options
        .github(installationId, AbortSignal.any([signal, AbortSignal.timeout(RECONCILE_READ_MS)]))
        .request("GET", `${path}${sep}${query}`)
    const all: T[] = []
    for (let page = 1; page <= DISCOVER_PAGES; page++) {
      const batch = items(await get(`per_page=100&page=${page}`))
      all.push(...batch)
      if (batch.length < 100 || enough(batch)) return all
    }
    if (items(await get(`per_page=1&page=${DISCOVER_PAGES * 100 + 1}`)).length > 0)
      log.warn("listing cut short", { installation: installationId, path, items: all.length })
    return all
  }

  /** A PR GitHub no longer shows (deleted repo, revoked access) is handled as closed, so its previews go. */
  function retired(stored: PrRow): PullRequestView {
    return {
      repo: coords(stored),
      number: stored.pr_number,
      headSha: stored.head_sha,
      baseSha: stored.head_sha,
      branch: stored.branch,
      fork: stored.fork === 1,
      draft: false,
      bot: false,
      open: false,
      updatedAt: stored.head_at,
    }
  }

  function reconcileLater(delay = reconcileMs): void {
    if (reconcileMs > 0) schedule("reconcile", RECONCILE_JOB, {}, now() + delay)
  }

  async function recheck(repoId: number, number: number, signal: AbortSignal): Promise<void> {
    const pr = store.pr(repoId, number)
    if (pr?.open) await onPullRequest(await currentPullRequest(coords(pr), number, signal), signal)
  }

  // GitHub writes, serialised and debounced per PR

  /** GitHub refused the write itself (403, 422, ...): retrying the same request will not change the answer. */
  const refused = (error: unknown): boolean =>
    error instanceof GitHubError &&
    !(error instanceof GitHubRateLimitError) &&
    error.status >= 400 &&
    error.status < 500 &&
    error.status !== 429

  async function sync(repoId: number, number: number, signal: AbortSignal): Promise<void> {
    const key = `sync:${repoId}:${number}`
    let error: unknown
    let unsent = false
    try {
      unsent = await write(repoId, number, signal)
    } catch (caught) {
      if (signal.aborted) throw caught
      if (caught instanceof GitHubNotFoundError) {
        log.warn("pull request gone from github; its writes are dropped", { repo: repoId, pr: number })
        store.dropOutbox(repoId, number)
        syncHold.delete(key)
        return
      }
      error = caught
    }
    if (error === undefined && !unsent) {
      syncHold.delete(key)
      if ((store.pr(repoId, number)?.sync_failures ?? 0) > 0) store.syncFailures(repoId, number, 0)
      return
    }
    const failures = (store.pr(repoId, number)?.sync_failures ?? 0) + 1
    store.syncFailures(repoId, number, failures)
    // Outbox writes count their own tries; only a comment that keeps failing stops the retries.
    if (error !== undefined && failures >= (refused(error) ? REFUSED_TRIES : WRITE_TRIES)) {
      // The next report for the PR tries once more; until then nothing is sent.
      log.warn("github writes keep failing; waiting for the next change", {
        repo: repoId,
        pr: number,
        error: String(error),
      })
      syncHold.delete(key)
      return
    }
    if (error !== undefined)
      log.warn("github write failed; retrying", { repo: repoId, pr: number, error: String(error) })
    const retryAt = error instanceof GitHubRateLimitError ? error.retryAt : 0
    const at = Math.max(now() + backoff(SYNC_RETRY_MS, failures), retryAt)
    syncHold.set(key, at)
    schedule(key, SYNC_JOB, { repoId, pr: number }, at)
  }

  /** True when some outbox writes failed and wait for a retry. */
  async function write(repoId: number, number: number, signal: AbortSignal): Promise<boolean> {
    const pr = store.pr(repoId, number)
    if (!pr) return false
    const client = options.github(pr.installation_id, signal)
    const repo: RepoRef = { owner: pr.owner, repo: pr.repo }
    // An app whose write failed keeps its later writes back, so they reach GitHub in order.
    const blocked = new Set<string>()
    let unsent = false
    for (const entry of store.outbox(repoId, number)) {
      if (blocked.has(entry.app)) continue
      try {
        await send(client, repo, entry)
      } catch (error) {
        if (signal.aborted || error instanceof GitHubRateLimitError) throw error
        const context = { repo: repoId, pr: number, app: entry.app, sha: entry.sha, status: entry.status }
        if (error instanceof GitHubNotFoundError) log.warn("github object gone; write dropped", context)
        else if (store.attempted(entry.id) < (refused(error) ? REFUSED_TRIES : WRITE_TRIES)) {
          blocked.add(entry.app)
          log.warn("github write failed; retrying", { ...context, error: String(error) })
          unsent = true
          continue
        } else log.warn("github write keeps failing; dropped", { ...context, error: String(error) })
      }
      store.sent(entry.id)
    }

    const rows = store.apps(repoId, number)
    if (rows.length > 0) {
      const apps = rows.map((row): CommentApp => {
        const app: CommentApp = { name: row.app, status: row.status, updatedAt: new Date(row.updated_at).toISOString() }
        const position = row.status === "queued" ? queuePosition(row) : undefined
        if (position) app.queuePosition = position
        if (row.skip_reason && row.status === "skipped") app.skipReason = row.skip_reason
        if (row.url) app.url = row.url
        if (row.stopped && (row.status === "unhealthy" || row.status === "failed")) app.stopped = true
        if (row.fields?.length && (row.status === "ready" || row.status === "hook-failed")) app.fields = row.fields
        return app
      })
      const comment = await upsertComment<IssueComment>(client, {
        repo,
        pr: number,
        body: renderComment({ version: 1, sha: pr.head_sha, branch: pr.branch, apps }),
        findSticky: (comments) => findStickyComment(comments, client.appId),
        knownId: pr.comment_id,
      })
      if (!comment) {
        log.warn("sticky comment not in the first comment pages; not posting another", { repo: repoId, pr: number })
      } else if (comment.id !== pr.comment_id) store.saveCommentId(repoId, number, comment.id)
    }
    return unsent
  }

  async function send(client: GitHubClient, repo: RepoRef, entry: OutboxRow): Promise<void> {
    const { repo_id: repoId, pr_number: number } = entry
    const status = entry.status as PreviewStatus
    const known = store.objects(repoId, number, entry.app, entry.sha)
    const checkRunId = await upsertCheckRun(client, {
      repo,
      sha: entry.sha,
      app: entry.app,
      status,
      ...(known?.check_run_id ? { checkRunId: known.check_run_id } : {}),
      ...(entry.url ? { previewUrl: entry.url } : {}),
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
      const description = DESCRIPTIONS[status]
      await setDeploymentStatus(client, {
        repo,
        deploymentId,
        status,
        ...(entry.url ? { environmentUrl: entry.url } : {}),
        ...(description ? { description } : {}),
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
    if (job.kind === RECHECK_JOB) return recheck(Number(payload.repoId), Number(payload.pr), signal)
    if (job.kind === RECONCILE_JOB) return reconcile(signal)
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
    if (event.kind === "deploy_command") {
      return onDeployCommand(
        event.repo,
        event.number,
        event.login,
        event.createdAt,
        event.sha,
        event.malformed === true,
        signal,
      )
    }
    // Deliveries arrive out of order, so the payload only says which PR changed; its current state comes from GitHub.
    return onPullRequest(await currentPullRequest(event.pr.repo, event.pr.number, signal), signal)
  }

  async function currentPullRequest(repo: RepoCoords, number: number, signal: AbortSignal): Promise<PullRequestView> {
    const client = options.github(repo.installationId, signal)
    const path = `/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}/pulls/${number}`
    return readPullRequest(repo, await client.request("GET", path))
  }

  function resume(): void {
    for (const connection of store.pendingConnections()) tickSoon(connection)
    for (const { repo_id, pr_number } of store.outboxPrs()) syncSoon(repo_id, pr_number)
    // Soon after boot rather than a full interval: webhooks lost while the server was down are found first.
    reconcileLater(Math.min(reconcileMs, BOOT_RECONCILE_MS))
  }
  resume()

  return { handler: handle, resume }
}
