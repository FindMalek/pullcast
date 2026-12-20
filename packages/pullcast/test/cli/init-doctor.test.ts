import assert from "node:assert/strict"
import { execFile, execFileSync } from "node:child_process"
import { access, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

const CLI = join(dirname(fileURLToPath(import.meta.url)), "../../src/cli/index.ts")

function run(cwd: string, ...args: string[]): Promise<{ code: number; out: string; err: string }> {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [CLI, ...args],
      { cwd, env: { ...process.env, NO_COLOR: "1" }, timeout: 20_000 },
      (error, out, err) => {
        resolve({ code: error ? Number(error.code ?? 1) : 0, out, err })
      },
    )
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
  const configs = [
    'import { writeFileSync } from "node:fs"\nwriteFileSync("marker", "ran")\nexport default { apps: {} }\n',
    'export default (() => { process.getBuiltinModule("node:fs").writeFileSync("marker", "ran"); return { apps: {} } })()\n',
  ]
  for (const config of configs) {
    const root = await repo(t, { "pullcast.config.ts": config })
    const result = await run(root, "doctor")
    assert.equal(result.code, 1)
    assert.match(result.out, /config\s+fail/)
    await assert.rejects(access(join(root, "marker")))
  }
})

test("doctor reads only a regular config file inside the repo", async (t) => {
  const outside = await repo(t, { "outside.ts": 'export default { provider: "x", apps: {} }\n' })
  const linked = await repo(t, {})
  await symlink(join(outside, "outside.ts"), join(linked, "pullcast.config.ts"))
  const zero = await repo(t, {})
  await symlink("/dev/zero", join(zero, "pullcast.config.ts"))
  const fifo = await repo(t, {})
  execFileSync("mkfifo", [join(fifo, "pullcast.config.ts")])
  for (const root of [linked, zero, fifo]) {
    const result = await run(root, "doctor")
    assert.equal(result.code, 1, result.out)
    assert.match(result.out, /config\s+fail\s+pullcast\.config\.ts is not a regular file in the repo/)
  }
})

test("init --force never writes through a symlinked config", async (t) => {
  const outside = await repo(t, { "victim.txt": "PRECIOUS" })
  const root = await repo(t, turborepo)
  await symlink(join(outside, "victim.txt"), join(root, "pullcast.config.ts"))
  const dangling = await repo(t, turborepo)
  await symlink(join(outside, "new.txt"), join(dangling, "pullcast.config.ts"))
  for (const dir of [root, dangling]) {
    const result = await run(dir, "init", "--force")
    assert.equal(result.code, 1)
    assert.match(result.err, /is not a regular file/)
  }
  assert.equal(await readFile(join(outside, "victim.txt"), "utf8"), "PRECIOUS")
  await assert.rejects(access(join(outside, "new.txt")))
})

test("init refuses an option where a value belongs, and a repeated provider", async (t) => {
  const root = await repo(t, turborepo)
  for (const args of [
    ["--provider", "--dry-run"],
    ["--provider", "-x"],
    ["--provider", "a", "--provider", "b"],
    ["--force=false"],
  ]) {
    const result = await run(root, "init", ...args)
    assert.equal(result.code, 1, args.join(" "))
    assert.match(result.err, /--provider (needs a value|given twice)|unknown option --force=false/)
  }
  await assert.rejects(access(join(root, "pullcast.config.ts")))
})

test("init and doctor run only at the repo root", async (t) => {
  const root = await repo(t, { ...turborepo, ".git/HEAD": "ref: refs/heads/main\n" })
  for (const command of ["init", "doctor"]) {
    const result = await run(join(root, "apps/api"), command)
    assert.equal(result.code, 1)
    assert.match(result.err, /lives at the repo root: run from .*pullcast-cli-/)
  }
  await assert.rejects(access(join(root, "apps/api/pullcast.config.ts")))

  const worktree = await repo(t, { ...turborepo, ".git": "gitdir: /elsewhere\n" })
  for (const command of ["init", "doctor"]) {
    const result = await run(join(worktree, "apps/api"), command)
    assert.equal(result.code, 1)
    assert.match(result.err, /lives at the repo root/)
  }
  assert.equal((await run(worktree, "init", "--dry-run")).code, 0)
})

