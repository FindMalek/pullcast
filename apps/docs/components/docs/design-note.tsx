import Link from "next/link"
import { Callout } from "@/components/docs/mdx"

/** Pages that open with their own release or milestone callout, so the notes don't stack, plus pages about the project itself. */
const SKIP = new Set([
  "/docs/quickstart",
  "/docs/hooks",
  "/docs/fields",
  "/docs/plugins",
  "/docs/providers/dokploy",
  "/docs/providers/coolify",
  "/docs/self-hosting",
  "/docs/roadmap",
  "/docs/contributing",
])

export const hasDesignNote = (url: string) => !SKIP.has(url)

/** The same note as plain markdown, for llms-full.txt. */
export const DESIGN_NOTE_MARKDOWN =
  "> **Pre-release:** This page describes the design. Nothing on it is released yet unless the [roadmap](/docs/roadmap) lists it as on main; anything tagged M1, M2 or M3 ships in that milestone."

export function DesignNote({ url }: { url: string }) {
  if (!hasDesignNote(url)) return null
  return (
    <Callout type="warn" title="Pre-release">
      This page describes the design. Nothing on it is released yet unless the <Link href="/docs/roadmap">roadmap</Link>{" "}
      lists it as on main; anything tagged M1, M2 or M3 ships in that milestone.
    </Callout>
  )
}
