#!/usr/bin/env bash
set -euo pipefail

repo=CherryHQ/cherry-studio-plugins
work=${RUNNER_TEMP:?}
checkout="$work/distribution"
cli=(node --import tsx scripts/official-plugins/release.ts)

download() {
  curl -q --proto '=https' --fail --silent --show-error --max-time 90 --retry 2 --retry-all-errors --max-filesize "$3" -o "$2" "$1"
}

publish_npm() {
  local file=$1 metadata url status tag
  metadata=$("${cli[@]}" check "$file" "$GITHUB_SHA")
  url=$(jq -er .assetUrl <<<"$metadata")
  tag=$(jq -er .channel <<<"$metadata")
  status=$(curl -q --proto '=https' --silent --show-error --max-time 30 --head -o /dev/null --write-out '%{http_code}' "$url")
  case "$status" in
    200) download "$url" "$work/existing.tgz" "$(jq -er .tarballLength <<<"$metadata")"
         cmp "$file" "$work/existing.tgz" ;;
    404) npm publish "$file" --ignore-scripts --access public --provenance --tag "$tag" --registry=https://registry.npmjs.org ;;
    *) echo "Unexpected npm response: $status" >&2; exit 1 ;;
  esac
}

verify_npm() {
  local file=$1 metadata
  metadata=$("${cli[@]}" check "$file" "$GITHUB_SHA")
  mkdir "$work/readback"
  download "$(jq -er .assetUrl <<<"$metadata")" "$work/readback/package.tgz" "$(jq -er .tarballLength <<<"$metadata")"
  cmp "$file" "$work/readback/package.tgz"
}

prepare_catalog() {
  local revisions sequence
  git clone --quiet --single-branch --branch catalog --no-checkout "https://github.com/$repo.git" "$checkout"
  git -C "$checkout" read-tree HEAD
  # Each publication advances the signed sequence once. Count all reachable changes, including reverted ones.
  revisions=$(git -C "$checkout" rev-list --full-history --count HEAD -- catalog.json)
  if [[ ${BOOTSTRAP:-false} == true ]]; then
    [[ $ACTION == append && $revisions -le 1 ]] || exit 1
    if [[ $revisions == 0 ]]; then return; fi
  fi
  git -C "$checkout" show HEAD:catalog.json > "$work/previous.json"
  sequence=$("${cli[@]}" sequence "$work/previous.json")
  if [[ $sequence != "$revisions" ]]; then
    echo "Signed catalog sequence $sequence disagrees with $revisions catalog revisions" >&2
    exit 1
  fi
}

sign_catalog() {
  local previous="$work/previous.json"
  if [[ ${BOOTSTRAP:-false} == true && ! -f $previous ]]; then previous=-; fi
  set --
  case "$ACTION" in
    append) set -- "$work/readback/package.tgz" "$GITHUB_SHA" ;;
    revoke|floor) set -- "${PLUGIN_ID:?}" "${VALUE:?}" ;;
    renew) ;;
    *) exit 1 ;;
  esac
  "${cli[@]}" "$ACTION" "$previous" "$checkout/catalog.json" "$@"
}

push_catalog() {
  git -C "$checkout" add --force -- catalog.json
  if ! git -C "$checkout" diff --cached --quiet -- catalog.json; then
    # Replaying bootstrap can only verify the original publication.
    if [[ ${BOOTSTRAP:-false} == true && -f $work/previous.json ]]; then exit 1; fi
    git -C "$checkout" -c user.name='github-actions[bot]' -c user.email='41898282+github-actions[bot]@users.noreply.github.com' \
      commit -m "chore(plugins): $ACTION from $GITHUB_SHA"
  fi
  # A concurrent update rejects this fast-forward. Rebuild against the new checkpoint on retry.
  git -C "$checkout" -c credential.helper='!gh auth git-credential' push origin HEAD:refs/heads/catalog
  local commit
  commit=$(git -C "$checkout" rev-parse HEAD)
  download "https://raw.githubusercontent.com/$repo/$commit/catalog.json" "$work/published.json" 2097152
  cmp "$checkout/catalog.json" "$work/published.json"
}

case "$1" in
  npm) [[ $# == 2 ]] || exit 1; publish_npm "$2" ;;
  verify-npm) [[ $# == 2 ]] || exit 1; verify_npm "$2" ;;
  prepare) prepare_catalog ;;
  sign) sign_catalog ;;
  push) push_catalog ;;
  *) exit 1 ;;
esac
