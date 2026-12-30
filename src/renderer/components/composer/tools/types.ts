import type { TFunction } from 'i18next'
import React from 'react'

import type {
  ComposerToolFooterAction,
  ComposerToolLauncher,
  ComposerToolLauncherKind
} from '@renderer/components/composer/toolLauncher'
import type { PermissionMode } from '@renderer/types/agent'
import type { Assistant } from '@renderer/types/assistant'
import { TopicType } from '@renderer/types/topic'
import type { LocalAgentConfigOption, LocalAgentSelection, LocalAgentSessionView } from '@shared/ai/localAgent'
import type { SlashCommand } from '@shared/ai/slashCommands'
import type { AgentType } from '@shared/data/types/agent'
import type { Model } from '@shared/data/types/model'
import type { AbsoluteFilePath } from '@shared/types/file'

import type { ComposerSerializedToken } from '../tokens'
import type { ComposerToolContextValue } from './ComposerToolProvider'

export { TopicType }

export type ComposerToolScope = TopicType | 'quick-assistant' | 'painting' | 'personal-assistant'

export interface ComposerToolScopeConfig {
  enableQuickPanel?: boolean
  enableDragDrop?: boolean
}

type ReadableKeys<T> = {
  [K in keyof T]: T[K] extends (...args: any[]) => any ? never : K
}[keyof T]

type ActionKeys<T> = {
  [K in keyof T]: T[K] extends (...args: any[]) => any ? K : never
}[keyof T]

// 工具按钮不应该访问这些内部 API
type ExcludedStateKeys = 'isExpanded'
type ExcludedActionKeys = 'setIsExpanded' | 'toolsRegistry' | 'triggers' // 这些 API 由工具系统内部管理

type ToolStateKeys = Exclude<ReadableKeys<ComposerToolContextValue>, ExcludedStateKeys>
type ToolActionKeys = Exclude<ActionKeys<ComposerToolContextValue>, ExcludedActionKeys>

export type ToolStateMap = Pick<ComposerToolContextValue, ToolStateKeys>
export type ToolActionMap = Pick<ComposerToolContextValue, ToolActionKeys>

export type ToolStateKey = keyof ToolStateMap
export type ToolActionKey = keyof ToolActionMap

/**
 * Tool dependencies configuration
 */
export interface ToolDependencies {
  state?: ToolStateKeys[]
  actions?: ToolActionKeys[]
}

export interface ComposerSessionSettings {
  permissionMode: Exclude<PermissionMode, 'plan'>
  onPermissionModeChange: (mode: Exclude<PermissionMode, 'plan'>) => void
  onMcpServerIdsChange: (ids: string[]) => Promise<void>
  disabled?: boolean
}

export interface ToolContext {
  scope: ComposerToolScope
  /** Absent in Agent Session scope — Sessions have an `agentId` (see `session`), not an assistant row. */
  assistant?: Assistant
  model?: Model
  // Session data for Agent Session scope (only available when scope is TopicType.Session).
  // Note: config fields (model/instructions/...) live on the parent agent — fetch via
  // useAgent(session.agentId). agentType drives the builtin slash command fallback; slashCommands
  // carries the live SDK catalog (custom commands included) when the runtime has reported it.
  session?: {
    /** A controlled session owns its bindings and permission mode independently of Agent configuration. */
    settings?: ComposerSessionSettings
    /** Respect a complete catalog even when it contains no commands. */
    authoritativeCommands?: boolean
    agentId?: string
    sessionId?: string
    agentType?: AgentType
    tools?: Array<{ id: string; name: string; type: string; description?: string }>
    accessiblePaths?: readonly AbsoluteFilePath[]
    slashCommands?: (SlashCommand & { builtin?: boolean; aliases?: readonly string[] })[]
    /** Current agent bindings, shared by the MCP prompt and resource menus. */
    mcpServerIds?: readonly string[]
    /** Knowledge bases statically bound to the Agent. */
    knowledgeBaseIds?: readonly string[]
    localPermission?: Pick<LocalAgentSessionView, 'providerId' | 'presetId'> & {
      mode?: LocalAgentSelection
      options?: LocalAgentConfigOption[]
      connecting?: boolean
      unavailable?: boolean
      disabled?: boolean
    }
  }
}

export interface ToolLauncherApi {
  registerLaunchers: (entries: ComposerToolLauncher[], footerActions?: ComposerToolFooterAction[]) => () => void
}

/**
 * Tool render context with injected dependencies
 */
export type ToolRenderContext<S extends readonly ToolStateKey[], A extends readonly ToolActionKey[]> = ToolContext & {
  state: Pick<ToolStateMap, S[number]>
  actions: Pick<ToolActionMap, A[number]>
  launcher: ToolLauncherApi
  t: TFunction
}

export interface ToolComposerMenuContribution<
  S extends readonly ToolStateKey[] = readonly ToolStateKey[],
  A extends readonly ToolActionKey[] = readonly ToolActionKey[]
> {
  createItems: (context: ToolRenderContext<S, A>) => ComposerToolLauncher[]
}

/**
 * Stable toolbar identity for a pinnable tool. Runtime launchers overlay model-
 * and state-dependent behavior after they register.
 */
export interface ToolComposerToolbarContribution {
  id: string
  kind: ComposerToolLauncherKind
  order: number
  icon: React.ReactNode
  /** Lets a resolved tool bypass the composer's chat-model-required guard. */
  availableWithoutModel?: boolean
}

export interface ToolTokenContribution<
  S extends readonly ToolStateKey[] = readonly ToolStateKey[],
  A extends readonly ToolActionKey[] = readonly ToolActionKey[]
> {
  /**
   * Reconcile composer state when the editor's managed tokens change. Each tool prunes/re-adds
   * ONLY its own token kind (file/knowledge/skill) via `context.actions`, using functional
   * `setState` updates so it is safe to call from an event handler.
   */
  reconcile: (draftTokens: readonly ComposerSerializedToken[], context: ToolRenderContext<S, A>) => void
}

export interface ToolComposerContribution<
  S extends readonly ToolStateKey[] = readonly ToolStateKey[],
  A extends readonly ToolActionKey[] = readonly ToolActionKey[]
> {
  // Composer-native "+" popover and "/" root suggestion entries.
  menuItems?: ToolComposerMenuContribution<S, A>

  /**
   * Composer-only runtime contribution for tools that need hooks or side effects
   * to register menu items, pickers, or active controls.
   */
  runtime?: React.ComponentType<{ context: ToolRenderContext<S, A> }>

  /** Editor→state token reconciliation owned by this tool (see `useComposerTokenReconcile`). */
  tokens?: ToolTokenContribution<S, A>
}

/**
 * Tool definition with full type inference for dependencies
 */
export interface ToolDefinition<
  S extends readonly ToolStateKey[] = readonly ToolStateKey[],
  A extends readonly ToolActionKey[] = readonly ToolActionKey[]
> {
  key: string
  label: string | ((t: TFunction) => string)

  // Visibility and conditions
  condition?: (context: ToolContext) => boolean
  visibleInScopes?: ComposerToolScope[]
  defaultHidden?: boolean
  availableWithoutModel?: boolean

  // Dependencies
  dependencies?: {
    state?: S
    actions?: A
  }

  // Composer-native contributions.
  composer?: ToolComposerContribution<S, A>
}

/**
 * Helper function to define a tool with full type inference
 */
export const defineTool = <S extends readonly ToolStateKey[], A extends readonly ToolActionKey[]>(
  tool: ToolDefinition<S, A>
): ToolDefinition<S, A> => tool
