import assert from "node:assert/strict"
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { discoverApps, memoryFs, nodeFs, slugify, suggestConfig } from "../../src/workspace/index.ts"

const pkg = (value: object) => JSON.stringify(value)

const turboMonorepo = {
  "package.json": pkg({ name: "acme", private: true, packageManager: "pnpm@10.0.0" }),
  "pnpm-workspace.yaml":
    "# workspace\npackages:\n  - 'apps/*'\n  - \"packages/*\" # shared\n  - '!**/test/**'\ncatalog:\n  react: 19.0.0\n",
  "turbo.json": "{}",
  "apps/web/package.json": pkg({ name: "@acme/web", scripts: { dev: "next dev" }, dependencies: { next: "15.0.0" } }),
  "apps/web/Dockerfile":
    "FROM node:22 AS build\nEXPOSE 9999\nFROM node:22-slim\nEXPOSE 8080/tcp\nHEALTHCHECK --interval=5s CMD curl -f http://localhost:8080/api/ping || exit 1\n",
  "apps/api/package.json": pkg({
    name: "@acme/api",
    scripts: { dev: "tsx src/index.ts" },
    dependencies: { hono: "4" },
  }),
  "apps/api/src/index.ts": 'app.get("/health", (c) => c.text("ok"))\n',
  "apps/docs/package.json": pkg({ name: "docs" }),
  "apps/docs/index.html": "<h1>docs</h1>",
  "packages/ui/package.json": pkg({ name: "@acme/ui", devDependencies: { next: "15", vite: "6", react: "19" } }),
  "packages/ui/test/package.json": pkg({ name: "ui-test", dependencies: { next: "15" } }),
}

test("finds the deployable apps of a pnpm and turbo monorepo", async () => {
  const result = await discoverApps(memoryFs(turboMonorepo))
  assert.equal(result.manager, "pnpm")
  assert.equal(result.turbo, true)
  assert.equal(result.monorepo, true)
  assert.deepEqual(result.apps, [
    {
      name: "api",
      packageName: "@acme/api",
      dir: "apps/api",
      kind: "framework",
      framework: "hono",
      port: 3000,
      health: "/health",
    },
    { name: "docs", packageName: "docs", dir: "apps/docs", kind: "static", port: 80, health: "/" },
    {
      name: "web",
      packageName: "@acme/web",
      dir: "apps/web",
      kind: "dockerfile",
      dockerfile: "apps/web/Dockerfile",
      framework: "next",
      port: 8080,
      health: "/api/ping",
    },
  ])
  assert.deepEqual(result.skipped, [
    { name: "@acme/ui", dir: "packages/ui", reason: "no Dockerfile, known framework or index.html" },
  ])
})

test("an API without a health route gets no health guess and a reason", async () => {
  const result = await discoverApps(
    memoryFs({
      "package.json": pkg({ name: "svc", scripts: { start: "node server.js" }, dependencies: { express: "5" } }),
      "server.js": 'app.get("/", handler)\n',
    }),
  )
  assert.equal(result.apps[0]?.health, null)
  assert.match(result.apps[0]?.healthReason ?? "", /no \/health or \/healthz route found in this express API/)
})

test("expands npm workspaces with ** and negations, and finds a root Dockerfile.<name>", async () => {
  const result = await discoverApps(
    memoryFs({
      "package.json": pkg({ name: "root", workspaces: { packages: ["services/**", "!**/fixtures/**"] } }),
      "package-lock.json": "{}",
      "services/edge/worker/package.json": pkg({ name: "worker" }),
      "Dockerfile.worker": "FROM node:22\nEXPOSE 4000\n",
      "services/edge/worker/fixtures/app/package.json": pkg({
        name: "fixture",
        scripts: { dev: "next dev" },
        dependencies: { next: "15" },
      }),
      "services/node_modules/dep/package.json": pkg({
        name: "dep",
        scripts: { dev: "next dev" },
        dependencies: { next: "15" },
      }),
    }),
  )
  assert.equal(result.manager, "npm")
  assert.deepEqual(
    result.apps.map((a) => [a.name, a.dir, a.dockerfile, a.port]),
    [["worker", "services/edge/worker", "Dockerfile.worker", 4000]],
  )
})

test("treats a repo without a workspace file as a single app", async () => {
  const result = await discoverApps(
    memoryFs({ "package.json": pkg({ name: "site", scripts: { build: "next build" }, dependencies: { next: "15" } }) }),
    {
      rootName: "ignored",
    },
  )
  assert.equal(result.monorepo, false)
  assert.deepEqual(result.apps, [
    { name: "site", packageName: "site", dir: ".", kind: "framework", framework: "next", port: 3000, health: "/" },
  ])
})

