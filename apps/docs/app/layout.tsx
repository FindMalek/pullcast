import "./globals.css"
import { RootProvider } from "fumadocs-ui/provider/next"
import type { Metadata } from "next"
import localFont from "next/font/local"
import type { ReactNode } from "react"
import StaticSearch from "@/components/docs/search-dialog"
import { ogImagePath } from "@/lib/og"
import { SITE } from "@/lib/site"

const plex = localFont({
  src: "../node_modules/@fontsource-variable/ibm-plex-sans/files/ibm-plex-sans-latin-wght-normal.woff2",
  weight: "100 700",
  variable: "--font-plex",
})
const mono = localFont({
  src: "../node_modules/@fontsource-variable/jetbrains-mono/files/jetbrains-mono-latin-wght-normal.woff2",
  weight: "100 800",
  variable: "--font-jetbrains",
})

const OG_IMAGE = { url: ogImagePath(), width: 1200, height: 630, alt: `${SITE.name}: ${SITE.title}` }

export const metadata: Metadata = {
  metadataBase: new URL(SITE.url),
  title: { default: `${SITE.name}: ${SITE.title}`, template: `%s | ${SITE.name}` },
  description: SITE.pitch,
  openGraph: { siteName: SITE.name, type: "website", description: SITE.pitch, images: [OG_IMAGE] },
  twitter: { card: "summary_large_image", description: SITE.pitch, images: [OG_IMAGE.url] },
}

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en" className={`${plex.variable} ${mono.variable}`} suppressHydrationWarning>
      <body className="flex min-h-screen flex-col">
        <RootProvider search={{ SearchDialog: StaticSearch }}>{children}</RootProvider>
      </body>
    </html>
  )
}
