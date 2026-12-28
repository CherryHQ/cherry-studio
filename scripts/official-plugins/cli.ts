import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import {
  parseCommunityManifest,
  parseOfficialManifest
} from '../../src/main/features/plugins/package/official/manifest'
import { packageDirectory, verifyPackage } from './package'
import { generateSchemas, generateWorkerSchema } from './schemas'

async function run([command, ...args]: string[]) {
  const worker = command === 'schemas' && args[0] === '--worker'
  if (worker) args.shift()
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
  if ((worker && channel === 'community') || !path || rest.length || !['schemas', 'validate'].includes(command)) {
    throw new Error(
      'Expected plugin:pack [--community] <build> <output> | plugin:verify [--community] <package.tgz> [integrity] | plugin:schemas [--community|--worker] <directory> | plugin:validate [--community] <plugin.json>'
    )
  }
  if (command === 'schemas') {
    const files = worker
      ? new Map([['extension.schema.json', generateWorkerSchema()]])
      : generateSchemas(channel === 'community')
    for (const [filename, source] of files) {
      const dest = join(path, filename)
      mkdirSync(dirname(dest), { recursive: true })
      writeFileSync(dest, source)
    }
  } else {
    const parse = channel === 'community' ? parseCommunityManifest : parseOfficialManifest
    const { pluginId, version } = parse(readFileSync(path))
    console.log(`Valid manifest for ${pluginId}@${version}`)
  }
}

run(process.argv.slice(2)).catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error)
  process.exitCode = 1
})
