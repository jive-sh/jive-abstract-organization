# Sourced after parity. These local overrides never enter the producer repos or release packages.
platform=@jive-sh/workflow-platform
abstract=jive-abstract-organization
connector=jive-abstract-connector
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
    if [[ $label == cutover ]]; then
      grep -Eo 'The live worker.s launch assignment no longer matches the proof|The live worker does not match the pinned proof assignment|The worker placement does not match the exact share|The run does not own the pinned proof bindings|The proof Droplet could not be verified while live|This proof run has no matching placement receipt|Cleanup cannot change the proof verdict|Invalid proof identity|Only a single paginated query|Received promise resolved|Received: (null|undefined|false|true)' "$log" | sort -u | head -24 || true
    fi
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
passed platform "changing the filesystem name blocks another take"
passed platform "changing the share pin blocks another take"
passed platform "changing the first share pin on a legacy binding blocks another take"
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

# These cases record provider calls in memory. The fixture uses no installed
# DigitalOcean actions and verifies only the platform and organization contracts.
if [[ $mode == fixture ]]; then
  build_check
  cd "$PAIR/organization"
  install_archives "$platform"
  bun run jive:cicd:build
  pack organization dist/base
  mv before.json package.json
  for name in "$abstract" "$workflow"; do
    mkdir "node_modules/$name"
    tar -xzf "$PAIR/packs/$name.tgz" --strip-components=1 -C "node_modules/$name"
  done
  verify "$abstract" "$platform" "$workflow"
  mkdir -p ci
  cp -R "$ci/fixtures" ci/
  audit shared bun test ./ci/fixtures/record.test.ts
  isolated bun ci/fixtures/check-shared-inputs.ts trace.json
  cd "$PAIR/consumer"
  echo "Verify proof ownership and cleanup with the consumer's synthetic shell cases"
  isolated bash ci/compute-proof.test.sh
  isolated bash ci/compute-dispatch.test.sh
  return
fi

# Full and paired audits need verified releases. Never substitute a local fake for an installed package.
registry_package() {
  local name=$1 version=$2 key=$3 file="$PAIR/packs/$1.tgz" expected
  expected=$(sed -n "s/^${key}_integrity=//p" "$ci/heads")
  [[ $expected =~ ^sha512-[A-Za-z0-9+/]{86}==$ ]] || { echo "Missing reviewed integrity for $name"; exit 1; }
  curl -qfsS --proto "=https" --max-time 60 --retry 2 "https://registry.npmjs.org/$name/-/$name-$version.tgz" -o "$file"
  [[ "sha512-$(openssl dgst -sha512 -binary "$file" | openssl base64 -A)" == "$expected" ]]
  mkdir "$PAIR/packs/$name"
  tar -xzf "$file" --strip-components=1 -C "$PAIR/packs/$name"
  jq -e --arg name "$name" --arg version "$version" '.name==$name and .version==$version' "$PAIR/packs/$name/package.json"
}
registry_package "$connector" 0.11.0 connector
registry_package "$compute" 0.3.0 compute
registry_package "$ocean" 0.3.1 ocean

verify_compute() {
  verify "$compute" "$ocean"
  # Other installed connectors may require an older connector abstract. Check the actual compute paths.
  local parent path
  for parent in . "node_modules/$compute" "node_modules/$ocean" "node_modules/$abstract"; do
    [[ -d $parent ]] || continue
    if [[ $parent == . && $PWD == "$PAIR/consumer" ]] && ! jq -e --arg name "$connector" '.dependencies[$name] or .devDependencies[$name]' package.json >/dev/null; then continue; fi
    path="$parent/node_modules/$connector"
    if [[ ! -e $path ]]; then path="node_modules/$connector"; fi
    [[ -d $path && ! -L $path ]]
    diff -qr --exclude=node_modules --exclude=.bun-tag "$PAIR/packs/$connector" "$path"
  done
}

cd "$PAIR/organization"
jq -e --arg c "$compute" --arg d "$ocean" '.dependencies[$c]=="0.3.0" and .devDependencies[$d]=="0.3.1" and
  .dependencies["jive-abstract-connector"]=="0.11.0" and
  .dependencies["jive-abstract-resource-provider-git-host"]=="0.3.0" and
  .devDependencies["jive-connector-github"]=="0.4.1"' package.json
install_archives "$platform"
bun run jive:cicd:build
verify "$platform"
sha256sum -c "$PAIR/organization.sha256"
verify_compute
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
passed organization "an outside failure reaches the component"
passed organization "an expired access token does not revoke an attached compute binding"
passed organization "pinned manifest bindings identify existing shares"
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
jq -e --arg p "$platform" --arg a "$abstract" --arg w "$workflow" --arg d "$ocean" --arg c "$compute" '
  .dependencies[$p]=="2.5.1" and .dependencies[$a]=="0.27.2" and
  .dependencies[$w]=="0.3.1" and .dependencies[$d]=="0.3.1" and .dependencies[$c]=="0.3.0" and
  .dependencies["jive-connector-github"]=="0.4.0" and
  .dependencies["jive-agentic-workflow-skill-refinement"]=="0.5.0" and
  .dependencies["jive-connector-npm"]=="0.2.2" and
  (.scripts["jive:cicd:audit"] == "jive-organization cicd audit && bun test test/compute-cutover.test.ts && bash ci/compute-proof.test.sh && bash ci/compute-dispatch.test.sh")' package.json
install_archives "$platform" "$workflow" "$abstract" "$abstract-linux-x64"
mv before.json package.json
sha256sum -c "$PAIR/consumer.sha256"
verify_compute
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
passed cutover 'only the live pinned run can rendezvous'
passed cutover 'the installed launcher migrates the stored owner'
cp -R "$ci/fixtures" ci/
audit shared bun test ./ci/fixtures/record.test.ts
isolated bun ci/fixtures/check-shared-inputs.ts trace.json
source "$ci/integration.sh"
