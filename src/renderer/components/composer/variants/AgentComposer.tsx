import { LoaderCircle, ScanLine, Settings2, Terminal, ToolCase } from 'lucide-react'
import React, { useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState } from 'react'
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
import type { ToolContext } from '@renderer/components/composer/tools/types'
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
import {
  useLocalAgentSessionInfo,
  useLocalAgentSessionInfoSelector
} from '@renderer/hooks/agent/useLocalAgentSessionInfo'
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
import { subscribeAgentDraftHandoff, takeAgentDraftHandoffs } from '@renderer/services/agentDraftHandoff'
import { agentWorkspaceProvisioningService } from '@renderer/services/AgentWorkspaceProvisioningService'
import { composerDraftService } from '@renderer/services/ComposerDraftService'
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
import {
  AGENT_RUNTIME_CAPABILITIES,
  resolveEffectiveLocalRuntimeCapabilities
} from '@shared/ai/agentRuntimeCapabilities'
import type { AgentSessionFollowup } from '@shared/ai/agentSessionFollowups'
import {
  AGENT_SESSION_RUNTIME_CONTROLS_CACHE_KEY,
  resolveAgentPromptSuggestionCapability
} from '@shared/ai/agentSessionRuntimeControls'
import {
  findAgentSlashCommand,
  isAgentSkillName,
  parseAgentSlashCommand,
  type AgentCommandIntent
} from '@shared/ai/agentSessionSlashCommands'
import { buildAgentSessionTopicId } from '@shared/ai/agentSessionTopic'
import { COMPOSER_FOLLOWUP_ACCEPTANCE_CACHE_KEY } from '@shared/ai/composerFollowups'
import { getLocalSessionPermission } from '@shared/ai/localAgent'
import { supportsPromptSuggestion } from '@shared/ai/promptSuggestion'
import type { ComposerQueuedMessagePayload } from '@shared/ai/transport'
import { isManagedCherryCloudModel } from '@shared/data/presets/cherryai'
import type { AgentEntity } from '@shared/data/types/agent'
import type { KnowledgeBase } from '@shared/data/types/knowledge'
import type { CherryMessagePart, CherryUIMessage, FileUIPart } from '@shared/data/types/message'
import type { Model, ServiceTierSelection } from '@shared/data/types/model'
import {
  getKnowledgeBaseIdsFromParts,
  stripContextHandoffPart,
  withKnowledgeScopePart
} from '@shared/data/types/uiParts'
import { type AbsoluteFilePath, AbsoluteFilePathSchema, FILE_TYPE } from '@shared/types/file'
import type { LocalSkill } from '@shared/types/skill'
import { CONVERSATION_ROUTES } from '@shared/utils/conversationRoute'
import { archiveExts, audioExts, documentExts, imageExts, textExts, videoExts } from '@shared/utils/file'
import { isVisionModel } from '@shared/utils/model'

import { AgentGoalPanel } from '../AgentGoalPanel'
import { CherryCloudQuotaNotice } from '../CherryCloudQuotaNotice'
import { useComposerLayerActive } from '../ComposerContext'
import { excludeComposerDraftTokens } from '../composerDraft'
import { DictationFailureNotice } from '../DictationFailureNotice'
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
import { type AgentComposerSessionSnapshot, useAgentComposerStateSelector } from './agent/AgentComposerStateContext'
import { type AgentConversationWorkspace, AgentModelControl } from './agent/AgentConversationControls'
import {
  type AgentComposerDraftCache,
  type AgentComposerDraftCacheKey,
  appendAgentDraft,
  appendConversationDraft,
  getAgentDraftCacheKey,
  getAgentDraftTokens,
  getCachedSkillTokens,
  getSkillFromCachedToken,
  readAgentDraftCache,
  restoreAgentDraft,
  type RestoredAgentComposerDraftCache,
  writeAgentDraftCache
} from './agent/agentDraftCache'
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
import {
  ComposerDictationAccessory,
  ComposerDictationButton,
  ComposerDictationPreview
} from './shared/ComposerDictationButton'
import { emptyActions, type ProviderActionHandlers } from './shared/composerProviderActions'
import { buildComposerQueuedPayload, getComposerHistoryText } from './shared/composerQueuedPayload'
import { useComposerQuoteInsertion } from './shared/composerQuote'
import { filesForDraft } from './shared/composerTokens'
import { type ComposerToolbarCustomTool, ComposerToolbarShortcuts } from './shared/ComposerToolbarShortcuts'
import { useComposerDraftBinding, useComposerDraftSnapshot } from './shared/useComposerDraftBinding'
import { useComposerFileCapabilities } from './shared/useComposerFileCapabilities'
import { useComposerKnowledgeBaseScope } from './shared/useComposerKnowledgeBaseScope'
import { hasDraftToReplace, useComposerPrefill } from './shared/useComposerPrefill'
import { useComposerSelectionReferenceInsertion } from './shared/useComposerSelectionReferenceInsertion'
import { useComposerToolbarPinnedTools } from './shared/useComposerToolbarPinnedTools'
import { useEntityReferenceMentionItems } from './shared/useEntityReferenceMentionSource'
import { useScreenshotChat } from './shared/useScreenshotChat'
import { useTemporaryDraft } from './shared/useTemporaryDraft'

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

type Props = {
  agentId: string
  sessionId: string
  sessionOverride?: AgentComposerSessionSnapshot
  resolvedAgent?: AgentEntity | undefined
  resolvedModel?: Model | undefined
  resolvedWorkspaceWarning?: string | null
  externalContextControls?: boolean
  sendMessage: (message?: { text: string }, options?: AgentComposerSendOptions) => Promise<boolean | void>
  stop: () => Promise<void>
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
  onLocateFileRange?: ComposerSurfaceProps['onLocateFileRange']
  launchOptions?: AgentComposerLaunchOptions
  onEditQueuedFollowup?: (topicId: string, item: AgentSessionFollowup) => void
  /** Sends during a running turn steer it instead of queueing, for windows that cannot keep a queue alive. */
  steerWhileBusy?: boolean
  /** The latest reply failed because a provider other than Cherry Cloud ran out of quota. */
  providerQuotaExhausted?: boolean
  aboveControls?: React.ReactNode
  belowControls?: React.ReactNode
}

type AgentComposerRootProps = Props & {
  renderControls: AgentComposerControlsRenderer
  forceNarrowLayout?: boolean
  deferQuickPanel?: boolean
}

