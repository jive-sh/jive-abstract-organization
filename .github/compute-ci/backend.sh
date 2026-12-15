download() { curl -qfsSL --proto '=https' --proto-redir '=https' --max-time 45 --retry 1 "$@"; }
# Same Convex release and GitHub asset digest used in the preceding paired run.
version=precompiled-2026-11-30-e48d3c8
asset=convex-local-backend-x86_64-unknown-linux-gnu.zip
digest=ebae14bd0ab6a8086f12df77c47a9e66c2e4ab04470c77bc08aa97254a80d24c
download "https://github.com/convex/convex-backend/releases/download/$version/$asset" -o "$PAIR/backend.zip"
printf '%s  %s\n' "$digest" "$PAIR/backend.zip" | sha256sum --check
unzip -p "$PAIR/backend.zip" convex-local-backend > "$PAIR/backend"
chmod 700 "$PAIR/backend"
echo "Convex backend $version"
# Convex 1.51.0 omits --interface during initial setup. Also constrain this short-lived listener.
mkdir -p "$PAIR/binaries/$version"
launcher="$PAIR/binaries/$version/convex-local-backend"
cat > "$launcher" <<'BACKEND'
#!/bin/bash
set -euo pipefail
unset SENTRY_DSN
if [[ $1 == keygen ]]; then exec "$HOME/backend" "$@"; fi
# The CLI starts with --port, including its --help probe. Only the connector test
# restarts the binary itself with --interface. Leave parity's anonymous init alone.
if [[ ${PWD##*/} == integration* ]]; then
  [[ ${CONVEX_AGENT_MODE:-} == anonymous && -z ${CONVEX_DEPLOY_KEY:-} ]]
  [[ -z ${CONVEX_SELF_HOSTED_URL:-} && -z ${CONVEX_SELF_HOSTED_ADMIN_KEY:-} ]]
  if [[ $1 == --port ]]; then
    [[ $3 == --site-proxy-port && $7 == --instance-name && $8 == anonymous-agent ]]
    case "${PWD##*/}:$2:$4" in
      integration:3260:3261|integration-worker:3262:3263|integration-connectors:3274:3275) ;;
      *) exit 1 ;;
    esac
  else
    [[ ${PWD##*/} == integration-connectors && $1 == --interface ]]
    [[ $7 == --instance-name && $8 == anonymous-agent && ${11} == --disable-beacon ]]
  fi
fi
if [[ $1 == --interface ]]; then
  [[ $2 == 127.0.0.1 && $3 == --port && $4 == 3274 && $5 == --site-proxy-port && $6 == 3275 ]]
  grep -Fxq "CONVEX_DEPLOYMENT=anonymous:anonymous-agent" .env.local
  grep -Fxq "CONVEX_URL=http://127.0.0.1:3274" .env.local
  jq -e '.deploymentName=="anonymous-agent" and .cloudProjectId==null and .ports.cloud==3274 and .ports.site==3275' .convex/local/default/config.json >/dev/null
  exec "$HOME/backend" "$@"
fi
exec "$HOME/backend" --interface 127.0.0.1 --disable-beacon "$@"
BACKEND
chmod 700 "$launcher"
# A new version between the download and either setup must not start an unconstrained binary.
chmod 500 "$PAIR/binaries"
home="$PAIR/private"
mkdir -p "$home/.cache/convex" "$home/tmp"
ln -s "$PAIR/binaries" "$home/.cache/convex/binaries"
ln -s "$PAIR/backend" "$home/backend"

# Convex 1.51.0 requests the latest version even for anonymous keygen with a cached binary.
# Supply just that metadata offline. Keep the real CLI and digest-checked backend.
cat > "$PAIR/convex" <<CLI
#!/usr/bin/env node
const request = globalThis.fetch
globalThis.fetch = (input, init) => input === "https://version.convex.dev/v1/local_backend_version"
  ? Promise.resolve(Response.json({ version: "$version" }))
  : request(input, init)
import("../convex/bin/main.js")
CLI
chmod 700 "$PAIR/convex"
