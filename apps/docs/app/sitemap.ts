import type { MetadataRoute } from "next"
import { SITE } from "@/lib/site"
import { source } from "@/lib/source"

export const dynamic = "force-static"

export default function sitemap(): MetadataRoute.Sitemap {
  return [{ url: SITE.url }, ...source.getPages().map((page) => ({ url: `${SITE.url}${page.url}` }))]
}
