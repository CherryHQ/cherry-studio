import type { LocalVariant } from '../local-models/types'
import type { LocalModelCatalog } from '../schemas/local-model'

type Profile = LocalModelCatalog['officialProfiles'][number]
type Preference = Omit<Profile['models'][number], 'id' | 'modelId'> & {
  variant: Pick<LocalVariant, 'modelId' | 'format' | 'quant'>
}

export type HardwareProfile = Omit<Profile, 'models'> & { models: Preference[] }
