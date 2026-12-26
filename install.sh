#!/bin/sh
set -eu
command -v node >/dev/null && command -v npm >/dev/null || { echo 'Install Node.js 24 or newer and npm first.' >&2; exit 1; }
exec node "$(dirname "$0")/scripts/install.js" "$@"
