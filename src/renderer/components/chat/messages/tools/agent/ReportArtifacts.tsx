import { getToolName, isToolUIPart } from 'ai'
import type { TFunction } from 'i18next'
import { ChevronDown } from 'lucide-react'
import { type MouseEvent, useCallback, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { extractCanonicalWrittenPaths } from '@cherrystudio/agent-runtime/tools'
import type { DiffFileSummary, DiffReviewTarget } from '@cherrystudio/protocol/ui/diff'
import { Button } from '@cherrystudio/ui'
import { CommandContextMenu, type MenuAction, CommandPopupMenu } from '@renderer/components/command'
import { getOpenTargetBadge, getOpenTargetLabel, OpenTargetIcon } from '@renderer/components/OpenTarget'
import { useExternalOpenTargets } from '@renderer/hooks/useExternalOpenTargets'
import { ipcApi } from '@renderer/ipc'
import { normalizeInlineFilePath, resolveInlineFilePath } from '@renderer/utils/filePath'
import { REPORT_ARTIFACTS_TOOL_NAME, reportArtifactsInputSchema } from '@shared/ai/builtinTools'
import {
  CHERRY_CUSTOM_TOOL_TYPE,
  CHERRY_MCP_SERVER,
  isFileMutationToolName,
  LEGACY_CHERRY_MCP_SERVER,
  matchesCherryServer,
  stripCherryBuiltinPrefixes
} from '@shared/ai/tools/cherryToolIdentity'
import type { CherryMessagePart } from '@shared/data/types/message'
import { fileErrorCodes } from '@shared/ipc/errors/file'
import { IpcError } from '@shared/ipc/errors/IpcError'
import type { ExternalOpenTarget } from '@shared/types/externalApp'
import { AbsoluteFilePathSchema } from '@shared/types/file'
import { archiveExts, createFilePathHandle, getFileTypeByExt } from '@shared/utils/file'

import MiniAppArtifactActions from '../../frame/MiniAppArtifactActions'
import { useOptionalMessageListActions, useOptionalMessageListTopicId } from '../../MessageListProvider'
import { useMessageTurnDiff, useOptionalMessageListActions } from '../../MessageListProvider'
import { projectToolCall } from '../model/projectToolCall'
import type { ToolCallView } from '../model/toolCallView'
import {
  DiffStatsText,
  MessageFileCard,
  MessageFileCardSection,
  TurnDiffFileCardSection,
  TurnDiffReviewButton
} from '../shared/MessageFileCard'

const FILE_MANAGER_TARGET = { id: 'file_manager', kind: 'file_manager' } satisfies ExternalOpenTarget

function isMissingOpenTargetError(error: unknown): boolean {
  return (
    error instanceof IpcError &&
    error.code === fileErrorCodes.OPEN_TARGET_UNAVAILABLE &&
    typeof error.data === 'object' &&
    error.data !== null &&
    'reason' in error.data &&
    error.data.reason === 'missing'
  )
}

export type ReportArtifactsToolResponse = ToolCallView

interface ReportArtifactView {
  path: string
  description?: string
}

interface ReportArtifactsViewModel {
  artifacts: ReportArtifactView[]
  summary?: string
}

export function isReportArtifactsToolResponse(view: ToolCallView): boolean {
  if (view.canonical?.kind === 'custom' && view.canonical.customType === CHERRY_CUSTOM_TOOL_TYPE.REPORT_ARTIFACTS) {
    return true
  }
  const { wireName, mcp } = view.identity
  if (
    mcp &&
    !matchesCherryServer(mcp.serverId, CHERRY_MCP_SERVER.FILES, [LEGACY_CHERRY_MCP_SERVER.CHERRY_TOOLS]) &&
    !matchesCherryServer(mcp.serverName, CHERRY_MCP_SERVER.FILES, [LEGACY_CHERRY_MCP_SERVER.CHERRY_TOOLS])
  ) {
    return false
  }
  return (
    stripCherryBuiltinPrefixes(wireName) === REPORT_ARTIFACTS_TOOL_NAME ||
    wireName.endsWith(`__${REPORT_ARTIFACTS_TOOL_NAME}`)
  )
}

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

    const canonical = projectToolCall(part, '__report_artifacts__')?.canonical
    if (canonical) {
      for (const written of extractCanonicalWrittenPaths(canonical)) addPath(written)
      continue
    }

    if (isFileMutationToolName(toolName) && isLocalClaudeToolPart(part) && isRecord(input)) {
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

export function getReportArtifactsViewModel(toolCalls: readonly ToolCallView[]): ReportArtifactsViewModel | null {
  const artifactByPath = new Map<string, ReportArtifactView>()
  let summary: string | undefined

  for (const view of toolCalls) {
    if (!isReportArtifactsToolResponse(view) || view.execution.phase !== 'done') continue

    const parsed = reportArtifactsInputSchema.safeParse(view.input)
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

interface ArtifactDiffEntry {
  turnId: string
  file: DiffFileSummary
  onReview: (target: DiffReviewTarget) => void
}

function normalizeComparablePath(raw: string): string {
  return normalizeInlineFilePath(raw).replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '')
}

function matchTurnDiffFile(
  artifactPath: string,
  resolvedTargetPath: string,
  diffFiles: readonly DiffFileSummary[]
): DiffFileSummary | undefined {
  const candidates = [normalizeComparablePath(artifactPath), normalizeComparablePath(resolvedTargetPath)].filter(
    Boolean
  )
  let best: DiffFileSummary | undefined
  let bestLength = -1

  for (const file of diffFiles) {
    const normalizedDiff = normalizeComparablePath(file.path)
    if (!normalizedDiff) continue
    for (const candidate of candidates) {
      const matches =
        candidate === normalizedDiff ||
        candidate.endsWith(`/${normalizedDiff}`) ||
        normalizedDiff.endsWith(`/${candidate}`)
      if (matches && normalizedDiff.length > bestLength) {
        best = file
        bestLength = normalizedDiff.length
      }
    }
  }

  return best
}

function ReportArtifactFileCard({
  artifact,
  diffEntry
}: {
  artifact: ReportArtifactView
  diffEntry?: ArtifactDiffEntry
}) {
  const { t } = useTranslation()
  const actions = useOptionalMessageListActions('tool')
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
    } catch (error) {
      const messageKey = isMissingOpenTargetError(error)
        ? 'chat.input.tools.file_not_found'
        : 'chat.input.tools.open_file_error'
      notifyError?.(t(messageKey, { path: targetPath }))
    }
  }, [notifyError, t, targetPath])

  const contextMenuItems = useMemo<readonly MenuAction[]>(() => {
    const items: MenuAction[] = []
    if (openArtifactFile) {
      items.push({
        type: 'command',
        id: 'artifact.preview',
        label: t('common.preview'),
        run: handlePreview
      })
    }
    if (hasAbsoluteTargetPath) {
      items.push({
        type: 'command',
        id: 'artifact.open-target.file_manager',
        label: getOpenTargetLabel(FILE_MANAGER_TARGET, t),
        icon: <OpenTargetIcon target={FILE_MANAGER_TARGET} />,
        run: handleReveal
      })
    }
    if (hasAbsoluteTargetPath && targets.length === 0 && !data && !error) {
      items.push({
        type: 'command',
        id: 'artifact.open-target.loading',
        label: t('common.loading'),
        enabled: false,
        run: () => undefined
      })
    }
    for (const target of targets) {
      if (target.kind === 'file_manager') continue
      items.push({
        type: 'command',
        id: `artifact.open-target.${target.id}`,
        label: getOpenTargetLabel(target, t),
        icon: <OpenTargetIcon target={target} />,
        badge: getOpenTargetBadge(target, t),
        run: () => handleOpenTarget(target)
      })
    }
    if (copyText) {
      if (items.length > 0) items.push({ type: 'separator' })
      items.push({
        type: 'command',
        id: 'artifact.copy-path',
        label: t('common.copy'),
        run: handleCopyPath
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

  const trailing =
    diffEntry || hasOpenActions ? (
      <div className="flex shrink-0 items-center gap-1.5">
        {diffEntry ? (
          <button
            type="button"
            title={t('agent.diff.open_in_panel')}
            aria-label={`${t('agent.diff.turn_bar.review')} ${fileName}`}
            onClick={(event: MouseEvent<HTMLButtonElement>) => {
              event.stopPropagation()
              diffEntry.onReview({ kind: 'turn', turnId: diffEntry.turnId, filePath: diffEntry.file.path })
            }}
            className="inline-flex shrink-0 cursor-pointer items-center rounded-md px-2 py-1 transition-colors hover:bg-background/80">
            <DiffStatsText
              additions={diffEntry.file.additions}
              deletions={diffEntry.file.deletions}
              partial={diffEntry.file.partial}
              binary={diffEntry.file.binary}
            />
          </button>
        ) : null}
        {hasOpenActions ? (
          <CommandPopupMenu
            key={artifact.path}
            location="resource.context"
            contributions={contextMenuItems}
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
        ) : null}
      </div>
    ) : null

  const card = (
    <MessageFileCard
      path={displayPath}
      fileName={fileName}
      title={displayPath}
      ariaLabel={`${t('common.preview')} ${fileName}`}
      subtitle={getArtifactFileTypeLabel(fileName, t)}
      hoverSubtitle={openArtifactFile ? t('chat.input.tools.open_preview') : undefined}
      onPrimaryClick={openArtifactFile ? handlePreview : undefined}
      trailing={trailing}
    />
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
    <CommandContextMenu
      key={artifact.path}
      location="resource.context"
      contributions={contextMenuItems}
      onOpenChange={setContextMenuOpen}>
      {cardWithMiniAppActions}
    </CommandContextMenu>
  )
}

/**
 * Composable message-level footer for `report_artifacts` deliverables and turn-level file diffs.
 * Overlapping files merge their diff trigger onto the output card instead of duplicating rows;
 * non-overlapping diffs render beneath with the same card primitives.
 */
export function MessageReportArtifacts({
  messageId,
  toolResponses,
  changedPaths = []
}: {
  messageId?: string
  toolResponses: readonly ToolCallView[]
  changedPaths?: readonly string[]
}) {
  const { t } = useTranslation()
  const actions = useOptionalMessageListActions('tool')
  const openDiffReview = actions?.openDiffReview
  const resolvePath = actions?.resolvePath
  const turnDiff = useMessageTurnDiff(messageId)
  const outputs = useMemo(() => getReportArtifactsViewModel(toolResponses), [toolResponses])
  const reportedPaths = useMemo(() => new Set(outputs?.artifacts.map((file) => file.path)), [outputs])

  const { matchedDiffByArtifactPath, remainingDiffFiles, remainingTotals } = useMemo(() => {
    if (!turnDiff || !openDiffReview) {
      return {
        matchedDiffByArtifactPath: new Map<string, DiffFileSummary>(),
        remainingDiffFiles: [] as DiffFileSummary[],
        remainingTotals: { additions: 0, deletions: 0, partial: false }
      }
    }

    const matchedByArtifact = new Map<string, DiffFileSummary>()
    const matchedPaths = new Set<string>()
    for (const artifact of outputs?.artifacts ?? []) {
      const unresolvedTarget = resolveInlineFilePath(artifact.path)
      const resolvedTarget = resolvePath?.(unresolvedTarget) ?? unresolvedTarget
      const matched = matchTurnDiffFile(artifact.path, resolvedTarget, turnDiff.files)
      if (matched) {
        matchedByArtifact.set(artifact.path, matched)
        matchedPaths.add(matched.path)
      }
    }

    const remaining = turnDiff.files.filter((file) => !matchedPaths.has(file.path))
    if (remaining.length === turnDiff.files.length) {
      return {
        matchedDiffByArtifactPath: matchedByArtifact,
        remainingDiffFiles: remaining,
        remainingTotals: {
          additions: turnDiff.totalAdditions,
          deletions: turnDiff.totalDeletions,
          partial: turnDiff.partial
        }
      }
    }

    let additions = 0
    let deletions = 0
    let partial = false
    for (const file of remaining) {
      additions += file.additions
      deletions += file.deletions
      partial ||= Boolean(file.partial)
    }
    return {
      matchedDiffByArtifactPath: matchedByArtifact,
      remainingDiffFiles: remaining,
      remainingTotals: { additions, deletions, partial }
    }
  }, [openDiffReview, outputs, resolvePath, turnDiff])

  // When host diff review is active, TurnDiffFileCardSection owns the per-turn file-change summary.
  const changedFiles = openDiffReview
    ? []
    : changedPaths.filter((path) => !reportedPaths.has(path)).map((path) => ({ path }))

  const allDiffsMergedIntoOutputs = Boolean(
    outputs && turnDiff && openDiffReview && turnDiff.files.length > 0 && remainingDiffFiles.length === 0
  )

  return (
    <>
      {outputs ? (
        <MessageFileCardSection
          testId={allDiffsMergedIntoOutputs && turnDiff ? `agent-turn-diff-bar-${turnDiff.turnId}` : undefined}
          label={t('chat.profile_pane.tabs.outputs')}
          headerMeta={
            allDiffsMergedIntoOutputs &&
            turnDiff &&
            (!turnDiff.partial || turnDiff.totalAdditions > 0 || turnDiff.totalDeletions > 0) ? (
              <DiffStatsText
                additions={turnDiff.totalAdditions}
                deletions={turnDiff.totalDeletions}
                title={t('agent.diff.cumulative')}
                className="text-[11px]"
              />
            ) : null
          }
          headerAction={
            allDiffsMergedIntoOutputs && turnDiff && openDiffReview ? (
              <TurnDiffReviewButton turnId={turnDiff.turnId} onReview={openDiffReview} />
            ) : null
          }
          items={outputs.artifacts}
          renderItem={(artifact) => {
            const matchedDiff = matchedDiffByArtifactPath.get(artifact.path)
            return (
              <ReportArtifactFileCard
                key={artifact.path}
                artifact={artifact}
                diffEntry={
                  matchedDiff && turnDiff && openDiffReview
                    ? { turnId: turnDiff.turnId, file: matchedDiff, onReview: openDiffReview }
                    : undefined
                }
              />
            )
          }}
        />
      ) : null}
      {turnDiff && openDiffReview && remainingDiffFiles.length > 0 ? (
        <TurnDiffFileCardSection
          turnId={turnDiff.turnId}
          files={remainingDiffFiles}
          partial={remainingTotals.partial}
          totalAdditions={remainingTotals.additions}
          totalDeletions={remainingTotals.deletions}
          onReview={openDiffReview}
        />
      ) : null}
      {changedFiles.length > 0 ? (
        <MessageFileCardSection
          label={t('chat.artifacts.file_changes')}
          items={changedFiles}
          renderItem={(artifact) => <ReportArtifactFileCard key={artifact.path} artifact={artifact} />}
        />
      ) : null}
    </>
  )
}
