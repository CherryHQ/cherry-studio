import { lazy, type ReactNode } from 'react'

import { AgentSurfaceProvider } from '@renderer/hooks/plugins/agentScope'

const AgentConversation = lazy(() => import('./AgentConversation'))
const ChatSlot = lazy(() => import('./AgentChatSlot'))
const surface = {
  Conversation: AgentConversation,
  ChatSlot
}

export function CherryAgentSurfaceProvider({ children }: { readonly children: ReactNode }): ReactNode {
  return <AgentSurfaceProvider value={surface}>{children}</AgentSurfaceProvider>
}
