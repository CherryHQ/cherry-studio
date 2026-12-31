// Only the disposable trial host trusts this key. Sign with the same CLI as a real release.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash, generateKeyPairSync } from 'node:crypto'
import { appendFileSync, cpSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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
const documents = {}
function append(path, file) {
  const next = join(folder, file + '.json')
  const archive = join(folder, path, 'package.tgz')
  cli('release', 'append', catalog, next, archive, sha)
  catalog = next
  const directory = path === 'git' ? 'plugins/vcs' : 'plugins/github'
  const manifest = JSON.parse(readFileSync(join(directory, 'plugin.json'), 'utf8'))
  const pluginId = manifest.name
  const version = path && path !== 'git' ? path : manifest.version
  const integrity = 'sha512-' + createHash('sha512').update(readFileSync(archive)).digest('base64')
  const name = '@cherrystudio/official-' + pluginId.slice('cherry.'.length)
  const metadata = join(path, 'metadata.json')
  writeFileSync(
    join(folder, metadata),
    JSON.stringify({ name, version, cherrySource: sha, repository: { directory }, dist: { integrity } })
  )
  documents['https://registry.npmjs.org/' + name.replace('/', '%2f') + '/' + version] = metadata
  for (const file of ['README.md', 'README.zh.md', 'src/assets/icon.svg', 'plugin.json']) {
    const dest = join(pluginId, file)
    cpSync(!path && file === 'plugin.json' ? githubManifest : join(directory, file), join(folder, dest))
    documents['https://raw.githubusercontent.com/CherryHQ/cherry-studio/' + sha + '/' + directory + '/' + file] = dest
  }
}
const githubBuild = join(root, 'build')
const githubManifest = join(githubBuild, 'plugin.json')
if (mode === '--static') {
  const manifest = JSON.parse(readFileSync(githubManifest, 'utf8'))
  const extension = manifest.extensions['com.cherryai.studio']
  delete extension.workers
  extension.hostAccess = extension.hostAccess.filter((key) => key !== 'ui.worker')
  rmSync(join(githubBuild, 'com.cherryai.studio/workers'), { recursive: true })
  const serverPath = join(githubBuild, extension.native.server)
  const serverSource = readFileSync(serverPath, 'utf8')
  const viewBinding = 'viewId: reviewListView.id'
  assert.equal(serverSource.split(viewBinding).length, 2)
  writeFileSync(serverPath, serverSource.replace(viewBinding, 'viewId: void 0'))
  writeFileSync(githubManifest, JSON.stringify(manifest, null, 2) + '\n')
}
cpSync(githubManifest, join(folder, 'plugin.json'))
cli('cli', 'pack', githubBuild, folder)
append('', 'github')
append('git', 'catalog')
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
    if (version === firstUpdate || version === liveUpdate) {
      // A signed replacement changes the only tool, keeping the review component and desktop unchanged.
      assert.equal(next.split('"get_pull_request"').length, 2)
      next = next.replace('"get_pull_request"', '"read_pull_request"')
    }
    if (version === liveUpdate) {
      // Only the review row padding changes between these two compatible versions.
      const padding = 'padding: "xs"'
      assert.equal(next.split(padding).length, 2)
      next = next.replace(padding, 'padding: "sm"')
    }
    writeFileSync(entry, next)
    const page = join(build, 'com.cherryai.studio/apps/index.html')
    writeFileSync(page, readFileSync(page, 'utf8').replace('<head>', '<head><title>GitHub ' + version + '</title>'))
    const workerEntry =
      extension.workers.protocol === 2
        ? extension.workers.views.find((view) => view.id === 'pr-review-list')?.entry
        : extension.workers.summary?.entry
    assert.ok(workerEntry, 'Missing trial worker entry')
    appendFileSync(join(build, workerEntry), '\nglobalThis.trialVersion = "' + version + '"\n')
    cli('cli', 'pack', build, join(folder, version))
    append(version, 'catalog-' + version)
  }
}
writeFileSync(join(folder, 'documents.json'), JSON.stringify(documents))
