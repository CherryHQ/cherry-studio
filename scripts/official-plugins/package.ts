import { join } from 'node:path'

import { npmPackage, type PackageChannel, readOfficialArchive } from '@cherrystudio/agent-plugin-format/archive'
import { parseOfficialManifest } from '@cherrystudio/agent-plugin-format/manifest'

import {
  communityPolicy,
  packageDirectory as pack,
  verifyPackage as verify,
  withInventory
} from '../../packages/plugin-cli/src/archive'
import { linkOfficialServer } from '../../src/main/features/plugins/package/official/link'

export { readRegularFile } from '../../packages/plugin-cli/src/archive'

export function npmMetadata(target: { pluginId: string; version: string }, sourceSha?: string, directory?: string) {
  return {
    name: npmPackage(target),
    version: target.version,
    repository: {
      type: 'git',
      url: 'git+https://github.com/CherryHQ/cherry-studio.git',
      ...(directory && { directory })
    },
    cherrySource: sourceSha
  }
}

function inspect(bytes: Uint8Array, integrity?: string) {
  const archive = readOfficialArchive(bytes, { integrity })
  linkOfficialServer(archive)
  return archive
}

export function inspectReleaseArchive(bytes: Uint8Array, integrity?: string) {
  return withInventory(inspect(bytes, integrity))
}

function policy(channel: PackageChannel, directory?: string) {
  return channel === 'community'
    ? communityPolicy
    : {
        parse: parseOfficialManifest,
        metadata: (manifest: ReturnType<typeof parseOfficialManifest>) =>
          npmMetadata(manifest, process.env.GITHUB_SHA, directory),
        inspect
      }
}

export function packageDirectory(
  root: string,
  output: string,
  channel: PackageChannel = 'official',
  directory?: string
) {
  return pack(root, join(output, 'package.tgz'), policy(channel, directory))
}

export function verifyPackage(path: string, integrity?: string, channel: PackageChannel = 'official') {
  const result = verify(path, policy(channel), integrity)
  return { integrity: result.integrity, inventory: result.inventory }
}
