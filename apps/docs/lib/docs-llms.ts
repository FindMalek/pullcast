import { DESIGN_NOTE_MARKDOWN, hasDesignNote } from "@/components/docs/design-note"
import { getMarkdownComponents } from "@/components/docs/markdown"
import { getNavGroups } from "@/lib/docs-nav"
import type { LlmsGroup } from "@/lib/llms"
import { source } from "@/lib/source"

/** Pages grouped and ordered like the sidebar, as markdown with the pre-release note kept. */
export async function getLlmsGroups(): Promise<LlmsGroup[]> {
  return Promise.all(
    getNavGroups().map(async (group) => ({
      name: group.name,
      pages: await Promise.all(
        group.items.map(async (item) => {
          const page = source.getPages().find((p) => p.url === item.url)
          if (!page) throw new Error(`nav item without a page: ${item.url}`)
          const body = await page.data.getText("processed", { components: getMarkdownComponents() })
          return {
            title: page.data.title,
            description: page.data.description,
            url: page.url,
            body: hasDesignNote(page.url) ? `${DESIGN_NOTE_MARKDOWN}\n\n${body}` : body,
          }
        }),
      ),
    })),
  )
}
