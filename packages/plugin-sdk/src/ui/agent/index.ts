import { type ComponentType, createContext, createElement, type ReactNode, use } from 'react'

import type { AgentSessionScope } from '@cherrystudio/protocol/domain/agent-session'
import type {
  DiffFileChangeKind,
  DiffFileContent,
  DiffFileFullContents,
  DiffFileHunk,
  DiffFileSummary,
  DiffReviewTarget,
  DiffScopeDescriptor,
  DiffScopeGroup,
  DiffScopeKind
} from '@cherrystudio/protocol/ui/diff'
import type {
  RightPanePublicWidthPreset,
  RightPanelHeaderMode,
  RightPanelReadiness
} from '@cherrystudio/protocol/ui/right-panel'

import {
  type AnyContractRouter,
  type ContractRouterClient,
  defineExtensionPoint,
  type DeclarativeOptionsSchema,
  defineSlot,
  defineMenu,
  type PluginIconComponent,
  type PluginSvgIcon,
  type ViewRenderer,
  type SlotContributionBase
} from '..'

export type {
  AgentSessionScope,
  DiffFileChangeKind,
  DiffFileContent,
  DiffFileFullContents,
  DiffFileHunk,
  DiffFileSummary,
  DiffReviewTarget,
  DiffScopeDescriptor,
  DiffScopeGroup,
  DiffScopeKind,
  RightPanelHeaderMode,
  RightPanelReadiness,
  RightPanePublicWidthPreset
}

export interface AgentSessionActions {
  openRightPanel(panelId: string): void
  openDiffReview(target?: DiffReviewTarget): void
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

export const agentSessionMenu = defineMenu('agent.session.context')
export const agentMessageFooterMenu = defineMenu('agent.message.footer')
export const agentMessageContextMenu = defineMenu('agent.message.context')
export const agentForkTargetsMenu = defineMenu('agent.session.forkTargets')

export interface AgentRightPanelProps {
  readonly active: boolean
  readonly panelId: string
  readonly scope: AgentSessionScope
}

export type AgentRightPanelSlotContribution = SlotContributionBase & {
  readonly whenHidden?: 'close' | 'keep'
  readonly widthPreset?: RightPanePublicWidthPreset
  readonly icon?: PluginIconComponent
  readonly svgIcon?: PluginSvgIcon
  readonly titleKey?: string
  readonly resolve: (scope: AgentSessionScope) => AgentRightPanelResolvedInstance | null
} & (
    | { readonly component: ComponentType<AgentRightPanelProps>; readonly view?: never }
    | { readonly component?: never; readonly view: Exclude<ViewRenderer<AgentRightPanelProps>, { mode: 'schema' }> }
  )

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
  readonly intent?: 'create' | 'fork'
  readonly sourceWorkingDirectory?: string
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
export type AgentWorkspaceProvisionerOptionsContribution = SlotContributionBase & {
  readonly provisionerId: string
} & (
    | { readonly component: ComponentType<AgentWorkspaceProvisionerOptionsProps>; readonly schema?: never }
    | { readonly schema: DeclarativeOptionsSchema; readonly component?: never }
  )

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

export interface AgentDiffSourceContext {
  readonly scope: AgentSessionScope
  readonly signal?: AbortSignal
  readonly createRpcClient?: <TContract extends AnyContractRouter>() => ContractRouterClient<TContract>
  readonly t?: (key: string, vars?: Record<string, unknown>) => string
}

export interface AgentDiffHeaderActionProps {
  readonly scope: AgentSessionScope
  readonly scopeDescriptor: DiffScopeDescriptor
  readonly files: readonly DiffFileSummary[]
  readonly selectedFile: DiffFileSummary | null
  readonly refresh: () => void
}

export interface AgentDiffFileActionProps {
  readonly scope: AgentSessionScope
  readonly scopeDescriptor: DiffScopeDescriptor
  readonly file: DiffFileSummary
  readonly refresh: () => void
}

/**
 * Domain-neutral diff source contributed into the host diff review panel.
 * Plugins supply scope metadata, file summaries, lazy per-file diffs, and
 * optional action controls while the host owns diff rendering and navigation.
 */
export interface AgentDiffSourceContribution extends SlotContributionBase {
  listScopes(ctx: AgentDiffSourceContext): Promise<readonly DiffScopeDescriptor[]> | readonly DiffScopeDescriptor[]
  listFiles(ctx: AgentDiffSourceContext, scopeId: string): Promise<readonly DiffFileSummary[]>
  loadFileDiff(
    ctx: AgentDiffSourceContext,
    scopeId: string,
    file: DiffFileSummary,
    options?: { readonly ignoreWhitespace?: boolean; readonly full?: boolean }
  ): Promise<DiffFileContent>
  loadFileContents?(
    ctx: AgentDiffSourceContext,
    scopeId: string,
    file: DiffFileSummary
  ): Promise<DiffFileFullContents | null>
  subscribe?(scope: AgentSessionScope, onChange: () => void): () => void
  readonly headerActions?: ComponentType<AgentDiffHeaderActionProps>
  readonly fileActions?: ComponentType<AgentDiffFileActionProps>
}

export const agentDiffSourcePoint = defineExtensionPoint<AgentDiffSourceContribution>('agent.diffSource')

export interface AgentSessionPluginBridgeValue {
  readonly scope: AgentSessionScope | null
  readonly actions: AgentSessionActions
}

const DEFAULT_AGENT_ACTIONS: AgentSessionActions = {
  openRightPanel: () => {},
  openDiffReview: () => {},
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
