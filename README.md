# pullcast

Vercel-style pull request previews on your own server.

Every pull request gets a live URL per app, one sticky comment that updates in place, a check run and a GitHub deployment, all torn down when the PR closes. Pullcast runs on Dokploy (Coolify planned for M3) and is configured in one typed `pullcast.config.ts` that lists your apps explicitly.

```bash
npx pullcast init   # from the first npm release (M3); the name is reserved
```

> Pre-release. Docs at [pullcast.findmalek.engineer](https://pullcast.findmalek.engineer), the design lives in [SPEC.md](SPEC.md), progress on the [project board](https://github.com/users/FindMalek/projects).

## What a PR gets

| App | Status   | Preview                         | Commit    | Logs      |
| --- | -------- | ------------------------------- | --------- | --------- |
| web | Ready    | `web-pr-12.preview.example.com` | `a1b2c3d` | live logs |
| api | Building |                                 |           | live logs |

Plus custom fields (seeded logins, secrets folded away), plugins (Lighthouse, screenshots, QR, bundle size) and a "previous deploys" fold with an immutable URL per commit.

## Self-hosting

Pullcast is one container you run next to your provider. It registers its own GitHub App from a manifest, so setup is one click. See the [self-hosting docs](https://pullcast.findmalek.engineer/docs/self-hosting).

## License

[MIT](LICENSE)
