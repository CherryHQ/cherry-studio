import { buildAgentSessionTopicId } from './agentSessionTopic'

export const AGENT_SESSION_STREAM_TOPIC_CACHE_KEY = (sessionId: string) =>
  `agent.session.stream_topic.${sessionId}` as const

export function resolveSessionStream(
  id: string,
  read: (key: ReturnType<typeof AGENT_SESSION_STREAM_TOPIC_CACHE_KEY>) => string | null | undefined
) {
  return read(AGENT_SESSION_STREAM_TOPIC_CACHE_KEY(id)) ?? buildAgentSessionTopicId(id)
}
