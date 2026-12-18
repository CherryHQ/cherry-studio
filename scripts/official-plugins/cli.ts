import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { parseOfficialManifest } from '../../src/main/features/plugins/package/official/manifest'
import { packageDirectory, verifyPackage } from './package'
import { generateSchemas } from './schemas'

async function run([command, path, ...rest]: string[]) {
  if (command === 'build' && path && rest.length === 1 && rest[0]) {
    const { buildPlugin } = await import('./build')
    await buildPlugin(path, rest[0])
    return
  }
  if (command === 'pack' && path && rest.length === 1 && rest[0]) {
    console.log(JSON.stringify({ unsigned: true, ...packageDirectory(path, rest[0]) }, null, 2))
    return
  }
  if (command === 'verify' && path && rest.length <= 1) {
    console.log(JSON.stringify({ unsigned: true, ...verifyPackage(path, rest[0]) }, null, 2))
    return
  }
  if (!path || rest.length || !['schemas', 'validate'].includes(command)) {
    throw new Error(
      'Expected plugin:build <source> <build> | plugin:pack <build> <output> | plugin:verify <file.cherry> [sha256] | plugin:schemas <directory> | plugin:validate <plugin.json>'
    )
  }
  if (command === 'schemas') {
    for (const [filename, source] of generateSchemas()) {
      const dest = join(path, filename)
      mkdirSync(dirname(dest), { recursive: true })
      writeFileSync(dest, source)
    }
  } else {
    const { pluginId, version } = parseOfficialManifest(readFileSync(path))
    console.log(`Valid manifest for ${pluginId}@${version}`)
  }
}

run(process.argv.slice(2)).catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error)
  process.exitCode = 1
})
