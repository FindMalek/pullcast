import { notFound } from "next/navigation"
import { ImageResponse } from "next/og"
import { OG_SIZE, OgCard, ogFonts } from "@/components/og-card"
import { getNavNeighbours } from "@/lib/docs-nav"
import { ogImagePath } from "@/lib/og"
import { SITE } from "@/lib/site"
import { source } from "@/lib/source"

export const dynamic = "force-static"
export const dynamicParams = false

const SITE_IMAGE = ogImagePath()

export function generateStaticParams() {
  return [SITE_IMAGE, ...source.getPages().map((page) => ogImagePath(page.url))].map((path) => ({
    path: path.split("/").slice(2),
  }))
}

export async function GET(_request: Request, { params }: { params: Promise<{ path: string[] }> }) {
  const path = `/og/${(await params).path.join("/")}`
  const fonts = await ogFonts()
  if (path === SITE_IMAGE) {
    return new ImageResponse(
      <OgCard
        name={SITE.name}
        eyebrow="pre-release"
        title="A live preview for every pull request."
        description={SITE.pitch}
        tags={["MIT", "self-hosted", "Dokploy"]}
      />,
      { ...OG_SIZE, fonts },
    )
  }
  const page = source.getPages().find((p) => ogImagePath(p.url) === path)
  if (!page) notFound()
  const { group } = getNavNeighbours(page.url)
  return new ImageResponse(
    <OgCard
      name={SITE.name}
      eyebrow={group ? `docs / ${group.toLowerCase()}` : "docs"}
      title={page.data.title}
      description={page.data.description}
      tags={["docs", "pre-release"]}
    />,
    { ...OG_SIZE, fonts },
  )
}
