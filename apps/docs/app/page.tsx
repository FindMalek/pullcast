import { ArrowRightIcon, ArrowUpRightIcon } from "lucide-react"
import Link from "next/link"
import type { ReactNode } from "react"
import { Box, Lead } from "@/components/landing/box"
import { ComingSoon } from "@/components/landing/coming-soon"
import { PrComment } from "@/components/landing/pr-comment"
import { ThemeToggle } from "@/components/theme-toggle"
import { SITE } from "@/lib/site"

const CELL = "group flex items-center justify-between px-6 py-5 text-sm transition-colors hover:bg-accent sm:px-8"
const FOCUS = "outline-offset-[-2px] focus-visible:outline-2 focus-visible:outline-ring"

const FEATURES: { title: string; body: ReactNode; href: string }[] = [
  {
    title: "One preview per app",
    body: "From M1, each app in your config gets its own URL, check run and deployment, built in dependsOn order. pullcast init writes your workspace apps into the config (from a local build today, on npm in M3); the server never guesses.",
    href: "/docs/apps",
  },
  {
    title: "Your server, your bill",
    body: "Dokploy first (M1), Coolify planned (M3). From M1, at most one preview build in flight per server, queued by Pullcast, not dumped on your provider.",
    href: "/docs/providers",
  },
  {
    title: "Config is data",
    body: "pullcast.config.ts is typed, but the server never runs it. Hooks (M2) are plain HTTP requests to the preview, secrets stay out of the comment.",
    href: "/docs/security",
  },
  {
    title: "Gone when the PR closes",
    body: "From M1: queued builds drop, running ones finish, then every app, domain and deployment is deleted and the comment says Torn down.",
    href: "/docs/how-it-works",
  },
]

const CONFIG = `import { definePreview } from "pullcast"

export default definePreview({
  provider: "the-keep",
  apps: {
    api: {
      build: { dockerfile: "apps/api/Dockerfile" },
      port: 3001,
      health: "/health",
    },
    web: {
      build: { dockerfile: "apps/web/Dockerfile" },
      port: 3000,
      dependsOn: ["api"],
      env: { NEXT_PUBLIC_API_URL: "{{apps.api.url}}" },
    },
  },
})`

