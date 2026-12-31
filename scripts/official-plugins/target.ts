import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'

import semver from 'semver'

import { maxArchiveBytes } from '@cherrystudio/agent-plugin-format/archive'
import { officialDirectory } from '@cherrystudio/agent-plugin-format/listing'
import { parseOfficialManifest } from '@cherrystudio/agent-plugin-format/manifest'

import { readRegularFile } from '../../packages/plugin-cli/src/archive'
import { checkListing } from '../../packages/plugin-cli/src/project'

export { checkListing }

// Compare the merge with its first parent even when main has advanced before a retry.
export function versionedPlugins() {
  const changed = execFileSync('git', [
    'diff',
    '--name-only',
    '--diff-filter=M',
    '-z',
    'HEAD^1',
    'HEAD',
    '--',
    'plugins/*/plugin.json'
  ])
  const ids = new Set<string>()
  for (const path of changed.toString().split('\0').filter(Boolean)) {
    if (!officialDirectory.test(dirname(path))) continue
    const previous = parseOfficialManifest(execFileSync('git', ['show', `HEAD^1:${path}`]))
    const current = parseOfficialManifest(readRegularFile(path, maxArchiveBytes))
    if (previous.pluginId !== current.pluginId || semver.lt(current.version, previous.version)) {
      throw new Error(`Unexpected plugin identity or version change in ${path}`)
    }
    if (previous.version === current.version) continue
    const pkg = JSON.parse(readRegularFile(join(dirname(path), 'package.json'), maxArchiveBytes).toString())
    if (pkg.private !== true || pkg.version !== current.version)
      throw new Error(`Workspace version mismatch in ${path}`)
    ids.add(current.pluginId)
  }
  return [...ids]
}

// Only a checked-in manifest can select a directory. Dispatch input never becomes a path.
export function releaseTarget(pluginId: string) {
  const matches: { directory: string; digest: string; version: string }[] = []
  for (const entry of readdirSync('plugins', { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const directory = `plugins/${entry.name}`
    const path = join(directory, 'plugin.json')
    if (!existsSync(path)) continue
    const source = readRegularFile(path, maxArchiveBytes)
    const manifest = parseOfficialManifest(source)
    if (manifest.pluginId !== pluginId) continue
    matches.push({ directory, version: manifest.version, digest: createHash('sha256').update(source).digest('hex') })
  }
  if (matches.length !== 1) throw new Error('Expected exactly one matching plugin ID')
  const [{ directory, digest, version }] = matches
  if (!officialDirectory.test(directory)) throw new Error('Invalid plugin source directory')
  checkListing(directory, version)
  return {
    directory,
    check(inventory: { path: string; sha256: string }[]) {
      if (inventory.find((item) => item.path === 'plugin.json')?.sha256 !== digest)
        throw new Error('Archive manifest differs from the selected plugin')
    }
  }
}
