import type { AgentApi } from '@cherrystudio/plugin-sdk/api'
import { cacheService } from '@renderer/data/CacheService'
import { ipcApi } from '@renderer/ipc'
import { AGENT_SESSION_STREAM_TOPIC_CACHE_KEY } from '@shared/ai/agentSessionStreamTopic'
import { buildAgentSessionTopicId } from '@shared/ai/agentSessionTopic'
import { withPageContext } from '@shared/ai/pluginAgent'
import { classifyTurn } from '@shared/ai/transport'

function streamTopic(sessionId: string) {
  return cacheService.getShared(AGENT_SESSION_STREAM_TOPIC_CACHE_KEY(sessionId)) ?? buildAgentSessionTopicId(sessionId)
}

export const agentTurns: AgentApi['turns'] = {
  async submit(sessionId, text, context) {
    const result = await ipcApi.request('ai.stream.open', {
      trigger: 'submit-message',
      topicId: buildAgentSessionTopicId(sessionId),
      userMessageParts: withPageContext([{ type: 'text', text }], context)
    })
    return result.mode !== 'blocked'
  },
  async cancel(sessionId) {
    await ipcApi.request('ai.stream.abort', { topicId: streamTopic(sessionId) })
  }
}

export function isAgentSessionBusy(sessionId: string): boolean {
  const topicId = streamTopic(sessionId)
  const entry = cacheService.getShared(`topic.stream.statuses.${topicId}` as const)
  const flags = classifyTurn(entry?.status)
  return flags.isStreamLive || flags.isAwaitingApproval || (entry?.awaitingApprovalAnchors?.length ?? 0) > 0
}
