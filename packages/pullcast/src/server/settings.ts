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

/** Owners (every repo they have) and `owner/name` repos that may build previews; lowercase. */
export interface Allowlist {
  accounts: string[]
  repos: string[]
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
  const allow = raw ? (JSON.parse(raw) as Allowlist) : { accounts: [], repos: [] }
  return { ...(domain ? { domain } : {}), ...(serverId ? { serverId } : {}), allow }
}

/** An empty allowlist allows nothing: installing the App never starts builds on its own. */
export function isRepoAllowed(allow: Allowlist, owner: string, name: string): boolean {
  const account = owner.toLowerCase()
  return allow.accounts.includes(account) || allow.repos.includes(`${account}/${name.toLowerCase()}`)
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
export function parseAllowlist(raw: string): { ok: true; allow: Allowlist } | { ok: false; bad: string[] } {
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
