/** The install command, shown but not copyable until the first npm release. */
export function ComingSoon() {
  return (
    <div className="w-full max-w-md border bg-card text-left">
      <p className="flex items-center justify-between border-b px-4 py-2 font-mono text-muted-foreground text-xs">
        <span>coming soon</span>
        <span className="border px-1.5 py-0.5 text-[10px] uppercase tracking-wider">pre-release</span>
      </p>
      <p className="flex items-center gap-2 px-4 py-3 font-mono text-muted-foreground text-sm">
        <span aria-hidden className="select-none">
          $
        </span>
        <span className="whitespace-nowrap">npx pullcast init</span>
      </p>
      <p className="border-t px-4 py-2 text-muted-foreground text-xs leading-relaxed">
        Not on npm yet. <code className="font-mono">init</code> lands in M2, the first release in M3.
      </p>
    </div>
  )
}
