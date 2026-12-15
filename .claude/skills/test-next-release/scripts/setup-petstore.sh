#!/usr/bin/env bash
# Clone the apijack-petstore-example into $SMOKE_DIR/petstore and start it on
# localhost:3459, recording its PID in $SMOKE_DIR/petstore.pid and its output in
# $SMOKE_DIR/petstore.log. Fails if the port is already taken, the server exits,
# or it isn't serving its OpenAPI doc within 30 seconds.
#
# Usage: setup-petstore.sh        (SMOKE_DIR defaults to /tmp/apijack-next-smoke)

set -euo pipefail

smoke_dir="${SMOKE_DIR:-/tmp/apijack-next-smoke}"
port=3459
ready_url="http://localhost:$port/v3/api-docs"
log="$smoke_dir/petstore.log"

if curl -sf -o /dev/null "$ready_url" || lsof -ti "tcp:$port" -sTCP:LISTEN >/dev/null 2>&1; then
    echo "port $port is already in use: stop that process (teardown-petstore.sh stops one this skill started)" >&2
    exit 1
fi

mkdir -p "$smoke_dir"
# teardown-petstore.sh only removes a directory carrying this marker.
touch "$smoke_dir/.apijack-next-smoke"
rm -rf "$smoke_dir/petstore"
git clone --quiet --depth 1 https://github.com/normalled/apijack-petstore-example.git "$smoke_dir/petstore"

# `exec` makes the recorded PID the server itself, so teardown stops exactly it.
(cd "$smoke_dir/petstore" && exec nohup bun server.ts) >"$log" 2>&1 &
pid=$!
echo "$pid" >"$smoke_dir/petstore.pid"

for _ in $(seq 1 60); do
    if curl -sf -o /dev/null "$ready_url"; then
        echo "petstore ready at $ready_url (pid $pid, log $log)"
        exit 0
    fi

    if ! kill -0 "$pid" 2>/dev/null; then
        echo "petstore exited before it was ready; its log:" >&2
        cat "$log" >&2
        exit 1
    fi

    sleep 0.5
done

echo "petstore not ready after 30s; its log:" >&2
cat "$log" >&2
exit 1
