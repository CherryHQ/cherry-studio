import { application } from '@application'
import { loggerService } from '@logger'
import { Injectable, Phase, ServicePhase } from '@main/core/lifecycle'
import type { UtilityProcessClient } from '@main/core/utilityProcess/types'
import { isUtilityProcessError } from '@main/core/utilityProcess/UtilityProcessError'
import { DIARIZATION_CIRCUIT_CACHE_KEY, type LocalModelBundleId } from '@shared/data/presets/localModel'

import { localModelStorageService } from '../../installation/LocalModelStorageService'
import { bundleFile, getBuiltinBundle } from '../../installation/modelBundles'
import { CPU_LOCAL_INFERENCE_PROFILE, resolveWebGpuProfile } from '../../runtime/inferenceAcceleration'
import { defineInferenceProcess } from '../../runtime/inferenceProcess'
import { InferenceServiceBase } from '../../runtime/InferenceServiceBase'
import type { LocalInferenceRuntimeProfile } from '../../runtime/protocol'
import type { DiarizationInferenceContract } from './protocol'

const SAMPLES_PER_FRAME = 1600
const logger = loggerService.withContext('DiarizationInferenceService')
const streamLimits = { maxFrameBytes: 8192, maxBufferedBytes: 65536, maxBufferedFrames: 10, maxPendingWrites: 1 }

type DiarizationWorkerStream = Awaited<ReturnType<UtilityProcessClient<DiarizationInferenceContract>['openStream']>>
type VoiceActivityFrames = AsyncIterator<DiarizationInferenceContract['streams']['diarize']['output']>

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

export interface VoiceActivityOpening extends Promise<VoiceActivityStream> {
  /** Resolves once this opening can no longer start a process and its worker, if any, has exited. */
  readonly closed: Promise<void>
}

@Injectable('DiarizationInferenceService')
@ServicePhase(Phase.WhenReady)
export class DiarizationInferenceService extends InferenceServiceBase<DiarizationInferenceContract> {
  private readonly profiles: { launched?: LocalInferenceRuntimeProfile; cpuOnly: boolean }
  private readonly preferredProfile: () => LocalInferenceRuntimeProfile

  constructor() {
    const profiles: DiarizationInferenceService['profiles'] = { cpuOnly: false }
    const preferredProfile = () =>
      resolveWebGpuProfile(
        !profiles.cpuOnly &&
          application.get('PreferenceService').get('feature.local_model.hardware_acceleration.enabled')
      )
    super(
      defineInferenceProcess<DiarizationInferenceContract>({
        artifacts: ['onnxruntime-node'],
        id: 'inference.diarization',
        entry: 'inference-diarization',
        resolveRuntimeProfile: () => profiles.launched ?? preferredProfile()
      }),
      'diarization'
    )
    this.profiles = profiles
    this.preferredProfile = preferredProfile
  }

  override terminate({ resetFailures = false } = {}): Promise<void> {
    return super.terminate({ resetFailures, waitForExit: true })
  }

  override removeModelThen<T>(modelId: LocalModelBundleId, after: () => Promise<T>): Promise<T> {
    return super.removeModelThen(
      modelId,
      async () => {
        const result = await after()
        application.get('CacheService').setShared(DIARIZATION_CIRCUIT_CACHE_KEY, false)
        return result
      },
      { resetFailures: true }
    )
  }

  /** A stream owns the inference queue through startup, any fallback, and confirmed process exit. */
  openVoiceStream(modelId: LocalModelBundleId, signal: AbortSignal): VoiceActivityOpening {
    const ready = Promise.withResolvers<VoiceActivityStream>()
    const abort = () => ready.reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
    let admitted = false
    const work: Promise<void> = this.dispatch(
      modelId,
      signal,
      async (lifetime) => {
        admitted = true
        let modelReady = false
        let healthy = false
        try {
          const { stream, frames } = await this.openWorker(modelId, lifetime)
          modelReady = true
          ready.resolve(this.voiceActivity(stream, frames, closed))
          await stream.completed
          healthy = true
        } catch (error) {
          // A clean end after readiness breaks a run of consecutive failures, even when it cancels the stream.
          healthy =
            modelReady &&
            ((lifetime.aborted && error === lifetime.reason) ||
              (error instanceof DOMException && error.name === 'AbortError'))
          this.publishCircuitState(error)
          ready.reject(error)
        } finally {
          await this.terminate({ resetFailures: healthy })
          this.profiles.launched = undefined
        }
      },
      false,
      0
    )
    const closed = work
      .catch((error: unknown) => {
        ready.reject(error)
        if (admitted) throw error
      })
      .finally(() => signal.removeEventListener('abort', abort))
    void closed.catch(() => undefined)
    return Object.assign(ready.promise, { closed })
  }

  private async openWorker(modelId: LocalModelBundleId, signal: AbortSignal) {
    const profile = this.preferredProfile()
    this.profiles.launched = profile
    try {
      return await this.waitForModel(modelId, signal)
    } catch (error) {
      signal.throwIfAborted()
      if (profile.id !== 'webgpu' || !isUtilityProcessError(error) || error.intentional !== false) throw error
      // No audio can have reached the worker here. The CPU starts with its own failure budget.
      this.profiles.cpuOnly = true
      await this.client.stop({ resetFailures: true })
      signal.throwIfAborted()
      this.profiles.launched = CPU_LOCAL_INFERENCE_PROFILE
      logger.warn('Speaker model process exited before WebGPU was ready; using CPU', { exitCode: error.exitCode })
      return this.waitForModel(modelId, signal)
    }
  }

  private async waitForModel(modelId: LocalModelBundleId, signal: AbortSignal) {
    const bundle = getBuiltinBundle(modelId)
    const directory = localModelStorageService.resolveInstalledDir(bundle)
    if (!directory) throw new Error('The speaker model is not installed')
    const model = localModelStorageService.bundleFilePath(bundle, bundleFile(bundle, 'model'), directory)
    const stream = await this.client.openStream(
      'diarize',
      { modelPaths: { model } },
      { signal, input: streamLimits, output: streamLimits }
    )
    const frames = stream.output[Symbol.asyncIterator]()
    const first = await frames.next()
    if (first.done || first.value.metadata.type !== 'ready') throw new Error('Telling speakers apart did not start')
    signal.throwIfAborted()
    return { stream, frames }
  }

  private publishCircuitState(error: unknown): void {
    if (isUtilityProcessError(error) && error.circuitOpen) {
      application.get('CacheService').setShared(DIARIZATION_CIRCUIT_CACHE_KEY, true)
    }
  }

  private voiceActivity(
    stream: DiarizationWorkerStream,
    frames: VoiceActivityFrames,
    closed: Promise<void>
  ): VoiceActivityStream {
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
        void stream.cancel()
        await closed
      }
    }
  }
}
