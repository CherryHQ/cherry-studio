export type GlobalSearchAgentSessionSelectionPayload = {
  targetTabId: string
  sessionId: string
}

export type GlobalSearchAgentSessionMessageSelectionPayload = GlobalSearchAgentSessionSelectionPayload & {
  messageId: string
}

export function isGlobalSearchSelectionForTab(
  payload: { targetTabId?: string } | null | undefined,
  currentTabId: string | null | undefined
) {
  return !!currentTabId && !!payload?.targetTabId && payload.targetTabId === currentTabId
}
