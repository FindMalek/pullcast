# Coolify spike (issues #23, #51)

No Coolify box was available. The adapter (`packages/pullcast/src/providers/coolify`) and its fake (`packages/pullcast/test/providers/coolify/fake-server.ts`) are built from the Coolify **v4.7.12** source (tag `v4.7.12`, commit `214ea57`) and its `openapi.json`. Nothing below has been observed on a running Coolify. Each item is a check for the first live run, with the source it was read from (paths in the coollabsio/coolify repo). Support is claimed only once the contract suite passes against a live box and this list is ticked.

## App names (#51): confirmed from source

- `name` is stored as sent. The rule is `ValidationPatterns::nameRules`: 3 to 255 characters matching `/^[\p{L}\p{M}\p{N}\s\-_.@\/&()#,:+]+$/u`, in a `varchar(255)` column. Coolify adds no suffix, unlike Dokploy's `appName`.
- Docker names come from the app's `uuid` and not from `name`. The uuid is `new_public_id()`: 24 random lowercase letters and digits (`bootstrap/helpers/shared.php`). The container name is `<uuid>-<YYYYMMDDTHHMMSS>`, 40 characters (`generateApplicationContainerName`, `bootstrap/helpers/docker.php`). Settings can change this:
  - `custom_container_name_prefix` replaces the uuid;
  - `custom_internal_name` with consistent naming replaces the whole name.
  - The adapter sets neither.
- So Pullcast's own 63-character cap on `pc-<instance>-<repoId>-pr<n>-<app>` is stricter than anything Coolify needs, and the cap stays. Two tests pin this: `names are stored as written` in `coolify.test.ts`, and the contract's longest-name case against a fake that applies Coolify's rule.

## Live-run checklist (inferred, not observed)

### API and auth

- [ ] The API is enabled in Settings (otherwise 403). The token has `read`, `write`, `deploy` and `read:sensitive`. Without `read:sensitive`, `logs` is missing from deployments (`removeSensitiveData` in `DeployController`), so streaming fails with a clear error and failed builds carry no reason.
- [ ] Create, update and env endpoints answer 422 `{message, errors}` for unknown fields (`$allowedFields` in `ApplicationsController`). Every field the adapter sends is in those lists.
- [ ] The rate limiter answers 429 with `Retry-After`, and the client waits it out. A full deployment queue is also a 429 (`Retry-After: 60`, message "Deployment queue is full"). The adapter does not retry that one and throws `BusyError` (`queue_application_deployment`, default `deployment_queue_limit` 25 per server).

### Create and update (`POST /applications/private-github-app`, `PATCH /applications/{uuid}`)

- [ ] `github_app_uuid`, `git_repository` (`owner/name`), `git_branch`, `build_pack`, `ports_exposes`, `project_uuid`, `server_uuid` and `environment_name` create the app. Coolify checks repo access through the GitHub App first (`githubAppRepository`).
- [ ] `instant_deploy:false`, `is_auto_deploy_enabled:false` and `is_preview_deployments_enabled:false` mean Coolify never builds on its own, not even from its GitHub webhook.
- [ ] `autogenerate_domain:false` plus `domains: https://<host>` gives exactly that one host. The Traefik (or Caddy) labels route it, and TLS works for the preview wildcard.
- [ ] Another app's domain answers 409 with `conflicts[]`. The check only runs when the server's proxy should run (`validateDataApplications`, `isProxyShouldRun`). The adapter also checks the domains in `GET /applications` itself, so a server without a proxy still refuses a taken host. Services and the instance's own domain only show up through the 409.
- [ ] `PATCH` with the same `domains` does not conflict with the app itself (`checkIfDomainIsAlreadyUsedViaAPI` excludes `$uuid`, but the API passes `$request->uuid`; verify it is set on PATCH).
- [ ] `health_check_enabled:false`: Pullcast probes the app itself. Coolify's check runs `curl` or `wget` inside the image, which slim images lack.
- [ ] Dockerfile builds: `base_directory` is the build context and `dockerfile_location` is relative to it (`{workdir}{dockerfile_location}` in `ApplicationDeploymentJob`). Static builds serve `base_directory` with nginx on port 80. Paths are limited to `[a-zA-Z0-9._-/~@+]`.
- [ ] `limits_memory: "<n>m"` reaches the container as a hard memory limit.
- [ ] Basic auth (`is_http_basic_auth_enabled`, username, password up to 72 bytes) is enforced by the proxy, and the probe gets through with the same credentials.

### Env (`PATCH /applications/{uuid}/envs/bulk`, `DELETE /applications/{uuid}/envs/{env_uuid}`)

