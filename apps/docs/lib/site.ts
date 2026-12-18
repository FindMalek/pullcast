export const SITE = {
  name: "pullcast",
  pitch: "Vercel-style pull request previews on your own Dokploy or Coolify.",
  /** Public origin, no trailing slash. Set DOCS_URL on preview deploys. */
  url: (process.env.DOCS_URL || "https://pullcast.findmalek.engineer").replace(/\/$/, ""),
  github: "https://github.com/FindMalek/pullcast",
}