const AgentComposerRoot = ({
  agentId,
  sessionId,
  sessionOverride,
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
  suggestSubscriptionModel,
  queuedSessionDeliveries,
  promptSuggestionMessages,
  sendDisabled = false,
  compactWhenSingleLine = false,
  previewInputFile,
  onLocateFileRange,
  launchOptions,
  onEditQueuedFollowup,
  steerWhileBusy = false,
  providerQuotaExhausted,
  aboveControls,
  belowControls,
  renderControls,
  forceNarrowLayout = false,
  deferQuickPanel = false
}: AgentComposerRootProps) => {
  const storeSessionId = useAgentComposerStateSelector((state) => state?.sessionId, Object.is)
  const storeMatchesSession = storeSessionId === undefined || storeSessionId === sessionId
  const storeSession = useAgentComposerStateSelector((state) => state?.session, Object.is)
  const storeAgent = useAgentComposerStateSelector((state) => state?.activeAgent, Object.is)
  const storeModel = useAgentComposerStateSelector((state) => state?.activeModel, Object.is)
  const session = sessionOverride ?? (storeMatchesSession ? storeSession : undefined)
  const agent =
    resolvedAgent !== undefined
      ? resolvedAgent
      : storeMatchesSession && storeAgent?.id === agentId
        ? storeAgent
        : undefined
  const sessionModel = resolvedModel !== undefined ? resolvedModel : storeMatchesSession ? storeModel : undefined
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
  const composerInstanceKey = `${sessionId}:${launchIdentityRef.current.initialDraft === undefined ? 'default' : 'launch'}`
  const resolvedWorkspaceId = workspaceId ?? session?.workspaceId ?? null
  const workspaceKey = buildAgentFileWorkspaceKey(resolvedWorkspaceId, session?.workspace?.path)
  const draftCacheKey = getAgentDraftCacheKey(sessionId)
  const launchSeedRef = useRef<{
    instanceKey: string
    draft?: RestoredAgentComposerDraftCache
  } | null>(null)
  const scopedComposerInstanceKey = `${composerInstanceKey}:${agentId}:${workspaceKey}`
  if (launchSeedRef.current?.instanceKey !== scopedComposerInstanceKey) {
    let draft: RestoredAgentComposerDraftCache | undefined
    if (launchInitialDraft === undefined) {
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
    if (draft && agent?.type === 'local') {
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
    launchSeedRef.current = { instanceKey: scopedComposerInstanceKey, draft }
  }
  const { draft: launchSeed } = launchSeedRef.current
  // Once a non-editing launch is queued, hand ownership back to the ordinary draft cache.
  const draftPersistenceEnabled =
    launchOptions === undefined ||
    launchIdentityRef.current.ordinaryDraftRestored ||
    (launchIdentityRef.current.queued && !launchOptions.editing)

  useEffect(() => {
    if (!draftPersistenceEnabled) return
    const takeHandoffs = () =>
      composerDraftService.afterComposition(draftCacheKey, () => {
        const drafts = takeAgentDraftHandoffs(sessionId)
        if (drafts.length === 0) return
        const mergedDraft = drafts.reduce(
          appendConversationDraft,
          readAgentDraftCache(draftCacheKey, { workspaceKey, agentId })
        )
        writeAgentDraftCache(draftCacheKey, mergedDraft)
      })
    takeHandoffs()
    return subscribeAgentDraftHandoff(sessionId, takeHandoffs)
  }, [agentId, draftCacheKey, draftPersistenceEnabled, sessionId, workspaceKey])
  const handleNewSessionShortcut = useCallback(() => {
    void onCreateEmptySession?.()
  }, [onCreateEmptySession])
  const hasNewSessionShortcutAction = Boolean(onCreateEmptySession)

  const isActiveTab = useIsActiveTab()
  useCommandHandler('topic.create', handleNewSessionShortcut, {
    enabled: isActiveTab && Boolean(session && agent && hasNewSessionShortcutAction)
  })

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
    if (!compact || catalog.some(({ command }) => command === '/compact')) return catalog
    return [
      ...catalog,
      {
        command: '/compact',
        description: t('chat.input.slash_commands.commands.compact'),
        builtin: true
      }
    ]
  }, [agent, commands, compact, t])
  const sessionData = useMemo(() => {
    if (!session || !agent) return undefined
    const accessiblePaths = toAccessiblePaths(
      session.workspace?.type === 'user' ? (session.environment?.path ?? session.workspace.path) : undefined
    )
    return {
      agentId,
      sessionId,
      agentType: agent.type,
      accessiblePaths,
      slashCommands: sessionSlashCommands,
      mcpServerIds: agent.mcps,
      knowledgeBaseIds: agent.knowledgeBaseIds ?? []
    }
  }, [session, agent, agentId, sessionId, sessionSlashCommands])

  const initialState = useMemo(
    () => ({
      mentionedModels: [],
      selectedKnowledgeBases: [],
      files: launchSeed?.files ?? readAgentDraftCache(draftCacheKey, { workspaceKey, agentId }).files,
      isExpanded: false,
      couldAddImageFile: false,
      extensions: [] as string[]
    }),
    [agentId, draftCacheKey, launchSeed, workspaceKey]
  )

  return (
    <ComposerToolRuntimeProvider
      scopeKey={scopedComposerInstanceKey}
      initialState={initialState}
      actions={{
        onTextChange: (updater) => actionsRef.current.onTextChange(updater),
        addNewTopic: () => {
          void onCreateEmptySession?.()
        }
      }}>
      <AgentComposerInner
        scopeInstanceKey={scopedComposerInstanceKey}
        agent={agent}
        model={sessionModel}
        modelPending={!resolvedModel && sendDisabled}
        agentId={agentId}
        sessionId={sessionId}
        launchSeed={launchSeed}
        draftCacheKey={draftCacheKey}
        draftPersistenceEnabled={draftPersistenceEnabled}
        workspaceKey={workspaceKey}
        sessionData={sessionData}
        agentSlashCommands={sessionSlashCommands}
        workspace={session?.workspace ?? null}
        workingDirectory={session?.environment?.path ?? session?.workspace?.path}
        workspaceId={resolvedWorkspaceId}
        actionsRef={actionsRef}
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
        onLocateFileRange={onLocateFileRange}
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

interface InnerProps {
  scopeInstanceKey: string
  agent?: AgentEntity
  model?: Model
  modelPending?: boolean
  agentId: string
  sessionId: string
  launchSeed?: RestoredAgentComposerDraftCache
  draftCacheKey: AgentComposerDraftCacheKey
  draftPersistenceEnabled: boolean
  workspaceKey: string
  sessionData?: ToolContext['session']
  agentSlashCommands?: ComposerSurfaceProps['agentSlashCommands']
  workspace?: AgentConversationWorkspace | null
  workingDirectory?: string
  workspaceId?: string | null
  actionsRef: React.MutableRefObject<ProviderActionHandlers>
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
  suggestSubscriptionModel?: boolean
  queuedSessionDeliveries?: readonly QueuedSessionDeliveryItem[]
  promptSuggestionMessages?: readonly CherryUIMessage[]
  sendDisabled: boolean
  compactWhenSingleLine: boolean
  previewInputFile?: ComposerInputFilePreviewAction
  onLocateFileRange?: ComposerSurfaceProps['onLocateFileRange']
  launchOptions?: AgentComposerLaunchOptions
  onEditQueuedFollowup?: (topicId: string, item: AgentSessionFollowup) => void
  steerWhileBusy: boolean
  providerQuotaExhausted?: boolean
  aboveControls?: React.ReactNode
  belowControls?: React.ReactNode
  renderControls: AgentComposerControlsRenderer
  forceNarrowLayout?: boolean
  deferQuickPanel?: boolean
  resolvedWorkspaceWarning?: string | null
}

function AgentComposerNotices({
  quotaExhaustion,
  providerQuotaExhaustedProp,
  suggestSubscriptionModelProp,
  isEditing,
  isStreaming,
  agent,
  canChangeModel,
  model,
  agentModelFilter,
  onModelSelect,
  showNonVisionImageNotice,
  onRemoveImages
}: {
  quotaExhaustion: ReturnType<typeof useCherryCloudQuotaExhaustion>
  providerQuotaExhaustedProp?: boolean
  suggestSubscriptionModelProp?: boolean
  isEditing: boolean
  isStreaming: boolean
  agent?: AgentEntity
  canChangeModel: boolean
  model?: Model
  agentModelFilter: ReturnType<typeof useAgentModelFilter>
  onModelSelect: (model: Model | undefined) => void
  showNonVisionImageNotice: boolean
  onRemoveImages: () => void
}) {
  const storeNotices = useAgentComposerStateSelector(
    (state) => ({
      providerQuotaExhausted: state?.providerQuotaExhausted ?? false,
      suggestSubscriptionModel: state?.suggestSubscriptionModel ?? false
    }),
    (a, b) =>
      a.providerQuotaExhausted === b.providerQuotaExhausted && a.suggestSubscriptionModel === b.suggestSubscriptionModel
  )
  const providerQuotaExhausted = !isEditing && (providerQuotaExhaustedProp ?? storeNotices.providerQuotaExhausted)
  const suggestSubscriptionModel = !isEditing && (suggestSubscriptionModelProp ?? storeNotices.suggestSubscriptionModel)
  // Once the user has moved to a Cherry Cloud model, the subscription suggestion has served its purpose.
  const showProviderQuotaNotice =
    providerQuotaExhausted &&
    !isStreaming &&
    !quotaExhaustion &&
    !(model && isManagedCherryCloudModel(model.providerId))
  const showSubscriptionModelNotice = Boolean(agent && canChangeModel && suggestSubscriptionModel)

  return (
    <>
      {quotaExhaustion && quotaExhaustion.reason !== 'unknown' ? (
        <CherryCloudQuotaNotice exhaustion={quotaExhaustion} />
      ) : null}
      {showNonVisionImageNotice ? (
        <AgentNonVisionImageNotice canChangeModel={canChangeModel} onRemoveImages={onRemoveImages} />
      ) : null}
      {showProviderQuotaNotice ? <ProviderQuotaNotice /> : null}
      <SubscriptionModelNotice
        providerFailed={showSubscriptionModelNotice}
        currentModel={model}
        filter={agentModelFilter}
        includeAgentOnlyModels
        onSelect={onModelSelect}
      />
    </>
  )
}

function AgentComposerModelAccessory({
  agent,
  model,
  sessionId,
  selectModelLabel,
  canChangeModel,
  onModelSelect,
  modelFilter,
  speedControl,
  minimalMode,
  isEditing,
  isStreaming
}: {
  agent?: AgentEntity
  model?: Model
  sessionId: string
  selectModelLabel: string
  canChangeModel: boolean
  onModelSelect: (model: Model | undefined) => void
  modelFilter?: React.ComponentProps<typeof AgentModelControl>['modelFilter']
  speedControl?: React.ComponentProps<typeof AgentModelControl>['speedControl']
  minimalMode: boolean
  isEditing: boolean
  isStreaming: boolean
}) {
  const currentTabId = useCurrentTabId()
  const isActiveTab = useIsActiveTab()
  const localView = useLocalAgentSessionInfo(sessionId, agent?.type === 'local' && (!currentTabId || isActiveTab))
  const localEffort = (localView?.info ?? localView?.cachedInfo)?.thoughtLevel
  const localThoughtControl = useMemo(
    () =>
      agent?.type === 'local' && !isEditing && localEffort && localEffort.options.length > 1
        ? {
            sessionId,
            selection: localEffort,
            disabled: isStreaming
          }
        : undefined,
    [agent?.type, isEditing, isStreaming, localEffort, sessionId]
  )

  return (
    <AgentModelControl
      agent={agent}
      model={model}
      localView={localView}
      localSessionId={sessionId}
      selectModelLabel={selectModelLabel}
      canChangeModel={canChangeModel}
      side="top"
      align="end"
      compact
      onModelSelect={onModelSelect}
      modelFilter={modelFilter}
      speedControl={minimalMode ? undefined : speedControl}
      thoughtControl={minimalMode ? undefined : localThoughtControl}
    />
  )
}

function AgentComposerContextUsage({ model, sessionId }: { model?: Model; sessionId: string }) {
  const { t } = useTranslation()
  const { percentage, usage } = useAgentSessionContextUsage(sessionId, model)
  const cost = useAgentSessionCost(sessionId)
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
          void ipcApi.request('ai.agent.session.refresh_context_usage', { sessionId })
        }}
      />
    </Tooltip>
  )
}

