import type { LocalModelRelease, LocalModelCatalog } from '../schemas/local-model'

type Profile = LocalModelCatalog['officialProfiles'][number]
type Preference = Omit<Profile['models'][number], 'id' | 'modelId'> & {
  variant: Pick<LocalModelRelease, 'modelId' | 'format' | 'quant'> & { engine?: LocalModelRelease['engine'] }
}

export type HardwareProfile = Omit<Profile, 'models'> & { models: Preference[] }
