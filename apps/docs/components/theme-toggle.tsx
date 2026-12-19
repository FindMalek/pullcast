"use client"

import { MonitorIcon, MoonIcon, SunIcon } from "lucide-react"
import { useTheme } from "next-themes"
import { useEffect, useState } from "react"

const ORDER = ["system", "light", "dark"] as const
type Theme = (typeof ORDER)[number]
const ICON = { system: MonitorIcon, light: SunIcon, dark: MoonIcon }

export function ThemeToggle() {
  const { theme, resolvedTheme, setTheme } = useTheme()
  const [mounted, setMounted] = useState(false)
  useEffect(() => setMounted(true), [])
  const current: Theme = mounted && (ORDER as readonly string[]).includes(theme ?? "") ? (theme as Theme) : "system"
  // From system, flip to the opposite of what is showing, so the first click always changes the page.
  const next: Theme =
    current === "system" ? (resolvedTheme === "dark" ? "light" : "dark") : current === "light" ? "dark" : "system"
  const Icon = ICON[current]
  return (
    <button
      type="button"
      aria-label={`Theme: ${current}. Switch to ${next}`}
      title={`Theme: ${current}`}
      onClick={() => setTheme(next)}
      className="flex size-14 items-center justify-center border-l text-muted-foreground outline-offset-[-2px] transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
    >
      <Icon aria-hidden className={`size-4 ${mounted ? "" : "opacity-0"}`} />
    </button>
  )
}
