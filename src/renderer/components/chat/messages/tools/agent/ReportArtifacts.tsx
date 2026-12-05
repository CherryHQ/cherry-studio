import { getToolName, isToolUIPart } from 'ai'
import type { TFunction } from 'i18next'
import { ChevronDown } from 'lucide-react'
import { type MouseEvent, useCallback, useId, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button } from '@cherrystudio/ui'
import { CommandContextMenu, type CommandContextMenuExtraItem, CommandPopupMenu } from '@renderer/components/command'
import { FileIcon } from '@renderer/components/icons/FileIcon'
import { getOpenTargetBadge, getOpenTargetLabel, OpenTargetIcon } from '@renderer/components/OpenTarget'
import { useExternalOpenTargets } from '@renderer/hooks/useExternalOpenTargets'
import { ipcApi } from '@renderer/ipc'
import type { McpToolResponse, NormalToolResponse } from '@renderer/types/mcpTool'
import { normalizeInlineFilePath, resolveInlineFilePath } from '@renderer/utils/filePath'
import { REPORT_ARTIFACTS_TOOL_NAME, reportArtifactsInputSchema } from '@shared/ai/builtinTools'
import { extractLocalAcpRawInputPaths, LocalAcpToolSchema } from '@shared/ai/localAgent'
import type { CherryMessagePart } from '@shared/data/types/message'
import type { ExternalOpenTarget } from '@shared/types/externalApp'
import { AbsoluteFilePathSchema } from '@shared/types/file'
import { archiveExts, createFilePathHandle, getFileTypeByExt } from '@shared/utils/file'

import MiniAppArtifactActions from '../../frame/MiniAppArtifactActions'
import { useOptionalMessageListActions, useOptionalMessageListTopicId } from '../../MessageListProvider'

const FILE_MANAGER_TARGET = { id: 'file_manager', kind: 'file_manager' } satisfies ExternalOpenTarget

export type ReportArtifactsToolResponse = McpToolResponse | NormalToolResponse

interface ReportArtifactView {
  path: string
  description?: string
}

interface ReportArtifactsViewModel {
  artifacts: ReportArtifactView[]
  summary?: string
}

export function isReportArtifactsToolResponse(toolResponse: ReportArtifactsToolResponse): boolean {
  if (
    toolResponse.tool.type === 'mcp' &&
    (!('serverName' in toolResponse.tool) || toolResponse.tool.serverName !== 'cherry-tools')
  )
    return false
  const toolName = toolResponse.tool.name
  return toolName === REPORT_ARTIFACTS_TOOL_NAME || toolName.endsWith(`__${REPORT_ARTIFACTS_TOOL_NAME}`)
}

const LOCAL_ACP_WRITE_KINDS = new Set(['edit', 'create', 'write'])
const LOCAL_CLAUDE_WRITE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit'])

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isLocalClaudeToolPart(part: CherryMessagePart): boolean {
  const record = part as unknown as Record<string, unknown>
  for (const field of ['callProviderMetadata', 'providerMetadata', 'resultProviderMetadata']) {
    const metadata = record[field]
    if (!isRecord(metadata)) continue
    const cherry = metadata.cherry
    if (isRecord(cherry) && cherry.localAgentProtocol === 'claude') return true
  }
  return false
}

function getCodexFileChangeKind(kind: unknown): string | undefined {
  if (typeof kind === 'string') return kind.trim().toLowerCase()
  if (isRecord(kind) && typeof kind.type === 'string') return kind.type.trim().toLowerCase()
  return undefined
}

