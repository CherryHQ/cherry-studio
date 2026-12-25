import { Copy, FileText, Save } from 'lucide-react'
import { createContext, memo, type ReactNode, use, useCallback, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import useSWR from 'swr'

import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuItemContent,
  ContextMenuSeparator,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
  ContextMenuTrigger,
  Tooltip
} from '@cherrystudio/ui'
import { useOptionalOpenFilePreviewTab } from '@renderer/components/FilePreview'
import { FileIcon } from '@renderer/components/icons/FileIcon'
import { getOpenTargetBadge, getOpenTargetLabel, OpenTargetIcon } from '@renderer/components/OpenTarget'
import { useExternalOpenTargets } from '@renderer/hooks/useExternalOpenTargets'
import { ipcApi } from '@renderer/ipc'
import type { FileLocation } from '@renderer/types/fileLocation'
import { readTextFile } from '@renderer/utils/file'
import { normalizeFilePreviewPath } from '@renderer/utils/filePreview'
import { openFileTarget } from '@renderer/utils/openFileTarget'
import { isMac, isWin } from '@renderer/utils/platform'
import { cn } from '@renderer/utils/style'
import type { ExternalOpenTarget } from '@shared/types/externalApp'
import { AbsoluteFilePathSchema } from '@shared/types/file'
import { createFilePathHandle } from '@shared/utils/file'

import { useOptionalMessageFileActions } from '../../MessageListProvider'
import { TOOL_LINK_CLASS } from './toolActionStyles'

interface FilePathContextValue {
  path: string
  targetPath: string
  location?: FileLocation
  canOpen: boolean
  hasMoreActions: boolean
  open: (e?: React.MouseEvent | React.KeyboardEvent) => Promise<void>
  onKeyDown: (e: React.KeyboardEvent) => void
}

const FilePathContext = createContext<FilePathContextValue | null>(null)

function useFilePathContext(componentName: string): FilePathContextValue {
  const context = use(FilePathContext)
  if (!context) throw new Error(`${componentName} must be used within FilePathAction`)
  return context
}

export function useIsInsideFilePath(): boolean {
  return use(FilePathContext) !== null
}

