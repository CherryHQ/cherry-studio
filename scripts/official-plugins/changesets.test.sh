#!/usr/bin/env bash
set -euo pipefail

root=$PWD
fixture=$(mktemp -d)
trap 'rm -rf "$fixture"' EXIT
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1
export GIT_AUTHOR_NAME=test GIT_AUTHOR_EMAIL=test@example.org GIT_COMMITTER_NAME=test GIT_COMMITTER_EMAIL=test@example.org
loader=$(node -p "require('node:url').pathToFileURL(require.resolve('tsx')).href")
cd "$fixture"
git init -q -b main
mkdir -p .changeset packages/{public,internal} plugins/{first,second}/src
echo '{"name":"test","private":true}' >package.json
echo 'packages: ["plugins/*", "packages/*"]' >pnpm-workspace.yaml
echo '{"changelog":false,"baseBranch":"main"}' >.changeset/config.json
echo '{"name":"public","version":"1.0.0"}' >packages/public/package.json
echo '{"name":"internal","version":"1.0.0","private":true}' >packages/internal/package.json
echo '{"name":"plugin-a","version":"1.0.0","private":true}' >plugins/first/package.json
echo '{"name":"plugin-b","version":"1.0.0","private":true,"dependencies":{"plugin-a":"workspace:*"}}' >plugins/second/package.json
for dir in first second; do
  jq --arg id "cherry.$dir" '.name=$id | .version="1.0.0"' "$root/scripts/official-plugins/github.example.json" >"plugins/$dir/plugin.json"
  printf '# History\n\n## 1.0.0\n\n- Original\n' >"plugins/$dir/CHANGELOG.md"
  cp "plugins/$dir/CHANGELOG.md" "plugins/$dir/CHANGELOG.zh.md"
done
commit() { git add . && git commit -qm "$1"; }
check() { node "$root/scripts/release/check-changesets.mjs" --base HEAD; }
reject() {
  if check >log 2>&1; then echo "Expected error: $1" >&2; exit 1; fi
  grep -F "$1" log
  rm log
}
version() {
  "$root/node_modules/.bin/changeset" version
  node "$root/scripts/release/plugin-changesets.mjs"
}
expect_targets() {
  local actual
  actual=$(node --import "$loader" "$root/scripts/official-plugins/release.ts" targets)
  if [[ $actual != "$1" ]]; then echo "Expected $1, got $actual" >&2; exit 1; fi
}
note() {
  printf '%s\n' --- "'$1': $2" --- '' '<!--LANG:en-->' "Change $3" '<!--LANG:zh-CN-->' "变更 $3" '<!--LANG:END-->' >".changeset/$3.md"
}

commit baseline
touch plugins/first/src/example.test.ts plugins/first/README.md
check
touch plugins/first/src/entry.ts
reject 'Add a bilingual plugin changeset for plugin-a'
note plugin-a patch first
check
commit source
expect_targets '[]'
echo edited >plugins/first/src/entry.ts
reject 'Add a bilingual plugin changeset for plugin-a'
printf '%s\n' --- "'plugin-a': minor" --- '' 'No translation' >.changeset/second.md
reject 'bilingual'
printf '%s\n' --- "'plugin-a': minor" "'public': patch" --- '' 'Mixed release' >.changeset/second.md
reject 'only plugin releases'
note plugin-a minor second
touch packages/internal/code.js packages/public/code.js
note internal patch private
reject 'private package'
rm .changeset/private.md
printf '%s\n' --- "'public': patch" --- '' 'Regular release' >.changeset/public.md
check
commit more
version
test ! -e .changeset/public.md
test ! -e .changeset/first.md
test ! -e .changeset/second.md
jq -e '.version == "1.0.1"' packages/public/package.json
git diff --exit-code -- plugins/second packages/internal
jq -e '.version == "1.1.0"' plugins/first/package.json
for history in plugins/first/CHANGELOG{,.zh}.md; do grep -Fx '## 1.1.0' "$history"; done
grep -Fx -- '- Change first' plugins/first/CHANGELOG.md
grep -Fx -- '- 变更 second' plugins/first/CHANGELOG.zh.md
commit version
expect_targets '["cherry.first"]'
jq '.version="1.2.0"' plugins/first/package.json >bad
mv bad plugins/first/package.json
reject 'private workspace at plugin.json version'
git restore plugins/first/package.json

touch plugins/{first,second}/src/another.ts
note plugin-a patch third
note plugin-b major fourth
check
commit next
version
commit both
expect_targets '["cherry.first","cherry.second"]'
echo 'Changeset policy, release versions, histories and merged targets passed'
