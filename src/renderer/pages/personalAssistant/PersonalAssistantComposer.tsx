import { FileSymlink, ListEnd, Loader2 } from 'lucide-react'
import { type ReactNode, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, NormalTooltip } from '@cherrystudio/ui'
import { usePreference } from '@data/hooks/usePreference'
import { PlaceholderShimmerText } from '@renderer/components/chat/messages/blocks/PlaceholderShimmerText'
import { trimTextBoundaryBlankLines } from '@renderer/components/composer/composerDraft'
import type { ComposerSurfaceActions } from '@renderer/components/composer/ComposerSurface'
import ConversationComposerSlot from '@renderer/components/composer/ConversationComposerSlot'
import type { ComposerDraftToken } from '@renderer/components/composer/tokens'
import { INPUT_HISTORY_LIMIT } from '@renderer/components/composer/useInputHistory'
import { toAccessiblePaths } from '@renderer/components/composer/variants/agent/agentFileParts'
import AgentComposer, { type ManagedComposerInput } from '@renderer/components/composer/variants/AgentComposer'
import { composerFileTokenId, getComposerTokenIds } from '@renderer/components/composer/variants/shared/composerTokens'
import { useModelById } from '@renderer/hooks/useModel'
import { ipcApi } from '@renderer/ipc'
import { toast } from '@renderer/services/toast'
import { createComposerFileEntries } from '@renderer/utils/file/buildFileParts'
import type { ComposerAttachment } from '@renderer/utils/message/composerAttachment'
import { parseAgentSlashCommand } from '@shared/ai/agentSessionSlashCommands'
import type { AssistantEntry } from '@shared/data/api/schemas/personalAssistant'
import type { AgentEntity } from '@shared/data/types/agent'
import type { UniqueModelId } from '@shared/data/types/model'
import type { InputFor, OutputFor } from '@shared/ipc/types'
import type { AbsoluteFilePath } from '@shared/types/file'

import { usePaComposerSettings } from './usePaComposerSettings'

type PersonalAssistantSubmitInput = InputFor<'ai.personal_assistant.submit'>
type PersonalAssistantParts = PersonalAssistantSubmitInput['userMessageParts']
type PersonalAssistantSubmitOptions = Pick<PersonalAssistantSubmitInput, 'followUp' | 'reasoningEffort' | 'commandName'>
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
        const available = Math.max(0, (rowRef.current?.getBoundingClientRect().width ?? 0) - 36)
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
    <div ref={rowRef} className="mb-1.5 flex w-full items-center bg-background py-0.5">
      <div
        role="status"
        aria-label={working}
        className="inline-flex min-h-7 max-w-full items-center gap-1.5 rounded-full bg-background px-2 py-0.5 text-[13px] leading-5 text-muted-foreground select-none">
        <Loader2 aria-hidden="true" className="size-3.5 shrink-0 motion-safe:animate-spin" />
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
  agent?: AgentEntity
  coordinatorWorkspaceId?: string
  entries: readonly AssistantEntry[]
  modelId: UniqueModelId | null
  onSelect: (modelId: UniqueModelId) => Promise<void>
  disabled?: boolean
  focusKey?: string
  workspaceId?: string
  workspacePath?: string
  projectRevision?: number
  canLinkWorkspaceFile?: boolean
  prefill?: { id: number; text: string }
}

async function buildSubmitParts(text: string, attachments: ComposerAttachment[]): Promise<PersonalAssistantParts> {
  const entries = await createComposerFileEntries(attachments, { purpose: 'personal-assistant-upload' })
  const parts: PersonalAssistantParts = text ? [{ type: 'text', text }] : []
  for (const [index, entry] of entries.entries()) {
    const { composerFileKind } = attachments[index]
    parts.push({ type: 'file', fileEntryId: entry.id, ...(composerFileKind && { composerFileKind }) })
  }
  return parts
}