test("ignores a symlink that points outside the repo", async () => {
  const fs = memoryFs(
    {
      "pnpm-workspace.yaml": "packages: [apps/*]\n",
      "apps/web/package.json": pkg({ name: "web", scripts: { dev: "next dev" }, dependencies: { next: "15" } }),
    },
    { "apps/evil": "../../outside", "apps/web/Dockerfile": "../../../etc/Dockerfile" },
  )
  const result = await discoverApps(fs)
  assert.deepEqual(
    result.apps.map((a) => [a.name, a.kind]),
    [["web", "framework"]],
  )
  assert.deepEqual(result.warnings, ["apps/evil is a symlink that does not resolve inside the repo, ignored"])
})

test("the node filesystem refuses to read through a symlink out of the repo", async (t) => {
  const base = await mkdtemp(join(tmpdir(), "pullcast-ws-"))
  t.after(() => rm(base, { recursive: true, force: true }))
  await mkdir(join(base, "repo/apps/web"), { recursive: true })
  await mkdir(join(base, "outside/app"), { recursive: true })
  await writeFile(join(base, "outside/app/package.json"), pkg({ name: "outside", dependencies: { next: "15" } }))
  await writeFile(join(base, "repo/pnpm-workspace.yaml"), "packages:\n  - apps/*\n")
  await writeFile(
    join(base, "repo/apps/web/package.json"),
    pkg({ name: "web", scripts: { dev: "next dev" }, dependencies: { next: "15" } }),
  )
  await symlink(join(base, "outside/app"), join(base, "repo/apps/evil"))

  const result = await discoverApps(nodeFs(join(base, "repo")))
  assert.deepEqual(
    result.apps.map((a) => a.dir),
    ["apps/web"],
  )
  assert.equal(await nodeFs(join(base, "repo")).readFile("apps/evil/package.json"), undefined)
  assert.deepEqual((await discoverApps(nodeFs(join(base, "missing")))).apps, [])
})

test("reports apps whose names collide and gives the later ones a suffix", async () => {
  const result = await discoverApps(
    memoryFs({
      "pnpm-workspace.yaml": "packages:\n- apps/*\n- sites/*\n",
      "apps/web/package.json": pkg({ name: "@acme/web", scripts: { dev: "next dev" }, dependencies: { next: "15" } }),
      "sites/web/package.json": pkg({ name: "@other/Web", dependencies: { astro: "5" } }),
    }),
  )
  assert.deepEqual(
    result.apps.map((a) => [a.name, a.dir]),
    [
      ["web", "apps/web"],
      ["web-2", "sites/web"],
    ],
  )
  assert.deepEqual(result.collisions, [{ slug: "web", dirs: ["apps/web", "sites/web"] }])
})

test("slugifies names to the preview host alphabet", () => {
  assert.equal(slugify("@acme/My_App.v2"), "my-app-v2")
  assert.equal(slugify("--Web__Site--"), "web-site")
  assert.equal(slugify("@scope/"), "")
  assert.equal(slugify(`${"a".repeat(39)}-b`), "a".repeat(39))
})

test("suggests a config of plain literals", async () => {
  const { apps } = await discoverApps(memoryFs(turboMonorepo))
  const svc = { name: "my-svc", dir: "svc", kind: "framework", framework: "express", port: 3000 } as const
  const source = suggestConfig([...apps, { ...svc, health: null, healthReason: "no route\nfound" }], {
    provider: "the-keep",
  })
  assert.equal(
    source,
    `import { definePreview } from "pullcast"

export default definePreview({
  provider: "the-keep",
  apps: {
    api: {
      build: { dockerfile: "apps/api/Dockerfile" }, // no Dockerfile yet: add one, the build context is the repo root
      port: 3000,
      health: "/health",
    },
    docs: {
      build: { static: "apps/docs" },
      port: 80,
      health: "/",
    },
    "my-svc": {
      build: { dockerfile: "svc/Dockerfile" }, // no Dockerfile yet: add one, the build context is the repo root
      port: 3000,
      // health: no route found
    },
    web: {
      build: { dockerfile: "apps/web/Dockerfile" },
      port: 8080,
      health: "/api/ping",
    },
  },
})
`,
  )
})

test("names that the config evaluator refuses are renamed", async () => {
  const result = await discoverApps(
    memoryFs({
      "pnpm-workspace.yaml": "packages: [apps/*]\n",
      "apps/a/package.json": pkg({ name: "prototype", scripts: { dev: "next dev" }, dependencies: { next: "15" } }),
      "apps/b/package.json": pkg({
        name: "@x/Constructor",
        scripts: { dev: "next dev" },
        dependencies: { next: "15" },
      }),
    }),
  )
  assert.deepEqual(
    result.apps.map((a) => a.name),
    ["prototype-app", "constructor-app"],
  )
})

