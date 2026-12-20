import { Readable } from "node:stream"
import { pipeline } from "node:stream/promises"
import { createGunzip } from "node:zlib"
import { type GitHubClient, GitHubRedirectError } from "../github/index.ts"
import type { RepoCoords, SourceArchive, SourceFetcher } from "../orchestrator/types.ts"
import { MAX_APP_NAME_LENGTH } from "../providers/types.ts"
import { SourceError } from "./errors.ts"
import { readTar, type TarEntry } from "./tar.ts"
import { writeZip, type ZipEntry } from "./zip.ts"

export { SourceError } from "./errors.ts"

export interface SourceLimits {
  /** Compressed tarball bytes; spec: Dokploy buffers the whole upload, so 200 MB. */
  maxDownloadBytes: number
  /**
   * Every file is held in memory, so this bounds the file bodies (symlink copies share them). The real per-fetch peak
   * is higher: these bodies, plus the zip's parts and their final concatenated copy (2 x `maxZipBytes`), plus per-file
   * overhead. At the defaults the worst measured case, 38k random 5000-byte files, peaks near 1 GB RSS.
   */
  maxUnpackedBytes: number
  /** Files and symlinks; directories are not counted. */
  maxEntries: number
  maxZipBytes: number
}

export const DEFAULT_SOURCE_LIMITS: SourceLimits = {
  maxDownloadBytes: 200 * 1024 * 1024,
  maxUnpackedBytes: 256 * 1024 * 1024,
  maxEntries: 50_000,
  maxZipBytes: 200 * 1024 * 1024,
}

/** Each limit that is not a finite positive number falls back to its default, so a bad setting never lifts a cap. */
function sourceLimits(limits: Partial<SourceLimits> = {}): SourceLimits {
  const out = { ...DEFAULT_SOURCE_LIMITS }
  for (const key of Object.keys(out) as (keyof SourceLimits)[]) {
    const value = limits[key]
    if (typeof value === "number" && Number.isFinite(value) && value > 0) out[key] = value
  }
  return out
}

const CODELOAD = "codeload.github.com"
const SHA = /^[0-9a-f]{40}$/
const MAX_LINK_HOPS = 40
const MAX_PATH_BYTES = 400
const MAX_COMPONENT_BYTES = 255
const MAX_DEPTH = 64
const MAX_TARGET_BYTES = 4096
const MAX_SKIPPED = 50
const MAX_NOTE_CHARS = 200

// TODO(#60): move to the Dokploy adapter as a `pathAllowed` capability, so each provider brings its own rule.
const DOKPLOY_PATH = /^[\w/. :[\]+@~(),=%-]{1,500}$/
// Dokploy appends `-` and 6 random characters to the app name.
const DOKPLOY_CODE_DIR = `/etc/dokploy/applications/${"x".repeat(MAX_APP_NAME_LENGTH + 7)}/code/`

/**
 * Whether Dokploy (v0.31.4 `unzipDrop`) extracts a zip entry: it checks every full path against an allowlist and
 * aborts the whole upload on the first miss, after wiping the code folder, and drops `__MACOSX` entries.
 */
export function dokployPathAllowed(path: string): boolean {
  return !path.startsWith("__MACOSX") && DOKPLOY_PATH.test(DOKPLOY_CODE_DIR + path)
}

/**
 * The repo-relative path with the archive's top-level folder removed, or null when the path is unsafe anywhere a
 * zip might be extracted: absolute, drive-lettered, backslashed, `..`, empty or control-character components.
 */
export function repoPath(raw: string): string | null {
  if (/[\\\0]/.test(raw) || raw.startsWith("/")) return null
  let end = raw.length
  while (end > 0 && raw[end - 1] === "/") end--
  const parts = raw.slice(0, end).split("/")
  parts.shift()
  if (parts.length === 0) return null
  for (const part of parts) {
    if (part === "" || part === "." || part === ".." || /^[A-Za-z]:/.test(part) || /\p{Cc}/u.test(part)) return null
  }
  return parts.join("/")
}

/** Throws when a path in the archive is longer or deeper than any real checkout has, before any work on it. */
function checkSize(path: string): void {
  const parts = path.split("/")
  const fail =
    Buffer.byteLength(path) > MAX_PATH_BYTES
      ? `is over ${MAX_PATH_BYTES} bytes`
      : parts.length > MAX_DEPTH
        ? `is over ${MAX_DEPTH} folders deep`
        : parts.some((part) => Buffer.byteLength(part) > MAX_COMPONENT_BYTES)
          ? `has a name over ${MAX_COMPONENT_BYTES} bytes`
          : null
  if (fail) throw new SourceError(`repo path ${clip(path, 100)} ${fail}`)
}

