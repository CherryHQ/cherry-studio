import { application } from '@application'
import { Injectable, Phase, ServicePhase } from '@main/core/lifecycle'
import type { LocalModelBundleId } from '@shared/data/presets/localModel'

import { localModelStorageService } from '../../installation/LocalModelStorageService'
import { bundleFile, getBuiltinBundle } from '../../installation/modelBundles'
import { resolveWebGpuProfile } from '../../runtime/inferenceAcceleration'
import { defineInferenceProcess } from '../../runtime/inferenceProcess'
import { InferenceServiceBase } from '../../runtime/InferenceServiceBase'
import type { DiarizationInferenceContract } from './protocol'

const SAMPLES_PER_FRAME = 1600

/** Tells voices apart while people speak. The model is loaded, so audio can be written at once. */
export interface VoiceActivityStream {
  /**
   * Single consumer. One byte for every 10 ms of the audio written so far, in order. Bit n is set while voice n
   * speaks. Voices are counted in the order they were first heard and keep their bit until the stream ends.
   */
  readonly activity: AsyncIterable<Uint8Array>
  /** Takes mono 16 kHz audio. Waits while the model is behind. */
  write(samples: Float32Array): Promise<void>
  /**
   * Resolves once the consumer has the answer to everything written so far. An unfinished stretch of 10 ms is
   * filled up with silence. The voices stay known.
   */
  flush(): Promise<void>
  /** Ends the process and with it everything that is known about the voices. */
  close(): Promise<void>
}

export const diarizationInferenceProcess = defineInferenceProcess<DiarizationInferenceContract>({
  artifacts: ['onnxruntime-node'],
  id: 'inference.diarization',
  entry: 'inference-diarization',
  resolveRuntimeProfile: () =>
    resolveWebGpuProfile(application.get('PreferenceService').get('feature.local_model.hardware_acceleration.enabled'))
})

@Injectable('DiarizationInferenceService')
@ServicePhase(Phase.WhenReady)
export class DiarizationInferenceService extends InferenceServiceBase<DiarizationInferenceContract> {
  constructor() {
    super(diarizationInferenceProcess, 'diarization')
  }

  /**
   * Resolves when the model is loaded. Each stream has a process of its own, so a second one waits for the end of
   * the first. Aborting `signal` ends the process at once.
   */
  async openVoiceStream(modelId: LocalModelBundleId, signal: AbortSignal): Promise<VoiceActivityStream> {
    const stream = await this.openStream(
      modelId,
      'diarize',
      () => {
        const bundle = getBuiltinBundle(modelId)
        const directory = localModelStorageService.resolveInstalledDir(bundle)
        if (!directory) throw new Error('The speaker model is not installed')
        return {
          modelPaths: { model: localModelStorageService.bundleFilePath(bundle, bundleFile(bundle, 'model'), directory) }
        }
      },
      {
        signal,
        input: { maxFrameBytes: 8192, maxBufferedBytes: 65536, maxBufferedFrames: 10, maxPendingWrites: 1 },
        output: { maxFrameBytes: 8192, maxBufferedBytes: 65536, maxBufferedFrames: 10, maxPendingWrites: 1 }
      },
      true
    )
    const frames = stream.output[Symbol.asyncIterator]()
    const first = await frames.next()
    if (first.done || first.value.metadata.type !== 'ready') {
      await stream.cancel()
      throw new Error('Telling speakers apart did not start')
    }
    const ended = stream.completed.then(() => undefined)
    // Callers learn about a failure from `activity`, and may not wait for a flush at that moment.
    void ended.catch(() => undefined)
    const flushes: (() => void)[] = []
    return {
      activity: {
        async *[Symbol.asyncIterator]() {
          try {
            for (let next = await frames.next(); !next.done; next = await frames.next()) {
              const { metadata, payload } = next.value
              if (metadata.type === 'flushed') flushes.shift()?.()
              else if (payload) yield payload
            }
          } finally {
            await frames.return?.()
          }
        }
      },
      write: async (samples) => {
        for (let offset = 0; offset < samples.length; offset += SAMPLES_PER_FRAME) {
          const part = samples.subarray(offset, offset + SAMPLES_PER_FRAME)
          await stream.write({
            metadata: { type: 'audio' },
            payload: new Uint8Array(part.buffer, part.byteOffset, part.byteLength)
          })
        }
      },
      flush: async () => {
        const flushed = new Promise<void>((resolve) => flushes.push(resolve))
        await stream.write({ metadata: { type: 'flush' } })
        await Promise.race([flushed, ended])
      },
      close: async () => {
        await stream.cancel()
        await stream.closed
      }
    }
  }
}
