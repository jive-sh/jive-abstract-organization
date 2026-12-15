# Isolated copies of the abstract's existing fixtures. Never start the consuming organization's deployment.
(
  cd "$PAIR/organization"
  jq -e '.version=="1.51.0"' node_modules/convex/package.json
  for home in .home .home-worker .home-connectors; do
    mkdir -p "$home/.cache/convex" "$home/tmp"
    ln -s "$PAIR/binaries" "$home/.cache/convex/binaries"
    ln -s "$PAIR/backend" "$home/backend"
  done
  mv node_modules/.bin/convex node_modules/.bin/convex.original
  cp "$PAIR/convex" node_modules/.bin/offline-convex
  cat > node_modules/.bin/convex <<'CLI'
#!/bin/bash
set -euo pipefail
cli="${0%/*}/offline-convex"
case "${PWD##*/}" in
  integration) port=3260 ;;
  integration-worker) port=3262 ;;
  integration-connectors) port=3274 ;;
  *) exit 1 ;;
esac
check_local() {
  grep -Fxq 'CONVEX_DEPLOYMENT=anonymous:anonymous-agent' .env.local
  grep -Fxq "CONVEX_URL=http://127.0.0.1:$port" .env.local
  jq -e --argjson port "$port" '.deploymentName=="anonymous-agent" and .cloudProjectId==null
    and .ports.cloud==$port and .ports.site==($port+1)' .convex/local/default/config.json >/dev/null
}
[[ -z ${CONVEX_DEPLOY_KEY:-} ]]
if [[ $1 == dev ]]; then
  [[ ${CONVEX_AGENT_MODE:-} == anonymous && -z ${CONVEX_SELF_HOSTED_URL:-} && -z ${CONVEX_SELF_HOSTED_ADMIN_KEY:-} ]]
  [[ ! -e .env.local && ! -e .convex ]]
  "$cli" dev --once --skip-push --local-cloud-port "$port" --local-site-port "$((port+1))"
  check_local
  if [[ $port == 3274 ]]; then exit 0; fi
else
  check_local
  [[ $port == 3274 && ${CONVEX_SELF_HOSTED_URL:-} == "http://127.0.0.1:$port" ]]
fi
exec "$cli" "$@"
CLI
  chmod 700 node_modules/.bin/convex
  audit workflows timeout -k 10s 360s bun test ./integration/workflows.test.ts
  passed workflows 'each listed workflow is installed once'
  audit worker timeout -k 10s 420s bun test ./integration-worker/worker-access.test.ts
  passed worker 'another device, with its own valid token, is refused'
  passed worker 'a work token takes a task under its device'
  audit signed timeout -k 10s 480s bun test ./integration-connectors/connectors.test.ts -t 'compute'
  passed signed 'only an owner grants it'
  passed signed 'a job of another organization runs nothing'
  passed signed 'the worker report route answers only'
  mv -f node_modules/.bin/convex.original node_modules/.bin/convex
)
