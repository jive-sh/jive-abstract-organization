# Sourced after parity. These local overrides never enter the producer repos or release packages.
platform=@jive-sh/workflow-platform
abstract=jive-abstract-organization
workflow=jive-agentic-workflow-compute-check
ocean=jive-connector-digitalocean
compute=jive-abstract-resource-provider-compute
mkdir "$PAIR/packs"
pack() {
  local output=$2 dir=$PAIR/$1
  local name version
  name=$(jq -er .name "$dir/package.json")
  version=$(jq -er .version "$dir/package.json")
  if [[ $output == dist/linux-x64 ]]; then
    name=$name-linux-x64
    version=$version-local-linux-x64
  else
    version=$version-local
  fi
  jq -e --arg n "$name" --arg v "$version" '.name==$n and .version==$v' "$dir/$output/package.json"
  local archive="$PAIR/packs/${name##*/}.tgz"
  (cd "$dir/$output" && bun pm pack --quiet --filename "$archive")
  sha256sum "$archive"
  mkdir "$PAIR/packs/${name##*/}"
  tar -xzf "$archive" --strip-components=1 -C "$PAIR/packs/${name##*/}"
}

verify() {
  local name expected
  for name in "$@"; do
    expected="$PAIR/packs/${name##*/}"
    [[ -d node_modules/$name && ! -L node_modules/$name ]]
    # The archive includes compiled code, sources, generated declarations and the Linux binary.
    diff -qr --exclude=node_modules --exclude=.bun-tag "$expected" "node_modules/$name"
    [[ -z $(find node_modules -mindepth 2 -path "*/node_modules/$name/package.json" -print -quit) ]]
  done
}

install_archives() {
  local name
  cp package.json before.json
  if [[ $PWD == "$PAIR/organization" ]]; then
    jq --arg d "$ocean" '.devDependencies[$d]="0.2.0"' before.json > package.json
  fi
  for name in "$@"; do
    jq --arg n "$name" --arg file "file:$PAIR/packs/${name##*/}.tgz" '
      if .devDependencies[$n] then .devDependencies[$n]=$file
      elif .dependencies[$n] then .dependencies[$n]=$file
      else .devDependencies[$n]=$file end | .overrides[$n]=$file' package.json > next.json
    mv next.json package.json
  done
  # Unpublished pins cannot be resolved by a production lock. Create one disposable lock,
  # then use only that lock to materialize the tree. Only dependency edges in the temporary install change.
  bun install --lockfile-only --ignore-scripts --linker hoisted
  sha256sum bun.lock > "$PAIR/${PWD##*/}.sha256"
  bun install --frozen-lockfile --ignore-scripts --linker hoisted
  verify "$@"
}

audit() {
  local label=$1 log="$PAIR/$1.log"
  shift
  echo "Checking $label"
  # A failing subprocess must never include fixture secrets or private backend responses in Actions logs.
  if ! isolated "$@" > "$log" 2>&1; then
    grep -Eo '[-[:alnum:]_./]+\.[cm]?[jt]sx?\([0-9]+,[0-9]+\): error TS[0-9]+' "$log" | head -60 || true
    grep -E '^[[:space:]]*[0-9]+ (pass|fail|skip|errors?)$' "$log" || true
    grep -Eo '(test|integration|integration-worker|integration-connectors|ci)/[a-zA-Z0-9_./-]+\.(ts|sh):[0-9]+(:[0-9]+)?' "$log" | sort -u | head -30 || true
    grep -Eo '^([A-Za-z]+Error|error: ScriptNotFound|SyntaxError|error: Cannot find module)' "$log" | sort -u || true
    while IFS= read -r title; do
      if grep -Frq --include='*.test.ts' -- "$title" test src integration integration-worker integration-connectors 2>/dev/null; then
        printf 'Failed source-declared case: %s\n' "$title"
      fi
    done < <(sed -nE 's/^\(fail\) ([a-zA-Z0-9 _.,()/-]{6,150})( \[[0-9.]+ms\])?$/\1/p' "$log" | head -20)
    echo "::error::$label failed. Private fixture output withheld."
    exit 1
  fi
  grep -E '^[[:space:]]*[1-9][0-9]* pass$' "$log"
}
passed() {
  grep -F '(pass)' "$PAIR/$1.log" | grep -F -- "$2" > /dev/null || {
    echo "::error::Missing passing case in $1 for $2"; exit 1;
  }
  echo "$1 passed $2"
}

cd "$PAIR/platform"
bun run jive:cicd:build
audit platform bun run jive:cicd:audit
passed platform 'resolve mounts'
passed platform 'cross-connection mount'
passed platform "rebinding the same filesystem name blocks another take"
passed platform "a receiptless workflow row fences starts"
passed platform "scope excludes foreign rows"
pack platform dist/base
diff -qr "$PAIR/generate/component/_generated" "$PAIR/packs/workflow-platform/component/_generated"


build_check() {
  cd "$PAIR/check"
  jq -e --arg p "$platform" '.devDependencies[$p]=="2.3.0"' package.json
  install_archives "$platform"
  bun run jive:cicd:build
  verify "$platform"
  sha256sum -c "$PAIR/check.sha256"
  mv before.json package.json
  audit check bun run jive:cicd:audit
  passed check 'rejects a writable mount'
  pack check dist/base
  jq -e '.exports["./workflows"] and .exports["./workflow-names"]' dist/base/package.json
}
if [[ $mode == workflow ]]; then
  build_check
  return
fi

