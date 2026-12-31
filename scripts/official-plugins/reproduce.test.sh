#!/usr/bin/env bash
# Exercise dispatch from a workspace where neither directory nor npm name matches the manifest.
set -euo pipefail
fixture=$(mktemp -d)
trap 'rm -rf "$fixture"' EXIT
root=$PWD
loader=$(node -p "require('node:url').pathToFileURL(require.resolve('tsx')).href")
node --import tsx scripts/official-plugins/cli.ts schemas "$fixture/schemas"
cd "$fixture"
mkdir -p plugins/{first,second} bin
echo '{"scripts":{"build":"touch parent-build"}}' > package.json
for tool in npm pnpm; do
  printf '#!/bin/sh\nexit 1\n' > "bin/$tool"
  chmod +x "bin/$tool"
done
export PATH="$fixture/bin:$PATH"
cp schemas/examples/github.json plugins/first/plugin.json
cp schemas/examples/minimal.json plugins/second/plugin.json
echo '{"name":"independent-tool","scripts":{"prebuild":"exit 1","build":"bash emit.sh","postbuild":"exit 1"}}' > plugins/second/package.json
cat > plugins/second/emit.sh <<'BUILD'
set -eu
out=$CHERRY_PLUGIN_OUT_DIR
echo "$out" >> runs
mkdir -p "$out/com.cherryai.studio/server"
cp plugin.json "$out/plugin.json"
if [[ -f changed ]]; then echo >> "$out/plugin.json"; fi
echo 'export default {}' > "$out/com.cherryai.studio/server/index.mjs"
if [[ -f unstable ]]; then echo "// $out" >> "$out/com.cherryai.studio/server/index.mjs"; fi
BUILD

reproduce() { node --import "$loader" "$root/scripts/official-plugins/reproduce.ts" "$1" "$2"; }
reject() {
  if reproduce "$1" rejected > log 2>&1; then echo 'Unexpected release' >&2; exit 1; fi
  grep -F "$2" log
  test ! -e rejected
}

reject '../second' 'Expected exactly one matching plugin ID'
cp -R plugins/second plugins/duplicate
reject cherry.sample 'Expected exactly one matching plugin ID'
rm -r plugins/duplicate
test ! -f plugins/second/runs

reject cherry.sample 'README.md'
printf '# Sample\n' > plugins/second/README.md
reject cherry.sample 'introductory paragraph'
printf '# Sample\n\nOpen the sample.\n' > plugins/second/README.md
reject cherry.sample 'CHANGELOG.md'
printf '## 0.9.0\nPrevious version.\n' > plugins/second/CHANGELOG.md
reject cherry.sample 'CHANGELOG.md'
printf '## 1.0.0\n\n## 0.9.0\nPrevious version.\n' > plugins/second/CHANGELOG.md
reject cherry.sample 'CHANGELOG.md'
printf '## 1.0.0\nAdded a sample.\n## 1.0.0\nDuplicate.\n' > plugins/second/CHANGELOG.md
reject cherry.sample 'CHANGELOG.md'
test ! -f plugins/second/runs
printf '## 1.0.0\n\n- \n' > plugins/second/CHANGELOG.md
reject cherry.sample 'CHANGELOG.md'
printf '# Changes\n\n## 1.0.0\n- Added a sample.\n## 0.9.0\nPrevious version.\n' > plugins/second/CHANGELOG.md

reject cherry.sample 'README.zh.md'
printf '# 示例\n\n打开示例。\n' > plugins/second/README.zh.md
reject cherry.sample 'CHANGELOG.zh.md'
printf '## 1.0.0\n新增示例。\n' > plugins/second/CHANGELOG.zh.md
reject cherry.sample 'same versions'
printf '## 0.9.0\n旧版本。\n' >> plugins/second/CHANGELOG.zh.md
test ! -f plugins/second/runs
node --import "$loader" "$root/scripts/official-plugins/cli.ts" validate plugins/second
mkdir -p independent
cp plugins/second/*.md independent/
node --import "$loader" "$root/scripts/official-plugins/cli.ts" schemas --community community-schemas
cp community-schemas/examples/community.json independent/plugin.json
community() { node --import "$loader" "$root/scripts/official-plugins/cli.ts" validate --community independent; }
community
rm independent/README.zh.md
if community > log 2>&1; then echo 'Community listing missed a missing language' >&2; exit 1; fi
grep 'README.zh.md' log

mv plugins/second/package.json saved.json
reject cherry.sample 'Missing plugin package.json'
test ! -e parent-build
mv saved.json plugins/second/package.json
reproduce cherry.sample unsigned
test -f unsigned/package.tgz
tar -xOf unsigned/package.tgz package/package.json | jq -e '.repository.directory == "plugins/second"'
tar -tzf unsigned/package.tgz > inventory
if grep -E '(README|CHANGELOG).*\.md$' inventory; then exit 1; fi
test "$(sort -u plugins/second/runs | wc -l)" -eq 2
touch plugins/second/changed
reject cherry.sample 'Archive manifest differs'
rm plugins/second/changed
touch plugins/second/unstable
reject cherry.sample 'Plugin archives differ'