export function getLocalWrittenFilePaths(parts: readonly CherryMessagePart[]): string[] {
  const seen = new Set<string>()
  const paths: string[] = []
  const addPath = (raw: unknown) => {
    if (typeof raw !== 'string') return
    const trimmed = raw.trim()
    if (!trimmed || seen.has(trimmed)) return
    seen.add(trimmed)
    paths.push(trimmed)
  }

  for (const part of parts) {
    if (!isToolUIPart(part) || part.state !== 'output-available') continue
    const toolName = getToolName(part)
    const input = (part as { input?: unknown }).input
    const output = (part as { output?: unknown }).output

    if (isRecord(input) && 'localAcpTool' in input) {
      const acp = LocalAcpToolSchema.safeParse(input.localAcpTool)
      if (acp.success && acp.data.status !== 'failed') {
        for (const path of acp.data.diffPaths ?? []) addPath(path)
        for (const item of acp.data.content ?? []) {
          if (isRecord(item) && item.type === 'diff') addPath(item.path)
        }
        const kind = acp.data.kind?.trim().toLowerCase()
        if (kind && LOCAL_ACP_WRITE_KINDS.has(kind)) {
          for (const location of acp.data.locations ?? []) addPath(location.path)
          for (const rawPath of extractLocalAcpRawInputPaths(acp.data.rawInput)) addPath(rawPath)
        }
      }
      continue
    }

    if (toolName === 'ACP: Write' && isRecord(input)) {
      addPath(input.path)
      continue
    }

    if (LOCAL_CLAUDE_WRITE_TOOLS.has(toolName) && isLocalClaudeToolPart(part) && isRecord(input)) {
      if (isRecord(output) && output.isError === true) continue
      addPath(toolName === 'NotebookEdit' ? input.notebook_path : input.file_path)
      continue
    }

    if (toolName === 'fileChange') {
      if (isRecord(output) && (output.status === 'failed' || output.status === 'declined')) continue
      const changes =
        isRecord(output) && Array.isArray(output.changes)
          ? output.changes
          : isRecord(input) && Array.isArray(input.changes)
            ? input.changes
            : undefined
      if (!changes) continue
      for (const change of changes) {
        if (!isRecord(change)) continue
        if (getCodexFileChangeKind(change.kind) === 'delete') continue
        addPath(change.path)
      }
    }
  }

  return paths
}

export function getReportArtifactsViewModel(
  toolResponses: readonly ReportArtifactsToolResponse[]
): ReportArtifactsViewModel | null {
  const artifactByPath = new Map<string, ReportArtifactView>()
  let summary: string | undefined

  for (const toolResponse of toolResponses) {
    if (!isReportArtifactsToolResponse(toolResponse) || toolResponse.status !== 'done') continue

    const parsed = reportArtifactsInputSchema.safeParse(toolResponse.arguments)
    if (!parsed.success) continue

    if (parsed.data.summary) summary = parsed.data.summary
    for (const artifact of parsed.data.artifacts) {
      const path = artifact.path.trim()
      if (!path) continue
      artifactByPath.set(path, {
        path,
        description: artifact.description
      })
    }
  }

  const artifacts = Array.from(artifactByPath.values())
  return artifacts.length > 0 ? { artifacts, summary } : null
}

function getArtifactFileName(path: string): string {
  const normalized = path.trim().replace(/[\\/]+$/g, '')
  const segments = normalized.split(/[\\/]+/).filter(Boolean)
  return segments.at(-1) ?? path
}

const artifactDocumentFormats: Record<string, [string, string]> = {
  doc: ['chat.input.tools.file_type.document', 'Word'],
  docx: ['chat.input.tools.file_type.document', 'Word'],
  pdf: ['chat.input.tools.file_type.document', 'PDF'],
  md: ['chat.input.tools.file_type.document', 'Markdown'],
  markdown: ['chat.input.tools.file_type.document', 'Markdown'],
  mdx: ['chat.input.tools.file_type.document', 'Markdown'],
  rtf: ['chat.input.tools.file_type.document', 'RTF'],
  odt: ['chat.input.tools.file_type.document', 'OpenDocument'],
  epub: ['chat.input.tools.file_type.document', 'EPUB'],
  ppt: ['chat.input.tools.file_type.presentation', 'PowerPoint'],
  pptx: ['chat.input.tools.file_type.presentation', 'PowerPoint'],
  odp: ['chat.input.tools.file_type.presentation', 'OpenDocument'],
  xls: ['chat.input.tools.file_type.spreadsheet', 'Excel'],
  xlsx: ['chat.input.tools.file_type.spreadsheet', 'Excel'],
  ods: ['chat.input.tools.file_type.spreadsheet', 'OpenDocument'],
  csv: ['chat.input.tools.file_type.spreadsheet', 'CSV'],
  tsv: ['chat.input.tools.file_type.spreadsheet', 'TSV'],
  html: ['chat.input.tools.file_type.webpage', 'HTML'],
  htm: ['chat.input.tools.file_type.webpage', 'HTML']
}