test("an API-only Next app gets its route handler as health, or none with a reason", async () => {
  const next = (name: string) => pkg({ name, scripts: { build: "next build" }, dependencies: { next: "15" } })
  const result = await discoverApps(
    memoryFs({
      "pnpm-workspace.yaml": "packages:\n  - apps/*\n",
      "apps/build/package.json": next("rpc"),
      "apps/build/src/app/(v1)/api/health/route.ts": "export const GET = () => new Response()",
      "apps/hooks/package.json": next("hooks"),
      "apps/hooks/app/api/github/route.ts": "export const POST = () => new Response()",
      "apps/lib/package.json": pkg({ name: "lib\u001b[2J" }),
    }),
  )
  assert.deepEqual(
    result.apps.map((a) => [a.name, a.health]),
    [
      ["rpc", "/api/health"],
      ["hooks", null],
    ],
  )
  assert.match(result.apps[1]?.healthReason ?? "", /route handlers but no pages/)
  assert.equal(result.skipped[0]?.name, "lib?[2J")
})

test("reads multi-line flow lists and refuses YAML it does not understand", async () => {
  const run = (yaml: string) =>
    discoverApps(
      memoryFs({
        "pnpm-workspace.yaml": yaml,
        "a,b/web/package.json": pkg({ name: "web", scripts: { dev: "next dev" }, dependencies: { next: "15" } }),
        "c/api/package.json": pkg({ name: "api", scripts: { start: "node ." }, dependencies: { hono: "4" } }),
      }),
    )
  const flow = await run('packages: [\n  "a,b/*", # quoted comma\n  c/*,\n]\n')
  assert.deepEqual(
    flow.apps.map((a) => a.name),
    ["web", "api"],
  )
  const anchored = await run("packages: &list\n  - c/*\n")
  assert.deepEqual(anchored.apps, [])
  assert.match(anchored.warnings[0] ?? "", /pnpm-workspace.yaml packages not read/)
})

test("hostile globs finish quickly", async () => {
  const name = "a".repeat(250)
  const started = performance.now()
  const result = await discoverApps(
    memoryFs({
      "pnpm-workspace.yaml": `packages:\n  - "${Array(60).fill("**").join("/")}/zzz"\n  - "p/${"*a".repeat(12)}*b"\n`,
      [`p/${name}/package.json`]: pkg({ name: "x" }),
      "a/b/c/d/e/f/g/package.json": pkg({ name: "y" }),
    }),
  )
  assert.deepEqual(result.apps, [])
  assert.ok(performance.now() - started < 2000, `took ${performance.now() - started} ms`)
})

test("caps the suggested config and never writes a refused key", async () => {
  const apps = Array.from({ length: 400 }, (_, i) => ({
    name: i === 0 ? "prototype" : `app-${String(i).padStart(3, "0")}`,
    dir: `p/${"x".repeat(250)}/${i}`,
    kind: "framework" as const,
    port: 3000,
    health: "/",
  }))
  const source = suggestConfig(apps)
  assert.ok(source.length < 200 * 1024)
  assert.doesNotMatch(source, /^\s*"?(prototype|constructor|__proto__)"?:/m)
  assert.match(source, /\/\/ 350 more apps found/)
})

