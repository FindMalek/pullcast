# Dokploy spike (issue #2)

Run on the-keep, Dokploy `v0.31.4`, Traefik `v3.7.19`, single Swarm node with no remote servers (`server.all` is `[]`), `buildsConcurrency: 1`, 8 cores, 30 GiB RAM.
Everything lived in a throwaway project `pullcast-spike`. At the end the apps, their `<appName>:latest` images, the project and temp files were deleted. The BuildKit cache from the spike builds was **not** cleaned, because the only way to do that is a server-wide prune (item 7).
Calls went through the public API (`https://<dokploy>/api/<procedure>`, header `x-api-key`) from a laptop, or through `localhost:3000` on the box where the laptop uplink was too slow.
Procedure names and inputs were checked against `settings.getOpenApiDocument` and the compiled router in the Dokploy image, and against the v0.31.4 source (paths below are in the Dokploy repo).

Scope: every number here is from the local partition of a single node. Remote Dokploy servers (the setup the spec recommends for previews) were not tested; see "Not tested".

## Spec corrections

1. **The queue is visible, with limits.** `deployment.queueList` (no input, admin key) returns waiting and active jobs: `{id, state: waiting|active, data.applicationId, data.serverId, timestamp, processedOn}`. The spec's "a waiting job leaves no trace" and the downtime watch are not needed for lost-job detection. But:
   - the list is sorted **newest first** (`b.timestamp - a.timestamp`), so its index is not a queue position;
   - it mixes every partition (one per `serverId`, local jobs under `__local__`);
   - it hides rows it can't resolve to a service: other orgs, members without access, and jobs of deleted apps (an active job of a deleted app still holds the build slot but is invisible);
   - it is in memory: a Dokploy restart empties it.

   Queue position = number of jobs in the same partition (same `data.serverId`) with an earlier `timestamp` (or lower job sequence) that are waiting or active. Because of the hidden rows this is a lower bound. A deployment row still only appears when the job starts.

2. **Statuses include `cancelled`, and the lost rule needs a read order.** The status enum is `running | done | error | cancelled`. On every boot Dokploy runs `initCancelDeployments`, which flips all `running` rows to `cancelled`, and the queue starts empty. So after a Dokploy restart or host reboot mid-build, the row exists as `cancelled` and the job is in no queue.
   - `cancelled` is terminal. A `cancelled` row Pullcast didn't ask for, or a job in neither list, is `lost`; resubmit the same SHA once.
   - Read `queueList` **first**, then `deployment.all`. The row is created while the job is still active, so in that order a job can't slip between the reads. The other order can show a fast job in neither list.
   - A hung `docker build` never reaches a terminal status and can't be cancelled (correction 3), and it holds the only build slot. Keep a ceiling as an operator-visible "stuck build" signal, not as a lost rule.

3. **Queued jobs can be cancelled per app; running builds can't.** `application.cleanQueues {applicationId}` removes that app's waiting jobs only (verified, and `removeWaiting` in source). It returns nothing, so it can't say whether it removed anything; the job may have gone active between the read and the call. Safe order: `cleanQueues`, then re-read `queueList` and `deployment.all` to confirm the job is neither waiting nor active, then upload.
   Running builds: `application.cancelDeployment` is cloud-only, `killBuild` is `pkill` of every `docker build` on the host, and `deployment.killProcess` uses the row's `pid`, which only schedules set, so for drop deployments it returns `400 Deployment is not running`. Capabilities: `cancelQueued = true`, `cancelRunning = false`.

4. **Duplicate hosts don't split traffic, but who wins is unspecified.** Dokploy writes ``Host(`<host>`)`` with no priority, so Traefik gives both routers the same priority (rule length) and the same provider. The order then comes from ranging over a Go map and `sort.Sort`, which is neither creation order nor name order, and it can change on **any** Traefik reload (every domain add/remove or app deploy that touches the dynamic dir). The spike's 40/40, 20/20 and 0/20 samples cannot be told apart from chance. Consequences:
   - keep the "refuse a host already used" rule;
   - an M3 swap is add-then-remove, and only once the new app is Ready: during the overlap the tie can land on either app;
   - delete-then-create was **not** measured; it stays a candidate.

5. **`done` is not Ready.** `deployApplication` marks `done` right after issuing the Swarm update, with no convergence wait. A crash-on-boot build is `done` too. Without a Swarm healthcheck a slow-booting app gave 502s for ~19 s even though updates are start-first. See Results §5 for the signal that does work.

