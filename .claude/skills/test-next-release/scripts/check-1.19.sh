#!/usr/bin/env bash
# The checks for what's new in 1.19.0, run through apijack.sh. Prints one
# PASS/FAIL line per check, and exits non-zero if any failed.
#
# Usage: check-1.19.sh            (SMOKE_DIR defaults to /tmp/apijack-next-smoke)

set -uo pipefail

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
apijack="$script_dir/apijack.sh"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
failed=0

report() { # <name> <ok:0|1> <detail>
    if [[ "$2" == 0 ]]; then echo "PASS $1: $3"; else echo "FAIL $1: $3"; failed=1; fi
}

# A failed command: exit 1, nothing on stdout, one JSON error on stderr.
"$apijack" pets get 999 >"$tmp/out" 2>"$tmp/err"
code=$?
ok=1
[[ $code == 1 && ! -s "$tmp/out" ]] && jq -e '.status == 404' "$tmp/err" >/dev/null 2>&1 && ok=0
report "readable error" "$ok" "exit $code, stdout $(wc -c <"$tmp/out") bytes, stderr: $(head -c 200 "$tmp/err")"

# Output past 64 KB reaches a slow pipe reader whole.
name="$(head -c 70000 /dev/zero | tr '\0' x)"
# Into a file, not a pipe: the create response echoes the name, so only the
# read-back below goes through a pipe, and a failure there is the one reported.
"$apijack" pets create-pet --name "$name" --species bird --age 1 >"$tmp/create" 2>&1
id="$(jq -r '.id // empty' "$tmp/create" 2>/dev/null)"

if [[ -n "$id" ]]; then
    bytes="$("$apijack" pets get "$id" | { sleep 1; wc -c; })"
    "$apijack" pets delete "$id" >/dev/null 2>&1
    ok=1
    (( bytes > 70000 )) && ok=0
    report "large piped output" "$ok" "$bytes bytes read back (more than 70000 expected)"
else
    report "large piped output" 1 "could not create the 70000-character pet: $(head -c 200 "$tmp/create")"
fi

# The built-in skills are listed (nothing is installed: HOME is the throwaway one).
"$apijack" skills status >"$tmp/skills" 2>&1
ok=1
grep -q 'apijack-write-routine' "$tmp/skills" && grep -q 'apijack-setup-api' "$tmp/skills" && ok=0
report "skills status" "$ok" "$(tr -s ' \n' ' ' <"$tmp/skills")"

# An unknown --config environment is rejected and names the configured ones.
"$apijack" --config nope pets list >"$tmp/config" 2>&1
code=$?
ok=1
[[ $code == 1 ]] && grep -q 'petstore' "$tmp/config" && ok=0
report "--config nope" "$ok" "exit $code: $(head -c 200 "$tmp/config")"

exit "$failed"
