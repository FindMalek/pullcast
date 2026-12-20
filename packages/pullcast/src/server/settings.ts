import type { DatabaseSync } from "node:sqlite"
import type { SecretStore } from "./secrets.ts"

const SETTINGS = "settings"
const PROVIDER = "provider:dokploy"
const MAX_ALLOW_ENTRIES = 500

/** Same rule as `{ secret }` names in the config, so every stored secret can be referenced. */
export const SECRET_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/
export const MAX_SECRET_BYTES = 8 * 1024
const ACCOUNT = /^[a-z0-9](?:[a-z0-9]|-(?=[a-z0-9])){0,38}$/
const REPO = /^[a-z0-9._-]{1,100}$/
const SERVER_ID = /^[A-Za-z0-9_-]{1,64}$/

/** The secret store scope `{ secret }` config values and log masking read for one repo. */
export const repoScope = (repoId: number): string => `repo:${repoId}`

/** Owner logins (every repo they have) and `owner/name` repos, lowercase, as typed on the admin page. */
export interface AllowNames {
  accounts: string[]
  repos: string[]
}

/** One allowed account or repo, pinned to its GitHub id when it was saved; `name` is what the admin typed. */
export interface AllowEntry {
  kind: "account" | "repo"
  id: number
  name: string
}

export interface Allowlist {
  entries: AllowEntry[]
  /** Names saved before entries carried ids. They allow nothing until the list is saved again. */
  legacy: string[]
}

/** A repo as an event names it; the ids are what the allowlist matches, the names are only for logs. */
export interface RepoRef {
  id?: number
  ownerId?: number
  owner: string
  name: string
}

export interface Settings {
  /** Base of preview hosts, e.g. `preview.example.com` for `web-pr-12.preview.example.com`. */
  domain?: string
  /** Dokploy server to build on; none means Dokploy's own host. */
  serverId?: string
  allow: Allowlist
}

export function readSettings(secrets: SecretStore): Settings {
  const domain = secrets.get(SETTINGS, "domain")
  const serverId = secrets.get(PROVIDER, "server_id")
  const raw = secrets.get(SETTINGS, "allowlist")
  const allow = readAllowlist(raw)
  return { ...(domain ? { domain } : {}), ...(serverId ? { serverId } : {}), allow }
}

function readAllowlist(raw: string | undefined): Allowlist {
  if (!raw) return { entries: [], legacy: [] }
  const stored = JSON.parse(raw) as Partial<Allowlist & AllowNames>
  if (Array.isArray(stored.entries)) return { entries: stored.entries, legacy: [] }
  // Saved by name only, before ids: a name can be renamed or transferred onto, so none of these count any more.
  return { entries: [], legacy: [...(stored.accounts ?? []), ...(stored.repos ?? [])] }
}

/**
 * The entry that lets this repo build, matched on GitHub ids only: a repo renamed or transferred onto an allowed
 * name does not match. An empty allowlist allows nothing, so installing the App never starts builds on its own.
 */
export function allowedBy(allow: Allowlist, repo: RepoRef): AllowEntry | undefined {
  return allow.entries.find((e) =>
    e.kind === "repo" ? repo.id !== undefined && e.id === repo.id : repo.ownerId !== undefined && e.id === repo.ownerId,
  )
}

export function isRepoAllowed(allow: Allowlist, repo: RepoRef): boolean {
  return allowedBy(allow, repo) !== undefined
}

/** The admin-facing list: the names each entry was saved under, then any legacy names still to be saved again. */
export function allowlistText(allow: Allowlist): string {
  return [...allow.entries.map((e) => e.name), ...allow.legacy].join("\n")
}

export function parseDomain(raw: string): string | undefined {
  const domain = raw.trim().toLowerCase().replace(/\.$/, "")
  if (domain.length > 200) return undefined
  const labels = domain.split(".")
  if (labels.length < 2) return undefined
  const label = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/
  if (!labels.every((l) => label.test(l)) || /^\d+$/.test(labels.at(-1) ?? "")) return undefined
  return domain
}

export function parseServerId(raw: string): string | undefined | null {
  const id = raw.trim()
  if (id === "") return null
  return SERVER_ID.test(id) ? id : undefined
}

