#!/usr/bin/env bash
set -euo pipefail

distribution=src/main/features/plugins/package/official/distribution.json
repo=$(jq -er .repository "$distribution")
schema_tag=$(jq -er .schemaTag "$distribution")
[[ $repo =~ ^[a-zA-Z0-9-]+/[a-zA-Z0-9._-]+$ && $schema_tag =~ ^schema-v[0-9]+\.[0-9]+\.[0-9]+$ ]] || exit 1
work=${RUNNER_TEMP:?}
checkout="$work/distribution"
cli=(node --import tsx scripts/official-plugins/release.ts)

# Only public HTTPS downloads, with at most one redirect to the GitHub asset origin.
download() {
  local source=$1 output=$2 limit=$3 redirect
  local options=(-q --proto '=https' --fail --silent --show-error --max-time 90 --retry 2 --max-filesize "$limit" -o "$output")
  redirect=$(curl "${options[@]}" --write-out '%{redirect_url}' "$source")
  if [[ -n $redirect ]]; then
    [[ $redirect == https://release-assets.githubusercontent.com/* ]] || exit 1
    curl "${options[@]}" "$redirect"
  fi
}

schema_files=(extension.schema.json plugin.schema.json catalog.schema.json)
examples=(examples/minimal.json examples/github.json)
remote="https://github.com/$repo.git"
schema_base="https://raw.githubusercontent.com/$repo/$schema_tag"

verify_schemas() {
  local file source
  local output
  output=$(mktemp -d "$work/schema-readback.XXXXXX")
  for file in "$@"; do
    source="$work/schemas/$file"
    download "$schema_base/$file" "$output/${file##*/}" "$(wc -c < "$source" | tr -d ' ')"
    cmp "$source" "$output/${file##*/}"
    sha256sum "$output/${file##*/}"
  done
}

# The live GitHub example can change between plugin versions without changing the published contracts.
require_schemas() {
  local refs
  refs=$(git ls-remote --refs "$remote" "refs/tags/$schema_tag" "refs/heads/$schema_tag" | cut -f2)
  [[ $refs == "refs/tags/$schema_tag" ]] || { echo "Missing or ambiguous schema tag: $schema_tag" >&2; exit 1; }
  verify_schemas "${schema_files[@]}"
}

# Use a fresh index. Never check out files from the distribution repository in a credentialed job.
publish_schemas() {
  local snapshot="$work/schema-snapshot" tag="refs/tags/$schema_tag" refs tree commit file seed
  local updates=() leases=(--force-with-lease="$tag:")
  refs=$(git ls-remote --refs "$remote" | cut -f2)
  if grep -Fqx "refs/heads/$schema_tag" <<<"$refs"; then
    echo "A branch shadows $schema_tag" >&2
    exit 1
  fi
  git init -q -b main "$snapshot"
  git -C "$snapshot" config user.name 'github-actions[bot]'
  git -C "$snapshot" config user.email '41898282+github-actions[bot]@users.noreply.github.com'
  if [[ -z $refs ]]; then
    [[ ${BOOTSTRAP:-false} == true ]] || { echo 'Empty distribution requires explicit bootstrap' >&2; exit 1; }
    seed=$(git -C "$snapshot" commit-tree "$(git -C "$snapshot" write-tree)" -m 'chore(plugins): initialize distribution')
    updates+=("$seed:refs/heads/main" "$seed:refs/heads/catalog")
    leases+=(--force-with-lease=refs/heads/main: --force-with-lease=refs/heads/catalog:)
  else
    for file in main catalog; do
      grep -Fqx "refs/heads/$file" <<<"$refs" || { echo "Missing $file branch" >&2; exit 1; }
    done
  fi

  for file in "${schema_files[@]}"; do
    jq -e --arg url "$schema_base/$file" '.["$id"] == $url' "$work/schemas/$file" >/dev/null
  done
  for file in "${examples[@]}"; do
    jq -e --arg url "$schema_base/extension.schema.json" '.extensions["com.cherryai.studio"]["$schema"] == $url' "$work/schemas/$file" >/dev/null
  done
  mkdir "$snapshot/examples"
  for file in "${schema_files[@]}" "${examples[@]}"; do
    [[ -f $work/schemas/$file && ! -L $work/schemas/$file ]] || exit 1
    cp "$work/schemas/$file" "$snapshot/$file"
  done
  git -C "$snapshot" add --force --chmod=-x -- "${schema_files[@]}" "${examples[@]}"
  tree=$(git -C "$snapshot" write-tree)
  if grep -Fqx "$tag" <<<"$refs"; then
    git -C "$snapshot" fetch -q --depth=1 --no-tags "$remote" "$tag"
    [[ $(git -C "$snapshot" rev-parse 'FETCH_HEAD^{tree}') == "$tree" ]] || {
      echo "Published $schema_tag differs. Bump the schema version." >&2
      exit 1
    }
  else
    commit=$(git -C "$snapshot" commit-tree "$tree" -m "chore(plugins): $schema_tag from $GITHUB_SHA")
    updates+=("$commit:$tag")
    git -C "$snapshot" -c credential.helper='!gh auth git-credential' push --atomic "${leases[@]}" \
      "$remote" "${updates[@]}"
  fi
  verify_schemas "${schema_files[@]}" "${examples[@]}"
}

publish_assets() {
  local file=$1 metadata tag url draft asset
  metadata=$("${cli[@]}" check "$file" "$GITHUB_SHA")
  tag=$(jq -er .tag <<<"$metadata")
  url=$(jq -er .assetUrl <<<"$metadata")
  [[ $url == "https://github.com/$repo/releases/download/$tag/$(basename "$file")" ]] || exit 1
  if ! draft=$(gh release view "$tag" -R "$repo" --json isDraft --jq .isDraft); then
    gh release create "$tag" "$file" "$file.jws" -R "$repo" --draft --latest=false \
      --title "$tag" --notes "CherryHQ/cherry-studio@$GITHUB_SHA"
    draft=true
  fi
  # Retry an interrupted publication only if all remote bytes match. Never replace assets.
  if [[ $draft == true ]]; then
    mkdir "$work/draft"
    for asset in "$file" "$file.jws"; do
      gh release download "$tag" -R "$repo" --pattern "$(basename "$asset")" --dir "$work/draft"
      cmp "$asset" "$work/draft/$(basename "$asset")"
    done
    gh release edit "$tag" -R "$repo" --draft=false --latest=false
  fi
  mkdir "$work/readback"
  for asset in "$file" "$file.jws"; do
    local path="$work/readback/${asset##*/}"
    download "${url%/*}/${asset##*/}" "$path" "$(wc -c < "$asset" | tr -d ' ')"
    cmp "$asset" "$path"
  done
}

prepare_catalog() {
  local depth=(--single-branch --depth 1)
  if [[ ${BOOTSTRAP:-false} == true ]]; then depth=(--single-branch); fi
  git clone --quiet "${depth[@]}" --branch catalog --no-checkout "$remote" "$checkout"
  git -C "$checkout" read-tree HEAD
  if [[ ${BOOTSTRAP:-false} == true ]]; then
    local last
    last=$(git -C "$checkout" log -1 --format=%H -- catalog.json)
    [[ $ACTION == append && -z $last ]] || exit 1
  else
    git -C "$checkout" show HEAD:catalog.json > "$work/previous.json"
  fi
}

sign_catalog() {
  local previous="$work/previous.json"
  if [[ ${BOOTSTRAP:-false} == true ]]; then previous=-; fi
  set --
  case "$ACTION" in
    append) set -- "$work/readback/"*.cherry "$GITHUB_SHA" ;;
    revoke|floor) set -- "${PLUGIN_ID:?}" "${VALUE:?}" ;;
    renew) ;;
    *) exit 1 ;;
  esac
  "${cli[@]}" "$ACTION" "$previous" "$checkout/catalog.json" "$@"
}

push_catalog() {
  git -C "$checkout" add --force -- catalog.json
  git -C "$checkout" -c user.name='github-actions[bot]' -c user.email='41898282+github-actions[bot]@users.noreply.github.com' \
    commit -m "chore(plugins): $ACTION from $GITHUB_SHA"
  # A concurrent update rejects this fast-forward. Rebuild against the new checkpoint on retry.
  git -C "$checkout" -c credential.helper='!gh auth git-credential' push origin HEAD:refs/heads/catalog
  local commit
  commit=$(git -C "$checkout" rev-parse HEAD)
  download "https://raw.githubusercontent.com/$repo/$commit/catalog.json" "$work/published.json" 2097152
  cmp "$checkout/catalog.json" "$work/published.json"
}

case "$1" in
  schemas) publish_schemas ;;
  verify-schemas) require_schemas ;;
  assets) [[ $# == 2 ]] || exit 1; publish_assets "$2" ;;
  prepare) prepare_catalog ;;
  sign) sign_catalog ;;
  push) push_catalog ;;
  *) exit 1 ;;
esac