/** Joins a symlink target onto the link's folder; null when it is absolute or climbs out of the repo. */
function joinLink(link: string, target: string): string | null {
  if (target === "" || target.startsWith("/") || /[\\\0]/.test(target) || /^[A-Za-z]:/.test(target)) return null
  const out = link.split("/").slice(0, -1)
  for (const part of target.split("/")) {
    if (part === "" || part === ".") continue
    if (part === "..") {
      if (out.length === 0) return null
      out.pop()
    } else out.push(part)
  }
  return out.join("/")
}

/** Control characters stripped and cut to `max` characters, so a hostile name cannot flood or forge a report. */
function clip(text: string, max: number): string {
  const chars = Array.from(text.slice(0, max * 2 + 2).replace(/\p{Cc}/gu, ""))
  return chars.length > max ? `${chars.slice(0, max - 1).join("")}…` : chars.join("")
}

/** At most `MAX_SKIPPED` notes of at most `MAX_NOTE_CHARS` characters; the last one counts the rest. */
class Skipped {
  private readonly notes: string[] = []
  private total = 0

  add(path: string, reason: string, target?: string): void {
    this.total++
    if (this.notes.length >= MAX_SKIPPED) return
    const what = target === undefined ? clip(path, 120) : `${clip(path, 80)} -> ${clip(target, 60)}`
    this.notes.push(clip(`${what} (${reason})`, MAX_NOTE_CHARS))
  }

  list(): string[] {
    if (this.total <= MAX_SKIPPED) return [...this.notes]
    return [...this.notes.slice(0, MAX_SKIPPED - 1), `${this.total - (MAX_SKIPPED - 1)} more`]
  }
}

interface FileData {
  data: Buffer
  mode: number
}

interface Node {
  path: string
  children?: Map<string, Node>
  file?: FileData
  link?: string
}

/** What a path leads to: a node, null when a symlink on the way escapes or loops, undefined when nothing is there. */
type Found = Node | null | undefined

interface Tree {
  files: Map<string, FileData>
  links: Map<string, string>
  skipped: Skipped
}

function buildTrie(tree: Tree, maxNodes: number): Node {
  const root: Node = { path: "" }
  let nodes = 0
  const insert = (path: string): Node => {
    let node = root
    for (const part of path.split("/")) {
      node.children ??= new Map()
      let child = node.children.get(part)
      if (!child) {
        if (++nodes > maxNodes) throw new SourceError(`repo has too many path components (over ${maxNodes})`)
        child = { path: node.path === "" ? part : `${node.path}/${part}` }
        node.children.set(part, child)
      }
      node = child
    }
    return node
  }
  for (const [path, file] of tree.files) insert(path).file = file
  for (const [path, target] of tree.links) insert(path).link = target
  return root
}

interface Resolved {
  found: Found
  /** Links followed, this one included, to get there. */
  hops: number
}

const TOO_DEEP = Symbol("too deep")

/**
 * Resolves paths through symlinks in time linear in the path. A result is cached only when it does not depend on how
 * deep the lookup started, so the outcome for a link never depends on the order links are visited in.
 */
function resolver(root: Node): (link: Node) => Found {
  const memo = new Map<Node, Resolved>()
  const tooDeepFrom = new Map<Node, number>()
  const active = new Set<Node>()
  const lookup = (path: string, depth: number): Resolved | typeof TOO_DEEP => {
    let node = root
    let hops = 0
    for (const part of path === "" ? [] : path.split("/")) {
      const child = node.children?.get(part)
      if (!child) return { found: undefined, hops }
      if (child.link === undefined) {
        node = child
        continue
      }
      const target = follow(child, depth)
      if (target === TOO_DEEP) return TOO_DEEP
      hops = Math.max(hops, target.hops)
      if (!target.found) return { found: target.found, hops }
      node = target.found
    }
    return { found: node, hops }
  }
  const follow = (link: Node, depth: number): Resolved | typeof TOO_DEEP => {
    const known = memo.get(link)
    if (known) return depth + known.hops > MAX_LINK_HOPS ? TOO_DEEP : known
    if (depth >= MAX_LINK_HOPS || depth >= (tooDeepFrom.get(link) ?? Number.POSITIVE_INFINITY)) return TOO_DEEP
    if (active.has(link)) return { found: null, hops: 0 }
    active.add(link)
    const joined = joinLink(link.path, link.link!)
    const inner = joined === null ? { found: null, hops: 0 } : lookup(joined, depth + 1)
    active.delete(link)
    if (inner === TOO_DEEP) {
      tooDeepFrom.set(link, depth)
      return TOO_DEEP
    }
    const resolved = { found: inner.found, hops: inner.hops + 1 }
    memo.set(link, resolved)
    return resolved
  }
  return (link) => {
    const resolved = follow(link, 0)
    return resolved === TOO_DEEP ? null : resolved.found
  }
}

