export interface ParsedArgs {
  flags: Set<string>
  values: Map<string, string>
  errors: string[]
}

/** `--flag` and `--name value` / `--name=value`; anything else is an error. */
export function parseArgs(argv: string[], flags: string[], valued: string[] = []): ParsedArgs {
  const out: ParsedArgs = { flags: new Set(), values: new Map(), errors: [] }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    const [name, inline] = arg.includes("=") ? [arg.slice(0, arg.indexOf("=")), arg.slice(arg.indexOf("=") + 1)] : [arg]
    if (flags.includes(name!) && inline === undefined) out.flags.add(name!)
    else if (valued.includes(name!)) {
      const value = inline ?? argv[++i]
      if (value === undefined || value === "") out.errors.push(`${name} needs a value`)
      else out.values.set(name!, value)
    } else out.errors.push(`unknown option ${arg}`)
  }
  return out
}
