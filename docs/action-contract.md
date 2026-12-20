# Action contract

The optional `pullcast` GitHub Action runs function fields and Chromium plugins on the repo's own runner and sends the results to the Pullcast server. The server never runs that code. Types, the validator and the token checks live in `packages/pullcast/src/action-contract/` (`pullcast/action-contract`), shared by the server and the Action.

## Auth

Every request carries a fresh GitHub OIDC token, one token per request:

```http
Authorization: Bearer <id token>
```

The workflow needs `permissions: id-token: write` and requests the token with the instance's audience, `pullcast:<instanceId>` (the 6-char id minted at setup, shown in the admin page):

```js
const token = await core.getIDToken(`pullcast:${instanceId}`)
```

## Client

`createActionClient` (same module) is the Action's side. It needs an https `serverUrl` (plain http only for `localhost`, `[::1]` or a `127.x.x.x` IPv4 literal), mints a fresh token per request and gives every request a timeout. It polls the preview until it lists apps and none is `queued` or `building`, retrying network failures, timeouts and 502, 503 and 504 answers with backoff until the deadline (20 min). A 500 is tried 3 times at most, a 5xx with a contract code keeps that code when it gives up, and a malformed answer fails at once. A preview that lists no apps for 2 min ends the wait with that reason. A first `409 stale_sha` gets a few more looks, since the runner can see a push before the server's webhook does; after that, or once the preview has answered, it becomes `{ stale: true }` so the run drops its results instead of failing. A `404 preview_not_found` after the preview was seen (the PR closed or was torn down) is dropped the same way, as `{ stale: true, gone: true }`. Results are checked against the validator and the 12 MiB body cap before sending, and the post retries the same transient errors for up to 5 min; `stale_sha`, `replayed_token` and other contract 4xx answers are final. `githubIdToken()` requests tokens from the runner's `ACTIONS_ID_TOKEN_REQUEST_URL` and `ACTIONS_ID_TOKEN_REQUEST_TOKEN` like `core.getIDToken`, retries network errors and 5xx, and masks each token with `::add-mask::`. Run the workflow on `pull_request`; `pull_request_target` is refused unless the repo opts in (see below).

## Preview discovery

`GET /api/action/preview?repo_id=<repository_id>&repo=<owner/name>&pr=<n>&sha=<head sha>`

Same auth and claim checks as below. Returns the preview URL and status per app, so the Action knows what to screenshot and can poll until apps are `ready`:

```json
{
  "pr": 7,
  "sha": "<40 hex>",
  "apps": { "web": { "status": "ready", "url": "https://web-site-pr7.preview.example.com" } }
}
```

`status` is one of `queued building ready failed superseded skipped torn-down`; `url` is null until the app has one.

## `POST /api/action/results`

```json
{
  "version": 1,
  "repo": { "id": 42, "fullName": "octo/site" },
  "pr": 7,
  "sha": "<40 hex, the PR head commit>",
  "apps": {
    "web": {
      "fields": [{ "label": "Bundle", "value": "120 kB", "secret": false }],
      "plugins": [
        {
          "plugin": "screenshot",
          "items": [
            { "label": "home", "path": "/", "image": { "contentType": "image/png", "base64": "<padded base64>" } }
          ]
        }
      ]
    }
  }
}
```

Validation is strict: unknown keys anywhere are rejected, nothing is coerced.

| What             | Limit                                                                                        |
| ---------------- | -------------------------------------------------------------------------------------------- |
| raw body         | 12 MiB                                                                                       |
| apps             | 1 to 50, names `[A-Za-z0-9][A-Za-z0-9_-]*`, 63 chars, each one of the preview's apps         |
| fields per app   | 20; label 60 chars, value 200 chars, `secret` optional boolean                               |
| plugins per app  | 10; name `[a-z][a-z0-9-]*`, 32 chars                                                         |
| items per plugin | 10; label 100, text 200, path 200 (`/` then printable ASCII, no `//` prefix)                 |
| image            | png, jpeg or webp, bytes must match the type, 2 MiB each, 8 MiB and 20 images per request    |
| text             | labels, values and item text refuse control chars, bidi controls, lone surrogates and `<!--` |
| `sha`            | 40 lowercase hex                                                                             |
| `pr`, `repo.id`  | positive integers                                                                            |

Strings are stored as sent. Escaping, mention neutralising and the link host check happen in the comment renderer, not here.

Success is `200 { "accepted": true, "apps": ["web"] }`. Errors are `{ "error": "<code>", "message": "..." }`:

