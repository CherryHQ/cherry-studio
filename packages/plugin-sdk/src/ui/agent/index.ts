import { type ComponentType, createContext, createElement, type ReactNode, use } from 'react'

import type { AgentSessionScope } from '@cherrystudio/protocol/domain/agent-session'
import type {
  RightPanePublicWidthPreset,
  RightPanelHeaderMode,
  RightPanelReadiness
} from '@cherrystudio/protocol/ui/right-panel'

import { defineSlot, type SlotContributionBase } from '..'

export type { AgentSessionScope, RightPanelHeaderMode, RightPanelReadiness, RightPanePublicWidthPreset }

export interface AgentSessionActions {
  openRightPanel(panelId: string): void
  openFileInEditor(filePath: string, line?: number): void
  sendAgentPrompt(prompt: string, opts?: { readonly sessionId?: string }): Promise<void>
}

export interface AgentRightPanelResolvedInstance {
  readonly instanceKey: string
  readonly title: ReactNode
  readonly readiness: RightPanelReadiness
  readonly headerMode?: RightPanelHeaderMode
  readonly canMaximize?: boolean
}

export interface AgentRightPanelSlotContribution extends SlotContributionBase {
  readonly widthPreset?: RightPanePublicWidthPreset
  readonly resolve: (scope: AgentSessionScope) => AgentRightPanelResolvedInstance | null
  readonly component: ComponentType<{
    readonly active: boolean
    readonly panelId: string
    readonly scope: AgentSessionScope
  }>
}

export interface AgentSessionListSlotContribution extends SlotContributionBase {
  readonly when?: string
  readonly component: ComponentType<{ readonly scope: AgentSessionScope }>
}

export interface AgentSessionCreateOptionContribution<TOption = Record<string, unknown>> extends SlotContributionBase {
  readonly isApplicable: (workspacePath: string) => boolean
  readonly component: ComponentType<{
    readonly workspacePath: string
    readonly value: TOption | undefined
    readonly onChange: (next: TOption | undefined) => void
  }>
}

export const agentRightPanelSlot = defineSlot<AgentRightPanelSlotContribution>('agent.rightPanel')
export const agentSessionHeaderSlot = defineSlot<AgentSessionListSlotContribution>('agent.session.header')
export const agentSessionSidebarBadgeSlot = defineSlot<AgentSessionListSlotContribution>('agent.session.sidebarBadge')
export const agentSessionCreateOptionsSlot =
  defineSlot<AgentSessionCreateOptionContribution>('agent.session.createOptions')

export interface AgentSessionPluginBridgeValue {
  readonly scope: AgentSessionScope | null
  readonly actions: AgentSessionActions
}

const DEFAULT_AGENT_ACTIONS: AgentSessionActions = {
  openRightPanel: () => {},
  openFileInEditor: () => {},
  sendAgentPrompt: async () => {}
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
  const value: AgentSessionPluginBridgeValue = {
    scope,
    actions: { ...DEFAULT_AGENT_ACTIONS, ...actions }
  }
  return createElement(AgentSessionPluginContext, { value }, children)
}

export function useAgentSessionScope(): AgentSessionScope | null {
  return use(AgentSessionPluginContext).scope
}

export function useAgentSessionActions(): AgentSessionActions {
  return use(AgentSessionPluginContext).actions
}
