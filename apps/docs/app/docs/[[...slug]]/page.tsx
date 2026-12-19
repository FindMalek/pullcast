import { ArrowUpRightIcon } from "lucide-react"
import type { Metadata } from "next"
import Link from "next/link"
import { notFound } from "next/navigation"
import { DesignNote } from "@/components/docs/design-note"
import { MobileToc, Toc } from "@/components/docs/toc"
import { getNavNeighbours, type NavItem } from "@/lib/docs-nav"
import { ogImagePath } from "@/lib/og"
import { SITE } from "@/lib/site"
import { source } from "@/lib/source"
import { getMDXComponents } from "@/mdx-components"

type Props = { params: Promise<{ slug?: string[] }> }

function Pager({ prev, next }: { prev?: NavItem; next?: NavItem }) {
  const cell =
    "group flex flex-col gap-1 p-5 outline-offset-[-2px] transition-colors hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring sm:px-8"
  return (
    <nav aria-label="Pagination" className="grid grid-cols-2 border-t">
      {prev ? (
        <Link href={prev.url} className={`${cell} border-r`}>
          <span className="font-mono text-muted-foreground text-xs uppercase tracking-widest">← Previous</span>
          <span className="font-medium text-sm">{prev.name}</span>
        </Link>
      ) : (
        <span className="border-r" />
      )}
      {next ? (
        <Link href={next.url} className={`${cell} items-end text-right`}>
          <span className="font-mono text-muted-foreground text-xs uppercase tracking-widest">Next →</span>
          <span className="font-medium text-sm">{next.name}</span>
        </Link>
      ) : (
        <span />
      )}
    </nav>
  )
}

export default async function Page(props: Props) {
  const { slug } = await props.params
  const page = source.getPage(slug)
  if (!page) notFound()
  const MDX = page.data.body
  const { group, prev, next } = getNavNeighbours(page.url)
  const toc = page.data.toc.filter((item) => item.depth <= 3)
  const editUrl = `${SITE.github}/edit/main/apps/docs/content/docs/${page.path}`

  return (
    <div className="lg:grid lg:grid-cols-[minmax(0,1fr)_12.5rem]">
      <div className="min-w-0 lg:border-r">
        <header className="border-b px-6 pt-10 pb-8 sm:px-8 sm:pt-14">
          <p className="flex items-center gap-3 font-mono text-muted-foreground text-xs uppercase tracking-widest">
            <span>Docs</span>
            {group ? (
              <>
                <span aria-hidden className="h-px w-6 bg-border" />
                <span>{group}</span>
              </>
            ) : null}
          </p>
          <h1 className="mt-6 max-w-2xl text-balance font-semibold text-3xl tracking-tight sm:text-5xl">
            {page.data.title}
          </h1>
          {page.data.description ? (
            <p className="mt-4 max-w-xl text-pretty text-lg text-muted-foreground leading-relaxed">
              {page.data.description}
            </p>
          ) : null}
        </header>
        {toc.length > 0 ? <MobileToc items={toc} /> : null}
        <article className="docs-prose px-6 py-10 sm:px-8">
          <DesignNote url={page.url} />
          <MDX components={getMDXComponents()} />
        </article>
        <div className="flex items-center border-t px-6 py-3 font-mono text-muted-foreground text-xs sm:px-8">
          <a
            href={editUrl}
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center gap-2 py-1 hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
          >
            Edit on GitHub
            <ArrowUpRightIcon aria-hidden className="size-3.5" />
          </a>
        </div>
        <Pager prev={prev} next={next} />
      </div>
      {toc.length > 0 ? (
        <aside aria-label="On this page" className="hidden lg:block">
          <Toc items={toc} />
        </aside>
      ) : null}
    </div>
  )
}

export function generateStaticParams() {
  return source.generateParams()
}

export async function generateMetadata(props: Props): Promise<Metadata> {
  const { slug } = await props.params
  const page = source.getPage(slug)
  if (!page) notFound()
  return {
    title: page.data.title,
    description: page.data.description,
    alternates: { canonical: page.url },
    openGraph: {
      siteName: SITE.name,
      type: "article",
      title: page.data.title,
      description: page.data.description,
      images: [{ url: ogImagePath(page.url), width: 1200, height: 630, alt: page.data.title }],
    },
    twitter: {
      card: "summary_large_image",
      title: page.data.title,
      description: page.data.description,
      images: [ogImagePath(page.url)],
    },
  }
}
