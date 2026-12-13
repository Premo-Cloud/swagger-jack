#!/usr/bin/env bash
# Stop the petstore server this skill started (by its recorded PID) and remove
# $SMOKE_DIR. Run it whatever the outcome; it's safe to run twice. Leaves the
# global @apijack/core install alone.
#
# Usage: teardown-petstore.sh     (SMOKE_DIR defaults to /tmp/apijack-next-smoke)

set -euo pipefail

smoke_dir="${SMOKE_DIR:-/tmp/apijack-next-smoke}"

if [[ ! -e "$smoke_dir" ]]; then
    echo "nothing to remove at $smoke_dir"
    exit 0
fi

# Only a directory setup-petstore.sh / configure-project.sh created.
if [[ ! -f "$smoke_dir/.apijack-next-smoke" ]]; then
    echo "refusing to remove $smoke_dir: it has no .apijack-next-smoke marker" >&2
    exit 1
fi

pidfile="$smoke_dir/petstore.pid"

if [[ -f "$pidfile" ]]; then
    pid="$(cat "$pidfile")"

    # Only if that PID is still the petstore server, not a process that reused it.
    if ps -p "$pid" -o args= 2>/dev/null | grep -q 'server\.ts'; then
        kill "$pid" 2>/dev/null || true

        for _ in $(seq 1 10); do
            kill -0 "$pid" 2>/dev/null || break
            sleep 0.5
        done

        if kill -0 "$pid" 2>/dev/null; then
            kill -9 "$pid" 2>/dev/null || true
        fi
    fi
fi

rm -rf "$smoke_dir"
echo "removed $smoke_dir"
