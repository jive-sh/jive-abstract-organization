#!/usr/bin/env bash
# Only invoked by the read-only branch workflow, with a scrubbed environment.
set -euo pipefail
umask 077
ci=$PWD/.github/compute-ci
[[ $HOME == "$PAIR" && -d $PAIR && $PAIR == /*/paired.???????? ]]
export GIT_TERMINAL_PROMPT=0
ref=check/compute-launcher-paired-20261215

# Resolve each package once. No mutable ref, token, fallback, LFS or submodule checkout.
source_at() {
  local key=$1 repo=$2 name=$3 version=$4 sha dir="$PAIR/$1" db="$PAIR/git-$1"
  sha=$(sed -n "s/^$key=//p" "$ci/heads")
  [[ $sha =~ ^[0-9a-f]{40}$ ]] || { echo "Missing unique reviewed SHA for $key"; exit 1; }
  echo "$repo@$sha"
  git init --bare -q "$db"
  git -C "$db" fetch --quiet --no-tags "https://github.com/jive-sh/$repo.git" "$sha"
  [[ $(git -C "$db" rev-parse 'FETCH_HEAD^{commit}') == "$sha" ]]
  mkdir "$dir"
  git -C "$db" archive "$sha" | tar -x -C "$dir"
  [[ -z $(find "$dir" \( -name '.env*' -o -name .convex -o -name .npmrc -o -name .bunfig.toml -o -name bunfig.toml \) -print -quit) ]]
  jq -e --arg name "$name" --arg version "$version" --arg ref "$ref" '
    .name == $name and .version == $version and .jive.cicd.deploy.previews == false and
    (.jive.cicd.deploy.branches | keys == ["main"] and has($ref) == false)' "$dir/package.json" >/dev/null
  if [[ $# -gt 4 ]]; then
    local base=$5 excluded=$6
    git -C "$db" merge-base --is-ancestor "$base" "$sha"
    [[ -z $(git -C "$db" rev-list --merges "$base..$sha") ]]
    git -C "$db" rev-list "$base..$sha" > "$PAIR/$key.commits"
    if grep -Fxq "$excluded" "$PAIR/$key.commits"; then exit 1; fi
    git -C "$db" diff --stat "$base" "$sha"
    shift 6
    git -C "$db" diff --exit-code --quiet "$base" "$sha" -- "$@"
  fi
}

# Namespace PID 1 exits with the command. Linux then kills any orphaned backend.
isolated() {
  sudo -n unshare --net --pid --fork --kill-child -- bash -euc '
    ip link set lo up
    exec setpriv --reuid="$SUDO_UID" --regid="$SUDO_GID" --clear-groups --no-new-privs "$@"
  ' bash env -i PATH="$PATH" HOME="$PAIR/private" TMPDIR="$PAIR/private/tmp" NO_COLOR=1 "$@" </dev/null
}

if [[ $1 == parity ]]; then
  source_at platform workflow-platform @jive-sh/workflow-platform 2.3.0 \
    81eefef90172e7aef3e525de0f09d7909e22de78 7e9d92987e438cf1514d5a608b87078d8f0f4d33 \
    component/move-to.test.ts component/tasks.ts component/errors.ts .github
  cd "$PAIR/platform"
  bun install --frozen-lockfile --ignore-scripts --linker hoisted
  jq -e '.version == "1.51.0"' node_modules/convex/package.json
  source "$ci/backend.sh"
  mkdir "$PAIR/generate"
  # The project remains outside the checkout and contains no credentials.
  cp -R package.json src component "$PAIR/generate/"
  cd "$PAIR/generate"
  ln -s "$PAIR/platform/node_modules" node_modules
  mv component/_generated "$PAIR/tracked"
  mkdir -p convex
  # Avoid writing through Bun's bin link. The shim supplies only offline version metadata.
  mv node_modules/.bin/convex node_modules/.bin/convex.original
  cp --remove-destination "$PAIR/convex" node_modules/.bin/convex
  convex() {
    echo "Convex $1"
    isolated CONVEX_AGENT_MODE=anonymous timeout -k 5s 180s node_modules/.bin/convex "$@" > "$PAIR/$1.log" 2>&1
  }
  convex init
  grep -Fxq 'CONVEX_DEPLOYMENT=anonymous:anonymous-agent' .env.local
  port=$(jq -er 'select(.deploymentName=="anonymous-agent" and .cloudProjectId==null) | .ports.cloud | numbers' .convex/local/default/config.json)
  grep -Fxq "CONVEX_URL=http://127.0.0.1:$port" .env.local
  convex codegen --component-dir component --typecheck disable
  mv -f node_modules/.bin/convex.original node_modules/.bin/convex
  for file in api component dataModel server; do
    [[ -s component/_generated/$file.ts && ! -L component/_generated/$file.ts ]]
  done
  [[ $(find component/_generated -type f | wc -l) == 4 ]]
  git -C "$PAIR/git-platform" read-tree FETCH_HEAD
  git -C "$PAIR/git-platform" --work-tree="$PAIR/generate" diff --no-ext-diff --no-color FETCH_HEAD -- component/_generated > "$PAIR/component.patch"
  diff -qr "$PAIR/tracked" component/_generated
  [[ ! -s "$PAIR/component.patch" ]]
  grep -Fq 'machineDemand: FunctionReference<' component/_generated/component.ts
  if grep -Eq '^ +((moveTo|ids): FunctionReference<)' component/_generated/component.ts; then exit 1; fi
  mv "$PAIR/private" "$PAIR/anonymous-home"
  mkdir -p "$PAIR/private/tmp"
  echo 'All four checked-in component files match fresh anonymous codegen.'
  exit 0
fi

mode=$1
if [[ $mode == workflow ]]; then
  source_at check jive-agentic-workflow-compute-check jive-agentic-workflow-compute-check 0.3.0
  source "$ci/compose.sh"
  exit 0
fi
[[ $mode == pair || $mode == full || $mode == fixture ]]
if [[ $mode == full ]] && grep -Fxq "platform=68a389e5dce4b4bb7cd22544aac829b6091edb83" "$ci/heads"; then
  echo "::error::Full verification requires the reviewed successor to 68a389e."
  exit 1
fi
source_at organization jive-abstract-organization jive-abstract-organization 0.26.0 \
  c7801bd7fb107188b0bb54179224defb56716a52 f120e3cc32e2322532e2b20e6cdff92fa33e8cc6 \
  .github app/ssh app/git-setup app/git-authorization app/connectors/git-host-registration.ts app/workflows/task-operator.ts \
  app/workflows/task-writes.ts src/template/src/convex/ssh.ts
if [[ $mode == full || $mode == fixture ]]; then
  source_at check jive-agentic-workflow-compute-check jive-agentic-workflow-compute-check 0.3.0
fi
if [[ $mode == full || $mode == fixture ]]; then
  source_at consumer organization jive-sh-organization 0.14.0
fi
source "$ci/compose.sh"
