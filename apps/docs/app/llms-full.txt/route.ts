import { getLlmsGroups } from "@/lib/docs-llms"
import { renderLlmsFull } from "@/lib/llms"
import { SITE } from "@/lib/site"

export const dynamic = "force-static"

export async function GET() {
  const pages = (await getLlmsGroups()).flatMap((group) => group.pages)
  return new Response(renderLlmsFull(SITE.name, SITE.pitch, SITE.url, pages), {
    headers: { "Content-Type": "text/plain; charset=utf-8" },
  })
}