function FilePathContextMenuContent({ open }: { open: boolean }) {
  const { t } = useTranslation()
  const { targetPath, open: handleOpen } = useFilePathContext('FilePathContextMenuContent')
  const actions = useOptionalMessageFileActions()
  const notifyError = actions?.notifyError
  const { isLoading, targets, openTarget } = useExternalOpenTargets(targetPath, 'file', {
    enabled: open
  })
  const { data: metadata } = useSWR(
    open ? ['file-context-metadata', targetPath] : null,
    ([, path]) => ipcApi.request('file.get_metadata', createFilePathHandle(AbsoluteFilePathSchema.parse(path))),
    { shouldRetryOnError: false }
  )
  const applicationTargets = targets.filter((target) => target.kind !== 'file_manager')
  const revealLabel = isMac
    ? t('chat.input.tools.reveal_in_finder')
    : isWin
      ? t('chat.input.tools.reveal_in_file_explorer')
      : t('chat.input.tools.reveal_in_file_manager')

  const handleCopy = async (content: boolean) => {
    try {
      const text = content ? await readTextFile(targetPath, { detectEncoding: true }) : targetPath
      await navigator.clipboard.writeText(text)
      actions?.notifySuccess?.(t('message.copy.success'))
    } catch {
      notifyError?.(t('message.copy.failed'))
    }
  }

  const handleReveal = async () => {
    try {
      await ipcApi.request('file.show_in_folder', createFilePathHandle(AbsoluteFilePathSchema.parse(targetPath)))
    } catch {
      notifyError?.(t('chat.input.tools.open_file_error', { path: targetPath }))
    }
  }

  const handleSaveAs = async () => {
    try {
      const { content } = await ipcApi.request('file.read', {
        handle: createFilePathHandle(AbsoluteFilePathSchema.parse(targetPath)),
        options: { mode: 'full', encoding: 'binary' }
      })
      const fileName = targetPath.split(/[/\\]/).at(-1) ?? targetPath
      const savedPath = await window.api.file.save(fileName, content)
      if (savedPath) actions?.notifySuccess?.(t('common.saved'))
    } catch {
      notifyError?.(t('common.save_failed'))
    }
  }

  const handleOpenTarget = useCallback(
    (target: ExternalOpenTarget) => {
      void openTarget(target).catch(() => {
        notifyError?.(t('chat.input.tools.open_file_error', { path: targetPath }))
      })
    },
    [notifyError, openTarget, t, targetPath]
  )

  return (
    <ContextMenuContent className="w-56" onClick={(e) => e.stopPropagation()}>
      <ContextMenuItem onSelect={() => void handleOpen()}>
        <ContextMenuItemContent icon={<FileText />}>{t('common.open')}</ContextMenuItemContent>
      </ContextMenuItem>
      <ContextMenuSub>
        <ContextMenuSubTrigger disabled={!isLoading && applicationTargets.length === 0}>
          {t('chat.input.tools.open_with')}
        </ContextMenuSubTrigger>
        <ContextMenuSubContent className="w-56">
          {isLoading && applicationTargets.length === 0 && (
            <ContextMenuItem disabled>{t('common.loading')}</ContextMenuItem>
          )}
          {applicationTargets.map((target) => (
            <ContextMenuItem key={target.id} onSelect={() => handleOpenTarget(target)}>
              <ContextMenuItemContent icon={<OpenTargetIcon target={target} />} badge={getOpenTargetBadge(target, t)}>
                {getOpenTargetLabel(target, t)}
              </ContextMenuItemContent>
            </ContextMenuItem>
          ))}
        </ContextMenuSubContent>
      </ContextMenuSub>
      <ContextMenuItem onSelect={() => void handleReveal()}>
        <ContextMenuItemContent icon={<OpenTargetIcon target={{ id: 'file_manager', kind: 'file_manager' }} />}>
          {revealLabel}
        </ContextMenuItemContent>
      </ContextMenuItem>
      <ContextMenuSeparator />
      <ContextMenuItem onSelect={() => void handleCopy(false)}>
        <ContextMenuItemContent icon={<Copy />}>{t('agent.preview_pane.copy_path')}</ContextMenuItemContent>
      </ContextMenuItem>
      {metadata?.kind === 'file' && (
        <>
          <ContextMenuItem disabled={metadata.type !== 'text'} onSelect={() => void handleCopy(true)}>
            <ContextMenuItemContent icon={<FileText />}>
              {t('chat.input.tools.copy_file_content')}
            </ContextMenuItemContent>
          </ContextMenuItem>
          <ContextMenuSeparator />
          <ContextMenuItem onSelect={() => void handleSaveAs()}>
            <ContextMenuItemContent icon={<Save />}>{t('preview.save_as')}</ContextMenuItemContent>
          </ContextMenuItem>
        </>
      )}
    </ContextMenuContent>
  )
}

export interface FilePathActionProps {
  /** Decoded filesystem path (home-expanded when applicable), without inline location suffixes. */
  path: string
  /** Structured source coordinates (`line`, `column`, `endLine`). */
  location?: FileLocation
  interactive?: boolean
  /** Optional opener injected by surfaces outside `MessageListProvider` (e.g. Markdown links). */
  onOpen?: (path: string, location?: FileLocation) => void | Promise<void>
  children: ReactNode
}

