# Dokploy spike (issue #2)

Run on the-keep, Dokploy `v0.31.4`, Traefik `v3.7.19`, single Swarm node, `buildsConcurrency: 1`, 8 cores, 30 GiB RAM.
Everything lived in a throwaway project `pullcast-spike`, deleted at the end (apps, images, project, temp files).
Calls went through the public API (`https://<dokploy>/api/<procedure>`, header `x-api-key`) from a laptop, or through `localhost:3000` on the box where the laptop uplink was too slow.
Procedure names and inputs were checked against `settings.getOpenApiDocument` and the compiled router in the Dokploy image.

## Spec corrections

1. **The queue is visible.** `deployment.queueList` (no input, owner/admin key) returns every waiting and active job on the server: `{id, state: waiting|active, data.applicationId, timestamp, processedOn}`. The spec's "a waiting job leaves no trace" and the health-polling / ceiling heuristic for lost jobs are not needed: queue position = index in `queueList`, a job is lost when it is in neither `queueList` nor `deployment.all`. The queue is still in memory (lost on a Dokploy restart) and a `deployments` row still only appears when the job starts.
2. **Queued jobs can be cancelled per app.** `application.cleanQueues {applicationId}` removes that app's waiting jobs and nothing else (verified). Running builds still can't be cancelled: `deployment.killProcess` exists but needs `pid`, which is `null` for drop deployments, so it returns `400 Deployment is not running`. Capabilities: cancel queued = yes, cancel running = no.
3. **Duplicate hosts do not split traffic.** With the same host on two apps, the router that existed first got 100% of requests (40/40, then 20/20 against a newer app that sorts first by name). Removing the holder's domain moved traffic to the other app within ~5 s with zero failed requests. The tie-break is undocumented Traefik behaviour, so keep the "refuse a host already used" rule, but this gives M3 a zero-gap swap: add the host to the new app, then delete it from the old one.
4. **`done` is not Ready.** `done` lands as soon as Dokploy issues the Swarm update, before the new container listens. A crash-on-boot build is also reported `done`. Ready must come from Pullcast probing the preview URL (ideally a build marker, since the old container may still be the one answering).
5. **Crash-on-boot leaves a trap.** Swarm rolls back (`UpdateConfig: start-first, FailureAction: rollback`) and the old container keeps serving, but Dokploy tags every build `<appName>:latest`, so the tag now points at the crashing image. Any restart of the old task (reboot, OOM) starts the broken image. The adapter has to report this deploy as failed and show "serving an older build".
6. **`saveBuildType` must send `railpackVersion` explicitly.** `null` makes Dokploy download `railpack-vnull-...` and fail. `0.15.4` (the binary bundled on the box) works.
7. **Railpack monorepo build:** with env `RAILPACK_BUILD_CMD=pnpm --filter <pkg>... build` and `RAILPACK_START_CMD=pnpm --filter <pkg> start`, a pnpm workspace builds and runs only that package. Without them railpack runs the root `pnpm run build` (every package) and finds no start command (container restarts forever with `CMD /bin/bash`). Railpack can move into M1 with these two env vars.
8. **Deleting during a running build leaves an orphan.** `application.delete` returns at once, `application.one` 404s, the job vanishes from `queueList`, but the build keeps going and then creates a Swarm service with no Dokploy record (removed by hand in the spike). Confirms "never delete under a running build". Deleting while the job is only waiting is clean (the job is dropped).
9. **Symlinks** are rejected with HTTP **500** (not 4xx): `Dangerous node entries are not allowed: link.txt`. No deployment row is created.
10. **Uploads are bandwidth bound, and a ~60 s cap applies through the proxy.** From the laptop (~30-50 KB/s uplink) a 3.6 MB zip got `502` after 61.5 s with the upload unfinished. The likely cause is Traefik v3's default 60 s `readTimeout` (the static config sets no timeout; not proven). The 200 MB limit should be expressed as "must upload within 60 s", and Pullcast should run close to Dokploy (same box or LAN) or call it on the internal URL.

## Results

### 1. dropDeployment multipart with an API key: confirmed

