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

export interface AgentRightPanelLauncherMetadata {
  /** Translation key resolved in `plugin:<pluginId>` (fallback `'translation'`), or omit when using `label`. */
  readonly labelKey?: string
  /** Direct localized label when a plugin does not supply `labelKey`. */
  readonly label?: string
  /** Icon rendered in the workbench launcher tile, pinned toolbar shortcut, and customization list. */
  readonly icon: ComponentType<{ readonly className?: string }>
  /** Default grid sort order (built-ins use 10–40; defaults to contribution.order ?? 100). */
  readonly defaultOrder?: number
}

export interface AgentRightPanelSlotContribution extends SlotContributionBase {
  readonly widthPreset?: RightPanePublicWidthPreset
  readonly launcher?: AgentRightPanelLauncherMetadata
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

export interface AgentWorkspaceProvisionerOptionsProps {
  readonly parentPath: string
  readonly value: unknown
  /** `options` must satisfy the server provisioner's `optionsSchema`. */
  readonly onChange: (options: unknown) => void
  readonly disabled?: boolean
}

/**
 * Controlled inline options control shown beside the empty-session workspace mode
 * selector before the host provisions a derived workspace with this plugin's
 * provisioner. Without a contribution the host provisions with `{}` options.
 */
export interface AgentWorkspaceProvisionerOptionsContribution extends SlotContributionBase {
  readonly provisionerId: string
  readonly component: ComponentType<AgentWorkspaceProvisionerOptionsProps>
}

export interface AgentWorkspaceInlineStatusProps {
  readonly workspacePath: string
  readonly isIsolated: boolean
}

/**
 * Compact inline status indicator rendered beside the empty-session workspace
 * mode selector when the session runs on the current working copy or an
 * isolated workspace environment.
 */
export interface AgentWorkspaceInlineStatusContribution extends SlotContributionBase {
  readonly component: ComponentType<AgentWorkspaceInlineStatusProps>
}

export const agentRightPanelSlot = defineSlot<AgentRightPanelSlotContribution>('agent.rightPanel')
export const agentSessionHeaderSlot = defineSlot<AgentSessionListSlotContribution>('agent.session.header')
export const agentSessionSidebarBadgeSlot = defineSlot<AgentSessionListSlotContribution>('agent.session.sidebarBadge')
export const agentWorkspaceProvisionerOptionsSlot = defineSlot<AgentWorkspaceProvisionerOptionsContribution>(
  'agent.workspace.provisionerOptions'
)
export const agentWorkspaceInlineStatusSlot =
  defineSlot<AgentWorkspaceInlineStatusContribution>('agent.workspace.inlineStatus')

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