function getArtifactFileTypeLabel(fileName: string, t: TFunction): string {
  const dot = fileName.lastIndexOf('.')
  const extension = dot > 0 ? fileName.slice(dot + 1).toLowerCase() : ''
  if (!extension) return t('chat.input.tools.file_type.file')

  const format = Object.hasOwn(artifactDocumentFormats, extension) ? artifactDocumentFormats[extension] : undefined
  if (format) return t(format[0], { format: format[1] })
  if (archiveExts.some((ext) => ext === `.${extension}`)) return t('chat.input.tools.file_type.archive')

  const type = getFileTypeByExt(extension)
  if (type === 'image') return t('files.image')
  if (type === 'audio') return t('files.audio')
  if (type === 'video') return t('files.video')
  return t('chat.input.tools.file_type.extension', { format: extension.toUpperCase() })
}

function ReportArtifactFileCard({ artifact }: { artifact: ReportArtifactView }) {
  const { t } = useTranslation()
  const actions = useOptionalMessageListActions()
  const openArtifactFile = actions?.openArtifactFile
  const copyText = actions?.copyText
  const notifyError = actions?.notifyError
  const resolvePath = actions?.resolvePath
  const displayPath = useMemo(() => normalizeInlineFilePath(artifact.path), [artifact.path])
  const unresolvedTargetPath = useMemo(() => resolveInlineFilePath(artifact.path), [artifact.path])
  const targetPath = useMemo(
    () => resolvePath?.(unresolvedTargetPath) ?? unresolvedTargetPath,
    [resolvePath, unresolvedTargetPath]
  )
  const fileName = useMemo(() => getArtifactFileName(displayPath), [displayPath])
  const [popupMenuOpen, setPopupMenuOpen] = useState(false)
  const [contextMenuOpen, setContextMenuOpen] = useState(false)
  const hasAbsoluteTargetPath = AbsoluteFilePathSchema.safeParse(targetPath).success
  const { data, error, targets, openTarget } = useExternalOpenTargets(targetPath, 'file', {
    enabled: hasAbsoluteTargetPath && (popupMenuOpen || contextMenuOpen)
  })
  const hasOpenActions = Boolean(openArtifactFile || hasAbsoluteTargetPath)

  // A reported `.miniapp` deliverable gets the SAME actions an attachment card
  // mounts (issue #21646, stage 3, AC7): the session identity comes from the
  // message list's topic — on an agent session that is the `agent-session:<id>`
  // form previews and tokens are bound to — never from the tool arguments,
  // which are model output. The handle is a real FileHandle; main re-proves it
  // against the session's artifact token before anything opens.
  const topicId = useOptionalMessageListTopicId()
  const isMiniAppPackage = fileName.toLowerCase().endsWith('.miniapp')
  const miniAppHandle = useMemo(
    () =>
      isMiniAppPackage && hasAbsoluteTargetPath ? createFilePathHandle(AbsoluteFilePathSchema.parse(targetPath)) : null,
    [isMiniAppPackage, hasAbsoluteTargetPath, targetPath]
  )

  const handlePreview = useCallback(() => {
    if (!openArtifactFile) return
    Promise.resolve(openArtifactFile(targetPath)).catch(() => {
      notifyError?.(t('chat.input.tools.open_file_error', { path: targetPath }))
    })
  }, [notifyError, openArtifactFile, t, targetPath])

  const handleCopyPath = useCallback(() => {
    if (!copyText) return
    Promise.resolve(copyText(displayPath, { successMessage: t('common.copied') })).catch(() => {
      notifyError?.(t('message.copy.failed'))
    })
  }, [copyText, displayPath, notifyError, t])

  const handleOpenTarget = useCallback(
    (target: ExternalOpenTarget) => {
      void openTarget(target).catch(() => {
        notifyError?.(t('chat.input.tools.open_file_error', { path: targetPath }))
      })
    },
    [notifyError, openTarget, t, targetPath]
  )

  const handleReveal = useCallback(async () => {
    try {
      await ipcApi.request('file.show_in_folder', createFilePathHandle(AbsoluteFilePathSchema.parse(targetPath)))
    } catch {
      notifyError?.(t('chat.input.tools.open_file_error', { path: targetPath }))
    }
  }, [notifyError, t, targetPath])

  const contextMenuItems = useMemo<readonly CommandContextMenuExtraItem[]>(() => {
    const items: CommandContextMenuExtraItem[] = []
    if (openArtifactFile) {
      items.push({
        type: 'item',
        id: 'artifact.preview',
        label: t('common.preview'),
        onSelect: handlePreview
      })
    }
    if (hasAbsoluteTargetPath) {
      items.push({
        type: 'item',
        id: 'artifact.open-target.file_manager',
        label: getOpenTargetLabel(FILE_MANAGER_TARGET, t),
        icon: <OpenTargetIcon target={FILE_MANAGER_TARGET} />,
        onSelect: handleReveal
      })
    }
    if (hasAbsoluteTargetPath && targets.length === 0 && !data && !error) {
      items.push({
        type: 'item',
        id: 'artifact.open-target.loading',
        label: t('common.loading'),
        enabled: false,
        onSelect: () => undefined
      })
    }
    for (const target of targets) {
      if (target.kind === 'file_manager') continue
      items.push({
        type: 'item',
        id: `artifact.open-target.${target.id}`,
        label: getOpenTargetLabel(target, t),
        icon: <OpenTargetIcon target={target} />,
        badge: getOpenTargetBadge(target, t),
        onSelect: () => handleOpenTarget(target)
      })
    }
    if (copyText) {
      if (items.length > 0) items.push({ type: 'separator' })
      items.push({
        type: 'item',
        id: 'artifact.copy-path',
        label: t('common.copy'),
        onSelect: handleCopyPath
      })
    }
    return items
  }, [
    copyText,
    data,
    error,
    handleCopyPath,
    handleOpenTarget,
    handlePreview,
    handleReveal,
    hasAbsoluteTargetPath,
    openArtifactFile,
    t,
    targets
  ])

  const card = (
    <div className="group/artifact flex w-full min-w-0 items-center overflow-hidden rounded-lg border-[0.5px] border-border bg-background-subtle transition-colors hover:bg-accent">
      <button
        type="button"
        aria-disabled={!openArtifactFile}
        onClick={openArtifactFile ? handlePreview : undefined}
        title={displayPath}
        aria-label={`${t('common.preview')} ${fileName}`}
        className="group/preview flex min-h-12 min-w-0 flex-1 cursor-pointer items-center gap-2.5 border-0 bg-transparent px-2.5 py-2 text-left aria-disabled:cursor-default">
        <span className="flex size-8 shrink-0 items-center justify-center rounded-md bg-background">
          <FileIcon path={displayPath} className="text-[20px]" />
        </span>
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="truncate font-medium text-[13px] text-foreground leading-5">{fileName}</span>
          <span aria-hidden className="grid min-w-0 text-muted-foreground text-xs leading-4">
            <span
              className={
                openArtifactFile
                  ? 'col-start-1 row-start-1 truncate group-hover/preview:invisible group-focus-visible/preview:invisible'
                  : 'col-start-1 row-start-1 truncate'
              }>
              {getArtifactFileTypeLabel(fileName, t)}
            </span>
            {openArtifactFile && (
              <span className="invisible col-start-1 row-start-1 truncate group-hover/preview:visible group-focus-visible/preview:visible">
                {t('chat.input.tools.open_preview')}
              </span>
            )}
          </span>
        </span>
      </button>
      {hasOpenActions && (
        <CommandPopupMenu
          location="webcontents.context"
          extraItems={contextMenuItems}
          onOpenChange={setPopupMenuOpen}
          align="end"
          side="bottom"
          sideOffset={6}
          contentClassName="min-w-44">
          <Button
            type="button"
            variant="outline"
            aria-label={`${t('chat.input.tools.open_with')} ${fileName}`}
            onClick={(event: MouseEvent<HTMLButtonElement>) => {
              event.stopPropagation()
            }}
            className="mr-2 rounded-lg data-[state=open]:bg-accent">
            {t('chat.input.tools.open_with')}
            <ChevronDown className="text-muted-foreground" size={14} />
          </Button>
        </CommandPopupMenu>
      )}
    </div>
  )

  const cardWithMiniAppActions = (
    <div className="flex w-full min-w-0 flex-col">
      {card}
      {miniAppHandle && topicId && <MiniAppArtifactActions handle={miniAppHandle} topicId={topicId} />}
    </div>
  )

  if (contextMenuItems.length === 0) {
    return cardWithMiniAppActions
  }

  return (
    <CommandContextMenu location="webcontents.context" extraItems={contextMenuItems} onOpenChange={setContextMenuOpen}>
      {cardWithMiniAppActions}
    </CommandContextMenu>
  )
}

