#!/usr/bin/env bash
# Local smoke package only. Native dependencies and shared resources stay in the checkout.
set -euo pipefail
[[ $(uname -sm) == 'Darwin arm64' ]] || { echo 'Requires macOS arm64' >&2; exit 1; }
mkdir -p .context/official-plugins
run=$(mktemp -d "$PWD/.context/official-plugins/host.XXXXXX")
echo "$run"
# The drawer can match a remote without cloning a repository or fetching a PR.
git init -q --template= -b fix/label "$run/widgets"
git -C "$run/widgets" config protocol.https.allow never
git -C "$run/widgets" remote add origin https://github.com/trial/widgets.git
pnpm exec electron-vite build --config scripts/official-plugins/trial.config.ts > "$run/host.log"
host="$run/PluginTrial.app"
cp -R node_modules/electron/dist/Electron.app "$host"
plist="$host/Contents/Info.plist"
mv "$host/Contents/MacOS/Electron" "$host/Contents/MacOS/PluginTrial"
plutil -replace CFBundleExecutable -string PluginTrial "$plist"
plutil -replace CFBundleIdentifier -string com.cherryai.plugin-trial "$plist"
plutil -replace CFBundleShortVersionString -string 2.3.0 "$plist"
resources="$host/Contents/Resources"
app="$resources/app"
mkdir -p "$app/out" "$resources/trial" "$run/profile"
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
cp -R .context/official-plugins/trial/out/{main,preload,renderer} "$app/out/"
echo '{"name":"CherryPluginTrial","version":"2.3.0","main":"launch.cjs"}' > "$app/package.json"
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
pnpm plugin:build plugins/github "$run/build" > "$run/build.log"
pnpm plugin:pack "$run/build" "$resources/trial" >> "$run/build.log"
node - "$resources/trial" "$(git rev-parse HEAD)" <<'JS'
const {generateKeyPairSync}=require('node:crypto')
const {writeFileSync,readdirSync}=require('node:fs')
const {execFileSync}=require('node:child_process')
const [folder,sha]=process.argv.slice(2)
const archive=folder+'/'+readdirSync(folder).find(name=>name.endsWith('.cherry'))
const keys = {}
for(const role of ['native','catalog']){
  const {publicKey,privateKey}=generateKeyPairSync('ed25519')
  const pem=publicKey.export({format:'pem',type:'spki'})
  writeFileSync(folder+'/'+role+'.pub',pem)
  process.env['PLUGIN_'+role.toUpperCase()+'_PUBLIC_KEY']=pem
  keys[role]=privateKey.export({format:'pem',type:'pkcs8'})
}
function sign(role,...args){
  return execFileSync(process.execPath,['--import','tsx','scripts/official-plugins/release.ts',...args],{
    env:{...process.env,PLUGIN_SIGNING_KEY:keys[role]}
  })
}
sign('native','sign',archive,sha)
sign('catalog','append','-',folder+'/catalog.json',archive,sha)
JS
cat > "$run/start" <<'SH'
#!/usr/bin/env bash
set -eu
run=$(cd "$(dirname "$0")" && pwd)
exec env -u ELECTRON_RUN_AS_NODE HOME="$run/profile" "$run/PluginTrial.app/Contents/MacOS/PluginTrial" \
  --user-data-dir="$run/profile" --remote-debugging-address=127.0.0.1 "$@"
SH
chmod +x "$run/start"
echo "Start the trial with $run/start"
