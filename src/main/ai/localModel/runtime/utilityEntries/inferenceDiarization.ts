/** Tells voices apart in a process of its own. Everything that is known about a voice is gone when it ends. */
import type { DiarizationInferenceContract } from '@main/ai/localModel/capabilities/diarization/protocol'
import type { InferenceInitData } from '@main/ai/localModel/runtime/protocol'
import { serveUtilityProcess } from '@main/core/utilityProcess/runtime/serveUtilityProcess'

import { diarizeStream } from './inferenceDiarizationHandlers'
import { applyInitData, disposeCachedResources } from './inferenceRuntime'

serveUtilityProcess<DiarizationInferenceContract, InferenceInitData>({
  id: 'inference.diarization',
  initialize: (initData) => applyInitData(initData),
  handlers: {},
  streams: { diarize: diarizeStream },
  dispose: ({ logger }) => disposeCachedResources(logger)
})
