import { readFile } from "node:fs/promises"
import { join } from "node:path"

export const OG_SIZE = { width: 1200, height: 630 }

const COLORS = { background: "#0a0a0a", foreground: "#fafafa", muted: "#a3a3a3", border: "#262626", accent: "#e5e5e5" }

/** Satori reads woff, not woff2, so the cards use the static fontsource builds of the site fonts. */
export async function ogFonts() {
  const file = (pkg: string, name: string) =>
    readFile(join(/* turbopackIgnore: true */ process.cwd(), "node_modules/@fontsource", pkg, "files", name))
  const [regular, semibold, mono] = await Promise.all([
    file("ibm-plex-sans", "ibm-plex-sans-latin-400-normal.woff"),
    file("ibm-plex-sans", "ibm-plex-sans-latin-600-normal.woff"),
    file("jetbrains-mono", "jetbrains-mono-latin-400-normal.woff"),
  ])
  return [
    { name: "Plex", data: regular, weight: 400 as const, style: "normal" as const },
    { name: "Plex", data: semibold, weight: 600 as const, style: "normal" as const },
    { name: "Mono", data: mono, weight: 400 as const, style: "normal" as const },
  ]
}

/** Markup for next/og's ImageResponse: satori only takes inline styles and hex colors. */
export function OgCard({
  name,
  eyebrow,
  title,
  description,
  tags,
}: {
  name: string
  eyebrow: string
  title: string
  description?: string
  tags: string[]
}) {
  return (
    <div
      style={{
        width: "100%",
        height: "100%",
        display: "flex",
        padding: 40,
        background: COLORS.background,
        color: COLORS.foreground,
        fontFamily: "Plex",
      }}
    >
      <div
        style={{
          flex: 1,
          display: "flex",
          flexDirection: "column",
          justifyContent: "space-between",
          padding: 56,
          border: `2px solid ${COLORS.border}`,
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 16, fontSize: 30, fontFamily: "Mono" }}>
          <div style={{ width: 22, height: 22, background: COLORS.accent }} />
          <span>{name}</span>
          <span style={{ color: COLORS.muted, fontSize: 24, marginLeft: 12 }}>{eyebrow}</span>
        </div>
        <div style={{ display: "flex", flexDirection: "column", gap: 24 }}>
          <div style={{ fontSize: 76, fontWeight: 600, lineHeight: 1.05, letterSpacing: -2 }}>{title}</div>
          {description ? (
            <div style={{ fontSize: 32, lineHeight: 1.35, color: COLORS.muted, maxWidth: 960 }}>{description}</div>
          ) : null}
        </div>
        <div style={{ display: "flex", gap: 16, fontSize: 22, fontFamily: "Mono", color: COLORS.muted }}>
          {tags.map((tag) => (
            <div key={tag} style={{ display: "flex", padding: "6px 14px", border: `2px solid ${COLORS.border}` }}>
              {tag}
            </div>
          ))}
        </div>
      </div>
    </div>
  )
}
