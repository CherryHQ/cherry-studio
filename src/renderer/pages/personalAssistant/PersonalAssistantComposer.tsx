import { FileSymlink, ListEnd } from 'lucide-react'
import { type ReactNode, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, NormalTooltip } from '@cherrystudio/ui'
import { cacheService } from '@data/CacheService'
import { usePreference } from '@data/hooks/usePreference'
import { useChatLayoutMode } from '@renderer/components/chat/layout/ChatLayoutModeContext'
import { PlaceholderShimmerText } from '@renderer/components/chat/messages/blocks/PlaceholderShimmerText'
import { trimTextBoundaryBlankLines } from '@renderer/components/composer/composerDraft'
import ComposerSurface, { type ComposerSurfaceActions } from '@renderer/components/composer/ComposerSurface'
import {
  ComposerToolRuntimeHost,
  useComposerTokenReconcile,
  useComposerToolLauncherController,
  useComposerToolLauncherVersion
} from '@renderer/components/composer/ComposerToolRuntime'
import ConversationComposerSlot from '@renderer/components/composer/ConversationComposerSlot'
import type {
  ComposerDraftToken,
  ComposerSerializedDraft,
  ComposerSerializedToken
} from '@renderer/components/composer/tokens'
import {
  ComposerToolProvider,
  useComposerToolProviderDispatch,
  useComposerToolProviderState
} from '@renderer/components/composer/tools/ComposerToolProvider'
import { ATTACHMENT_TOOLBAR_MANIFEST } from '@renderer/components/composer/tools/toolbarManifests'
import { INPUT_HISTORY_LIMIT, useInputHistoryNavigation } from '@renderer/components/composer/useInputHistory'
import { AgentModelControl } from '@renderer/components/composer/variants/agent/AgentConversationControls'
import {
  type AgentComposerDraftCache,
  getAgentDraftCacheKey,
  readAgentDraftCache,
  writeAgentDraftCache
} from '@renderer/components/composer/variants/agent/agentDraftCache'
import { toAccessiblePaths } from '@renderer/components/composer/variants/agent/agentFileParts'
import { useAgentResourceMentionSource } from '@renderer/components/composer/variants/agent/useAgentResourceMentionSource'
import { ComposerToolbarControls } from '@renderer/components/composer/variants/shared/ComposerControlScaffolding'
import { ComposerDictationButton } from '@renderer/components/composer/variants/shared/ComposerDictationButton'
import {
  composerFileTokenId,
  fileToComposerToken,
  getComposerTokenIds
} from '@renderer/components/composer/variants/shared/composerTokens'
import { ComposerToolbarButton } from '@renderer/components/composer/variants/shared/ComposerToolbarShortcuts'
import { useAgentModelFilter } from '@renderer/hooks/agent/useAgentModelFilter'
import { useModelById } from '@renderer/hooks/useModel'
import { ipcApi } from '@renderer/ipc'
import { toast } from '@renderer/services/toast'
import { anyFileExt } from '@renderer/utils/file'
import { buildFilePartsForAttachments } from '@renderer/utils/file/buildFileParts'
import type { ComposerAttachment } from '@renderer/utils/message/composerAttachment'
import type { AssistantEntry } from '@shared/data/api/schemas/personalAssistant'
import type { UniqueModelId } from '@shared/data/types/model'
import { readCherryMeta } from '@shared/data/types/uiParts'
import type { InputFor, OutputFor } from '@shared/ipc/types'
import type { AbsoluteFilePath } from '@shared/types/file'

type PersonalAssistantSubmitInput = InputFor<'ai.personal_assistant.submit'>
type PersonalAssistantParts = PersonalAssistantSubmitInput['userMessageParts']
type PersonalAssistantSubmitOptions = Pick<PersonalAssistantSubmitInput, 'followUp'>
type WorkspaceFile = NonNullable<OutputFor<'ai.personal_assistant.workspace_file.select'>>

function workspaceFileToken(file: WorkspaceFile): ComposerDraftToken {
  return { id: composerFileTokenId({ fileTokenSourceId: file.id }), kind: 'file', label: file.filename }
}

