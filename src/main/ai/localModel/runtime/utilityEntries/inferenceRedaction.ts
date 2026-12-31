/**
 * Redaction NER inference entry (AstrLink Guard ONNX INT8), one process per app.
 */

import type { RedactionInferenceContract } from '@main/ai/localModel/runtime/inferenceProcess'
import type { InferenceInitData } from '@main/ai/localModel/runtime/protocol'
import { serveUtilityProcess } from '@main/core/utilityProcess/runtime/serveUtilityProcess'

import { redactionHandlers } from './inferenceRedactionHandlers'
import { applyInitData, disposeCachedResources } from './inferenceRuntime'

serveUtilityProcess<RedactionInferenceContract, InferenceInitData>({
  id: 'inference.redaction',
  initialize: (initData) => applyInitData(initData),
  handlers: redactionHandlers,
  dispose: ({ logger }) => disposeCachedResources(logger)
})
