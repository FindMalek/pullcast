type Status = "ready" | "building" | "queued" | "failed"

const DOT: Record<Status, string> = {
  ready: "bg-[var(--ok)]",
  building: "bg-[var(--busy)] motion-safe:animate-pulse",
  queued: "border border-muted-foreground",
  failed: "bg-[var(--bad)]",
}

const LABEL: Record<Status, string> = {
  ready: "Ready",
  building: "Building",
  queued: "Queued (position 1)",
  failed: "Failed",
}

const ROWS: { app: string; status: Status; host?: string; updated: string }[] = [
  { app: "web", status: "ready", host: "web-shop-pr42.preview.example.com", updated: "2026-05-04 09:41 UTC" },
  { app: "api", status: "ready", host: "api-shop-pr42.preview.example.com", updated: "2026-05-04 09:40 UTC" },
  { app: "admin", status: "building", updated: "2026-05-04 09:42 UTC" },
  { app: "docs", status: "queued", updated: "2026-05-04 09:42 UTC" },
]

const FIELDS: [string, string][] = [
  ["Admin", "web-shop-pr42.preview.example.com/admin"],
  ["Login", "demo+pr42@example.com"],
]
const SECRET_FIELDS = ["Password"]
const MASK = "••••••••"

const CELL = "border-l px-3 py-2"

const CHECKS: [string, Status][] = [
  ["pullcast / web", "ready"],
  ["pullcast / api", "ready"],
  ["pullcast / admin", "building"],
  ["pullcast / docs", "queued"],
]

function Dot({ status }: { status: Status }) {
  return <span aria-hidden className={`inline-block size-2 shrink-0 rounded-full ${DOT[status]}`} />
}

/** Static mock of the sticky comment Pullcast keeps on a pull request. */
export function PrComment() {
  return (
    <figure className="border-t bg-card">
      <figcaption className="flex items-center gap-3 border-b px-4 py-2 font-mono text-muted-foreground text-xs uppercase tracking-widest sm:px-6">
        <span>Design preview</span>
        <span aria-hidden className="h-px w-6 bg-border" />
        <span className="normal-case tracking-normal">
          a mock of the planned comment, not a live build. Four apps: two ready, one building, one queued.
        </span>
      </figcaption>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b px-4 py-3 text-sm sm:px-6">
        <span aria-hidden className="flex size-6 items-center justify-center border bg-foreground">
          <span className="size-2 rounded-full bg-background" />
        </span>
        <span className="font-semibold">pullcast</span>
        <span className="border px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground uppercase tracking-wider">
          bot
        </span>
        <span className="text-muted-foreground">commented on #42 · edited</span>
      </div>

      <div className="space-y-5 px-4 py-5 text-sm sm:px-6">
        <div className="space-y-1">
          <p className="font-semibold text-base">Pullcast preview</p>
          <p>
            Commit <code className="font-mono text-xs">a1b2c3d</code> on branch feat/checkout
          </p>
        </div>

        <section
          // biome-ignore lint/a11y/noNoninteractiveTabindex: keyboard scroll for the wide table
          tabIndex={0}
          aria-label="Preview status per app"
          className="overflow-x-auto border outline-offset-[-2px] focus-visible:outline-2 focus-visible:outline-ring"
        >
          <table className="w-full min-w-[38rem] border-collapse text-left text-[13px]">
            <thead className="bg-muted font-mono text-[11px] text-muted-foreground uppercase tracking-wider">
              <tr>
                {["App", "Status", "Preview", "Logs", "Updated"].map((h, i) => (
                  <th key={h} scope="col" className={`${i ? "border-l " : ""}px-3 py-2 font-medium`}>
                    {h}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {ROWS.map((row) => (
                <tr key={row.app} className="border-t">
                  <td className="px-3 py-2 font-medium font-mono">{row.app}</td>
                  <td className={CELL}>
                    <span className="flex items-center gap-2">
                      <Dot status={row.status} />
                      {LABEL[row.status]}
                    </span>
                  </td>
                  <td className={`${CELL} font-mono text-xs`}>
                    {row.host ? (
                      <span className="underline decoration-border underline-offset-2">{row.host}</span>
                    ) : (
                      "-"
                    )}
                  </td>
                  <td className={CELL}>
                    {row.status === "queued" ? (
                      "-"
                    ) : (
                      <span className="underline decoration-border underline-offset-2">Logs</span>
                    )}
                  </td>
                  <td className={`${CELL} text-muted-foreground`}>{row.updated}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>

        <div className="space-y-3">
          <p className="font-semibold">web</p>
          <table className="border border-collapse text-left text-[13px]">
            <thead className="bg-muted font-mono text-[11px] text-muted-foreground uppercase tracking-wider">
              <tr>
                <th scope="col" className="px-3 py-2 font-medium">
                  Field
                </th>
                <th scope="col" className={`${CELL} font-medium`}>
                  Value
                </th>
              </tr>
            </thead>
            <tbody>
              {FIELDS.map(([label, value]) => (
                <tr key={label} className="border-t">
                  <td className="px-3 py-2">{label}</td>
                  <td className={`${CELL} break-all font-mono text-xs`}>{value}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <details className="border">
            <summary className="cursor-pointer px-3 py-2 text-muted-foreground outline-offset-[-2px] hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring">
              Secret fields ({SECRET_FIELDS.length})
            </summary>
            <ul className="space-y-1 border-t px-3 py-2 text-xs">
              {SECRET_FIELDS.map((label) => (
                <li key={label}>
                  {label} <span className="font-mono text-muted-foreground">{MASK}</span>
                </li>
              ))}
              <li className="text-muted-foreground">Values are on the log page after GitHub sign-in (M2).</li>
            </ul>
          </details>
        </div>

        <details className="border">
          <summary className="cursor-pointer px-3 py-2 text-muted-foreground outline-offset-[-2px] hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring">
            Previous deploys (2) · M3
          </summary>
          <ul className="space-y-1 border-t px-3 py-2 font-mono text-xs">
            <li>
              <span className="text-muted-foreground">9f8e7d6</span> web, api ready · 3 h ago
            </li>
            <li>
              <span className="text-muted-foreground">5c4b3a2</span> api failed (unhealthy) · 5 h ago
            </li>
          </ul>
        </details>
      </div>

      <ul aria-label="Checks" className="divide-y border-t font-mono text-xs">
        {CHECKS.map(([name, status]) => (
          <li key={name} className="flex items-center justify-between gap-3 px-4 py-2 sm:px-6">
            <span className="flex items-center gap-2">
              <Dot status={status} />
              {name}
            </span>
            <span className="text-muted-foreground">
              {status === "ready" ? "Successful" : status === "building" ? "In progress" : "Queued"}
            </span>
          </li>
        ))}
      </ul>
    </figure>
  )
}
