#!/usr/bin/env bash
# Wait until a site reports ONLY the expected version for a number of checks in a row.
#   scripts/wait-rollout.sh <base-url> <expected-version> [checks-in-a-row=12] [seconds-between=5] [overall-limit-seconds=360]
# Why: after Embarko says a deploy is "live", the old and the new instance can both answer for a few minutes (seen in batch L: a page from one
# version and its files from the other gave a broken first load). A deploy is only DONE when /healthz has shown the new version, and nothing else,
# for twelve checks in a row. Any answer that is not the new version (an old version, an error, no answer) starts the count again.
# Exit 0: confirmed. Exit 1: the limit was reached and the rollout is NOT confirmed (it says so plainly). Exit 2: wrong usage.
set -uo pipefail
BASE="${1:?usage: $0 <base-url> <expected-version> [checks=12] [interval=5] [limit=360]}"
WANT="${2:?usage: $0 <base-url> <expected-version> [checks=12] [interval=5] [limit=360]}"
NEED="${3:-12}"; EVERY="${4:-5}"; LIMIT="${5:-360}"
case "$NEED$EVERY$LIMIT" in *[!0-9.]*) echo "The numbers must be plain numbers." >&2; exit 2 ;; esac

start=$SECONDS; streak=0; seen="nothing yet"; checks=0
while :; do
  body="$(curl -s -m 10 "${BASE%/}/healthz" 2>/dev/null || true)"
  got="$(printf '%s' "$body" | grep -o '"version":"[^"]*"' | head -1 | cut -d'"' -f4)"
  checks=$((checks + 1))
  if [ "$got" = "$WANT" ]; then streak=$((streak + 1)); else streak=0; fi
  seen="${got:-no valid answer}"
  echo "rollout check $checks: version ${seen}; ${streak} of ${NEED} in a row"
  if [ "$streak" -ge "$NEED" ]; then
    echo "ROLLOUT CONFIRMED: ${NEED} checks in a row showed only version ${WANT} (after $((SECONDS - start)) seconds)."
    exit 0
  fi
  if [ $((SECONDS - start)) -ge "${LIMIT%.*}" ]; then
    echo "ROLLOUT NOT CONFIRMED: after ${LIMIT} seconds only ${streak} of ${NEED} checks in a row showed version ${WANT} (the last answer was: ${seen}). The deploy may still be settling or an old instance may still be answering. Do NOT treat it as done: look again with /healthz, then roll back if it does not settle." >&2
    exit 1
  fi
  sleep "$EVERY"
done
