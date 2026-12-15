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
  touch "$HOME/ci-dev"
  [[ ${CONVEX_AGENT_MODE:-} == anonymous && -z ${CONVEX_SELF_HOSTED_URL:-} && -z ${CONVEX_SELF_HOSTED_ADMIN_KEY:-} ]]
  [[ ! -e .env.local && ! -e .convex ]]
  touch "$HOME/ci-init"
  "$cli" dev --once --skip-push --local-cloud-port "$port" --local-site-port "$((port+1))"
  touch "$HOME/ci-config"
  check_local
  # Convex sends SIGTERM on --skip-push exit without waiting for the child.
  # Both the CLI restart and the connector's direct restart reuse the same ports.
  touch "$HOME/ci-stopping"
  for attempt in {1..100}; do
    listeners=$(ss -H -ltn "sport = :$port or sport = :$((port+1))")
    [[ -n $listeners ]] || break
    sleep 0.1
  done
  [[ -z $listeners ]]
  touch "$HOME/ci-local"
  if [[ $port == 3274 ]]; then exit 0; fi
  # Convex 1.51.0 fetches a dashboard before the first push in watch mode.
  # --once avoids that download. The CLI waits for --start after the real push,
  # keeping the backend alive until the fixture sends SIGINT or its timeout wins.
  exec "$cli" dev --once --local-cloud-port "$port" --local-site-port "$((port+1))" \
    --typecheck disable --tail-logs disable --start 'exec sleep 480'
else
  check_local
  [[ $port == 3274 && ${CONVEX_SELF_HOSTED_URL:-} == "http://127.0.0.1:$port" ]]
  # The only accepted admin credential is the one generated inside this fixture.
  [[ -z ${CONVEX_DEPLOYMENT:-} && -n ${CONVEX_SELF_HOSTED_ADMIN_KEY:-} ]]
  jq -e '.adminKey == env.CONVEX_SELF_HOSTED_ADMIN_KEY' .convex/local/default/config.json >/dev/null 2>&1
  touch "$HOME/ci-connector"
fi
exec "$cli" "$@"
CLI
  chmod 700 node_modules/.bin/convex
  # Never copy a log line, argument, key, config value or backend response into Actions.
  fixture_failure() {
    local status=$?
    if (( status == 0 )); then return; fi
    local phase='before dev'
    if [[ -f $home/ci-dev ]]; then phase='checking clean anonymous environment'; fi
    if [[ -f $home/ci-init ]]; then phase='starting anonymous backend without a push'; fi
    if [[ -f $home/ci-config ]]; then phase='checking anonymous name, URL and port pair'; fi
    if [[ -f $home/ci-stopping ]]; then phase='waiting for both setup listeners to close'; fi
    if [[ -f $home/ci-local ]]; then phase='starting verified backend and loading functions'; fi
    if [[ -f $home/ci-connector ]]; then phase='connector fixture reached local admin CLI'; fi
    if grep -Fq 'Convex functions ready' "$home"/*.log 2>/dev/null; then phase='functions ready, checking fixture'; fi
    echo "::notice::Loopback fixture $fixture stopped during $phase."
    if grep -Eqi 'Could not resolve|Cannot find module|Failed to bundle' "$home"/*.log 2>/dev/null; then
      echo 'Fixture diagnostic: module resolution or bundling failed.'
    fi
    if grep -Eqi 'port .*not available|address already in use|EADDRINUSE' "$home"/*.log 2>/dev/null; then
      echo 'Fixture diagnostic: local port unavailable.'
    fi
    if grep -Eqi 'fetch failed|ENETUNREACH|EAI_AGAIN|ENOTFOUND' "$home"/*.log 2>/dev/null; then
      echo 'Fixture diagnostic: network request failed.'
    fi
    exit "$status"
  }
  fixture=workflows home=.home
  trap fixture_failure EXIT
  audit workflows timeout -k 10s 360s bun test ./integration/workflows.test.ts
  passed workflows 'each listed workflow is installed once'
  fixture=worker home=.home-worker
  audit worker timeout -k 10s 420s bun test ./integration-worker/worker-access.test.ts
  passed worker 'another device, with its own valid token, is refused'
  passed worker 'a work token takes a task under its device'
  fixture=connectors home=.home-connectors
  audit signed timeout -k 10s 480s bun test ./integration-connectors/connectors.test.ts -t 'compute'
  passed signed 'only an owner grants it'
  passed signed 'a job of another organization runs nothing'
  passed signed 'the worker report route answers only'
  trap - EXIT
  mv -f node_modules/.bin/convex.original node_modules/.bin/convex
)
