import { modelRouterRegistry, type ModelRouter } from '@main/ai/routing'
import { CHERRY_CLOUD_AUTO_MODEL_ID, CHERRY_CLOUD_PROVIDER_ID } from '@shared/data/presets/cherryai'
import { formatGatewayModelId, stripGeminiGatewayModelSuffix } from '@shared/utils/apiGateway'
import { stripClaudeContextMarker } from '@shared/utils/model'

import { routeCherryCloudAutoTurn } from './autoTurn'

const AUTO_GATEWAY_ADDRESS = formatGatewayModelId(CHERRY_CLOUD_PROVIDER_ID, 'auto')

export const cherryCloudAutoRouter: ModelRouter = {
  modelId: CHERRY_CLOUD_AUTO_MODEL_ID,
  matchesAddress: (address) =>
    stripClaudeContextMarker(stripGeminiGatewayModelSuffix(address)) === AUTO_GATEWAY_ADDRESS,
  agentConversationId: (agentSessionId) => `agent-session:${agentSessionId}`,
  route: (context) => routeCherryCloudAutoTurn(context)
}

/** Registers Auto behind the generic model-routing registry at its owner's lifecycle point. */
export function registerCherryCloudAutoRouter(): void {
  modelRouterRegistry.register(cherryCloudAutoRouter)
}