- [ ] Bulk is upsert-only, so the adapter deletes the keys the spec dropped.
- [ ] Values reach the container and the build unchanged with `is_literal:true`. Fuzz this live with quotes, `$`, backslashes, `#`, spaces and unicode: new variables use exact escaping (`useExactEscaping`), older ones the legacy escaping.
- [ ] `{{ team.X }}`-style references are replaced in every value, literal or not (`get_real_environment_variables_internal`). The adapter refuses them, because a preview should never read team secrets that way.
- [ ] Leading and trailing line breaks are trimmed from single-line values; a value with a line break inside is kept as is, trailing newline included (`withoutEdgeLineBreaks`). The adapter refuses NUL, CR and single-line values with edge line breaks, and sends multi-line values (PEM keys) with `is_multiline:true` so Coolify also hides each line in logs (`logRedactionVariants`). Verify live that a PEM key reaches the container (`.env` double-quoted, `escapeComposeEnvFileValue`) and the build (`build-time.env` single-quoted, `escapeBashEnvValue`) byte for byte.
- [ ] `is_buildtime` controls whether a variable is a build arg, and `is_runtime` whether the container gets it.

### Deploy and status (`PATCH git_commit_sha`, `POST /deploy?uuid=`, `GET /deployments/{uuid}`)

- [ ] The deployment row records the app's `git_commit_sha` at queue time. The build checks out that recorded commit (`$this->commit` from the queue row), not the app's current value. A later PATCH and deploy must not change an earlier queued build.
- [ ] With `is_git_shallow_clone_enabled`, a full 40-character SHA is fetched with `git fetch --depth=1 origin <sha>` (`setGitImportSettings`). A fork PR's head, which is on no branch of the base repo, then builds, with `git_branch` set to the base branch.
- [ ] Deploying the same commit while it is queued or running returns the existing `deployment_uuid` ("Deployment already queued for this commit.").
- [ ] Only one deployment per app runs at a time (`next_queuable`), plus `concurrent_builds` per server. The rest stay `queued` and start in creation order.
- [ ] Statuses are `queued | in_progress | finished | failed | cancelled-by-user | skipped`. `skipped` comes only from Coolify's own PR webhook path, and the adapter reads it as `canceled`.
- [ ] On restart, Coolify marks every `queued` and `in_progress` deployment `failed` (`Init` command). After a Coolify restart a build reads `failed`, not `lost`.
- [ ] `finished` means the new container replaced the old one (rolling update). Pullcast's probe after `ready` then reaches the new build, which is why the adapter has no `snapshotContainers`. Verify that no old container still answers after `finished`.
- [ ] `ahead` counts active deployments on the same `server_id` created earlier (`GET /deployments`, team-scoped). Other teams' builds are hidden, so it is a lower bound.
- [ ] The failure reason is the last non-hidden `stderr` log line.

### Cancel (`POST /deployments/{uuid}/cancel`)

- [ ] It cancels `queued` and `in_progress` alike (`cancel_deployment`), and `CleanupCancelledDeployment` stops the helper container. The adapter only claims `cancelQueued`. A build that starts between the adapter's read and the cancel is stopped as well, because there is no queued-only call. Check whether stopping mid-rollout leaves the app half deployed before claiming `cancelRunning`.

### Logs

- [ ] `logs` is a JSON string of `{output, type, hidden, timestamp, batch}` entries, appended in order. Polling `GET /deployments/{uuid}` and yielding the new non-hidden lines gives the whole log. Hidden entries hold the commands.
- [ ] How long deployment rows and their logs are kept (`CleanupApplicationDeploymentQueue`). A pruned row reads `lost`.

### Teardown (`DELETE /applications/{uuid}?delete_configurations&delete_volumes&docker_cleanup&delete_connected_networks`)

- [ ] The adapter cancels the app's queued deployments and waits until none is `in_progress`, then deletes. Coolify's own `DeleteResourceJob` cancels active deployments, but per its comment a running build "would go on … until it ends".
- [ ] The delete soft-deletes at once, so `GET /applications/{uuid}` and `GET /deployments/{uuid}` answer 404 straight away. Containers, volumes, networks and the image are removed later by the queued `DeleteResourceJob`. The 404 only proves the row is gone: check with `docker ps -a` that nothing named `<uuid>-*` is left.

### Not covered yet

- Railpack builds scoped to a workspace package (the adapter refuses them). Nixpacks. Docker Compose apps.
- Remote build servers (`use_build_server`) and multiple destinations.
- The Coolify GitHub App and the Pullcast GitHub App installed on the same repo: confirm Coolify posts no checks or comments of its own when previews are off.
