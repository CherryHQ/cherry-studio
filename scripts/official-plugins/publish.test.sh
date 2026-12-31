#!/usr/bin/env bash
# Use the real CLI, a local Git remote and simulated npm publish and anonymous download endpoints.
set -euo pipefail

fixture=$(mktemp -d)
export fixture
trap 'rm -rf "$fixture"' EXIT
export GIT_CONFIG_GLOBAL="$fixture/config" GIT_CONFIG_NOSYSTEM=1 GIT_ALLOW_PROTOCOL=file
export GIT_AUTHOR_NAME=test GIT_AUTHOR_EMAIL=test@example.org GIT_COMMITTER_NAME=test GIT_COMMITTER_EMAIL=test@example.org
git init -q --bare --object-format=sha256 -b main "$fixture/remote"
git config --file "$fixture/config" url."$fixture/remote".insteadOf https://github.com/CherryHQ/cherry-studio-plugins.git
mkdir "$fixture/bin"
cat > "$fixture/bin/npm" <<'STUB'
#!/usr/bin/env bash
set -eu
case "$1" in
  publish)
    test ! -e "$fixture/reject-publish"
    test ! -e "$fixture/registry.tgz"
    cp "$2" "$fixture/registry.tgz" ;;
  *) exit 1 ;;
esac
STUB
cat > "$fixture/bin/curl" <<'STUB'
#!/usr/bin/env bash
set -eu
while [[ $1 != -o ]]; do shift; done
url=${!#}
case "$url" in
  https://raw.githubusercontent.com/*/catalog.json)
    if [[ -f $fixture/unavailable ]]; then exit 22; fi
    git -C "$fixture/remote" show "$(basename "$(dirname "$url")"):catalog.json" > "$2" ;;
  https://raw.githubusercontent.com/CherryHQ/cherry-studio-plugins/*)
    if [[ -f $fixture/unavailable ]]; then exit 22; fi
    resource=${url#https://raw.githubusercontent.com/CherryHQ/cherry-studio-plugins/}
    ref=${resource%%/*}
    if [[ $resource == refs/tags/* ]]; then
      resource=${resource#refs/tags/}
      ref="refs/tags/${resource%%/*}"
    elif git -C "$fixture/remote" show-ref --verify --quiet "refs/heads/$ref"; then
      ref="refs/heads/$ref"
    fi
    git -C "$fixture/remote" show "$ref:${resource#*/}" > "$2"
    if [[ -f $fixture/corrupt && $resource == */examples/github.json ]]; then echo broken >> "$2"; fi
    ;;
  https://registry.npmjs.org/@cherrystudio/official-*/-/*.tgz)
    if [[ $2 == /dev/null ]]; then
      if [[ -f $fixture/registry.tgz ]]; then echo 200; else echo 404; fi
    else
      test ! -e "$fixture/propagating"
      cp "$fixture/registry.tgz" "$2"
    fi ;;
  *) exit 1 ;;
esac
STUB
chmod +x "$fixture/bin/"*
export PATH="$fixture/bin:$PATH"
unset GH_TOKEN GITHUB_TOKEN PLUGIN_APPROVALS
node <<'NODE'
const {generateKeyPairSync}=require('node:crypto')
const {writeFileSync}=require('node:fs')
{
  const {publicKey,privateKey}=generateKeyPairSync('ed25519')
  const path=process.env.fixture+'/catalog'
  writeFileSync(path,privateKey.export({format:'pem',type:'pkcs8'}),{mode:0o600})
  writeFileSync(path+'.pub',publicKey.export({format:'pem',type:'spki'}))
}
NODE
export PLUGIN_CATALOG_PUBLIC_KEY GITHUB_SHA PLUGIN_ID
: "${PLUGIN_ID:?Set PLUGIN_ID to the selected manifest name}"
PLUGIN_CATALOG_PUBLIC_KEY=$(cat "$fixture/catalog.pub")
GITHUB_SHA=$(git rev-parse HEAD)
package="$fixture/${1##*/}"
cp "$1" "$package"
run_step() { bash scripts/official-plugins/publish.sh "$@"; }
stage() {
  export RUNNER_TEMP="$fixture/$1"
  mkdir -p "$RUNNER_TEMP/package/$PLUGIN_ID"
  cp "$package" "$RUNNER_TEMP/package/$PLUGIN_ID/package.tgz"
  run_step prepare
}
sign_catalog() { PLUGIN_SIGNING_KEY="$(cat "$fixture/catalog")" run_step sign; }
expect_failure() {
  if "$@"; then echo "Unexpected success: $1" >&2; exit 1; fi
}

cat > "$fixture/bin/gh" <<'STUB'
#!/usr/bin/env bash
set -eu
case "${!#}" in
  "repos/$GITHUB_REPOSITORY/commits/$merge/pulls?per_page=100") cat "$fixture/pulls" ;;
  "repos/$GITHUB_REPOSITORY/compare/$merge...$GITHUB_SHA?per_page=1") echo "$ancestor" ;;
  *) exit 1 ;;
