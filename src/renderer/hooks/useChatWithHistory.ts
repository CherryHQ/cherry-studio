import { useProjectedStream } from './useStreamCommands'
import { useTopicDbRefreshOnAwaitingApproval, useTopicStreamStatus } from './useTopicStreamStatus'

export function useChatWithHistory(topicId: string, refresh: () => Promise<void>, onError?: (error: Error) => void) {
  // Execution-level failures for persistent chat are reported once via useTopicCompletion -> useConversationErrorToasts.
  // Keep command-dispatch errors (e.g. regenerate hitting PROVIDER_DISABLED) routed to onError without duplicating reply toasts.
  const stream = useProjectedStream(topicId, onError, { reportExecutionErrors: false })
  const { activeExecutions } = useTopicStreamStatus(topicId)
  useTopicDbRefreshOnAwaitingApproval(topicId, refresh)
  return { ...stream, activeExecutions }
}
