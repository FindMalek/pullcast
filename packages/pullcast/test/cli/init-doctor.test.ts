import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

const CLI = join(dirname(fileURLToPath(import.meta.url)), "../../src/cli/index.ts")

function run(cwd: string, ...args: string[]): Promise<{ code: number; out: string; err: string }> {
  return new Promise((resolve) => {
    execFile(process.execPath, [CLI, ...args], { cwd, env: { ...process.env, NO_COLOR: "1" } }, (error, out, err) => {
      resolve({ code: error ? Number(error.code ?? 1) : 0, out, err })
    })
  })
}

async function repo(t: { after: (fn: () => Promise<void>) => void }, files: Record<string, string>): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "pullcast-cli-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true })
    await writeFile(join(root, path), content)
  }
  return root
}

const turborepo = {
  "package.json": JSON.stringify({ name: "acme", packageManager: "pnpm@10.0.0" }),
  "pnpm-workspace.yaml": "packages:\n  - apps/*\n  - packages/*\n",
  "turbo.json": "{}",
  "apps/web/package.json": JSON.stringify({
    name: "@acme/web",
    scripts: { dev: "next dev" },
    dependencies: { next: "15" },
  }),
  "apps/api/package.json": JSON.stringify({ name: "@acme/api", scripts: { start: "node ." } }),
  "apps/api/Dockerfile": "FROM node:22\nEXPOSE 3001\nHEALTHCHECK CMD curl -f http://localhost:3001/health\n",
  "packages/ui/package.json": JSON.stringify({ name: "ui\u001b[31m" }),
}

test("init writes a config for a turborepo and doctor explains what is missing", async (t) => {
  const root = await repo(t, turborepo)

  const init = await run(root, "init", "--provider", "the-keep")
  assert.equal(init.code, 0, init.err)
  assert.match(init.out, /found 2 apps in a pnpm workspace with turborepo/)
  assert.match(init.out, /\+ api \(apps\/api\): apps\/api\/Dockerfile, port 3001, \/health/)
  assert.match(init.out, /\+ web \(apps\/web\): next, no Dockerfile yet, port 3000, \//)
  assert.match(init.out, /- ui\?\[31m \(packages\/ui\): no Dockerfile/)
  assert.ok(!init.out.includes("\u001b"))
  assert.match(init.out, /install the Pullcast GitHub App .*docs\/quickstart/)
  assert.match(await readFile(join(root, "pullcast.config.ts"), "utf8"), /provider: "the-keep"/)

  const broken = await run(root, "doctor")
  assert.equal(broken.code, 1)
  assert.match(broken.out, /apps\.web\.build\s+fail\s+apps\/web\/Dockerfile not found in the repo/)
  assert.match(broken.out, /apps\.api\.build\s+pass/)
  assert.match(broken.out, /1 problem to fix/)

  await writeFile(join(root, "apps/web/Dockerfile"), "FROM node:22\n")
  const fixed = await run(root, "doctor")
  assert.equal(fixed.code, 0, fixed.out)
  assert.match(fixed.out, /all good/)
})

test("init leaves an existing config alone unless forced, and dry-run only prints", async (t) => {
  const root = await repo(t, { ...turborepo, "pullcast.config.ts": "// mine\n" })

  const refused = await run(root, "init")
  assert.equal(refused.code, 1)
  assert.match(refused.err, /pullcast\.config\.ts already exists/)

  const dry = await run(root, "init", "--dry-run")
  assert.equal(dry.code, 0)
  assert.match(dry.out, /export default definePreview\(\{/)
  assert.equal(await readFile(join(root, "pullcast.config.ts"), "utf8"), "// mine\n")

  const forced = await run(root, "init", "--force")
  assert.equal(forced.code, 0)
  assert.match(await readFile(join(root, "pullcast.config.ts"), "utf8"), /definePreview/)
})

test("doctor fails on a config the evaluator refuses, without running it", async (t) => {
  const root = await repo(t, {
    "pullcast.config.ts": 'import { execSync } from "node:child_process"\nexport default { apps: {} }\n',
  })
  const result = await run(root, "doctor")
  assert.equal(result.code, 1)
  assert.match(result.out, /config\s+fail\s+.*node:child_process/)
})

test("both commands answer --help and reject unknown options", async (t) => {
  const root = await repo(t, {})
  for (const command of ["init", "doctor"]) {
    const help = await run(root, command, "--help")
    assert.equal(help.code, 0)
    assert.match(help.out, new RegExp(`usage: pullcast ${command}`))
    const bad = await run(root, command, "--nope")
    assert.equal(bad.code, 1)
    assert.match(bad.err, /unknown option --nope/)
  }
})