esac
STUB
chmod +x "$fixture/bin/gh"
export RUNNER_TEMP=$fixture GITHUB_REPOSITORY=CherryHQ/cherry-studio GITHUB_EVENT_NAME=push BOOTSTRAP=false
export merge=$GITHUB_SHA ancestor=$GITHUB_SHA
pr=$(jq -cn '{merged_at:"2026-12-31T05:19:31Z",merge_commit_sha:env.merge,
  base:{ref:"main",repo:{full_name:env.GITHUB_REPOSITORY}},
  head:{ref:"changeset-release/main",repo:{full_name:env.GITHUB_REPOSITORY}}}')
echo "[[],[$pr]]" > "$fixture/pulls"
test "$(run_step source)" = "$merge"
export GITHUB_SHA=1111111111111111111111111111111111111111 GITHUB_EVENT_NAME=workflow_dispatch VALUE=$merge
test "$(run_step source)" = "$merge"
test "$(BOOTSTRAP=true run_step source)" = "$GITHUB_SHA"
ancestor=$GITHUB_SHA expect_failure run_step source
VALUE=main expect_failure run_step source
for change in '.merged_at=null' '.merge_commit_sha="other"' '.base.ref="release"' '.head.ref="feature"' \
    '.head.repo.full_name="fork/cherry-studio"' '.base.repo.full_name="fork/cherry-studio"'; do
  jq -c "[[. | $change]]" <<<"$pr" > "$fixture/pulls"
  expect_failure run_step source
  skipped=$(GITHUB_EVENT_NAME=push GITHUB_SHA=$merge run_step source)
  test -z "$skipped"
done
echo "[[$pr,$pr]]" > "$fixture/pulls"
expect_failure run_step source
rm "$fixture/pulls"
expect_failure run_step source
export GITHUB_SHA=$merge
unset GITHUB_EVENT_NAME VALUE
echo 'Only the merged version PR on main selects a release source'

snapshot() {
  export RUNNER_TEMP="$fixture/$1"
  mkdir "$RUNNER_TEMP"
  cp -R "$fixture/generated" "$RUNNER_TEMP/schemas"
}
node --import tsx scripts/official-plugins/cli.ts schemas "$fixture/generated"
tag=$(jq -er .schemaTag packages/agent-plugin-format/src/distribution.json)
snapshot uninitialized
expect_failure run_step verify-schemas
export BOOTSTRAP=false
expect_failure run_step schemas
test -z "$(git -C "$fixture/remote" for-each-ref)"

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
test -z "$(git -C "$fixture/remote" ls-tree --name-only catalog)"
snapshot recovered
run_step schemas

# A reviewed bump creates only a tag. Until then, recovery must still fail on the missing contract.
git -C "$fixture/remote" update-ref -d "refs/tags/$tag" "$published"
git -C "$fixture/remote" update-ref refs/heads/main "$published"
branches=$(git -C "$fixture/remote" show-ref --heads)
export BOOTSTRAP=false
snapshot provisioned
mv "$fixture/remote" "$fixture/offline"
expect_failure run_step schema-state
mv "$fixture/offline" "$fixture/remote"
git -C "$fixture/remote" branch "$tag" main
expect_failure run_step schema-state
git -C "$fixture/remote" branch -D "$tag"
expect_failure run_step verify-schemas
test "$(run_step schema-state)" = missing
BOOTSTRAP=true expect_failure run_step schemas
test -z "$(git -C "$fixture/remote" tag)"
run_step schemas
test "$(git -C "$fixture/remote" show-ref --heads)" = "$branches"
published=$(git -C "$fixture/remote" rev-parse --verify "refs/tags/$tag")
snapshot next-version
echo changed > "$RUNNER_TEMP/schemas/examples/github.json"
touch "$fixture/unavailable"
expect_failure run_step schema-state
rm "$fixture/unavailable"
run_step verify-schemas
test "$(run_step schema-state)" = verified
test "$(git -C "$fixture/remote" rev-parse "refs/tags/$tag")" = "$published"
snapshot changed
echo ' ' >> "$RUNNER_TEMP/schemas/extension.schema.json"
expect_failure run_step schemas
expect_failure run_step verify-schemas
expect_failure run_step schema-state
test "$(git -C "$fixture/remote" rev-parse "refs/tags/$tag")" = "$published"
git -C "$fixture/remote" branch "$tag" main
# Consumers follow the URL already published in the manifest, without a new publisher preflight.
schema_url=$(jq -er '.extensions["com.cherryai.studio"]["$schema"]' "$fixture/generated/examples/github.json")
curl -o "$fixture/extension.json" "$schema_url"
cmp "$fixture/extension.json" "$fixture/generated/extension.schema.json"
snapshot shadow
expect_failure run_step verify-schemas
expect_failure run_step schema-state
expect_failure run_step schemas
git -C "$fixture/remote" branch -D "$tag"
echo 'Atomic bootstrap, anonymous schema readback and immutable retry checks passed'

