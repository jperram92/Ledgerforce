#!/usr/bin/env bash
# Count the temp folders a test command leaves behind (T-0358, DL-1420).
#
#   bash scripts/test/temp-leak-count.sh -- node --test scripts/agent/test/backlog.test.ts
#
# The command runs with TMPDIR pointing at a fresh, private directory, so os.tmpdir() (and
# mkdtemp under it) in the command and every child process lands there instead of the shared
# /tmp. Other agents' concurrent runs therefore never change the count. After the command the
# script prints `before=0 after=N` with the leftover names grouped by prefix, removes the private
# directory (everything in it was created by the command), and exits
#   0 when the command passed and left nothing behind,
#   1 when it left folders behind (a leak),
#   2 when the command itself failed.
set -u
[ "${1:-}" = "--" ] && shift
if [ "$#" -eq 0 ]; then
  echo "usage: $0 -- <command...>" >&2
  exit 64
fi
base="${TMPDIR:-/tmp}"
work="$(mktemp -d "$base/lf-leakcount-XXXXXX")"
cleanup() { rm -rf -- "$work"; }
trap cleanup EXIT
# mktemp -d is 0700; let a local test PostgreSQL that runs as the `postgres` OS user (when the
# tests run as root, start-test-database.ts) reach its own folder inside, as it can under /tmp.
chmod 0755 "$work"

# Tool caches, not test output: Node's module compile cache, Playwright's transform cache and
# browser profiles, Chromium's scratch folders
# (all removed with the private folder; see TOOL_TEMP_ENTRIES and PLAYWRIGHT_TEMP_ALLOW in
# packages/testing/src/temp-guard/).
entries() {
  find "$work" -mindepth 1 -maxdepth 1 -printf '%f\n' |
    grep -vxE 'node-compile-cache|playwright-transform-cache(-[0-9]+)?|playwright_chromiumdev_profile-.*|\.org\.chromium\.Chromium\..*' || true
}
before=$(entries | grep -c . || true)
TMPDIR="$work" TMP="$work" TEMP="$work" "$@"
status=$?
after=$(entries | grep -c . || true)

echo "temp-leak-count: before=$before after=$after (command exit $status)"
if [ "$after" -gt 0 ]; then
  entries | sed -E 's/-[^-]*$//' | sort | uniq -c |
    sed 's/^/  leaked /'
fi
[ "$status" -ne 0 ] && exit 2
[ "$after" -gt 0 ] && exit 1
exit 0
