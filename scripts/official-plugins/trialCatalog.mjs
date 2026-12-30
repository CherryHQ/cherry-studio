// Only the disposable trial host trusts this key. Sign with the same CLI as a real release.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash, generateKeyPairSync } from 'node:crypto'
import { appendFileSync, cpSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { firstUpdate, githubVersion, incompatible, liveUpdate, restartUpdate } from './trialVersions.mjs'

const [root, mode] = process.argv.slice(2)
const folder = join(root, 'PluginTrial.app/Contents/Resources/trial')
const sha = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
const { publicKey, privateKey } = generateKeyPairSync('ed25519')
const pem = publicKey.export({ format: 'pem', type: 'spki' })
writeFileSync(join(folder, 'catalog.pub'), pem, { flag: 'wx' })
const env = {
  ...process.env,
  GITHUB_SHA: sha,
  PLUGIN_CATALOG_PUBLIC_KEY: pem,
  PLUGIN_SIGNING_KEY: privateKey.export({ format: 'pem', type: 'pkcs8' })
}
function cli(name, ...args) {
  execFileSync(process.execPath, ['--import', 'tsx', 'scripts/official-plugins/' + name + '.ts', ...args], { env })
}
let catalog = '-'
const approvals = []
function append(path, file) {
  const next = join(folder, file + '.json')
  const archive = join(folder, path, 'package.tgz')
  cli('release', 'append', catalog, next, archive, sha)
  catalog = next
  if (path !== 'git' && mode !== '--static') {
    const { name: pluginId, version } = JSON.parse(readFileSync(join(folder, 'plugin.json'), 'utf8'))
    const integrity = 'sha512-' + createHash('sha512').update(readFileSync(archive)).digest('base64')
    approvals.push({ pluginId, version: path || version, integrity, worker: true, live: mode === '--updates' })
  }
}
function approve(name) {
  env.PLUGIN_APPROVALS = JSON.stringify(approvals)
  cli('release', 'approvals', catalog, join(folder, name + '.json'))
}
append('', 'github')
append('git', 'catalog')
approve('approvals')
if (mode === '--updates') {
  for (const version of [firstUpdate, incompatible, liveUpdate, restartUpdate]) {
    const build = join(root, 'build-' + version)
    cpSync(join(root, 'build'), build, { recursive: true })
    const manifest = join(build, 'plugin.json')
    const plugin = JSON.parse(readFileSync(manifest, 'utf8'))
    assert.equal(plugin.version, githubVersion)
    plugin.version = version
    const extension = plugin.extensions['com.cherryai.studio']
    if (version === incompatible) extension.engines.sdk = '^2.0.0'
    writeFileSync(manifest, JSON.stringify(plugin, null, 2) + '\n')
    const entry = join(build, extension.native.server)
    const source = readFileSync(entry, 'utf8')
    const original = 'version: "' + githubVersion + '"'
    assert.equal(source.split(original).length, 2)
    let next = source.replace(original, 'version: "' + version + '"')
    if (version === firstUpdate) {
      // A signed replacement changes the only tool, keeping the review component and desktop unchanged.
      assert.equal(next.split('"get_pull_request"').length, 2)
      next = next.replace('"get_pull_request"', '"read_pull_request"')
    }
    writeFileSync(entry, next)
    const page = join(build, 'com.cherryai.studio/apps/index.html')
    writeFileSync(page, readFileSync(page, 'utf8').replace('<head>', '<head><title>GitHub ' + version + '</title>'))
    appendFileSync(join(build, extension.workers.summary.entry), '\nglobalThis.trialVersion = "' + version + '"\n')
    cli('cli', 'pack', build, join(folder, version))
    append(version, 'catalog-' + version)
    // Offer the first update only after a newer incompatible release is also in the catalog.
    if (version !== firstUpdate) approve('approvals-' + version)
  }
}
