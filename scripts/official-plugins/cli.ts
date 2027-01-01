import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { parseCommunityManifest, parseOfficialManifest } from '@cherrystudio/agent-plugin-format/manifest'

import { validateProject } from '../../packages/plugin-cli/src/project'
import { packageDirectory, verifyPackage } from './package'
import { generateSchemas } from './schemas'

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
    const {
      manifest: { pluginId, version },
      directory
    } = validateProject(path, parse)
    console.log(`Valid ${directory ? 'plugin listing' : 'manifest'} for ${pluginId}@${version}`)
  }
}

run(process.argv.slice(2)).catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error)
  process.exitCode = 1
})
