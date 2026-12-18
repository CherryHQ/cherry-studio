import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { parseOfficialManifest } from '../../src/main/features/plugins/package/official/manifest'
import { generateSchemas } from './schemas'

function run([command, path, ...rest]: string[]) {
  if (!path || rest.length) throw new Error('Expected plugin:schemas <directory> or plugin:validate <plugin.json>')
  if (command === 'schemas') {
    for (const [filename, source] of generateSchemas()) {
      const dest = join(path, filename)
      mkdirSync(dirname(dest), { recursive: true })
      writeFileSync(dest, source)
    }
  } else if (command === 'validate') {
    const { pluginId, version } = parseOfficialManifest(
      new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(path))
    )
    console.log(`Valid manifest for ${pluginId}@${version}`)
  } else {
    throw new Error('Unknown plugin command')
  }
}

try {
  run(process.argv.slice(2))
} catch (error) {
  console.error(error instanceof Error ? error.message : error)
  process.exitCode = 1
}