```
curl -X POST https://<dokploy>/api/application.dropDeployment -H "x-api-key: $KEY" \
  --form-string applicationId=$A -F zip=@app1.zip
true
HTTP 200 upload=637B total=0.96s      # laptop -> public URL, tiny Dockerfile app
```

Box-local through Traefik, generated files of ~3 KB each (Dockerfile ignores them):

| files  | zip    | upload | build          |
| ------ | ------ | ------ | -------------- |
| 2,000  | 3.6 MB | 0.57 s | 0.7 s (cached) |
| 10,000 | 18 MB  | 2.08 s | 0.6 s (cached) |

From the laptop the same 2k and 10k zips failed with `502` after ~61 s (correction 10).
`application.create` suffixes `appName` (`pc-spike-a` became `pc-spike-a-ezsfpo`); `name` is kept as given (spec already says this).
`dropDeployment` writes the zip to the app's code dir before queueing, so a second upload overwrites a queued job's code (spec rule stands).

Adapter: upload once per build, from near the box; zip size check is a time budget, not only 200 MB.

### 2. Finding the deployment: confirmed, with a better source

Polling `deployment.all?applicationId=` every 2 s after submit:

```
Ex_wXGRogBk6X5KcxbKe7 running createdAt=04:13:54.864 startedAt=04:13:54.864 finished=None pid=None
Ex_wXGRogBk6X5KcxbKe7 done    createdAt=04:13:54.864 startedAt=04:13:54.864 finished=04:14:05.021
```

Statuses seen: `running`, `done`, `error`. `startedAt` exists but always equals `createdAt`, because the row is created when the job starts (queued app `Z` uploaded at 11:41:43, its row `createdAt` 11:42:29.496, right after the job ahead finished at 11:42:29.205).
Rows carry `logPath`, `errorMessage`, `finishedAt`. One app's oldest row disappeared between days (3 rows where 4 were seen); unexplained, so never rely on old rows.

Adapter: newest row with `createdAt >= submit time` is still right; while there is none, read `queueList`.

### 3. Logs: confirmed

- WebSocket `wss://<dokploy>/listen-deployment?logPath=<urlencoded logPath>` with header `x-api-key`: opened in ~1.6 s, sent the whole file so far, then tails. It does **not** close when the deployment ends; stop on a terminal status from polling.
- A bad key: socket opens, then closes `1005` with zero messages. No auth error frame, so "closed with no data" has to be treated as an auth/path failure.
- Fallback `deployment.readLogs?deploymentId=&tail=1..10000` returns the log as one JSON string. Works.

### 4. Domain: confirmed, plus duplicate host behaviour (correction 3)

```
domain.create {host: spike-pr1.pullcast..., port: 80, https: true, certificateType: letsencrypt, applicationId: A}
200 after 0.9s     # no redeploy needed
hello v1 200 ; /health -> ok 200
subject= /CN=*.pullcast.findmalek.engineer   issuer= Let's Encrypt
```

The wildcard cert is reused; no ACME order. Same host on app B: both apps get a Traefik file with identical `Host()` rules, `domain.create` raises no error, 40/40 requests went to A. Deleting A's domain: requests flipped to B after ~5 s, no failures. A third app `pc-spike-0` (newer, sorts first) got 0/20.
`domain.update` takes no `applicationId`, so a domain cannot move between apps (spec confirmed).

Adapter: duplicate check stays; M3 per-commit swap = add-then-remove, not delete-then-create.

### 5. Health: differs from spec (corrections 4 and 5)

Default Swarm config Dokploy creates: `UpdateConfig {Parallelism 1, Order start-first, FailureAction rollback, Monitor 5s}`, `RestartPolicy {Condition any, Delay 5s}`.

Slow boot (`sleep 20` before listening), **no healthcheck**: deployment `done` 3 s after upload, then `502 Bad Gateway` for ~19 s until the new container listened, even with start-first.

Same, **with** `application.update {healthCheckSwarm: {Test: [CMD-SHELL, "wget -q -O- http://127.0.0.1/health || exit 1"], Interval: 2e9, Timeout: 2e9, StartPeriod: 60e9, Retries: 3}}` (nanoseconds): old version answered until the new one was healthy, zero errors. `done` still arrived before health.

