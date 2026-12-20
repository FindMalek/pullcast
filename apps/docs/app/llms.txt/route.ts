import { getLlmsGroups } from "@/lib/docs-llms"
import { renderLlmsIndex } from "@/lib/llms"
import { SITE } from "@/lib/site"

export const dynamic = "force-static"

export async function GET() {
  const body = renderLlmsIndex(SITE.name, SITE.pitch, SITE.url, await getLlmsGroups())
  return new Response(body, { headers: { "Content-Type": "text/plain; charset=utf-8" } })
}
