import type { LocalModelRelease } from '../schemas/local-model'
import amd from './amd'
import apple from './apple'
import intel from './intel'
import nvidia from './nvidia'
import type { HardwareProfile } from './types'

const profiles = [...amd, ...nvidia, ...apple, ...intel]

// A platform-specific binding must resolve to one release for the matched host.
export function resolveHardwareProfiles(
  models: (Pick<LocalModelRelease, 'id' | 'modelId' | 'format' | 'quant' | 'engine'> & {
    runtime?: { target: string }
  })[],
  source: HardwareProfile[] = profiles
) {
  return source.map((profile) => ({
    ...profile,
    models: profile.models.map(({ variant, ...settings }) => {
      const { modelId, format, quant } = variant
      const { platform, arch } = profile.match
      const matches = models.filter(
        (m) =>
          m.modelId === modelId &&
          m.format === format &&
          m.quant === quant &&
          (!variant.engine || m.engine === variant.engine) &&
          (!m.runtime ||
            ((!platform || m.runtime.target.startsWith(platform + '-')) &&
              (!arch || m.runtime.target.endsWith('-' + arch))))
      )
      if (matches.length !== 1) {
        throw new Error(
          `${profile.profileId}: expected one release for ${modelId} ${format} ${quant}, found ${matches.length}`
        )
      }
      return { ...settings, id: matches[0].id, modelId }
    })
  }))
}
