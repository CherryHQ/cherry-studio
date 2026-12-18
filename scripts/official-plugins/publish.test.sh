#!/usr/bin/env bash
# Use the real CLI, a local Git remote and simulated GitHub Release and anonymous download endpoints.
set -euo pipefail

fixture=$(mktemp -d)
export fixture
trap 'rm -rf "$fixture"' EXIT
export GIT_CONFIG_GLOBAL="$fixture/config" GIT_CONFIG_NOSYSTEM=1 GIT_ALLOW_PROTOCOL=file
export GIT_AUTHOR_NAME=test GIT_AUTHOR_EMAIL=test@example.org GIT_COMMITTER_NAME=test GIT_COMMITTER_EMAIL=test@example.org
git init -q --bare -b main "$fixture/remote"
git config --file "$fixture/config" url."$fixture/remote".insteadOf https://github.com/CherryHQ/cherry-studio-plugins.git
mkdir "$fixture/bin"
cat > "$fixture/bin/gh" <<'STUB'
#!/usr/bin/env bash
set -eu
case "$2" in
  view) cat "$fixture/draft" ;;
  create) mkdir "$fixture/assets"; cp "$4" "$5" "$fixture/assets"; echo true > "$fixture/draft" ;;
  download) cp "$fixture/assets/$7" "$9" ;;
  edit) echo false > "$fixture/draft" ;;
  *) exit 1 ;;
esac
STUB
cat > "$fixture/bin/curl" <<'STUB'
#!/usr/bin/env bash
set -eu
while [[ $1 != -o ]]; do shift; done
url=${!#}
case "$url" in
  https://raw.githubusercontent.com/CherryHQ/cherry-studio-plugins/*)
    resource=${url#https://raw.githubusercontent.com/CherryHQ/cherry-studio-plugins/}
    git -C "$fixture/remote" show "${resource%%/*}:${resource#*/}" > "$2"
    if [[ -f $fixture/corrupt && $resource == */examples/github.json ]]; then echo broken >> "$2"; fi
    ;;
  https://github.com/*) echo "https://release-assets.githubusercontent.com/${url##*/}" ;;
  https://release-assets.githubusercontent.com/*) cp "$fixture/assets/${url##*/}" "$2" ;;
  *) exit 1 ;;
esac
STUB
chmod +x "$fixture/bin/"*
export PATH="$fixture/bin:$PATH"
unset GH_TOKEN GITHUB_TOKEN
node <<'NODE'
const {generateKeyPairSync}=require('node:crypto')
const {writeFileSync}=require('node:fs')
for(const role of ['native','catalog']){
  const {publicKey,privateKey}=generateKeyPairSync('ed25519')
  const path=process.env.fixture+'/'+role
  writeFileSync(path,privateKey.export({format:'pem',type:'pkcs8'}),{mode:0o600})
  writeFileSync(path+'.pub',publicKey.export({format:'pem',type:'spki'}))
}
NODE
export PLUGIN_NATIVE_PUBLIC_KEY PLUGIN_CATALOG_PUBLIC_KEY GITHUB_SHA
PLUGIN_NATIVE_PUBLIC_KEY=$(cat "$fixture/native.pub")
PLUGIN_CATALOG_PUBLIC_KEY=$(cat "$fixture/catalog.pub")
GITHUB_SHA=$(git rev-parse HEAD)
package="$fixture/${1##*/}"
cp "$1" "$package"
PLUGIN_SIGNING_KEY="$(cat "$fixture/native")" node --import tsx scripts/official-plugins/release.ts sign "$package" "$GITHUB_SHA"

run_step() { bash scripts/official-plugins/publish.sh "$@"; }
stage() {
  export RUNNER_TEMP="$fixture/$1"
  mkdir "$RUNNER_TEMP"
  run_step prepare
}
sign_catalog() { PLUGIN_SIGNING_KEY="$(cat "$fixture/catalog")" run_step sign; }
expect_failure() {
  if "$@"; then echo "Unexpected success: $1" >&2; exit 1; fi
}

snapshot() {
  export RUNNER_TEMP="$fixture/$1"
  mkdir "$RUNNER_TEMP"
  cp -R "$fixture/generated" "$RUNNER_TEMP/schemas"
}
node --import tsx scripts/official-plugins/cli.ts schemas "$fixture/generated"
tag=$(jq -er .schemaTag src/main/features/plugins/package/official/distribution.json)
snapshot uninitialized
expect_failure run_step verify-schemas
export BOOTSTRAP=false
expect_failure run_step schemas
[[ -z $(git -C "$fixture/remote" for-each-ref) ]]

export BOOTSTRAP=true
snapshot rejected
cat > "$fixture/remote/hooks/update" <<'STUB'
#!/usr/bin/env bash
[[ $1 != refs/tags/* ]]
STUB
chmod +x "$fixture/remote/hooks/update"
expect_failure run_step schemas
[[ -z $(git -C "$fixture/remote" for-each-ref) ]] || { echo 'Partial bootstrap' >&2; exit 1; }
rm "$fixture/remote/hooks/update"

snapshot initial
touch "$fixture/corrupt"
expect_failure run_step schemas
rm "$fixture/corrupt"
published=$(git -C "$fixture/remote" rev-parse --verify "refs/tags/$tag")
git -C "$fixture/remote" rev-parse --verify refs/heads/main >/dev/null
git -C "$fixture/remote" rev-parse --verify refs/heads/catalog >/dev/null
[[ -z $(git -C "$fixture/remote" ls-tree --name-only catalog) ]]
snapshot recovered
run_step schemas
export BOOTSTRAP=false
snapshot next-version
echo changed > "$RUNNER_TEMP/schemas/examples/github.json"
run_step verify-schemas
snapshot changed
echo ' ' >> "$RUNNER_TEMP/schemas/extension.schema.json"
expect_failure run_step schemas
expect_failure run_step verify-schemas
[[ $(git -C "$fixture/remote" rev-parse "refs/tags/$tag") == "$published" ]]
git -C "$fixture/remote" branch "$tag" main
snapshot shadow
expect_failure run_step verify-schemas
expect_failure run_step schemas
git -C "$fixture/remote" branch -D "$tag"
echo 'Atomic bootstrap, anonymous schema readback and immutable retry checks passed'

export ACTION=append BOOTSTRAP=true
stage first
run_step assets "$package"
sign_catalog
run_step push
first=$(git -C "$fixture/remote" rev-parse refs/heads/catalog)

export BOOTSTRAP=false
stage interrupted
echo tampered >> "$fixture/assets/${package##*/}"
expect_failure run_step assets "$package"
# A failed readback must leave discovery on the last verified snapshot.
[[ $(git -C "$fixture/remote" rev-parse refs/heads/catalog) == "$first" ]]
cp "$package" "$fixture/assets"
stage retry
run_step assets "$package"
expect_failure sign_catalog

export ACTION=renew
stage delayed
sign_catalog
delayed=$RUNNER_TEMP
export ACTION=revoke PLUGIN_ID=cherry.github VALUE
VALUE=$(sha256sum "$package" | cut -d" " -f1)
stage winner
sign_catalog
run_step push
winner=$(git -C "$fixture/remote" rev-parse refs/heads/catalog)
[[ $winner != "$first" ]]
export RUNNER_TEMP="$delayed"
expect_failure run_step push
[[ $(git -C "$fixture/remote" rev-parse refs/heads/catalog) == "$winner" ]]
echo 'Release, anonymous readback, retry and competing catalog checks passed'
