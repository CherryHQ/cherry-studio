#!/usr/bin/env bash
# Local smoke package only. Native dependencies and shared resources stay in the checkout.
set -euo pipefail
[[ $# == 0 || ( $# == 1 && ( "$1" == --verify || "$1" == --static ) ) ]] || { echo 'Usage: bash scripts/official-plugins/trial.sh [--verify|--static]' >&2; exit 1; }
[[ $(uname -sm) == 'Darwin arm64' ]] || { echo 'Requires macOS arm64' >&2; exit 1; }
[[ -d out/utility-process && -d out/pi-acp ]] || { echo 'Run pnpm build:utility-process first' >&2; exit 1; }
unset ELECTRON_RUN_AS_NODE GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE
mkdir -p .context/official-plugins
electron=node_modules/electron/dist/Electron.app
# Concurrent trials share the Electron install and SQLite binding, which may target Node.
/usr/bin/lockf -k .context/official-plugins/host.lock bash -eu -s -- "$electron/Contents/MacOS/Electron" <<'SH'
check_trial_sqlite() {
  ELECTRON_RUN_AS_NODE=1 "$1" -e "const Database = require('better-sqlite3'); new Database(':memory:').close()"
}
if ! check_trial_sqlite "$1" 2>/dev/null; then
  pnpm rebuild:electron >&2
  check_trial_sqlite "$1"
fi
SH
run=$(mktemp -d "$PWD/.context/official-plugins/host.XXXXXX")
echo "$run"
# A local tracking branch gives the create form a published source without contacting any remote.
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1
git init -q --template= -b fix/label "$run/widgets"
git -C "$run/widgets" config protocol.https.allow never
git -C "$run/widgets" remote add origin https://github.com/trial/widgets.git
git -C "$run/widgets" config user.name Trial
git -C "$run/widgets" config user.email trial@example.invalid
git -C "$run/widgets" commit -qm initial --allow-empty
git -C "$run/widgets" update-ref refs/remotes/origin/main HEAD
git -C "$run/widgets" symbolic-ref refs/remotes/origin/HEAD refs/remotes/origin/main
git -C "$run/widgets" commit -qm change --allow-empty
git -C "$run/widgets" branch topic
git -C "$run/widgets" update-ref refs/remotes/origin/fix/label HEAD
git -C "$run/widgets" branch -q --set-upstream-to=origin/fix/label
host="$run/PluginTrial.app"
cp -R "$electron" "$host"
plist="$host/Contents/Info.plist"
mv "$host/Contents/MacOS/Electron" "$host/Contents/MacOS/PluginTrial"
plutil -replace CFBundleExecutable -string PluginTrial "$plist"
plutil -replace CFBundleIdentifier -string com.cherryai.plugin-trial "$plist"
version=$(node -p "require('./package.json').version")
plutil -replace CFBundleShortVersionString -string "$version" "$plist"
resources="$host/Contents/Resources"
app="$resources/app"
mkdir -p "$app/out" "$resources/trial" "$run/profile"
# Never consult the developer's gh credentials. The fixture does not forward commands.
echo initial > "$resources/trial/state"
cp scripts/official-plugins/trialGh.mjs "$resources/trial/gh.mjs"
chmod +x "$resources/trial/gh.mjs"
ln -s gh.mjs "$resources/trial/gh"
node - "$app" <<'JS'
const {mkdirSync,existsSync,symlinkSync}=require('node:fs')
const {join,dirname,resolve}=require('node:path')
const pkg = require('./package.json')
for (const name of Object.keys({...pkg.dependencies, ...pkg.optionalDependencies})) {
  const source=resolve('node_modules',name)
  if (!existsSync(source)) continue
  const target=join(process.argv[2],'node_modules',name)
  mkdirSync(dirname(target),{recursive:true})
  symlinkSync(source,target)
}
JS
rm "$resources/default_app.asar"
ln -s "$PWD/resources" "$app/resources"
ln -s "$PWD/migrations" "$resources/migrations"
ln -s "$PWD/packages/provider-registry/data" "$resources/provider-registry"
ln -s "$PWD/out/pi-acp" "$resources/pi-acp"
cp -R out/utility-process "$app/out/"
# The desktop build hooks rebuild native addons in shared checkout directories.
/usr/bin/lockf -k .context/official-plugins/host.lock \
  node_modules/.bin/electron-vite build --config scripts/official-plugins/trial.config.ts --outDir "$app/out" > "$run/host.log"
printf '{"name":"CherryPluginTrial","version":"%s","main":"launch.cjs"}\n' "$version" > "$app/package.json"
cat > "$app/launch.cjs" <<'JS'
const {app} = require('electron')
const path = require('node:path')
const home = path.resolve(__dirname, '../../../../profile')
if (!app.isPackaged || require('node:os').homedir() !== home || app.getPath('userData') !== home) {
  console.error('Launch with the isolated trial profile')
  process.exit(1)
}
delete process.env.GH_TOKEN
delete process.env.GITHUB_TOKEN
process.env.GH_CONFIG_DIR = path.join(home, '.config/gh')
app.setAppLogsPath(path.join(home, 'logs'))
console.log('Packaged trial', app.getVersion(), home)
require('./out/main/main.js')
JS
build=build:live
if [[ ${1:-} == --static ]]; then build=build; fi
(cd plugins/github && test -f package.json && CHERRY_PLUGIN_OUT_DIR="$run/build" node --run "$build") > "$run/build.log"
cp "$run/build/plugin.json" "$resources/trial/plugin.json"
(cd plugins/vcs && CHERRY_PLUGIN_OUT_DIR="$run/git" node --run build) >> "$run/build.log"
mkdir "$resources/trial/git"
cp "$run/git/plugin.json" "$resources/trial/git/plugin.json"
GITHUB_SHA="$(git rev-parse HEAD)" node --import tsx scripts/official-plugins/cli.ts pack "$run/git" "$resources/trial/git" >> "$run/build.log"
GITHUB_SHA="$(git rev-parse HEAD)" node --import tsx scripts/official-plugins/cli.ts pack "$run/build" "$resources/trial" >> "$run/build.log"
node - "$resources/trial" "$(git rev-parse HEAD)" <<'JS'
const {createHash,generateKeyPairSync}=require('node:crypto')
const {readFileSync,writeFileSync}=require('node:fs')
const {execFileSync}=require('node:child_process')
const [folder,sha]=process.argv.slice(2)
const archive=folder+'/package.tgz'
const integrity='sha512-'+createHash('sha512').update(readFileSync(archive)).digest('base64')
const {name:pluginId,version}=JSON.parse(readFileSync(folder+'/plugin.json','utf8'))
const {publicKey,privateKey}=generateKeyPairSync('ed25519')
const pem=publicKey.export({format:'pem',type:'spki'})
writeFileSync(folder+'/catalog.pub',pem)
const cli=['--import','tsx','scripts/official-plugins/release.ts']
const env={...process.env,PLUGIN_CATALOG_PUBLIC_KEY:pem,PLUGIN_SIGNING_KEY:privateKey.export({format:'pem',type:'pkcs8'})}
const first=folder+'/github.json'
execFileSync(process.execPath,[...cli,'append','-',first,archive,sha],{env})
execFileSync(process.execPath,[...cli,'append',first,folder+'/catalog.json',folder+'/git/package.tgz',sha],{env})
env.PLUGIN_APPROVALS=JSON.stringify([{pluginId,version,integrity,worker:true,live:false}])
execFileSync(process.execPath,[...cli,'approvals',folder+'/catalog.json',folder+'/approvals.json'],{env})
JS
cat > "$run/start" <<'SH'
#!/usr/bin/env bash
set -eu
run=$(cd "$(dirname "$0")" && pwd)
# Keep shell initialization inside the disposable home, including the login shell used by gh.
exec env -i HOME="$run/profile" SHELL=/bin/zsh ZDOTDIR="$run/profile" PATH="$run/PluginTrial.app/Contents/Resources/trial:$PATH" USER="$USER" GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 \
  "$run/PluginTrial.app/Contents/MacOS/PluginTrial" \
  --user-data-dir="$run/profile" --remote-debugging-address=127.0.0.1 "$@"
SH
chmod +x "$run/start"
if [[ ${1:-} == --verify ]]; then
  node --import tsx scripts/official-plugins/trialCheck.mjs "$run"
  echo "Trial passed. Screenshots in $run/captures"
  exit 0
fi
echo "Start the trial with $run/start"