6. **Crash-on-boot leaves the `:latest` tag on the broken build.** With `healthCheckSwarm` set (as tested), Swarm rolls back and the old container keeps serving, but every build is tagged `<appName>:latest` (`getImageName`; railpack uses `name=<appName>` too), so the tag now points at the crashing image. A restart of the old task (reboot, OOM) would start the broken image; this is inferred from the digest mismatch, the restart itself was not tested. Only the next successful deploy retags it; with no further push, a reboot brings the preview back crash-looping. With a healthcheck the comment says "Failed (unhealthy), serving an older build". Without one (not tested), the old task is replaced as soon as the new one starts, and the rollback lands on the same broken `:latest`, so the comment says failed and the preview is down. A crash on the **first** deploy (nothing to roll back to) was not tested either.

7. **Images can only be pruned server-wide.** `application.delete` leaves `<appName>:latest` and the BuildKit cache. There is no per-image removal; `settings.cleanUnusedImages`, `cleanDockerBuilder` and `cleanAll` (admin, optional `serverId`) run `docker image prune --all --force` / `docker builder prune --all --force` on the whole server. That also removes images of stopped production services, so it is only safe on a dedicated preview `serverId`.

8. **`saveBuildType` with `railpackVersion: null` breaks railpack.** It downloads `railpack-vnull-...` and fails. Send the version explicitly (`0.15.4`, also the DB default, so omitting the field works too). The builder installs railpack from the internet (`railpack.com/install.sh` with `RAILPACK_VERSION`) on every build, so railpack builds need outbound internet.

9. **Railpack works in a pnpm monorepo with two env vars:** `RAILPACK_BUILD_CMD=pnpm --filter <pkg>... build` and `RAILPACK_START_CMD=pnpm --filter <pkg> start`. Without them railpack runs the root `pnpm run build` (every package) and finds no start command (container restarts forever with `CMD /bin/bash`). Tested on one toy workspace only.

10. **Deleting during a running build leaves an orphan.** `application.delete` returns at once, `application.one` 404s, the job vanishes from `queueList`, but the build keeps going and `mechanizeDockerContainer` then creates a Swarm service with no Dokploy record (removed by hand in the spike). Confirms "never delete under a running build". Deleting while the job is only waiting is clean (delete drops waiting jobs).

11. **Uploads: 60 s through Traefik, Content-Length required, extraction wipes first.**
    - Traefik v3's `respondingTimeouts.readTimeout` defaults to 60 s and covers the whole request body; Dokploy's static Traefik config sets no `transport`. From the laptop (~30-50 KB/s uplink) a 3.6 MB zip got `502` after 61.5 s. So an upload must finish within 60 s through the proxy. Run Pullcast next to Dokploy (same box or LAN, or the internal URL).
    - A multipart request without `Content-Length` gets `411`; the form can't be streamed chunked.
    - Dokploy's own cap is `OPENAPI_MAX_UPLOAD_SIZE`, default 1 GiB. The 200 MB cap is Pullcast's own choice.
    - `unzipDrop` recreates the code dir before extracting. Every upload wipes the app's code, also under a build that's already running, and a rejected upload (symlink) leaves a half-extracted tree that a previously queued job for that app would build.

12. **Symlinks** are rejected with HTTP **500** (not 4xx): `Dangerous node entries are not allowed: link.txt`, thrown mid-extract after the wipe (correction 11). No deployment row is created.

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

From the laptop the same 2k and 10k zips failed with `502` after ~61 s (correction 11). No successful remote upload of a large zip was measured. On a remote `serverId`, `unzipDrop` does an SSH `mkdir -p` plus one SFTP upload per file inside the request, so 10k files will be far slower than 2 s (not tested).
`application.create` suffixes `appName` (`pc-spike-a` became `pc-spike-a-ezsfpo`); `name` is kept as given (spec already says this).

Adapter: upload once per build, from near the box, with `Content-Length`; never upload while that app has a waiting or active job (wipe).

### 2. Finding the deployment: confirmed, with a better source

Polling `deployment.all?applicationId=` every 2 s after submit:

```
Ex_wXGRogBk6X5KcxbKe7 running createdAt=04:13:54.864 startedAt=04:13:54.864 finished=None pid=None
Ex_wXGRogBk6X5KcxbKe7 done    createdAt=04:13:54.864 startedAt=04:13:54.864 finished=04:14:05.021
```

Statuses seen: `running`, `done`, `error`; the enum also has `cancelled` (correction 2). `startedAt` always equals `createdAt`, because the row is created when the job starts (queued app `Z` uploaded at 11:41:43, its row `createdAt` 11:42:29.496, right after the job ahead finished at 11:42:29.205).
Rows carry `logPath`, `errorMessage`, `finishedAt`. `createDeployment` can insert an `error` row with `logPath: ""`. Dokploy keeps only the last 10 rows per app and deletes their log files (`removeLastTenDeployments`). One app's oldest row disappeared between days (3 rows where 4 were seen); the 10-row limit doesn't explain it, so never rely on old rows.

