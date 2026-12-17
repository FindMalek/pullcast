# Security policy

## Reporting

Report vulnerabilities privately through [GitHub security advisories](https://github.com/FindMalek/pullcast/security/advisories/new). Do not open a public issue or pull request for them.

You get a first reply within a few days. Once a fix is released the advisory is published and you are credited if you want to be.

## Supported versions

Only the latest published `pullcast` release on npm and the latest `ghcr.io/findmalek/pullcast` image get fixes.

## Scope

In scope:

- the server (`apps/server`): webhook verification, the setup flow, the log page, how it stores the App key and provider tokens
- the `pullcast` package: config loading and the hook sandbox, provider adapters, the cli
- anything that lets a pull request author run code or read secrets on the server, or deploy without approval
- the release and CI workflows in `.github/`

Out of scope:

- vulnerabilities in third party packages with no exploitable path through pullcast (report those upstream, dependabot tracks them here)
- bugs in Dokploy, Coolify or another provider itself
- issues that need a modified or already compromised server
