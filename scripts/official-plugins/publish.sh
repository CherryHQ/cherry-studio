#!/usr/bin/env bash
set -euo pipefail

distribution=packages/agent-plugin-format/src/distribution.json
repo=$(jq -er .repository "$distribution")
schema_tag=$(jq -er .schemaTag "$distribution")
[[ $repo =~ ^[a-zA-Z0-9-]+/[a-zA-Z0-9._-]+$ && $schema_tag =~ ^schema-v[0-9]+\.[0-9]+\.[0-9]+$ ]] || exit 1
work=${RUNNER_TEMP:?}
checkout="$work/distribution"
cli=(node --import tsx scripts/official-plugins/release.ts)
source_sha=${PLUGIN_SOURCE_SHA:-${GITHUB_SHA:-}}

release_source() {
  local sha=$GITHUB_SHA project=$GITHUB_REPOSITORY ancestor pulls matches
  if [[ ${BOOTSTRAP:-false} == true ]]; then echo "$sha"; return; fi
  if [[ $GITHUB_EVENT_NAME == workflow_dispatch ]]; then
    sha=${VALUE:?Expected the original version merge SHA}
    [[ $sha =~ ^[0-9a-f]{40}$ ]] || { echo 'Expected a full merge SHA' >&2; exit 1; }
    ancestor=$(gh api --jq '.merge_base_commit.sha' "repos/$project/compare/$sha...$GITHUB_SHA?per_page=1")
    [[ $ancestor == "$sha" ]] || { echo 'Release commit is outside main' >&2; exit 1; }
  fi
  pulls=$(gh api --paginate --slurp "repos/$project/commits/$sha/pulls?per_page=100")
  matches=$(jq -r --arg sha "$sha" --arg project "$project" '
    [.[][] | select(.merged_at and .merge_commit_sha == $sha and
      .base.repo.full_name == $project and .base.ref == "main" and
      .head.repo.full_name == $project and .head.ref == "changeset-release/main")] | length' <<< "$pulls")
  if [[ $matches == 1 ]]; then
    echo "$sha"
  elif [[ $GITHUB_EVENT_NAME == push && $matches == 0 ]]; then
    echo 'Skipping a push outside the Changesets version PR' >&2
  else
    echo 'Expected exactly one merged Changesets version PR' >&2
    exit 1
  fi
}

download() {
  curl -q --proto '=https' --fail --silent --show-error --max-time 90 --retry 2 --retry-all-errors --retry-max-time 300 --max-filesize "$3" -o "$2" "$1"
}

schema_files=(extension.schema.json plugin.schema.json catalog.schema.json)
examples=(examples/minimal.json examples/github.json)
remote="https://github.com/$repo.git"
schema_ref="refs/tags/$schema_tag"
schema_base="https://raw.githubusercontent.com/$repo/$schema_ref"

reproduce_schemas() {
  local file
  pnpm plugin:schemas "$work/rebuilt"
  diff -ru "$work/schemas" "$work/rebuilt"
  for file in "${examples[@]}"; do
    pnpm plugin:validate "$work/schemas/$file"
  done
}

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

# Examples may change between releases. Reuse a tag only after checking its three public contracts.
check_schemas() {
  local refs
  refs=$(git ls-remote --refs "$remote" "$schema_ref" "refs/heads/$schema_tag" | cut -f2)
  if [[ -z $refs && $1 == schema-state ]]; then
    echo missing
    return
  fi
  [[ $refs == "$schema_ref" ]] || { echo "Missing or ambiguous schema tag: $schema_tag" >&2; exit 1; }
  verify_schemas "${schema_files[@]}" >&2
  echo verified
}

# Use a fresh index. Never check out files from the distribution repository in a credentialed job.
publish_schemas() {
  local snapshot="$work/schema-snapshot" refs tree commit file seed
  local updates=() leases=(--force-with-lease="$schema_ref:")
  refs=$(git ls-remote --refs "$remote" | cut -f2)
  if grep -Fqx "refs/heads/$schema_tag" <<<"$refs"; then
    echo "A branch shadows $schema_tag" >&2
    exit 1
  fi
  # An interrupted bootstrap may retry its readback, but cannot add tags to an initialized repository.
  if [[ -n $refs && ${BOOTSTRAP:-false} == true ]] && ! grep -Fqx "$schema_ref" <<<"$refs"; then
    echo 'Distribution already initialized. Schema tags are published from main.' >&2
    exit 1
  fi
  # Negotiate the remote object format even during bootstrap of an empty repository.
  git clone -q --no-checkout --no-tags --depth=1 "$remote" "$snapshot"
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
  if grep -Fqx "$schema_ref" <<<"$refs"; then
    git -C "$snapshot" fetch -q --depth=1 --no-tags "$remote" "$schema_ref"
    [[ $(git -C "$snapshot" rev-parse 'FETCH_HEAD^{tree}') == "$tree" ]] || {
      echo "Published $schema_tag differs. Bump the schema version." >&2
      exit 1
    }
  else
    commit=$(git -C "$snapshot" commit-tree "$tree" -m "chore(plugins): $schema_tag from $GITHUB_SHA")
    updates+=("$commit:$schema_ref")
    git -C "$snapshot" -c credential.helper='!gh auth git-credential' push --atomic "${leases[@]}" \
      "$remote" "${updates[@]}"
  fi
  verify_schemas "${schema_files[@]}" "${examples[@]}"
}

publish_npm() {
  local operation=$1 file=$2 metadata url status tag
  : "${PLUGIN_ID:?Expected an official plugin ID}"
  metadata=$("${cli[@]}" check "$file" "$source_sha")
  url=$(jq -er .assetUrl <<<"$metadata")
  tag=$(jq -er .channel <<<"$metadata")
  status=$(curl -q --proto '=https' --silent --show-error --max-time 30 --head -o /dev/null --write-out '%{http_code}' "$url")
  case "$status" in
    200) download "$url" "$work/existing.tgz" "$(jq -er .tarballLength <<<"$metadata")"
         cmp "$file" "$work/existing.tgz" ;;
    404) [[ $operation == npm ]] || { echo 'Recovery requires an existing npm archive' >&2; exit 1; }
         npm publish "$file" --ignore-scripts --access public --provenance --tag "$tag" --registry=https://registry.npmjs.org ;;
    *) echo "Unexpected npm response: $status" >&2; exit 1 ;;
  esac
}