function CoordinatorInput({
  onSubmit,
  topContent,
  sessionId,
  agentId,
  agent,
  coordinatorWorkspaceId,
  entries,
  modelId,
  onSelect,
  disabled = false,
  focusKey,
  canLinkWorkspaceFile,
  workspacePath,
  projectRevision,
  workspaceId,
  prefill
}: PersonalAssistantComposerProps) {
  const { t } = useTranslation()
  const { model } = useModelById(modelId)
  const [effort, setEffort] = usePreference('feature.personal_assistant.reasoning_effort')
  const settings = usePaComposerSettings()
  const actions = useRef<ComposerSurfaceActions | undefined>(undefined)
  const [linked, setLinked] = useState<WorkspaceFile>()
  const remove = useCallback(() => setLinked(undefined), [])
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
    setLinked(undefined)
    return () => {
      workspaceScope.current = undefined
    }
  }, [scope])
  const [selectingWorkspaceFile, setSelecting] = useState(false)
  const workspaceFileLabel = t('personal_assistant.input.link_workspace_file')
  const followUpLabel = t('personal_assistant.input.send_next_turn')
  const focusedKey = useRef<string | undefined>(undefined)
  const focusTarget = useRef<() => boolean>(undefined)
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

  const appliedPrefillId = useRef<number>(undefined)
  useEffect(() => {
    if (!prefill || appliedPrefillId.current === prefill.id) return
    appliedPrefillId.current = prefill.id
    actions.current?.replaceDraft({ text: prefill.text, tokens: [] }, { emitUpdate: true })
    focusTarget.current?.()
  }, [prefill])

  const history = useMemo(() => {
    const inputs = new Set<string>()
    for (let i = entries.length - 1; i >= 0 && inputs.size < INPUT_HISTORY_LIMIT; i--) {
      const entry = entries[i]
      if (entry.kind === 'input' && entry.text.trim()) inputs.add(entry.text.trim())
    }
    return [...inputs]
  }, [entries])
  const selectWorkspaceFile = useCallback(
    async (path?: AbsoluteFilePath) => {
      if (!scope.linkWorkspaceId || scope !== workspaceScope.current || disabled || selectingWorkspaceFile) return
      if (path && !scope.projectRevision) return
      setSelecting(true)
      try {
        const selected = await ipcApi.request('ai.personal_assistant.workspace_file.select', {
          workspaceId: scope.linkWorkspaceId,
          ...(path && scope.projectRevision && { suggestion: { path, expectedRevision: scope.projectRevision } })
        })
        if (selected && scope === workspaceScope.current) {
          if (path) actions.current?.insertToken(workspaceFileToken(selected))
          setLinked(selected)
        }
      } catch {
        if (scope === workspaceScope.current) toast.error(t('personal_assistant.file_unavailable'))
      } finally {
        setSelecting(false)
        if (scope === workspaceScope.current) focusTarget.current?.()
      }
    },
    [actions, disabled, scope, selectingWorkspaceFile, t]
  )
  const accessiblePaths = useMemo(
    () => toAccessiblePaths(linkWorkspaceId && projectRevision ? workspacePath : undefined),
    [linkWorkspaceId, projectRevision, workspacePath]
  )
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

  const submit: ManagedComposerInput['submit'] = async (draft, files, followUp, reasoningEffort) => {
    if (disabled || selectingWorkspaceFile) return false
    const message = trimTextBoundaryBlankLines(draft.text)
    const fileTokenIds = getComposerTokenIds(draft.tokens, 'file')
    const uploads = files.filter((file) => fileTokenIds.has(composerFileTokenId(file)))
    const link = linked && fileTokenIds.has(workspaceFileToken(linked).id) ? linked : undefined
    if (
      uploads.length !== files.length ||
      fileTokenIds.size !== uploads.length + Number(!!link) ||
      (!message && !uploads.length && !link)
    )
      return false
    if (document.activeElement?.matches('button, [role="button"]')) focusTarget.current?.()
    const parts = await buildSubmitParts(message, uploads).catch(() => {
      toast.error(t('chat.input.file_error'))
      return undefined
    })
    if (!parts || (link && scope !== workspaceScope.current)) return false
    try {
      if (link) parts.push({ type: 'workspace-file', id: link.id })
      const options: PersonalAssistantSubmitOptions = {}
      if (followUp) options.followUp = true
      if (reasoningEffort && reasoningEffort !== 'default') options.reasoningEffort = reasoningEffort
      if (!uploads.length && !link && parseAgentSlashCommand(message)?.name === 'compact')
        options.commandName = 'compact'
      return Object.keys(options).length ? await onSubmit(parts, options) : await onSubmit(parts)
    } catch {
      toast.error(t('chat.input.send_failed'))
      return false
    }
  }
  const coordinator = useMemo(
    () => (coordinatorWorkspaceId ? { coordinatorWorkspaceId } : {}),
    [coordinatorWorkspaceId]
  )
  const managed: ManagedComposerInput = {
    ...settings,
    coordinator,
    history,
    submit,
    draftScope: JSON.stringify([workspaceId, focusKey]),
    inputLabel: t('personal_assistant.input.placeholder'),
    modelLabel: t('personal_assistant.select_model'),
    modelScope: '',
    topContent,
    activity: isProcessing ? <AssistantWait activity={activeActivity} /> : null,
    effort: effort ?? 'default',
    onEffortChange: (value) => void setEffort(value).catch(() => toast.error(t('personal_assistant.model.failed'))),
    file: {
      roots: accessiblePaths,
      token: linked && workspaceFileToken(linked),
      select: selectWorkspaceFile,
      remove,
      pending: selectingWorkspaceFile,
      menu: workspaceItems
    },
    onActionsChange: handleActionsChange,
    onFocusTargetChange: handleFocusTargetChange,
    renderNextTurn: (send, blocked) => (
      <NormalTooltip content={followUpLabel}>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="h-7 shrink-0 text-xs text-muted-foreground group-data-[composer-model-icon-only]/composer:px-1"
          disabled={blocked}
          onClick={send}>
          <ListEnd className="hidden group-data-[composer-model-icon-only]/composer:block" aria-hidden />
          <span className="group-data-[composer-model-icon-only]/composer:sr-only">{followUpLabel}</span>
        </Button>
      </NormalTooltip>
    )
  }
  return (
    <ConversationComposerSlot
      fallback={
        <AgentComposer
          agentId={agentId}
          sessionId={sessionId}
          resolvedAgent={agent}
          resolvedModel={model}
          resolvedWorkspaceWarning={null}
          externalContextControls
          onModelSelect={(next) => {
            if (next) void onSelect(next.id).catch(() => toast.error(t('personal_assistant.model.failed')))
          }}
          isStreaming={false}
          sendDisabled={disabled}
          managed={managed}
        />
      }
    />
  )
}

export default function PersonalAssistantComposer(props: PersonalAssistantComposerProps) {
  return <CoordinatorInput key={props.sessionId} {...props} />
}
