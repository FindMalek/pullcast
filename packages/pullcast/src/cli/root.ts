import { lstat } from "node:fs/promises"
import { dirname, join, resolve } from "node:path"
import { clean } from "../workspace/index.ts"

export const CONFIG_FILE = "pullcast.config.ts"

/**
 * The repo root above `cwd`: the nearest directory holding `.git` (a directory, or a file in worktrees
 * and submodules). Undefined outside a git repo.
 */
export async function findRepoRoot(cwd: string): Promise<string | undefined> {
  let dir = resolve(cwd)
  for (;;) {
    const found = await lstat(join(dir, ".git")).then(
      () => true,
      () => false,
    )
    if (found) return dir
    const parent = dirname(dir)
    if (parent === dir) return undefined
    dir = parent
  }
}

/** Why `cwd` is the wrong place to run in, or undefined: the server reads only the config at the repo root. */
export async function rootProblem(cwd: string): Promise<string | undefined> {
  const root = await findRepoRoot(cwd)
  if (root === undefined || root === resolve(cwd)) return undefined
  return `${CONFIG_FILE} lives at the repo root: run from ${clean(root)}`
}
