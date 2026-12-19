export const SITE = {
  name: "pullcast",
  title: "Vercel-style pull request previews on your own Dokploy server",
  pitch: "Vercel-style pull request previews on your own Dokploy server. Coolify planned for M3.",
  /** Public origin, no trailing slash. Set DOCS_URL on preview deploys. */
  url: (process.env.DOCS_URL || "https://pullcast.findmalek.engineer").replace(/\/$/, ""),
  github: "https://github.com/FindMalek/pullcast",
}
