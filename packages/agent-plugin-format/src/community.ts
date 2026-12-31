import { isDeepStrictEqual } from 'node:util'

import * as z from 'zod'

import { communityPackage, readCommunityArchive } from './archive'
import { communityName, engines, officialPagePath, requestedAccess, releaseVersion, rootSchema } from './extension'
import { assertCapabilityEngines, isReleaseVersion, type PluginTarget } from './manifest'
import { workerSlots } from './workerSlots'

export const communityId = communityName
  .regex(new RegExp(rootSchema.properties.name.pattern))
  .refine((value) => !new RegExp(rootSchema.properties.name.not.pattern).test(value))

export const communityFormat = 2
const workerKinds = workerSlots.map((slot) => `worker:${slot}` as const)
export const communityPin = z
  .strictObject({
    format: z.literal(communityFormat, { error: 'Unsupported community pin format' }),
    pluginId: communityId,
    package: z.string(),
    version: releaseVersion.refine(isReleaseVersion),
    integrity: z.string().regex(/^sha512-[a-zA-Z0-9+/]{86}==$/),
    engines,
    hostAccess: z.array(requestedAccess),
    entries: z.array(z.enum(['server', ...workerKinds, 'page']))
  })
  .refine((pin) => pin.package === communityPackage(pin.pluginId), 'Unexpected community package')

export type CommunityPin = z.infer<typeof communityPin>

export function inspectCommunityPackage(bytes: Uint8Array, integrity: string, target?: PluginTarget): CommunityPin {
  const { manifest, files } = readCommunityArchive(bytes, { integrity, target })
  const { pluginId, version, extension } = manifest
  assertCapabilityEngines(extension)
  return communityPin.parse({
    format: communityFormat,
    pluginId,
    package: communityPackage(pluginId),
    version,
    integrity,
    engines: extension.engines,
    hostAccess: [...extension.hostAccess].sort(),
    entries: [
      'server',
      ...workerSlots.filter((slot) => extension.workers?.[slot]).map((slot) => `worker:${slot}`),
      ...(files[officialPagePath] ? ['page'] : [])
    ]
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