Adapter: snapshot the app's deployment ids before submit and take the first new id. That avoids comparing Dokploy's clock with Pullcast's (`createdAt >= submit time` would). While there is no new row, read `queueList` (read order in correction 2).

### 3. Logs: confirmed

- WebSocket `wss://<dokploy>/listen-deployment?logPath=<urlencoded logPath>` with header `x-api-key` (add `&serverId=` for apps on a remote server): opened in ~1.6 s, sent the whole file so far, then tails. It does **not** close when the deployment ends; stop on a terminal status from polling.
- A bad key: socket opens, then closes `1005` with zero messages. No auth error frame, so "closed with no data" has to be treated as an auth/path failure.
- Fallback `deployment.readLogs?deploymentId=&tail=1..10000` returns the log as one JSON string. Works.
- Skip logs when `logPath` is empty. Since Dokploy deletes log files past the last 10 deployments, the Pullcast log page needs its own copy to keep logs for 14 days.

### 4. Domain: confirmed, plus duplicate host behaviour (correction 4)

```
domain.create {host: spike-pr1.pullcast..., port: 80, https: true, certificateType: letsencrypt, applicationId: A}
200 after 0.9s     # no redeploy needed
hello v1 200 ; /health -> ok 200
subject= /CN=*.pullcast.findmalek.engineer   issuer= Let's Encrypt
```

The wildcard cert is reused; no ACME order. Same host on app B: both apps get a Traefik file with identical `Host()` rules and `domain.create` raises no error. 40/40 requests went to A. Deleting A's domain: requests flipped to B after ~5 s, no failures. A third app `pc-spike-0` got 0/20. By source these are samples of an unspecified tie-break, not a rule (correction 4).
`domain.update` takes no `applicationId`, so a domain cannot move between apps (spec confirmed).

Adapter: duplicate check stays; an M3 swap is add-then-remove after the new app is Ready; delete-then-create unmeasured.

### 5. Health: differs from spec (corrections 5 and 6)

Default Swarm config Dokploy creates: `UpdateConfig {Parallelism 1, Order start-first, FailureAction rollback, Monitor 5s}`, `RollbackConfig start-first`, `RestartPolicy {Condition any, Delay 5s}`.

Slow boot (`sleep 20` before listening), **no healthcheck**: deployment `done` 3 s after upload, then `502 Bad Gateway` for ~19 s until the new container listened, even with start-first.

Same, **with** `application.update {healthCheckSwarm: {Test: [CMD-SHELL, "wget -q -O- http://127.0.0.1/health || exit 1"], Interval: 2e9, Timeout: 2e9, StartPeriod: 60e9, Retries: 3}}` (nanoseconds; busybox has `wget`): old version answered until the new one was healthy, zero errors. `done` still arrived before health.

Crash on boot (`exit 1` after 2 s), with the healthcheck: deployment `done`; old task kept serving; Swarm `UpdateStatus: rollback_completed`. Running container image `sha256:c870...`, while `<appName>:latest` = `sha256:d26f...` (the crash build).

`docker.getContainersByAppNameMatch?appName=` listed only the old, healthy container mid-crash (the new one had already exited): `{containerId, name: "<appName>.1.<taskId>", state, status: "Up ... (healthy)"}`. It has no image id, but it doesn't need one: with `healthCheckSwarm` and start-first, the old task stops only after the new one is healthy. So **a `containerId` not in the pre-deploy snapshot, `state: running`, `status` containing `(healthy)`** proves the new build is serving. After a rollback no such container appears.

Adapter, for Ready:

- `done` only starts the probing.
- Set `healthCheckSwarm` only when it can work: the probe command runs **inside the user's image**, and `node:*-slim`, Debian slim and distroless images have neither `wget` nor `curl`. Without a probe tool the container is unhealthy forever, Swarm never promotes the new task, and a first deploy flaps. Derive the command and port from the app config (the app's `port` and `health` path, not port 80); let the config give a custom `Test` (e.g. `node -e ...`), and when there is none, don't set `healthCheckSwarm` and fall back to the HTTP probe alone.
- `StartPeriod` at least the Ready window (120 s), or Swarm kills an app that boots in 70 s.
- Ready: the HTTP probe of the preview host through Traefik only counts once a container id not in the pre-deploy snapshot is `running` and not `unhealthy`; when `healthCheckSwarm` is set it must also be `(healthy)`. Without that gate a probe can pass on the old container.
- A per-build marker (e.g. `PULLCAST_BUILD` echoed on a header or `/health`) is optional: it needs the app's cooperation, so it can confirm Ready but its absence must not fail a deploy.

### 6. Queue: differs from spec (corrections 1, 2 and 3)

