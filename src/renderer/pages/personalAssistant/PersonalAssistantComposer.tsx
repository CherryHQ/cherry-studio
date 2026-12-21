import { FileSymlink, Paperclip } from 'lucide-react'
import { type ReactNode, useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, NormalTooltip } from '@cherrystudio/ui'
import { usePreference } from '@data/hooks/usePreference'
import { useChatLayoutMode } from '@renderer/components/chat/layout/ChatLayoutModeContext'
import { trimTextBoundaryBlankLines } from '@renderer/components/composer/composerDraft'
import ComposerSurface, { type ComposerSurfaceActions } from '@renderer/components/composer/ComposerSurface'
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
import {
  composerFileTokenId,
  fileToComposerToken,
  getComposerTokenIds
} from '@renderer/components/composer/variants/shared/composerTokens'
import { ipcApi } from '@renderer/ipc'
import { toast } from '@renderer/services/toast'
import { anyFileExt } from '@renderer/utils/file'
import { buildFilePartsForAttachments } from '@renderer/utils/file/buildFileParts'
import { type ComposerAttachment, toComposerAttachments } from '@renderer/utils/message/composerAttachment'
import { readCherryMeta } from '@shared/data/types/uiParts'
import type { InputFor, OutputFor } from '@shared/ipc/types'

type PersonalAssistantSubmitInput = InputFor<'ai.personal_assistant.submit'>
type PersonalAssistantParts = PersonalAssistantSubmitInput['userMessageParts']
type PersonalAssistantSubmitOptions = Pick<PersonalAssistantSubmitInput, 'followUp'>
type WorkspaceFile = NonNullable<OutputFor<'ai.personal_assistant.workspace_file.select'>>

function workspaceFileToken(file: WorkspaceFile): ComposerDraftToken {
  return { id: composerFileTokenId({ fileTokenSourceId: file.id }), kind: 'file', label: file.filename }
}

export interface PersonalAssistantComposerProps {
  onSubmit: (parts: PersonalAssistantParts, options?: PersonalAssistantSubmitOptions) => Promise<boolean>
  topContent?: ReactNode
  leftControls?: ReactNode
  disabled?: boolean
  focusKey?: string
  workspaceId?: string
}

