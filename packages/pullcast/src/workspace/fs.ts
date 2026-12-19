import { constants } from "node:fs"
import { open, readdir, realpath } from "node:fs/promises"
import { isAbsolute, posix, relative, resolve, sep } from "node:path"

export interface Entry {
  name: string
  type: "file" | "dir" | "symlink"
}

/**
 * Read-only view of a repo. Paths are repo-relative and posix ("." is the root). Anything that resolves
 * outside the repo reads as missing, so a symlink can never pull files from elsewhere into discovery.
 * The tree must not change during discovery: a directory swapped for a symlink between the realpath
 * check and the read is not detected (a swapped final file is, through O_NOFOLLOW).
 */
export interface WorkspaceFs {
  readFile(path: string): Promise<string | undefined>
  /** Entries of a directory, undefined when it is missing, not a directory or outside the repo. */
  list(path: string): Promise<Entry[] | undefined>
  /** Repo-relative real path, undefined when missing or outside the repo. */
  realpath(path: string): Promise<string | undefined>
}

const MAX_FILE_BYTES = 1024 * 1024

export function nodeFs(root: string): WorkspaceFs {
  let rootReal: Promise<string | undefined> | undefined
  const locate = async (path: string): Promise<{ abs: string; rel: string } | undefined> => {
    rootReal ??= realpath(resolve(root)).catch(() => undefined)
    const base = await rootReal
    if (base === undefined) return undefined
    let abs: string
    try {
      abs = await realpath(resolve(base, path))
    } catch {
      return undefined
    }
    const rel = relative(base, abs)
    if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return undefined
    return { abs, rel: rel === "" ? "." : rel.split(sep).join("/") }
  }
  return {
    async readFile(path) {
      const found = await locate(path)
      if (!found) return undefined
      // O_NOFOLLOW: the path may be swapped for a symlink after realpath. O_NONBLOCK: a FIFO must not hang.
      const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
      const handle = await open(found.abs, flags).catch(() => undefined)
      if (!handle) return undefined
      try {
        const stat = await handle.stat()
        if (!stat.isFile() || stat.size > MAX_FILE_BYTES) return undefined
        return await handle.readFile("utf8")
      } finally {
        await handle.close()
      }
    },
    async list(path) {
      const found = await locate(path)
      if (!found) return undefined
      try {
        const dirents = await readdir(found.abs, { withFileTypes: true })
        return dirents.flatMap((d): Entry[] => {
          if (d.isSymbolicLink()) return [{ name: d.name, type: "symlink" }]
          if (d.isDirectory()) return [{ name: d.name, type: "dir" }]
          if (d.isFile()) return [{ name: d.name, type: "file" }]
          return []
        })
      } catch {
        return undefined
      }
    },
    async realpath(path) {
      return (await locate(path))?.rel
    },
  }
}

/** In-memory repo: `files` maps paths to contents, `links` maps a symlink path to its relative target. */
export function memoryFs(files: Record<string, string>, links: Record<string, string> = {}): WorkspaceFs {
  const split = (path: string): string[] =>
    posix
      .normalize(path)
      .split("/")
      .filter((s) => s !== "" && s !== ".")
  const resolveLinks = (path: string, hops = 0): string | undefined => {
    if (hops > 40) return undefined
    const segs = split(path)
    if (segs[0] === "..") return undefined
    for (let i = 0; i < segs.length; i++) {
      const current = segs.slice(0, i + 1).join("/")
      const target = links[current]
      if (target === undefined) continue
      if (posix.isAbsolute(target)) return undefined
      const next = posix.join(posix.dirname(current), target, ...segs.slice(i + 1))
      return resolveLinks(next, hops + 1)
    }
    return segs.join("/") || "."
  }
  const children = (dir: string): Map<string, Entry["type"]> => {
    const prefix = dir === "." ? "" : `${dir}/`
    const out = new Map<string, Entry["type"]>()
    for (const file of Object.keys(files)) {
      if (!file.startsWith(prefix)) continue
      const [name, ...rest] = file.slice(prefix.length).split("/")
      if (name) out.set(name, rest.length > 0 ? "dir" : "file")
    }
    for (const link of Object.keys(links)) {
      if (posix.dirname(link) === dir) out.set(posix.basename(link), "symlink")
    }
    return out
  }
  const isDir = (real: string): boolean => real === "." || children(real).size > 0
  return {
    async readFile(path) {
      const real = resolveLinks(path)
      return real === undefined ? undefined : files[real]
    },
    async list(path) {
      const real = resolveLinks(path)
      if (real === undefined || !isDir(real)) return undefined
      return [...children(real)].map(([name, type]) => ({ name, type }))
    },
    async realpath(path) {
      const real = resolveLinks(path)
      if (real === undefined) return undefined
      return files[real] !== undefined || isDir(real) ? real : undefined
    },
  }
}