| Code                                                      | HTTP |
| --------------------------------------------------------- | ---- |
| `invalid_request`                                         | 422  |
| `payload_too_large`                                       | 413  |
| `invalid_token`, `token_expired`, `replayed_token`        | 401  |
| `keys_unavailable` (GitHub's JWKS unreachable, see below) | 503  |
| `unavailable` (GitHub or the server busy, retry later)    | 503  |
| `claims_mismatch`, `repo_not_installed`                   | 403  |
| `preview_not_found` (also: PR closed, app torn down)      | 404  |
| `stale_sha` (a newer commit was pushed, drop the results) | 409  |

## Token checks

Signature and lifetime:

- header `alg` is exactly `RS256`, `kid` present, no `crit`; `none` and HMAC are refused
- the key comes from `https://token.actions.githubusercontent.com/.well-known/jwks`, cached for an hour; an unknown `kid` refetches once (at most once a minute, never twice in one request). Stale keys keep working while GitHub is unreachable, for up to 24 h, then `keys_unavailable`. On a cold start with GitHub unreachable there are no keys to fall back on, so it is `keys_unavailable` at once, and so is an unknown `kid` while the last fetch failed, since it may be a rotated key
- `iss` is `https://token.actions.githubusercontent.com`
- `aud` is the instance audience `pullcast:<instanceId>`
- `exp`, `iat` required, `nbf` checked when present, 60 s skew (`skewSeconds`, one option for both checks and replay retention)
- `jti` is remembered until `exp` + skew; a second use is `replayed_token`

Binding to the request and the preview:

- `repository_id` equals `repo.id` and `repository` equals `repo.fullName` (case-insensitive)
- `repository_id` is a safe integer and a repo installed on this instance (the server counts a repo with an open PR it tracks)
- `event_name` is `pull_request`. `pull_request_target` is refused unless the repo opted in (`lookup.allowsPullRequestTarget`)
- the request `sha` is the preview's current head SHA, else `stale_sha`
- `head_ref` is the PR's head branch, for both events
- `pull_request`: `ref` is `refs/pull/<pr>/merge` and the token `sha` is a merge commit of the current head. GitHub puts the merge commit in `sha` for this event, not the head. The server keeps no `merge_commit_sha` (GitHub computes it late and changes it on every base push), so on each request it asks GitHub whether the commit's parents include the head (`isMergeCommitOf`). GitHub failing or rate-limiting that check is `unavailable`, and the token stays unspent for the retry
- `pull_request_target` (opt-in only): `ref` is the repo's default branch. Since 2025-12-08 GitHub runs these workflows from the default branch whatever the PR's base, so `ref` and `sha` say nothing about the PR. `head_ref` is the only PR binding and the PR author picks it: a fork PR whose branch shares a name with another open PR can post for that PR, and PR code the workflow checks out and runs with `id-token: write` can mint tokens. That is why it is off by default
- every app in the body is one of the preview's live apps; torn-down apps are left out of the preview response too
- a fork PR has no preview until someone with write access approves its current head with `/pullcast deploy`

GitHub has no PR number claim, so `ref` and `head_ref` are the PR bindings the token offers.

## Server order

1. reject a `Content-Length` over 12 MiB with `checkContentLength`
2. `verifyActionToken(authorization, options)`: signature, issuer, audience, lifetime
3. `checkActionClaims(claims, options)`: the repo is installed and the event is allowed, from the token alone, so strangers never cost a body read
4. read the body with a streaming 12 MiB cap (chunked requests have no `Content-Length`), then `parseActionResultsJson`. A token already posting gets `replayed_token`, past 4 bodies in flight a post gets `unavailable`, and a 413 closes the connection
5. `authorizeAction(claims, { repo, pr, sha, apps }, options)` binds the claims to the request and the preview and spends the `jti`
6. store the results only if the head SHA is still the same and the PR and its apps are still live (compare-and-set), since a push, a close or a teardown can land between steps 5 and 6

`options` is one `ActionAuthOptions` object (`audience`, `jwks`, `lookup`, `replay`, optional `skewSeconds`) shared by every step. The replay store must survive restarts: the server keeps spent `jti`s in sqlite (`action_tokens`) and stores accepted results per app in `action_results`. `MemoryReplayStore` is for tests and single-process use. Both endpoints take the token in the `Authorization` header alone, so they are exempt from the server's same-origin check for cookie-authenticated forms.
