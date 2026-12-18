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
  "apps/web/Dockerfile": "FROM node:22 AS build\nEXPOSE 9999\nFROM node:22-slim\nEXPOSE 8080/tcp\n",
  "apps/api/package.json": pkg({
    name: "@acme/api",
    scripts: { dev: "tsx src/index.ts" },
    dependencies: { hono: "4" },
  }),
  "apps/api/src/index.ts": 'app.get("/health", (c) => c.text("ok"))\n',
  "apps/docs/package.json": pkg({ name: "docs" }),
  "apps/docs/index.html": "<h1>docs</h1>",
  "packages/ui/package.json": pkg({ name: "@acme/ui", devDependencies: { vite: "6", react: "19" } }),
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
      health: "/",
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
      "services/edge/worker/fixtures/app/package.json": pkg({ name: "fixture", dependencies: { next: "15" } }),
      "services/node_modules/dep/package.json": pkg({ name: "dep", dependencies: { next: "15" } }),
    }),
  )
  assert.equal(result.manager, "npm")
  assert.deepEqual(
    result.apps.map((a) => [a.name, a.dir, a.dockerfile, a.port]),
    [["worker", "services/edge/worker", "Dockerfile.worker", 4000]],
  )
})

test("treats a repo without a workspace file as a single app", async () => {
  const result = await discoverApps(memoryFs({ "package.json": pkg({ name: "site", dependencies: { next: "15" } }) }), {
    rootName: "ignored",
  })
  assert.equal(result.monorepo, false)
  assert.deepEqual(result.apps, [
    { name: "site", packageName: "site", dir: ".", kind: "framework", framework: "next", port: 3000, health: "/" },
  ])
})

test("ignores a symlink that points outside the repo", async () => {
  const fs = memoryFs(
    {
      "pnpm-workspace.yaml": "packages: [apps/*]\n",
      "apps/web/package.json": pkg({ name: "web", dependencies: { next: "15" } }),
    },
    { "apps/evil": "../../outside", "apps/web/Dockerfile": "../../../etc/Dockerfile" },
  )
  const result = await discoverApps(fs)
  assert.deepEqual(
    result.apps.map((a) => [a.name, a.kind]),
    [["web", "framework"]],
  )
  assert.deepEqual(result.warnings, ["apps/evil is a symlink to outside the repo, ignored"])
})

test("the node filesystem refuses to read through a symlink out of the repo", async (t) => {
  const base = await mkdtemp(join(tmpdir(), "pullcast-ws-"))
  t.after(() => rm(base, { recursive: true, force: true }))
  await mkdir(join(base, "repo/apps/web"), { recursive: true })
  await mkdir(join(base, "outside/app"), { recursive: true })
  await writeFile(join(base, "outside/app/package.json"), pkg({ name: "outside", dependencies: { next: "15" } }))
  await writeFile(join(base, "repo/pnpm-workspace.yaml"), "packages:\n  - apps/*\n")
  await writeFile(join(base, "repo/apps/web/package.json"), pkg({ name: "web", dependencies: { next: "15" } }))
  await symlink(join(base, "outside/app"), join(base, "repo/apps/evil"))

  const result = await discoverApps(nodeFs(join(base, "repo")))
  assert.deepEqual(
    result.apps.map((a) => a.dir),
    ["apps/web"],
  )
  assert.equal(await nodeFs(join(base, "repo")).readFile("apps/evil/package.json"), undefined)
})

test("reports apps whose names collide and gives the later ones a suffix", async () => {
  const result = await discoverApps(
    memoryFs({
      "pnpm-workspace.yaml": "packages:\n- apps/*\n- sites/*\n",
      "apps/web/package.json": pkg({ name: "@acme/web", dependencies: { next: "15" } }),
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
      health: "/",
    },
  },
})
`,
  )
})
