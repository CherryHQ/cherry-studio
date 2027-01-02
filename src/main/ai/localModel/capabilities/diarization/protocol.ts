import type { UtilityProcessStreamMethod } from '@main/core/utilityProcess/types'

/** The model tells at most this many voices apart. */
export const MAX_VOICES = 8
/** Voice activity has one value for every 10 ms of sound. */
export const ACTIVITY_SAMPLES = 160

export interface DiarizationModelPaths {
  model: string
}

export type DiarizationInferenceContract = {
  methods: Record<never, never>
  streams: {
    /** Has no length limit. What a voice sounds like stays in the process; only activity comes out. */
    diarize: UtilityProcessStreamMethod<
      { modelPaths: DiarizationModelPaths },
      /** Only audio has a payload. `flush` asks for everything that is still open. */
      { metadata: { type: 'audio' } | { type: 'flush' }; payload?: Uint8Array },
      /** One byte for every 10 ms of the audio so far, in order. Bit n is set while voice n speaks. */
      { metadata: { type: 'ready' } | { type: 'activity' } | { type: 'flushed' }; payload?: Uint8Array },
      null
    >
  }
}
