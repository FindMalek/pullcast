export interface LlmsPage {
  title: string
  description?: string
  /** Page url like `/docs/apps`. The docs home is `/docs`. */
  url: string
  body: string
}

export interface LlmsGroup {
  name: string
  pages: LlmsPage[]
}

/** Make site-relative links absolute, leaving fenced code alone. */
export function absolutizeLinks(markdown: string, base: string): string {
  let fenced = false
  return markdown
    .split("\n")
    .map((line) => {
      if (/^\s*(```|~~~)/.test(line)) fenced = !fenced
      return fenced ? line : line.replace(/\]\((\/[^)\s]*)\)/g, (_, href: string) => `](${base}${href})`)
    })
    .join("\n")
}

export function renderLlmsIndex(name: string, summary: string, base: string, groups: LlmsGroup[]): string {
  const sections = groups.map((group) => {
    const links = group.pages.map(
      (page) => `- [${page.title}](${base}${page.url})${page.description ? `: ${page.description}` : ""}`,
    )
    return `## ${group.name}\n\n${links.join("\n")}`
  })
  return `# ${name}\n\n> ${summary}\n\nPre-release: the docs describe the design, and milestone tags (M1, M2, M3) mark what is not built yet.\n\n${sections.join("\n\n")}\n\n## Optional\n\n- [llms-full.txt](${base}/llms-full.txt): every docs page in one markdown file\n`
}

export function renderLlmsFull(name: string, summary: string, base: string, pages: LlmsPage[]): string {
  const parts = pages.map(
    (page) =>
      `# ${page.title}\n\nURL: ${base}${page.url}\n${page.description ? `\n> ${page.description}\n` : ""}\n${absolutizeLinks(page.body, base).trim()}\n`,
  )
  return `# ${name} docs\n\n> ${summary}\n\n${parts.join("\n---\n\n")}`
}
