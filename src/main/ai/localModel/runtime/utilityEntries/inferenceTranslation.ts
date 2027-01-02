import type { LlmInferenceContract, LlmInitData } from '@main/ai/localModel/capabilities/llm/protocol'
import { serveUtilityProcess } from '@main/core/utilityProcess/runtime/serveUtilityProcess'

import { disposeLlm, initializeLlm, llmHandlers } from './inferenceLlmHandlers'

/** The engine of the chat process in a process of its own, so that neither can unload or crash the other. */
serveUtilityProcess<LlmInferenceContract, LlmInitData>({
  id: 'inference.translation',
  initialize: initializeLlm,
  handlers: llmHandlers,
  dispose: disposeLlm
})
