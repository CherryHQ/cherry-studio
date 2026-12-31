import { type ComponentType, createContext, createElement, type ReactNode, Suspense, use, useMemo } from 'react'

import type { AgentPageContext, AgentSessionSummary } from '@cherrystudio/plugin-sdk/api'
import type { AgentSessionScope } from '@cherrystudio/protocol/domain/agent-session'
import type { DiffReviewTarget } from '@cherrystudio/protocol/ui/diff'
import type { SurfacePageTab } from '@shared/utils/pluginSurfaces'

export const PluginPanelTabContext = createContext<((tab: SurfacePageTab | null) => void) | null>(null)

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

const AgentSessionPluginContext = createContext<AgentSessionPluginBridgeValue>({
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
  const openRightPanel = actions?.openRightPanel ?? DEFAULT_AGENT_ACTIONS.openRightPanel
  const openDiffReview = actions?.openDiffReview ?? DEFAULT_AGENT_ACTIONS.openDiffReview
  const openFileInEditor = actions?.openFileInEditor ?? DEFAULT_AGENT_ACTIONS.openFileInEditor
  const value = useMemo<AgentSessionPluginBridgeValue>(
    () => ({
      scope,
      actions: { openRightPanel, openDiffReview, openFileInEditor }
    }),
    [scope, openRightPanel, openDiffReview, openFileInEditor]
  )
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

const AgentSurfaceContext = createContext<AgentSurface | null>(null)
export const AgentSurfaceProvider = AgentSurfaceContext.Provider

export function useAgentSessionScope(): AgentSessionScope | null {
  return use(AgentSessionPluginContext).scope
}

export function useAgentSessionActions(): AgentSessionActions {
  return use(AgentSessionPluginContext).actions
}

export function AgentConversation(props: AgentConversationProps): ReactNode {
  const surface = use(AgentSurfaceContext)
  return surface
    ? createElement(
        Suspense,
        { fallback: null },
        createElement(surface.Conversation, { ...props, key: props.sessionId })
      )
    : null
}

export function AgentChatSlot(props: AgentChatSlotProps): ReactNode {
  const surface = use(AgentSurfaceContext)
  return surface
    ? createElement(Suspense, { fallback: null }, createElement(surface.ChatSlot, { ...props, key: props.resourceId }))
    : null
}
