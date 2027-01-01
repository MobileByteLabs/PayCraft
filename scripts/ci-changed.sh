#!/usr/bin/env bash
# ci-changed.sh — run, for the files this branch changed, the checks the pull request will run on them.
#
# Why: 13 of the 15 red "PR Check" runs between 2026-12-24 and 2027-01-01 were Spotless or Detekt on a commit
# that had never been formatted locally. The git hooks in scripts/ are not installed by a clone, and the
# framework's commit script skips hooks by design, so nothing ran before the push. This is the one command to
# run before committing; it is scoped to what changed, so a dashboard-only change never starts Gradle.
#
#   Kotlin (*.kt, *.kts)   spotlessApply (fixes formatting in place) + detekt      = "pr-check / Code Quality"
#   dashboard/             tsc + eslint + jest                                     = "Typecheck + tests"
#   always                 infra/zero-leak-check.sh                                = "zero-leak" (the required check)
#
# Tests for Kotlin modules are not run here (they were never the failing job): ./scripts/ci-local.sh does that.
# Exit 0 = every applicable check passed; 1 = one failed (all applicable checks still run).
set -uo pipefail
cd "$(git rev-parse --show-toplevel)"

base="$(git merge-base HEAD upstream/dev 2>/dev/null || git merge-base HEAD origin/dev 2>/dev/null || echo HEAD)"
changed="$({ git diff --name-only "$base"; git ls-files --others --exclude-standard; } | sort -u)"
fail=0
run() { # $1 = label, rest = command
  local label="$1"; shift
  if "$@"; then echo "  PASS  $label"; else echo "  FAIL  $label"; fail=1; fi
}

if grep -qE '\.(kt|kts)$' <<<"$changed"; then
  run "spotlessApply + detekt" ./gradlew spotlessApply detekt -q
else
  echo "  skip  Kotlin checks (no .kt / .kts change)"
fi

if grep -q '^dashboard/' <<<"$changed"; then
  run "dashboard tsc"    bash -c 'cd dashboard && npx tsc --noEmit -p tsconfig.json'
  run "dashboard eslint" bash -c 'cd dashboard && npx eslint . --ext .ts,.tsx --max-warnings=3'
  run "dashboard jest"   bash -c 'cd dashboard && npx jest --ci --silent >/dev/null 2>&1'
else
  echo "  skip  dashboard checks (no dashboard/ change)"
fi

run "zero-leak" bash -c 'bash infra/zero-leak-check.sh >/dev/null 2>&1'

[ "$fail" -eq 0 ] && echo "ci-changed: PASS" || echo "ci-changed: FAIL"
exit "$fail"