/** One entry per line: `owner` or `owner/repo`. Returns the bad lines when any are invalid. */
export function parseAllowlist(raw: string): { ok: true; allow: AllowNames } | { ok: false; bad: string[] } {
  const accounts = new Set<string>()
  const repos = new Set<string>()
  const bad: string[] = []
  const lines = raw
    .split(/[\r\n,]+/)
    .map((l) => l.trim().toLowerCase())
    .filter(Boolean)
  for (const line of lines) {
    const [owner, name, ...rest] = line.split("/")
    if (rest.length > 0 || !owner || !ACCOUNT.test(owner)) bad.push(line)
    else if (name === undefined) accounts.add(owner)
    else if (REPO.test(name) && name !== "." && name !== "..") repos.add(`${owner}/${name}`)
    else bad.push(line)
  }
  if (accounts.size + repos.size > MAX_ALLOW_ENTRIES) bad.push(`more than ${MAX_ALLOW_ENTRIES} entries`)
  if (bad.length > 0) return { ok: false, bad }
  return { ok: true, allow: { accounts: [...accounts].sort(), repos: [...repos].sort() } }
}

export function saveSettings(
  secrets: SecretStore,
  patch: { domain?: string; serverId?: string | null; allow?: Allowlist },
): void {
  if (patch.domain !== undefined) secrets.set(SETTINGS, "domain", patch.domain)
  if (patch.serverId === null) secrets.delete(PROVIDER, "server_id")
  else if (patch.serverId !== undefined) secrets.set(PROVIDER, "server_id", patch.serverId)
  if (patch.allow) secrets.set(SETTINGS, "allowlist", JSON.stringify(patch.allow))
}

/** Repo ids with secrets, mapped to the `owner/name` they were set under, for the admin page. */
export function readRepoNames(secrets: SecretStore): Record<string, string> {
  const raw = secrets.get(SETTINGS, "repo_names")
  return raw ? (JSON.parse(raw) as Record<string, string>) : {}
}

export function setRepoSecret(
  secrets: SecretStore,
  repo: { id: number; fullName: string },
  name: string,
  value: string,
) {
  secrets.set(repoScope(repo.id), name, value)
  const names = readRepoNames(secrets)
  names[String(repo.id)] = repo.fullName
  secrets.set(SETTINGS, "repo_names", JSON.stringify(names))
}

export function isRepoName(owner: string, name: string): boolean {
  const repo = name.toLowerCase()
  return ACCOUNT.test(owner.toLowerCase()) && REPO.test(repo) && repo !== "." && repo !== ".."
}

/** False when there was nothing to delete; forgets the repo's name once its last secret is gone. */
export function deleteRepoSecret(secrets: SecretStore, repoId: number, name: string): boolean {
  if (!secrets.delete(repoScope(repoId), name)) return false
  if (secrets.names(repoScope(repoId)).length === 0) {
    const names = readRepoNames(secrets)
    delete names[String(repoId)]
    secrets.set(SETTINGS, "repo_names", JSON.stringify(names))
  }
  return true
}

/** What `{ secret: name }` in a repo's config resolves to. */
export function repoSecret(secrets: SecretStore, repoId: number, name: string): string | undefined {
  return SECRET_NAME.test(name) ? secrets.get(repoScope(repoId), name) : undefined
}

export interface RefusedEvents {
  count: number
  /** The latest repos refused, newest first. */
  repos: string[]
}

const REFUSED_KEY = "refused_events"
const REFUSED_DELIVERIES = 100

interface StoredRefused extends RefusedEvents {
  /** Recent delivery ids, so a redelivery of a dropped event is counted once. */
  deliveries?: string[]
}

function readStoredRefused(db: DatabaseSync): StoredRefused {
  const row = db.prepare("SELECT value FROM meta WHERE key = ?").get(REFUSED_KEY) as { value: unknown } | undefined
  return row ? (JSON.parse(String(row.value)) as StoredRefused) : { count: 0, repos: [] }
}

function writeRefused(db: DatabaseSync, value: StoredRefused): void {
  db.prepare("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value").run(
    REFUSED_KEY,
    JSON.stringify(value),
  )
}

