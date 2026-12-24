import { createHash } from 'node:crypto'
import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

import { maxArchiveBytes } from '../../src/main/features/plugins/package/official/archive'
import { parseOfficialManifest } from '../../src/main/features/plugins/package/official/manifest'
import { readRegularFile } from './package'

// Only a checked-in manifest can select a directory. Dispatch input never becomes a path.
export function releaseTarget(pluginId: string) {
  const matches: { directory: string; digest: string }[] = []
  for (const entry of readdirSync('plugins', { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const directory = join('plugins', entry.name)
    const path = join(directory, 'plugin.json')
    if (!existsSync(path)) continue
    const source = readRegularFile(path, maxArchiveBytes)
    if (parseOfficialManifest(source).pluginId !== pluginId) continue
    matches.push({ directory, digest: createHash('sha256').update(source).digest('hex') })
  }
  if (matches.length !== 1) throw new Error('Expected exactly one matching plugin ID')
  const [{ directory, digest }] = matches
  return {
    directory,
    check(inventory: { path: string; sha256: string }[]) {
      if (inventory.find((item) => item.path === 'plugin.json')?.sha256 !== digest)
        throw new Error('Archive manifest differs from the selected plugin')
    }
  }
}