# Compare the installed npm artifacts with the registry integrity values pinned at review.
registry_package() {
  local name=$1 expected=$2 file="$PAIR/packs/$1.tgz"
  curl -qfsS --proto "=https" --max-time 60 --retry 2 "https://registry.npmjs.org/$name/-/$name-0.2.0.tgz" -o "$file"
  [[ $(openssl dgst -sha512 -binary "$file" | openssl base64 -A) == "$expected" ]]
  mkdir "$PAIR/packs/$name"
  tar -xzf "$file" --strip-components=1 -C "$PAIR/packs/$name"
}
registry_package "$compute" "WUj6CIha1U4l6El9VMJPlg2biFMV34ocVW1bHn+0xWSY9XSUmSNoF7lv/kDUl6JKwOSvNvmUFriUWJEEZww3jQ=="
registry_package "$ocean" "LPVVm6x0i/zNQpIp1gvt5gOSZx7GKsxpwggysIfYgu21JPyxUy2d7Qu88yfjN1P0TFbGyMX21K+ovlUACRUSzg=="

cd "$PAIR/organization"
jq -e --arg c "$compute" '.dependencies[$c]=="0.2.0" and
  .dependencies["jive-abstract-connector"]=="0.10.2" and
  .dependencies["jive-abstract-resource-provider-git-host"]=="0.3.0" and
  .devDependencies["jive-connector-github"]=="0.4.1"' package.json
install_archives "$platform"
bun run jive:cicd:build
verify "$platform"
sha256sum -c "$PAIR/organization.sha256"
verify "$compute" "$ocean"
mv before.json package.json
for f in compute-bindings compute-launcher worker-claims worker-http device-worker-authority managed-worker-issuer; do
  test -s "test/$f.test.ts"
done
audit organization bun run jive:cicd:audit
passed organization 'migration uses the stored account owner'
passed organization 'legacy workers finish their own run'
passed organization "deploy migrates before grants"
passed organization "is an ES256 JWT"
passed organization "a mounted share cannot act as the workflow"
diff -qr "$PAIR/generate/component/_generated" "node_modules/$platform/component/_generated"
pack organization dist/base
pack organization dist/linux-x64

if [[ $mode == pair ]]; then
  # Same disposable installed-package check as the organization helper, without a real consumer head.
  mkdir -p "$PAIR/smoke/test"
  cp -a node_modules "$PAIR/smoke/"
  cd "$PAIR/smoke"
  mkdir "node_modules/$abstract"
  tar -xzf "$PAIR/packs/$abstract.tgz" --strip-components=1 -C "node_modules/$abstract"
  verify "$abstract" "$platform" "$ocean" "$compute"
  cmp "$PAIR/platform/component/worker.ts" "node_modules/$platform/component/worker.ts"
  cmp "$PAIR/platform/dist/base/dist/compute/launcher.js" "node_modules/$platform/dist/compute/launcher.js"
  cmp "$PAIR/organization/app/compute/integration.ts" "node_modules/$abstract/app/compute/integration.ts"
  cp "$ci/installed.ts" test/paired-compute.test.ts
  audit installed bun test ./test/paired-compute.test.ts
  isolated node_modules/.bin/tsc --noEmit --strict --skipLibCheck --target ESNext --module ESNext \
    --moduleResolution Bundler --allowImportingTsExtensions --resolveJsonModule --types bun test/paired-compute.test.ts
  source "$ci/integration.sh"
  exit 0
fi

build_check

cd "$PAIR/consumer"
jq -e --arg p "$platform" --arg a "$abstract" --arg w "$workflow" --arg d "$ocean" '
  .dependencies[$p]=="2.3.0" and .dependencies[$a]=="0.26.0" and
  .dependencies[$w]=="0.3.0" and .dependencies[$d]=="0.2.0" and
  .dependencies["jive-connector-github"]=="0.4.0" and
  (.scripts["jive:cicd:audit"] == "jive-organization cicd audit && bun test test/compute-cutover.test.ts && bash ci/compute-proof.test.sh")' package.json
install_archives "$platform" "$workflow" "$abstract" "$abstract-linux-x64"
mv before.json package.json
sha256sum -c "$PAIR/consumer.sha256"
verify "$compute" "$ocean"
jq -e '.version=="0.2.0"' "node_modules/$compute/package.json"
cmp "node_modules/$platform/component/_generated/component.ts" "$PAIR/generate/component/_generated/component.ts"
isolated bun run --silent jive:cicd:get-config > "$PAIR/config.json"
jq -e '.cicd.deploy.branches == {"main":["Production"]} and .cicd.deploy.previews == false' "$PAIR/config.json"
cmp node_modules/.bin/jive-organization "$PAIR/packs/$abstract-linux-x64/multi-call-binary"
isolated bun run jive:cicd:build
cmp "$PAIR/platform/component/worker.ts" "node_modules/$platform/component/worker.ts"
cmp "$PAIR/platform/dist/base/dist/compute/launcher.js" "node_modules/$platform/dist/compute/launcher.js"
cmp "$PAIR/organization/app/compute/integration.ts" "node_modules/$abstract/app/compute/integration.ts"
cp "$ci/installed.ts" test/paired-compute.test.ts
audit installed bun test ./test/paired-compute.test.ts
audit cutover bun run jive:cicd:audit
passed cutover 'a retained worker finishes only its existing run'
passed cutover 'the trusted launch row prevents a writable worker'
passed cutover 'the installed launcher migrates the stored owner'
cp -R "$ci/fixtures" ci/
audit shared bun test ./ci/fixtures/record.test.ts
isolated bun ci/fixtures/check-shared-inputs.ts trace.json
source "$ci/integration.sh"
