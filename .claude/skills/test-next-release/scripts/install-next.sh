#!/usr/bin/env bash
# Install @apijack/core globally at the version the `next` tag points to (or the
# version given), and check that bun's global `apijack` reports that version.
#
# Prints the previously installed version, if any, so it can be restored with
# `bun add -g @apijack/core@<version>`.
#
# Usage: install-next.sh [version]

set -euo pipefail

# npm's cache in a throwaway directory, so the lookup leaves nothing under ~/.npm.
npm_cache="$(mktemp -d)"
expected="${1:-$(npm_config_cache="$npm_cache" npm_config_update_notifier=false npm view @apijack/core@next version)}"
rm -rf "$npm_cache"

if [[ -z "$expected" ]]; then
    echo "could not resolve a version for @apijack/core@next" >&2
    exit 1
fi

previous="$(bun pm ls -g 2>/dev/null | sed -n 's/.*@apijack\/core@\([^ ]*\).*/\1/p' | head -n 1 || true)"

if [[ -n "$previous" ]]; then
    echo "previously installed: @apijack/core@$previous"
fi

# Replaces any installed version in place.
bun add -g "@apijack/core@$expected"

apijack_bin="$(bun pm bin -g)/apijack"
on_path="$(command -v apijack || true)"

if [[ "$on_path" != "$apijack_bin" ]]; then
    echo "note: the apijack first on PATH is $on_path; scripts/apijack.sh uses $apijack_bin" >&2
fi

# From a neutral directory (inside a project, --version reports its .apijack.json
# version), with a throwaway HOME and no update check, so ~/.apijack isn't touched.
check_home="$(mktemp -d)"
actual="$(cd / && HOME="$check_home" APIJACK_SKIP_UPDATE=1 "$apijack_bin" --version)"
rm -rf "$check_home"

if [[ "$actual" != "$expected" ]]; then
    echo "$apijack_bin reports $actual, expected $expected" >&2
    exit 1
fi

echo "installed: @apijack/core@$actual"
