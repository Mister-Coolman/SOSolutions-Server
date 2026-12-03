# Claude Code cloud environment

How to set up the cloud environment that Claude Code sessions for this repo (and the iOS
repo, `SOSolutions`) run in. Paste the script below into the environment's settings: cloud
environment menu in the session's title bar → **Edit** → **Setup script**.

## Setup script

The script runs as root in the directory that holds the repository checkouts, before
Claude starts. Measured at about 3 seconds with Node 24 already present; a first run that downloads
Node 24 takes under a minute. Both are well under the ~5-minute limit for the result to be
cached, so new sessions start from a snapshot.

```bash
#!/bin/bash
set -euo pipefail

# SOSolutions-Server needs Node 24 (package.json engines; node-app-attest).
# Install it into the prefix of the node already on PATH so no PATH change is needed.
if ! node -v | grep -q '^v24\.'; then
  NODE_PREFIX="$(dirname "$(dirname "$(command -v node)")")"
  npm install -g n
  N_PREFIX="$NODE_PREFIX" n 24
  hash -r
fi
node -v

# Server dependencies (cached with the environment snapshot).
if [ -d SOSolutions-Server ]; then
  (cd SOSolutions-Server && npm ci --no-audit --no-fund \
    && sha256sum package-lock.json | cut -d' ' -f1 > node_modules/.package-lock.sha256)
fi
```

Why each part:

- **Node 24:** the default image has Node 22, and `node-app-attest` requires 24. `n`
  downloads from `nodejs.org`, which the default network policy allows. Installing to the
  existing prefix matters: a plain `n 24` installs to `/usr/local/bin`, which comes later on
  PATH than the image's Node, so `node` would still be 22.
- **`npm ci` + stamp:** makes the snapshot include `node_modules`, and writes the same
  lockfile hash the SessionStart hook (`scripts/install_pkgs.sh`) checks, so the hook re-runs
  `npm ci` only when `package-lock.json` changes.
- **Nothing for the iOS repo:** Swift/Xcode builds aren't possible on the Linux VM, so there's
  nothing to install. Cloud sessions there are limited to code, docs and review.
- **No Docker, Postgres or Redis:** the server doesn't use them.

## Secrets

The server's real credentials (Twilio, Deepgram, ElevenLabs, Fireworks, `APP_API_KEY`) are
**not needed** in cloud sessions: verification uses the stubbed scenario harness
(`.claude/skills/verify-change/`). If a future task needs a real API call, add the key as a
**network secret** for that host in the environment settings so the proxy injects it.
Never put keys in environment variables, the setup script, `.env` committed to git, or chat.

## SessionStart hook

`.claude/settings.json` runs `scripts/install_pkgs.sh` at session start. It does nothing
outside cloud sessions (`CLAUDE_CODE_REMOTE` unset), warns if Node is older than 24, and skips
`npm ci` when the lockfile hash matches the last install.
