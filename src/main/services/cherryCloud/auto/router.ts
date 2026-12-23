import { modelRouterRegistry, type ModelRouter } from '@main/ai/routing'
import { CHERRY_CLOUD_AUTO_MODEL_ID } from '@shared/data/presets/cherryai'

import { routeCherryCloudAutoTurn } from './autoTurn'

export const cherryCloudAutoRouter: ModelRouter = {
  modelId: CHERRY_CLOUD_AUTO_MODEL_ID,
  agentConversationId: (agentSessionId) => `agent-session:${agentSessionId}`,
  route: (context) => routeCherryCloudAutoTurn(context)
}

/** Registers Auto behind the generic model-routing registry at its owner's lifecycle point. */
export function registerCherryCloudAutoRouter(): void {
  modelRouterRegistry.register(cherryCloudAutoRouter)
}
