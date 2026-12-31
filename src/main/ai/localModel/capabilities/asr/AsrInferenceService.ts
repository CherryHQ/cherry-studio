import { Injectable, Phase, ServicePhase } from '@main/core/lifecycle'
import type { SpeechPcmChunk } from '@shared/ai/voice'
import type { LocalModelBundleId } from '@shared/data/presets/localModel'

import { CPU_LOCAL_INFERENCE_PROFILE } from '../../runtime/inferenceAcceleration'
import { type AsrInferenceContract, defineInferenceProcess } from '../../runtime/inferenceProcess'
import { InferenceServiceBase } from '../../runtime/InferenceServiceBase'
import { resolveAsrModelPaths } from './modelPaths'
import {
  AsrEngine,
  type AsrSegment,
  type AsrTranscribeSource,
  type RecognitionSegment,
  type RecognitionUpdate,
  type RecognizedWord,
  type SpeechDetection
} from './protocol'

const SAMPLES_PER_FRAME = 1600

/** Recognition while people speak. The model is loaded, so audio can be written at once. */
export interface LiveRecognition {
  /** Single consumer. Each version of a segment replaces the one before it. */
  readonly updates: AsyncIterable<RecognitionUpdate>
  /** The segments among `updates`, for a consumer that needs nothing else. */
  readonly segments: AsyncIterable<RecognitionSegment>
  /** Settles after the last segment, or rejects with the failure. */
  readonly completed: Promise<void>
  /** Resolves once the recogniser is free again. */
  readonly closed: Promise<void>
  /** Takes mono 16 kHz audio without gaps. Waits while the recogniser is behind. */
  write(chunk: SpeechPcmChunk): Promise<void>
  /** Ends the open segment and keeps the stream, for example while the user pauses. */
  settle(): Promise<void>
  /** Ends the open segment and the stream. */
  finish(): Promise<void>
}

export const asrInferenceProcess = defineInferenceProcess<AsrInferenceContract>({
  artifacts: ['sherpa-onnx', 'mlx-node'],
  id: 'inference.asr',
  entry: 'inference-asr',
  // The recognizer lives in the child and can take several seconds to reload between dictations.
  idleTimeoutMs: 10 * 60_000,
  resolveRuntimeProfile: () => CPU_LOCAL_INFERENCE_PROFILE
})

@Injectable('AsrInferenceService')
@ServicePhase(Phase.WhenReady)
export class AsrInferenceService extends InferenceServiceBase<AsrInferenceContract> {
  constructor() {
    super(asrInferenceProcess, 'asr')
  }

  stream(modelId: LocalModelBundleId, sampleRate: number, signal: AbortSignal) {
    return this.openStream(
      modelId,
      'transcribe',
      () => {
        const model = resolveAsrModelPaths(modelId)
        if (model.engine !== AsrEngine.Mlx) throw new Error('Unsupported streaming ASR model')
        return { modelDir: model.modelDir, sampleRate }
      },
      {
        signal,
        input: { maxFrameBytes: 8192, maxBufferedBytes: 65536, maxBufferedFrames: 10, maxPendingWrites: 1 },
        output: { maxFrameBytes: 262144, maxBufferedBytes: 524288, maxBufferedFrames: 2, maxPendingWrites: 1 }
      }
    )
  }

  /** Resolves when the model is loaded. Aborting `signal` stops the recognition process. */
  async recognize(
    modelId: LocalModelBundleId,
    signal: AbortSignal,
    detection?: SpeechDetection
  ): Promise<LiveRecognition> {
    const stream = await this.openStream(
      modelId,
      'recognize',
      () => {
        const model = resolveAsrModelPaths(modelId)
        if (model.engine !== AsrEngine.SherpaStreaming) throw new Error('Unsupported live ASR model')
        return { modelPaths: model.modelPaths, detection }
      },
      {
        signal,
        input: { maxFrameBytes: 8192, maxBufferedBytes: 65536, maxBufferedFrames: 10, maxPendingWrites: 1 },
        output: { maxFrameBytes: 262144, maxBufferedBytes: 524288, maxBufferedFrames: 2, maxPendingWrites: 1 }
      }
    )
    const frames = stream.output[Symbol.asyncIterator]()
    const first = await frames.next()
    if (first.done || first.value.metadata.type !== 'ready') {
      await stream.cancel()
      throw new Error('Live recognition did not start')
    }
    const decoder = new TextDecoder()
    const completed = stream.completed.then(() => undefined)
    // Callers may stop after a failed write and never look at this promise.
    void completed.catch(() => undefined)
    const updates: AsyncIterable<RecognitionUpdate> = {
      async *[Symbol.asyncIterator]() {
        try {
          for (let next = await frames.next(); !next.done; next = await frames.next()) {
            const { metadata, payload } = next.value
            if (metadata.type === 'ready') throw new Error('Unexpected recognition event')
            if (metadata.type !== 'segment') {
              yield metadata
              continue
            }
            const { type, ...segment } = metadata
            const words: RecognizedWord[] = JSON.parse(decoder.decode(payload))
            yield { type, segment: { ...segment, words, text: words.map((word) => word.text).join('') } }
          }
        } finally {
          await frames.return?.()
        }
      }
    }
    return {
      updates,
      segments: {
        async *[Symbol.asyncIterator]() {
          for await (const update of updates) if (update.type === 'segment') yield update.segment
        }
      },
      completed,
      closed: stream.closed,
      write: async ({ startFrame, samples }) => {
        for (let offset = 0; offset < samples.length; offset += SAMPLES_PER_FRAME) {
          const part = samples.subarray(offset, offset + SAMPLES_PER_FRAME)
          await stream.write({
            metadata: { type: 'audio', startFrame: startFrame + offset },
            payload: new Uint8Array(part.buffer, part.byteOffset, part.byteLength)
          })
        }
      },
      settle: () => stream.write({ metadata: { type: 'settle' } }),
      finish: () => stream.finishInput()
    }
  }

  async transcribe(
    modelId: LocalModelBundleId,
    source: AsrTranscribeSource,
    signal?: AbortSignal
  ): Promise<{ text: string; segments: AsrSegment[] }> {
    return this.run(
      modelId,
      'transcribe',
      () => {
        const model = resolveAsrModelPaths(modelId)
        if (model.engine === AsrEngine.Mlx) {
          if (source.kind !== 'samples') throw new Error('MLX ASR requires decoded PCM')
          return { ...model, source }
        }
        if (model.engine === AsrEngine.SherpaStreaming) throw new Error('Use recognize() for this model')
        return { ...model, source }
      },
      { signal }
    )
  }
}
