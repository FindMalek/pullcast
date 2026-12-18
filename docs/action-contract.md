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

| What             | Limit                                                                                |
| ---------------- | ------------------------------------------------------------------------------------ |
| raw body         | 12 MiB                                                                               |
| apps             | 1 to 50, names `[A-Za-z0-9][A-Za-z0-9_-]*`, 63 chars, each one of the preview's apps |
| fields per app   | 20; label 60 chars, value 200 chars, `secret` optional boolean                       |
| plugins per app  | 10; name `[a-z][a-z0-9-]*`, 32 chars                                                 |
| items per plugin | 10; label 100, text 200, path 200 (`/` then printable ASCII, no `//` prefix)         |
| image            | png, jpeg or webp, bytes must match the type, 2 MiB each, 8 MiB per request          |
| `sha`            | 40 lowercase hex                                                                     |
| `pr`, `repo.id`  | positive integers                                                                    |

Strings are stored as sent. Escaping, mention neutralising and the link host check happen in the comment renderer, not here.

Success is `200 { "accepted": true, "apps": ["web"] }`. Errors are `{ "error": "<code>", "message": "..." }`:

| Code                                                      | HTTP |
| --------------------------------------------------------- | ---- |
| `invalid_request`                                         | 422  |
| `payload_too_large`                                       | 413  |
| `invalid_token`, `token_expired`, `replayed_token`        | 401  |
| `claims_mismatch`, `repo_not_installed`                   | 403  |
| `preview_not_found`                                       | 404  |
| `stale_sha` (a newer commit was pushed, drop the results) | 409  |

## Token checks

Signature and lifetime:

- header `alg` is exactly `RS256`, `kid` present, no `crit`; `none` and HMAC are refused
- the key comes from `https://token.actions.githubusercontent.com/.well-known/jwks`, cached for an hour; an unknown `kid` refetches once, at most once a minute
- `iss` is `https://token.actions.githubusercontent.com`
- `aud` is the instance audience `pullcast:<instanceId>`
- `exp`, `iat` required, `nbf` checked when present, 60 s skew
- `jti` is remembered until `exp` + skew; a second use is `replayed_token`

Binding to the request and the preview:

- `repository_id` equals `repo.id` and `repository` equals `repo.fullName` (case-insensitive)
- `repository_id` is a repo installed on this instance
- `event_name` is `pull_request` or `pull_request_target`
- the request `sha` is the preview's current head SHA, else `stale_sha`
- `head_ref` is the PR's head branch, for both events
- `pull_request`: `ref` is `refs/pull/<pr>/merge` and the token `sha` is a merge commit of the current head. GitHub puts the merge commit in `sha` for this event, not the head. The server compares it with the PR's stored `merge_commit_sha`, and when that is stale or null asks GitHub whether the commit's parents include the head (`isMergeCommitOf`)
- `pull_request_target`: `ref` is `refs/heads/<base branch>`. The token's `sha` is the base branch tip, so `head_ref` is the only PR binding: two open PRs from forks with the same branch name can post for each other, and PR code the workflow checks out and runs with `id-token: write` can mint tokens too. Use `pull_request` when you can
- every app in the body is one of the preview's apps

GitHub has no PR number claim, so `ref` and `head_ref` are the PR bindings the token offers.

## Server order

1. `verifyActionToken(authorization, { audience, jwks })` before reading the body, so unauthenticated requests never cost a 12 MiB read
2. read the body with a streaming 12 MiB cap, then `parseActionResultsJson`
3. `authorizeAction(claims, { repo, pr, sha, apps }, { lookup, replay })` binds the claims and spends the `jti`
4. store the results only if the head SHA is still the same (compare-and-set), since a push can land between steps 3 and 4

The replay store must survive restarts (sqlite in the server); `MemoryReplayStore` is for tests and single-process use.
