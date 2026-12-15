#!/usr/bin/env bash
# Run bun's global `apijack` inside the smoke-test project, isolated from the
# real ~/.apijack and ~/.claude: HOME points into $SMOKE_DIR, the update check
# is off, and APIJACK_URL / _USER / _PASS (which would override the project's
# environment) are cleared. Exit status and output are apijack's.
#
# Usage: apijack.sh <apijack args...>
#   SMOKE_DIR    defaults to /tmp/apijack-next-smoke
#   APIJACK_BIN  absolute path to use instead of bun's global apijack (e.g. a local build)

set -euo pipefail

smoke_dir="${SMOKE_DIR:-/tmp/apijack-next-smoke}"
apijack_bin="${APIJACK_BIN:-$(bun pm bin -g)/apijack}"

if [[ ! -x "$apijack_bin" ]]; then
    echo "no apijack at $apijack_bin: run install-next.sh first" >&2
    exit 1
fi

cd "$smoke_dir/project"
unset APIJACK_URL APIJACK_USER APIJACK_PASS
export HOME="$smoke_dir/home" CLAUDE_CONFIG_DIR="$smoke_dir/home/.claude" APIJACK_SKIP_UPDATE=1
exec "$apijack_bin" "$@"