export const FilePathAction = memo(function FilePathAction({
  path,
  location,
  interactive = true,
  onOpen,
  children
}: FilePathActionProps) {
  const { t } = useTranslation()
  const [actionsMenuOpen, setActionsMenuOpen] = useState(false)
  const actions = useOptionalMessageFileActions()
  const resolvePath = actions?.resolvePath
  const targetPath = useMemo(() => resolvePath?.(path) ?? path, [path, resolvePath])
  const openFilePreviewTab = useOptionalOpenFilePreviewTab()
  const openArtifactFile = interactive ? actions?.openArtifactFile : undefined
  const openPath = interactive ? actions?.openPath : undefined
  const isDirectory = interactive ? actions?.isDirectory : undefined
  const customOpen = interactive ? onOpen : undefined
  const notifyError = actions?.notifyError
  const hasAbsoluteTargetPath = AbsoluteFilePathSchema.safeParse(targetPath).success
  const canOpen = Boolean(
    customOpen ||
    openArtifactFile ||
    openPath ||
    (interactive && location && openFilePreviewTab && hasAbsoluteTargetPath)
  )
  const hasMoreActions = canOpen && hasAbsoluteTargetPath

  const handleOpen = useCallback(
    async (e?: React.MouseEvent | React.KeyboardEvent) => {
      if (!canOpen) return
      e?.preventDefault()
      e?.stopPropagation()
      if (customOpen) {
        try {
          await (location ? customOpen(path, location) : customOpen(path))
        } catch {
          // Caller-provided openers own their error reporting.
        }
        return
      }
      // Each action takes the unresolved path and resolves it itself — the pane and `isDirectory`
      // against the workspace, `openPath` in main. `targetPath` is left for the menu and the toast.
      const openSourcePreview =
        location && openFilePreviewTab
          ? () => {
              openFilePreviewTab(normalizeFilePreviewPath(targetPath), undefined, location)
            }
          : undefined
      await openFileTarget(
        path,
        {
          openArtifactFile: openArtifactFile ?? openSourcePreview,
          openPath,
          isDirectory,
          onError: () => notifyError?.(t('chat.input.tools.open_file_error', { path: targetPath }))
        },
        location
      )
    },
    [
      canOpen,
      customOpen,
      isDirectory,
      location,
      notifyError,
      openArtifactFile,
      openFilePreviewTab,
      openPath,
      path,
      t,
      targetPath
    ]
  )

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault()
        void handleOpen(e)
      }
    },
    [handleOpen]
  )

  const contextValue = useMemo<FilePathContextValue>(
    () => ({
      path,
      targetPath,
      location,
      canOpen,
      hasMoreActions,
      open: handleOpen,
      onKeyDown: handleKeyDown
    }),
    [canOpen, handleKeyDown, handleOpen, hasMoreActions, location, path, targetPath]
  )

  return (
    <FilePathContext value={contextValue}>
      <ContextMenu onOpenChange={setActionsMenuOpen}>
        {children}
        {hasMoreActions && <FilePathContextMenuContent open={actionsMenuOpen} />}
      </ContextMenu>
    </FilePathContext>
  )
})

export interface FilePathTriggerProps {
  children: ReactNode
  className?: string
}

export function FilePathTrigger({ children, className }: FilePathTriggerProps) {
  const { targetPath, canOpen, hasMoreActions, open, onKeyDown } = useFilePathContext('FilePathTrigger')

  return (
    <Tooltip asChild content={targetPath} delay={500}>
      <ContextMenuTrigger
        asChild
        disabled={!hasMoreActions}
        onContextMenu={hasMoreActions ? (e) => e.stopPropagation() : undefined}>
        <span
          role={canOpen ? 'link' : undefined}
          tabIndex={canOpen ? 0 : undefined}
          onClick={canOpen ? open : undefined}
          onKeyDown={canOpen ? onKeyDown : undefined}
          className={cn(
            'box-decoration-clone break-all [table_&]:break-normal',
            canOpen ? TOOL_LINK_CLASS : 'cursor-default text-muted-foreground',
            className
          )}>
          {children}
        </span>
      </ContextMenuTrigger>
    </Tooltip>
  )
}

export interface FilePathIconProps {
  path?: string
  className?: string
}

export function FilePathIcon({ path, className }: FilePathIconProps) {
  const context = useFilePathContext('FilePathIcon')

  return (
    <FileIcon
      aria-hidden="true"
      path={path ?? context.path}
      className={cn('mr-1 inline-block align-text-top', className)}
      style={{ fontSize: '1.1em' }}
    />
  )
}

export function FilePathLocation({ className }: { className?: string }) {
  const { location } = useFilePathContext('FilePathLocation')
  if (!location) return null

  return (
    <span className={cn('text-muted-foreground', className)}>
      :{location.line}
      {location.endLine && `-${location.endLine}`}
    </span>
  )
}