prepare_catalog() {
  local revisions sequence
  git clone --quiet --single-branch --branch catalog --no-checkout "$remote" "$checkout"
  git -C "$checkout" read-tree HEAD
  # Each publication advances the signed sequence once. Count all reachable changes, including reverted ones.
  revisions=$(git -C "$checkout" rev-list --full-history --count HEAD -- catalog.json)
  if [[ ${BOOTSTRAP:-false} == true ]]; then
    [[ $ACTION == append && $revisions -le 1 ]] || exit 1
    if [[ $revisions == 0 ]]; then return; fi
  elif [[ $revisions == 0 ]]; then
    echo 'Use the bootstrap operation for the first catalog publication' >&2
    exit 1
  fi
  git -C "$checkout" show HEAD:catalog.json > "$work/previous.json"
  if git -C "$checkout" cat-file -e HEAD:approvals.json 2>/dev/null; then
    git -C "$checkout" show HEAD:approvals.json > "$work/previous-approvals.json"
  fi
  sequence=$("${cli[@]}" sequence "$work/previous.json")
  if [[ $sequence != "$revisions" ]]; then
    echo "Signed catalog sequence $sequence disagrees with $revisions catalog revisions" >&2
    exit 1
  fi
}

sign_catalog() {
  local previous="$work/previous.json" prior="$work/previous-approvals.json"
  [[ -z ${PLUGIN_APPROVALS:-} || $ACTION == renew ]] || exit 1
  if [[ ${BOOTSTRAP:-false} == true && ! -f $previous ]]; then previous=-; fi
  set --
  case "$ACTION" in
    append)
      if [[ -n ${PLUGINS:-} && ${PLUGINS:-} != '[]' ]]; then
        while IFS= read -r id; do
          set -- "$@" "$work/package/$id/package.tgz" "$source_sha"
        done < <(jq -er '.[]' <<<"$PLUGINS")
      else
        set -- "$work/package/${PLUGIN_ID:?}/package.tgz" "$source_sha"
      fi
      ;;
    revoke|floor) set -- "${PLUGIN_ID:?}" "${VALUE:?}" ;;
    renew) ;;
    *) exit 1 ;;
  esac
  "${cli[@]}" "$ACTION" "$previous" "$checkout/catalog.json" "$@"
  if [[ -f $previous ]] && cmp -s "$previous" "$checkout/catalog.json"; then
    if [[ -f $prior ]]; then cp "$prior" "$checkout/approvals.json"; fi
    return
  fi
  set --
  if [[ -f $prior ]]; then set -- "$previous" "$prior"; fi
  "${cli[@]}" approvals "$checkout/catalog.json" "$checkout/approvals.json" "$@"
}

push_catalog() {
  git -C "$checkout" add --force -- catalog.json
  if [[ -f $checkout/approvals.json ]]; then git -C "$checkout" add --force -- approvals.json; fi
  if ! git -C "$checkout" diff --cached --quiet -- catalog.json approvals.json; then
    # Replaying bootstrap can only verify the original publication.
    if [[ ${BOOTSTRAP:-false} == true && -f $work/previous.json ]]; then exit 1; fi
    git -C "$checkout" -c user.name='github-actions[bot]' -c user.email='41898282+github-actions[bot]@users.noreply.github.com' \
      commit -m "chore(plugins): $ACTION from $source_sha"
  fi
  # A concurrent update rejects this fast-forward. Rebuild against the new checkpoint on retry.
  git -C "$checkout" -c credential.helper='!gh auth git-credential' push origin HEAD:refs/heads/catalog
  local commit
  commit=$(git -C "$checkout" rev-parse HEAD)
  download "https://raw.githubusercontent.com/$repo/$commit/catalog.json" "$work/published.json" 2097152
  cmp "$checkout/catalog.json" "$work/published.json"
  if [[ -f $checkout/approvals.json ]]; then
    download "https://raw.githubusercontent.com/$repo/$commit/approvals.json" "$work/published-approvals.json" 2097152
    cmp "$checkout/approvals.json" "$work/published-approvals.json"
  fi
}

case "$1" in
  source) release_source ;;
  reproduce-schemas) reproduce_schemas ;;
  schemas) publish_schemas ;;
  npm|verify-npm) [[ $# == 2 ]] || exit 1; publish_npm "$@" ;;
  verify-schemas|schema-state) check_schemas "$1" ;;
  prepare) prepare_catalog ;;
  sign) sign_catalog ;;
  push) push_catalog ;;
  *) exit 1 ;;
esac
