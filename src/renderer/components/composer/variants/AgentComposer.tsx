import { LoaderCircle, ScanLine, Settings2, Terminal, ToolCase } from 'lucide-react'
import React, { useCallback, useEffect, useEffectEvent, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Alert, Badge, Tooltip } from '@cherrystudio/ui'
import { loggerService } from '@logger'
import { AgentContextUsageSummary } from '@renderer/components/chat/agent/AgentContextUsageSummary'
import { ContextUsageMeter } from '@renderer/components/chat/contextUsage'
import { useChatLayoutMode } from '@renderer/components/chat/layout/ChatLayoutModeContext'
import { useConversationTopBarPortalLayout } from '@renderer/components/chat/shell/ConversationTopBarPortal'
import ComposerSurface, {
  type ComposerSurfaceActions,
  type ComposerSurfaceEditingState
} from '@renderer/components/composer/ComposerSurface'
import {
  ComposerPinnedToolsProvider,
  ComposerToolDerivedStateProvider,
  ComposerToolRuntimeHost,
  ComposerToolRuntimeProvider,
  useComposerTokenReconcile,
  useComposerToolDispatch,
  useComposerToolLauncherActions,
  useComposerToolLauncherVersion,
  useComposerToolState
} from '@renderer/components/composer/ComposerToolRuntime'
import {
  ComposerPanelSymbol,
  getQuickPanelSearchAliases,
  prepareComposerQuickPanelSearch
} from '@renderer/components/composer/quickPanel'
import type { ComposerToolFooterAction, ComposerToolLauncher } from '@renderer/components/composer/toolLauncher'
import { isMcpToolbarActive } from '@renderer/components/composer/tools/definitions/mcpToolbarState'
import { getBuiltinSlashCommandDescriptionKey } from '@renderer/components/composer/tools/definitions/slashCommandsTool'
import { getComposerToolConfig } from '@renderer/components/composer/tools/registry'
import type { ComposerSessionSettings, ToolContext } from '@renderer/components/composer/tools/types'
import NewConversationIcon from '@renderer/components/icons/NewConversationIcon'
import { McpLogo } from '@renderer/components/icons/SvgIcon'
import { resolveSupportedReasoningEffort, resolveSupportedServiceTier } from '@renderer/components/ModelSpeedControl'
import {
  type QuickPanelInputAdapter,
  type QuickPanelListItem,
  useOptionalQuickPanelSession
} from '@renderer/components/QuickPanel'
import { openResourceEditDialog } from '@renderer/components/resourceCatalog/dialogs/ResourceEditDialogEventHost'
import { useSharedCacheValue } from '@renderer/data/hooks/useCache'
import { usePreference } from '@renderer/data/hooks/usePreference'
import { useUpdateAgent } from '@renderer/hooks/agent/useAgent'
import { useAgentModelFilter } from '@renderer/hooks/agent/useAgentModelFilter'
import { useAgentSessionCompaction } from '@renderer/hooks/agent/useAgentSessionCompaction'
import { useAgentSessionContextUsage } from '@renderer/hooks/agent/useAgentSessionContextUsage'
import { useAgentSessionCost } from '@renderer/hooks/agent/useAgentSessionCost'
import { useAgentSessionSlashCommands } from '@renderer/hooks/agent/useAgentSessionSlashCommands'
import { useAgentSessionStreamTopic } from '@renderer/hooks/agent/useAgentSessionStreamTopic'
import { useLocalAgentSessionInfo } from '@renderer/hooks/agent/useLocalAgentSessionInfo'
import { useUpdateSession } from '@renderer/hooks/agent/useSession'
import { useCommandHandler } from '@renderer/hooks/command'
import { useCurrentTabId, useIsActiveTab } from '@renderer/hooks/tab'
import { useCherryCloudQuotaExhaustion } from '@renderer/hooks/useCherryCloudQuotaExhaustion'
import { useKnowledgeBases } from '@renderer/hooks/useKnowledgeBase'
import { useLatest } from '@renderer/hooks/useLatest'
import { useMcpSkills } from '@renderer/hooks/useMcpSkills'
import { useIsMinimalHome } from '@renderer/hooks/useMinimalMode'
import { useAvailableSkills } from '@renderer/hooks/useSkills'
import { ipcApi } from '@renderer/ipc'
import {
  handOffAgentDraft,
  subscribeAgentDraftHandoff,
  takeAgentDraftHandoffs
} from '@renderer/services/agentDraftHandoff'
import { agentWorkspaceProvisioningService } from '@renderer/services/AgentWorkspaceProvisioningService'
import { onGeneratedTextAttachment, type GeneratedTextAttachmentResult } from '@renderer/services/EventService'
import { EVENT_NAMES, EventEmitter } from '@renderer/services/EventService'
import { openRoute } from '@renderer/services/mainWindowNavigation'
import { toast } from '@renderer/services/toast'
import type { ThinkingOption } from '@renderer/types/reasoning'
import { TopicType } from '@renderer/types/topic'
import { findLocalPlanModeOption, isUnifiedLocalPermissionMode } from '@renderer/utils/agent/localAgentLabels'
import { buildAgentFileWorkspaceKey } from '@renderer/utils/agentSession'
import { isComposerSkillCommandToken } from '@renderer/utils/composerTokenPolicy'
import { anyFileExt, isSupportedExtension } from '@renderer/utils/file'
import {
  getComposerShortcutLabel,
  resolveNewlineShortcut,
  resolveSendShortcut,
  resolveSteerShortcut
} from '@renderer/utils/input'
import type { ComposerAttachment } from '@renderer/utils/message/composerAttachment'
import { createComposerFileTokenSourceId } from '@renderer/utils/message/composerFileTokenSource'
import { resolveReasoningEffortForModel } from '@renderer/utils/model'
import { AGENT_RUNTIME_CAPABILITIES } from '@shared/ai/agentRuntimeCapabilities'
import type { AgentSessionFollowup } from '@shared/ai/agentSessionFollowups'
import {
  AGENT_SESSION_RUNTIME_CONTROLS_CACHE_KEY,
  resolveAgentPromptSuggestionCapability
} from '@shared/ai/agentSessionRuntimeControls'
import {
  findAgentSlashCommand,
  isAgentSkillName,
  isCoordinatorCommandAllowed,
  parseAgentSlashCommand,
  type AgentCommandIntent
} from '@shared/ai/agentSessionSlashCommands'
import { buildAgentSessionTopicId } from '@shared/ai/agentSessionTopic'
import { COMPOSER_FOLLOWUP_ACCEPTANCE_CACHE_KEY, type ComposerFollowupQueueItem } from '@shared/ai/composerFollowups'
import { getLocalSessionPermission } from '@shared/ai/localAgent'
import { supportsPromptSuggestion } from '@shared/ai/promptSuggestion'
import type { ComposerQueuedMessagePayload } from '@shared/ai/transport'
import type { PaSettings } from '@shared/data/api/schemas/paSettings'
import type { CoordinatorQuery } from '@shared/data/api/schemas/personalAssistant'
import { isManagedCherryCloudModel } from '@shared/data/presets/cherryai'
import type { AgentEntity } from '@shared/data/types/agent'
import type { KnowledgeBase } from '@shared/data/types/knowledge'
import type { CherryMessagePart, CherryUIMessage, FileUIPart } from '@shared/data/types/message'
import type { Model, ServiceTierSelection } from '@shared/data/types/model'
import { getKnowledgeBaseIdsFromParts, withKnowledgeScopePart } from '@shared/data/types/uiParts'
import { type AbsoluteFilePath, AbsoluteFilePathSchema, FILE_TYPE } from '@shared/types/file'
import type { LocalSkill } from '@shared/types/skill'
import { CONVERSATION_ROUTES } from '@shared/utils/conversationRoute'
import { archiveExts, audioExts, documentExts, imageExts, textExts, videoExts } from '@shared/utils/file'
import { isVisionModel } from '@shared/utils/model'

import { AgentGoalPanel } from '../AgentGoalPanel'
import { CherryCloudQuotaNotice } from '../CherryCloudQuotaNotice'
import { useComposerLayerActive } from '../ComposerContext'
import { excludeComposerDraftTokens } from '../composerDraft'
import type { ComposerInputFilePreviewAction } from '../filePreview'
import { createComposerFolderToken } from '../folderToken'
import type { InputHistoryDirection } from '../inputHistoryNavigation'
import { NativeQueuedFollowups } from '../NativeQueuedFollowups'
import { ProviderQuotaNotice } from '../ProviderQuotaNotice'
import { QueuedFollowupsDock } from '../QueuedFollowupsDock'
import type { QueuedSessionDeliveryItem } from '../queuedSessionDeliveries'
import { SubscriptionModelNotice } from '../SubscriptionModelNotice'
import {
  createComposerSkillCommandToken,
  isSameComposerSerializedDraft,
  type ComposerDraftToken,
  type ComposerSerializedDraft,
  type ComposerSerializedToken
} from '../tokens'
import { type FollowupEditLease, type FollowupQueueItem, useFollowupQueue } from '../useFollowupQueue'
import { useInputHistory } from '../useInputHistory'
import { getPathComparisonKey } from './agent/accessiblePath'
import {
  type AgentComposerControlsRenderer,
  type AgentComposerInputAdapter,
  type AgentComposerUnifiedPanelControl,
  renderAgentHomeControls,
  renderAgentInputControls,
  renderAgentToolbarControls
} from './agent/agentComposerControls'
import { type AgentConversationWorkspace, AgentModelControl } from './agent/AgentConversationControls'
import {
  type AgentComposerDraftCache,
  type AgentComposerDraftCacheKey,
  appendConversationDraft,
  getAgentDraftCacheKey,
  getAgentDraftCacheRevision,
  getAgentDraftTokens,
  getCachedSkillTokens,
  getSkillFromCachedToken,
  readAgentDraftCache,
  type RestoredAgentComposerDraftCache,
  toConversationDraft,
  writeAgentDraftCache,
  writeAgentDraftCacheIfCurrent
} from './agent/agentDraftCache'
import { agentDraftRevisionManager } from './agent/AgentDraftRevisionManager'
import { buildAgentFilePartsForAttachments, toAccessiblePaths } from './agent/agentFileParts'
import { AgentNonVisionImageNotice } from './agent/AgentNonVisionImageNotice'
import { useAgentPromptSuggestion } from './agent/useAgentPromptSuggestion'
import { createAttachmentFromPath, useAgentResourceMentionSource } from './agent/useAgentResourceMentionSource'
import {
  AGENT_MANAGED_TOKEN_KINDS,
  AGENT_MANAGED_TOKEN_KINDS_BEFORE_KNOWLEDGE_RESTORE,
  agentComposerTokenId,
  agentFileToComposerToken,
  agentKnowledgeBaseToComposerToken,
  agentSkillToComposerToken,
  getAgentComposerTokenIds
} from './agentComposerTokens'
import { createEditableMessageDraft } from './chat/messageEditingDraft'
import { ComposerDictationButton } from './shared/ComposerDictationButton'
import { emptyActions, type ProviderActionHandlers } from './shared/composerProviderActions'
import { buildComposerQueuedPayload, getComposerHistoryText } from './shared/composerQueuedPayload'
import { useComposerQuoteInsertion } from './shared/composerQuote'
import { type ComposerToolbarCustomTool, ComposerToolbarShortcuts } from './shared/ComposerToolbarShortcuts'
import { useComposerFileCapabilities } from './shared/useComposerFileCapabilities'
import { useComposerKnowledgeBaseScope } from './shared/useComposerKnowledgeBaseScope'
import { useComposerPrefill } from './shared/useComposerPrefill'
import { useComposerSelectionReferenceInsertion } from './shared/useComposerSelectionReferenceInsertion'
import { useComposerToolbarPinnedTools } from './shared/useComposerToolbarPinnedTools'
import { useEntityReferenceMentionItems } from './shared/useEntityReferenceMentionSource'
import { useScreenshotChat } from './shared/useScreenshotChat'

const logger = loggerService.withContext('AgentComposer')

const AGENT_SKILLS_LAUNCHER_ID = 'agent-skills'
const AGENT_NEW_SESSION_TOOL_ID = 'composer:new-session'
const EMPTY_ACCESSIBLE_PATHS: readonly AbsoluteFilePath[] = []
const EMPTY_QUEUED_SESSION_DELIVERIES: readonly QueuedSessionDeliveryItem[] = []

const createSkillQuickPanelItems = (
  skills: readonly LocalSkill[],
  options: {
    skillLabel: string
    onInsertSkill: (skill: LocalSkill, inputAdapter?: QuickPanelInputAdapter) => void
  }
): QuickPanelListItem[] => {
  return skills.map((skill) => ({
    id: agentComposerTokenId.skill(skill),
    label: skill.name,
    description: skill.description ?? undefined,
    icon: <ToolCase size={16} />,
    filterText: [skill.name, skill.description].filter(Boolean).join(' '),
    searchAliases: [options.skillLabel],
    action: ({ inputAdapter }) => {
      options.onInsertSkill(skill, inputAdapter)
    }
  }))
}

type AgentComposerSessionSnapshot = {
  workspace?: AgentConversationWorkspace | null
  environment?: { path: string } | null
  workspaceId?: string | null
}

export interface AgentComposerSendBody {
  agentId: string
  sessionId: string
  userMessageParts: ComposerQueuedMessagePayload['userMessageParts']
  reasoningEffort?: ThinkingOption
  serviceTier?: ServiceTierSelection
  fastMode?: boolean
  followUp?: boolean
  resendUnsentMessageId?: string
}

export type AgentComposerSendOptions = { body?: AgentComposerSendBody }

export interface AgentComposerLaunchOptions {
  initialDraft: Pick<AgentComposerDraftCache, 'text' | 'tokens'>
  initialParts?: CherryMessagePart[]
  editing?: ComposerSurfaceEditingState
  queuedItemId?: string
  onQueued?: (itemId: string) => void
  onSent?: () => void
}

// The host owns submission and configuration. Session commands and queue edits stay on the ordinary path.
export interface ManagedComposerInput {
  coordinator: CoordinatorQuery
  settings: ComposerSessionSettings
  mcpServerIds: string[]
  skills: PaSettings['skills']
  refreshSkills: () => Promise<unknown>
  skillsPending: boolean
  effort: ThinkingOption
  onEffortChange: (value: ThinkingOption) => void
  draftScope: string
  history: string[]
  submit: (
    draft: ComposerSerializedDraft,
    files: ComposerAttachment[],
    followUp: boolean,
    effort: ThinkingOption
  ) => Promise<boolean>
  file: {
    roots: readonly AbsoluteFilePath[]
    token?: ComposerDraftToken
    select: (path: AbsoluteFilePath) => void
    remove: () => void
    pending: boolean
    menu: QuickPanelListItem[]
  }
  inputLabel: string
  modelLabel: string
  modelScope: string
  topContent?: React.ReactNode
  activity?: React.ReactNode
  onActionsChange: (actions: ComposerSurfaceActions) => void
  onFocusTargetChange: ComposerSurfaceProps['onFocusTargetChange']
  renderNextTurn: (send: () => void, disabled: boolean) => React.ReactNode
}