/**
 * The files to zip, symlinks replaced by copies of what they point at inside the repo, links inside linked folders
 * included. Links that escape, loop or dangle are left out and noted.
 */
function materialize(tree: Tree, limits: SourceLimits, signal?: AbortSignal): Map<string, FileData> {
  signal?.throwIfAborted()
  const root = buildTrie(tree, limits.maxEntries * 4)
  const follow = resolver(root)
  const out = new Map<string, FileData>()
  const walking: string[] = []
  let bytes = 0
  let visits = 0

  const emit = (path: string, file: FileData) => {
    bytes += file.data.length
    if (bytes > limits.maxUnpackedBytes) {
      throw new SourceError(`repo is over ${limits.maxUnpackedBytes} bytes once symlinks are resolved`)
    }
    out.set(path, file)
    if (out.size > limits.maxEntries) throw new SourceError(`repo has over ${limits.maxEntries} files`)
  }
  const loops = (dir: string) => walking.some((path) => dir === "" || path === dir || path.startsWith(`${dir}/`))

  const walk = (dir: Node, at: string) => {
    walking.push(dir.path)
    for (const [name, child] of dir.children ?? []) {
      if (++visits > limits.maxEntries * 4) {
        throw new SourceError(`repo symlinks expand to over ${limits.maxEntries * 4} entries`)
      }
      if (visits % 4096 === 0) signal?.throwIfAborted()
      const path = at === "" ? name : `${at}/${name}`
      if (Buffer.byteLength(path) > MAX_PATH_BYTES) {
        tree.skipped.add(path, `over ${MAX_PATH_BYTES} bytes once symlinks are resolved`)
        continue
      }
      if (child.link === undefined) {
        if (child.file) emit(path, child.file)
        if (child.children) walk(child, path)
        continue
      }
      const target = follow(child)
      if (target === null) tree.skipped.add(path, "points outside the repo or loops", child.link)
      else if (target === undefined) tree.skipped.add(path, "target missing", child.link)
      else if (target.file) emit(path, target.file)
      else if (loops(target.path)) tree.skipped.add(path, "points outside the repo or loops", child.link)
      else walk(target, path)
    }
    walking.pop()
  }
  walk(root, "")
  return out
}

function narrow(
  files: Map<string, FileData>,
  root: string | undefined,
  pathAllowed: (path: string) => boolean,
  skipped: Skipped,
): ZipEntry[] {
  const entries: ZipEntry[] = []
  let refused = 0
  const clean = (root ?? "")
    .split("/")
    .filter((part) => part !== "" && part !== ".")
    .join("/")
  if (clean !== "" && repoPath(`x/${clean}`) !== clean) throw new SourceError(`context ${root} is not a repo path`)
  const prefix = clean === "" ? "" : `${clean}/`
  for (const [path, file] of [...files].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    if (!path.startsWith(prefix)) continue
    const inZip = path.slice(prefix.length)
    if (!pathAllowed(inZip)) {
      refused++
      skipped.add(inZip, "name the provider cannot extract")
    } else entries.push({ path: inZip, data: file.data, mode: file.mode })
  }
  const where = clean ? `context ${clean}` : "repo"
  if (entries.length === 0 && refused > 0) {
    throw new SourceError(`${where} has only files whose names the provider cannot extract (${refused})`)
  }
  if (entries.length === 0) throw new SourceError(`${where} has no files`)
  return entries
}

export interface BuildOptions {
  limits?: Partial<SourceLimits>
  /** Keep only this folder, as the zip's root. */
  root?: string
  /**
   * Whether the provider can extract a zip entry with this path. Entries it cannot are left out with a note rather
   * than failing the build, since one odd file name rarely matters to the build. Defaults to Dokploy's rule.
   */
  pathAllowed?: (path: string) => boolean
  signal?: AbortSignal
}