function AssistantWait({ activity }: { activity?: string }) {
  const { t } = useTranslation()
  const working = t('personal_assistant.working')
  const label = activity?.trim() && !/[\r\n\u2028\u2029]/.test(activity) ? activity.trim() : ''
  const [visible, setVisible] = useState(false)
  const [rejected, setRejected] = useState<string>()
  const neededWidth = useRef(0)
  const rowRef = useRef<HTMLDivElement>(null)
  const limit = useRef<HTMLSpanElement>(null)
  const phrase = useRef<HTMLSpanElement>(null)
  const showActivity = Boolean(label) && rejected !== label

  useEffect(() => {
    const timer = setTimeout(() => setVisible(true), 300)
    return () => clearTimeout(timer)
  }, [])

  useLayoutEffect(() => {
    if (!visible || !label) {
      neededWidth.current = 0
      setRejected(undefined)
      return
    }
    const box = limit.current
    if (!box) return
    const measure = () => {
      const boxWidth = box.getBoundingClientRect().width
      if (phrase.current) {
        const textWidth = phrase.current.getBoundingClientRect().width
        neededWidth.current = textWidth
        // Allow 1px subpixel tolerance so fractional DPR shrink-to-fit widths do not false-reject.
        if (textWidth > boxWidth + 1) setRejected(label)
        else setRejected(undefined)
      } else {
        const available = Math.max(0, (rowRef.current?.getBoundingClientRect().width ?? 0) - 26)
        if (neededWidth.current > 0 && available >= neededWidth.current) {
          setRejected(undefined)
        }
      }
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(box)
    if (rowRef.current) observer.observe(rowRef.current)
    if (phrase.current) observer.observe(phrase.current)
    return () => observer.disconnect()
  }, [label, showActivity, visible])

  if (!visible) return null

  return (
    <div ref={rowRef} className="mb-2 flex w-full items-center">
      <div
        role="status"
        aria-label={working}
        className="inline-flex min-h-7 max-w-full items-center rounded-full border border-border bg-composer-surface px-3 py-0.5 text-[13px] leading-5 text-muted-foreground select-none">
        <span ref={limit} className="min-w-0 max-w-[14em] overflow-hidden">
          {showActivity ? (
            <span ref={phrase} dir="auto" className="inline-block whitespace-pre">
              <PlaceholderShimmerText>{label}</PlaceholderShimmerText>
            </span>
          ) : (
            <PlaceholderShimmerText className="block truncate">{working}</PlaceholderShimmerText>
          )}
        </span>
      </div>
    </div>
  )
}

export interface PersonalAssistantComposerProps {
  onSubmit: (parts: PersonalAssistantParts, options?: PersonalAssistantSubmitOptions) => Promise<boolean>
  topContent?: ReactNode
  sessionId: string
  agentId: string
  entries: readonly AssistantEntry[]
  modelId: UniqueModelId | null
  onSelect: (modelId: UniqueModelId) => Promise<void>
  disabled?: boolean
  focusKey?: string
  workspaceId?: string
  workspacePath?: string
  projectRevision?: number
  canLinkWorkspaceFile?: boolean
}

const SCOPE = 'personal-assistant'
const FILE_TOKEN_KINDS = ['file'] as const
// Long-text paste requires an explicit .txt extension.
const SUPPORTED_EXTENSIONS = [anyFileExt, '.txt']
const EMPTY_DRAFT = { text: '', tokens: [] }
const noop = () => undefined

async function buildSubmitParts(text: string, attachments: ComposerAttachment[]): Promise<PersonalAssistantParts> {
  const fileParts = await buildFilePartsForAttachments(attachments, { purpose: 'personal-assistant-upload' })
  const parts: PersonalAssistantParts = text ? [{ type: 'text', text }] : []
  parts.push(
    ...fileParts.map((part): PersonalAssistantParts[number] => {
      const { fileEntryId, composerFileKind } = readCherryMeta(part) ?? {}
      if (!fileEntryId) throw new Error('Personal Assistant attachment does not have a managed file ID')
      return { type: 'file', fileEntryId, ...(composerFileKind && { composerFileKind }) }
    })
  )
  return parts
}

function PersonalAssistantComposerSurface({
  onSubmit,
  topContent,
  sessionId,
  agentId,
  entries,
  modelId,
  onSelect,
  initialDraft,
  workspaceKey,
  actions,
  disabled = false,
  focusKey,
  canLinkWorkspaceFile,
  workspacePath,
  projectRevision,
  workspaceId
}: PersonalAssistantComposerProps & {
  initialDraft: ComposerSerializedDraft
  workspaceKey: string
  actions: React.RefObject<ComposerSurfaceActions | undefined>
}) {
  const { t } = useTranslation()
  const [enableSpellCheck] = usePreference('app.spell_check.enabled')
  const [fontSize] = usePreference('chat.message.font_size')
  const [narrowMode] = usePreference('chat.narrow_mode')
  const { railGutterPx, sidePaddingPx } = useChatLayoutMode()
  const [markdownLivePreview] = usePreference('chat.message.render_as_markdown')
  const { model } = useModelById(modelId)
  const filter = useAgentModelFilter('pi-durable')
  const { getLaunchers, dispatchLauncher } = useComposerToolLauncherController()
  const toolLaunchersVersion = useComposerToolLauncherVersion()
  const attachment = getLaunchers('popover').find(({ id }) => id === ATTACHMENT_TOOLBAR_MANIFEST.toolbar.id)
  const reconcileTokens = useComposerTokenReconcile({ scope: SCOPE, model })
  const [text, setText] = useState(initialDraft.text)
  const [draftTokens, setDraftTokens] = useState(initialDraft.tokens)
  const [workspaceFiles, setWorkspaceFiles] = useState<WorkspaceFile[]>([])
  const linkWorkspaceId = canLinkWorkspaceFile ? workspaceId : undefined
  const [{ scope, path: previousPath }, setWorkspace] = useState({
    scope: { linkWorkspaceId, projectRevision },
    path: workspacePath
  })
  if (
    scope.linkWorkspaceId !== linkWorkspaceId ||
    scope.projectRevision !== projectRevision ||
    (previousPath !== undefined && previousPath !== workspacePath)
  ) {
    setWorkspace({ scope: { linkWorkspaceId, projectRevision }, path: workspacePath })
  } else if (previousPath !== workspacePath) {
    // The native picker already resolved this project in Main before the directory listing arrived.
    setWorkspace({ scope, path: workspacePath })
  }
  const workspaceScope = useRef<typeof scope | undefined>(scope)
  useLayoutEffect(() => {
    workspaceScope.current = scope
    setWorkspaceFiles([])
    return () => {
      workspaceScope.current = undefined
    }
  }, [scope])
  const [selectingWorkspaceFile, setSelecting] = useState(false)
  const selecting = selectingWorkspaceFile || attachment?.disabled
  const [submitting, setSubmitting] = useState(false)
  const submittingRef = useRef(false)
  const focusedKey = useRef<string | undefined>(undefined)
  const focusTarget = useRef<() => boolean>(undefined)
  const { files, isExpanded } = useComposerToolProviderState()
  const { setFiles, setIsExpanded } = useComposerToolProviderDispatch()
  const tokens = useMemo(
    () => [...files.map(fileToComposerToken), ...workspaceFiles.map(workspaceFileToken)],
    [files, workspaceFiles]
  )
  const attachmentLabel = t('chat.input.upload.attachment')
  const workspaceFileLabel = t('personal_assistant.input.link_workspace_file')
  const inputLabel = t('personal_assistant.input.placeholder')
  const followUpLabel = t('personal_assistant.input.send_next_turn')
  const editable = !disabled && !submitting
  const sendDisabled = !editable || selecting || (!text.trim() && files.length === 0 && workspaceFiles.length === 0)
  const isProcessing = entries.some((entry) => entry.kind === 'input' && entry.state === 'processing')
  const activeActivity = entries.findLast(
    (entry) => entry.kind === 'input' && entry.state === 'processing' && entry.activity?.trim()
  )?.activity

  const handleFocusTargetChange = useCallback(
    (focus: (() => boolean) | undefined) => {
      focusTarget.current = focus
      if (!focusKey) {
        focusedKey.current = undefined
      } else if (focusKey !== focusedKey.current && focus?.()) {
        focusedKey.current = focusKey
      }
    },
    [focusKey]
  )

  const handleActionsChange = useCallback(
    (nextActions: ComposerSurfaceActions) => {
      actions.current = nextActions
    },
    [actions]
  )

  const history = useMemo(() => {
    const inputs = new Set<string>()
    for (let i = entries.length - 1; i >= 0 && inputs.size < INPUT_HISTORY_LIMIT; i--) {
      const entry = entries[i]
      if (entry.kind === 'input' && entry.text.trim()) inputs.add(entry.text.trim())
    }
    return [...inputs]
  }, [entries])
  const beforeHistory = useRef<{ files: ComposerAttachment[]; workspaceFiles: WorkspaceFile[]; scope: object } | null>(
    null
  )
  const { isInputHistoryActive, navigateHistory, resetHistoryIndex } = useInputHistoryNavigation(history, {
    applyDraft(draft, { source }) {
      if (source === 'history') {
        beforeHistory.current ??= { files, workspaceFiles, scope }
        setFiles([])
        setWorkspaceFiles([])
      } else {
        const saved = beforeHistory.current
        beforeHistory.current = null
        setFiles(saved?.files ?? [])
        setWorkspaceFiles(saved?.scope === scope ? saved.workspaceFiles : [])
      }
      actions.current?.replaceDraft(draft, { emitUpdate: false })
      setText(draft.text)
      setDraftTokens(draft.tokens)
    }
  })
  const handleTextChange = useCallback(
    (next: string) => {
      beforeHistory.current = null
      resetHistoryIndex()
      setText(next)
    },
    [resetHistoryIndex]
  )

  const cacheKey = getAgentDraftCacheKey(sessionId)
  // An empty editor opened from a work link does not own another editor's cached draft.
  const savedDraft = useRef<AgentComposerDraftCache>(undefined)
  const clearSavedDraft = useCallback(
    (draft: AgentComposerDraftCache | undefined) => {
      if (draft && cacheService.get(cacheKey) === draft) cacheService.delete(cacheKey)
      if (savedDraft.current === draft) savedDraft.current = undefined
    },
    [cacheKey]
  )
  useEffect(() => {
    // Revalidation temporarily removes the selected work. Never save its draft as unscoped.
    if (disabled || isInputHistoryActive) return
    if (!text && !files.length) {
      clearSavedDraft(savedDraft.current)
      return
    }
    // Project links require an active workspace selection, so only restore regular uploads.
    const uploads = new Set(files.map(composerFileTokenId))
    const restoredTokens = (actions.current?.getDraft().tokens ?? draftTokens).filter(({ id }) => uploads.has(id))
    writeAgentDraftCache(cacheKey, {
      text,
      tokens: restoredTokens,
      files,
      knowledgeBaseIds: [],
      agentId,
      workspaceKey
    })
    savedDraft.current = cacheService.get(cacheKey)
  }, [
    actions,
    agentId,
    cacheKey,
    clearSavedDraft,
    disabled,
    draftTokens,
    files,
    isInputHistoryActive,
    text,
    workspaceKey
  ])

  const handleTokensChange = useCallback(
    (draftTokens: readonly ComposerSerializedToken[]) => {
      const fileTokenIds = getComposerTokenIds(draftTokens, 'file')
      setWorkspaceFiles((current) => {
        const remaining = current.filter((file) => fileTokenIds.has(workspaceFileToken(file).id))
        return remaining.length === current.length ? current : remaining
      })
      setDraftTokens([...draftTokens])
      reconcileTokens(draftTokens)
    },
    [reconcileTokens]
  )

  const selectWorkspaceFile = useCallback(
    async (path?: AbsoluteFilePath) => {
      if (!scope.linkWorkspaceId || scope !== workspaceScope.current || !editable || selecting) return
      if (path && !scope.projectRevision) return
      setSelecting(true)
      try {
        const selected = await ipcApi.request('ai.personal_assistant.workspace_file.select', {
          workspaceId: scope.linkWorkspaceId,
          ...(path && scope.projectRevision && { suggestion: { path, expectedRevision: scope.projectRevision } })
        })
        if (selected && scope === workspaceScope.current) {
          if (path) actions.current?.insertToken(workspaceFileToken(selected))
          setWorkspaceFiles([selected])
        }
      } catch {
        if (scope === workspaceScope.current) toast.error(t('personal_assistant.file_unavailable'))
      } finally {
        setSelecting(false)
        if (scope === workspaceScope.current) focusTarget.current?.()
      }
    },
    [actions, editable, scope, selecting, t]
  )
  const accessiblePaths = useMemo(
    () => toAccessiblePaths(linkWorkspaceId ? workspacePath : undefined),
    [linkWorkspaceId, workspacePath]
  )
  const resourceMentionSources = useAgentResourceMentionSource({
    accessiblePaths,
    files,
    setFiles,
    enabled: editable && !selecting && !!projectRevision && accessiblePaths.length > 0,
    onSelectFile: selectWorkspaceFile
  })
  const workspaceItems = useMemo(
    () =>
      linkWorkspaceId
        ? [
            {
              id: 'personal-assistant:workspace-file',
              label: workspaceFileLabel,
              icon: <FileSymlink size={16} aria-hidden />,
              action: () => void selectWorkspaceFile()
            }
          ]
        : [],
    [linkWorkspaceId, selectWorkspaceFile, workspaceFileLabel]
  )

  const sendDraft = async (draft: ComposerSerializedDraft, options?: PersonalAssistantSubmitOptions) => {
    if (disabled || selecting || submittingRef.current) return

    const message = trimTextBoundaryBlankLines(draft.text)
    const fileTokenIds = getComposerTokenIds(draft.tokens, 'file')
    const attachments = files.filter((file) => fileTokenIds.has(composerFileTokenId(file)))
    const links = workspaceFiles.filter((file) => fileTokenIds.has(workspaceFileToken(file).id))
    if (
      attachments.length !== files.length ||
      links.length !== workspaceFiles.length ||
      (!message && !attachments.length && !links.length)
    )
      return

    // Refocus before disabling either send button so a later click elsewhere still wins.
    if (document.activeElement?.matches('button, [role="button"]')) focusTarget.current?.()
    const submittedDraft = savedDraft.current
    submittingRef.current = true
    setSubmitting(true)
    try {
      const parts = await buildSubmitParts(message, attachments).catch(() => {
        toast.error(t('chat.input.file_error'))
        return undefined
      })
      if (!parts || (links.length && scope !== workspaceScope.current)) return
      parts.push(...links.map(({ id }) => ({ type: 'workspace-file' as const, id })))
      const accepted = await (options ? onSubmit(parts, options) : onSubmit(parts))
      if (!accepted) return

      actions.current?.replaceDraft(EMPTY_DRAFT, { emitUpdate: false, resetHistory: true })
      clearSavedDraft(submittedDraft)
      handleTextChange('')
      setDraftTokens([])
      setWorkspaceFiles([])
      setFiles((current) => current.filter((file) => !fileTokenIds.has(composerFileTokenId(file))))
    } catch {
      toast.error(t('chat.input.send_failed'))
    } finally {
      submittingRef.current = false
      setSubmitting(false)
    }
  }

  return (
    <>
      <ComposerToolRuntimeHost scope={SCOPE} model={model} />
      <ComposerSurface
        text={text}
        onTextChange={handleTextChange}
        draftTokens={draftTokens}
        markdownLivePreview={markdownLivePreview}
        voiceTarget={{ targetId: `composer:personal-assistant:${sessionId}`, sourceEntityId: sessionId }}
        isInputHistoryActive={isInputHistoryActive}
        onInputHistoryNavigate={(direction) =>
          !!(editable && !selecting && actions.current && navigateHistory(direction, actions.current.getDraft()))
        }
        tokens={tokens}
        managedTokenKinds={FILE_TOKEN_KINDS}
        onTokensChange={handleTokensChange}
        placeholder={inputLabel}
        inputAriaLabel={inputLabel}
        editable={editable}
        sendDisabled={sendDisabled}
        isLoading={false}
        onSendDraft={(draft) => sendDraft(draft)}
        sendAccessory={(inputAdapter) => (
          <>
            <span
              className="truncate text-xs text-muted-foreground group-data-[composer-model-icon-only]/composer:sr-only"
              title={t('personal_assistant.model.all')}>
              {t('personal_assistant.model.all')}
            </span>
            <AgentModelControl
              model={model}
              selectModelLabel={t('personal_assistant.select_model')}
              canChangeModel={!submitting}
              side="top"
              align="end"
              compact
              modelFilter={filter}
              onModelSelect={(next) => {
                if (next) void onSelect(next.id).catch(() => toast.error(t('personal_assistant.model.failed')))
              }}
            />
            {editable && <ComposerDictationButton inputAdapter={inputAdapter} />}
            <NormalTooltip content={followUpLabel}>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-7 shrink-0 text-xs text-muted-foreground group-data-[composer-model-icon-only]/composer:px-1"
                disabled={sendDisabled}
                onClick={() => {
                  const draft = actions.current?.getDraft()
                  if (draft) void sendDraft(draft, { followUp: true })
                }}>
                <ListEnd className="hidden group-data-[composer-model-icon-only]/composer:block" aria-hidden />
                <span className="group-data-[composer-model-icon-only]/composer:sr-only">{followUpLabel}</span>
              </Button>
            </NormalTooltip>
          </>
        )}
        onPause={noop}
        supportedExts={SUPPORTED_EXTENSIONS}
        setFiles={setFiles}
        filesCount={tokens.length}
        isExpanded={isExpanded}
        onExpandedChange={setIsExpanded}
        quickPanelEnabled={editable && !selecting}
        suggestionSources={resourceMentionSources}
        rootPanelLeadingItems={workspaceItems}
        getToolLaunchers={getLaunchers}
        toolLaunchersVersion={toolLaunchersVersion}
        onToolLauncherSelect={dispatchLauncher}
        enableDragDrop={editable}
        enableSpellCheck={enableSpellCheck}
        fontSize={fontSize}
        narrowMode={narrowMode}
        railGutterPx={railGutterPx}
        sidePaddingPx={sidePaddingPx}
        focusOnTabActivation
        onFocusTargetChange={handleFocusTargetChange}
        onActionsChange={handleActionsChange}
        queueContent={isProcessing ? <AssistantWait activity={activeActivity} /> : null}
        topContent={topContent}
        renderLeftControls={(inputAdapter, unifiedPanelControl) => (
          <ComposerToolbarControls
            inputAdapter={inputAdapter}
            unifiedPanelControl={unifiedPanelControl}
            leading={
              <ComposerToolbarButton
                label={attachmentLabel}
                icon={attachment?.icon ?? ATTACHMENT_TOOLBAR_MANIFEST.toolbar.icon}
                haspopup="dialog"
                disabled={!editable || selecting || !attachment}
                select={() => attachment && dispatchLauncher(attachment, { source: 'popover', inputAdapter })}
              />
            }
            renderContextControls={noop}
          />
        )}
      />
    </>
  )
}

function CoordinatorInput(props: PersonalAssistantComposerProps) {
  const actions = useRef<ComposerSurfaceActions>(undefined)
  const workspaceKey = JSON.stringify([props.workspaceId, props.focusKey])
  const [draft] = useState(() => {
    const key = getAgentDraftCacheKey(props.sessionId)
    const cached = cacheService.get(key)
    if (cached?.workspaceKey !== workspaceKey) return { ...EMPTY_DRAFT, files: [] }
    return readAgentDraftCache(key, { agentId: props.agentId, workspaceKey })
  })
  return (
    <ComposerToolProvider
      initialState={{ files: draft.files, extensions: SUPPORTED_EXTENSIONS, couldAddImageFile: true }}
      actions={{ addNewTopic: noop, onTextChange: (updater) => actions.current?.onTextChange(updater) }}>
      <ConversationComposerSlot
        fallback={
          <PersonalAssistantComposerSurface
            {...props}
            actions={actions}
            initialDraft={draft}
            workspaceKey={workspaceKey}
          />
        }
      />
    </ComposerToolProvider>
  )
}

export default function PersonalAssistantComposer(props: PersonalAssistantComposerProps) {
  return <CoordinatorInput key={props.sessionId} {...props} />
}
