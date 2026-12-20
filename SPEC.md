# Pullcast spec (MVP)

Repo copy of the Pullcast spec doc (revision 5, approved by review).

Hosting: repo `FindMalek/pullcast`; docs `pullcast.findmalek.engineer`, server `app.pullcast.findmalek.engineer`, previews `<app>-<repo>-pr<n>.pullcast.findmalek.engineer` (public DNS to the-keep, wildcard cert via Cloudflare DNS-01).

## Summary

Pullcast gives every pull request a Vercel-style preview comment on a self-hosted platform. You install one GitHub App, run `npx pullcast init`, and every PR gets a live URL per app, a sticky status comment, a check run and GitHub deployments, all torn down when the PR closes.

- Who it is for: teams and solo devs who host on Dokploy or Coolify and miss Vercel's PR experience.
- What they do today: hand-written GitHub Actions like findplate's `preview.mjs`, Dokploy's built-in previews (one app per repo, no monorepo), or nothing.
- Distribution: MIT, one npm package `pullcast` (core library, CLI, server as `pullcast serve`), a Docker image wrapping it. Each operator self-hosts; the-keep runs Malek's.

## Goals (MVP)

1. A self-hosted server (one Docker image) that registers its own GitHub App from a manifest and reacts to `pull_request`, `issue_comment`, `repository`, `installation` webhooks.
2. Apps from a pnpm / turborepo workspace, deployed through a provider adapter: Dokploy first, Coolify second.
3. One sticky PR comment, updated in place: status row per app, stable PR URL, a "previous deploys" fold, log links; immutable per-commit URLs in M3.
4. A check run and a GitHub deployment per app; inactive and provider resources deleted on PR close.
5. A live build log page streaming provider logs over SSE.
6. `pullcast.config.ts` with `definePreview()`: apps, ports, env, fields, HTTP hooks, plugins.
7. `npx pullcast init` that detects apps and writes config; `pullcast doctor` checks it.
8. Landing page and docs site in findplate's docs style.

Non-goals: a multi-tenant hosted App; building images inside Pullcast; deploying fork PRs without approval; k8s/Vercel/Railway/Fly adapters; per-PR databases; executing repo code on the server. After launch: Lighthouse and bundle-size plugins, compose apps, affected-only rebuilds.

## User flow

Operator, once: deploy `ghcr.io/findmalek/pullcast` with a volume for SQLite; first boot prints a one-time setup token; open `/setup?token=<token>`, which posts a GitHub App manifest (one click creates the App); add a provider connection (Dokploy URL, API key, optional `serverId`, wildcard domain, allowlist of installations/repos). After setup the admin page requires GitHub sign-in as the App owner.

Repo owner, once: install the App; `npx pullcast init` detects apps and writes explicit `apps` in `pullcast.config.ts`, `pullcast doctor` checks it; open a PR with the config, it previews itself. A repo with no config gets nothing.

Every PR: comment with every app `Queued` (with queue position) and a check run per app; each app builds (`Building` with live logs, then `Ready` or `Failed` with log tail); after Ready the stable URL serves the new commit, HTTP hooks run, fields fill in; a new push replaces any queued build, a running build finishes first then the newest commit deploys; on close, queued jobs drop, running builds finish, then everything is deleted and the comment says `Torn down`.

## Architecture

One container. Webhook receiver (HMAC) -> job queue (node:sqlite, keyed by PR, app, SHA) -> orchestrator (plans apps by `dependsOn`, state machine, at most one build in flight per provider server) -> config evaluator (data only, never executes), provider adapters, GitHub writer. Log page proxies the provider's log WebSocket to SSE. The provider builds the exact commit from a zip the server uploads. The core library has no server dependency.

## Provider adapters