test("init asks for a provider when none was given and doctor fails without one", async (t) => {
  const root = await repo(t, turborepo)
  const dry = await run(root, "init", "--dry-run")
  assert.equal(dry.code, 0, dry.err)
  assert.match(dry.out, /! no --provider: add provider: "<name>"/)
  const result = await run(root, "init")
  assert.equal(result.code, 0, result.err)
  assert.match(result.out, /1\. add provider: "<name>"/)
  await writeFile(join(root, "apps/web/Dockerfile"), "FROM node:22\n")
  const checked = await run(root, "doctor")
  assert.equal(checked.code, 1, checked.out)
  assert.match(checked.out, /provider\s+fail\s+no provider/)
  assert.match(checked.out, /1 problem to fix/)
})

test("doctor checks the config against the schema", async (t) => {
  const root = await repo(t, {
    Dockerfile: "FROM node:22\n",
    "pullcast.config.ts":
      'export default { provider: "p", apps: { web: { build: { dockerfile: "Dockerfile" }, port: 3000, health: "/", dependsOn: ["nope"] } } }\n',
  })
  const result = await run(root, "doctor")
  assert.equal(result.code, 1)
  assert.match(result.out, /apps\.web\.dependsOn\[0\]\s+fail\s+"nope" is not an app/)
  assert.match(result.out, /apps\.web\.build\s+pass/)
})

test("doctor fails a provider that is not a string without crashing", async (t) => {
  const root = await repo(t, {
    Dockerfile: "FROM node:22\n",
    "pullcast.config.ts":
      'export default { provider: { name: "p" }, apps: { web: { build: { dockerfile: "Dockerfile" }, port: 3000 } } }\n',
  })
  const result = await run(root, "doctor")
  assert.equal(result.code, 1)
  assert.match(result.out, /provider\s+fail/)
  assert.doesNotMatch(result.out + result.err, /Cannot convert object/)
})

test("doctor refuses build paths the server can't use", async (t) => {
  const root = await repo(t, {
    Dockerfile: "FROM node:22\n",
    "apps/web/Dockerfile": "FROM node:22\n",
    "pullcast.config.ts": `export default {
  provider: "p",
  apps: {
    abs: { build: { dockerfile: "${"/"}tmp/Dockerfile" }, port: 1 },
    up: { build: { dockerfile: "../x/Dockerfile" }, port: 1 },
    back: { build: { dockerfile: "apps\\\\web\\\\Dockerfile" }, port: 1 },
    drive: { build: { dockerfile: "C:/repo/Dockerfile" }, port: 1 },
    out: { build: { static: "apps/../../out" } },
    gone: { build: { static: "apps/site/out" } },
  },
}
`,
  })
  const result = await run(root, "doctor")
  assert.equal(result.code, 1)
  assert.match(result.out, /apps\.abs\.build\s+fail\s+.*must be relative to the repo root/)
  assert.match(result.out, /apps\.up\.build\s+fail\s+.*no \.\./)
  assert.match(result.out, /apps\.back\.build\s+fail\s+.*use \/ in paths/)
  assert.match(result.out, /apps\.out\.build\s+fail\s+.*no \.\./)
  assert.match(result.out, /apps\.drive\.build\s+fail\s+.*must be relative to the repo root/)
  assert.match(result.out, /apps\.out\.port\s+pass\s+80/)
  assert.match(result.out, /apps\.gone\.build\s+fail\s+apps\/site\/out is not a directory in the repo/)

  await mkdir(join(root, "apps/site/out"), { recursive: true })
  assert.match((await run(root, "doctor")).out, /apps\.gone\.build\s+pass\s+static apps\/site\/out/)
})

test("doctor pads the table to the printed names, not the raw ones", async (t) => {
  const root = await repo(t, {
    "pullcast.config.ts": `export default { provider: "p", apps: { "${"a".repeat(20_000)}": { port: 1 } } }\n`,
  })
  const result = await run(root, "doctor")
  assert.equal(result.code, 1)
  for (const line of result.out.split("\n")) assert.ok(line.length < 500, `${line.length} columns`)
})