test("a hostile pattern set over a deep tree stops at the work budget", { timeout: 5000 }, async () => {
  const files: Record<string, string> = {}
  const name = (i: number) => `${"a".repeat(195)}${i}`
  for (let i = 0; i < 4; i++)
    for (let j = 0; j < 4; j++)
      for (let k = 0; k < 4; k++) files[`p/${name(i)}/${name(j)}/${name(k)}/package.json`] = pkg({ name: "x" })
  const hostile = `!p/${Array(15)
    .fill(`**/*${"a".repeat(60)}b`)
    .join("/")}`
  const yaml = (n: number) => ["packages:", '  - "p/**"', ...Array(n).fill(`  - "${hostile}"`)].join("\n")
  const slow = await discoverApps(memoryFs({ ...files, "pnpm-workspace.yaml": yaml(99) }))
  assert.ok(slow.warnings.some((w) => w.startsWith("workspace patterns took too long to match")))
})

test("negations are not capped below the pattern cap, which the warning names", async () => {
  const web = {
    "apps/web/package.json": pkg({ name: "web", scripts: { dev: "next dev" }, dependencies: { next: "15" } }),
  }
  const yaml = (lines: string[]) => ({
    ...web,
    "pnpm-workspace.yaml": `packages:\n${lines.map((l) => `  - "${l}"\n`).join("")}`,
  })
  const negations = Array.from({ length: 30 }, (_, i) => `!apps/n${i}`)
  assert.deepEqual(
    (await discoverApps(memoryFs(yaml(["apps/*", ...negations])))).apps.map((a) => a.dir),
    ["apps/web"],
  )
  const over = await discoverApps(memoryFs(yaml(["apps/*", ...Array.from({ length: 100 }, (_, i) => `p${i}/*`)])))
  assert.deepEqual(over.warnings, ["workspace patterns are capped at 100, 1 more ignored"])
})

test("warns on glob syntax it does not support and decodes YAML escapes", async () => {
  const result = await discoverApps(
    memoryFs({
      "pnpm-workspace.yaml": 'packages:\n  - "\\u0061pps/*"\n  - "{x,y}/*"\n',
      "apps/web/package.json": pkg({ name: "web", scripts: { dev: "next dev" }, dependencies: { next: "15" } }),
    }),
  )
  assert.deepEqual(
    result.apps.map((a) => a.dir),
    ["apps/web"],
  )
  assert.match(
    result.warnings[0] ?? "",
    /\{x,y\}\/\* uses \( \) \{ \} \[ \], .* not even as literal characters; use \* instead/,
  )
  const bad = await discoverApps(memoryFs({ "pnpm-workspace.yaml": 'packages:\n  - "\\q"\n' }))
  assert.match(bad.warnings[0] ?? "", /unsupported escape/)
})

test("uses a HEALTHCHECK path only when it targets the app's own local port", async () => {
  const app = (healthcheck: string) => ({
    "package.json": pkg({ name: "svc", scripts: { start: "node ." }, dependencies: { express: "5" } }),
    Dockerfile: `FROM node:22\nEXPOSE 8080\nHEALTHCHECK CMD ${healthcheck}\n`,
  })
  const health = async (healthcheck: string) => (await discoverApps(memoryFs(app(healthcheck)))).apps[0]?.health
  assert.equal(await health("wget -qO- http://127.0.0.1:8080/ready?x=1 || exit 1"), "/ready")
  assert.equal(await health("curl -f http://[::1]:8080/live"), "/live")
  assert.equal(await health("curl -f http://example.com:8080/ready"), null)
  assert.equal(await health("curl -f http://localhost:9090/ready"), null)
  assert.equal(await health("curl -f http://localhost:8080//evil.com/x"), null)
  assert.equal(await health("curl -f http://localhost:8080/a/../b"), null)
})

test("skips Next libraries, keeps pages/api-only apps as APIs and dirs with control characters out", async () => {
  const next = (name: string) => pkg({ name, scripts: { build: "next build" }, dependencies: { next: "15" } })
  const deep: Record<string, string> = {}
  for (let i = 0; i < 600; i++) deep[`apps/big/app/d${i}/route.ts`] = ""
  const result = await discoverApps(
    memoryFs({
      "pnpm-workspace.yaml": "packages:\n  - apps/*\n  - packages/*\n",
      "packages/ui/package.json": pkg({ name: "ui", devDependencies: { next: "15" }, peerDependencies: { next: "*" } }),
      "apps/legacy/package.json": next("legacy"),
      "apps/legacy/pages/api/healthz.ts": "export default () => {}",
      "apps/big/package.json": next("big"),
      ...deep,
      "apps/x\u202ey/package.json": next("bidi"),
    }),
  )
  assert.deepEqual(
    result.apps.map((a) => [a.name, a.health]),
    [
      ["big", null],
      ["legacy", "/api/healthz"],
    ],
  )
  assert.match(result.apps[0]?.healthReason ?? "", /too big to tell whether it renders pages/)
  assert.deepEqual(
    result.skipped.map((s) => [s.dir, s.reason]),
    [
      ["apps/x?y", "directory name has control characters"],
      ["packages/ui", "no Dockerfile, known framework or index.html"],
    ],
  )
})

test("scoped directories match, and an unreadable negation lists nothing rather than too much", async () => {
  const files = {
    "packages/@acme/web/package.json": pkg({ name: "web", scripts: { dev: "next dev" }, dependencies: { next: "15" } }),
    "packages/@acme/old/package.json": pkg({ name: "old", scripts: { dev: "next dev" }, dependencies: { next: "15" } }),
  }
  const scoped = await discoverApps(
    memoryFs({ ...files, "pnpm-workspace.yaml": "packages:\n  - packages/@acme/*\n  - '!**/old'\n" }),
  )
  assert.deepEqual(
    scoped.apps.map((a) => a.dir),
    ["packages/@acme/web"],
  )
  const refused = await discoverApps(
    memoryFs({ ...files, "pnpm-workspace.yaml": "packages:\n  - packages/@acme/*\n  - '!**/{old,legacy}'\n" }),
  )
  assert.deepEqual(refused.apps, [])
  assert.match(
    refused.warnings.at(-1) ?? "",
    /could not be read, so the patterns it may narrow are skipped: packages\/@acme\/\*$/,
  )
})