```ts
export interface ProviderAdapter {
  name: string
  capabilities: {
    pinCommit: boolean
    cancelQueued: boolean
    cancelRunning: boolean
    logStream: "stream" | "poll"
    compose: boolean
  }
  ensureApp(spec: AppSpec): Promise<AppRef> // create or update by name: build, env, build args, limits, domains
  deploy(ref: AppRef, source: SourceRef): Promise<DeployRef> // returns once the provider accepted the job
  status(ref: DeployRef): Promise<DeployStatus> // pending | queued | building | ready | failed | canceled | lost
  cancel?(ref: DeployRef): Promise<void> // only when cancelQueued (job still waiting) or cancelRunning
  streamLogs(ref: DeployRef, signal: AbortSignal): AsyncIterable<string>
  list(owner: InstanceTag): Promise<AppRef[]> // every app this instance owns, for sweep and reconcile
  teardown(ref: AppRef): Promise<void> // only after a terminal status; verify gone
  snapshotContainers?(ref: AppRef): Promise<ContainerInfo[]> // taken before deploy; the new build serves once an id not in it is running with health `healthy` or `none` (not `starting` or `unhealthy`)
}
// DeployRef.cursor?: string -- provider state to find the deploy again (Dokploy: deployment ids that existed before submit); persisted with the ref
// DeployStatus.ahead?: number -- at least this many builds ahead in the provider queue, when it exposes one (it may hide some)
// A DeployRef is single-use: once terminal it is dead, never polled again or resubmitted (a stale Dokploy ref can resolve to a later build's row)
// deploy may throw BusyError while the app already has a waiting or active job
```

App names: `pc-<instance>-<repoId>-pr<n>-<app>` (instance = 6-char id minted at setup, repoId = GitHub numeric id). Dokploy suffixes `appName` randomly, so the tag lives in `name`. Each instance gets its own Dokploy project; `list` is a project read and `ensureApp` looks up by name before creating (crash between create and persist finds the app on retry).

Dokploy v0.31.4:

