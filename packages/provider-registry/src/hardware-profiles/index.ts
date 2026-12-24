import type { LocalVariant } from '../local-models/types'
import amd from './amd'
import apple from './apple'
import intel from './intel'
import nvidia from './nvidia'
import type { HardwareProfile } from './types'

const profiles = [...amd, ...nvidia, ...apple, ...intel]

// Older v5 clients require the exact release ID in the portable models list.
export function resolveHardwareProfiles(models: LocalVariant[], source: HardwareProfile[] = profiles) {
  return source.map((profile) => ({
    ...profile,
    models: profile.models.map(({ variant, ...settings }) => {
      const { modelId, format, quant } = variant
      const matches = models.filter((m) => m.modelId === modelId && m.format === format && m.quant === quant)
      if (matches.length !== 1) {
        throw new Error(
          `${profile.profileId}: expected one release for ${modelId} ${format} ${quant}, found ${matches.length}`
        )
      }
      return { ...settings, id: matches[0].id, modelId }
    })
  }))
}