type ComposerSurfaceProps = React.ComponentProps<typeof ComposerSurface>

const AgentComposerInner = ({
  scopeInstanceKey,
  agent,
  model,
  modelPending,
  agentId,
  sessionId,
  launchSeed,
  draftCacheKey,
  draftPersistenceEnabled: mayEditOrdinaryDraft,
  workspaceKey,
  sessionData,
  agentSlashCommands,
  workspace,
  workingDirectory,
  workspaceId,
  actionsRef,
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
  suggestSubscriptionModel: suggestSubscriptionModelProp,
  queuedSessionDeliveries: queuedSessionDeliveriesProp,
  promptSuggestionMessages: promptSuggestionMessagesProp,
  sendDisabled,
  compactWhenSingleLine,
  previewInputFile,
  onLocateFileRange,
  launchOptions,
  onEditQueuedFollowup,
  steerWhileBusy,
  providerQuotaExhausted: providerQuotaExhaustedProp,
  aboveControls,
  belowControls,
  renderControls,
  forceNarrowLayout = false,
  deferQuickPanel = false,
  resolvedWorkspaceWarning: resolvedWorkspaceWarningProp
}: InnerProps) => {
  const isEditing = Boolean(launchOptions?.editing)
  const storeQueuedDeliveries = useAgentComposerStateSelector(
    (state) => state?.queuedSessionDeliveries ?? EMPTY_QUEUED_SESSION_DELIVERIES,
    Object.is
  )
  const storePromptSuggestionMessages = useAgentComposerStateSelector(
    (state) => state?.promptSuggestionMessages,
    Object.is
  )
  const storeWorkspaceWarning = useAgentComposerStateSelector((state) => state?.workspaceWarning ?? null, Object.is)
  const queuedSessionDeliveries = isEditing
    ? EMPTY_QUEUED_SESSION_DELIVERIES
    : (queuedSessionDeliveriesProp ?? storeQueuedDeliveries)
  const promptSuggestionMessages = isEditing
    ? undefined
    : (promptSuggestionMessagesProp ?? storePromptSuggestionMessages)
  const resolvedWorkspaceWarning =
    resolvedWorkspaceWarningProp !== undefined ? resolvedWorkspaceWarningProp : storeWorkspaceWarning
  const minimalMode = useIsMinimalHome()
  const { updateAgent } = useUpdateAgent()
  const quotaExhaustion = useCherryCloudQuotaExhaustion(model, true)
  const quotaBlocksSend = !!quotaExhaustion && quotaExhaustion.reason !== 'unknown'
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
  const { t, i18n } = useTranslation()
  const knowledgeBaseRetrievalLabel = t('chat.input.knowledge_base_retrieval_label')
  const agentModelFilter = useAgentModelFilter(agent?.type)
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
  const localToolbarState = useLocalAgentSessionInfoSelector(
    sessionId,
    agent?.type === 'local' && (!currentTabId || isActiveTab),
    (view) => {
      if (!view) return undefined
      const info = view.info ?? view.cachedInfo ?? null
      const effortId = info?.thoughtLevel?.id
      return {
        providerId: view.providerId,
        presetId: view.presetId,
        connecting: view.connecting,
        permissionUnavailable: view.permissionUnavailable,
        activeModelId: info?.activeModel?.id,
        permissionCatalog:
          (info ? getLocalSessionPermission(info) : undefined) ??
          view.idleLaunchPermission ??
          view.idleHostPermission ??
          view.idleMode,
        extraOptions: info?.configOptions?.filter(
          (option) => option.category !== 'model_config' && option.category !== 'model' && option.id !== effortId
        )
      }
    }
  )
  const localPresetId = localToolbarState?.providerId ? localToolbarState.presetId : localRuntime?.presetId
  const configuredReasoningEffort = agent?.configuration?.reasoning_effort ?? 'default'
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
  const localEffectiveCaps =
    agent?.type === 'local' ? resolveEffectiveLocalRuntimeCapabilities(agent.localRuntime) : undefined
  const supportsLocalSessionMcp = localEffectiveCaps?.supportsSessionMcp ?? true
  const supportsCherrySkills = capabilities ? capabilities.skills && supportsLocalSessionMcp : true
  const supportsCherryMcp = capabilities ? capabilities.mcp && supportsLocalSessionMcp : true
  const supportsKnowledgeBases = capabilities ? capabilities.knowledgeBases && supportsLocalSessionMcp : true
  const revision = useComposerDraftSnapshot(draftCacheKey)
  const ordinaryDraft = useMemo(
    () => restoreAgentDraft(revision, { workspaceKey, agentId }),
    [revision, workspaceKey, agentId]
  )
  const initialDraft = mayEditOrdinaryDraft ? ordinaryDraft : (launchSeed ?? ordinaryDraft)
  const [selectedSkills, setSelectedSkills] = useState<LocalSkill[]>(() =>
    supportsCherrySkills ? getCachedSkillTokens(initialDraft.tokens).map(getSkillFromCachedToken) : []
  )
  const [shouldValidateSkills, setShouldValidateSkills] = useState(initialDraft.shouldValidateSkills)
  const [hasUnsentLaunch, setHasUnsentLaunch] = useState(!mayEditOrdinaryDraft)
  const draftPersistenceEnabled = !hasUnsentLaunch && !launchOptions?.editing
  const {
    temporaryDraft,
    setTemporaryDraft,
    queuedEdit,
    queuedEditRef,
    setQueuedEdit,
    shouldReleaseQueuedEdit,
    beginTemporarySubmission
  } = useTemporaryDraft(draftPersistenceEnabled ? null : initialDraft)
  const { text, tokens: draftTokens } = temporaryDraft ?? ordinaryDraft
  const requestCommands = useCallback(() => {
    if (sessionId)
      void ipcApi
        .request('ai.agent.session.commands', { sessionId, refresh: true })
        .catch((error) => logger.warn('Could not load session commands', { error }))
  }, [sessionId])
  const usesCherryPermissionMode = (capabilities?.permissionModes.length ?? 0) > 0
  const supportsPlan = capabilities?.permissionModes.some((mode) => mode === 'plan') ?? false
  const localExtraOptions = localToolbarState?.extraOptions
  const localPermissionCatalog = localToolbarState?.permissionCatalog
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
  const [sendingSessionIds, setSendingSessionIds] = useState<string[]>([])
  const isDirectSending = sendingSessionIds.includes(sessionId)
  const directSendInFlightSessionsRef = useRef(new Set<string>())
  const setSessionDirectSending = useCallback((targetSessionId: string, sending: boolean) => {
    setSendingSessionIds((prev) => {
      const has = prev.includes(targetSessionId)
      if (sending) return has ? prev : [...prev, targetSessionId]
      return has ? prev.filter((id) => id !== targetSessionId) : prev
    })
  }, [])
  const composerMountedRef = useRef(true)
  const releaseFollowupEditRef = useRef<() => void>(() => {})
  const consumeFollowupEditRef = useRef<() => void>(() => {})
  const sessionTopicId = buildAgentSessionTopicId(sessionId)
  const layerActive = useComposerLayerActive()
  const { screenshotEnabled, startScreenshot } = useScreenshotChat({
    scopeKey: sessionTopicId,
    editingId: launchOptions?.editing?.messageId,
    active: layerActive,
    actionsRef,
    setFiles,
    isBlocked: () => directSendInFlightSessionsRef.current.has(activeScopeRef.current.sessionId)
  })
  const accessiblePaths = sessionData?.accessiblePaths ?? EMPTY_ACCESSIBLE_PATHS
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
      initialDraft.knowledgeBaseIds.length > 0 ||
      getAgentComposerTokenIds(draftTokens, 'knowledge').size > 0 ||
      rootPanelVisible ||
      knowledgeBasePanelVisible)
  const {
    skills: availableSkills,
    loading: isAvailableSkillsLoading,
    error: availableSkillsError,
    refresh: refreshAvailableSkills
  } = useAvailableSkills(agentId, userWorkspacePath, { enabled: skillsDataEnabled })
  const remoteSkillCatalogs = useMcpSkills(
    agent?.mcps ?? [],
    supportsCherryMcp && (rootPanelVisible || skillsPanelVisible),
    { owner: { agentId, sessionId } }
  )
  const skillByFilename = useMemo(
    () => new Map(availableSkills.map((skill) => [skill.filename, skill])),
    [availableSkills]
  )
  const { bases: allKnowledgeBases, isLoading: isKnowledgeBasesLoading } = useKnowledgeBases({
    enabled: knowledgeBasesDataEnabled
  })

  const showNonVisionImageNotice =
    agent?.type === 'pi-durable' &&
    model != null &&
    !isVisionModel(model) &&
    files.some((file) => file.type === FILE_TYPE.IMAGE)
  const handleRemoveImageAttachments = useCallback(() => {
    setFiles((prev) => prev.filter((file) => file.type !== FILE_TYPE.IMAGE))
  }, [setFiles])

  const fileCapabilities = useComposerFileCapabilities(model)
  const canAddImageFile = agent?.type === 'local' ? true : fileCapabilities.canAddImageFile
  const supportedExts = useMemo(
    () =>
      agent?.type === 'local'
        ? [...textExts, ...documentExts, ...archiveExts, ...videoExts, ...imageExts, ...audioExts, anyFileExt]
        : fileCapabilities.supportedExts,
    [agent?.type, fileCapabilities.supportedExts]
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
            setFiles((previous) => (previous.includes(attachment) ? previous : [...previous, attachment]))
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
      cancelGeneratedText()
      const temporaryTarget = !draftPersistenceEnabled || Boolean(queuedEditRef.current)
      if (options.source === 'draft' && !temporaryTarget) return
      const nextDraftTokens = getAgentDraftTokens(historyDraft.tokens)
      actionsRef.current.replaceDraft(historyDraft)
      setTemporaryDraft({ text: historyDraft.text, tokens: nextDraftTokens })
      setSelectedSkills(getCachedSkillTokens(nextDraftTokens).map(getSkillFromCachedToken))

      if (options.source === 'history') {
        // A recalled entry is plain text with no tokens, so every managed pick steps aside — skills
        // and files already do. A live knowledge selection would re-insert its chip on top of the
        // sentence the entry already carries, sending the same attachment claim twice.
        if (temporaryTarget)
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
    [
      queuedEditRef,
      setTemporaryDraft,
      actionsRef,
      cancelGeneratedText,
      filesRef,
      selectedKnowledgeBasesRef,
      setFiles,
      setSelectedKnowledgeBases,
      draftPersistenceEnabled
    ]
  )
  const { isInputHistoryActive, navigateHistory, resetHistoryIndex, saveHistory } = useInputHistory({
    applyDraft: applyHistoryDraft
  })
  const ordinaryDraftPersistenceEnabled = draftPersistenceEnabled && !queuedEdit
  const hasTemporaryEdit = isEditing || Boolean(queuedEdit)
  useEffect(() => {
    return hasTemporaryEdit ? composerDraftService.protectEdit(draftCacheKey) : undefined
  }, [draftCacheKey, hasTemporaryEdit])

  const handleInputHistoryNavigate = useCallback(
    (direction: InputHistoryDirection) => navigateHistory(direction, temporaryDraft),
    [navigateHistory, temporaryDraft]
  )

  const selectedKnowledgeBasesScopeKey = `${sessionTopicId}:${agentId}`
  const {
    selectableKnowledgeBases,
    selectedKnowledgeBasesInScope,
    resolveKnowledgeBaseMarker,
    restoreKnowledgeBaseSelection,
    isKnowledgeBaseDraftHydrated,
    knowledgeBaseIdsRef,
    syncKnowledgeBaseIds,
    resetKnowledgeBaseDraftScope
  } = useComposerKnowledgeBaseScope({
    configuredKnowledgeBaseIds: supportsKnowledgeBases ? agent?.knowledgeBaseIds : undefined,
    allKnowledgeBases,
    isKnowledgeBasesLoading,
    isKnowledgeBasesEnabled: knowledgeBasesDataEnabled,
    scopeKey: selectedKnowledgeBasesScopeKey,
    draftScopeKey: scopeInstanceKey,
    selectedKnowledgeBases,
    setSelectedKnowledgeBases,
    knowledgeBaseRetrievalLabel,
    initialKnowledgeBaseIds:
      supportsKnowledgeBases && !queuedEdit && !isInputHistoryActive ? initialDraft.knowledgeBaseIds : [],
    remountsOnScopeChange: false
  })

  const activeScopeRef = useRef({ scopeInstanceKey, sessionId })
  useEffect(() => {
    composerMountedRef.current = true
    return () => {
      composerMountedRef.current = false
    }
  }, [])

  const applyOrdinaryDraft = useCallback(
    (draft: RestoredAgentComposerDraftCache) => {
      const nextDraftTokens = getAgentDraftTokens(draft.tokens)
      resetHistoryIndex()
      inputHistoryToolsRef.current = null
      actionsRef.current.replaceDraft(
        { text: draft.text, tokens: nextDraftTokens },
        { emitUpdate: false, resetHistory: true }
      )
      setTemporaryDraft(null)
      setFiles(draft.files)
      setSelectedSkills(supportsCherrySkills ? getCachedSkillTokens(nextDraftTokens).map(getSkillFromCachedToken) : [])
      const nextKbIds = supportsKnowledgeBases ? draft.knowledgeBaseIds : []
      resetKnowledgeBaseDraftScope(nextKbIds)
      restoreKnowledgeBaseSelection(nextKbIds)
      setShouldValidateSkills(draft.shouldValidateSkills)
      commandIntentRef.current = draft.commandIntent
    },
    [
      actionsRef,
      resetHistoryIndex,
      resetKnowledgeBaseDraftScope,
      restoreKnowledgeBaseSelection,
      setFiles,
      setTemporaryDraft,
      supportsCherrySkills,
      supportsKnowledgeBases
    ]
  )

  const draftBinding = useComposerDraftBinding(
    draftCacheKey,
    revision,
    ordinaryDraftPersistenceEnabled && !isInputHistoryActive,
    temporaryDraft !== null,
    () => {
      applyOrdinaryDraft(readAgentDraftCache(draftCacheKey, { workspaceKey, agentId }))
    }
  )

  const publishDraft = useCallback(
    (draft: ComposerSerializedDraft, validate = shouldValidateSkills) => {
      if (
        !ordinaryDraftPersistenceEnabled ||
        !draftBinding.isCurrent() ||
        activeScopeRef.current.scopeInstanceKey !== scopeInstanceKey
      )
        return
      syncKnowledgeBaseIds(draft.tokens)
      draftBinding.acknowledge(
        writeAgentDraftCache(draftCacheKey, {
          text: draft.text,
          tokens: draft.tokens,
          commandIntent: commandIntentFor(draft.text),
          files: filesForDraft(filesRef.current, draft.tokens),
          knowledgeBaseIds: supportsKnowledgeBases ? knowledgeBaseIdsRef.current : [],
          workspaceKey,
          agentId,
          shouldValidateSkills: validate
        })
      )
    },
    [
      agentId,
      commandIntentFor,
      draftBinding,
      draftCacheKey,
      filesRef,
      knowledgeBaseIdsRef,
      ordinaryDraftPersistenceEnabled,
      scopeInstanceKey,
      shouldValidateSkills,
      supportsKnowledgeBases,
      syncKnowledgeBaseIds,
      workspaceKey
    ]
  )

  const handleDocumentChange = useCallback(
    (draft: ComposerSerializedDraft) => {
      if (ordinaryDraftPersistenceEnabled && isInputHistoryActive && !draftBinding.isCurrent()) {
        setTemporaryDraft(draft)
        return
      }
      resetHistoryIndex()
      inputHistoryToolsRef.current = null
      commandIntentRef.current = commandIntentFor(draft.text)
      if (ordinaryDraftPersistenceEnabled) {
        setTemporaryDraft(null)
        publishDraft(draft)
      } else {
        setTemporaryDraft(draft)
      }
    },
    [
      setTemporaryDraft,
      commandIntentFor,
      draftBinding,
      isInputHistoryActive,
      ordinaryDraftPersistenceEnabled,
      publishDraft,
      resetHistoryIndex
    ]
  )

  useEffect(() => {
    if (activeScopeRef.current.scopeInstanceKey !== scopeInstanceKey) return
    if (!agent || (supportsCherrySkills && supportsKnowledgeBases)) return

    const draft = { text, tokens: draftTokens }
    const supportedDraft = excludeComposerDraftTokens(
      draft,
      (token) =>
        (!supportsKnowledgeBases && token.kind === 'knowledge') ||
        (!supportsCherrySkills && token.kind === 'skill' && !isComposerSkillCommandToken(token))
    )
    if (supportedDraft !== draft) {
      actionsRef.current.replaceDraft(supportedDraft)
      if (temporaryDraft) setTemporaryDraft(supportedDraft)
      else publishDraft(supportedDraft, false)
    }
    if (!supportsCherrySkills) {
      setSelectedSkills((prev) => (prev.length === 0 ? prev : []))
      setShouldValidateSkills(false)
    }
    if (!supportsKnowledgeBases) {
      setSelectedKnowledgeBases((prev) => (prev.length === 0 ? prev : []))
    }
  }, [
    setTemporaryDraft,
    actionsRef,
    agent,
    draftTokens,
    publishDraft,
    scopeInstanceKey,
    setSelectedKnowledgeBases,
    temporaryDraft,
    supportsCherrySkills,
    supportsKnowledgeBases,
    text
  ])

  useEffect(() => {
    if (activeScopeRef.current.scopeInstanceKey !== scopeInstanceKey) return
    if (!agent || !shouldValidateSkills || !supportsCherrySkills || isAvailableSkillsLoading || availableSkillsError)
      return

    const draft = { text, tokens: draftTokens }
    const validatedDraft = excludeComposerDraftTokens(draft, (token) => {
      if (token.kind !== 'skill' || isComposerSkillCommandToken(token)) return false
      return !skillByFilename.has(getSkillFromCachedToken(token).filename)
    })
    if (validatedDraft !== draft) {
      actionsRef.current.replaceDraft(validatedDraft)
      if (temporaryDraft) setTemporaryDraft(validatedDraft)
    }
    if (!temporaryDraft) publishDraft(validatedDraft, false)
    setSelectedSkills(
      getCachedSkillTokens(validatedDraft.tokens).flatMap((token) => {
        const skill = skillByFilename.get(getSkillFromCachedToken(token).filename)
        return skill ? [skill] : []
      })
    )
    setShouldValidateSkills(false)
  }, [
    setTemporaryDraft,
    actionsRef,
    agent,
    availableSkillsError,
    draftTokens,
    isAvailableSkillsLoading,
    publishDraft,
    scopeInstanceKey,
    temporaryDraft,
    shouldValidateSkills,
    skillByFilename,
    supportsCherrySkills,
    text
  ])
  const tokens = useMemo(
    () => [
      ...files.map(agentFileToComposerToken),
      ...selectedKnowledgeBasesInScope.map((base) =>
        agentKnowledgeBaseToComposerToken(base, knowledgeBaseRetrievalLabel)
      ),
      ...selectedSkills.map(agentSkillToComposerToken)
    ],
    [files, knowledgeBaseRetrievalLabel, selectedKnowledgeBasesInScope, selectedSkills]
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

  const handleSurfaceActionsChange = useCallback(
    (actions: ComposerSurfaceActions) => {
      Object.assign(actionsRef.current, actions)
    },
    [actionsRef]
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
        ? toolsRegistry.registerLaunchers(AGENT_SKILLS_LAUNCHER_ID, [skillsLauncher], [skillManageFooterAction])
        : undefined,
    [skillManageFooterAction, skillsLauncher, supportsCherrySkills, toolsRegistry]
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
    if (!supportsCherrySkills) return
    void refreshAvailableSkills().catch((error) => {
      logger.warn('Failed to refresh available skills when opening root panel', { error })
    })
  }, [refreshAvailableSkills, supportsCherrySkills])

  useComposerQuoteInsertion(actionsRef, sessionTopicId, !launchOptions?.editing)
  useComposerSelectionReferenceInsertion(actionsRef, sessionTopicId)
  useComposerPrefill(actionsRef, {
    revision: temporaryDraft ?? revision,
    hiddenDraft: queuedEdit && draftPersistenceEnabled ? ordinaryDraft : undefined,
    topicId: sessionTopicId,
    enabled: !launchOptions?.editing,
    replaceDraft: (nextText) => {
      cancelGeneratedText()
      releaseFollowupEditRef.current()
      resetHistoryIndex()
      inputHistoryToolsRef.current = null
      if (draftPersistenceEnabled) {
        if (queuedEdit && composerDraftService.read(draftCacheKey) !== revision) return
        const nextDraft = {
          text: nextText,
          tokens: [],
          files: [],
          knowledgeBaseIds: [],
          commandIntent: commandIntentFor(nextText),
          agentId,
          workspaceKey
        }
        draftBinding.acknowledge(writeAgentDraftCache(draftCacheKey, nextDraft))
        applyOrdinaryDraft(restoreAgentDraft(nextDraft, { workspaceKey, agentId }))
        return
      }
      actionsRef.current.replaceDraft({ text: nextText, tokens: [] })
      handleDocumentChange({ text: nextText, tokens: [] })
      setFiles([])
      setSelectedSkills([])
      resetKnowledgeBaseDraftScope([])
      setSelectedKnowledgeBases([])
      setShouldValidateSkills(false)
    }
  })

  const abortAgentSession = useCallback(async () => {
    logger.info('Aborting agent session', { sessionTopicId })
    try {
      await chatStop()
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
            providerId: localToolbarState?.providerId,
            presetId: localPresetId,
            connecting: localToolbarState?.connecting,
            unavailable: localToolbarState?.permissionUnavailable,
            disabled: isStreaming
          }
        : undefined,
    [
      agent?.type,
      isStreaming,
      launchOptions?.editing,
      localExtraOptions,
      localPermissionSelection,
      localPresetId,
      localToolbarState?.connecting,
      localToolbarState?.permissionUnavailable,
      localToolbarState?.providerId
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

  // Shared tools reconcile attachments and knowledge bases. Only Agent resolves selected skills.
  const reconcileTokens = useComposerTokenReconcile({ scope, model, session: toolsSession })
  const handleTokensChange = useCallback(
    (draftTokens: readonly ComposerSerializedToken[]) => {
      reconcileTokens(draftTokens)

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
    [availableSkills, reconcileTokens]
  )

  const resolvedNewlineShortcut = resolveNewlineShortcut(newlineShortcut, sendMessageShortcut)
  const resolvedSteerShortcut = resolveSteerShortcut(steerShortcut, sendMessageShortcut, resolvedNewlineShortcut)
  const hintLanguage = i18n.resolvedLanguage ?? i18n.language
  const sendKeyLabel = getComposerShortcutLabel(sendMessageShortcut, hintLanguage)
  const steerKeyLabel = getComposerShortcutLabel(resolvedSteerShortcut, hintLanguage)

  const placeholderText = minimalMode
    ? t('minimal.input.placeholder')
    : !isStreaming
      ? t('agent.input.placeholder')
      : steerWhileBusy
        ? t('agent.input.placeholder_steering')
        : t('agent.input.placeholder_streaming', { sendKey: sendKeyLabel, steerKey: steerKeyLabel })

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
      if (sendDisabled) return false
      try {
        const attachments = payload.attachments ?? []
        const originals = launchOptions?.initialParts?.filter((part): part is FileUIPart => part.type === 'file') ?? []
        const retainedParts = attachments.map((attachment) => {
          if (attachment.prePublishedPart) return attachment.prePublishedPart
          const index =
            launchSeed?.files.findIndex((file) => file.fileTokenSourceId === attachment.fileTokenSourceId) ?? -1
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
      launchSeed,
      launchOptions,
      saveHistory,
      sessionId,
      sessionTopicId,
      supportsKnowledgeBases
    ]
  )

  const finishTemporaryEdit = useCallback(() => {
    if (!composerMountedRef.current) return
    if (queuedEditRef.current) {
      consumeFollowupEditRef.current()
    } else if (!launchOptions?.editing) {
      setHasUnsentLaunch(false)
      draftBinding.acknowledge(composerDraftService.read(draftCacheKey))
      applyOrdinaryDraft(readAgentDraftCache(draftCacheKey, { workspaceKey, agentId }))
    } else {
      setHasUnsentLaunch(false)
      actionsRef.current.replaceDraft({ text: '', tokens: [] }, { emitUpdate: false, resetHistory: true })
      setTemporaryDraft({ text: '', tokens: [] })
      setFiles([])
      setSelectedSkills([])
      resetKnowledgeBaseDraftScope([])
      setSelectedKnowledgeBases([])
      setShouldValidateSkills(false)
      resetHistoryIndex()
      inputHistoryToolsRef.current = null
    }
  }, [
    actionsRef,
    agentId,
    applyOrdinaryDraft,
    draftBinding,
    draftCacheKey,
    launchOptions?.editing,
    resetHistoryIndex,
    resetKnowledgeBaseDraftScope,
    setFiles,
    setSelectedKnowledgeBases,
    workspaceKey,
    setTemporaryDraft,
    queuedEditRef
  ])

  const followupQueueScopeKey = launchOptions?.editing
    ? `${sessionTopicId}:edit:${launchOptions.editing.messageId}`
    : sessionTopicId
  const activeFollowupQueueScopeKeyRef = useRef(followupQueueScopeKey)
  activeFollowupQueueScopeKeyRef.current = followupQueueScopeKey
  const isActiveQueueScope = useCallback(
    (targetScopeKey?: string) =>
      composerMountedRef.current && (!targetScopeKey || targetScopeKey === activeFollowupQueueScopeKeyRef.current),
    []
  )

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
    scopeKey: followupQueueScopeKey,
    statusTopicId: sendDisabled || launchOptions?.editing ? undefined : runtimeTopicId,
    isScopeActive: isActiveQueueScope
  })
  const endQueuedEditOwnership = useCallback(
    (resolution: 'restore-ordinary' | 'replace-draft') => {
      const ownership = queuedEditRef.current
      if (!ownership) return false
      cancelGeneratedText()
      setQueuedEdit(null)
      if (resolution === 'restore-ordinary') {
        applyOrdinaryDraft(readAgentDraftCache(draftCacheKey, { workspaceKey, agentId }))
      }
      return true
    },
    [agentId, applyOrdinaryDraft, cancelGeneratedText, draftCacheKey, workspaceKey, setQueuedEdit, queuedEditRef]
  )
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
      settleRetainedFollowupEdit(
        lease,
        isActiveQueueScope(lease.scopeKey) && queuedEditRef.current?.itemId === lease.id ? 'restore' : 'release'
      )
    },
    [isActiveQueueScope, queuedEditRef, settleRetainedFollowupEdit]
  )
  useEffect(() => {
    if (!shouldReleaseQueuedEdit(queuedFollowups)) return
    endQueuedEditOwnership('restore-ordinary')
  }, [endQueuedEditOwnership, shouldReleaseQueuedEdit, queuedFollowups])
  const launchQueuedItemPending = launchQueuedItemId
    ? queuedFollowups.some((item) => item.id === launchQueuedItemId)
    : false
  const mountedLaunchQueuedItemIdRef = useRef(launchQueuedItemId ?? null)
  const observedLaunchQueuedItemRef = useRef(false)

  // Keep ComposerToolRuntimeProvider + ProseMirror mounted across session/agent/workspace switches;
  // clear transient state and project the incoming draft before paint.
  const applyScopeSwitch = useEffectEvent(
    (next: {
      scopeInstanceKey: string
      sessionId: string
      draftCacheKey: AgentComposerDraftCacheKey
      agentId: string
      workspaceKey: string
      initialDraft: RestoredAgentComposerDraftCache
      mayEditOrdinaryDraft: boolean
      supportsKnowledgeBases: boolean
      supportsCherrySkills: boolean
      launchQueuedItemId: string | null
    }) => {
      if (activeScopeRef.current.scopeInstanceKey === next.scopeInstanceKey) return
      activeScopeRef.current = { scopeInstanceKey: next.scopeInstanceKey, sessionId: next.sessionId }

      cancelGeneratedText()
      setQueuedEdit(null)
      releaseEdit()
      resetHistoryIndex()
      inputHistoryToolsRef.current = null
      setIsExpanded(false)
      setFastMode(false)
      setLocalLaunchQueuedItemId(null)
      consumedLaunchAcceptanceRef.current = null
      mountedLaunchQueuedItemIdRef.current = next.launchQueuedItemId
      observedLaunchQueuedItemRef.current = false
      setHasUnsentLaunch(!next.mayEditOrdinaryDraft)

      if (!next.mayEditOrdinaryDraft) {
        const nextTokens = getAgentDraftTokens(next.initialDraft.tokens)
        const nextKbIds = next.supportsKnowledgeBases ? next.initialDraft.knowledgeBaseIds : []
        actionsRef.current.replaceDraft(
          { text: next.initialDraft.text, tokens: nextTokens },
          { emitUpdate: false, resetHistory: true }
        )
        setTemporaryDraft({ text: next.initialDraft.text, tokens: nextTokens })
        setFiles(next.initialDraft.files)
        setSelectedSkills(
          next.supportsCherrySkills ? getCachedSkillTokens(nextTokens).map(getSkillFromCachedToken) : []
        )
        resetKnowledgeBaseDraftScope(nextKbIds)
        restoreKnowledgeBaseSelection(nextKbIds)
        setShouldValidateSkills(next.initialDraft.shouldValidateSkills)
        commandIntentRef.current = next.initialDraft.commandIntent
        return
      }

      const stored = composerDraftService.read(next.draftCacheKey)
      draftBinding.acknowledge(stored)
      applyOrdinaryDraft(restoreAgentDraft(stored, { workspaceKey: next.workspaceKey, agentId: next.agentId }))
    }
  )

  useLayoutEffect(() => {
    if (activeScopeRef.current.scopeInstanceKey === scopeInstanceKey) return
    applyScopeSwitch({
      scopeInstanceKey,
      sessionId,
      draftCacheKey,
      agentId,
      workspaceKey,
      initialDraft,
      mayEditOrdinaryDraft,
      supportsKnowledgeBases,
      supportsCherrySkills,
      launchQueuedItemId: launchOptions?.queuedItemId ?? null
    })
  }, [
    agentId,
    draftCacheKey,
    initialDraft,
    launchOptions?.queuedItemId,
    mayEditOrdinaryDraft,
    scopeInstanceKey,
    sessionId,
    supportsCherrySkills,
    supportsKnowledgeBases,
    workspaceKey
  ])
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
    localModelId: localToolbarState?.activeModelId,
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
      setTemporaryDraft({ text: item.draft.text, tokens: nextDraftTokens })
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
      setTemporaryDraft,
      actionsRef,
      cancelGeneratedText,
      handleReasoningEffortChange,
      handleServiceTierChange,
      reasoningEffort,
      resetHistoryIndex,
      restoreKnowledgeBaseSelection,
      setFiles
    ]
  )

  // A message the runtime withdrew before the agent received it: sent again as it was, or brought back to edit.
  useEffect(() => {
    if (!layerActive) return
    return EventEmitter.on(EVENT_NAMES.RESTORE_AGENT_COMPOSER_MESSAGE, (payload) => {
      const data = payload as { topicId?: string; messageId?: string; parts?: CherryMessagePart[]; send?: boolean }
      if (!data?.messageId || !data.parts?.length || data.topicId !== sessionTopicId) return
      const cleanParts = stripContextHandoffPart(data.parts)
      if (!cleanParts.length) return
      if (data.send) {
        void sendQueuedPayload(
          { text: getComposerHistoryText(cleanParts), userMessageParts: cleanParts },
          isStreaming,
          data.messageId
        )
        return
      }
      const storedDraft = draftPersistenceEnabled ? composerDraftService.read(draftCacheKey) : undefined
      if (filesRef.current.length > 0 || hasDraftToReplace(actionsRef.current.getDraft(), storedDraft)) {
        toast.warning(t('agent.unsent_message.input_not_empty'))
        return
      }
      const edited = createEditableMessageDraft(cleanParts, data.messageId)
      releaseFollowupEditRef.current()
      if (draftPersistenceEnabled) {
        writeAgentDraftCache(draftCacheKey, {
          text: edited.text,
          tokens: edited.draftTokens,
          files: edited.files,
          knowledgeBaseIds: getKnowledgeBaseIdsFromParts(cleanParts) ?? [],
          agentId,
          workspaceKey
        })
      } else
        restoreFollowupDraft({
          id: data.messageId,
          draft: { text: edited.text, tokens: edited.draftTokens },
          payload: {
            text: edited.text,
            userMessageParts: cleanParts,
            attachments: edited.files
          }
        })
      actionsRef.current.focus('end')
    })
  }, [
    actionsRef,
    agentId,
    draftCacheKey,
    draftPersistenceEnabled,
    workspaceKey,
    filesRef,
    isStreaming,
    layerActive,
    restoreFollowupDraft,
    sendQueuedPayload,
    sessionTopicId,
    t
  ])

  const handleSendDraft = useCallback(
    async (draft: ComposerSerializedDraft, options?: { steer?: boolean }) => {
      if (sendDisabled || (agent?.type === 'local' && !agent.localRuntime?.enabled)) return
      if (directSendInFlightSessionsRef.current.has(sessionId)) return
      if (ordinaryDraftPersistenceEnabled && !isInputHistoryActive && !draftBinding.isCurrent()) return
      if (!model && agent?.type !== 'local') {
        toast.error(t('code.model_required'))
        return
      }
      if (workspaceWarning) {
        toast.error(workspaceWarning)
        return
      }
      const payload = buildQueuedPayload(draft)
      if (!payload) return
      cancelGeneratedText()

      const targetSessionId = sessionId
      const targetScopeInstanceKey = scopeInstanceKey
      const isSameActiveScope = () =>
        composerMountedRef.current && activeScopeRef.current.scopeInstanceKey === targetScopeInstanceKey
      const submitted = composerDraftService.read(draftCacheKey)
      const ordinary = ordinaryDraftPersistenceEnabled && !isInputHistoryActive
      const settleTemporary = ordinary ? undefined : beginTemporarySubmission()
      if (!ordinary && !settleTemporary) return
      const knowledgeBaseIds = supportsKnowledgeBases
        ? (submitted?.knowledgeBaseIds ?? selectedKnowledgeBasesInScope.map((base) => base.id))
        : []
      let optimisticClearExecuted = false
      let optimisticClearedRevision: AgentComposerDraftCache | undefined
      const accept = () =>
        composerDraftService.afterComposition(draftCacheKey, () => {
          if (!ordinary) {
            if (settleTemporary?.(!getActiveFollowupEditLease()) && isSameActiveScope()) finishTemporaryEdit()
            return
          }
          if (composerDraftService.read(draftCacheKey) !== submitted) return
          optimisticClearExecuted = true
          optimisticClearedRevision = writeAgentDraftCache(draftCacheKey, {
            text: '',
            tokens: [],
            files: [],
            knowledgeBaseIds,
            workspaceKey,
            agentId
          })
        })

      // Slash commands can finish before the message path or fall through to it. Both own the same row.
      const retainedEdit = retainFollowupEdit()
      const acceptDirect = () => {
        if (retainedEdit) settleRetainedFollowupEdit(retainedEdit, 'consume')
        accept()
      }
      const reject = () => {
        settleTemporary?.(false)
        settleFailedRetainedEdit(retainedEdit)
      }

      const invocation = parseAgentSlashCommand(payload.text)
      if (invocation && !isAgentSkillName(invocation.name) && !payload.attachments?.length && !launchOptions?.editing) {
        const command = commandIntentFor(payload.text)
        directSendInFlightSessionsRef.current.add(targetSessionId)
        setSessionDirectSending(targetSessionId, true)
        try {
          const result = await ipcApi.request('ai.agent.session.run_slash_command', {
            sessionId: targetSessionId,
            text: payload.text,
            generation: command?.generation,
            commandName: command?.name
          })
          if (!result.submitAsMessage && (command || !result.unrecognized)) {
            if (!command && result.commandName && isSameActiveScope()) {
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
            if (result.accepted) acceptDirect()
            else {
              reject()
              if (!result.notice) toast.error(t('error.unknown'))
            }
            return
          }
        } catch (error) {
          reject()
          toast.errorFromException(error)
          return
        } finally {
          directSendInFlightSessionsRef.current.delete(targetSessionId)
          if (composerMountedRef.current) setSessionDirectSending(targetSessionId, false)
        }
      }

      // Busy (streaming) → queue the follow-up; the head auto-drains when the session goes idle and
      // the dock lets the user steer/edit/remove items. The steer shortcut opts out of the queue and
      // falls through to the direct send below, mirroring the dock's "insert" action.
      // A runtime with a durable native queue receives the follow-up at once so it survives a crash.
      const followUp = isStreaming && !options?.steer && !steerWhileBusy
      if (followUp && !hasDurableFollowUp) {
        const queued = await enqueueFollowup(draft, payload, { retainedEdit })
        if (queued) {
          if (launchOnSent) {
            if (isSameActiveScope()) setLocalLaunchQueuedItemId(queued.id)
            launchOnQueued?.(queued.id)
          }
          accept()
        } else {
          reject()
        }
        return
      }

      const preparing =
        agentWorkspaceProvisioningService.getSnapshot(targetSessionId).pendingProvision && !launchOptions?.editing
      const backup =
        preparing && ordinary && !retainedEdit && composerDraftService.read(draftCacheKey) === submitted
          ? readAgentDraftCache(draftCacheKey, { workspaceKey, agentId })
          : undefined
      if (backup) accept()
      let sent = false
      directSendInFlightSessionsRef.current.add(targetSessionId)
      if (!backup) setSessionDirectSending(targetSessionId, true)
      try {
        sent = await sendQueuedPayload(payload, followUp)
        if (sent && !backup) acceptDirect()
      } finally {
        if (!sent && backup)
          composerDraftService.afterComposition(draftCacheKey, () => {
            if (!optimisticClearExecuted) return
            const currentRaw = composerDraftService.read(draftCacheKey)
            const current = readAgentDraftCache(draftCacheKey, { workspaceKey, agentId })
            const nonKbCurrent = excludeComposerDraftTokens(current, (token) => token.kind === 'knowledge')
            const untouchedAfterClear =
              currentRaw === optimisticClearedRevision ||
              (!nonKbCurrent.text.trim() && nonKbCurrent.tokens.length === 0 && current.files.length === 0)
            if (untouchedAfterClear) {
              writeAgentDraftCache(draftCacheKey, backup)
              return
            }
            const currentKbTokenIds = new Set(
              current.tokens.filter((token) => token.kind === 'knowledge').map((token) => token.id)
            )
            const dedupedBackup =
              currentKbTokenIds.size > 0
                ? {
                    ...backup,
                    ...excludeComposerDraftTokens(
                      backup,
                      (token) => token.kind === 'knowledge' && currentKbTokenIds.has(token.id)
                    )
                  }
                : backup
            writeAgentDraftCache(draftCacheKey, appendAgentDraft(current, dedupedBackup))
          })
        if (!sent) reject()
        directSendInFlightSessionsRef.current.delete(targetSessionId)
        if (composerMountedRef.current) setSessionDirectSending(targetSessionId, false)
      }
    },
    [
      agent,
      agentId,
      buildQueuedPayload,
      cancelGeneratedText,
      draftBinding,
      draftCacheKey,
      finishTemporaryEdit,
      isInputHistoryActive,
      selectedKnowledgeBasesInScope,
      ordinaryDraftPersistenceEnabled,
      supportsKnowledgeBases,
      workspaceKey,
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
      scopeInstanceKey,
      setSessionDirectSending,
      sessionId,
      sendDisabled,
      sendQueuedPayload,
      settleFailedRetainedEdit,
      settleRetainedFollowupEdit,
      beginTemporarySubmission,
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
    enabled: enableResourceMention,
    getAdditionalItems: getEntityReferenceItems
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

  const hasDraftContent = text.trim().length > 0 || files.length > 0 || selectedSkills.length > 0
  const showMinimalIdleAction = hasDraftContent || isStreaming || Boolean(launchOptions?.editing)
  const renderMinimalPrimaryAction = useCallback<NonNullable<ComposerSurfaceProps['renderPrimaryAction']>>(
    (defaultAction, inputAdapter) => (
      <div className="flex min-w-7.5 shrink-0 justify-end">
        <ComposerDictationButton
          inputAdapter={inputAdapter}
          idleAction={showMinimalIdleAction ? defaultAction : undefined}
        />
      </div>
    ),
    [showMinimalIdleAction]
  )

  const modelSpeedControl = useMemo(
    () =>
      model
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
    [fastMode, handleReasoningEffortChange, handleServiceTierChange, model, reasoningEffort, serviceTier]
  )

  const isEditingLaunch = Boolean(launchOptions?.editing)
  const sendAccessory: ComposerSurfaceProps['sendAccessory'] = useCallback(
    (inputAdapter) => {
      const modelAccessory = (
        <>
          <AgentComposerModelAccessory
            agent={agent}
            model={model}
            sessionId={sessionId}
            selectModelLabel={t('button.select_model')}
            canChangeModel={canChangeModel}
            onModelSelect={handleModelSelect}
            modelFilter={agentModelFilter}
            speedControl={modelSpeedControl}
            minimalMode={minimalMode}
            isEditing={isEditingLaunch}
            isStreaming={isStreaming}
          />
          <AgentComposerContextUsage model={model} sessionId={sessionId} />
        </>
      )
      return minimalMode ? (
        <ComposerDictationAccessory inputAdapter={inputAdapter} showRecoveryActions={!showMinimalIdleAction}>
          {modelAccessory}
        </ComposerDictationAccessory>
      ) : (
        <>
          {modelAccessory}
          <ComposerDictationButton inputAdapter={inputAdapter} />
        </>
      )
    },
    [
      agent,
      agentModelFilter,
      canChangeModel,
      handleModelSelect,
      isEditingLaunch,
      isStreaming,
      minimalMode,
      model,
      modelSpeedControl,
      sessionId,
      showMinimalIdleAction,
      t
    ]
  )

  const renderAboveControls = useMemo<ComposerSurfaceProps['renderAboveControls']>(
    () => (aboveControls ? () => aboveControls : undefined),
    [aboveControls]
  )
  const slotRenderBelowControls = controlSlots.renderBelowControls
  const renderBelowControls = useMemo<ComposerSurfaceProps['renderBelowControls']>(
    () =>
      belowControls || slotRenderBelowControls
        ? (inputAdapter, unifiedPanelControl) => (
            <>
              {belowControls}
              {slotRenderBelowControls?.(inputAdapter, unifiedPanelControl)}
            </>
          )
        : undefined,
    [belowControls, slotRenderBelowControls]
  )
  // The session composer stays mounted while another one edits a message, so each needs its own target.
  const voiceTargetId = launchOptions?.editing
    ? `composer:session:${sessionId}:edit:${launchOptions.editing.messageId}`
    : `composer:session:${sessionId}`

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
          voiceTarget={{ targetId: voiceTargetId, sourceEntityId: sessionId }}
          text={text}
          onTextChange={(value) => handleDocumentChange({ text: value, tokens: draftTokens })}
          onDraftChange={handleDocumentChange}
          onCompositionChange={draftBinding.onCompositionChange}
          editable={!isDirectSending}
          tokens={tokens}
          draftTokens={draftTokens}
          editingFollowup={queuedEdit !== null || queuedFollowups.some((item) => item.editing)}
          managedTokenKinds={
            isKnowledgeBaseDraftHydrated
              ? AGENT_MANAGED_TOKEN_KINDS
              : AGENT_MANAGED_TOKEN_KINDS_BEFORE_KNOWLEDGE_RESTORE
          }
          onTokensChange={handleTokensChange}
          resolveKnowledgeBaseMarker={resolveKnowledgeBaseMarker}
          resolveSkillMarker={resolveSkillMarker}
          placeholder={placeholderText}
          editorOverlay={minimalMode && !hasDraftContent && draftTokens.length === 0 && <ComposerDictationPreview />}
          promptSuggestion={promptSuggestion.text}
          onDismissPromptSuggestion={promptSuggestion.dismiss}
          sendMessageShortcut={sendMessageShortcut}
          steerShortcut={isStreaming && !steerWhileBusy ? resolvedSteerShortcut : undefined}
          sendDisabled={
            sendDisabled ||
            isDirectSending ||
            queuedEdit?.status === 'submitting' ||
            hasPendingReference ||
            modelPending ||
            !!missingModelMessage ||
            quotaBlocksSend ||
            !hasDraftContent
          }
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
            <>
              <AgentComposerNotices
                quotaExhaustion={quotaExhaustion}
                providerQuotaExhaustedProp={providerQuotaExhaustedProp}
                suggestSubscriptionModelProp={suggestSubscriptionModelProp}
                isEditing={isEditing}
                isStreaming={isStreaming}
                agent={agent}
                canChangeModel={canChangeModel}
                model={model}
                agentModelFilter={agentModelFilter}
                onModelSelect={handleModelSelect}
                showNonVisionImageNotice={showNonVisionImageNotice}
                onRemoveImages={handleRemoveImageAttachments}
              />
              <DictationFailureNotice targetId={voiceTargetId} focusInput={() => actionsRef.current.focus()} />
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
                    if (directSendInFlightSessionsRef.current.has(activeScopeRef.current.sessionId)) return
                    void editFollowup(id, {
                      editingMessage: Boolean(launchOptions?.editing),
                      getDraft: () => actionsRef.current.getDraft(),
                      buildPayload: buildQueuedPayload,
                      hasFiles: files.length > 0,
                      restore: (item) => {
                        if (!launchOptions?.editing) {
                          setQueuedEdit({ itemId: item.id, status: 'editing' })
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
          }
          supportedExts={supportedExts}
          setFiles={setFiles}
          filesCount={files.length}
          isExpanded={isExpanded}
          onExpandedChange={setIsExpanded}
          quickPanelEnabled={config.enableQuickPanel ?? true}
          enableDragDrop={config.enableDragDrop ?? true}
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
          rootPanelLeadingItems={rootPanelNewSessionItems}
          onRootPanelOpen={handleRootPanelOpen}
          onToolLauncherSelect={(launcher, options) => dispatchLauncher(launcher, options)}
          sendAccessory={sendAccessory}
          renderPrimaryAction={minimalMode ? renderMinimalPrimaryAction : undefined}
          compactWhenSingleLine={compactWhenSingleLine}
          previewInputFile={previewInputFile}
          onLocateFileRange={onLocateFileRange}
          deferQuickPanel={deferQuickPanel}
          {...controlSlots}
          renderAboveControls={renderAboveControls}
          renderBelowControls={renderBelowControls}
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
      deferQuickPanel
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