const COLLAPSED_ARTIFACT_LIMIT = 3

/**
 * Message-level footer for `report_artifacts` declarations. The tool call itself is hidden from the
 * inline tool stream; this card is appended after the complete message content so deliverables stay
 * visually anchored to the final answer instead of the tool-call position.
 */
export function MessageReportArtifacts({
  toolResponses,
  changedPaths = []
}: {
  toolResponses: readonly ReportArtifactsToolResponse[]
  changedPaths?: readonly string[]
}) {
  const { t } = useTranslation()
  const outputs = useMemo(() => getReportArtifactsViewModel(toolResponses), [toolResponses])
  const reportedPaths = new Set(outputs?.artifacts.map((file) => file.path))
  const changedFiles = changedPaths.filter((path) => !reportedPaths.has(path)).map((path) => ({ path }))
  return (
    <>
      {outputs && <MessageFileCards files={outputs.artifacts} label={t('chat.profile_pane.tabs.outputs')} />}
      {changedFiles.length > 0 && <MessageFileCards files={changedFiles} label={t('chat.artifacts.file_changes')} />}
    </>
  )
}

function MessageFileCards({ files, label }: { files: readonly ReportArtifactView[]; label: string }) {
  const { t } = useTranslation()
  const [expanded, setExpanded] = useState(false)
  const listId = useId()
  const labelId = useId()
  const hiddenCount = files.length - COLLAPSED_ARTIFACT_LIMIT
  const visibleFiles = expanded ? files : files.slice(0, COLLAPSED_ARTIFACT_LIMIT)

  return (
    <section aria-labelledby={labelId} className="my-1 flex w-full flex-col gap-1.5">
      <p id={labelId} className="font-medium text-muted-foreground">
        {label}
      </p>
      <div id={listId} className="flex min-w-0 flex-col gap-1.5">
        {visibleFiles.map((artifact) => (
          <ReportArtifactFileCard key={artifact.path} artifact={artifact} />
        ))}
      </div>
      {hiddenCount > 0 && (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          aria-expanded={expanded}
          aria-controls={listId}
          className="self-start text-muted-foreground"
          onClick={() => setExpanded((value) => !value)}>
          <ChevronDown aria-hidden className={expanded ? 'rotate-180' : undefined} />
          {expanded ? t('common.collapse') : t('chat.artifacts.show_remaining', { count: hiddenCount })}
        </Button>
      )}
    </section>
  )
}
