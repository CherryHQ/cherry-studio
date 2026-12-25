import type * as z from 'zod'

import type { LocalModelReleaseSchema } from '../schemas/local-model'

type Release = z.input<typeof LocalModelReleaseSchema>
type Family = Pick<Release, 'modelId' | 'vendor' | 'contextWindow' | 'inputModalities' | 'functionCall'>
type Weights = Pick<Release, 'format' | 'quant' | 'files'>
type Binding<R extends Release> = Omit<R, keyof Family | keyof Weights | 'runtime' | 'engine'> &
  Partial<Pick<Family, 'contextWindow' | 'inputModalities' | 'functionCall'>> & {
    engine: NonNullable<R['engine']>
  }

type EngineBinding<R = Extract<Release, { runtime: unknown }>> = R extends Release
  ? Binding<R> & { compatible: string }
  : never
type GgufBinding = Binding<Extract<Release, { format: 'gguf'; runtime?: never }>>
type MlxBinding = Binding<Extract<Release, { format: 'safetensors' }>>

export type LocalVariant = Weights &
  (
    | { format: 'gguf'; bindings: [GgufBinding | EngineBinding, ...(GgufBinding | EngineBinding)[]] }
    | { format: 'safetensors'; bindings: [MlxBinding, ...MlxBinding[]] }
  )
export type LocalModel = Family & { variants: LocalVariant[] }
