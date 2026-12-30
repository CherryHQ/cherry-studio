import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import {
  parseCommunityManifest,
  parseOfficialManifest
} from '../../src/main/features/plugins/package/official/manifest'
import { packageDirectory, verifyPackage } from './package'
import { generateSchemas } from './schemas'
import { checkListing } from './target'

async function run([command, ...args]: string[]) {
  const channel = args[0] === '--community' ? 'community' : 'official'
  if (channel === 'community') args.shift()
  const [path, ...rest] = args
  if (command === 'pack' && path && rest.length === 1 && rest[0]) {
    console.log(JSON.stringify({ unsigned: true, ...(await packageDirectory(path, rest[0], channel)) }, null, 2))
    return
  }
  if (command === 'verify' && path && rest.length <= 1) {
    console.log(JSON.stringify({ unsigned: true, ...verifyPackage(path, rest[0], channel) }, null, 2))
    return
  }
  if (!path || path.startsWith('--') || rest.length || !['schemas', 'validate'].includes(command)) {
    throw new Error(
      'Expected plugin:pack [--community] <build> <output> | plugin:verify [--community] <package.tgz> [integrity] | plugin:schemas [--community] <directory> | plugin:validate [--community] <plugin.json or directory>'
    )
  }
  if (command === 'schemas') {
    const files = generateSchemas(channel === 'community')
    for (const [filename, source] of files) {
      const dest = join(path, filename)
      mkdirSync(dirname(dest), { recursive: true })
      writeFileSync(dest, source)
    }
  } else {
    const parse = channel === 'community' ? parseCommunityManifest : parseOfficialManifest
    const directory = statSync(path).isDirectory()
    const { pluginId, version } = parse(readFileSync(directory ? join(path, 'plugin.json') : path))
    if (directory) checkListing(path, version)
    console.log(`Valid ${directory ? 'plugin listing' : 'manifest'} for ${pluginId}@${version}`)
  }
}

run(process.argv.slice(2)).catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error)
  process.exitCode = 1
})
