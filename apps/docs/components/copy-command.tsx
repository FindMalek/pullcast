"use client"

import { CheckIcon, CopyIcon } from "lucide-react"
import { useEffect, useRef, useState } from "react"

const COMMANDS = {
  npm: "npx pullcast init",
  pnpm: "pnpm dlx pullcast init",
  bun: "bunx pullcast init",
  yarn: "yarn dlx pullcast init",
} as const

type Manager = keyof typeof COMMANDS

export function CopyCommand() {
  const [manager, setManager] = useState<Manager>("npm")
  const [copied, setCopied] = useState(false)
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined)
  useEffect(() => () => clearTimeout(timer.current), [])
  const command = COMMANDS[manager]

  async function copy() {
    try {
      await navigator.clipboard.writeText(command)
      setCopied(true)
      clearTimeout(timer.current)
      timer.current = setTimeout(() => setCopied(false), 1500)
    } catch {
      setCopied(false)
    }
  }

  return (
    <div className="w-full max-w-md border bg-card text-left">
      <fieldset className="flex border-b font-mono text-xs">
        <legend className="sr-only">Package manager</legend>
        {(Object.keys(COMMANDS) as Manager[]).map((name) => (
          <button
            key={name}
            type="button"
            aria-pressed={manager === name}
            onClick={() => setManager(name)}
            className={`flex-1 px-3 py-2 outline-offset-[-2px] transition-colors focus-visible:outline-2 focus-visible:outline-ring ${
              manager === name ? "bg-accent text-foreground" : "text-muted-foreground hover:text-foreground"
            }`}
          >
            {name}
          </button>
        ))}
      </fieldset>
      <div className="flex items-stretch">
        <code className="flex flex-1 items-center gap-2 overflow-x-auto px-4 py-3 font-mono text-sm">
          <span aria-hidden className="select-none text-muted-foreground">
            $
          </span>
          <span className="whitespace-nowrap">{command}</span>
        </code>
        <button
          type="button"
          onClick={copy}
          aria-label={copied ? "Copied" : "Copy command"}
          className="flex w-12 items-center justify-center border-l text-muted-foreground outline-offset-[-2px] transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
        >
          {copied ? <CheckIcon aria-hidden className="size-4" /> : <CopyIcon aria-hidden className="size-4" />}
        </button>
      </div>
    </div>
  )
}