test("an unreadable negation drops only the patterns it can reach, and one outside the repo drops none", async () => {
  const next = (name: string) => pkg({ name, scripts: { dev: "next dev" }, dependencies: { next: "15" } })
  const files = {
    "apps/web/package.json": next("web"),
    "apps/old/package.json": next("old"),
    "sites/docs/package.json": next("docs"),
  }
  const run = async (negation: string) =>
    discoverApps(
      memoryFs({ ...files, "pnpm-workspace.yaml": `packages:\n  - apps/*\n  - sites/*\n  - '${negation}'\n` }),
    )
  const braces = await run("!apps/{old,legacy}")
  assert.deepEqual(
    braces.apps.map((a) => a.dir),
    ["sites/docs"],
  )
  assert.match(braces.warnings.at(-1) ?? "", /may narrow are skipped: apps\/\*$/)
  for (const outside of ["!../shared/**", "!/etc/**"]) {
    const result = await run(outside)
    assert.deepEqual(
      result.apps.map((a) => a.dir),
      ["apps/old", "apps/web", "sites/docs"],
      outside,
    )
    assert.deepEqual(result.warnings, [`workspace pattern ${outside} points outside the repo, ignored`])
  }
  const tidy = await run("!apps/../apps/old")
  assert.deepEqual(
    tidy.apps.map((a) => a.dir),
    ["apps/web", "sites/docs"],
  )
})

test("symlinks that don't resolve count toward the symlink cap and warn at most 10 times", async () => {
  const fs = (n: number) =>
    memoryFs(
      { "pnpm-workspace.yaml": "packages: [apps/*]\n" },
      Object.fromEntries(Array.from({ length: n }, (_, i) => [`apps/l${i}`, `missing${i}`])),
    )
  const few = await discoverApps(fs(15))
  assert.equal(few.warnings.length, 11)
  assert.equal(few.warnings.at(-1), "5 more symlinks do not resolve inside the repo, ignored")
  const base = fs(5010)
  let resolved = 0
  const counting = {
    ...base,
    realpath: (path: string) => {
      if (path !== "apps") resolved += 1
      return base.realpath(path)
    },
  }
  const many = await discoverApps(counting)
  assert.ok(many.warnings.includes("stopped after 5000 symlinks"))
  assert.ok(resolved <= 5000, `${resolved} realpath calls`)
})

test("a Next app gets a page it really renders as health", async () => {
  const next = (name: string) => pkg({ name, scripts: { build: "next build" }, dependencies: { next: "15" } })
  const result = await discoverApps(
    memoryFs({
      "pnpm-workspace.yaml": "packages:\n  - apps/*\n",
      "apps/dash/package.json": next("dash"),
      "apps/dash/app/dashboard/settings/page.tsx": "",
      "apps/dash/app/dashboard/page.tsx": "",
      "apps/dash/app/_lib/page.tsx": "",
      "apps/home/package.json": next("home"),
      "apps/home/src/app/(marketing)/page.tsx": "",
      "apps/home/src/app/about/page.tsx": "",
      "apps/blog/package.json": next("blog"),
      "apps/blog/pages/_app.tsx": "",
      "apps/blog/pages/404.tsx": "",
      "apps/blog/pages/[slug].tsx": "",
      "apps/blog/pages/posts/index.tsx": "",
      "apps/shop/package.json": next("shop"),
      "apps/shop/app/[shop]/page.tsx": "",
    }),
  )
  assert.deepEqual(
    result.apps.map((a) => [a.name, a.health]),
    [
      ["blog", "/posts"],
      ["dash", "/dashboard"],
      ["home", "/"],
      ["shop", null],
    ],
  )
  assert.match(result.apps[3]?.healthReason ?? "", /only dynamic pages/)
})

test("many symlinks to one big directory stay cheap", { timeout: 10_000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pullcast-symfan-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  await mkdir(join(root, "big"))
  await mkdir(join(root, "apps"))
  await writeFile(join(root, "pnpm-workspace.yaml"), "packages:\n  - apps/*\n")
  await Promise.all(Array.from({ length: 5000 }, (_, i) => writeFile(join(root, "big", `f${i}`), "")))
  await Promise.all(Array.from({ length: 1000 }, (_, i) => symlink("../big", join(root, "apps", `l${i}`))))
  const started = performance.now()
  const result = await discoverApps(nodeFs(root))
  assert.deepEqual(result.apps, [])
  assert.ok(performance.now() - started < 3000, `took ${performance.now() - started} ms`)
})

const nextApp = (name: string) => pkg({ name, scripts: { build: "next build" }, dependencies: { next: "15" } })
const workspace = (patterns: string[]) => `packages:\n${patterns.map((p) => `  - ${JSON.stringify(p)}\n`).join("")}`
const dirs = async (files: Record<string, string>, patterns: string[]) =>
  (await discoverApps(memoryFs({ ...files, "pnpm-workspace.yaml": workspace(patterns) }))).apps.map((a) => a.dir)

