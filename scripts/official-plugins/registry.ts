import { isDeepStrictEqual } from 'node:util'

import semver from 'semver'
import * as z from 'zod'

import { communityPackage } from '@cherrystudio/agent-plugin-format/archive'
import {
  communityFormat,
  communityId,
  communityPin,
  type CommunityPin,
  inspectCommunityPackage
} from '@cherrystudio/agent-plugin-format/community'

import { downloadVersion, npmVersion } from '../../packages/plugin-cli/src/npmRegistry'

export const recordSchema = z.strictObject({ listed: z.boolean(), pin: communityPin })
export type RecordEntry = z.infer<typeof recordSchema>

export function pluginIdFor(name: string) {
  const match = /^@([^/]+)\/cherry-plugin-(.+)$/.exec(name)
  if (!match) throw new Error('Expected @owner/cherry-plugin-name')
  const id = communityId.parse(match[1] + '.' + match[2])
  if (communityPackage(id) !== name) throw new Error('Invalid npm scope')
  return id
}

export async function resolvePin(name: string, version = 'latest'): Promise<CommunityPin> {
  const id = pluginIdFor(name)
  const info = await npmVersion(name, version)
  if (!info) throw new Error('npm version not found')
  const bytes = await downloadVersion(info)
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
  return { format: communityFormat, plugins }
}
