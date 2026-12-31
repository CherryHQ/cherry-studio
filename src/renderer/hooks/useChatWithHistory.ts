import { useProjectedStream } from './useStreamCommands'
import { useTopicDbRefreshOnAwaitingApproval, useTopicStreamStatus } from './useTopicStreamStatus'

export function useChatWithHistory(topicId: string, refresh: () => Promise<void>) {
  const stream = useProjectedStream(topicId)
  const { activeExecutions } = useTopicStreamStatus(topicId)
  useTopicDbRefreshOnAwaitingApproval(topicId, refresh)
  return { ...stream, activeExecutions }
}
