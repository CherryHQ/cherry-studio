import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'

import { readChangesets } from '@changesets/read'

const [archive, requestedVersion] = process.argv.slice(2)
const manifest = JSON.parse(execFileSync('tar', ['-xOf', archive, 'package/package.json'], { encoding: 'utf8' }))
const files = new Set(execFileSync('tar', ['-tzf', archive], { encoding: 'utf8' }).split('\n'))

function checkExports(value) {
  if (typeof value === 'string') {
    assert(files.has(value.replace(/^\.\//, 'package/')), `Missing UI export: ${value}`)
    return
  }
  Object.values(value).forEach(checkExports)
}

assert.equal(manifest.name, '@cherrystudio/ui')
checkExports(manifest.exports)
const protocol = '@cherrystudio/gen-ui-protocol'
const dependency = manifest.dependencies[protocol]
assert.match(dependency, /^\d+\.\d+\.\d+$/)
console.log(`Checked ${manifest.name}@${manifest.version} with ${protocol}@${dependency}`)

if (requestedVersion) {
  assert.equal(requestedVersion, manifest.version, 'Choose the UI version from this commit')
  assert.match(requestedVersion, /^\d+\.\d+\.\d+-alpha\.\d+$/)
  const pending = await readChangesets(process.cwd())
  assert(
    !pending.some(({ releases }) => releases.some(({ name, type }) => name === protocol && type !== 'none')),
    'Release pending GenUI Protocol changes before the UI alpha'
  )
  const published = execFileSync(
    'npm',
    ['view', `${protocol}@${dependency}`, 'version', '--registry=https://registry.npmjs.org'],
    { encoding: 'utf8' }
  )
  assert.equal(published.trim(), dependency)
}
