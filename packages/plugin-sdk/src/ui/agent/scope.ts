import { type ComponentType, createContext, createElement, type ReactNode } from 'react'

import type { AgentSessionScope } from '@cherrystudio/protocol/domain/agent-session'
import type { DiffReviewTarget } from '@cherrystudio/protocol/ui/diff'

import type { AgentPageContext, AgentSessionSummary } from '../../api'

export interface AgentSessionActions {
  openRightPanel(panelId: string): void
  openDiffReview(target?: DiffReviewTarget): void
  openFileInEditor(filePath: string, line?: number): void
}

export interface AgentSessionPluginBridgeValue {
  readonly scope: AgentSessionScope | null
  readonly actions: AgentSessionActions
}

const DEFAULT_AGENT_ACTIONS: AgentSessionActions = {
  openRightPanel: () => {},
  openDiffReview: () => {},
  openFileInEditor: () => {}
}

export const AgentSessionPluginContext = createContext<AgentSessionPluginBridgeValue>({
  scope: null,
  actions: DEFAULT_AGENT_ACTIONS
})

export function AgentSessionPluginProvider({
  scope,
  actions,
  children
}: {
  readonly scope: AgentSessionScope | null
  readonly actions?: Partial<AgentSessionActions>
  readonly children: ReactNode
}): ReactNode {
  const value: AgentSessionPluginBridgeValue = {
    scope,
    actions: { ...DEFAULT_AGENT_ACTIONS, ...actions }
  }
  return createElement(AgentSessionPluginContext, { value }, children)
}

export interface AgentConversationProps {
  readonly sessionId: string
  readonly toolbar?: ReactNode
  readonly className?: string
  readonly getContext?: () => readonly AgentPageContext[]
}

export interface AgentChatSlotProps extends Omit<AgentConversationProps, 'sessionId'> {
  readonly resourceId: string
  readonly sessionId?: string
  readonly name: string
  readonly onSessionCreated?: (session: AgentSessionSummary) => void
}

export interface AgentSurface {
  readonly ChatSlot: ComponentType<AgentChatSlotProps>
  readonly Conversation: ComponentType<AgentConversationProps>
}

export const AgentSurfaceContext = createContext<AgentSurface | null>(null)
export const AgentSurfaceProvider = AgentSurfaceContext.Provider