test("init says in the terminal when apps were left out of the config", async (t) => {
  const files: Record<string, string> = {
    "package.json": JSON.stringify({ name: "big", packageManager: "pnpm@10.0.0" }),
    "pnpm-workspace.yaml": "packages:\n  - apps/*\n",
  }
  for (let i = 0; i < 52; i++) {
    files[`apps/a${i}/package.json`] = JSON.stringify({ name: `a${i}` })
    files[`apps/a${i}/Dockerfile`] = "FROM node:22\nEXPOSE 3000\n"
  }
  const result = await run(await repo(t, files), "init", "--dry-run", "--provider", "p")
  assert.equal(result.code, 0, result.err)
  assert.match(result.out, /found 52 apps in a pnpm workspace/)
  assert.match(result.out, /! only the first 50 apps by name go in the config, add any of the other 2 by hand/)
})

test("init exits 1 in a repo with nothing to deploy", async (t) => {
  const result = await run(await repo(t, {}), "init")
  assert.equal(result.code, 1)
  assert.match(result.err, /no deployable apps found/)
})

test("serve --help prints usage instead of starting", async (t) => {
  const result = await run(await repo(t, {}), "serve", "--help")
  assert.equal(result.code, 0)
  assert.match(result.out, /usage: pullcast <command>/)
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

test("doctor --server prints the server's checks with the token from PULLCAST_TOKEN", async (t) => {
  const { createServer } = await import("node:http")
  const seen: { auth?: string; url?: string }[] = []
  const server = createServer((req, res) => {
    seen.push({ auth: req.headers.authorization, url: req.url })
    if (req.headers.authorization !== "Bearer pcd_test") {
      res.writeHead(401, { "content-type": "application/json" })
      return res.end('{"error":"unauthorized"}')
    }
    res.writeHead(200, { "content-type": "application/json" })
    res.end(
      JSON.stringify({
        checks: [
          { name: "dokploy", status: "pass", detail: "Dokploy answered with 2 projects" },
          { name: "repo", status: "fail", detail: "acme/shop is not in the allowed repos\u001b[31m" },
        ],
      }),
    )
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  t.after(() => server.close())
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  const root = await repo(t, {
    "pullcast.config.ts":
      'export default { provider: "keep", apps: { web: { build: { dockerfile: "Dockerfile" }, port: 3000, health: "/" } } }\n',
    Dockerfile: "FROM scratch\n",
  })
  const runWith = (token: string | undefined, ...args: string[]) =>
    new Promise<{ code: number; out: string; err: string }>((resolve) => {
      const env: NodeJS.ProcessEnv = { ...process.env, NO_COLOR: "1" }
      delete env.PULLCAST_TOKEN
      if (token) env.PULLCAST_TOKEN = token
      execFile(process.execPath, [CLI, ...args], { cwd: root, env, timeout: 20_000 }, (error, out, err) =>
        resolve({ code: error ? Number(error.code ?? 1) : 0, out, err }),
      )
    })

  const result = await runWith("pcd_test", "doctor", "--server", url, "--repo", "acme/shop")
  assert.equal(result.code, 1, result.err)
  assert.match(result.out, /server\.dokploy\s+pass\s+Dokploy answered with 2 projects/)
  assert.match(result.out, /server\.repo\s+fail\s+acme\/shop is not in the allowed repos/)
  assert.ok(!result.out.includes("\u001b"), "server text is cleaned")
  assert.equal(seen.at(-1)?.url, "/api/doctor?repo=acme%2Fshop")

  const noToken = await runWith(undefined, "doctor", "--server", url)
  assert.match(noToken.out, /server\s+fail\s+set PULLCAST_TOKEN/)
  const wrong = await runWith("pcd_nope", "doctor", "--server", url)
  assert.match(wrong.out, /server\s+fail\s+the server refused the token/)
  const cleartext = await runWith("pcd_test", "doctor", "--server", "http://example.com")
  assert.match(cleartext.out, /server\s+fail\s+use https/)
  assert.ok(!seen.some((s) => s.url === undefined), "nothing else was called")
})