const FILE_TOKEN_KINDS = ['file'] as const
// Long-text paste requires an explicit .txt extension.
const SUPPORTED_EXTENSIONS = [anyFileExt, '.txt']
const EMPTY_DRAFT = { text: '', tokens: [] }
const noop = () => undefined
const TOOL_ACTIONS = { addNewTopic: noop, onTextChange: noop }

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
  leftControls,
  disabled = false,
  focusKey,
  workspaceId
}: PersonalAssistantComposerProps) {
  const { t } = useTranslation()
  const [enableSpellCheck] = usePreference('app.spell_check.enabled')
  const [fontSize] = usePreference('chat.message.font_size')
  const [narrowMode] = usePreference('chat.narrow_mode')
  const { railGutterPx, sidePaddingPx } = useChatLayoutMode()
  const [text, setText] = useState('')
  const [workspaceFiles, setWorkspaceFiles] = useState<WorkspaceFile[]>([])
  const workspaceScope = useRef({})
  useLayoutEffect(() => {
    setWorkspaceFiles([])
    return () => {
      workspaceScope.current = {}
    }
  }, [workspaceId])
  const [selecting, setSelecting] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const submittingRef = useRef(false)
  const focusedKey = useRef<string | undefined>(undefined)
  const focusTarget = useRef<() => boolean>(undefined)
  const actions = useRef<ComposerSurfaceActions>(undefined)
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

  const handleActionsChange = useCallback((nextActions: ComposerSurfaceActions) => {
    actions.current = nextActions
  }, [])

  const handleTokensChange = useCallback(
    (draftTokens: readonly ComposerSerializedToken[]) => {
      const fileTokenIds = getComposerTokenIds(draftTokens, 'file')
      setWorkspaceFiles((current) => {
        const remaining = current.filter((file) => fileTokenIds.has(workspaceFileToken(file).id))
        return remaining.length === current.length ? current : remaining
      })
      setFiles((current) => {
        const remaining = current.filter((file) => fileTokenIds.has(composerFileTokenId(file)))
        return remaining.length === current.length ? current : remaining
      })
    },
    [setFiles]
  )

  const selectFiles = async () => {
    if (!editable || selecting) return
    setSelecting(true)
    try {
      const selected = await window.api.file.select({ properties: ['openFile', 'multiSelections'] })
      if (selected?.length) setFiles((current) => [...current, ...toComposerAttachments(selected)])
    } catch {
      toast.error(t('chat.input.file_error'))
    } finally {
      setSelecting(false)
      focusTarget.current?.()
    }
  }

  const selectWorkspaceFile = async () => {
    if (!workspaceId || !editable || selecting) return
    const scope = workspaceScope.current
    setSelecting(true)
    try {
      const selected = await ipcApi.request('ai.personal_assistant.workspace_file.select', { workspaceId })
      if (selected && scope === workspaceScope.current) setWorkspaceFiles([selected])
    } catch {
      if (scope === workspaceScope.current) toast.error(t('personal_assistant.file_unavailable'))
    } finally {
      setSelecting(false)
      focusTarget.current?.()
    }
  }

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
    const scope = workspaceScope.current

    // Refocus before disabling either send button so a later click elsewhere still wins.
    if (document.activeElement?.matches('button, [role="button"]')) focusTarget.current?.()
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
      setText('')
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
    <ComposerSurface
      text={text}
      onTextChange={setText}
      tokens={tokens}
      managedTokenKinds={FILE_TOKEN_KINDS}
      onTokensChange={handleTokensChange}
      placeholder={inputLabel}
      inputAriaLabel={inputLabel}
      editable={editable}
      sendDisabled={sendDisabled}
      isLoading={false}
      onSendDraft={(draft) => sendDraft(draft)}
      sendAccessory={
        <NormalTooltip content={followUpLabel}>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="min-w-0 shrink text-muted-foreground"
            disabled={sendDisabled}
            onClick={() => {
              const draft = actions.current?.getDraft()
              if (draft) void sendDraft(draft, { followUp: true })
            }}>
            <span className="truncate">{followUpLabel}</span>
          </Button>
        </NormalTooltip>
      }
      onPause={noop}
      supportedExts={SUPPORTED_EXTENSIONS}
      setFiles={setFiles}
      filesCount={tokens.length}
      isExpanded={isExpanded}
      onExpandedChange={setIsExpanded}
      quickPanelEnabled={false}
      enableDragDrop={editable}
      enableSpellCheck={enableSpellCheck}
      fontSize={fontSize}
      narrowMode={narrowMode}
      railGutterPx={railGutterPx}
      sidePaddingPx={sidePaddingPx}
      focusOnTabActivation
      onFocusTargetChange={handleFocusTargetChange}
      onActionsChange={handleActionsChange}
      topContent={topContent}
      renderLeftControls={() => (
        <div className="flex min-w-0 items-center gap-1.5">
          <NormalTooltip content={attachmentLabel}>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              className="shrink-0 rounded-full text-muted-foreground"
              aria-label={attachmentLabel}
              disabled={!editable || selecting}
              onClick={selectFiles}>
              <Paperclip aria-hidden />
            </Button>
          </NormalTooltip>
          {workspaceId ? (
            <NormalTooltip content={workspaceFileLabel}>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                className="shrink-0 rounded-full text-muted-foreground"
                aria-label={workspaceFileLabel}
                disabled={!editable || selecting}
                onClick={selectWorkspaceFile}>
                <FileSymlink aria-hidden />
              </Button>
            </NormalTooltip>
          ) : null}
          {leftControls}
        </div>
      )}
    />
  )
}

export default function PersonalAssistantComposer(props: PersonalAssistantComposerProps) {
  return (
    <ComposerToolProvider actions={TOOL_ACTIONS}>
      <ConversationComposerSlot fallback={<PersonalAssistantComposerSurface {...props} />} />
    </ComposerToolProvider>
  )
}