type Props = {
  agentId: string
  sessionId: string
  resolvedAgent: AgentEntity | undefined
  resolvedModel: Model | undefined
  resolvedWorkspaceWarning: string | null
  externalContextControls?: boolean
  onCreateEmptySession?: () => void | Promise<unknown>
  onAgentChange?: (agentId: string | null) => void | Promise<void>
  agentChanging?: boolean
  canChangeAgent?: boolean
  workspaceId?: string | null
  onWorkspaceChange?: (workspaceId: string | null) => void | Promise<void>
  workspaceChanging?: boolean
  canChangeModel?: boolean
  onModelSelect?: (model: Model | undefined) => void | Promise<void>
  isStreaming: boolean
  /** The latest reply failed at another provider in a way a subscription model can get past. */
  suggestSubscriptionModel?: boolean
  /** Accepted cross-Session deliveries waiting for the target Session to go idle. */
  queuedSessionDeliveries?: readonly QueuedSessionDeliveryItem[]
  /** Conversation messages for prompt suggestion; omitted while a reply streams. */
  promptSuggestionMessages?: readonly CherryUIMessage[]
  sendDisabled?: boolean
  compactWhenSingleLine?: boolean
  previewInputFile?: ComposerInputFilePreviewAction
  launchOptions?: AgentComposerLaunchOptions
  onEditQueuedFollowup?: (topicId: string, item: AgentSessionFollowup) => void
  /** Sends during a running turn steer it instead of queueing, for windows that cannot keep a queue alive. */
  steerWhileBusy?: boolean
  /** The latest reply failed because a provider other than Cherry Cloud ran out of quota. */
  providerQuotaExhausted?: boolean
  aboveControls?: React.ReactNode
  belowControls?: React.ReactNode
} & (
  | { managed: ManagedComposerInput; sessionOverride?: never; sendMessage?: never; stop?: never }
  | {
      managed?: never
      sessionOverride: AgentComposerSessionSnapshot
      sendMessage: (message?: { text: string }, options?: AgentComposerSendOptions) => Promise<boolean | void>
      stop: () => Promise<void>
    }
)

type AgentComposerRootProps = Props & {
  renderControls: AgentComposerControlsRenderer
  forceNarrowLayout?: boolean
  deferQuickPanel?: boolean
}

const AgentComposerRoot = ({
  agentId,
  sessionId,
  sessionOverride,
  managed,
  resolvedAgent,
  resolvedModel,
  resolvedWorkspaceWarning,
  sendMessage,
  stop,
  onCreateEmptySession,
  onAgentChange,
  agentChanging,
  canChangeAgent = false,
  workspaceId,
  onWorkspaceChange,
  workspaceChanging,
  canChangeModel = true,
  onModelSelect,
  isStreaming,
  suggestSubscriptionModel = false,
  queuedSessionDeliveries = EMPTY_QUEUED_SESSION_DELIVERIES,
  promptSuggestionMessages,
  sendDisabled = false,
  compactWhenSingleLine = false,
  previewInputFile,
  launchOptions,
  onEditQueuedFollowup,
  steerWhileBusy = false,
  providerQuotaExhausted = false,
  aboveControls,
  belowControls,
  renderControls,
  forceNarrowLayout = false,
  deferQuickPanel = false
}: AgentComposerRootProps) => {
  const session = sessionOverride
  const agent = resolvedAgent
  const sessionModel = resolvedModel
  const actionsRef = useRef<ProviderActionHandlers>({ ...emptyActions })
  // The seed sticks to its session so clearing `launchOptions` on send does not re-key the
  // composer mid-send, and it is consumed once: a later scope change (switching the session
  // workspace) must not re-inject the template over what the user has already written.
  const launchIdentityRef = useRef({
    sessionId,
    initialDraft: launchOptions?.initialDraft,
    consumed: false,
    queued: false,
    ordinaryDraftRestored: false
  })
  if (
    launchIdentityRef.current.sessionId !== sessionId ||
    (launchOptions && launchOptions.initialDraft !== launchIdentityRef.current.initialDraft)
  ) {
    launchIdentityRef.current = {
      sessionId,
      initialDraft: launchOptions?.initialDraft,
      consumed: false,
      queued: false,
      ordinaryDraftRestored: false
    }
  }
  // Once queued, the instruction belongs to the main queue; later remounts restore the ordinary draft.
  if (launchOptions?.queuedItemId) launchIdentityRef.current.queued = true
  const launchInitialDraft = launchIdentityRef.current.queued ? undefined : launchIdentityRef.current.initialDraft
  // A draft handed over from another window remounts the composer around the merged draft.
  const [handoffRevision, setHandoffRevision] = useState(0)
  const composerInstanceKey = `${sessionId}:${launchIdentityRef.current.initialDraft === undefined ? 'default' : 'launch'}:${handoffRevision}`
  const resolvedWorkspaceId = workspaceId ?? session?.workspaceId ?? null
  const workspaceKey = managed?.draftScope ?? buildAgentFileWorkspaceKey(resolvedWorkspaceId, session?.workspace?.path)
  const draftCacheKey = getAgentDraftCacheKey(sessionId)
  const initialDraftRef = useRef<{
    instanceKey: string
    draft: RestoredAgentComposerDraftCache
  } | null>(null)
  // Changing the selected project invalidates the linked file, not the text being edited.
  const scopedComposerInstanceKey = `${composerInstanceKey}:${agentId}:${managed ? '' : workspaceKey}`
  if (initialDraftRef.current?.instanceKey !== scopedComposerInstanceKey) {
    let draft: RestoredAgentComposerDraftCache
    if (launchInitialDraft === undefined) {
      draft = readAgentDraftCache(draftCacheKey, { workspaceKey, agentId, strict: !!managed })
      if (launchIdentityRef.current.queued) launchIdentityRef.current.ordinaryDraftRestored = true
    } else {
      // Carry live launch-draft edits across agent/workspace changes instead of re-seeding the template.
      const carriedAcrossScopeChange = launchIdentityRef.current.consumed
      const seed = carriedAcrossScopeChange ? actionsRef.current.getDraft() : launchInitialDraft
      const edited =
        launchOptions?.initialParts && launchOptions.editing
          ? createEditableMessageDraft(launchOptions.initialParts, launchOptions.editing.messageId)
          : undefined
      launchIdentityRef.current.consumed = true
      const nextTokens = edited?.draftTokens ?? [...seed.tokens]
      draft = {
        text: edited?.text ?? seed.text,
        tokens: nextTokens,
        files: edited?.files ?? [],
        knowledgeBaseIds: getKnowledgeBaseIdsFromParts(launchOptions?.initialParts ?? []) ?? [],
        workspaceKey,
        agentId,
        shouldValidateSkills: carriedAcrossScopeChange && getCachedSkillTokens(nextTokens).length > 0
      }
    }
    if (agent?.type === 'local') {
      draft = {
        ...draft,
        ...excludeComposerDraftTokens(
          draft,
          (token) => token.kind === 'knowledge' || (token.kind === 'skill' && !isComposerSkillCommandToken(token))
        ),
        knowledgeBaseIds: [],
        shouldValidateSkills: false
      }
    }
    initialDraftRef.current = { instanceKey: scopedComposerInstanceKey, draft }
  }
  const { draft: initialDraft } = initialDraftRef.current
  // The submitting composer stays read-only so clearing the launch cannot erase the ordinary cache;
  // a remount that restores that ordinary draft may persist it again while the launch remains queued.
  const handoffEnabled = !managed
  const draftPersistenceEnabled = launchOptions === undefined || launchIdentityRef.current.ordinaryDraftRestored

  useEffect(() => {
    if (!handoffEnabled || !draftPersistenceEnabled) return
    const takeHandoffs = () => {
      const drafts = takeAgentDraftHandoffs(sessionId)
      if (drafts.length === 0) return
      const mergedDraft = drafts.reduce(
        appendConversationDraft,
        readAgentDraftCache(draftCacheKey, { workspaceKey, agentId })
      )
      // Persist before remounting so the new composer observes this revision and the replaced one cannot overwrite it.
      writeAgentDraftCache(draftCacheKey, mergedDraft)
      setHandoffRevision((revision) => revision + 1)
    }
    takeHandoffs()
    return subscribeAgentDraftHandoff(sessionId, takeHandoffs)
  }, [agentId, draftCacheKey, draftPersistenceEnabled, handoffEnabled, sessionId, workspaceKey])
  const handleNewSessionShortcut = useCallback(() => {
    void onCreateEmptySession?.()
  }, [onCreateEmptySession])
  const hasNewSessionShortcutAction = Boolean(onCreateEmptySession)

  const isActiveTab = useIsActiveTab()
  useCommandHandler('topic.create', handleNewSessionShortcut, {
    enabled: isActiveTab && Boolean(session && agent && hasNewSessionShortcutAction)
  })

  const controlled = !!managed
  const commands = useAgentSessionSlashCommands(sessionId)
  const compact = useSharedCacheValue(AGENT_SESSION_RUNTIME_CONTROLS_CACHE_KEY(sessionId ?? '__none__'))?.compact
  const { t } = useTranslation()
  const sessionSlashCommands = useMemo(() => {
    const builtins =
      agent &&
      AGENT_RUNTIME_CAPABILITIES[agent.type].slashCommands.map((command) => ({
        ...command,
        builtin: true
      }))
    const goal = builtins?.find((command) => command.goalStatus)
    // Tiptap installs slash completion before the agent query necessarily resolves.
    let catalog = commands ?? builtins ?? []
    if (goal) {
      if (catalog.some((command) => command.command === goal.command)) {
        catalog = catalog.map((command) =>
          command.command === goal.command && command.builtin !== false
            ? {
                ...goal,
                ...command,
                builtin: true,
                goalStatus: true,
                subcommands: command.subcommands ?? goal.subcommands
              }
            : command
        )
      } else {
        catalog = [...catalog, goal]
      }
    }
    catalog = catalog.map((command) => {
      if (command.goalStatus) return { ...command, description: t('chat.input.slash_commands.commands.goal') }
      const descriptionKey =
        command.builtin === true && agent && agent.type !== 'local'
          ? getBuiltinSlashCommandDescriptionKey(command.command)
          : undefined
      return descriptionKey ? { ...command, description: t(descriptionKey, command.description || '') } : command
    })
    if (controlled) catalog = catalog.filter(({ command }) => isCoordinatorCommandAllowed(command.slice(1)))
    if (!compact || catalog.some(({ command }) => command === '/compact')) return catalog
    return [
      ...catalog,
      {
        command: '/compact',
        description: t('chat.input.slash_commands.commands.compact'),
        builtin: true
      }
    ]
  }, [agent, commands, compact, controlled, t])
  const managedSettings = managed?.settings
  const mcpServerIds = managed?.mcpServerIds ?? agent?.mcps
  const sessionData = useMemo(() => {
    if (!agent || (!session && !managedSettings)) return undefined
    const accessiblePaths = toAccessiblePaths(
      session?.workspace?.type === 'user' ? (session.environment?.path ?? session.workspace.path) : undefined
    )
    return {
      ...(managedSettings ? { settings: managedSettings, authoritativeCommands: true } : { agentId }),
      sessionId,
      agentType: agent.type,
      accessiblePaths,
      slashCommands: sessionSlashCommands,
      mcpServerIds,
      knowledgeBaseIds: managedSettings ? [] : (agent.knowledgeBaseIds ?? [])
    }
  }, [session, agent, agentId, sessionId, sessionSlashCommands, managedSettings, mcpServerIds])

  const initialState = useMemo(
    () => ({
      mentionedModels: [],
      selectedKnowledgeBases: [],
      files: initialDraft.files,
      isExpanded: false,
      couldAddImageFile: false,
      extensions: [] as string[]
    }),
    [initialDraft]
  )

  return (
    <ComposerToolRuntimeProvider
      key={scopedComposerInstanceKey}
      initialState={initialState}
      actions={{
        onTextChange: (updater) => actionsRef.current.onTextChange(updater),
        addNewTopic: () => {
          void onCreateEmptySession?.()
        }
      }}>
      <AgentComposerInner
        key={scopedComposerInstanceKey}
        agent={agent}
        model={sessionModel}
        modelPending={!resolvedModel && sendDisabled}
        agentId={agentId}
        sessionId={sessionId}
        initialDraft={initialDraft}
        draftCacheKey={draftCacheKey}
        draftPersistenceEnabled={draftPersistenceEnabled}
        workspaceKey={workspaceKey}
        sessionData={sessionData}
        agentSlashCommands={sessionSlashCommands}
        workspace={session?.workspace ?? null}
        workingDirectory={session?.environment?.path ?? session?.workspace?.path}
        workspaceId={resolvedWorkspaceId}
        actionsRef={actionsRef}
        managed={managed}
        chatSendMessage={sendMessage}
        chatStop={stop}
        onCreateEmptySession={onCreateEmptySession}
        onAgentChange={onAgentChange}
        agentChanging={agentChanging}
        canChangeAgent={canChangeAgent}
        onWorkspaceChange={onWorkspaceChange}
        workspaceChanging={workspaceChanging}
        canChangeModel={canChangeModel}
        onModelSelectProp={onModelSelect}
        isStreaming={isStreaming}
        suggestSubscriptionModel={suggestSubscriptionModel}
        queuedSessionDeliveries={queuedSessionDeliveries}
        promptSuggestionMessages={promptSuggestionMessages}
        sendDisabled={sendDisabled}
        compactWhenSingleLine={compactWhenSingleLine}
        previewInputFile={previewInputFile}
        launchOptions={launchOptions}
        onEditQueuedFollowup={onEditQueuedFollowup}
        steerWhileBusy={steerWhileBusy}
        providerQuotaExhausted={providerQuotaExhausted}
        aboveControls={aboveControls}
        belowControls={belowControls}
        renderControls={renderControls}
        forceNarrowLayout={forceNarrowLayout}
        deferQuickPanel={deferQuickPanel}
        resolvedWorkspaceWarning={resolvedWorkspaceWarning}
      />
    </ComposerToolRuntimeProvider>
  )
}

/** Managed picks parked while an input-history entry is previewed, restored when the preview exits. */
interface InputHistoryToolSnapshot {
  files: ComposerAttachment[]
  selectedKnowledgeBases: KnowledgeBase[]
}

interface QueuedEditOwnership {
  itemId: string
  ordinaryDraft: RestoredAgentComposerDraftCache
  consumptionPending?: boolean
}

