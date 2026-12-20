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

`createActionClient` (same module) is the Action's side: it mints a fresh token per request, polls the preview until no app is `queued` or `building`, checks the results body against the validator before sending it, and turns `409 stale_sha` into `{ stale: true }` so the run drops its results instead of failing. `githubIdToken()` mints tokens from the runner's `ACTIONS_ID_TOKEN_REQUEST_URL` and `ACTIONS_ID_TOKEN_REQUEST_TOKEN`, as `core.getIDToken` does. Run the workflow on `pull_request`; `pull_request_target` is refused unless the repo opts in (see below).

## The Action

`action.yml` at the repo root runs `packages/pullcast/src/action/run.ts` on the PR's own runner. It reads the event file, waits for the preview, reads `pullcast.config.ts` with the server's evaluator, runs each ready app's function fields with `{ url, pr, sha, branch }` and posts them. `qr()` posts a PNG QR code of the app's preview URL (built with `uqr`, which has no dependencies, error correction level M, and written as a PNG in `src/action/qr.ts`). The item's text is the URL, cut to 200 characters with a trailing `…` when longer; the code always holds the whole URL, and a URL too long to encode posts a `QR error` item instead. Each plugin may appear once per app; Chromium plugins do not run yet and post a "Not yet" item.

One bad field never fails the run. A function that throws, or runs past 30 s, shows as a `Field error` field, and errors are kept when the app's fields are cut to 20. The 30 s limit only catches a function that waits: a synchronous loop blocks the runner, so it can't be timed out and runs until the job's `timeout-minutes`. Once the results are posted the step exits, even if a field left a timer or a client open. Labels and values are made to pass the validator: line breaks become spaces, control and bidi characters, lone surrogates and `<!--` are dropped, text is cut to the limit in UTF-16 units, and empty text becomes `(no label)` or `(empty)`.

The Action runs only on `pull_request` and refuses any other event, `pull_request_target` included (the server-side opt-in below is for other clients). On a fork PR, or in a job without `id-token: write`, it prints a notice and exits without a request.

Function fields are PR code, and they run in a job that can mint an OIDC token. So:

- give Pullcast its own job with only `contents: read` and `id-token: write`, and no secrets
- don't let a cloud trust policy accept this repo's tokens on `sub` alone: every PR's job gets a token with the same `repo:<owner>/<name>:pull_request` subject
- check out the default `actions/checkout` ref, the PR merge commit; the Action reads the head sha from the event
- keep the Action as the job's last step, since the PR's code has run in the job by then

Pin the Action to a release tag or a commit sha, never a branch:

```yaml
on: pull_request
permissions: {}
jobs:
  pullcast:
    runs-on: ubuntu-latest
    permissions:
      contents: read
      id-token: write
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
      - uses: FindMalek/pullcast@<release tag or commit sha>
        with:
          server-url: https://pullcast.example.com
          instance-id: abc123
```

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
| `keys_unavailable` (GitHub's JWKS unreachable for 24 h)   | 503  |
| `claims_mismatch`, `repo_not_installed`                   | 403  |
| `preview_not_found`                                       | 404  |
| `stale_sha` (a newer commit was pushed, drop the results) | 409  |

## Token checks

Signature and lifetime:

- header `alg` is exactly `RS256`, `kid` present, no `crit`; `none` and HMAC are refused
- the key comes from `https://token.actions.githubusercontent.com/.well-known/jwks`, cached for an hour; an unknown `kid` refetches once (at most once a minute, never twice in one request). Stale keys keep working while GitHub is unreachable, for up to 24 h, then `keys_unavailable`
- `iss` is `https://token.actions.githubusercontent.com`
- `aud` is the instance audience `pullcast:<instanceId>`
- `exp`, `iat` required, `nbf` checked when present, 60 s skew (`skewSeconds`, one option for both checks and replay retention)
- `jti` is remembered until `exp` + skew; a second use is `replayed_token`

Binding to the request and the preview:

- `repository_id` equals `repo.id` and `repository` equals `repo.fullName` (case-insensitive)
- `repository_id` is a repo installed on this instance
- `event_name` is `pull_request`. `pull_request_target` is refused unless the repo opted in (`lookup.allowsPullRequestTarget`)
- the request `sha` is the preview's current head SHA, else `stale_sha`
- `head_ref` is the PR's head branch, for both events
- `pull_request`: `ref` is `refs/pull/<pr>/merge` and the token `sha` is a merge commit of the current head. GitHub puts the merge commit in `sha` for this event, not the head. The server compares it with the PR's stored `merge_commit_sha`, and when that is stale or null asks GitHub whether the commit's parents include the head (`isMergeCommitOf`)
- `pull_request_target` (opt-in only): `ref` is the repo's default branch. Since 2025-12-08 GitHub runs these workflows from the default branch whatever the PR's base, so `ref` and `sha` say nothing about the PR. `head_ref` is the only PR binding and the PR author picks it: a fork PR whose branch shares a name with another open PR can post for that PR, and PR code the workflow checks out and runs with `id-token: write` can mint tokens. That is why it is off by default
- every app in the body is one of the preview's apps

GitHub has no PR number claim, so `ref` and `head_ref` are the PR bindings the token offers.

## Server order

1. reject a `Content-Length` over 12 MiB with `checkContentLength`
2. `verifyActionToken(authorization, options)`: signature, issuer, audience, lifetime
3. `checkActionClaims(claims, options)`: the repo is installed and the event is allowed, from the token alone, so strangers never cost a body read
4. read the body with a streaming 12 MiB cap (chunked requests have no `Content-Length`), then `parseActionResultsJson`
5. `authorizeAction(claims, { repo, pr, sha, apps }, options)` binds the claims to the request and the preview and spends the `jti`
6. store the results only if the head SHA is still the same (compare-and-set), since a push can land between steps 5 and 6

`options` is one `ActionAuthOptions` object (`audience`, `jwks`, `lookup`, `replay`, optional `skewSeconds`) shared by every step. The replay store must survive restarts (sqlite in the server); `MemoryReplayStore` is for tests and single-process use.
