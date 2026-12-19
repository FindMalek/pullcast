// Fails when a docs example runs the Pullcast server image (docker run or compose) without PULLCAST_PUBLIC_URL,
// which setup requires.
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"

const ROOT = "apps/docs/content"
const IMAGE = "ghcr.io/findmalek/pullcast"
const problems = []

function* mdxFiles(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) yield* mdxFiles(path)
    else if (/\.mdx?$/.test(entry.name)) yield path
  }
}

for (const file of mdxFiles(ROOT)) {
  const blocks = readFileSync(file, "utf8").matchAll(/^```[^\n]*\n([\s\S]*?)^```/gm)
  for (const [, code] of blocks) {
    const runsServer = code.includes(IMAGE) && (/\bdocker run\b/.test(code) || /^\s*image:/m.test(code))
    if (runsServer && !code.includes("PULLCAST_PUBLIC_URL")) {
      problems.push(`${file}: a server example does not set PULLCAST_PUBLIC_URL`)
    }
  }
}

if (problems.length > 0) {
  for (const problem of problems) console.error(problem)
  process.exit(1)
}
console.log("every docs example of the server image sets PULLCAST_PUBLIC_URL")
