import type * as z from 'zod'

import type { LocalModelReleaseSchema } from '../schemas/local-model'

export type LocalVariant = Exclude<
  z.input<typeof LocalModelReleaseSchema>,
  { engine: 'external' } | { runtime: unknown }
>
type EngineVariant = Extract<z.input<typeof LocalModelReleaseSchema>, { runtime: unknown }>
export type EngineModel = Pick<EngineVariant, 'modelId' | 'quant' | 'format' | 'files' | 'vendor'> & {
  engines: (Omit<EngineVariant, 'runtime' | 'engine' | 'modelId' | 'quant' | 'format' | 'files' | 'vendor'> & {
    engine: EngineVariant['engine']
    compatible: string
  })[]
}
