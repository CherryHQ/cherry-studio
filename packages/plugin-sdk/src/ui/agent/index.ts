import { type ComponentType, createElement, Suspense, type ReactNode, use } from 'react'

import type { AgentSessionEnvironmentScope, AgentSessionScope } from '@cherrystudio/protocol/domain/agent-session'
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
import {
  type AgentChatSlotProps,
  type AgentConversationProps,
  type AgentSessionActions,
  AgentSessionPluginContext,
  AgentSurfaceContext
} from './scope'

export type {
  AgentChatSlotProps,
  AgentConversationProps,
  AgentSessionActions,
  AgentSessionEnvironmentScope,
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

/**
 * Formats a provisioned workspace environment name for display. Older VCS worktree
 * environments stored "<project> (<branch>)"; show the branch detail alone because
 * the project name is displayed separately.
 */
export function formatWorkspaceEnvironmentName(name: string): string {
  if (!name.endsWith(')')) return name
  const open = name.lastIndexOf(' (')
  if (open <= 0) return name
  const detail = name.slice(open + 2, -1).trim()
  return detail || name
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
  /** Opt into overview shortcuts independently of workbench order. */
  readonly overview?: { readonly order?: number; readonly defaultVisible?: boolean }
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
 * A badge contributed into Agent session sidebar rows and surfaced in the
 * sidebar Show menu. Components must return `null` when they have nothing to display.
 */
export interface AgentSessionSidebarBadgeSlotContribution extends AgentSessionListSlotContribution {
  /** Plugin i18n key for the toggle label in the sidebar Show menu. Falls back to `id`. */
  readonly labelKey?: string
  readonly icon?: PluginIconComponent
  readonly svgIcon?: PluginSvgIcon
  /** Whether this badge is shown before the user explicitly toggles it. Defaults to `false`. */
  readonly defaultVisible?: boolean
}

/** Return null for empty data. Use renderSection for host layout once data is available. */
export interface AgentSessionDetailsSectionContribution extends SlotContributionBase {
  readonly labelKey?: string
  readonly icon?: PluginIconComponent
  readonly defaultVisible?: boolean
  readonly component: ComponentType<{
    readonly scope: AgentSessionScope
    readonly renderSection?: (body: ReactNode, count?: ReactNode) => ReactNode
  }>
}

export interface AgentWorkspaceProvisionerOptionsProps {
  readonly workspaceId?: string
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

export interface AgentWorkspaceSettingsProps {
  /** Register while dirty and unregister on cleanup. Return false to keep the dialog open for retry. */
  readonly registerSave: (save: () => Promise<boolean>) => () => void
  readonly workspaceId: string
  readonly workspacePath: string
  readonly disabled?: boolean
}

/** A plugin can contribute project settings such as the default workspace mode for new sessions. */
export interface AgentWorkspaceSettingsContribution extends SlotContributionBase {
  readonly component: ComponentType<AgentWorkspaceSettingsProps>
}

export interface AgentWorkspaceSourcePrepared {
  readonly path: string
  readonly suggestedName?: string
  readonly suggestedIcon?: string
}

export interface AgentWorkspaceSourceProgress {
  readonly statusLine?: string
  readonly percent?: number
  readonly logLines?: readonly string[]
}

export interface AgentWorkspaceSourcePrepareContext {
  readonly signal: AbortSignal
  readonly operationId: string
  readonly reportProgress: (update: AgentWorkspaceSourceProgress) => void
}

export type AgentWorkspaceSourcePreflightResult =
  | ({ readonly status: 'ready' } & AgentWorkspaceSourcePrepared)
  | { readonly status: 'background' }
  | { readonly status: 'rejected'; readonly message: string }

export interface AgentWorkspaceSourceDraft {
  readonly canSubmit: boolean
  readonly suggestedName?: string
  readonly suggestedIcon?: string
  readonly targetPathPreview?: string
  readonly executionMode?: 'sync' | 'background'
  readonly formState?: unknown
  readonly preflight?: (signal: AbortSignal) => Promise<AgentWorkspaceSourcePreflightResult>
  /** Materializes the workspace directory on submit and returns its absolute path. */
  readonly prepare: (
    signal: AbortSignal,
    context?: AgentWorkspaceSourcePrepareContext
  ) => Promise<AgentWorkspaceSourcePrepared>
}

export interface AgentWorkspaceSourceProps {
  readonly disabled: boolean
  readonly initialState?: unknown
  readonly onDraftChange: (draft: AgentWorkspaceSourceDraft) => void
}

/**
 * Source tab contributed into the Host "Create Project / Add Workspace" dialog.
 * Plugins render their own acquisition controls and materialize the target
 * workspace directory in `prepare`, while Host owns naming, icon selection,
 * and workspace registration.
 */
export interface AgentWorkspaceSourceContribution extends SlotContributionBase {
  readonly labelKey: string
  readonly descriptionKey?: string
  readonly icon?: PluginIconComponent
  readonly svgIcon?: PluginSvgIcon
  readonly component: ComponentType<AgentWorkspaceSourceProps>
}

export const agentRightPanelSlot = defineSlot<AgentRightPanelSlotContribution>('agent.rightPanel')
export const agentSessionHeaderSlot = defineSlot<AgentSessionDetailsSectionContribution & { readonly when?: string }>(
  'agent.session.header'
)
export const agentSessionSidebarBadgeSlot =
  defineSlot<AgentSessionSidebarBadgeSlotContribution>('agent.session.sidebarBadge')
export const agentSessionDetailsSlot = defineSlot<AgentSessionDetailsSectionContribution>('agent.session.details')
export const agentWorkspaceProvisionerOptionsSlot = defineSlot<AgentWorkspaceProvisionerOptionsContribution>(
  'agent.workspace.provisionerOptions'
)
export const agentWorkspaceInlineStatusSlot =
  defineSlot<AgentWorkspaceInlineStatusContribution>('agent.workspace.inlineStatus')
export const agentWorkspaceSourceSlot = defineSlot<AgentWorkspaceSourceContribution>('agent.workspace.source')
export const agentWorkspaceSettingsSlot = defineSlot<AgentWorkspaceSettingsContribution>('agent.workspace.settings')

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
  /** Optional deferred history scopes loaded when expanding the scope menu or resolving a history target. */
  listHistoryScopes?(
    ctx: AgentDiffSourceContext
  ): Promise<readonly DiffScopeDescriptor[]> | readonly DiffScopeDescriptor[]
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
  /** Optional batched workspace ignore classifier returning the subset of paths excluded by ignore rules. */
  classifyIgnoredPaths?(ctx: AgentDiffSourceContext, paths: readonly string[]): Promise<ReadonlySet<string>>
  subscribe?(scope: AgentSessionScope, onChange: () => void): () => void
  /** Optional inline parameter control rendered immediately beside the scope picker trigger. */
  readonly scopeAdornment?: ComponentType<AgentDiffHeaderActionProps>
  readonly headerActions?: ComponentType<AgentDiffHeaderActionProps>
  readonly fileActions?: ComponentType<AgentDiffFileActionProps>
}

export const agentDiffSourcePoint = defineExtensionPoint<AgentDiffSourceContribution>('agent.diffSource')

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