test("a huge unreadable negation can't stall discovery", async () => {
  const positives = Array.from({ length: 99 }, (_, i) => `*${"a".repeat(62)}b/x${i}`)
  const big = "a".repeat(1_000_000)
  for (const patterns of [
    [...positives, `!${big}/{x}`],
    [...positives, "apps/*", `!${big}/{x}`],
  ]) {
    const started = performance.now()
    assert.deepEqual(await dirs({ "apps/web/package.json": nextApp("web") }, patterns), [])
    assert.ok(performance.now() - started < 2000, `took ${performance.now() - started} ms`)
  }
})

test("negations past the pattern cap drop what they could reach, unless they point outside the repo", async () => {
  const files = { "apps/web/package.json": nextApp("web"), "sites/docs/package.json": nextApp("docs") }
  const filler = Array.from({ length: 98 }, (_, i) => `none${i}/*`)
  assert.deepEqual(await dirs(files, ["apps/*", "sites/*", ...filler, "!apps/legacy"]), ["sites/docs"])
  assert.deepEqual(await dirs(files, ["apps/*", "sites/*", ...filler, "!../x"]), ["apps/web", "sites/docs"])
})

test("every negation is applied, however many", async () => {
  const files: Record<string, string> = { "apps/keep/package.json": nextApp("keep") }
  for (let i = 0; i < 30; i++) files[`apps/a${i}/package.json`] = nextApp(`a${i}`)
  const negations = Array.from({ length: 30 }, (_, i) => `!apps/a${i}`)
  assert.deepEqual(await dirs(files, ["apps/*", ...negations]), ["apps/keep"])
})

test("an unreadable negation reaches through ** and literal patterns", async () => {
  const files = { "apps/x/y/a/web/package.json": nextApp("web"), "apps/legacy/package.json": nextApp("legacy") }
  assert.deepEqual(await dirs(files, ["apps/**/web", "!apps/x/y/{a,b}/**"]), [])
  assert.deepEqual(await dirs(files, ["apps/legacy", "!apps/{legacy,old}"]), [])
})

test(".. in workspace patterns: refused after a wildcard, and a refused negation with .. reaches everything", async () => {
  const files = { "apps/legacy/package.json": nextApp("legacy"), "legacy/a/package.json": nextApp("a") }
  const after = await discoverApps(memoryFs({ ...files, "pnpm-workspace.yaml": workspace(["apps/*/../legacy"]) }))
  assert.deepEqual(after.apps, [])
  assert.match(after.warnings[0] ?? "", /uses \.\. after a wildcard/)
  assert.deepEqual(await dirs(files, ["legacy/*", "!apps/../legacy/{a,b}"]), [])
})