/** Turns a gzipped GitHub tarball stream into a symlink-free zip, enforcing every cap while it streams. */
export async function tarballToZip(
  gzipped: AsyncIterable<Uint8Array>,
  options: BuildOptions = {},
): Promise<SourceArchive> {
  const limits = sourceLimits(options.limits)
  const tree: Tree = { files: new Map(), links: new Map(), skipped: new Skipped() }
  let downloaded = 0
  async function* capped() {
    for await (const chunk of gzipped) {
      downloaded += chunk.byteLength
      if (downloaded > limits.maxDownloadBytes) {
        throw new SourceError(`repo tarball is over ${limits.maxDownloadBytes} bytes`)
      }
      yield chunk
    }
  }
  await pipeline(
    Readable.from(capped()),
    createGunzip(),
    async (unzipped: AsyncIterable<Uint8Array>) => {
      for await (const entry of readTar(unzipped, {
        maxBytes: limits.maxUnpackedBytes,
        maxEntries: limits.maxEntries,
      })) {
        collect(tree, entry)
      }
    },
    ...(options.signal ? [{ signal: options.signal }] : []),
  )
  const entries = narrow(
    materialize(tree, limits, options.signal),
    options.root,
    options.pathAllowed ?? dokployPathAllowed,
    tree.skipped,
  )
  const archive = await writeZip(entries, limits.maxZipBytes, options.signal)
  return { archive, skipped: tree.skipped.list() }
}

function collect(tree: Tree, entry: TarEntry): void {
  if (entry.type === "dir") return
  const path = repoPath(entry.path)
  if (path === null) {
    tree.skipped.add(JSON.stringify(entry.path.slice(0, MAX_NOTE_CHARS)), "unsafe path")
    return
  }
  checkSize(path)
  if (entry.type === "file") {
    tree.links.delete(path)
    tree.files.set(path, { data: entry.data, mode: entry.mode })
  } else if (entry.type === "symlink") {
    tree.files.delete(path)
    tree.links.delete(path)
    if (Buffer.byteLength(entry.linkname) > MAX_TARGET_BYTES) {
      tree.skipped.add(path, `link target over ${MAX_TARGET_BYTES} bytes`, entry.linkname)
    } else tree.links.set(path, entry.linkname)
  } else {
    tree.skipped.add(path, entry.type === "hardlink" ? "hard link" : "special file")
  }
}

export interface GitHubSourceOptions {
  github: (installationId: number, signal: AbortSignal) => GitHubClient
  fetch?: typeof fetch
  limits?: Partial<SourceLimits>
  pathAllowed?: (path: string) => boolean
}

/** Only a codeload URL is fetched: it carries a short-lived token, so nothing else may receive the request. */
function codeloadUrl(location: string | null): URL {
  const url = location && URL.canParse(location) ? new URL(location) : null
  if (url?.protocol !== "https:" || url.hostname !== CODELOAD || url.port !== "" || url.username || url.password) {
    throw new SourceError("GitHub redirected the tarball somewhere other than codeload.github.com")
  }
  return url
}

/** A renamed repo answers 301 with its id-based API path; that one hop is followed, still through the API client. */
function movedRepoPath(location: string | null, sha: string): string | null {
  const url = location && URL.canParse(location) ? new URL(location) : null
  if (url?.protocol !== "https:" || url.host !== "api.github.com" || url.username || url.password) return null
  const match = /^\/repositories\/[1-9]\d{0,15}\/tarball\/([0-9a-f]{40})$/.exec(url.pathname)
  return match?.[1] === sha && url.search === "" ? url.pathname : null
}

/** Downloads a commit through the App installation and repacks it as the zip a provider uploads. */
export function githubSource(options: GitHubSourceOptions): SourceFetcher {
  const doFetch = options.fetch ?? fetch
  return {
    async fetch(repo: RepoCoords, sha: string, signal: AbortSignal, root?: string): Promise<SourceArchive> {
      if (!SHA.test(sha)) throw new SourceError(`not a commit sha: ${sha}`)
      const client = options.github(repo.installationId, signal)
      let path = `/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}/tarball/${sha}`
      let location: string | null = null
      for (let hop = 0; location === null; hop++) {
        try {
          await client.request("GET", path)
          throw new SourceError("GitHub served the tarball without redirecting to codeload")
        } catch (error) {
          if (!(error instanceof GitHubRedirectError)) throw error
          const renamed = hop === 0 && error.status === 301 ? movedRepoPath(error.location, sha) : null
          if (renamed) path = renamed
          else location = error.location ?? ""
        }
      }
      const res = await doFetch(codeloadUrl(location), { redirect: "manual", signal })
      if (res.status !== 200 || !res.body) {
        await res.body?.cancel()
        throw new Error(`codeload answered ${res.status} for ${repo.owner}/${repo.name}@${sha}`)
      }
      const limits = sourceLimits(options.limits)
      const declared = Number(res.headers.get("content-length") ?? Number.NaN)
      if (declared > limits.maxDownloadBytes) {
        await res.body.cancel()
        throw new SourceError(`repo tarball is ${declared} bytes, over the ${limits.maxDownloadBytes} byte cap`)
      }
      return tarballToZip(res.body, {
        limits,
        signal,
        ...(root ? { root } : {}),
        ...(options.pathAllowed ? { pathAllowed: options.pathAllowed } : {}),
      })
    },
  }
}
