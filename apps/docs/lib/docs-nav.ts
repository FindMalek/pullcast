import type { Node } from "fumadocs-core/page-tree"
import { source } from "@/lib/source"

export interface NavItem {
  name: string
  url: string
}

export interface NavGroup {
  name: string
  items: NavItem[]
}

function collect(nodes: Node[], groups: NavGroup[]) {
  for (const node of nodes) {
    if (node.type === "separator") {
      groups.push({ name: String(node.name ?? ""), items: [] })
      continue
    }
    if (groups.length === 0) groups.push({ name: "Start", items: [] })
    const group = groups[groups.length - 1]!
    if (node.type === "page") {
      group.items.push({ name: String(node.name), url: node.url })
    } else {
      if (node.index) group.items.push({ name: String(node.index.name), url: node.index.url })
      collect(node.children, groups)
    }
  }
}

/** Sidebar groups come from the `---Label---` separators in content/docs/meta.json; folders are flattened into their group. */
export function getNavGroups(): NavGroup[] {
  const groups: NavGroup[] = []
  collect(source.getPageTree().children, groups)
  return groups
}

export function getNavNeighbours(url: string): { group?: string; prev?: NavItem; next?: NavItem } {
  const groups = getNavGroups()
  const flat = groups.flatMap((g) => g.items)
  const i = flat.findIndex((item) => item.url === url)
  const group = groups.find((g) => g.items.some((item) => item.url === url))?.name
  return { group, prev: i > 0 ? flat[i - 1] : undefined, next: i >= 0 ? flat[i + 1] : undefined }
}
