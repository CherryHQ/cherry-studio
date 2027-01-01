import { MEL_BINS } from '@main/ai/localModel/capabilities/diarization/logMel'
import type {
  DiarizationInferenceContract,
  DiarizationModelPaths
} from '@main/ai/localModel/capabilities/diarization/protocol'
import {
  EMBEDDING_SIZE,
  type Network,
  VoiceTracker,
  WINDOW_EMBEDDINGS,
  WINDOW_ROWS
} from '@main/ai/localModel/capabilities/diarization/VoiceTracker'
import type {
  UtilityProcessLogger,
  UtilityProcessStreamHandlers
} from '@main/core/utilityProcess/runtime/serveUtilityProcess'

import { cacheResource, currentRuntimeProfile, getOnnxRuntime, withHardwareFallback } from './inferenceRuntime'

const MAX_CHUNK_BYTES = 6400
/** Leaves most of the computer to the recogniser. Waiting threads would otherwise keep their cores busy. */
const THREADS = {
  intraOpNumThreads: 2,
  interOpNumThreads: 1,
  extra: { session: { intra_op: { allow_spinning: '0' } } }
}

function loadNetwork({ model }: DiarizationModelPaths, logger: UtilityProcessLogger): Promise<{ run: Network }> {
  return cacheResource(model, async () => {
    const { InferenceSession, Tensor } = getOnnxRuntime()
    const profile = currentRuntimeProfile()
    const session = await InferenceSession.create(model, { ...profile.sessionOptions, ...THREADS })
    const run: Network = async ({ features, context }) => {
      const remembered = context.length / EMBEDDING_SIZE
      const visible = remembered + WINDOW_EMBEDDINGS
      const output = await session.run({
        input_features: new Tensor('float32', features, [1, WINDOW_ROWS, MEL_BINS]),
        cached_embeds: new Tensor('float32', context, [1, remembered, EMBEDDING_SIZE]),
        attention_mask: new Tensor('int64', new BigInt64Array(visible).fill(1n), [1, visible])
      })
      return { logits: output.logits.data, embeddings: output.chunk_embeds.data, silence: output.silence_embeds.data }
    }
    // A graphics driver shows its problems here, while there is still a choice. It also prepares the first answer.
    await run({ features: new Float32Array(WINDOW_ROWS * MEL_BINS), context: new Float32Array(0) })
    logger.info(`speaker model ready provider=${profile.id}`)
    return { run, dispose: () => session.release() }
  })
}

function readSamples(payload?: Uint8Array): Float32Array {
  if (!payload?.byteLength || payload.byteLength % 4 || payload.byteLength > MAX_CHUNK_BYTES)
    throw new Error('Invalid PCM for speaker detection')
  const samples = new Float32Array(payload.slice().buffer)
  if (!samples.every(Number.isFinite)) throw new Error('Invalid PCM for speaker detection')
  return samples
}

export const diarizeStream: UtilityProcessStreamHandlers<DiarizationInferenceContract>['diarize'] = async (
  { modelPaths },
  { input, signal, write, logger }
) => {
  const { run } = await withHardwareFallback(() => loadNetwork(modelPaths, logger), {
    logger,
    describeRequest: () => 'method=diarize'
  })
  signal.throwIfAborted()
  const tracker = new VoiceTracker(run)
  const publish = async (activity: Uint8Array) => {
    signal.throwIfAborted()
    if (activity.length) await write({ metadata: { type: 'activity' }, payload: activity })
  }
  await write({ metadata: { type: 'ready' } })
  for await (const { metadata, payload } of input) {
    signal.throwIfAborted()
    if (metadata.type === 'flush') {
      await publish(await tracker.flush())
      await write({ metadata: { type: 'flushed' } })
    } else await publish(await tracker.push(readSamples(payload)))
  }
  return null
}
