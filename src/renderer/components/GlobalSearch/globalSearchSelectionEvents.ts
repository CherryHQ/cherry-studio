import type { Topic } from '@renderer/types/topic'

export type GlobalSearchTopicSelectionPayload = {
  targetTabId: string
  topic: Topic
}

export type GlobalSearchTopicMessageSelectionPayload = GlobalSearchTopicSelectionPayload & {
  messageId: string
}

// A new tab may mount after the next animation frame. Keep only its latest selection until consumed.
export const globalSearchAgentSessionKey = (tabId: string) => `navigation.global-search.agent-session.${tabId}`

export type GlobalSearchAgentSessionMessageSelectionPayload = {
  targetTabId: string
  sessionId: string
  messageId: string
}

export function isGlobalSearchSelectionForTab(
  payload: { targetTabId?: string } | null | undefined,
  currentTabId: string | null | undefined
) {
  return !!currentTabId && !!payload?.targetTabId && payload.targetTabId === currentTabId
}
