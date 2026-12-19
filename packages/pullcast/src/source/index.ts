import { Readable } from "node:stream"
import { pipeline } from "node:stream/promises"
import { createGunzip } from "node:zlib"
import { type GitHubClient, GitHubRedirectError } from "../github/index.ts"
import type { RepoCoords, SourceArchive, SourceFetcher } from "../orchestrator/types.ts"
import { SourceError } from "./errors.ts"
import { readTar, type TarEntry } from "./tar.ts"
import { writeZip, type ZipEntry } from "./zip.ts"

export { SourceError } from "./errors.ts"

export interface SourceLimits {
  /** Compressed tarball bytes; spec: Dokploy buffers the whole upload, so 200 MB. */
  maxDownloadBytes: number
  maxUnpackedBytes: number
  maxEntries: number
  maxZipBytes: number
}

export const DEFAULT_SOURCE_LIMITS: SourceLimits = {
  maxDownloadBytes: 200 * 1024 * 1024,
  maxUnpackedBytes: 1024 * 1024 * 1024,
  maxEntries: 50_000,
  maxZipBytes: 200 * 1024 * 1024,
}

const CODELOAD = "codeload.github.com"
const SHA = /^[0-9a-f]{40}$/
const MAX_LINK_HOPS = 40

/**
 * The repo-relative path with the archive's top-level folder removed, or null when the path is unsafe anywhere a
 * zip might be extracted: absolute, drive-lettered, backslashed, `..`, empty or control-character components.
 */
