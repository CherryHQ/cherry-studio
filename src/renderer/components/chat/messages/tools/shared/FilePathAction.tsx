import { Copy, FileText, Save } from 'lucide-react'
import { createContext, memo, type ReactNode, type Ref, use, useCallback, useMemo, useState } from 'react'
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
import { fileErrorCodes } from '@shared/ipc/errors/file'
import { IpcError } from '@shared/ipc/errors/IpcError'
import type { ExternalOpenTarget } from '@shared/types/externalApp'
import { AbsoluteFilePathSchema } from '@shared/types/file'
import { createFilePathHandle } from '@shared/utils/file'

import { useOptionalMessageFileActions } from '../../MessageListProvider'
import { TOOL_LINK_CLASS } from './toolActionStyles'

export interface FilePathState {
  path: string
  targetPath: string
  location?: FileLocation
  canOpen: boolean
  hasMoreActions: boolean
  menuOpen: boolean
}

export interface FilePathActions {
  open: (e?: React.MouseEvent | React.KeyboardEvent) => Promise<void>
  onKeyDown: (e: React.KeyboardEvent) => void
  setMenuOpen: (open: boolean) => void
  notifySuccess?: (message: string) => void
  notifyError?: (message: string) => void
}

export interface FilePathContextValue {
  state: FilePathState
  actions: FilePathActions
}

const FilePathContext = createContext<FilePathContextValue | null>(null)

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

function useFilePathContext(componentName: string): FilePathContextValue {
  const context = use(FilePathContext)
  if (!context) throw new Error(`${componentName} must be used within FilePath.Root`)
  return context
}

export function useIsInsideFilePath(): boolean {
  return use(FilePathContext) !== null
}

function FilePathContextMenuContent() {
  const { t } = useTranslation()
  const {
    state: { targetPath, menuOpen },
    actions: { open: handleOpen, notifyError, notifySuccess }
  } = useFilePathContext('FilePath.ContextMenu')
  const { isLoading, targets, openTarget } = useExternalOpenTargets(targetPath, 'file', {
    enabled: menuOpen
  })
  const { data: metadata } = useSWR(
    menuOpen ? ['file-context-metadata', targetPath] : null,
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
      notifySuccess?.(t('message.copy.success'))
    } catch {
      notifyError?.(t('message.copy.failed'))
    }
  }

  const handleReveal = async () => {
    try {
      await ipcApi.request('file.show_in_folder', createFilePathHandle(AbsoluteFilePathSchema.parse(targetPath)))
    } catch (error) {
      const messageKey = isMissingOpenTargetError(error)
        ? 'chat.input.tools.file_not_found'
        : 'chat.input.tools.open_file_error'
      notifyError?.(t(messageKey, { path: targetPath }))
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
      if (savedPath) notifySuccess?.(t('common.saved'))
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

export interface FilePathRootProps {
  /** Decoded filesystem path (home-expanded when applicable), without inline location suffixes. */
  path: string
  /** Structured source coordinates (`line`, `column`, `endLine`). */
  location?: FileLocation
  interactive?: boolean
  /** Optional opener injected by surfaces outside `MessageListProvider` (e.g. Markdown links). */
  onOpen?: (path: string, location?: FileLocation) => void | Promise<void>
  children: ReactNode
}

const FilePathRoot = memo(function FilePathRoot({
  path,
  location,
  interactive = true,
  onOpen,
  children
}: FilePathRootProps) {
  const { t } = useTranslation()
  const [menuOpen, setMenuOpen] = useState(false)
  const fileActions = useOptionalMessageFileActions()
  const resolvePath = fileActions?.resolvePath
  const targetPath = useMemo(() => {
    if (!resolvePath) return path
    try {
      return resolvePath(path)
    } catch {
      return path
    }
  }, [path, resolvePath])
  const openFilePreviewTab = useOptionalOpenFilePreviewTab()
  const openArtifactFile = interactive ? fileActions?.openArtifactFile : undefined
  const openPath = interactive ? fileActions?.openPath : undefined
  const isDirectory = interactive ? fileActions?.isDirectory : undefined
  const customOpen = interactive ? onOpen : undefined
  const notifyError = fileActions?.notifyError
  const notifySuccess = fileActions?.notifySuccess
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
      state: {
        path,
        targetPath,
        location,
        canOpen,
        hasMoreActions,
        menuOpen
      },
      actions: {
        open: handleOpen,
        onKeyDown: handleKeyDown,
        setMenuOpen,
        notifySuccess,
        notifyError
      }
    }),
    [
      canOpen,
      handleKeyDown,
      handleOpen,
      hasMoreActions,
      location,
      menuOpen,
      notifyError,
      notifySuccess,
      path,
      targetPath
    ]
  )

  return (
    <FilePathContext value={contextValue}>
      <ContextMenu onOpenChange={setMenuOpen}>{children}</ContextMenu>
    </FilePathContext>
  )
})

export interface FilePathTriggerProps {
  children: ReactNode
  className?: string
  id?: string
  ref?: Ref<HTMLSpanElement>
}

function FilePathTrigger({ children, className, id, ref }: FilePathTriggerProps) {
  const {
    state: { targetPath, canOpen, hasMoreActions },
    actions: { open, onKeyDown }
  } = useFilePathContext('FilePath.Trigger')

  return (
    <Tooltip asChild content={targetPath} delay={500}>
      <ContextMenuTrigger
        asChild
        disabled={!hasMoreActions}
        onContextMenu={hasMoreActions ? (e) => e.stopPropagation() : undefined}>
        <span
          ref={ref}
          id={id}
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

function FilePathIcon({ path, className }: FilePathIconProps) {
  const { state } = useFilePathContext('FilePath.Icon')

  return (
    <FileIcon
      aria-hidden="true"
      path={path ?? state.path}
      className={cn('mr-1 inline-block align-text-top', className)}
      style={{ fontSize: '1.1em' }}
    />
  )
}

function FilePathLocation({ className }: { className?: string }) {
  const {
    state: { location }
  } = useFilePathContext('FilePath.Location')
  if (!location) return null

  return (
    <span className={cn('text-muted-foreground', className)}>
      :{location.line}
      {location.endLine && `-${location.endLine}`}
    </span>
  )
}

function FilePathContextMenu() {
  const {
    state: { hasMoreActions }
  } = useFilePathContext('FilePath.ContextMenu')
  if (!hasMoreActions) return null

  return <FilePathContextMenuContent />
}

export const FilePath = {
  Root: FilePathRoot,
  Trigger: FilePathTrigger,
  Icon: FilePathIcon,
  Location: FilePathLocation,
  ContextMenu: FilePathContextMenu
} as const
