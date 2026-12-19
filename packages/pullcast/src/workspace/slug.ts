export const MAX_SLUG_LENGTH = 40

/** Keys the config evaluator refuses, so an app can never be called this. */
const RESERVED = new Set(["prototype", "constructor"])

/**
 * Preview host part: lowercase `[a-z0-9-]`, npm scope dropped, dots and underscores as dashes, runs
 * collapsed, at most 40 characters.
 */
export function slugify(name: string): string {
  return trimSlug(
    name
      .replace(/^@[^/]*\//, "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-"),
  )
}

/** A slug safe to use as a key in pullcast.config.ts, with room left for `suffix`. */
export function appKey(slug: string, suffix = ""): string {
  const base = RESERVED.has(slug) ? `${slug}-app` : slug
  return `${trimSlug(base, MAX_SLUG_LENGTH - suffix.length)}${suffix}`
}

function trimSlug(slug: string, max = MAX_SLUG_LENGTH): string {
  return slug.replace(/^-+/, "").slice(0, max).replace(/-+$/, "")
}
