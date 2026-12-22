import { cacheService } from '@renderer/data/CacheService'
import { resolveSessionStream } from '@shared/ai/agentSessionStreamTopic'
import { classifyTurn } from '@shared/ai/transport'

export function isAgentSessionBusy(sessionId: string): boolean {
  const topicId = resolveSessionStream(sessionId, (key) => cacheService.getShared(key))
  const entry = cacheService.getShared(`topic.stream.statuses.${topicId}` as const)
  const flags = classifyTurn(entry?.status)
  return flags.isStreamLive || flags.isAwaitingApproval || (entry?.awaitingApprovalAnchors?.length ?? 0) > 0
}