Three uploads back to back (A uncached 45 s build, then Z, then B):

```
11:41:45 q=[job-72:waiting:B; job-71:waiting:Z; job-70:active:A]  A=running Z=done(old) B=done(old)
cleanQueues B
11:41:54 q=[job-71:waiting:Z; job-70:active:A]
...      A finished 11:42:29.205 -> Z row created 11:42:29.496; B never got a row
```

The list is newest first: B is at index 0 but last in line. It also showed another project's production build (`job-73`) that our job waited behind, so it covers every app the key's org can see on every partition. Implementation: one in-process queue partitioned by `serverId`, jobs grouped per app, concurrency from `buildsConcurrency`. With concurrency above 1, a waiting job whose app already has an active job is skipped, so position is approximate there too.

Adapter: position and lost come from `queueList` read before `deployment.all`; "newest wins" can use `cleanQueues` (then verify) for a stale waiting job.

### 7. Teardown: confirmed, with leftovers (correction 7)

```
application.delete -> 200 ; application.one -> 404 "Service not found" ; deployment.all -> 404
```

Removed by Dokploy: Swarm service, containers (a few seconds later), Traefik file, `/etc/dokploy/applications/<appName>`, `/etc/dokploy/logs/<appName>`. Volumes: none created. **Left behind:** the image `<appName>:latest` (6.8 MB busybox, 727 MB railpack) and the BuildKit cache. The spike removed its images by hand with `docker rmi`; there is no API for one image.
After teardown the host answers `404` from Traefik.

Adapter: teardown as specced. Image prune via `settings.cleanUnusedImages` / `cleanDockerBuilder` only on a dedicated preview `serverId`; on a shared server, report image disk use in `doctor` and leave pruning to the operator.

### 8. NAT hairpin: works

```
docker run --rm curlimages/curl https://spike-pr1.pullcast...      -> 200 (resolves to the box's tailscale IP via MagicDNS)
... --resolve spike-pr1...:443:<public IP>                           -> 200 (real hairpin via the router)
```

Adapter: the Ready probe can run from a container on the same box.

### 9. Symlinks: confirmed (correction 12)

```
zip -y with link.txt -> real.txt
HTTP 500 {"message":"Dangerous node entries are not allowed: link.txt"}
```

### Other items from the issue

- **429s:** none. 150 `deployment.all` calls at 20 in parallel: 150 x 200. 30 bad-key calls: 30 x 401. Per-key rate limits exist but are opt-in (off by default in the UI), so this only holds for a default key. The handler returns `429` with `Retry-After`; the adapter should honour it, and operator docs should mention it.
- **Memory per container:** busybox httpd 0.5-2.7 MiB; railpack Node app started through `pnpm --filter web start` 63 MiB (pnpm wrapper included). Existing Node preview apps on the box sit at 60-100 MiB. With ~10 GiB free, budget ~100 MiB per preview and set `memoryLimit` per app.
- **Remote upload time at 2k/10k files:** see item 1; local processing is ~2 s at 10k files; through the internet the 60 s proxy limit decides.
- **Domain swap gap:** none observed when the new host was added before the old one was removed (item 4), but the winner during the overlap is unspecified.
- **Railpack in a pnpm monorepo:** corrections 8 and 9. First railpack build pulled ~280 MB of builder images (~50 s).

## Not tested

- Remote Dokploy servers: SFTP extraction time, `serverId` partitions, `buildServerId`, log socket with `serverId`.
- The `:latest` trap actually firing (restarting the old task on the broken image), and crash on a first deploy.
- A crash-on-boot redeploy without a healthcheck.
- The Traefik tie-break live (source and a simulation only), and delete-then-create gap.
- A successful large upload over the internet.

## What this changes for the adapter (#6)

- status: read `queueList`, then `deployment.all`; match the first new deployment id; `cancelled` is terminal; lost = unrequested `cancelled` or in neither list; keep a stuck-build ceiling for operators only.
- cancel: `cancelQueued = true` via `cleanQueues` then verify gone; `cancelRunning = false`.
- Ready: `done` starts probing; a new container id that is running and not unhealthy (healthy too when `healthCheckSwarm` is set), then HTTP probe; marker optional.
- ensureApp: `healthCheckSwarm` only with a working probe command from config, port from config, `StartPeriod` ≥ Ready window; explicit `railpackVersion`; railpack via `RAILPACK_BUILD_CMD` / `RAILPACK_START_CMD`.
- deploy: run Pullcast near Dokploy; `Content-Length`; finish within 60 s through Traefik; never upload over a waiting or active job (wipe).
- logs: `&serverId=` for remote apps; skip empty `logPath`; keep Pullcast's own copy.
- teardown: unchanged; never during a running build (orphan service); global prune only on a dedicated preview server.
