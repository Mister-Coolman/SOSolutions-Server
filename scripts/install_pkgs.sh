#!/bin/bash
# SessionStart hook: install server dependencies in Claude Code cloud sessions.
# Does nothing locally. Skips npm ci when package-lock.json hasn't changed since
# the last install in this checkout.
set -euo pipefail

[ "${CLAUDE_CODE_REMOTE:-}" = "true" ] || exit 0

cd "${CLAUDE_PROJECT_DIR:-$(dirname "$0")/..}"

node_major="$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"
if [ "$node_major" -lt 24 ]; then
  echo "SOSolutions-Server needs Node 24+ but found $(node -v 2>/dev/null || echo none). See docs/cloud-environment.md."
fi

stamp="node_modules/.package-lock.sha256"
current="$(sha256sum package-lock.json | cut -d' ' -f1)"
if [ -d node_modules ] && [ -f "$stamp" ] && [ "$(cat "$stamp")" = "$current" ]; then
  exit 0
fi

npm ci --no-audit --no-fund --loglevel=error >/dev/null
echo "$current" > "$stamp"
echo "Installed server dependencies (npm ci)."
