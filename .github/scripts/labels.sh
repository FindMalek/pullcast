#!/usr/bin/env bash
# idempotent: creates the label or updates its color and description
set -euo pipefail

label() {
  gh label create "$1" --color "$2" --description "$3" --force
}

# github's defaults, replaced by feature and docs
for legacy in enhancement documentation; do
  gh label delete "$legacy" --yes 2>/dev/null || true
done

label bug "d73a4a" "something is broken"
label feature "a2eeef" "new capability"
label provider "5319e7" "a provider adapter"
label plugin "c5def5" "a comment plugin"
label task "ededed" "planned work"
label server "1d76db" "the github app server"
label cli "bfd4f2" "npx pullcast"
label docs "0075ca" "docs site or readme"
label "good first issue" "7057ff" "small and well scoped"
label "help wanted" "008672" "open for contributors"
label p0 "b60205" "drop everything"
label p1 "d93f0b" "next up"
label p2 "fbca04" "when there is time"
