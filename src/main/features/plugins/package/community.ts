import { isDeepStrictEqual } from 'node:util'

import * as z from 'zod'

import { communityPackage, readCommunityArchive } from './official/archive'
import { communityName, engines, hostCapability, releaseVersion, rootSchema } from './official/contracts'
import { isReleaseVersion, type PluginTarget } from './official/manifest'

export const communityId = communityName
  .regex(new RegExp(rootSchema.properties.name.pattern))
  .refine((value) => !new RegExp(rootSchema.properties.name.not.pattern).test(value))

export const communityPin = z
  .strictObject({
    pluginId: communityId,
    package: z.string(),
    version: releaseVersion.refine(isReleaseVersion),
    integrity: z.string().regex(/^sha512-[a-zA-Z0-9+/]{86}==$/),
    engines,
    hostAccess: z.array(hostCapability),
    entries: z.array(z.enum(['server', 'ui'])),
    hostedServers: z.array(z.string())
  })
  .refine((pin) => pin.package === communityPackage(pin.pluginId), 'Unexpected community package')

export type CommunityPin = z.infer<typeof communityPin>

export function inspectCommunityPackage(bytes: Uint8Array, integrity: string, target?: PluginTarget): CommunityPin {
  const { manifest } = readCommunityArchive(bytes, { integrity, target })
  const { pluginId, version, extension } = manifest
  return communityPin.parse({
    pluginId,
    package: communityPackage(pluginId),
    version,
    integrity,
    engines: extension.engines,
    hostAccess: [...extension.hostAccess].sort(),
    entries: Object.keys(extension.native).sort(),
    hostedServers: Object.keys(extension.contributes?.mcpServers ?? {}).sort()
  })
}

/** Only return display data. A reviewed record cannot grant native execution. */
export function previewCommunityPackage(pluginId: string, record: unknown, bytes: Uint8Array, target: PluginTarget) {
  const reviewed = communityPin.parse(record)
  if (reviewed.pluginId !== pluginId) throw new Error('Unexpected community plugin')
  const actual = inspectCommunityPackage(bytes, reviewed.integrity, target)
  if (!isDeepStrictEqual(reviewed, actual)) throw new Error('Community record differs from package')
  return { source: 'community' as const, ...actual }
}
