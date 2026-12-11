latest_backport_target() {
  local refs releases
  refs="$(gh api --paginate --slurp "repos/$REPO/git/matching-refs/heads/release/v?per_page=100")" || return
  releases="$(gh api --paginate --slurp "repos/$REPO/releases?per_page=100")" || return

  printf '%s\n' "$refs" "$releases" | jq -rs '
    def minor_line:
      capture("^v(?<major>0|[1-9][0-9]*)\\.(?<minor>0|[1-9][0-9]*)$")
      | [(.major | tonumber), (.minor | tonumber)];

    def release_minor:
      capture("^v(?<major>0|[1-9][0-9]*)\\.(?<minor>0|[1-9][0-9]*)\\.(?<patch>0|[1-9][0-9]*)(?:-(?<pre>[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*))?$")
      | [(.major | tonumber), (.minor | tonumber)];

    [.[0][][]
      | select(.ref | test("^refs/heads/release/v(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)$"))
      | {branch: (.ref | ltrimstr("refs/heads/")), head: .object.sha}
      | . + {line: (.branch | ltrimstr("release/") | minor_line)}] as $branches
    | ([.[1][][] | select(.draft == false) | .tag_name | try release_minor catch empty] | max) as $published_minor
    | ($branches | max_by(.line)) as $latest
    | select($latest != null)
    | select($published_minor == null or $latest.line >= $published_minor)
    | [$latest.branch, $latest.head] | @tsv
  '
}

revalidate_backport_target() {
  local target
  target="$(latest_backport_target)" || return
  if [ "$target" != "$RELEASE_BRANCH"$'\t'"$RELEASE_HEAD" ]; then
    echo "The active release line or its head changed while preparing the backport" >&2
    return 1
  fi
}
