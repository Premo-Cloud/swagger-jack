#!/usr/bin/env bash
# Create the throwaway apijack project in $SMOKE_DIR/project: a `.apijack.json`
# (project mode, so config, sessions, routines and generated code all live in
# its `.apijack/`), the `petstore` environment with session + CSRF auth, and the
# smoke-test routine. Replaces any project left from an earlier run.
#
# Usage: configure-project.sh     (SMOKE_DIR defaults to /tmp/apijack-next-smoke)

set -euo pipefail

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
smoke_dir="${SMOKE_DIR:-/tmp/apijack-next-smoke}"
project="$smoke_dir/project"

# A fresh HOME too: skills or state from an earlier run would change what's checked.
rm -rf "${project:?}" "${smoke_dir:?}/home"
mkdir -p "$project/.apijack/routines" "$smoke_dir/home"
touch "$smoke_dir/.apijack-next-smoke"

# No `version` here: --version would report it instead of the package's.
echo '{}' >"$project/.apijack.json"

cat >"$project/.apijack/config.json" <<'JSON'
{
  "active": "petstore",
  "environments": {
    "petstore": {
      "url": "http://localhost:3459",
      "user": "admin",
      "password": "password",
      "sessionAuth": {
        "session": { "endpoint": "/session", "method": "GET" },
        "cookies": { "extract": ["SESSION", "XSRF-TOKEN"], "applyTo": ["*"] },
        "headerMirror": [
          { "fromCookie": "XSRF-TOKEN", "toHeader": "X-XSRF-TOKEN", "applyTo": ["POST", "PUT", "DELETE"] }
        ],
        "refreshOn": [401]
      }
    }
  }
}
JSON

cp "$script_dir/smoke-test.yaml" "$project/.apijack/routines/smoke-test.yaml"

echo "project ready at $project"