interface InnerProps {
  agent?: AgentEntity
  model?: Model
  modelPending?: boolean
  agentId: string
  sessionId: string
  initialDraft: RestoredAgentComposerDraftCache
  draftCacheKey: AgentComposerDraftCacheKey
  draftPersistenceEnabled: boolean
  workspaceKey: string
  sessionData?: ToolContext['session']
  agentSlashCommands?: ComposerSurfaceProps['agentSlashCommands']
  workspace?: AgentConversationWorkspace | null
  workingDirectory?: string
  workspaceId?: string | null
  actionsRef: React.MutableRefObject<ProviderActionHandlers>
  managed?: ManagedComposerInput
  chatSendMessage: Props['sendMessage']
  chatStop: Props['stop']
  onCreateEmptySession?: Props['onCreateEmptySession']
  onAgentChange?: Props['onAgentChange']
  agentChanging?: boolean
  canChangeAgent: boolean
  onWorkspaceChange?: Props['onWorkspaceChange']
  workspaceChanging?: boolean
  canChangeModel: boolean
  onModelSelectProp?: Props['onModelSelect']
  isStreaming: boolean
  suggestSubscriptionModel: boolean
  queuedSessionDeliveries: readonly QueuedSessionDeliveryItem[]
  promptSuggestionMessages?: readonly CherryUIMessage[]
  sendDisabled: boolean
  compactWhenSingleLine: boolean
  previewInputFile?: ComposerInputFilePreviewAction
  launchOptions?: AgentComposerLaunchOptions
  onEditQueuedFollowup?: (topicId: string, item: AgentSessionFollowup) => void
  steerWhileBusy: boolean
  providerQuotaExhausted: boolean
  aboveControls?: React.ReactNode
  belowControls?: React.ReactNode
  renderControls: AgentComposerControlsRenderer
  forceNarrowLayout?: boolean
  deferQuickPanel?: boolean
  resolvedWorkspaceWarning: string | null
}

function AgentComposerContextUsage({
  model,
  sessionId,
  coordinator
}: {
  model?: Model
  sessionId: string
  coordinator?: CoordinatorQuery
}) {
  const { t } = useTranslation()
  const { percentage, usage } = useAgentSessionContextUsage(sessionId, model)
  const cost = useAgentSessionCost(coordinator ? undefined : sessionId)
  const compaction = useAgentSessionCompaction(sessionId)
  const [contextUsageFormat] = usePreference('chat.input.context_usage_format')
  const isCompacting = compaction.status === 'compacting' && !compaction.part
  if (isCompacting)
    return (
      <Badge
        variant="secondary"
        role="status"
        aria-live="polite"
        className="mx-1 gap-1.5 font-normal text-muted-foreground">
        <LoaderCircle className="size-3 animate-spin" aria-hidden />
        {t('chat.compaction.compacting')}
      </Badge>
    )
  if (percentage === null || !usage) return null

  const label = t('agent.right_pane.info.context_usage')

  return (
    <Tooltip
      placement="top"
      sideOffset={8}
      showArrow={false}
      classNames={{
        placeholder: 'mx-1.25 inline-grid',
        content:
          'w-64 max-w-64 rounded-md border border-border bg-card p-3 text-card-foreground shadow-md dark:bg-card dark:text-card-foreground'
      }}
      content={
        <AgentContextUsageSummary
          cost={cost}
          usage={usage}
          percentage={percentage}
          isCompacting={isCompacting}
          modelName={model?.name}
          showCategories={false}
          tokenFormat={contextUsageFormat}
        />
      }>
      <ContextUsageMeter
        label={label}
        percentage={percentage}
        isBusy={isCompacting}
        // The cached reading is only refreshed when a turn settles, so it goes stale mid-turn. Main
        // throttles this and answers on the shared-cache key; a session with no live connection
        // keeps showing its last reading.
        onPointerEnter={() => {
          void ipcApi
            .request('ai.agent.session.refresh_context_usage', {
              sessionId,
              ...(coordinator && { coordinator })
            })
            .catch((error) => logger.warn('Could not refresh context usage', { error }))
        }}
      />
    </Tooltip>
  )
}

type ComposerSurfaceProps = React.ComponentProps<typeof ComposerSurface>

