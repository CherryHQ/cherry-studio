#!/usr/bin/env bash
set -euo pipefail

repo=CherryHQ/cherry-studio-plugins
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
  git clone --quiet "${depth[@]}" --branch catalog --no-checkout "https://github.com/$repo.git" "$checkout"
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
  assets) [[ $# == 2 ]] || exit 1; publish_assets "$2" ;;
  prepare) prepare_catalog ;;
  sign) sign_catalog ;;
  push) push_catalog ;;
  *) exit 1 ;;
esac
