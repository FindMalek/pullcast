// The builder stage runs on the build platform, so a native addon in the production deps would ship for the wrong arch.
import { closeSync, openSync, readdirSync, readSync } from "node:fs"
import { join } from "node:path"

const ELF = Buffer.from([0x7f, 0x45, 0x4c, 0x46])
const found = []

function isElf(path) {
  const fd = openSync(path, "r")
  try {
    const head = Buffer.alloc(4)
    return readSync(fd, head, 0, 4, 0) === 4 && head.equals(ELF)
  } finally {
    closeSync(fd)
  }
}

function walk(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) walk(path)
    else if (entry.isFile() && (entry.name.endsWith(".node") || isElf(path))) found.push(path)
  }
}

walk(process.argv[2] ?? "node_modules")
if (found.length > 0) {
  console.error(`native code in production dependencies:\n${found.join("\n")}`)
  process.exit(1)
}
