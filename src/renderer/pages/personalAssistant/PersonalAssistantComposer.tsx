import { FileSymlink, Paperclip } from 'lucide-react'
import { type ReactNode, useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, NormalTooltip } from '@cherrystudio/ui'
import { usePreference } from '@data/hooks/usePreference'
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
import { QuickPanelProvider } from '@renderer/components/QuickPanel'
import { ipcApi } from '@renderer/ipc'
import { toast } from '@renderer/services/toast'
import { anyFileExt } from '@renderer/utils/file'
import { buildFilePartsForAttachments } from '@renderer/utils/file/buildFileParts'
import { type ComposerAttachment, toComposerAttachments } from '@renderer/utils/message/composerAttachment'
import { readCherryMeta } from '@shared/data/types/uiParts'
import type { InputFor, OutputFor } from '@shared/ipc/types'

type PersonalAssistantParts = InputFor<'ai.personal_assistant.submit'>['userMessageParts']
type WorkspaceFile = NonNullable<OutputFor<'ai.personal_assistant.workspace_file.select'>>

function workspaceFileToken(file: WorkspaceFile): ComposerDraftToken {
  return { id: composerFileTokenId({ fileTokenSourceId: file.id }), kind: 'file', label: file.filename }
}

export interface PersonalAssistantComposerProps {
  onSubmit: (parts: PersonalAssistantParts) => Promise<boolean>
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
  const editable = !disabled && !submitting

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

  const sendDraft = async (draft: ComposerSerializedDraft) => {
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

    submittingRef.current = true
    setSubmitting(true)
    try {
      const parts = await buildSubmitParts(message, attachments).catch(() => {
        toast.error(t('chat.input.file_error'))
        return undefined
      })
      if (!parts || (links.length && scope !== workspaceScope.current)) return
      parts.push(...links.map(({ id }) => ({ type: 'workspace-file' as const, id })))
      if (!(await onSubmit(parts))) return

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
      sendDisabled={!editable || selecting || (!text.trim() && files.length === 0 && workspaceFiles.length === 0)}
      isLoading={false}
      onSendDraft={sendDraft}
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
      narrowMode={false}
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
    <QuickPanelProvider>
      <ComposerToolProvider actions={TOOL_ACTIONS}>
        <ConversationComposerSlot fallback={<PersonalAssistantComposerSurface {...props} />} />
      </ComposerToolProvider>
    </QuickPanelProvider>
  )
}
