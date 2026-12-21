import { isDeepStrictEqual } from 'node:util'

import semver from 'semver'
import * as z from 'zod'

import {
  communityId,
  communityPin,
  type CommunityPin,
  inspectCommunityPackage
} from '../../src/main/features/plugins/package/community'
import { communityPackage, maxTarballBytes } from '../../src/main/features/plugins/package/official/archive'
import { isReleaseVersion, readOfficialJson } from '../../src/main/features/plugins/package/official/manifest'

export const recordSchema = z.strictObject({ listed: z.boolean(), pin: communityPin })
export type RecordEntry = z.infer<typeof recordSchema>

export function pluginIdFor(name: string) {
  const match = /^@([^/]+)\/cherry-plugin-(.+)$/.exec(name)
  if (!match) throw new Error('Expected @owner/cherry-plugin-name')
  const id = communityId.parse(match[1] + '.' + match[2])
  if (communityPackage(id) !== name) throw new Error('Invalid npm scope')
  return id
}

async function download(url: string, max: number) {
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(30000) })
  if (!response.ok || !response.body) throw new Error(`npm download failed: ${response.status}`)
  const chunks: Uint8Array[] = []
  let length = 0
  for await (const chunk of response.body) {
    length += chunk.length
    if (length > max) throw new Error('npm response exceeds size limit')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

const identity = z.object({
  name: z.string(),
  version: z.string().refine(isReleaseVersion),
  dist: z.object({ integrity: z.string() })
})

/** Never follow a tarball URL from the submission or registry metadata. */
export async function resolvePin(name: string, version = 'latest'): Promise<CommunityPin> {
  const id = pluginIdFor(name)
  if (version !== 'latest' && !isReleaseVersion(version)) throw new Error('Expected exact npm version')
  const root = 'https://registry.npmjs.org/'
  const metadata = await download(root + name.replace('/', '%2f') + '/' + version, 1024 * 1024)
  const info = identity.parse(readOfficialJson(metadata, 1024 * 1024))
  if (info.name !== name || (version !== 'latest' && info.version !== version))
    throw new Error('Unexpected npm version or name')
  const bytes = await download(root + name + '/-/' + name.split('/')[1] + '-' + info.version + '.tgz', maxTarballBytes)
  const pin = inspectCommunityPackage(bytes, info.dist.integrity)
  if (pin.pluginId !== id || pin.version !== info.version) throw new Error('Unexpected archive identity')
  return pin
}

export function buildIndex(records: ReadonlyMap<string, RecordEntry>, previous: ReadonlyMap<string, RecordEntry>) {
  for (const [id, old] of previous) {
    const next = records.get(id)
    if (!next) throw new Error('Unlist with listed=false instead of deleting a record')
    if (!isDeepStrictEqual(next.pin, old.pin) && !semver.gt(next.pin.version, old.pin.version))
      throw new Error('Expected a new version for a changed pin')
  }
  const plugins: CommunityPin[] = []
  for (const id of [...records.keys()].sort()) {
    const { listed, pin } = recordSchema.parse(records.get(id))
    if (id !== pin.pluginId) throw new Error('Registry path mismatch')
    if (listed) plugins.push(pin)
    else if (!isDeepStrictEqual(pin, previous.get(id)?.pin))
      throw new Error('Unlisted records must retain the reviewed pin')
  }
  return { format: 1, plugins }
}