test("Next health is never a path the config would refuse", async () => {
  for (const page of [
    "app/über-uns/page.tsx",
    "app/my page/page.tsx",
    "app/a+b/page.tsx",
    `app/${"x".repeat(300)}/page.tsx`,
    "pages/(grp)/a.tsx",
  ]) {
    const [withValid] = (
      await discoverApps(memoryFs({ "package.json": nextApp("web"), [page]: "", "app/zz/page.tsx": "" }))
    ).apps
    assert.equal(withValid?.health, "/zz", page)
    const [alone] = (await discoverApps(memoryFs({ "package.json": nextApp("web"), [page]: "" }))).apps
    assert.equal(alone?.health, null, page)
    assert.match(alone?.healthReason ?? "", /names a health path can't hold/, page)
  }
})

test("Next health follows the router's own folder rules", async () => {
  const health = async (files: Record<string, string>) =>
    (await discoverApps(memoryFs({ "package.json": nextApp("web"), ...files }))).apps[0]?.health
  assert.equal(await health({ "app/(.)/photo/page.tsx": "", "app/zzz/page.tsx": "" }), "/zzz")
  assert.equal(await health({ "app/@modal/a/page.tsx": "", "app/zz/page.tsx": "" }), "/a")
  assert.equal(await health({ "pages/@foo/index.tsx": "", "pages/zz.tsx": "" }), "/zz")
  assert.equal(await health({ "src/pages/about.tsx": "" }), "/about")
  assert.equal(await health({ "pages/api/x.ts": "" }), null)
  assert.equal(await health({ "app/[[...slug]]/page.tsx": "" }), "/")
  assert.equal(await health({ "pages/[[...slug]].tsx": "" }), "/")
  assert.equal(await health({ "app/docs/[[...slug]]/page.tsx": "" }), "/docs")
  assert.equal(await health({ "pages/README.md": "", "pages/foo.d.ts": "", "pages/zz.tsx": "" }), "/zz")
  assert.equal(await health({ "app/docs/page.mdx": "" }), "/docs")
})

test("when checking where unread negations reach runs out of budget, the patterns are dropped", async () => {
  const positives = Array.from({ length: 98 }, (_, i) => `*${"a".repeat(62)}b/x${i}`)
  const unread = Array.from({ length: 3800 }, () => `!${"a".repeat(255)}`)
  const started = performance.now()
  const result = await discoverApps(
    memoryFs({
      "apps/web/package.json": nextApp("web"),
      "pnpm-workspace.yaml": workspace([...positives, "apps/*", "!x", ...unread, "!apps/web"]),
    }),
  )
  assert.deepEqual(result.apps, [])
  assert.ok(performance.now() - started < 2000, `took ${performance.now() - started} ms`)
})

test("an over-cap negation with a wildcard drops the patterns under its literal start", async () => {
  const files = { "apps/web/package.json": nextApp("web"), "sites/docs/package.json": nextApp("docs") }
  const filler = Array.from({ length: 98 }, (_, i) => `none${i}/*`)
  assert.deepEqual(await dirs(files, ["apps/*", "sites/*", ...filler, "!apps/*/legacy"]), ["sites/docs"])
})

test("an unreadable negation deeper than a pattern reaches doesn't drop it", async () => {
  assert.deepEqual(await dirs({ "apps/web/package.json": nextApp("web") }, ["apps/*", "!apps/web/sub/{a,b}"]), [
    "apps/web",
  ])
})

test("Next health follows the page extensions the app builds", async () => {
  const health = async (files: Record<string, string>) =>
    (await discoverApps(memoryFs({ "package.json": nextApp("web"), ...files }))).apps[0]?.health
  assert.equal(await health({ "pages/index.mdx": "" }), "/")
  assert.equal(await health({ "pages/a.md": "", "pages/zz.tsx": "" }), "/zz")
  assert.equal(await health({ "app/page.mjs": "", "app/page.cjs": "", "app/zz/page.tsx": "" }), "/zz")
  assert.equal(await health({ "pages/a.d.mts": "", "pages/b.d.cts": "", "pages/zz.tsx": "" }), "/zz")
  const custom = (config: string) => ({
    "next.config.mjs": config,
    "pages/about.page.tsx": "",
    "pages/zz.tsx": "",
  })
  assert.equal(await health(custom('export default { pageExtensions: ["page.tsx", "page.ts"] }')), "/about")
  assert.equal(await health(custom("export default { pageExtensions: exts }")), "/zz")
  assert.equal(await health({ "pages/about.page.tsx": "" }), "/about.page")
})

test("Next health sits under the app's basePath, or is left unset when basePath can't be read", async () => {
  const app = async (config: string, files: Record<string, string> = { "app/dashboard/page.tsx": "" }) =>
    (await discoverApps(memoryFs({ "package.json": nextApp("web"), "next.config.mjs": config, ...files }))).apps[0]
  const health = async (config: string, files?: Record<string, string>) => (await app(config, files))?.health
  assert.equal(await health('export default { basePath: "/docs" }'), "/docs/dashboard")
  assert.equal(await health("export default { basePath: '/docs' }", { "pages/index.tsx": "" }), "/docs")
  assert.equal(await health('export default { basePath: "/docs" }', {}), "/docs", "no router dir")
  const api = { "app/api/health/route.ts": "export const GET = () => new Response()" }
  assert.equal(await health('export default { basePath: "/v1" }', api), "/v1/api/health")
  assert.equal(await health('// basePath: "/old"\nexport default { basePath: "" }'), "/dashboard")
  for (const config of [
    "export default { basePath: process.env.BASE_PATH }",
    `export default { basePath: \`/\${base}\` }`,
    'export default { basePath: "docs" }',
    'const basePath = "/a"\nexport default { basePath }',
    'export default { basePath: "/docs/" }',
    'export default { basePath: "/docs", redirects: async () => [{ source: "/a", destination: "/b", basePath: false }] }',
  ]) {
    const result = await app(config)
    assert.equal(result?.health, null, config)
    assert.match(result?.healthReason ?? "", /basePath/, config)
  }
})

test("a basePath and page too long together for a health path leave health unset", async () => {
  const base = `/${"b".repeat(199)}`
  const result = (
    await discoverApps(
      memoryFs({
        "package.json": nextApp("web"),
        "next.config.mjs": `export default { basePath: "${base}" }`,
        [`app/${"p".repeat(80)}/page.tsx`]: "",
      }),
    )
  ).apps[0]
  assert.equal(result?.health, null)
  assert.match(result?.healthReason ?? "", /can't hold/)
})

test("an escaped slash outside strings doesn't open a comment that hides basePath", async () => {
  const config = 'const trailing = /\\/*$/\nexport default { basePath: "/docs" }'
  const result = (
    await discoverApps(memoryFs({ "package.json": nextApp("web"), "next.config.mjs": config, "pages/index.tsx": "" }))
  ).apps[0]
  assert.equal(result?.health, "/docs")
})

test("a Dockerfile HEALTHCHECK wins over a Next basePath", async () => {
  const result = (
    await discoverApps(
      memoryFs({
        "package.json": nextApp("web"),
        "next.config.mjs": 'export default { basePath: "/docs" }',
        "pages/index.tsx": "",
        Dockerfile: "FROM node\nEXPOSE 3000\nHEALTHCHECK CMD curl -f http://localhost:3000/healthz\n",
      }),
    )
  ).apps[0]
  assert.equal(result?.health, "/healthz")
})

test("Next page extensions ignore comments, and a second pageExtensions makes the list unknown", async () => {
  const health = async (files: Record<string, string>) =>
    (await discoverApps(memoryFs({ "package.json": nextApp("web"), ...files }))).apps[0]?.health
  const index = (config: string) => ({ "next.config.mjs": config, "pages/index.tsx": "" })
  assert.equal(await health(index("// pageExtensions: ['page.tsx']\nexport default {}")), "/")
  assert.equal(await health(index("/* pageExtensions: ['page.tsx'] */ export default {}")), "/")
  assert.equal(await health(index('export default { a: "//", pageExtensions: ["page.tsx"] }')), null, "// in a string")
  const dotted = (config: string) => ({
    "next.config.mjs": config,
    "pages/about.page.tsx": "",
    "pages/zz.tsx": "",
  })
  const both = '// pageExtensions: ["page.tsx"]\nexport default { pageExtensions: ["tsx"] }'
  assert.equal(await health(dotted(both)), "/about.page", "the real list, not the comment above it")
  const escaped = 'const a = "x\\"//"; export default { pageExtensions: ["page.tsx"] }'
  assert.equal(await health(dotted(escaped)), "/about", "an escaped quote doesn't end the string")
  const twice = 'const s = "pageExtensions: [\'page.tsx\']"\nexport default { pageExtensions: ["tsx"] }'
  assert.equal(await health(dotted(twice)), "/zz", "two mentions: unknown, dotted names skipped")
})

test("Next page extension pins: longest first, no empty page name, partial lists, the first config only", async () => {
  const health = async (files: Record<string, string>) =>
    (await discoverApps(memoryFs({ "package.json": nextApp("web"), ...files }))).apps[0]?.health
  const config = (text: string, pages: string[], name = "next.config.mjs") =>
    Object.fromEntries([[name, text], ...pages.map((p) => [`pages/${p}`, ""])])
  assert.equal(
    await health(config('export default { pageExtensions: ["tsx", "page.tsx"] }', ["about.page.tsx"])),
    "/about",
  )
  assert.equal(await health({ "pages/.tsx": "", "pages/zz.tsx": "" }), "/zz", "a bare extension names no page")
  assert.equal(
    await health(config('export default { pageExtensions: ["page.tsx", ...more] }', ["about.page.tsx", "zz.tsx"])),
    "/zz",
    "a partly literal list is unknown",
  )
  assert.equal(
    await health({
      "next.config.js": "module.exports = {}",
      "next.config.mjs": 'export default { pageExtensions: ["page.tsx"] }',
      "pages/about.page.tsx": "",
    }),
    "/about.page",
    "only the first next.config is read",
  )
})

test("a next.config that can't be read leaves health unset instead of guessing past basePath", async (t) => {
  const base = await mkdtemp(join(tmpdir(), "pullcast-ws-"))
  t.after(() => rm(base, { recursive: true, force: true }))
  const repo = join(base, "repo")
  await mkdir(join(repo, "pages"), { recursive: true })
  await writeFile(join(repo, "package.json"), nextApp("web"))
  await writeFile(join(repo, "pages/about.page.tsx"), "")
  await writeFile(join(repo, "pages/zz.tsx"), "")
  const health = async () => (await discoverApps(nodeFs(repo))).apps[0]?.health
  const reason = async () => (await discoverApps(nodeFs(repo))).apps[0]?.healthReason ?? ""
  assert.equal(await health(), "/about.page")
  await writeFile(join(repo, "next.config.mjs"), `export default {}\n//${"x".repeat(1024 * 1024)}`)
  assert.equal(await health(), null, "over 1 MiB")
  assert.match(await reason(), /basePath/)
  await rm(join(repo, "next.config.mjs"))
  await writeFile(join(base, "outside.mjs"), "export default {}")
  await symlink(join(base, "outside.mjs"), join(repo, "next.config.mjs"))
  assert.equal(await health(), null, "a symlink out of the repo")
})

test("Next health skips dot folders and only the top pages/api", async () => {
  const health = async (files: Record<string, string>) =>
    (await discoverApps(memoryFs({ "package.json": nextApp("web"), ...files }))).apps[0]?.health
  assert.equal(await health({ "app/.x/page.tsx": "", "app/zz/page.tsx": "" }), "/zz")
  assert.equal(await health({ "pages/docs/api/index.tsx": "" }), "/docs/api")
})
