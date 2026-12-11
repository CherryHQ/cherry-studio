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
  sendAgentPrompt(prompt: string, opts?: { readonly sessionId?: string }): Promise<boolean | void>
}

export interface AgentRightPanelResolvedInstance {
  readonly instanceKey: string
  /** Defaults to the contribution's translated `titleKey`. */
  readonly title?: ReactNode
  readonly readiness: RightPanelReadiness
  readonly headerMode?: RightPanelHeaderMode
  readonly canMaximize?: boolean
}

export interface AgentRightPanelSlotContribution extends SlotContributionBase {
  readonly widthPreset?: RightPanePublicWidthPreset
  readonly icon?: ComponentType<{ readonly className?: string }>
  readonly titleKey?: string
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

/**
 * A section contributed to the Agent session details card, rendered after the
 * host's own groups. The component owns its accordion item so it can decide its
 * own summary and body, and must render nothing when it has no data to show.
 */
export interface AgentSessionDetailsSectionContribution extends SlotContributionBase {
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
export const agentSessionDetailsSlot = defineSlot<AgentSessionDetailsSectionContribution>('agent.session.details')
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
  sendAgentPrompt: async () => false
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

export interface HostAgentSummary {
  readonly id: string
  readonly name: string
  readonly model?: string | null
}

export interface HostAgentWorkspaceSummary {
  readonly id: string
  readonly name: string
  readonly path: string
}

export interface HostAgentSessionSummary {
  readonly id: string
  readonly agentId: string | null
  readonly name: string
  readonly workspaceId: string | null
  readonly workspacePath: string | null
  readonly environmentId: string | null
  readonly environmentName: string | null
  readonly updatedAt: string | number
}

export interface CreateEmbeddedAgentSessionInput {
  readonly operationId: string
  readonly agentId: string
  readonly name: string
  readonly workspaceId: string
  readonly provisioner?: {
    readonly pluginId: string
    readonly provisionerId: string
    readonly options: unknown
  }
}

export interface EmbeddedAgentChatProps {
  readonly sessionId: string
  readonly toolbar?: ReactNode
  readonly className?: string
}

export interface EmbeddedProvisionProgress {
  readonly stageKey: string
  readonly completed?: number
  readonly total?: number
}

export interface AgentHostCapabilities {
  listAgents(): Promise<readonly HostAgentSummary[]>
  listWorkspaces(): Promise<readonly HostAgentWorkspaceSummary[]>
  pickFolder(): Promise<string | null>
  registerWorkspace(path: string, name?: string): Promise<HostAgentWorkspaceSummary>
  getSession(sessionId: string): Promise<HostAgentSessionSummary | null>
  createSession(input: CreateEmbeddedAgentSessionInput): Promise<HostAgentSessionSummary>
  subscribeProvisionProgress(operationId: string, listener: (progress: EmbeddedProvisionProgress) => void): () => void
  openSessionInHost(sessionId: string): void
  /**
   * Opens the host permanent-deletion confirmation for an embedded session,
   * including risk inspection and removal of any bound isolated workspace
   * environment (e.g. Git Worktree). Resolves `true` if deleted.
   */
  deleteSessionWithCleanup?(sessionId: string): Promise<boolean>
  readonly EmbeddedChat: ComponentType<EmbeddedAgentChatProps>
}

const AgentHostContext = createContext<AgentHostCapabilities | null>(null)

export function AgentHostProvider({
  capabilities,
  children
}: {
  readonly capabilities: AgentHostCapabilities | null
  readonly children: ReactNode
}): ReactNode {
  return createElement(AgentHostContext, { value: capabilities }, children)
}

export function useAgentHost(): AgentHostCapabilities | null {
  return use(AgentHostContext)
}
