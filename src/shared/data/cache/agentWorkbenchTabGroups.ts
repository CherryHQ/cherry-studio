export const AGENT_WORKBENCH_TAB_GROUPS_TEMPLATE_KEY = 'agent.workbench.tab_groups.${sessionId}' as const
export const AGENT_WORKBENCH_TAB_GROUPS_EMPTY_KEY = 'agent.workbench.tab_groups.empty' as const
export const AGENT_WORKBENCH_TAB_GROUPS_PREFIX = 'agent.workbench.tab_groups.'

const VALID_SESSION_SEGMENT_PATTERN = /^[\w-]+$/

export function isValidAgentWorkbenchSessionKeySegment(sessionId: string): boolean {
  return VALID_SESSION_SEGMENT_PATTERN.test(sessionId)
}

export function agentWorkbenchTabGroupsKey(sessionId: string): `agent.workbench.tab_groups.${string}` {
  return `agent.workbench.tab_groups.${sessionId}`
}

export function agentWorkbenchMaximizedKey(sessionId: string): `agent.workbench.maximized.${string}` {
  return `agent.workbench.maximized.${sessionId}`
}

export function extractAgentWorkbenchSessionId(concreteKey: string): string | null {
  if (!concreteKey.startsWith(AGENT_WORKBENCH_TAB_GROUPS_PREFIX)) return null
  const sessionId = concreteKey.slice(AGENT_WORKBENCH_TAB_GROUPS_PREFIX.length)
  return isValidAgentWorkbenchSessionKeySegment(sessionId) && sessionId !== 'empty' ? sessionId : null
}