Crash on boot (`exit 1` after 2 s), with the healthcheck: deployment `done`; old task kept serving; Swarm `UpdateStatus: rollback_completed`. Running container image `sha256:c870...`, while `<appName>:latest` = `sha256:d26f...` (the crash build).

`docker.getContainersByAppNameMatch?appName=` listed only the old, healthy container mid-crash (the new one had already exited): `{containerId, name: "<appName>.1.<taskId>", state, status: "Up ... (healthy)"}`. Old and new differ by task id in `name` and by `containerId`, but there is no image id or build marker, so it can't say which build a container runs.

Adapter: always set `healthCheckSwarm` (from the app's health path), gate Ready on an HTTP probe of the preview host that checks a per-build marker (e.g. a `PULLCAST_BUILD` env exposed on a header or `/health`), and report a deploy whose marker never shows up as failed.

### 6. Queue: differs from spec (corrections 1 and 2)

Three uploads back to back (A uncached 45 s build, then Z, then B):

```
11:41:45 q=[job-72:waiting:B; job-71:waiting:Z; job-70:active:A]  A=running Z=done(old) B=done(old)
cleanQueues B
11:41:54 q=[job-71:waiting:Z; job-70:active:A]
...      A finished 11:42:29.205 -> Z row created 11:42:29.496; B never got a row
```

`queueList` covers the whole server, so it also showed another project's production build (`job-73`) that our job waited behind. Implementation (read from the image): one in-memory queue partitioned by server, jobs grouped per app, concurrency from `buildsConcurrency`.

Adapter: queue position and "lost" come from `queueList`; "newest wins" can use `cleanQueues` for a stale waiting job instead of waiting it out.

### 7. Teardown: confirmed, with leftovers

```
application.delete -> 200 ; application.one -> 404 "Service not found" ; deployment.all -> 404
```

Removed by Dokploy: Swarm service, containers (a few seconds later), Traefik file, `/etc/dokploy/applications/<appName>`, `/etc/dokploy/logs/<appName>`. Volumes: none created. **Left behind:** the image `<appName>:latest` (6.8 MB busybox, 727 MB railpack) and the BuildKit cache. No API to remove them was found.
After teardown the host answers `404` from Traefik.

Adapter: teardown as specced; document that image cleanup is the operator's job (Dokploy's own docker cleanup settings), and track total image size in `doctor`.

### 8. NAT hairpin: works

```
docker run --rm curlimages/curl https://spike-pr1.pullcast...      -> 200 (resolves to the box's tailscale IP via MagicDNS)
... --resolve spike-pr1...:443:<public IP>                           -> 200 (real hairpin via the router)
```

Adapter: the Ready probe can run from a container on the same box.

### 9. Symlinks: confirmed (correction 9)

```
zip -y with link.txt -> real.txt
HTTP 500 {"message":"Dangerous node entries are not allowed: link.txt"}
```

### Other items from the issue

- **429s:** none. 150 `deployment.all` calls at 20 in parallel: 150 x 200. 30 bad-key calls: 30 x 401.
- **Memory per container:** busybox httpd 0.5-2.7 MiB; railpack Node app started through `pnpm --filter web start` 63 MiB (pnpm wrapper included). Existing Node preview apps on the box sit at 60-100 MiB. With ~10 GiB free, budget ~100 MiB per preview and set `memoryLimit` per app.
- **Remote upload time at 2k/10k files:** see item 1; local processing is ~2 s at 10k files, the network is the bottleneck.
- **Domain swap gap:** none observed when the new host is added before the old one is removed (item 4).
- **Railpack in a pnpm monorepo:** corrections 6 and 7. First railpack build pulled ~280 MB of builder images (~50 s).

## What this changes for the adapter (#6)

- status: `deployment.all` + `queueList`; drop the downtime-watch and ceiling heuristic.
- cancel: `capabilities.cancelQueued = true` via `cleanQueues`, running builds not cancellable.
- Ready: own HTTP probe with a build marker; `done` and Swarm state are not enough.
- ensureApp: always send `healthCheckSwarm`, and `railpackVersion` when railpack.
- deploy: run Pullcast near Dokploy; fail fast on zips that can't upload in 60 s.
- teardown: unchanged; never during a running build (orphan service).