export default function HomePage() {
  return (
    <div className="mx-auto flex min-h-dvh w-full max-w-5xl flex-1 flex-col border-x">
      <a
        href="#main"
        className="sr-only z-30 bg-foreground px-4 py-2 font-mono text-background text-xs focus:not-sr-only focus:fixed focus:top-2 focus:left-2"
      >
        Skip to content
      </a>
      <header className="sticky top-0 z-10 flex h-14 items-center justify-between border-b bg-background pl-6 sm:pl-8">
        <span className="font-mono font-semibold text-sm tracking-tight">{SITE.name}</span>
        <nav aria-label="Primary" className="flex h-full items-center font-mono text-xs">
          <Link href="/docs" className={`flex h-full items-center border-l px-5 hover:bg-accent ${FOCUS}`}>
            Docs
          </Link>
          <a
            href={SITE.github}
            target="_blank"
            rel="noreferrer"
            className={`flex h-full items-center border-l px-5 hover:bg-accent ${FOCUS}`}
          >
            GitHub
          </a>
          <ThemeToggle />
        </nav>
      </header>

      <main id="main" className="flex flex-1 flex-col">
        <section className="relative flex flex-col border-b">
          <div className="grid-lines pointer-events-none absolute inset-0" aria-hidden />
          <div className="rise relative flex flex-col items-center justify-center gap-8 px-6 pt-20 pb-16 text-center sm:pt-28 sm:pb-24">
            <p className="border bg-background px-3 py-1 font-mono text-muted-foreground text-xs">
              MIT / self-hosted / pre-release
            </p>
            <h1 className="max-w-3xl text-balance font-semibold text-4xl leading-[1.05] tracking-tight sm:text-6xl">
              A live preview for every pull request.
            </h1>
            <p className="max-w-lg text-balance text-muted-foreground leading-relaxed">
              {SITE.pitch} Once M1 ships, one GitHub App and one config file give every PR a URL per app and a comment
              that keeps itself up to date.
            </p>
            <ComingSoon />
            <div className="flex flex-wrap justify-center gap-3 font-mono text-xs">
              <Link
                href="/docs/quickstart"
                className={`group flex items-center gap-2 border bg-foreground px-5 py-2.5 text-background transition-opacity hover:opacity-85 ${FOCUS}`}
              >
                Quickstart
                <ArrowRightIcon aria-hidden className="size-3.5 transition-transform group-hover:translate-x-0.5" />
              </Link>
              <a
                href={SITE.github}
                target="_blank"
                rel="noreferrer"
                className={`group flex items-center gap-2 border bg-background px-5 py-2.5 transition-colors hover:bg-accent ${FOCUS}`}
              >
                GitHub
                <ArrowUpRightIcon
                  aria-hidden
                  className="size-3.5 transition-transform group-hover:-translate-y-0.5 group-hover:translate-x-0.5"
                />
              </a>
            </div>
          </div>
        </section>

        <Box index="01" label="the comment" title="One comment per PR, edited in place.">
          <Lead>
            Status per app, the stable preview URL, log links and fields from your hooks (M2). The live log page (M2)
            and the fold with earlier commits (M3) come later. Secrets never land in the comment.
          </Lead>
          <PrComment />
        </Box>

        <Box index="02" label="features" title="What Vercel gives you, on a box you already run.">
          <div className="overflow-hidden border-t">
            <ul className="-mr-px -mb-px grid md:grid-cols-2">
              {FEATURES.map((f) => (
                <li key={f.title} className="border-r border-b">
                  <Link
                    href={f.href}
                    className={`group block h-full p-6 transition-colors hover:bg-accent sm:p-8 ${FOCUS}`}
                  >
                    <h3 className="flex items-center justify-between font-semibold text-sm">
                      {f.title}
                      <ArrowRightIcon
                        aria-hidden
                        className="size-3.5 text-muted-foreground transition-transform group-hover:translate-x-0.5"
                      />
                    </h3>
                    <p className="mt-2 text-muted-foreground text-sm leading-relaxed">{f.body}</p>
                  </Link>
                </li>
              ))}
            </ul>
          </div>
        </Box>

        <Box index="03" label="quickstart" title="Config, commit, open a PR.">
          <Lead>
            List your apps in <code className="font-mono text-foreground text-sm">pullcast.config.ts</code>.{" "}
            <code className="font-mono text-foreground text-sm">pullcast init</code> writes it for you from your
            workspace and <code className="font-mono text-foreground text-sm">pullcast doctor</code> checks it, from a
            local build today and on npm from M3. From M1, the PR that adds the config previews itself.
          </Lead>
          <div className="grid border-t md:grid-cols-[minmax(0,2fr)_minmax(0,3fr)] md:divide-x">
            <ol className="space-y-4 p-6 text-sm sm:p-8">
              {[
                "Run the Pullcast server next to Dokploy and create its GitHub App in one click.",
                "Install the App on your repo and add the repo to the allowlist on /admin.",
                "Write pullcast.config.ts, or generate it with pullcast init (npx from M3).",
                "Open a pull request with the config (previews from M1).",
              ].map((step, i) => (
                <li key={step} className="grid grid-cols-[1.75rem_1fr] items-baseline">
                  <span className="font-mono text-muted-foreground text-xs">{String(i + 1).padStart(2, "0")}</span>
                  <span>{step}</span>
                </li>
              ))}
            </ol>
            <section
              // biome-ignore lint/a11y/noNoninteractiveTabindex: keyboard scroll for the code sample
              tabIndex={0}
              aria-label="Example pullcast.config.ts"
              className="overflow-x-auto border-t bg-muted p-6 outline-offset-[-2px] focus-visible:outline-2 focus-visible:outline-ring md:border-t-0 sm:p-8"
            >
              <pre className="font-mono text-[13px] leading-relaxed">
                <code>{CONFIG}</code>
              </pre>
            </section>
          </div>
        </Box>

        <section
          aria-labelledby="cta-title"
          className="relative flex flex-col items-center gap-8 px-6 py-20 text-center sm:py-28"
        >
          <div className="grid-lines pointer-events-none absolute inset-0" aria-hidden />
          <h2
            id="cta-title"
            className="relative max-w-xl text-balance font-semibold text-3xl tracking-tight sm:text-5xl"
          >
            Stop sharing screenshots of localhost.
          </h2>
          <p className="relative max-w-md text-muted-foreground text-sm leading-relaxed">
            Pullcast is in early development and not released on npm yet (the name is reserved). Follow the{" "}
            <Link
              href="/docs/roadmap"
              className="underline underline-offset-2 hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
            >
              roadmap
            </Link>{" "}
            or star the repo to hear about the first release.
          </p>
          <a
            href={`${SITE.github}/releases`}
            target="_blank"
            rel="noreferrer"
            className={`group relative flex items-center gap-2 border bg-background px-5 py-2.5 font-mono text-xs transition-colors hover:bg-accent ${FOCUS}`}
          >
            Watch releases on GitHub
            <ArrowUpRightIcon
              aria-hidden
              className="size-3.5 transition-transform group-hover:-translate-y-0.5 group-hover:translate-x-0.5"
            />
          </a>
        </section>
      </main>

      <footer className="mt-auto grid grid-cols-1 divide-y border-t sm:grid-cols-3 sm:divide-x sm:divide-y-0">
        <Link href="/docs" className={`${CELL} ${FOCUS}`}>
          Documentation
          <ArrowRightIcon aria-hidden className="size-4 transition-transform group-hover:translate-x-0.5" />
        </Link>
        <a href={SITE.github} target="_blank" rel="noreferrer" className={`${CELL} ${FOCUS}`}>
          GitHub
          <ArrowUpRightIcon
            aria-hidden
            className="size-4 transition-transform group-hover:-translate-y-0.5 group-hover:translate-x-0.5"
          />
        </a>
        <p className="flex items-center px-6 py-5 font-mono text-muted-foreground text-xs sm:px-8">MIT licensed</p>
      </footer>
    </div>
  )
}