const AgentComposerInner = ({
  agent,
  model,
  modelPending,
  agentId,
  sessionId,
  initialDraft,
  draftCacheKey,
  draftPersistenceEnabled,
  workspaceKey,
  sessionData,
  agentSlashCommands,
  workspace,
  workingDirectory,
  workspaceId,
  actionsRef,
  managed,
  chatSendMessage,
  chatStop,
  onCreateEmptySession,
  onAgentChange,
  agentChanging,
  canChangeAgent,
  onWorkspaceChange,
  workspaceChanging,
  canChangeModel,
  onModelSelectProp,
  isStreaming,
  suggestSubscriptionModel,
  queuedSessionDeliveries,
  promptSuggestionMessages,
  sendDisabled,
  compactWhenSingleLine,
  previewInputFile,
  launchOptions,
  onEditQueuedFollowup,
  steerWhileBusy,
  providerQuotaExhausted,
  aboveControls,
  belowControls,
  renderControls,
  forceNarrowLayout = false,
  deferQuickPanel = false,
  resolvedWorkspaceWarning
}: InnerProps) => {
  const coordinator = managed?.coordinator
  const ordinary = !managed
  const minimalMode = useIsMinimalHome()
  const { updateAgent } = useUpdateAgent()
  const quotaExhaustion = useCherryCloudQuotaExhaustion(model, true)
  const quotaNotice = quotaExhaustion ? <CherryCloudQuotaNotice exhaustion={quotaExhaustion} /> : null
  const quotaBlocksSend = !!quotaExhaustion && quotaExhaustion.reason !== 'unknown'
  // Once the user has moved to a Cherry Cloud model, the subscription suggestion has served its purpose.
  const showProviderQuotaNotice =
    providerQuotaExhausted &&
    !isStreaming &&
    !quotaExhaustion &&
    !(model && isManagedCherryCloudModel(model.providerId))
  const { updateSession, reassignSessionAgent } = useUpdateSession()
  const scope = TopicType.Session
  const config = getComposerToolConfig(scope)
  const { files, isExpanded, selectedKnowledgeBases } = useComposerToolState()
  const { setFiles, setIsExpanded, setSelectedKnowledgeBases, toolsRegistry } = useComposerToolDispatch()
  const { getLaunchers, dispatchLauncher } = useComposerToolLauncherActions()
  const toolLaunchersVersion = useComposerToolLauncherVersion()
  const [enableSpellCheck] = usePreference('app.spell_check.enabled')
  const [fontSize] = usePreference('chat.message.font_size')
  const [renderInputMessageAsMarkdown] = usePreference('chat.message.render_as_markdown')
  const [narrowMode] = usePreference('chat.narrow_mode')
  // Yield the same rail gutter as the message column so the composer stays aligned.
  const { railGutterPx, sidePaddingPx } = useChatLayoutMode()
  const [storedSendShortcut] = usePreference('chat.input.send_message_shortcut')
  const sendMessageShortcut = resolveSendShortcut(storedSendShortcut)
  const [steerShortcut] = usePreference('chat.input.steer_shortcut')
  const [newlineShortcut] = usePreference('chat.input.newline_shortcut')
  const { available: topBarPortalAvailable, iconOnly: topBarPortalIconOnly } = useConversationTopBarPortalLayout()
  const {
    pinnedIds: pinnedToolIds,
    setPinnedIds: setPinnedToolIds,
    resetPinnedIds: resetPinnedToolIds,
    isDefault: pinnedToolsAtDefault,
    customizeOpen: customizeToolbarOpen,
    setCustomizeOpen: setCustomizeToolbarOpen,
    customizeFooterAction
  } = useComposerToolbarPinnedTools('agent.input.toolbar.pinned_tools')
  const { t } = useTranslation()
  const knowledgeBaseRetrievalLabel = t('chat.input.knowledge_base_retrieval_label')
  const agentModelFilter = useAgentModelFilter(agent?.type)
  const showSubscriptionModelNotice = Boolean(agent && canChangeModel && suggestSubscriptionModel)
  const isModelUnavailable = Boolean(agent) && agent?.type !== 'local' && !model && !modelPending
  const missingModelMessage =
    agent?.type === 'local' && !agent.localRuntime?.enabled
      ? t('local_agents.disabled')
      : isModelUnavailable
        ? t('code.model_required')
        : undefined
  // Only hide tools from the "+" menu when their shortcuts are actually visible.
  const showPinnedTools = !minimalMode
  const pinnedLauncherIds = useMemo(
    () => (showPinnedTools ? pinnedToolIds.map((id) => (id === 'skills' ? AGENT_SKILLS_LAUNCHER_ID : id)) : []),
    [pinnedToolIds, showPinnedTools]
  )
  const currentTabId = useCurrentTabId()
  const isActiveTab = useIsActiveTab()
  const localRuntime = agent?.type === 'local' ? agent.localRuntime : undefined
  const localView = useLocalAgentSessionInfo(sessionId, agent?.type === 'local' && (!currentTabId || isActiveTab))
  const localInfo = localView?.info ?? null
  const localPresetId = localView?.providerId ? localView.presetId : localRuntime?.presetId
  const configuredReasoningEffort = managed?.effort ?? agent?.configuration?.reasoning_effort ?? 'default'
  const canonicalReasoningEffort = model
    ? (resolveReasoningEffortForModel(model, configuredReasoningEffort) ?? 'default')
    : configuredReasoningEffort
  const [reasoningOverride, setReasoningOverride] = useState<{
    agentId: string
    value: ThinkingOption
    version: number
    canonicalAtMutationStart?: ThinkingOption
  } | null>(null)
  const reasoningMutationVersionRef = useRef(0)
  const pendingReasoningEditRef = useRef<{
    agentId: string
    version: number
    effort: ThinkingOption
  } | null>(null)
  const failedReasoningVersionRef = useRef<number | null>(null)
  const activeReasoningOverride =
    reasoningOverride &&
    reasoningOverride.agentId === agent?.id &&
    (reasoningOverride.canonicalAtMutationStart === undefined ||
      reasoningOverride.canonicalAtMutationStart === canonicalReasoningEffort)
      ? reasoningOverride
      : null
  useEffect(() => {
    if (
      !reasoningOverride ||
      reasoningOverride.agentId !== agent?.id ||
      reasoningOverride.canonicalAtMutationStart === undefined ||
      reasoningOverride.canonicalAtMutationStart === canonicalReasoningEffort
    ) {
      return
    }
    setReasoningOverride((current) => (current === reasoningOverride ? null : current))
  }, [agent?.id, canonicalReasoningEffort, reasoningOverride])
  const reasoningEffort = activeReasoningOverride?.value ?? canonicalReasoningEffort
  const canonicalServiceTier = agent?.configuration?.service_tier ?? 'standard'
  const [serviceTierOverride, setServiceTierOverride] = useState<{
    agentId: string
    value: ServiceTierSelection
    version: number
  } | null>(null)
  const serviceTierMutationVersionRef = useRef(0)
  const activeServiceTierOverride = serviceTierOverride?.agentId === agent?.id ? serviceTierOverride : null
  const serviceTier = activeServiceTierOverride?.value ?? canonicalServiceTier
  const [fastMode, setFastMode] = useState(false)
  const capabilities = agent ? AGENT_RUNTIME_CAPABILITIES[agent.type] : undefined
  const supportsCherrySkills = capabilities?.skills !== false
  const supportsCherryMcp = capabilities?.mcp !== false
  const supportsKnowledgeBases = ordinary && capabilities?.knowledgeBases !== false
  const [selectedSkills, setSelectedSkills] = useState<LocalSkill[]>(() =>
    supportsCherrySkills ? getCachedSkillTokens(initialDraft.tokens).map(getSkillFromCachedToken) : []
  )
  const [shouldValidateSkills, setShouldValidateSkills] = useState(initialDraft.shouldValidateSkills)
  const [text, setTextState] = useState(() => initialDraft.text)
  const [draftTokens, setDraftTokens] = useState<ComposerSerializedToken[]>(() => initialDraft.tokens)
  const requestCommands = useCallback(() => {
    if (sessionId)
      void ipcApi
        .request('ai.agent.session.commands', { sessionId, refresh: true, ...(coordinator && { coordinator }) })
        .catch((error) => logger.warn('Could not load session commands', { error }))
  }, [sessionId, coordinator])
  const usesCherryPermissionMode = (capabilities?.permissionModes.length ?? 0) > 0
  const supportsPlan = ordinary && capabilities?.permissionModes.some((mode) => mode === 'plan')
  const localEffort = localInfo?.thoughtLevel
  const localExtraOptions = useMemo(() => {
    return localInfo?.configOptions?.filter(
      (option) => option.category !== 'model_config' && option.category !== 'model' && option.id !== localEffort?.id
    )
  }, [localInfo?.configOptions, localEffort?.id])
  const localPermissionCatalog = localInfo
    ? getLocalSessionPermission(localInfo)
    : (localView?.idleLaunchPermission ?? localView?.idleHostPermission ?? localView?.idleMode)
  const localPermissionSelection = isUnifiedLocalPermissionMode(localPermissionCatalog)
    ? localPermissionCatalog
    : undefined
  const localPlanOption = useMemo(() => findLocalPlanModeOption(localPermissionSelection), [localPermissionSelection])
  const runtimeControls = useSharedCacheValue(AGENT_SESSION_RUNTIME_CONTROLS_CACHE_KEY(sessionId))
  const launchOnQueued = launchOptions?.onQueued
  const launchOnSent = launchOptions?.onSent
  const [localLaunchQueuedItemId, setLocalLaunchQueuedItemId] = useState<string | null>(null)
  const launchQueuedItemId = launchOptions?.queuedItemId ?? localLaunchQueuedItemId
  const launchAcceptance = useSharedCacheValue(
    COMPOSER_FOLLOWUP_ACCEPTANCE_CACHE_KEY(launchQueuedItemId ?? 'untracked')
  )
  const consumedLaunchAcceptanceRef = useRef<string | null>(null)
  const hasDurableFollowUp = runtimeControls?.durableFollowUp ?? false
  const [isDirectSending, setIsDirectSending] = useState(false)
  const directSendInFlightRef = useRef(false)
  const composerMountedRef = useRef(true)
  useEffect(() => {
    composerMountedRef.current = true
    return () => {
      composerMountedRef.current = false
    }
  }, [])
  const releaseFollowupEditRef = useRef<() => void>(() => {})
  const consumeFollowupEditRef = useRef<() => void>(() => {})
  const draftTokensRef = useRef(draftTokens)
  const sessionTopicId = buildAgentSessionTopicId(sessionId)
  const layerActive = useComposerLayerActive()
  const { screenshotEnabled, startScreenshot } = useScreenshotChat({
    scopeKey: sessionTopicId,
    editingId: launchOptions?.editing?.messageId,
    active: layerActive,
    actionsRef,
    setFiles,
    isBlocked: () => directSendInFlightRef.current
  })
  const accessiblePaths = managed?.file.roots ?? sessionData?.accessiblePaths ?? EMPTY_ACCESSIBLE_PATHS
  const enableResourceMention = accessiblePaths.length > 0
  const userWorkspacePath = workspace?.type === 'user' ? (workingDirectory ?? workspace.path) : undefined
  const workspaceWarning = resolvedWorkspaceWarning ?? undefined
  const compaction = useAgentSessionCompaction(sessionId)
  const quickPanel = useOptionalQuickPanelSession()
  const togglePlanMode = useCallback(() => {
    const launcher = getLaunchers('root-panel').find((entry) => entry.id === 'plan-mode')
    if (launcher && quickPanel)
      dispatchLauncher(launcher, { quickPanel: quickPanel.getSnapshot(), source: 'root-panel' })
  }, [dispatchLauncher, getLaunchers, quickPanel])
  const rootPanelVisible =
    layerActive && Boolean(quickPanel?.isVisible && quickPanel.symbol === ComposerPanelSymbol.Root)
  const skillsPanelVisible =
    layerActive && Boolean(quickPanel?.isVisible && quickPanel.symbol === AGENT_SKILLS_LAUNCHER_ID)
  const knowledgeBasePanelVisible = Boolean(
    layerActive && quickPanel?.isVisible && quickPanel.symbol === ComposerPanelSymbol.KnowledgeBase
  )
  const skillsDataEnabled =
    supportsCherrySkills &&
    (selectedSkills.length > 0 ||
      getCachedSkillTokens(draftTokens).length > 0 ||
      rootPanelVisible ||
      skillsPanelVisible)
  const knowledgeBasesDataEnabled =
    supportsKnowledgeBases &&
    (selectedKnowledgeBases.length > 0 ||
      getAgentComposerTokenIds(draftTokens, 'knowledge').size > 0 ||
      rootPanelVisible ||
      knowledgeBasePanelVisible)
  const {
    skills: availableSkills,
    loading: isAvailableSkillsLoading,
    error: availableSkillsError,
    refresh: refreshAvailableSkills
  } = useAvailableSkills(agentId, userWorkspacePath, {
    enabled: skillsDataEnabled,
    ...(managed && {
      boundSkills: managed.skills,
      onRefreshBindings: managed.refreshSkills,
      bindingsPending: managed.skillsPending
    })
  })
  const remoteSkillCatalogs = useMcpSkills(
    managed?.mcpServerIds ?? agent?.mcps ?? [],
    supportsCherryMcp && (rootPanelVisible || skillsPanelVisible)
  )
  const skillByFilename = useMemo(
    () => new Map(availableSkills.map((skill) => [skill.filename, skill])),
    [availableSkills]
  )
  const { bases: allKnowledgeBases, isLoading: isKnowledgeBasesLoading } = useKnowledgeBases({
    enabled: knowledgeBasesDataEnabled
  })

  const showNonVisionImageNotice =
    ordinary &&
    agent?.type === 'pi-durable' &&
    model != null &&
    !isVisionModel(model) &&
    files.some((file) => file.type === FILE_TYPE.IMAGE)
  const handleRemoveImageAttachments = useCallback(() => {
    setFiles((prev) => prev.filter((file) => file.type !== FILE_TYPE.IMAGE))
  }, [setFiles])

  const fileCapabilities = useComposerFileCapabilities(model)
  const canAddImageFile = !ordinary || agent?.type === 'local' ? true : fileCapabilities.canAddImageFile
  const supportedExts = useMemo(
    () =>
      !ordinary
        ? [anyFileExt, '.txt']
        : agent?.type === 'local'
          ? [...textExts, ...documentExts, ...archiveExts, ...videoExts, ...imageExts, ...audioExts, anyFileExt]
          : fileCapabilities.supportedExts,
    [agent?.type, fileCapabilities.supportedExts, ordinary]
  )
  const supportedExtsRef = useLatest(supportedExts)
  const goalCommand = agentSlashCommands?.find(({ goalStatus, builtin }) => goalStatus && builtin)

  useEffect(() => {
    if (model?.supportsFastMode !== true) setFastMode(false)
  }, [model?.supportsFastMode])

  const commandIntentRef = useRef<AgentCommandIntent | undefined>(initialDraft.commandIntent)
  const commandIntentFor = useCallback(
    (value: string): AgentCommandIntent | undefined => {
      const invocation = parseAgentSlashCommand(value)
      if (!invocation || isAgentSkillName(invocation.name)) return
      const generation = runtimeControls?.generation
      const cached = commandIntentRef.current
      if (cached?.textName === invocation.name && cached.generation === generation) return cached
      const item = findAgentSlashCommand(
        sessionData?.slashCommands ?? capabilities?.slashCommands,
        invocation.name,
        ({ command }) => command.slice(1)
      )
      if (!item) return
      return { name: item.command.slice(1), textName: invocation.name, generation }
    },
    [capabilities?.slashCommands, runtimeControls?.generation, sessionData?.slashCommands]
  )

  useEffect(() => {
    commandIntentRef.current = commandIntentFor(text)
  }, [text, commandIntentFor])

  const setText = useCallback(
    (nextText: string) => {
      commandIntentRef.current = commandIntentFor(nextText)
      setTextState(nextText)
    },
    [commandIntentFor]
  )

  useEffect(() => {
    if (supportsCherrySkills && supportsKnowledgeBases) return

    const draft = { text, tokens: draftTokens }
    const supportedDraft = excludeComposerDraftTokens(
      draft,
      (token) =>
        (!supportsKnowledgeBases && token.kind === 'knowledge') ||
        (!supportsCherrySkills && token.kind === 'skill' && !isComposerSkillCommandToken(token))
    )
    if (supportedDraft !== draft) {
      actionsRef.current.replaceDraft(supportedDraft)
      setText(supportedDraft.text)
      setDraftTokens(supportedDraft.tokens)
      draftTokensRef.current = supportedDraft.tokens
    }
    if (!supportsCherrySkills) {
      setSelectedSkills((prev) => (prev.length === 0 ? prev : []))
      setShouldValidateSkills(false)
    }
    if (!supportsKnowledgeBases) {
      setSelectedKnowledgeBases((prev) => (prev.length === 0 ? prev : []))
    }
  }, [actionsRef, draftTokens, setSelectedKnowledgeBases, setText, supportsCherrySkills, supportsKnowledgeBases, text])

  useEffect(() => {
    if (!shouldValidateSkills || !supportsCherrySkills || isAvailableSkillsLoading || availableSkillsError) return

    const draft = { text, tokens: draftTokens }
    const validatedDraft = excludeComposerDraftTokens(draft, (token) => {
      if (token.kind !== 'skill' || isComposerSkillCommandToken(token)) return false
      return !skillByFilename.has(getSkillFromCachedToken(token).filename)
    })
    if (validatedDraft !== draft) {
      actionsRef.current.replaceDraft(validatedDraft)
      setText(validatedDraft.text)
      setDraftTokens(validatedDraft.tokens)
      draftTokensRef.current = validatedDraft.tokens
    }
    setSelectedSkills(
      getCachedSkillTokens(validatedDraft.tokens).flatMap((token) => {
        const skill = skillByFilename.get(getSkillFromCachedToken(token).filename)
        return skill ? [skill] : []
      })
    )
    setShouldValidateSkills(false)
  }, [
    actionsRef,
    availableSkillsError,
    draftTokens,
    isAvailableSkillsLoading,
    setText,
    shouldValidateSkills,
    skillByFilename,
    supportsCherrySkills,
    text
  ])
  const generatedTextDraft = useRef({
    generation: 0,
    intents: new Map<
      string,
      {
        controller: AbortController
        generation: number
        settled: boolean
        result: Promise<GeneratedTextAttachmentResult>
      }
    >()
  })
  const cancelGeneratedText = useCallback(() => {
    generatedTextDraft.current.generation++
    for (const intent of generatedTextDraft.current.intents.values()) intent.controller.abort()
  }, [])
  useEffect(() => {
    if (!layerActive) {
      cancelGeneratedText()
      return
    }
    const dispose = onGeneratedTextAttachment((request) => {
      if (request.topicId !== sessionTopicId) return
      request.claim(() => {
        const state = generatedTextDraft.current
        const previous = state.intents.get(request.intentId)
        if (previous)
          return previous.generation === state.generation ? previous.result : Promise.resolve({ kind: 'cancelled' })
        if (state.intents.size >= 128) {
          const oldest = [...state.intents].find(([, intent]) => intent.settled)
          if (!oldest) return Promise.resolve({ kind: 'unavailable' })
          state.intents.delete(oldest[0])
        }
        const generation = state.generation
        const controller = new AbortController()
        const result = (async (): Promise<GeneratedTextAttachmentResult> => {
          try {
            const aborted = new Promise<never>((_resolve, reject) =>
              controller.signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), {
                once: true
              })
            )
            const text = await Promise.race([request.capture(controller.signal), aborted])
            if (controller.signal.aborted || generatedTextDraft.current.generation !== generation)
              return { kind: 'cancelled' }
            const blob = new Blob([text], { type: 'text/plain;charset=utf-8' })
            const attachment: ComposerAttachment = {
              fileTokenSourceId: createComposerFileTokenSourceId(),
              blob,
              name: request.name,
              origin_name: request.name,
              ext: '.txt',
              size: blob.size,
              type: 'text',
              composerFileKind: 'pasted-text'
            }
            actionsRef.current.insertToken(agentFileToComposerToken(attachment))
            setFiles((previous) => [...previous, attachment])
            return { kind: 'attached', attachmentId: attachment.fileTokenSourceId }
          } catch {
            return { kind: controller.signal.aborted ? 'cancelled' : 'failed' }
          }
        })()
        const intent = { controller, generation, result, settled: false }
        state.intents.set(request.intentId, intent)
        void result.then(() => {
          intent.settled = true
        })
        return result
      })
    })
    return () => {
      dispose()
      cancelGeneratedText()
    }
  }, [actionsRef, cancelGeneratedText, layerActive, sessionTopicId, setFiles])
  const filesRef = useLatest(files)
  const selectedKnowledgeBasesRef = useLatest(selectedKnowledgeBases)
  const inputHistoryToolsRef = useRef<InputHistoryToolSnapshot | null>(null)
  const applyHistoryDraft = useCallback(
    (historyDraft: ComposerSerializedDraft, options: { source: 'history' | 'draft' }) => {
      const nextDraftTokens = getAgentDraftTokens(historyDraft.tokens)
      releaseFollowupEditRef.current()
      cancelGeneratedText()
      actionsRef.current.replaceDraft(historyDraft)
      setText(historyDraft.text)
      setDraftTokens(nextDraftTokens)
      draftTokensRef.current = nextDraftTokens
      setSelectedSkills(getCachedSkillTokens(nextDraftTokens).map(getSkillFromCachedToken))

      if (options.source === 'history') {
        // A recalled entry is plain text with no tokens, so every managed pick steps aside — skills
        // and files already do. A live knowledge selection would re-insert its chip on top of the
        // sentence the entry already carries, sending the same attachment claim twice.
        inputHistoryToolsRef.current ??= {
          files: filesRef.current,
          selectedKnowledgeBases: selectedKnowledgeBasesRef.current
        }
        setFiles([])
        setSelectedKnowledgeBases([])
        return
      }

      const savedTools = inputHistoryToolsRef.current
      inputHistoryToolsRef.current = null
      if (!savedTools) return
      setFiles(savedTools.files)
      setSelectedKnowledgeBases(savedTools.selectedKnowledgeBases)
    },
    [actionsRef, cancelGeneratedText, filesRef, selectedKnowledgeBasesRef, setFiles, setSelectedKnowledgeBases, setText]
  )
  const { isInputHistoryActive, navigateHistory, resetHistoryIndex, saveHistory } = useInputHistory({
    applyDraft: applyHistoryDraft,
    history: managed?.history
  })
  const [queuedEditOwnership, setQueuedEditOwnership] = useState<QueuedEditOwnership | null>(null)
  const queuedEditOwnershipRef = useRef<QueuedEditOwnership | null>(null)
  const ordinaryDraftPersistenceEnabled = draftPersistenceEnabled && !queuedEditOwnership && (ordinary || !sendDisabled)
  const removeLinkedFile = managed?.file.remove
  const handleTextChange = useCallback(
    (nextText: string) => {
      if (isInputHistoryActive) removeLinkedFile?.()
      resetHistoryIndex()
      inputHistoryToolsRef.current = null
      setText(nextText)
    },
    [isInputHistoryActive, removeLinkedFile, resetHistoryIndex, setText]
  )
  const handleInputHistoryNavigate = useCallback(
    (direction: InputHistoryDirection) => navigateHistory(direction, actionsRef.current.getDraft()),
    [actionsRef, navigateHistory]
  )

  useEffect(() => {
    draftTokensRef.current = draftTokens
  }, [draftTokens])

  const selectedKnowledgeBasesScopeKey = `${sessionTopicId}:${agentId}`
  const {
    selectableKnowledgeBases,
    selectedKnowledgeBasesInScope,
    resolveKnowledgeBaseMarker,
    restoreKnowledgeBaseSelection,
    isKnowledgeBaseDraftHydrated,
    knowledgeBaseIdsRef,
    syncKnowledgeBaseIds
  } = useComposerKnowledgeBaseScope({
    configuredKnowledgeBaseIds: supportsKnowledgeBases ? agent?.knowledgeBaseIds : undefined,
    allKnowledgeBases,
    isKnowledgeBasesLoading,
    scopeKey: selectedKnowledgeBasesScopeKey,
    selectedKnowledgeBases,
    setSelectedKnowledgeBases,
    knowledgeBaseRetrievalLabel,
    initialKnowledgeBaseIds: supportsKnowledgeBases ? initialDraft.knowledgeBaseIds : [],
    // The tool provider above is keyed by agent + session + workspace, so this hook remounts with the scope.
    remountsOnScopeChange: true
  })

  const draftCacheRevisionRef = useRef(getAgentDraftCacheRevision(draftCacheKey))
  useEffect(() => {
    // A replaced composer's passive cleanup runs before this mount effect leaves its revision visible.
    draftCacheRevisionRef.current = getAgentDraftCacheRevision(draftCacheKey)
  }, [draftCacheKey])
  const ownsManagedDraft = useRef(Boolean(initialDraft.text || initialDraft.files.length || initialDraft.tokens.length))
  const persistedOnceRef = useRef(false)
  useEffect(() => {
    if (!ordinaryDraftPersistenceEnabled || isInputHistoryActive || !isKnowledgeBaseDraftHydrated) return
    if (!persistedOnceRef.current) {
      persistedOnceRef.current = true
      return
    }

    syncKnowledgeBaseIds()
    const draft = actionsRef.current.getDraft()
    if (!ordinary && !draft.text && !files.length && !draft.tokens.length && !ownsManagedDraft.current) return
    ownsManagedDraft.current = true
    draftCacheRevisionRef.current = writeAgentDraftCache(draftCacheKey, {
      text: draft.text,
      tokens: ordinary
        ? draft.tokens
        : draft.tokens.filter(
            (token) => token.kind !== 'file' || files.some((file) => agentComposerTokenId.file(file) === token.id)
          ),
      commandIntent: commandIntentFor(draft.text),
      files,
      knowledgeBaseIds: supportsKnowledgeBases ? knowledgeBaseIdsRef.current : [],
      workspaceKey,
      agentId,
      shouldValidateSkills
    })
  }, [
    actionsRef,
    agentId,
    commandIntentFor,
    cancelGeneratedText,
    draftCacheKey,
    ordinary,
    ordinaryDraftPersistenceEnabled,
    draftTokens,
    files,
    isInputHistoryActive,
    isKnowledgeBaseDraftHydrated,
    knowledgeBaseIdsRef,
    supportsKnowledgeBases,
    syncKnowledgeBaseIds,
    text,
    workspaceKey,
    shouldValidateSkills
  ])

  const persistFinalDraft = useEffectEvent(() => {
    if (!ordinaryDraftPersistenceEnabled || isInputHistoryActive || !ordinary) return
    // Managed-sync token changes never reach `draftTokens` (isSyncingTokensRef suppresses
    // onTokensChange), so the cache must come from one surface serialization, not the shadow state.
    const draft = actionsRef.current.getDraft()
    const revision = writeAgentDraftCacheIfCurrent(
      draftCacheKey,
      {
        text: draft.text,
        tokens: draft.tokens,
        commandIntent: commandIntentFor(draft.text),
        files: filesRef.current,
        knowledgeBaseIds: supportsKnowledgeBases ? knowledgeBaseIdsRef.current : [],
        workspaceKey,
        agentId,
        shouldValidateSkills
      },
      draftCacheRevisionRef.current
    )
    if (revision !== null) draftCacheRevisionRef.current = revision
  })
  useEffect(() => () => persistFinalDraft(), [draftCacheKey, ordinaryDraftPersistenceEnabled, workspaceKey])

  const linkedFile = isInputHistoryActive ? undefined : managed?.file.token
  const tokens = useMemo(
    () => [
      ...files.map(agentFileToComposerToken),
      ...(linkedFile ? [linkedFile] : []),
      ...selectedKnowledgeBasesInScope.map((base) =>
        agentKnowledgeBaseToComposerToken(base, knowledgeBaseRetrievalLabel)
      ),
      ...selectedSkills.map(agentSkillToComposerToken)
    ],
    [files, knowledgeBaseRetrievalLabel, linkedFile, selectedKnowledgeBasesInScope, selectedSkills]
  )
  const resolveSkillMarker = useCallback(
    (marker: string): ComposerDraftToken | null => {
      if (marker.startsWith('/')) {
        const command = agentSlashCommands?.find((item) => item.skill && item.command === marker)
        return command ? createComposerSkillCommandToken(command.command, command.description) : null
      }
      const skill = skillByFilename.get(marker)
      return skill ? agentSkillToComposerToken(skill) : null
    },
    [agentSlashCommands, skillByFilename]
  )

  const notifyActions = managed?.onActionsChange
  const handleSurfaceActionsChange = useCallback(
    (actions: ComposerSurfaceActions) => {
      Object.assign(actionsRef.current, actions)
      notifyActions?.(actions)
    },
    [actionsRef, notifyActions]
  )

  useEffect(() => {
    if (!layerActive) return
    return EventEmitter.on(EVENT_NAMES.FOCUS_CHAT_COMPOSER, (payload) => {
      const topicId = typeof payload === 'object' && payload ? (payload as { topicId?: string }).topicId : undefined
      if (topicId !== sessionTopicId) return
      actionsRef.current.focus('end')
    })
  }, [actionsRef, layerActive, sessionTopicId])

  useEffect(() => {
    if (!layerActive) return
    return EventEmitter.on(EVENT_NAMES.INSERT_AGENT_COMPOSER_TOKEN, (payload) => {
      const data =
        typeof payload === 'object' && payload
          ? (payload as { topicId?: string; token?: ComposerDraftToken; updateOnly?: boolean })
          : null
      if (!data?.token || data.topicId !== sessionTopicId) return
      data.updateOnly ? actionsRef.current.insertToken(data.token, true) : actionsRef.current.insertToken(data.token)
    })
  }, [actionsRef, layerActive, sessionTopicId])

  // "Attach as context" from the file pane: the same chip and attachment an @-mention of the path creates.
  useEffect(() => {
    if (!layerActive) return
    return EventEmitter.on(EVENT_NAMES.ATTACH_AGENT_COMPOSER_PATH, (payload) => {
      const data = payload as
        | { topicId?: string; path?: string; kind?: 'file' | 'directory'; name?: string }
        | undefined
      if (!data?.path || data.topicId !== sessionTopicId) return
      if (data.kind === 'directory') {
        const key = getPathComparisonKey(data.path)
        const attached = actionsRef.current
          .getDraft()
          .tokens.some((token) => token.kind === 'folder' && getPathComparisonKey(token.promptText ?? '') === key)
        if (!attached) actionsRef.current.insertToken(createComposerFolderToken(data.path))
        return
      }
      const parsed = AbsoluteFilePathSchema.safeParse(data.path)
      if (!parsed.success || filesRef.current.some((file) => file.path === parsed.data)) return
      const attachment = { ...createAttachmentFromPath(parsed.data), ...(data.name && { origin_name: data.name }) }
      if (supportedExtsRef.current.length > 0 && !isSupportedExtension(attachment.ext, supportedExtsRef.current)) {
        toast.info(t('chat.input.file_not_supported'))
        return
      }
      actionsRef.current.insertToken(agentFileToComposerToken(attachment))
      setFiles((prev) => (prev.some((file) => file.path === attachment.path) ? prev : [...prev, attachment]))
    })
  }, [actionsRef, filesRef, layerActive, sessionTopicId, setFiles, supportedExtsRef, t])

  useEffect(() => {
    if (!launchOptions?.initialDraft) return
    const frameId = window.requestAnimationFrame(() => actionsRef.current.focus('end'))
    return () => window.cancelAnimationFrame(frameId)
  }, [actionsRef, launchOptions?.initialDraft])

  const insertSkillToken = useCallback(
    (skill: LocalSkill, inputAdapter?: QuickPanelInputAdapter) => {
      if (!inputAdapter?.insertToken) return

      const token = agentSkillToComposerToken(skill)
      const exists = selectedSkills.some((selectedSkill) => agentComposerTokenId.skill(selectedSkill) === token.id)
      if (!exists) {
        inputAdapter.insertToken(token)
        setSelectedSkills((prev) =>
          prev.some((selectedSkill) => agentComposerTokenId.skill(selectedSkill) === token.id) ? prev : [...prev, skill]
        )
      }
      inputAdapter.focus()
    },
    [selectedSkills]
  )

  const skillManageFooterAction = useMemo<ComposerToolFooterAction>(() => {
    const label = t('plugins.manage_skills')
    return {
      id: 'agent-skills:manage',
      panelSymbol: AGENT_SKILLS_LAUNCHER_ID,
      order: 10,
      label,
      ariaLabel: label,
      tooltip: label,
      icon: <Settings2 size={16} />,
      action: () => openResourceEditDialog({ kind: 'agent', id: agentId, initialTab: 'tools.skills' })
    }
  }, [agentId, t])

  const skillLabel = t('plugins.skills')
  const skillItems = useMemo<QuickPanelListItem[]>(() => {
    const serverNameCounts = new Map<string, number>()
    for (const { skills } of remoteSkillCatalogs) {
      const name = skills[0]?.serverName
      if (name !== undefined) serverNameCounts.set(name, (serverNameCounts.get(name) ?? 0) + 1)
    }
    return [
      ...createSkillQuickPanelItems(availableSkills, { skillLabel, onInsertSkill: insertSkillToken }),
      ...remoteSkillCatalogs.flatMap((catalog): QuickPanelListItem[] =>
        catalog.error
          ? [
              {
                id: `mcp-skill-error:${catalog.serverId}`,
                label: t('mcp.skills.unavailable'),
                icon: <McpLogo />,
                description: `${catalog.serverId}: ${catalog.error}`,
                disabled: true
              }
            ]
          : catalog.skills.map((skill) => {
              const description = `${skill.frontmatter.description} — ${skill.uri}`
              return {
                id: `mcp-skill:${JSON.stringify([skill.serverId, skill.uri])}`,
                label: `${skill.frontmatter.name} · ${skill.serverName}`,
                icon: <McpLogo />,
                description:
                  (serverNameCounts.get(skill.serverName) ?? 0) > 1
                    ? `${skill.serverId} · ${description}`
                    : description,
                filterText: `${skill.frontmatter.name} ${skill.serverName} ${skill.serverId} ${skill.frontmatter.description} ${skill.uri}`,
                searchAliases: [skillLabel],
                action: ({ inputAdapter }) => {
                  inputAdapter?.insertText(
                    t('mcp.skills.use', {
                      name: skill.frontmatter.name,
                      server: skill.serverName,
                      origin: JSON.stringify({ server_id: skill.serverId, skill_uri: skill.uri })
                    }) + ' ',
                    { tokenizeVariables: false }
                  )
                  inputAdapter?.focus()
                }
              }
            })
      )
    ]
  }, [availableSkills, insertSkillToken, remoteSkillCatalogs, skillLabel, t])
  const skillsLauncher = useMemo<ComposerToolLauncher>(() => {
    return {
      id: AGENT_SKILLS_LAUNCHER_ID,
      kind: 'panel',
      sources: ['root-panel'],
      order: 40,
      label: skillLabel,
      icon: <ToolCase />,
      searchAliases: [skillLabel],
      panelSymbol: AGENT_SKILLS_LAUNCHER_ID,
      rootSearchItems: skillItems.map((item) => ({ ...item, suffix: skillLabel })),
      action: ({ inputAdapter, parentPanel, queryAnchor, quickPanel, triggerInfo }) => {
        void refreshAvailableSkills().catch((error) => {
          logger.warn('Failed to refresh available skills when opening the skills panel', { error })
        })
        quickPanel.open({
          title: skillLabel,
          list: skillItems,
          symbol: AGENT_SKILLS_LAUNCHER_ID,
          parentPanel,
          ...prepareComposerQuickPanelSearch({ inputAdapter, queryAnchor, triggerInfo })
        })
      }
    }
  }, [refreshAvailableSkills, skillItems, skillLabel])

  useEffect(
    () =>
      supportsCherrySkills
        ? toolsRegistry.registerLaunchers(
            AGENT_SKILLS_LAUNCHER_ID,
            [skillsLauncher],
            ordinary ? [skillManageFooterAction] : []
          )
        : undefined,
    [ordinary, skillManageFooterAction, skillsLauncher, supportsCherrySkills, toolsRegistry]
  )

  // Keep an already-open skills submenu in sync once a refresh resolves — the launcher action opens
  // it with the current (possibly stale) closure, so an externally installed/removed skill would
  // otherwise only appear on the next open (mirrors the MCP status panel).
  const updateQuickPanelList = quickPanel?.updateList
  useEffect(() => {
    if (!skillsPanelVisible || !updateQuickPanelList) return
    updateQuickPanelList(skillItems)
  }, [skillsPanelVisible, skillItems, updateQuickPanelList])

  useEffect(() => {
    if (!showPinnedTools) return
    return toolsRegistry.registerLaunchers('composer-toolbar-settings', [], [customizeFooterAction])
  }, [customizeFooterAction, showPinnedTools, toolsRegistry])

  const handleRootPanelOpen = useCallback(() => {
    if (coordinator && agent) requestCommands()
    if (!supportsCherrySkills) return
    void refreshAvailableSkills().catch((error) => {
      logger.warn('Failed to refresh available skills when opening root panel', { error })
    })
  }, [agent, coordinator, requestCommands, refreshAvailableSkills, supportsCherrySkills])

  useComposerQuoteInsertion(actionsRef, sessionTopicId, !launchOptions?.editing)
  useComposerSelectionReferenceInsertion(actionsRef, sessionTopicId)
  useComposerPrefill(actionsRef, {
    topicId: sessionTopicId,
    enabled: !launchOptions?.editing,
    replaceDraft: (nextText) => {
      releaseFollowupEditRef.current()
      actionsRef.current.replaceDraft({ text: nextText, tokens: [] })
      handleTextChange(nextText)
      setFiles([])
      setSelectedSkills([])
      setDraftTokens([])
      draftTokensRef.current = []
    }
  })

  const abortAgentSession = useCallback(async () => {
    logger.info('Aborting agent session', { sessionTopicId })
    try {
      await chatStop?.()
    } catch (error) {
      logger.error('Failed to abort agent session', { sessionTopicId, error })
    }
  }, [chatStop, sessionTopicId])

  const handleAgentChange = useCallback(
    async (nextAgentId: string | null) => {
      if (!nextAgentId || nextAgentId === agentId) return
      if (onAgentChange) {
        await onAgentChange(nextAgentId)
        return
      }
      await reassignSessionAgent(sessionId, nextAgentId)
    },
    [agentId, onAgentChange, reassignSessionAgent, sessionId]
  )

  const handleCreateEmptySession = useCallback(() => {
    void onCreateEmptySession?.()
  }, [onCreateEmptySession])
  const hasNewSessionAction = Boolean(onCreateEmptySession)
  const newSessionLabelKey = minimalMode ? 'chat.add.topic.title' : 'agent.session.new'

  const rootPanelNewSessionItems = useMemo<QuickPanelListItem[]>(() => {
    const items: QuickPanelListItem[] = screenshotEnabled
      ? [
          {
            id: 'composer:screenshot',
            label: t('settings.shortcuts.screenshot_capture'),
            icon: <ScanLine size={16} />,
            searchAliases: getQuickPanelSearchAliases(t, 'settings.shortcuts.screenshot_capture', [
              'screenshot',
              'capture'
            ]),
            action: startScreenshot
          }
        ]
      : []
    if (!hasNewSessionAction) return items

    const label = t(newSessionLabelKey)

    return [
      ...items,
      {
        id: AGENT_NEW_SESSION_TOOL_ID,
        label,
        icon: <NewConversationIcon size={16} />,
        filterText: label,
        searchAliases: getQuickPanelSearchAliases(t, newSessionLabelKey),
        action: () => {
          handleCreateEmptySession()
        }
      }
    ]
  }, [handleCreateEmptySession, hasNewSessionAction, newSessionLabelKey, screenshotEnabled, startScreenshot, t])

  const localPermission = useMemo(
    () =>
      agent?.type === 'local' && !launchOptions?.editing
        ? {
            mode: localPermissionSelection,
            options: localExtraOptions,
            providerId: localView?.providerId,
            presetId: localPresetId,
            connecting: localView?.connecting,
            unavailable: localView?.permissionUnavailable,
            disabled: isStreaming || localView?.connecting === true
          }
        : undefined,
    [
      agent?.type,
      isStreaming,
      launchOptions?.editing,
      localExtraOptions,
      localPermissionSelection,
      localPresetId,
      localView?.connecting,
      localView?.permissionUnavailable,
      localView?.providerId
    ]
  )
  const toolsSession = useMemo(
    () => (sessionData && localPermission ? { ...sessionData, localPermission } : sessionData),
    [localPermission, sessionData]
  )
  const handleReasoningEffortChange = useCallback(
    (option: ThinkingOption) => {
      if (!agent) return

      const canonicalAtMutationStart = canonicalReasoningEffort
      const version = ++reasoningMutationVersionRef.current
      pendingReasoningEditRef.current = { agentId: agent.id, version, effort: option }
      setReasoningOverride({
        agentId: agent.id,
        value: option,
        version
      })

      void updateAgent(
        {
          id: agent.id,
          configuration: { reasoning_effort: option },
          // Validate against the session's effective model: under a session-level override the agent default is unchanged and would normalize away an effort the effective model supports (cherry-pr-review inv_98911732422a84bf).
          reasoningValidationModelId: model?.id
        },
        { showSuccessToast: false }
      ).then((updatedAgent) => {
        if (
          pendingReasoningEditRef.current?.agentId === agent.id &&
          pendingReasoningEditRef.current.version === version
        ) {
          pendingReasoningEditRef.current = null
        }
        if (!updatedAgent) {
          failedReasoningVersionRef.current = version
          setReasoningOverride((current) =>
            current?.agentId === agent.id && current.version === version ? null : current
          )
          return
        }
        setReasoningOverride((current) =>
          current?.agentId === agent.id && current.version === version
            ? {
                ...current,
                value: updatedAgent.configuration?.reasoning_effort ?? 'default',
                canonicalAtMutationStart
              }
            : current
        )
      })
    },
    [agent, canonicalReasoningEffort, model?.id, updateAgent]
  )
  const handleModelSelect = useCallback(
    async (nextModel?: Model) => {
      if (!agent || !canChangeModel || !nextModel) return
      if (nextModel.id === model?.id) return

      if (onModelSelectProp) {
        await onModelSelectProp(nextModel)
        return
      }

      const nextReasoningEffort = resolveReasoningEffortForModel(nextModel, reasoningEffort) ?? 'default'
      const pendingReasoningEdit =
        pendingReasoningEditRef.current?.agentId === agent.id ? pendingReasoningEditRef.current : null
      const previousReasoningOverride = activeReasoningOverride
      const version = ++reasoningMutationVersionRef.current
      setReasoningOverride({
        agentId: agent.id,
        value: nextReasoningEffort,
        version
      })

      const updatedSession = await updateSession({ id: sessionId, model: nextModel.id }, { showSuccessToast: false })
      if (!updatedSession) {
        setReasoningOverride((current) => {
          if (current?.agentId !== agent.id || current.version !== version) return current
          if (!previousReasoningOverride || previousReasoningOverride.version === failedReasoningVersionRef.current) {
            return null
          }

          const previousEditStillPending =
            pendingReasoningEditRef.current?.agentId === previousReasoningOverride.agentId &&
            pendingReasoningEditRef.current.version === previousReasoningOverride.version
          return previousEditStillPending || previousReasoningOverride.canonicalAtMutationStart !== undefined
            ? previousReasoningOverride
            : { ...previousReasoningOverride, canonicalAtMutationStart: canonicalReasoningEffort }
        })
        return
      }
      // Replaying the selection-time Agent update could overwrite a newer setting from another surface;
      // the agents API provides no conditional write to make that replay safe.
      if (
        pendingReasoningEdit &&
        pendingReasoningEditRef.current?.agentId === pendingReasoningEdit.agentId &&
        pendingReasoningEditRef.current?.version === pendingReasoningEdit.version
      ) {
        pendingReasoningEditRef.current = null
      }
      setReasoningOverride((current) => (current?.agentId === agent.id && current.version === version ? null : current))
    },
    [
      activeReasoningOverride,
      agent,
      canChangeModel,
      canonicalReasoningEffort,
      model?.id,
      onModelSelectProp,
      reasoningEffort,
      sessionId,
      updateSession
    ]
  )

  const handleServiceTierChange = useCallback(
    (tier: ServiceTierSelection) => {
      if (!agent) return
      const version = ++serviceTierMutationVersionRef.current
      setServiceTierOverride({ agentId: agent.id, value: tier, version })
      void updateAgent({ id: agent.id, configuration: { service_tier: tier } }, { showSuccessToast: false }).then(
        () => {
          setServiceTierOverride((current) =>
            current?.agentId === agent.id && current.version === version ? null : current
          )
        }
      )
    },
    [agent, updateAgent]
  )

  // File reconcile (prune + dedup) is owned by attachmentTool via the tools DI seam. Skill
  // reconcile stays here (agent-only, no shared duplication) alongside the editor draft-token
  // cache snapshot, which is variant state.
  const reconcileTokens = useComposerTokenReconcile({ scope, model, session: toolsSession })
  const handleTokensChange = useCallback(
    (draftTokens: readonly ComposerSerializedToken[]) => {
      const nextDraftTokens = getAgentDraftTokens(draftTokens)
      setDraftTokens(nextDraftTokens)
      draftTokensRef.current = nextDraftTokens
      reconcileTokens(draftTokens)
      if (linkedFile && !draftTokens.some(({ id }) => id === linkedFile.id)) removeLinkedFile?.()

      const skillTokens = getCachedSkillTokens(draftTokens)
      const skillTokenIds = getAgentComposerTokenIds(skillTokens)
      setSelectedSkills((prev) => {
        const next = prev.filter((skill) => skillTokenIds.has(agentComposerTokenId.skill(skill)))
        const nextIds = new Set(next.map(agentComposerTokenId.skill))
        let changed = next.length !== prev.length

        for (const token of skillTokens) {
          const skill = availableSkills.find((candidate) => {
            const candidateId = agentComposerTokenId.skill(candidate)
            return candidateId === token.id || candidate.name === token.label || candidate.filename === token.label
          })
          if (!skill) continue

          const skillId = agentComposerTokenId.skill(skill)
          if (nextIds.has(skillId)) continue
          next.push(skill)
          nextIds.add(skillId)
          changed = true
        }

        return changed ? next : prev
      })
    },
    [availableSkills, linkedFile, removeLinkedFile, reconcileTokens]
  )

  const resolvedNewlineShortcut = resolveNewlineShortcut(newlineShortcut, sendMessageShortcut)
  const resolvedSteerShortcut = resolveSteerShortcut(steerShortcut, sendMessageShortcut, resolvedNewlineShortcut)
  const sendKeyLabel = getComposerShortcutLabel(sendMessageShortcut)
  const steerKeyLabel = getComposerShortcutLabel(resolvedSteerShortcut)

  const placeholderText =
    managed?.inputLabel ??
    (minimalMode
      ? t('minimal.input.placeholder')
      : !isStreaming
        ? t('agent.input.placeholder')
        : steerWhileBusy
          ? t('agent.input.placeholder_steering')
          : t('agent.input.placeholder_streaming', { sendKey: sendKeyLabel, steerKey: steerKeyLabel }))

  const buildQueuedPayload = useCallback(
    (draft: ComposerSerializedDraft): ComposerQueuedMessagePayload | null => {
      const supportedDraft = excludeComposerDraftTokens(
        draft,
        (token) =>
          (!supportsCherrySkills && token.kind === 'skill' && !isComposerSkillCommandToken(token)) ||
          (!supportsKnowledgeBases && token.kind === 'knowledge')
      )
      const payload = buildComposerQueuedPayload(supportedDraft, {
        files,
        fileTokenId: agentComposerTokenId.file,
        extra: () => ({
          reasoningEffortSelection: reasoningEffort,
          reasoningEffort: model ? resolveSupportedReasoningEffort(model, reasoningEffort) : reasoningEffort,
          serviceTier: model ? resolveSupportedServiceTier(model, serviceTier) : serviceTier,
          ...(fastMode && model?.supportsFastMode === true ? { fastMode: true } : {})
        })
      })
      if (!payload) return null

      const tokenIds = getAgentComposerTokenIds(supportedDraft.tokens)
      const knowledgeBaseIds = selectedKnowledgeBasesInScope
        .filter((base) => tokenIds.has(agentComposerTokenId.knowledge(base)))
        .map((base) => base.id)
      return {
        ...payload,
        userMessageParts: withKnowledgeScopePart(payload.userMessageParts, knowledgeBaseIds)
      }
    },
    [
      fastMode,
      files,
      model,
      reasoningEffort,
      selectedKnowledgeBasesInScope,
      serviceTier,
      supportsCherrySkills,
      supportsKnowledgeBases
    ]
  )

  const sendQueuedPayload = useCallback(
    async (payload: ComposerQueuedMessagePayload, followUp = false, resendUnsentMessageId?: string) => {
      if (!chatSendMessage || sendDisabled) return false
      try {
        const attachments = payload.attachments ?? []
        const originals = launchOptions?.initialParts?.filter((part): part is FileUIPart => part.type === 'file') ?? []
        const retainedParts = attachments.map((attachment) => {
          const index = initialDraft.files.findIndex((file) => file.fileTokenSourceId === attachment.fileTokenSourceId)
          return index >= 0 ? originals[index] : undefined
        })
        const addedParts = await buildAgentFilePartsForAttachments(
          attachments.filter((_, index) => !retainedParts[index]),
          accessiblePaths
        )
        let addedIndex = 0
        const fileParts = retainedParts.map((part) => part ?? addedParts[addedIndex++])
        const sent = await chatSendMessage(
          { text: payload.text },
          {
            body: {
              agentId,
              sessionId,
              userMessageParts: [
                ...(supportsKnowledgeBases
                  ? payload.userMessageParts
                  : withKnowledgeScopePart(payload.userMessageParts, [])),
                ...fileParts
              ],
              reasoningEffort: payload.reasoningEffort,
              serviceTier: payload.serviceTier,
              ...(payload.fastMode ? { fastMode: true } : {}),
              ...(followUp ? { followUp: true } : {}),
              ...(resendUnsentMessageId ? { resendUnsentMessageId } : {})
            }
          }
        )
        if (sent === false) return false
        void EventEmitter.emit(EVENT_NAMES.SEND_MESSAGE, { topicId: sessionTopicId })
        saveHistory(getComposerHistoryText(payload.userMessageParts))
        launchOptions?.onSent?.()
        return true
      } catch (error: unknown) {
        logger.warn('Failed to send message:', error as Error)
        toast.errorFromException(error)
        return false
      }
    },
    [
      accessiblePaths,
      agentId,
      sendDisabled,
      chatSendMessage,
      initialDraft.files,
      launchOptions,
      saveHistory,
      sessionId,
      sessionTopicId,
      supportsKnowledgeBases
    ]
  )

  const captureOrdinaryDraft = useCallback((): RestoredAgentComposerDraftCache => {
    if (isInputHistoryActive) return readAgentDraftCache(draftCacheKey, { workspaceKey, agentId })
    const draft = actionsRef.current.getDraft()
    return {
      text: draft.text,
      tokens: getAgentDraftTokens(draft.tokens),
      commandIntent: commandIntentFor(draft.text),
      files: filesRef.current,
      knowledgeBaseIds: supportsKnowledgeBases ? knowledgeBaseIdsRef.current : [],
      workspaceKey,
      agentId,
      shouldValidateSkills
    }
  }, [
    actionsRef,
    agentId,
    commandIntentFor,
    draftCacheKey,
    filesRef,
    isInputHistoryActive,
    knowledgeBaseIdsRef,
    shouldValidateSkills,
    supportsKnowledgeBases,
    workspaceKey
  ])

  const applyOrdinaryDraft = useCallback(
    (draft: RestoredAgentComposerDraftCache) => {
      const nextDraftTokens = getAgentDraftTokens(draft.tokens)
      resetHistoryIndex()
      inputHistoryToolsRef.current = null
      actionsRef.current.replaceDraft({ text: draft.text, tokens: nextDraftTokens })
      setDraftTokens(nextDraftTokens)
      draftTokensRef.current = nextDraftTokens
      setText(draft.text)
      setFiles(draft.files)
      setSelectedSkills(getCachedSkillTokens(nextDraftTokens).map(getSkillFromCachedToken))
      restoreKnowledgeBaseSelection(draft.knowledgeBaseIds)
      setShouldValidateSkills(draft.shouldValidateSkills)
      commandIntentRef.current = draft.commandIntent
    },
    [actionsRef, resetHistoryIndex, restoreKnowledgeBaseSelection, setFiles, setText]
  )

  const restoreRejectedDraft = useEffectEvent(() => {
    if (
      ownsManagedDraft.current ||
      isInputHistoryActive ||
      managed?.file.token ||
      initialDraft.workspaceKey !== workspaceKey
    )
      return
    const restored = readAgentDraftCache(draftCacheKey, { workspaceKey, agentId, strict: true })
    if (restored.text || restored.files.length || restored.tokens.length) applyOrdinaryDraft(restored)
  })
  useEffect(() => {
    if (!initialDraft.pendingReceipt) return
    let active = true
    void initialDraft.pendingReceipt.then((accepted) => {
      if (active && !accepted) restoreRejectedDraft()
    })
    return () => {
      active = false
    }
  }, [initialDraft.pendingReceipt])

  const clearCurrentDraft = useCallback(() => {
    cancelGeneratedText()
    const hadQueuedEditOwnership = queuedEditOwnershipRef.current !== null
    consumeFollowupEditRef.current()
    if (!hadQueuedEditOwnership) {
      setText('')
      setFiles([])
      setSelectedSkills([])
      setShouldValidateSkills(false)
      setDraftTokens([])
      draftTokensRef.current = []
      if (ordinary && ordinaryDraftPersistenceEnabled) {
        draftCacheRevisionRef.current = writeAgentDraftCache(draftCacheKey, {
          text: '',
          tokens: [],
          files: [],
          knowledgeBaseIds: supportsKnowledgeBases ? knowledgeBaseIdsRef.current : [],
          workspaceKey,
          agentId
        })
      }
    }
    // Drop the input-history nav state so a recalled draft that gets sent/queued
    // does not leave useInputHistory pointing at it; otherwise the next
    // ArrowDown would restore the already-sent draft and ArrowUp would resume
    // from a stale index.
    resetHistoryIndex()
    inputHistoryToolsRef.current = null
  }, [
    agentId,
    cancelGeneratedText,
    draftCacheKey,
    ordinary,
    ordinaryDraftPersistenceEnabled,
    knowledgeBaseIdsRef,
    resetHistoryIndex,
    setFiles,
    setText,
    supportsKnowledgeBases,
    workspaceKey
  ])

  const isActiveQueueScope = useCallback(() => ordinary && composerMountedRef.current, [ordinary])

  // Queue mode (same as chat): while the session streams, follow-ups queue here and auto-drain on idle.
  const runtimeTopicId = useAgentSessionStreamTopic(sessionId)
  const usesNativeFollowupQueue = hasDurableFollowUp && Boolean(onEditQueuedFollowup)
  const openDeliverySender = useCallback((delivery: QueuedSessionDeliveryItem) => {
    openRoute(CONVERSATION_ROUTES.agent.path, {
      [CONVERSATION_ROUTES.agent.keyParam]: delivery.senderSessionId
    })
  }, [])
  const {
    items: queuedFollowups,
    enqueue: enqueueFollowup,
    sendId: sendFollowup,
    removeId: removeFollowup,
    reorder: reorderFollowups,
    editItem: editFollowup,
    releaseEdit,
    consumeEdit,
    retainEdit: retainFollowupEdit,
    getActiveEditLease: getActiveFollowupEditLease,
    settleRetainedEdit: settleRetainedFollowupEdit,
    paused: followupPaused,
    setPaused: setFollowupPaused
  } = useFollowupQueue({
    scopeKey: launchOptions?.editing ? `${sessionTopicId}:edit:${launchOptions.editing.messageId}` : sessionTopicId,
    statusTopicId: !ordinary || sendDisabled || launchOptions?.editing ? undefined : runtimeTopicId,
    isScopeActive: isActiveQueueScope
  })
  const endQueuedEditOwnership = useCallback(
    (resolution: 'restore-ordinary' | 'replace-draft') => {
      const ownership = queuedEditOwnershipRef.current
      if (!ownership) return false
      queuedEditOwnershipRef.current = null
      setQueuedEditOwnership(null)
      if (resolution === 'restore-ordinary') {
        if (draftPersistenceEnabled) {
          draftCacheRevisionRef.current = writeAgentDraftCache(draftCacheKey, ownership.ordinaryDraft)
        }
        applyOrdinaryDraft(ownership.ordinaryDraft)
      }
      return true
    },
    [applyOrdinaryDraft, draftCacheKey, draftPersistenceEnabled]
  )
  const setQueuedEditConsumptionPending = useCallback((pending: boolean) => {
    const ownership = queuedEditOwnershipRef.current
    if (!ownership || ownership.consumptionPending === pending) return
    const next = { ...ownership, consumptionPending: pending }
    queuedEditOwnershipRef.current = next
    setQueuedEditOwnership(next)
  }, [])
  const releaseFollowupEditWithOwnership = useCallback(() => {
    endQueuedEditOwnership('replace-draft')
    releaseEdit()
  }, [endQueuedEditOwnership, releaseEdit])
  const consumeFollowupEditWithOwnership = useCallback(() => {
    endQueuedEditOwnership('restore-ordinary')
    consumeEdit()
  }, [consumeEdit, endQueuedEditOwnership])
  releaseFollowupEditRef.current = releaseFollowupEditWithOwnership
  consumeFollowupEditRef.current = consumeFollowupEditWithOwnership
  const settleFailedRetainedEdit = useCallback(
    (lease: FollowupEditLease | null) => {
      if (!lease) return
      settleRetainedFollowupEdit(lease, composerMountedRef.current ? 'restore' : 'release')
    },
    [settleRetainedFollowupEdit]
  )
  useEffect(() => {
    if (!queuedEditOwnership) return
    const ownedItem = queuedFollowups.find((item) => item.id === queuedEditOwnership.itemId)
    if (ownedItem?.editing || queuedEditOwnership.consumptionPending) return
    endQueuedEditOwnership('restore-ordinary')
  }, [endQueuedEditOwnership, queuedEditOwnership, queuedFollowups])
  const launchQueuedItemPending = launchQueuedItemId
    ? queuedFollowups.some((item) => item.id === launchQueuedItemId)
    : false
  const mountedLaunchQueuedItemIdRef = useRef(launchQueuedItemId ?? null)
  const observedLaunchQueuedItemRef = useRef(false)
  useEffect(() => {
    if (!launchQueuedItemId || consumedLaunchAcceptanceRef.current === launchQueuedItemId) return
    if (launchQueuedItemPending) {
      observedLaunchQueuedItemRef.current = true
      return
    }
    const restored = mountedLaunchQueuedItemIdRef.current === launchQueuedItemId
    // A fresh enqueue can briefly precede its snapshot; reconcile absence only after the item was observed or restored.
    if (!launchAcceptance && !restored && !observedLaunchQueuedItemRef.current) return
    consumedLaunchAcceptanceRef.current = launchQueuedItemId
    setLocalLaunchQueuedItemId(null)
    launchOnSent?.()
  }, [launchAcceptance, launchOnSent, launchQueuedItemId, launchQueuedItemPending])
  const promptSuggestionCapability =
    runtimeControls?.promptSuggestion ??
    (agent?.type ? resolveAgentPromptSuggestionCapability(agent.type, localPresetId) : undefined)
  const promptSuggestionSupported = promptSuggestionCapability
    ? supportsPromptSuggestion(promptSuggestionCapability)
    : true
  const promptSuggestion = useAgentPromptSuggestion({
    sessionId,
    messages: promptSuggestionMessages,
    model,
    localModelId: localInfo?.activeModel?.id,
    supported: promptSuggestionSupported,
    busy: isStreaming,
    blocked:
      !layerActive ||
      sendDisabled ||
      isDirectSending ||
      quotaBlocksSend ||
      !!launchOptions ||
      text.length > 0 ||
      draftTokens.length > 0 ||
      files.length > 0 ||
      selectedSkills.length > 0 ||
      selectedKnowledgeBases.length > 0 ||
      queuedFollowups.length > 0
  })

  // After editItem hands over the queued item, keep live tokens and managed selections aligned
  // with the restored draft so subsequent edits retain its tools.
  const restoreFollowupDraft = useCallback(
    (item: FollowupQueueItem) => {
      const nextDraftTokens = getAgentDraftTokens(item.draft.tokens)
      resetHistoryIndex()
      inputHistoryToolsRef.current = null
      cancelGeneratedText()
      actionsRef.current.replaceDraft(item.draft)
      setDraftTokens(nextDraftTokens)
      draftTokensRef.current = nextDraftTokens
      setText(item.draft.text)
      setFiles(item.payload.attachments ?? [])
      setSelectedSkills(getCachedSkillTokens(nextDraftTokens).map(getSkillFromCachedToken))
      restoreKnowledgeBaseSelection(getKnowledgeBaseIdsFromParts(item.payload.userMessageParts) ?? [])
      const queuedReasoningSelection =
        item.payload.reasoningEffortSelection ?? item.payload.reasoningEffort ?? 'default'
      if (queuedReasoningSelection !== reasoningEffort) handleReasoningEffortChange(queuedReasoningSelection)
      handleServiceTierChange(item.payload.serviceTier ?? 'standard')
      setFastMode(item.payload.fastMode === true)
    },
    [
      actionsRef,
      cancelGeneratedText,
      handleReasoningEffortChange,
      handleServiceTierChange,
      reasoningEffort,
      resetHistoryIndex,
      restoreKnowledgeBaseSelection,
      setFiles,
      setText
    ]
  )

  // A message the runtime withdrew before the agent received it: sent again as it was, or brought back to edit.
  useEffect(() => {
    if (!ordinary || !layerActive) return
    return EventEmitter.on(EVENT_NAMES.RESTORE_AGENT_COMPOSER_MESSAGE, (payload) => {
      const data = payload as { topicId?: string; messageId?: string; parts?: CherryMessagePart[]; send?: boolean }
      if (!data?.messageId || !data.parts?.length || data.topicId !== sessionTopicId) return
      if (data.send) {
        void sendQueuedPayload(
          { text: getComposerHistoryText(data.parts), userMessageParts: data.parts },
          isStreaming,
          data.messageId
        )
        return
      }
      if (actionsRef.current.getDraft().text.trim() || filesRef.current.length > 0) {
        toast.warning(t('agent.unsent_message.input_not_empty'))
        return
      }
      const edited = createEditableMessageDraft(data.parts, data.messageId)
      releaseFollowupEditRef.current()
      restoreFollowupDraft({
        id: data.messageId,
        draft: { text: edited.text, tokens: edited.draftTokens },
        payload: {
          text: edited.text,
          userMessageParts: data.parts,
          attachments: edited.files
        }
      })
      actionsRef.current.focus('end')
    })
  }, [
    actionsRef,
    filesRef,
    isStreaming,
    layerActive,
    ordinary,
    restoreFollowupDraft,
    sendQueuedPayload,
    sessionTopicId,
    t
  ])

  const attachmentBusy = managed && getLaunchers('popover').some((tool) => tool.id === 'attachment' && tool.disabled)
  const managedBusy = Boolean(attachmentBusy || managed?.file.pending)
  const handleSendDraft = useCallback(
    async (draft: ComposerSerializedDraft, options?: { steer?: boolean; followUp?: boolean }) => {
      if (sendDisabled || (agent?.type === 'local' && !agent.localRuntime?.enabled)) return
      if (directSendInFlightRef.current) return
      if (!model && agent?.type !== 'local') {
        toast.error(t('code.model_required'))
        return
      }
      if (workspaceWarning) {
        toast.error(workspaceWarning)
        return
      }
      if (managed) {
        if (managedBusy) return
        // The host needs the original tokens before file promotion, command dispatch or local queueing.
        directSendInFlightRef.current = true
        setIsDirectSending(true)
        const revision = ownsManagedDraft.current ? draftCacheRevisionRef.current : undefined
        try {
          const receipt = managed.submit(draft, files, !!options?.followUp, reasoningEffort)
          const accepted = await (revision === undefined
            ? receipt
            : agentDraftRevisionManager.track(draftCacheKey, revision, receipt))
          if (!accepted) return
          // The receipt may arrive after navigation. Only clear the revision this editor submitted.
          if (revision !== undefined) {
            writeAgentDraftCacheIfCurrent(
              draftCacheKey,
              { text: '', tokens: [], files: [], knowledgeBaseIds: [], workspaceKey, agentId },
              revision
            )
          }
          if (composerMountedRef.current && isSameComposerSerializedDraft(actionsRef.current.getDraft(), draft)) {
            ownsManagedDraft.current = false
            actionsRef.current.replaceDraft({ text: '', tokens: [] }, { emitUpdate: false, resetHistory: true })
            managed.file.remove()
            clearCurrentDraft()
          }
        } finally {
          directSendInFlightRef.current = false
          if (composerMountedRef.current) setIsDirectSending(false)
        }
        return
      }

      const payload = buildQueuedPayload(draft)
      if (!payload) return
      cancelGeneratedText()

      const invocation = parseAgentSlashCommand(payload.text)
      if (invocation && !isAgentSkillName(invocation.name) && !payload.attachments?.length && !launchOptions?.editing) {
        const command = commandIntentFor(payload.text)
        directSendInFlightRef.current = true
        setIsDirectSending(true)
        try {
          const result = await ipcApi.request('ai.agent.session.run_slash_command', {
            sessionId,
            text: payload.text,
            generation: command?.generation,
            commandName: command?.name
          })
          if (!result.submitAsMessage && (command || !result.unrecognized)) {
            if (!command && result.commandName) {
              commandIntentRef.current = {
                name: result.commandName,
                textName: invocation.name,
                generation: result.generation
              }
            }
            if (result.notice) {
              const { severity, title, description } = result.notice
              toast[severity]({ title, description })
            }
            if (result.accepted) clearCurrentDraft()
            else if (!result.notice) toast.error(t('error.unknown'))
            return
          }
        } catch (error) {
          toast.errorFromException(error)
          return
        } finally {
          directSendInFlightRef.current = false
          setIsDirectSending(false)
        }
      }

      // Busy (streaming) → queue the follow-up; the head auto-drains when the session goes idle and
      // the dock lets the user steer/edit/remove items. The steer shortcut opts out of the queue and
      // falls through to the direct send below, mirroring the dock's "insert" action.
      // A runtime with a durable native queue receives the follow-up at once so it survives a crash.
      const followUp = isStreaming && !options?.steer && !steerWhileBusy
      if (followUp && !hasDurableFollowUp) {
        const retainedEdit = retainFollowupEdit()
        setQueuedEditConsumptionPending(true)
        let queued: ComposerFollowupQueueItem | null = null
        try {
          queued = await enqueueFollowup(draft, payload, { retainedEdit })
        } finally {
          if (composerMountedRef.current) setQueuedEditConsumptionPending(false)
        }
        if (queued) {
          if (launchOnSent) {
            if (composerMountedRef.current) setLocalLaunchQueuedItemId(queued.id)
            launchOnQueued?.(queued.id)
          }
          if (
            composerMountedRef.current &&
            !getActiveFollowupEditLease() &&
            isSameComposerSerializedDraft(actionsRef.current.getDraft(), draft)
          ) {
            clearCurrentDraft()
          }
        } else {
          settleFailedRetainedEdit(retainedEdit)
        }
        return
      }

      const retainedEdit = retainFollowupEdit()
      const preparing =
        agentWorkspaceProvisioningService.getSnapshot(sessionId).pendingProvision && !launchOptions?.editing
      const backup = preparing && !retainedEdit ? captureOrdinaryDraft() : undefined
      if (backup) clearCurrentDraft()
      let sent = false
      directSendInFlightRef.current = true
      setIsDirectSending(!backup)
      try {
        sent = await sendQueuedPayload(payload, followUp)
        if (sent) {
          if (backup) return
          if (retainedEdit) settleRetainedFollowupEdit(retainedEdit, 'consume')
          if (
            composerMountedRef.current &&
            !getActiveFollowupEditLease() &&
            isSameComposerSerializedDraft(actionsRef.current.getDraft(), draft)
          ) {
            clearCurrentDraft()
          }
        }
      } finally {
        if (!sent && backup) {
          if (composerMountedRef.current) {
            const current = captureOrdinaryDraft()
            applyOrdinaryDraft(
              current.text || current.files.length || current.tokens.length
                ? appendConversationDraft(current, await toConversationDraft(backup))
                : backup
            )
          } else {
            handOffAgentDraft(sessionId, await toConversationDraft(backup))
          }
        }
        if (!sent) settleFailedRetainedEdit(retainedEdit)
        directSendInFlightRef.current = false
        if (composerMountedRef.current) setIsDirectSending(false)
      }
    },
    [
      managed,
      managedBusy,
      agentId,
      draftCacheKey,
      workspaceKey,
      files,
      reasoningEffort,
      actionsRef,
      agent,
      applyOrdinaryDraft,
      captureOrdinaryDraft,
      buildQueuedPayload,
      cancelGeneratedText,
      clearCurrentDraft,
      commandIntentFor,
      enqueueFollowup,
      getActiveFollowupEditLease,
      isStreaming,
      model,
      hasDurableFollowUp,
      launchOptions?.editing,
      launchOnQueued,
      launchOnSent,
      retainFollowupEdit,
      sessionId,
      sendDisabled,
      sendQueuedPayload,
      settleFailedRetainedEdit,
      settleRetainedFollowupEdit,
      setQueuedEditConsumptionPending,
      steerWhileBusy,
      t,
      workspaceWarning
    ]
  )

  const { getItems: getEntityReferenceItems, hasPendingReference } = useEntityReferenceMentionItems({
    entityType: 'session',
    excludeId: sessionId
  })
  const resourceMentionSources = useAgentResourceMentionSource({
    accessiblePaths,
    files,
    setFiles,
    supportedExts,
    enabled: enableResourceMention && !managedBusy && (!managed || (!sendDisabled && !isDirectSending)),
    getAdditionalItems: ordinary ? getEntityReferenceItems : undefined,
    onSelectFile: managed?.file.select
  })

  const mcpToolbarActive = isMcpToolbarActive({ scope: TopicType.Session, agent })
  const toolbarCustomTools = useMemo<ComposerToolbarCustomTool[]>(() => {
    const newSessionLabel = t(newSessionLabelKey)
    const skillLabel = t('plugins.skills')
    const slashCommandsLabel = t('chat.input.slash_commands.title')
    return [
      ...(screenshotEnabled
        ? [
            {
              id: 'composer:screenshot',
              label: t('settings.shortcuts.screenshot_capture'),
              icon: <ScanLine size={18} />,
              requiresPanel: false,
              availableWithoutModel: true,
              onSelect: startScreenshot
            }
          ]
        : []),
      ...(hasNewSessionAction
        ? [
            {
              id: AGENT_NEW_SESSION_TOOL_ID,
              label: newSessionLabel,
              icon: <NewConversationIcon size={18} aria-hidden />,
              customizePlacement: 'leading' as const,
              requiresPanel: false,
              onSelect: () => handleCreateEmptySession()
            }
          ]
        : []),
      {
        id: 'skills',
        label: skillLabel,
        icon: <ToolCase size={18} aria-hidden />,
        onSelect: ({ unifiedPanelControl }) =>
          unifiedPanelControl?.open({ launcherId: AGENT_SKILLS_LAUNCHER_ID, searchText: skillLabel })
      },
      {
        id: 'slash-commands',
        label: slashCommandsLabel,
        icon: <Terminal size={18} aria-hidden />,
        onSelect: ({ unifiedPanelControl }) => {
          requestCommands()
          unifiedPanelControl?.open({ searchText: slashCommandsLabel })
        }
      },
      {
        id: ComposerPanelSymbol.McpStatus,
        label: 'MCP',
        icon: <McpLogo width={18} height={18} aria-hidden />,
        active: mcpToolbarActive,
        onSelect: ({ unifiedPanelControl }) =>
          unifiedPanelControl?.open({ launcherId: ComposerPanelSymbol.McpStatus, searchText: 'MCP' })
      }
    ] satisfies ComposerToolbarCustomTool[]
  }, [
    handleCreateEmptySession,
    hasNewSessionAction,
    mcpToolbarActive,
    newSessionLabelKey,
    requestCommands,
    screenshotEnabled,
    startScreenshot,
    t
  ])

  const showsPermissionModeToolbar =
    usesCherryPermissionMode ||
    (agent?.type === 'local' && !!(localPermissionSelection || localPermission?.unavailable) && !launchOptions?.editing)
  const renderQuickPanelShortcuts = useCallback(
    ({
      inputAdapter,
      unifiedPanelControl
    }: {
      inputAdapter?: AgentComposerInputAdapter
      unifiedPanelControl?: AgentComposerUnifiedPanelControl
    }) => (
      <ComposerToolbarShortcuts
        scope={TopicType.Session}
        pinnedIds={pinnedToolIds}
        onPinnedIdsChange={setPinnedToolIds}
        onResetPinnedIds={resetPinnedToolIds}
        isDefault={pinnedToolsAtDefault}
        customTools={toolbarCustomTools}
        hiddenIds={[
          ...(showsPermissionModeToolbar ? [] : ['permission-mode']),
          ...(supportsKnowledgeBases ? [] : ['knowledge-base']),
          ...(supportsCherrySkills ? [] : ['skills']),
          ...(supportsCherryMcp ? [] : [ComposerPanelSymbol.McpStatus])
        ]}
        customizeOpen={customizeToolbarOpen}
        onCustomizeOpenChange={setCustomizeToolbarOpen}
        isModelUnavailable={isModelUnavailable}
        inputAdapter={inputAdapter}
        unifiedPanelControl={unifiedPanelControl}
      />
    ),
    [
      customizeToolbarOpen,
      isModelUnavailable,
      pinnedToolIds,
      pinnedToolsAtDefault,
      resetPinnedToolIds,
      setCustomizeToolbarOpen,
      setPinnedToolIds,
      showsPermissionModeToolbar,
      supportsCherryMcp,
      supportsCherrySkills,
      supportsKnowledgeBases,
      toolbarCustomTools
    ]
  )

  const controlSlots = renderControls({
    localView,
    localSessionId: sessionId,
    agent,
    model,
    workspace,
    workspaceId,
    workspaceWarning,
    selectAgentLabel: t('chat.alerts.select_agent'),
    selectModelLabel: t('button.select_model'),
    selectWorkspaceLabel: t('agent.session.workspace_selector.placeholder'),
    agentChanging,
    agentTriggerMode: canChangeAgent ? 'selector' : 'edit',
    shouldAutoSelectCreatedAgent: true,
    topBarPortalAvailable,
    topBarPortalIconOnly,
    canChangeModel,
    onModelSelect: handleModelSelect,
    modelFilter: agentModelFilter,
    renderQuickPanelShortcuts: showPinnedTools ? renderQuickPanelShortcuts : undefined,
    onAgentChange: handleAgentChange,
    onWorkspaceChange,
    workspaceChanging
  })

  const hasDraftContent = text.trim().length > 0 || files.length > 0 || !!linkedFile || selectedSkills.length > 0
  const blocked =
    sendDisabled ||
    isDirectSending ||
    managedBusy ||
    hasPendingReference ||
    modelPending ||
    !!missingModelMessage ||
    quotaBlocksSend ||
    !hasDraftContent
  const renderMinimalPrimaryAction: ComposerSurfaceProps['renderPrimaryAction'] = (defaultAction, inputAdapter) => (
    <div className="flex min-w-7.5 shrink-0 justify-end">
      <ComposerDictationButton
        inputAdapter={inputAdapter}
        idleAction={hasDraftContent || isStreaming || launchOptions?.editing ? defaultAction : undefined}
      />
    </div>
  )

  const onEffortChange = managed?.onEffortChange
  const modelSpeedControl = useMemo(
    () =>
      model && onEffortChange
        ? { model, reasoningEffort, onReasoningEffortChange: onEffortChange }
        : model
          ? {
              model,
              reasoningEffort,
              serviceTier,
              fastMode,
              onReasoningEffortChange: handleReasoningEffortChange,
              onServiceTierChange: handleServiceTierChange,
              onFastModeChange: setFastMode
            }
          : undefined,
    [
      fastMode,
      handleReasoningEffortChange,
      handleServiceTierChange,
      onEffortChange,
      model,
      reasoningEffort,
      serviceTier
    ]
  )

  const localThoughtControl = useMemo(
    () =>
      agent?.type === 'local' && !launchOptions?.editing && localEffort && localEffort.options.length > 1
        ? {
            sessionId,
            selection: localEffort,
            disabled: isStreaming
          }
        : undefined,
    [agent?.type, isStreaming, launchOptions?.editing, localEffort, sessionId]
  )

  const sendAccessory: ComposerSurfaceProps['sendAccessory'] = useCallback(
    (inputAdapter) => (
      <>
        {managed && (
          <span
            className="truncate text-xs text-muted-foreground group-data-[composer-model-icon-only]/composer:sr-only"
            title={managed.modelScope}>
            {managed.modelScope}
          </span>
        )}
        <AgentModelControl
          agent={agent}
          model={model}
          localView={localView}
          localSessionId={sessionId}
          selectModelLabel={managed?.modelLabel ?? t('button.select_model')}
          canChangeModel={canChangeModel && (ordinary || !isDirectSending)}
          side="top"
          align="end"
          compact
          onModelSelect={handleModelSelect}
          modelFilter={agentModelFilter}
          speedControl={minimalMode ? undefined : modelSpeedControl}
          thoughtControl={minimalMode ? undefined : localThoughtControl}
        />
        <AgentComposerContextUsage model={model} sessionId={sessionId} coordinator={coordinator} />
        {!minimalMode && <ComposerDictationButton inputAdapter={inputAdapter} />}
        {managed?.renderNextTurn(
          () => void handleSendDraft(actionsRef.current.getDraft(), { followUp: true }),
          blocked
        )}
      </>
    ),
    [
      agent,
      agentModelFilter,
      actionsRef,
      managed,
      coordinator,
      handleSendDraft,
      blocked,
      ordinary,
      isDirectSending,
      canChangeModel,
      handleModelSelect,
      localThoughtControl,
      localView,
      minimalMode,
      model,
      modelSpeedControl,
      sessionId,
      t
    ]
  )

  return (
    <ComposerToolDerivedStateProvider
      couldAddImageFile={canAddImageFile}
      extensions={supportedExts}
      selectableKnowledgeBases={selectableKnowledgeBases}>
      <ComposerToolRuntimeHost scope={scope} model={model} session={toolsSession} />
      <ComposerPinnedToolsProvider value={pinnedLauncherIds}>
        <ComposerSurface
          focusOnTabActivation
          markdownLivePreview={renderInputMessageAsMarkdown}
          voiceTarget={{ targetId: `composer:session:${sessionId}`, sourceEntityId: sessionId }}
          text={text}
          onTextChange={handleTextChange}
          editable={!isDirectSending && (ordinary || !sendDisabled)}
          inputAriaLabel={managed?.inputLabel}
          topContent={managed?.topContent}
          onFocusTargetChange={managed?.onFocusTargetChange}
          tokens={tokens}
          draftTokens={draftTokens}
          managedTokenKinds={
            isKnowledgeBaseDraftHydrated
              ? AGENT_MANAGED_TOKEN_KINDS
              : AGENT_MANAGED_TOKEN_KINDS_BEFORE_KNOWLEDGE_RESTORE
          }
          onTokensChange={handleTokensChange}
          resolveKnowledgeBaseMarker={resolveKnowledgeBaseMarker}
          resolveSkillMarker={resolveSkillMarker}
          placeholder={placeholderText}
          promptSuggestion={promptSuggestion.text}
          onDismissPromptSuggestion={promptSuggestion.dismiss}
          sendMessageShortcut={sendMessageShortcut}
          steerShortcut={isStreaming && !steerWhileBusy ? resolvedSteerShortcut : undefined}
          sendDisabled={blocked}
          sendBlockedReason={
            sendDisabled || isDirectSending || hasPendingReference ? t('common.loading') : missingModelMessage
          }
          isLoading={isStreaming}
          onSendDraft={handleSendDraft}
          editingState={
            launchOptions?.editing ? { ...launchOptions.editing, cancelDisabled: isDirectSending } : undefined
          }
          onPause={abortAgentSession}
          onShiftTab={supportsPlan || localPlanOption ? togglePlanMode : undefined}
          queueContent={
            managed ? (
              <>
                {quotaNotice}
                {managed.activity}
              </>
            ) : (
              <>
                {quotaNotice}
                {showNonVisionImageNotice ? (
                  <AgentNonVisionImageNotice
                    canChangeModel={canChangeModel}
                    onRemoveImages={handleRemoveImageAttachments}
                  />
                ) : null}
                {showProviderQuotaNotice ? <ProviderQuotaNotice /> : null}
                <SubscriptionModelNotice
                  providerFailed={showSubscriptionModelNotice}
                  currentModel={model}
                  filter={agentModelFilter}
                  includeAgentOnlyModels
                  onSelect={handleModelSelect}
                />
                {sessionId && goalCommand && !launchOptions?.editing && (
                  <AgentGoalPanel sessionId={sessionId} active={layerActive} subcommands={goalCommand.subcommands} />
                )}
                {(compaction.status === 'failed' || compaction.status === 'unknown') && (
                  <Alert
                    type="warning"
                    showIcon
                    className="mb-2"
                    message={t(compaction.status === 'unknown' ? 'common.unknown' : 'chat.compaction.failed')}
                    description={compaction.error}
                  />
                )}
                {usesNativeFollowupQueue ? (
                  <NativeQueuedFollowups
                    key={runtimeTopicId}
                    topicId={runtimeTopicId}
                    canSteer={isStreaming}
                    onEdit={launchOptions?.editing ? undefined : onEditQueuedFollowup}
                    deliveries={queuedSessionDeliveries}
                    onOpenDelivery={openDeliverySender}
                  />
                ) : null}
                {queuedFollowups.length > 0 || (!usesNativeFollowupQueue && queuedSessionDeliveries.length > 0) ? (
                  <QueuedFollowupsDock
                    items={queuedFollowups}
                    deliveries={usesNativeFollowupQueue ? undefined : queuedSessionDeliveries}
                    onOpenDelivery={usesNativeFollowupQueue ? undefined : openDeliverySender}
                    paused={followupPaused}
                    onTogglePause={() => setFollowupPaused(!followupPaused)}
                    onSteer={sendFollowup}
                    onEdit={(id) => {
                      if (directSendInFlightRef.current) return
                      const priorOwnership = queuedEditOwnershipRef.current
                      const ordinaryDraft = priorOwnership?.ordinaryDraft ?? captureOrdinaryDraft()
                      void editFollowup(id, {
                        editingMessage: Boolean(launchOptions?.editing),
                        getDraft: () => actionsRef.current.getDraft(),
                        buildPayload: buildQueuedPayload,
                        hasFiles: files.length > 0,
                        restore: (item) => {
                          if (!launchOptions?.editing) {
                            const ownership = { itemId: item.id, ordinaryDraft }
                            queuedEditOwnershipRef.current = ownership
                            setQueuedEditOwnership(ownership)
                          } else {
                            endQueuedEditOwnership('replace-draft')
                          }
                          restoreFollowupDraft(item)
                        }
                      }).catch(() => undefined)
                    }}
                    onRemove={removeFollowup}
                    onReorder={reorderFollowups}
                  />
                ) : undefined}
              </>
            )
          }
          supportedExts={supportedExts}
          setFiles={setFiles}
          filesCount={files.length + (linkedFile ? 1 : 0)}
          isExpanded={isExpanded}
          onExpandedChange={setIsExpanded}
          quickPanelEnabled={
            (config.enableQuickPanel ?? true) && (!managed || (!sendDisabled && !managedBusy && !isDirectSending))
          }
          enableDragDrop={(config.enableDragDrop ?? true) && (!managed || (!sendDisabled && !isDirectSending))}
          enableSpellCheck={enableSpellCheck}
          fontSize={fontSize}
          narrowMode={forceNarrowLayout || narrowMode}
          railGutterPx={railGutterPx}
          sidePaddingPx={sidePaddingPx}
          onActionsChange={handleSurfaceActionsChange}
          isInputHistoryActive={isInputHistoryActive}
          onInputHistoryNavigate={handleInputHistoryNavigate}
          getToolLaunchers={() => getLaunchers()}
          toolLaunchersVersion={toolLaunchersVersion}
          suggestionSources={resourceMentionSources}
          agentSlashCommands={agentSlashCommands}
          rootPanelLeadingItems={
            managed ? [...managed.file.menu, ...rootPanelNewSessionItems] : rootPanelNewSessionItems
          }
          onRootPanelOpen={handleRootPanelOpen}
          onToolLauncherSelect={(launcher, options) => dispatchLauncher(launcher, options)}
          sendAccessory={sendAccessory}
          renderPrimaryAction={minimalMode ? renderMinimalPrimaryAction : undefined}
          compactWhenSingleLine={compactWhenSingleLine}
          previewInputFile={previewInputFile}
          deferQuickPanel={deferQuickPanel}
          {...controlSlots}
          renderAboveControls={aboveControls ? () => aboveControls : undefined}
          renderBelowControls={
            belowControls || controlSlots.renderBelowControls
              ? (inputAdapter, unifiedPanelControl) => (
                  <>
                    {belowControls}
                    {controlSlots.renderBelowControls?.(inputAdapter, unifiedPanelControl)}
                  </>
                )
              : undefined
          }
        />
      </ComposerPinnedToolsProvider>
    </ComposerToolDerivedStateProvider>
  )
}

export { MissingAgentHomeComposer } from './agent/MissingAgentHomeComposer'

// Session, agent, and workspace scoping are owned by AgentComposerRoot so draft edits survive scope switches.
const AgentComposer = (props: Props) => {
  return (
    <AgentComposerRoot
      {...props}
      deferQuickPanel={!props.managed}
      renderControls={props.externalContextControls ? renderAgentInputControls : renderAgentToolbarControls}
    />
  )
}

export const AgentHomeComposer = (props: Props) => {
  return (
    <AgentComposerRoot
      {...props}
      canChangeAgent={props.canChangeAgent ?? true}
      forceNarrowLayout
      renderControls={renderAgentHomeControls}
    />
  )
}

export default AgentComposer
