# Contributing

```bash
pnpm install
pnpm lint && pnpm check-types && pnpm test && pnpm build
```

Node 26 runs the TypeScript sources directly (type stripping), so tests need no build step: `node --test 'test/**/*.test.ts'` inside `packages/pullcast`.

Work is tracked as [GitHub issues](https://github.com/FindMalek/pullcast/issues) on the project board. Branch from the issue (`gh issue develop <n> --checkout`), open a pull request that starts with `closes #<n>`, keep it small. CI must be green, then it is squash merged.

- commits are `type(scope): subject`, scope always, subject five words or less, lowercase
- no AI attribution in commits, pull request titles or bodies
- `pnpm lint` runs biome, `pnpm check` fixes what it can
- TypeScript only with erasable syntax (no enums, namespaces or parameter properties), imports end in `.ts`
- server migrations (`MIGRATIONS` in `packages/pullcast/src/server/db.ts`) are append only: never edit or reorder one that has shipped. Versions go in merge order, so whoever merges first takes the next number and a later pull request moves its migration to the end when it merges main or its base

## Labels

`.github/scripts/labels.sh` creates or updates the repo labels. It is idempotent, run it with `gh` logged in.

Security reports go through [SECURITY.md](SECURITY.md), questions through [SUPPORT.md](SUPPORT.md), and everyone follows the [code of conduct](CODE_OF_CONDUCT.md).

## Layout

```text
packages/pullcast/   the npm package: core, config, workspace, github, providers, plugins, cli, server
apps/server/         Dockerfile and compose template for self-hosting
apps/docs/           landing page and documentation
.github/             ci, release, labels and templates
SPEC.md              the MVP design
```

## Adding a provider

A provider is a folder in `packages/pullcast/src/providers/<name>/` that implements `ProviderAdapter`. Run the shared contract suite against it (`test/providers/contract.ts`), add a docs page under `apps/docs/content/docs/providers/`, and list its capabilities (`pinCommit`, `logStream`, `compose`) honestly: the orchestrator relies on them.

## Adding a plugin

Plugins ship with the GitHub Action in M3, and `definePlugin` doesn't exist yet: today `packages/pullcast/src/plugins/` only holds the `qr()` and `screenshot()` factories the config accepts, exported from `pullcast/plugins`. The plan is `definePlugin({ name, afterDeploy })` there, with heavy dependencies in `peerDependenciesMeta` as optional. Add a docs page under `apps/docs/content/docs/plugins/`.