export function repoPath(raw: string): string | null {
  if (/[\\\0]/.test(raw) || raw.startsWith("/")) return null
  const parts = raw.replace(/\/+$/, "").split("/")
  parts.shift()
  if (parts.length === 0) return null
  for (const part of parts) {
    if (part === "" || part === "." || part === ".." || /^[A-Za-z]:/.test(part) || /\p{Cc}/u.test(part)) return null
  }
  return parts.join("/")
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

interface Tree {
  files: Map<string, { data: Buffer; mode: number }>
  links: Map<string, string>
  skipped: string[]
}

/** Follows symlinks in every component; null on an escape or a loop. */
function realPath(tree: Tree, path: string, hops = 0): string | null {
  const parts = path.split("/")
  for (let i = 0; i < parts.length; i++) {
    const prefix = parts.slice(0, i + 1).join("/")
    const target = tree.links.get(prefix)
    if (target === undefined) continue
    if (hops >= MAX_LINK_HOPS) return null
    const joined = joinLink(prefix, target)
    if (joined === null) return null
    const rest = [joined, ...parts.slice(i + 1)].filter((p) => p !== "").join("/")
    return realPath(tree, rest, hops + 1)
  }
  return path
}

/** Symlinks become copies of what they point at inside the repo; ones that escape, loop or dangle are dropped. */
function dereference(tree: Tree, limits: SourceLimits): Map<string, { data: Buffer; mode: number }> {
  const out = new Map(tree.files)
  let bytes = 0
  for (const file of out.values()) bytes += file.data.length
  const add = (path: string, file: { data: Buffer; mode: number }) => {
    bytes += file.data.length
    if (bytes > limits.maxUnpackedBytes) {
      throw new SourceError(`repo is over ${limits.maxUnpackedBytes} bytes once symlinks are resolved`)
    }
    out.set(path, file)
    if (out.size > limits.maxEntries) throw new SourceError(`repo has over ${limits.maxEntries} files`)
  }
  for (const [link, target] of tree.links) {
    const real = realPath(tree, link)
    if (real === null) {
      tree.skipped.push(`${link} -> ${target} (points outside the repo or loops)`)
      continue
    }
    const file = tree.files.get(real)
    if (file) {
      add(link, file)
      continue
    }
    const prefix = real === "" ? "" : `${real}/`
    let copied = 0
    for (const [path, inner] of tree.files) {
      if (!path.startsWith(prefix) || path.startsWith(`${link}/`)) continue
      add(`${link}/${path.slice(prefix.length)}`, inner)
      copied++
    }
    if (copied === 0) tree.skipped.push(`${link} -> ${target} (target missing)`)
  }
  return out
}

function narrow(files: Map<string, { data: Buffer; mode: number }>, root: string | undefined): ZipEntry[] {
  const entries: ZipEntry[] = []
  const clean = root?.replace(/^\.?\/+|\/+$/g, "") ?? ""
  if (clean !== "" && repoPath(`x/${clean}`) !== clean) throw new SourceError(`context ${root} is not a repo path`)
  const prefix = clean === "" ? "" : `${clean}/`
  for (const [path, file] of [...files].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    if (!path.startsWith(prefix)) continue
    entries.push({ path: path.slice(prefix.length), data: file.data, mode: file.mode })
  }
  if (entries.length === 0) throw new SourceError(clean ? `context ${clean} has no files` : "repo has no files")
  return entries
}

export interface BuildOptions {
  limits?: Partial<SourceLimits>
  /** Keep only this folder, as the zip's root. */
  root?: string
}

/** Turns a gzipped GitHub tarball stream into a symlink-free zip, enforcing every cap while it streams. */
export async function tarballToZip(
  gzipped: AsyncIterable<Uint8Array>,
  options: BuildOptions = {},
): Promise<SourceArchive> {
  const limits = { ...DEFAULT_SOURCE_LIMITS, ...options.limits }
  const tree: Tree = { files: new Map(), links: new Map(), skipped: [] }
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
  await pipeline(Readable.from(capped()), createGunzip(), async (unzipped: AsyncIterable<Uint8Array>) => {
    for await (const entry of readTar(unzipped, { maxBytes: limits.maxUnpackedBytes, maxEntries: limits.maxEntries })) {
      collect(tree, entry)
    }
  })
  const archive = writeZip(narrow(dereference(tree, limits), options.root), limits.maxZipBytes)
  return { archive, skipped: tree.skipped }
}

function collect(tree: Tree, entry: TarEntry): void {
  if (entry.type === "dir") return
  const path = repoPath(entry.path)
  if (path === null) {
    tree.skipped.push(`${JSON.stringify(entry.path)} (unsafe path)`)
    return
  }
  if (entry.type === "file") {
    tree.links.delete(path)
    tree.files.set(path, { data: entry.data, mode: entry.mode })
  } else if (entry.type === "symlink") {
    tree.files.delete(path)
    tree.links.set(path, entry.linkname)
  } else {
    tree.skipped.push(`${path} (${entry.type === "hardlink" ? "hard link" : "special file"})`)
  }
}

export interface GitHubSourceOptions {
  github: (installationId: number, signal: AbortSignal) => GitHubClient
  fetch?: typeof fetch
  limits?: Partial<SourceLimits>
}

/** Only a codeload URL is fetched: it carries a short-lived token, so nothing else may receive the request. */
function codeloadUrl(location: string | null): URL {
  const url = location && URL.canParse(location) ? new URL(location) : null
  if (
    !url ||
    url.protocol !== "https:" ||
    url.hostname !== CODELOAD ||
    url.port !== "" ||
    url.username ||
    url.password
  ) {
    throw new SourceError("GitHub redirected the tarball somewhere other than codeload.github.com")
  }
  return url
}

/** Downloads a commit through the App installation and repacks it as the zip a provider uploads. */
export function githubSource(options: GitHubSourceOptions): SourceFetcher {
  const doFetch = options.fetch ?? fetch
  return {
    async fetch(repo: RepoCoords, sha: string, signal: AbortSignal, root?: string): Promise<SourceArchive> {
      if (!SHA.test(sha)) throw new SourceError(`not a commit sha: ${sha}`)
      const client = options.github(repo.installationId, signal)
      const path = `/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}/tarball/${sha}`
      let location: string | null
      try {
        await client.request("GET", path)
        throw new SourceError("GitHub served the tarball without redirecting to codeload")
      } catch (error) {
        if (!(error instanceof GitHubRedirectError)) throw error
        location = error.location
      }
      const res = await doFetch(codeloadUrl(location), { redirect: "manual", signal })
      if (res.status !== 200 || !res.body) {
        await res.body?.cancel()
        throw new Error(`codeload answered ${res.status} for ${repo.owner}/${repo.name}@${sha}`)
      }
      const limits = { ...DEFAULT_SOURCE_LIMITS, ...options.limits }
      const declared = Number(res.headers.get("content-length") ?? Number.NaN)
      if (declared > limits.maxDownloadBytes) {
        await res.body.cancel()
        throw new SourceError(`repo tarball is ${declared} bytes, over the ${limits.maxDownloadBytes} byte cap`)
      }
      return tarballToZip(res.body, { limits, ...(root ? { root } : {}) })
    },
  }
}
