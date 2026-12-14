#!/usr/bin/env bash
# §14 deployment checks, repeatable in-repo.
#
#   1. Clean install: export HEAD's tracked files to a fresh temporary
#      directory (no node_modules, no dist) and run the documented
#      install, lint, test and build steps.
#   2. Upgrade: clone this repo to a scratch directory, check out the
#      previous synced commit, install and test, then move to HEAD with
#      the same pull-then-install steps and test again.
#
# Failure recovery is covered by tests/mesh-failure-recovery.test.ts in
# the normal suite. Usage:
#
#   bash scripts/deployment-verify.sh
#   PREV=<commit> bash scripts/deployment-verify.sh   # other upgrade base
#   KEEP=1 bash scripts/deployment-verify.sh          # keep the work dir
#
# Exits non-zero if any step fails; every step's exit code is printed.

set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PREV="${PREV:-ae7153d}"
KEEP="${KEEP:-0}"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/agent-mesh-deploy.XXXXXX")"
RESULTS=()
FAILED=0

preflight() {
  if ! command -v git >/dev/null 2>&1 || ! command -v npm >/dev/null 2>&1; then
    echo "git and npm are required" >&2
    exit 2
  fi
  if ! PREV_FULL="$(git -C "$ROOT" rev-parse --verify --quiet "${PREV}^{commit}")"; then
    echo "unknown PREV commit: $PREV" >&2
    exit 2
  fi
  HEAD_FULL="$(git -C "$ROOT" rev-parse HEAD)"
}

cleanup() {
  local code=$?
  if [ "$FAILED" -ne 0 ] || [ "$KEEP" = "1" ]; then
    echo "work dir kept: $WORK"
  else
    rm -rf "$WORK"
  fi
  exit "$code"
}

step() {
  local name="$1" dir="$2"
  shift 2
  local logfile="$WORK/${name//[^A-Za-z0-9_.-]/_}.log"
  ( cd "$dir" && "$@" ) >"$logfile" 2>&1
  local code=$?
  local counts=""
  counts="$(grep -E '^[[:space:]]*Tests[[:space:]]+[0-9]+' "$logfile" | tail -n 1 | sed 's/^[[:space:]]*//')"
  RESULTS+=("$(printf '%-36s exit %s%s' "$name" "$code" "${counts:+  ($counts)}")")
  printf '  %-36s exit %s%s\n' "$name" "$code" "${counts:+  ($counts)}"
  if [ "$code" -ne 0 ]; then
    FAILED=1
    printf '    command: %s\n    log: %s\n' "$*" "$logfile"
    tail -n 25 "$logfile" | sed 's/^/    | /'
  fi
}

preflight
trap cleanup EXIT

echo "Agent-Mesh deployment verification"
echo "  repo:  $ROOT"
echo "  HEAD:  $HEAD_FULL"
echo "  prev:  $PREV_FULL"
echo "  work:  $WORK"

echo
echo "== 1. clean install (documented steps on a fresh export) =="
CLEAN="$WORK/clean"
mkdir -p "$CLEAN"
git -C "$ROOT" archive HEAD | tar -x -C "$CLEAN"
step "clean: npm ci" "$CLEAN" npm ci
step "clean: npm run lint" "$CLEAN" npm run lint
step "clean: npx vitest run" "$CLEAN" npx vitest run
step "clean: npm run build" "$CLEAN" npm run build

echo
echo "== 2. upgrade (previous commit -> HEAD, pull then install) =="
UPGRADE="$WORK/upgrade"
git clone --quiet --no-hardlinks "$ROOT" "$UPGRADE"
step "upgrade: check out previous" "$UPGRADE" git checkout --quiet "$PREV_FULL"
step "upgrade: npm ci at previous" "$UPGRADE" npm ci
step "upgrade: tests at previous" "$UPGRADE" npx vitest run
step "upgrade: check out HEAD" "$UPGRADE" git checkout --quiet "$HEAD_FULL"
step "upgrade: npm ci at HEAD" "$UPGRADE" npm ci
step "upgrade: tests at HEAD" "$UPGRADE" npx vitest run

echo
echo "== summary =="
printf '  %s\n' "${RESULTS[@]}"
if [ "$FAILED" -ne 0 ]; then
  echo "  RESULT: FAIL"
  exit 1
fi
echo "  RESULT: PASS"