- ensureApp: `application.create` (with `serverId`), `saveBuildType` (explicit `railpackVersion`: `null` breaks the build), `saveEnvironment` (env + build args), `update` (memory limit; `healthCheckSwarm` only when the app config gives a probe command that works inside the image, on the app's `port`, with `StartPeriod` at least the Ready window; slim and distroless images have no `wget`/`curl`), `domain.create`. Env goes through dotenv 16 on Dokploy's side: values are quoted, a value ending in `\` or holding a NUL is refused, multi-line values (PEM keys) go in double quotes with `\n` escapes when they hold no `"` or `\`. Concurrent `ensureApp` calls for one name are serialized in-process; across processes the orchestrator's one job per app keeps creates apart. Dockerfile, static and railpack builds in M1; railpack in a pnpm workspace via env `RAILPACK_BUILD_CMD=pnpm --filter <pkg>... build` and `RAILPACK_START_CMD=pnpm --filter <pkg> start` (the config schema needs a `build` shape for these); railpack installs itself from the internet on every build. Nixpacks later.
- deploy: fetch commit tarball, repack to zip, `application.dropDeployment`. Symlinks inside the repo dereferenced, ones pointing outside dropped and listed in the comment (Dokploy rejects symlink entries). Dokploy also aborts the whole upload on any path outside its allowlist (`/^[\w/. :[\]+@~(),=%-]{1,500}$/` on the full extract path), so files with such names (e.g. `$id.tsx`, non-ASCII) are left out and listed in the comment rather than failing the build. The fetcher holds the repo in memory, so it caps unpacked size at 256 MiB and paths at 400 bytes. Zips over 200 MB (Pullcast's cap; Dokploy's own default is 1 GiB) fail with a clear message. The request needs `Content-Length` (chunked gets 411) and must finish within Traefik's 60 s `readTimeout`, so Pullcast runs next to Dokploy or uses its internal URL. Extraction wipes the app's code dir first, so nothing is uploaded while that app has a waiting or active job.
- status: read `deployment.queueList` first, then `deployment.all` (a row is created while the job is still active, so this order can't miss a job); the deployment is the first id not in the pre-submit snapshot. Queue position = waiting or active jobs with an earlier `timestamp` in the same `data.serverId` partition (`queueList` is newest first, mixes partitions and hides other orgs' and deleted apps' jobs, so the position is a lower bound). `cancelled` is terminal: Dokploy flips `running` rows to `cancelled` on boot and its in-memory queue starts empty, so an unrequested `cancelled` or a job in neither list is `lost` and the same SHA is resubmitted once. A failed row's `errorMessage` is null (Dokploy writes the reason to the log), so `error` is the last 20 log lines, stripped of terminal escapes and cut to 2,000 chars. A build running past `stuckBuildMs` (default 60 min) stays `building` with an `error` note for the operator (a hung build can't be cancelled and holds the slot). A different SHA is never submitted over a possibly queued job (the upload overwrites its code).
- cancel: queued jobs via `application.cleanQueues` (removes that app's waiting jobs, returns nothing): clean, re-read `queueList` and `deployment.all`, and throw if the job started in between. Running builds can't be cancelled (`cancelDeployment` is cloud-only, `killBuild` kills every build on the host, `deployment.killProcess` needs a `pid` drop deployments never set). `cancelQueued = true`, `cancelRunning = false`.
- streamLogs: WebSocket `/listen-deployment?logPath=` (plus `&serverId=` for remote-server apps) with `x-api-key`, fallback `deployment.readLogs`. Only once a deployment row exists and its `logPath` is non-empty; before that the log page shows queue position. The socket never closes at the end of a deploy (stop on terminal status); closed with no data means an auth or path failure. Dokploy keeps only the last 10 deployments' logs, so Pullcast keeps its own copy.
- list: `project.one` on the instance's project.
- teardown: `application.cleanQueues` first (a closed PR never builds), wait only for an active job or a `running` row, `application.delete`, then confirm the app is gone from `project.one` and no running container matches its `appName` (Dokploy deletes the row first and ignores a failed `docker service rm`). Never delete under a running build (the build finishes and recreates an orphan Swarm service). The `<appName>:latest` image and BuildKit cache stay; Dokploy only prunes server-wide (`settings.cleanUnusedImages`, `cleanDockerBuilder`, admin key), which is safe only on a dedicated preview `serverId`.
- Not git source (no SHA pin, logs clone URL with token). Not native previews (Dokploy's GitHub App, competing comment, no create API).
- Queue: Dokploy has one in-memory FIFO per server, visible through `queueList` (newest first, org-filtered, hides jobs of deleted apps, lost on restart); the-keep has `buildsConcurrency: 1`, so previews share the queue with production. Pullcast submits one build per server at a time and keeps its own queue (where "newest wins" happens). Docs recommend a Dokploy remote server for previews.

Coolify v4 (source-verified, no live box): create via `POST /applications/private-github-app` or `/public`, env via `PATCH /applications/{uuid}/envs/bulk`, deploy by setting `git_commit_sha` then `POST /deploy`, status `GET /deployments/{uuid}`, logs polled (token needs `read:sensitive`), teardown `DELETE /applications/{uuid}?delete_volumes=true&docker_cleanup=true`. Support is claimed only after the contract suite passes on a live box.

## pullcast.config.ts

The server never executes it: types are stripped and the default export is evaluated as data (objects, arrays, strings, numbers, template literals, calls to known plugin factories). Functions are valid TypeScript but run only in the optional GitHub Action on the user's runner. Same-repo PRs read config from head (so a config PR previews itself); forks read it from base.

```ts
import { definePreview } from "pullcast"
import { qr, screenshot } from "pullcast/plugins"

export default definePreview({
  provider: "the-keep", // a connection the server allows for this repo
  skip: { drafts: true, bots: true, paths: ["docs/**", "*.md"] },
  apps: {
    api: {
      build: { dockerfile: "apps/api/Dockerfile" }, // context is the repo root
      port: 3001,
      health: "/health",
      memory: "512m",
      env: { DATABASE_URL: { secret: "PREVIEW_DATABASE_URL" } },
    },
    web: {
      build: { dockerfile: "apps/web/Dockerfile" },
      port: 3000,
      dependsOn: ["api"],
      env: { NEXT_PUBLIC_API_URL: "{{apps.api.url}}" }, // non-secret, so also a build arg
      hooks: {
        afterDeploy: { request: "POST /api/dev/seed", headers: { "x-seed-key": { secret: "SEED_KEY" } } },
      },
      fields: [
        { label: "Admin", value: "{{url}}/admin" },
        { label: "Login", value: "{{hooks.afterDeploy.email}}" },
        { label: "Password", value: "{{hooks.afterDeploy.password}}", secret: true },
        async (ctx) => [{ label: "Bundle", value: await bundleSize(ctx) }], // Action only
      ],
      plugins: [qr(), screenshot({ paths: ["/", "/pricing"] })],
    },
  },
})
```

- Templates `{{url}} {{pr}} {{sha}} {{shortSha}} {{branch}} {{apps.<name>.url}} {{hooks.afterDeploy.<key>}}`; `apps.<name>.url` is the preview URL of any app in the config for the same PR (hosts are deterministic, so two apps can name each other); hook keys work in fields only; unknown keys fail validation.
- Plain env values go in as runtime env and Docker build args. Secret values are runtime-only unless the variable sets `buildArg: true`. Approving a fork SHA warns that it runs with the base config's secrets.
- `dependsOn` graph sets deploy order only; cycles fail validation; a failed dependency makes dependants `Skipped`.
- `{ secret: "NAME" }` reads the server's per-repo secret store (set in the admin page); masked in logs, never in the comment.
- Server hooks are declarative HTTP requests: config gives method and path; the host is always the app's preview host, resolved once and connected by IP (no rebinding), redirects never followed, private/loopback refused unless the operator allows a range (LAN wildcard, NAT hairpin), secret headers go nowhere else; JSON response capped at 16 KB / 30 s from `afterDeploy` becomes `{{hooks.afterDeploy.*}}`, with line breaks escaped; failure = `Ready, hook failed`.
- Function fields and Chromium plugins run in the optional `pullcast` GitHub Action, which posts results authenticated by the run's GitHub OIDC token. Only pure plugins (QR) run on the server.
- Field values are untrusted: markdown-escaped, `@` mentions neutralised, links only for https on the preview's host, 200 chars per value, 20 fields per app.
- `secret: true` values never enter the comment; the log page shows them after GitHub sign-in with repo read access.
- No implicit discovery on the server; `init` writes explicit apps.

## PR comment, checks, deployments, URLs

M1: one provider app per PR per app, redeployed in place; the stable URL serves the newest successful build. Immutable per-commit URLs come in M3 after the spike decides routing (Dokploy domains can't move between apps; same-host routers tie on rule length and Traefik picks one in an unspecified order that can flip on any reload). Candidates: per-commit apps plus Pullcast-owned routing for the stable host, or swapping the stable host add-then-remove, only after the new app is Ready (during the overlap either app may serve). Delete-then-create was not measured. Per-commit previews share backing services, so migrations can break older commits; documented. A wildcard cert is required (LE 50/week/domain); `doctor` checks.

- Stable `web-pr-12.preview.example.com`; per-commit (M3) `web-pr-12-a1b2c3d...` kept for `retain` (default 2); log page `/logs/<deployId>?t=<signed>`, 14 days.
- Comment: starts with the marker `<!-- pullcast:comment v1 -->` and ends with `<!-- pullcast:state <base64url JSON> -->` (secret values blanked), at most 20 apps, kept under 64,000 bytes by dropping embedded field state, then field sections, then the state, then rows; only read from comments authored by this App (`performed_via_github_app.id`). Display cache only; DB and provider `list` are truth; provider ids never read from a comment. Writes serialised per PR, debounced 2 s.
- Ready = provider done (only the trigger: Dokploy marks `done` before the container is up, even for a crash on boot) AND a container id not in the pre-deploy snapshot (`snapshotContainers`, Dokploy: `docker.getContainersByAppNameMatch`) is `running` and not `unhealthy` (also `(healthy)` when `healthCheckSwarm` is set), AND only then an HTTP probe through Traefik passes: `GET <health>` every 3 s up to 120 s, 2xx or unfollowed 3xx; `init` sets `health` per app, APIs should name one (a bare 404 is ambiguous with Traefik's unrouted 404). A per-build marker the app echoes is optional, never required. Swarm updates are start-first with auto-rollback. With `healthCheckSwarm` set, a failed redeploy leaves the old container serving: `Failed (unhealthy), serving an older build`; the `:latest` tag then points at the failed build until the next good deploy, so a restart would bring the broken build up; stated in the comment. Without a healthcheck (untested) the rollback lands on the same broken `:latest`: the comment says `Failed` and the preview is down. `protect: true` sends basic-auth creds. Probe uses the hook network rules.
- Preview hosts are `<app>-<repo>-pr<n>`, each part slugified to lowercase `[a-z0-9-]` (dots and underscores become dashes, runs collapsed), cut to 63 chars with a 4-char hash when long; `ensureApp` refuses a host already used on the provider (Dokploy doesn't check; Traefik routes the host to one app, picked arbitrarily, and the pick can change on reload); two orgs with the same repo name means the second is refused, documented.
- Statuses: Queued (with position), Building, Ready, Failed, Superseded, Skipped (fork, draft, bot, paths, failed dependency), Torn down.
- Check runs: `pullcast / web` on head SHA; neutral on Superseded and Skipped.
- Deployments: one per app per commit, shared environment per app `Preview / web`, transient, `auto_inactive: false`, inactive on teardown.
- Teardown: drop unsubmitted jobs, wait for running builds, `beforeTeardown` hook (the preview host is still up; best-effort, capped at 30 s, never blocks deletion), delete apps, deployments inactive, comment `Torn down`.
- Reconcile on startup and hourly: open PRs vs DB vs provider `list`; missing deploys queued (recovers missed webhooks); closed or 14-day-idle apps deleted, images pruned where the provider allows it (Dokploy: global prune, dedicated preview server only). Jobs keyed by PR+app+SHA, so redelivery is a no-op after success and reruns after failure.

## Security model

- Fresh-server claim: `/setup` and admin need a one-time token from the container log; afterwards GitHub sign-in as the App owner.
- Forged webhooks: HMAC-SHA256, constant-time.
- PR code on server: none. Config is data, hooks are HTTP to the preview, functions and Chromium run in the user's Action.
- Fork PRs: `Skipped`, base config; a writer comments `/pullcast deploy` to approve that SHA; new push needs re-approval.
- Connection allowlist per installation/repo.
- Forged sticky comment: author check; no provider ids from comments.
- Hostile fields: escaping, caps, link host check.
- Git credentials: archive fetched with a 1 h installation token, uploaded as zip.
- Secrets: never in the comment; log page after GitHub sign-in; masked in streams.
- Log page: HMAC-signed 14-day links; public repos also require sign-in.
- Private-repo previews: opt-in `protect: true` (Dokploy basic auth), creds on the log page.
- Previews share the provider network: documented; separate `serverId` recommended.
- Cost caps per server: 20 live preview apps, 1 build in flight, `memory` per app (default 512 MB), drafts and bot PRs skipped by default, 14-day idle sweep with image prune (global on Dokploy, so only on a dedicated preview server).
- Previews are same-site with the server: `__Host-` host-only cookies for session and OAuth state, non-GET and API requests rejected unless `Sec-Fetch-Site: same-origin` (Origin check when the header is absent); exempt: the webhook endpoint (HMAC), the OAuth callback (`state`), and GET navigations to admin pages and signed log links opened from GitHub; CSRF tokens on mutations, no CORS. Docs recommend a separate registrable domain for previews; on the-keep sharing `findmalek.engineer` is an accepted personal-lab risk.
- At rest: App key, webhook secret, provider keys, repo secrets encrypted with `PULLCAST_SECRET_KEY` (32 bytes, base64; AES-256-GCM). Without it, first boot generates a 0600 `secret.key` in the data dir; a wrong key, or a missing one once encrypted data exists, refuses to start.
- App permissions: checks write, deployments write, pull requests write, issues write, contents read, metadata read. Events: pull_request, issue_comment, repository (publicized/privatized), installation, installation_repositories.

## Repo layout

```text
packages/pullcast/   npm package: core, config, workspace, github, providers, plugins, cli, server (bin: pullcast)
apps/server/         Dockerfile and compose template
apps/docs/           landing + docs (fumadocs, from findplate's docs/)
.github/             ci, release, labels, templates
```

Server on Node 26 (node:sqlite); published CLI and library target Node 22+. Tests: `node --test` on TS sources; fake provider + recorded payloads; adapter contract suites against real instances on manual dispatch only, in a dedicated project. CI required on every PR. Image to ghcr on main. Changesets + npm provenance.

## Milestones

| #   | Milestone | Issue                                                                               | Done when                                                                                                                                                                                                                                                                            |
| --- | --------- | ----------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1   | M0        | Monorepo scaffold, biome, CI, templates, labels                                     | CI green on an empty package                                                                                                                                                                                                                                                         |
| 2   | M0        | Dokploy spike on the-keep in a throwaway project                                    | `docs/spikes/dokploy.md` answers: dropDeployment multipart with API key, symlinks, remote upload time at 2k/10k files, domain swap gap, duplicate host routing, delete mid-build, crash-on-boot, 429s, queue impact, memory per container, railpack build command in a pnpm monorepo |
| 3   | M0        | Adapter interface, fake provider, contract suite                                    | green on the fake, incl. crash between create and persist                                                                                                                                                                                                                            |
| 4   | M0        | Config schema, static evaluator (AST allowlist, never vm/eval), template engine     | hostile corpus rejected (computed keys, getters, `__proto__`, spread, deep nesting, huge arrays, imports, `process.env`); functions kept, never run                                                                                                                                  |
| 5   | M0        | Action contract: OIDC audience, claim binding, endpoint, preview URL discovery      | written before the config schema freezes                                                                                                                                                                                                                                             |
| 6   | M1        | Dokploy adapter, in-place redeploy, health-gated Ready                              | contract suite green against the spike project                                                                                                                                                                                                                                       |
| 7   | M1        | Comment renderer: author check, base64 state, escaping                              | hostile branch names and field values render inert                                                                                                                                                                                                                                   |
| 8   | M1        | Orchestrator, per-server queue, supersede, teardown after terminal                  | rapid pushes and close-during-build pass on the fake                                                                                                                                                                                                                                 |
| 9   | M1        | Server core: webhooks, job store, encrypted sqlite                                  | replayed payloads drive the fake                                                                                                                                                                                                                                                     |
| 10  | M1        | Setup and admin: setup token, manifest flow, owner sign-in, allowlist, secret store | `/setup` refuses without the token; non-owner can't open admin                                                                                                                                                                                                                       |
| 11  | M1        | Fork gate and `/pullcast deploy` with secrets warning                               | fork PR stays Skipped until a writer approves its SHA                                                                                                                                                                                                                                |
| 12  | M1        | Check runs and deployments per app                                                  | visible on a sandbox PR                                                                                                                                                                                                                                                              |
| 13  | M1        | Docker image and compose at `app.pullcast.findmalek.engineer`                       | a sandbox PR gets a preview and a teardown                                                                                                                                                                                                                                           |
| 14  | M1        | Docs skeleton at `pullcast.findmalek.engineer`                                      | quickstart and config reference live                                                                                                                                                                                                                                                 |
| 15  | M2        | Reconcile, sweep, caps, image prune, skip policy                                    | a webhook dropped while down is recovered                                                                                                                                                                                                                                            |
| 16  | M2        | Live log page: SSE, queue position, masking, sign-in                                | logs stream during a build                                                                                                                                                                                                                                                           |
| 17  | M2        | HTTP hooks (host pinned, no redirects, no private IPs), fields                      | seeded login shows; password only on log page                                                                                                                                                                                                                                        |
| 18  | M2        | `npx pullcast init` and `doctor`                                                    | fresh repo to merged config in one run                                                                                                                                                                                                                                               |
| 19  | M2        | Dockerfiles for FindMalek/website and dukkani (PRs to those repos)                  | both build from the repo root                                                                                                                                                                                                                                                        |
| 20  | M2        | Dogfood on FindMalek/website                                                        | a merged PR with a preview                                                                                                                                                                                                                                                           |
| 21  | M3        | Per-commit URLs with the spike's routing                                            | previous commits reachable; stable URL never 404s                                                                                                                                                                                                                                    |
| 22  | M3        | GitHub Action: function fields, QR, screenshots                                     | screenshots in a website PR comment                                                                                                                                                                                                                                                  |
| 23  | M3        | Coolify adapter                                                                     | contract suite green on a live Coolify box                                                                                                                                                                                                                                           |
| 24  | M3        | Docs complete and landing page                                                      | every section in the docs plan                                                                                                                                                                                                                                                       |
| 25  | M3        | npm release with provenance                                                         | `npx pullcast init` from npm on Node 22.13                                                                                                                                                                                                                                           |
| 26  | M3        | Dogfood on ceraghit and dukkani                                                     | a merged PR with a preview on each                                                                                                                                                                                                                                                   |

M1 runs only against a private sandbox repo; public dogfooding starts in M2.
