/** Preview host part: lowercase `[a-z0-9-]`, npm scope dropped, dots and underscores as dashes, runs collapsed. */
export function slugify(name: string): string {
  return name
    .replace(/^@[^/]*\//, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
}