/** Counts events the allowlist dropped, so the admin page can say why a PR got nothing. */
export function recordRefused(db: DatabaseSync, repos: readonly string[], delivery: string): void {
  const current = readStoredRefused(db)
  const deliveries = current.deliveries ?? []
  if (deliveries.includes(delivery)) return
  writeRefused(db, {
    count: current.count + 1,
    repos: [...new Set([...repos, ...current.repos])].slice(0, 5),
    deliveries: [delivery, ...deliveries].slice(0, REFUSED_DELIVERIES),
  })
}

export function readRefused(db: DatabaseSync): RefusedEvents {
  const { count, repos } = readStoredRefused(db)
  return { count, repos }
}

/** Drops the repos a saved allowlist now lets through; the notice goes once none of the listed ones is left. */
export function forgetAllowedRefused(db: DatabaseSync, allowed: (repo: string) => boolean): void {
  const current = readStoredRefused(db)
  const repos = current.repos.filter((repo) => !allowed(repo))
  if (repos.length === current.repos.length) return
  if (repos.length === 0) clearRefused(db)
  else writeRefused(db, { ...current, repos })
}

export function clearRefused(db: DatabaseSync): void {
  db.prepare("DELETE FROM meta WHERE key = ?").run(REFUSED_KEY)
}

const SEEN_KEY = "allow_seen_names"

const writeMeta = (db: DatabaseSync, key: string, value: unknown) =>
  db
    .prepare("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value")
    .run(key, JSON.stringify(value))

/** Records the name GitHub now uses for an allowed entry, or forgets it once the entry goes by its saved name again. */
export function recordSeenName(db: DatabaseSync, entry: AllowEntry, current: string): void {
  const seen = readSeenNames(db)
  const key = `${entry.kind}:${entry.id}`
  const next = current === entry.name ? undefined : current
  if (seen[key] === next) return
  if (next === undefined) delete seen[key]
  else seen[key] = next
  writeMeta(db, SEEN_KEY, seen)
}

const ID_CHANGED_KEY = "allow_id_changed"

/** Entries whose saved name now belongs to another GitHub id, as a recreated repo or account would. */
export function readIdChanges(db: DatabaseSync): Set<string> {
  const row = db.prepare("SELECT value FROM meta WHERE key = ?").get(ID_CHANGED_KEY) as { value: unknown } | undefined
  return new Set(row ? (JSON.parse(String(row.value)) as string[]) : [])
}

/** Drops the flags of entries no longer saved; a kept entry keeps its id, so its flag still holds. */
export function clearIdChanges(db: DatabaseSync, kept: Allowlist): void {
  const keys = new Set(kept.entries.map((e) => `${e.kind}:${e.id}`))
  const changed = readIdChanges(db)
  const left = [...changed].filter((k) => keys.has(k))
  if (left.length !== changed.size) writeMeta(db, ID_CHANGED_KEY, left)
}

function recordIdChange(db: DatabaseSync, allow: Allowlist, repo: RepoRef): void {
  const owner = repo.owner.toLowerCase()
  const full = `${owner}/${repo.name.toLowerCase()}`
  const changed = readIdChanges(db)
  const size = changed.size
  for (const e of allow.entries) {
    const other =
      e.kind === "repo"
        ? e.name === full && repo.id !== undefined && repo.id !== e.id
        : e.name === owner && repo.ownerId !== undefined && repo.ownerId !== e.id
    if (other) changed.add(`${e.kind}:${e.id}`)
  }
  if (changed.size !== size) writeMeta(db, ID_CHANGED_KEY, [...changed])
}

export function readSeenNames(db: DatabaseSync): Record<string, string> {
  const row = db.prepare("SELECT value FROM meta WHERE key = ?").get(SEEN_KEY) as { value: unknown } | undefined
  return row ? (JSON.parse(String(row.value)) as Record<string, string>) : {}
}

/** The gate the webhook route uses: match by id, and note when an allowed entry now goes by another name. */
export function checkRepo(db: DatabaseSync, allow: Allowlist, repo: RepoRef): boolean {
  const entry = allowedBy(allow, repo)
  if (!entry) {
    recordIdChange(db, allow, repo)
    return false
  }
  const current = (entry.kind === "repo" ? `${repo.owner}/${repo.name}` : repo.owner).toLowerCase()
  recordSeenName(db, entry, current)
  return true
}