export ACTION=append BOOTSTRAP=false
expect_failure stage missing-bootstrap
export BOOTSTRAP=true
stage first
expect_failure run_step verify-npm "$package"
test ! -e "$fixture/registry.tgz"
expect_failure env PLUGIN_ID=cherry.unknown bash scripts/official-plugins/publish.sh npm "$package"
touch "$fixture/reject-publish"
expect_failure run_step npm "$package"
test ! -e "$fixture/registry.tgz"
test ! -e "$RUNNER_TEMP/distribution/catalog.json"
rm "$fixture/reject-publish"
touch "$fixture/propagating"
run_step npm "$package"
sign_catalog
rm "$fixture/propagating"
touch "$fixture/unavailable"
expect_failure run_step push
rm "$fixture/unavailable"
first=$(git -C "$fixture/remote" rev-parse refs/heads/catalog)
git -C "$fixture/remote" cat-file -e "$first:approvals.json"

stage bootstrap-retry
run_step npm "$package"
sign_catalog
run_step push
test "$(git -C "$fixture/remote" rev-parse refs/heads/catalog)" = "$first"
cmp "$RUNNER_TEMP/published.json" "$RUNNER_TEMP/previous.json"
cmp "$RUNNER_TEMP/published-approvals.json" "$RUNNER_TEMP/previous-approvals.json"

export BOOTSTRAP=false
stage interrupted
echo tampered >> "$fixture/registry.tgz"
expect_failure run_step npm "$package"
expect_failure run_step verify-npm "$package"
# A conflicting archive must leave discovery on the last verified snapshot.
test "$(git -C "$fixture/remote" rev-parse refs/heads/catalog)" = "$first"
cp "$fixture/package.tgz" "$fixture/registry.tgz"
stage retry
run_step npm "$package"
export PLUGIN_SOURCE_SHA=$merge GITHUB_SHA=1111111111111111111111111111111111111111
run_step verify-npm "$package"
sign_catalog
run_step push
export GITHUB_SHA=$merge
unset PLUGIN_SOURCE_SHA
test "$(git -C "$fixture/remote" rev-parse refs/heads/catalog)" = "$first"
cmp "$RUNNER_TEMP/published.json" "$RUNNER_TEMP/previous.json"
cmp "$RUNNER_TEMP/published-approvals.json" "$RUNNER_TEMP/previous-approvals.json"

export ACTION=renew
stage delayed
sign_catalog
delayed=$RUNNER_TEMP
export ACTION=revoke VALUE
VALUE="sha512-$(openssl dgst -sha512 -binary "$package" | openssl base64 -A)"
stage winner
sign_catalog
touch "$fixture/unavailable"
expect_failure run_step push
rm "$fixture/unavailable"
winner=$(git -C "$fixture/remote" rev-parse refs/heads/catalog)
test "$winner" != "$first"
stage revoke-retry
sign_catalog
run_step push
cmp "$RUNNER_TEMP/published.json" "$RUNNER_TEMP/previous.json"
cmp "$RUNNER_TEMP/published-approvals.json" "$RUNNER_TEMP/previous-approvals.json"
test "$(git -C "$fixture/remote" rev-parse refs/heads/catalog)" = "$winner"
export RUNNER_TEMP="$delayed"
expect_failure run_step push
test "$(git -C "$fixture/remote" rev-parse refs/heads/catalog)" = "$winner"
echo 'Release, anonymous readback, retry and competing catalog checks passed'

# A revert followed by an unrelated commit must not launder a revoked digest through renewal.
remote_git() { git -C "$fixture/remote" "$@"; }
export ACTION=renew
stage after-revocation
sign_catalog
revert=$(remote_git commit-tree "$first^{tree}" -p "$winner" -m revert)
tip=$(remote_git commit-tree "$first^{tree}" -p "$revert" -m unrelated)
remote_git update-ref refs/heads/catalog "$tip" "$winner"
expect_failure stage rolled-back

# A merge can keep the empty parent's tree while the other parent contains a signed catalog.
root=$(remote_git rev-parse "$first^")
empty=$(remote_git commit-tree "$root^{tree}" -p "$root" -m empty)
merge=$(remote_git commit-tree "$root^{tree}" -p "$empty" -p "$tip" -m merge)
remote_git update-ref refs/heads/catalog "$merge" "$tip"
export ACTION=append BOOTSTRAP=true
expect_failure stage hidden-history
echo 'Catalog rollback and hidden merge history rejected'
