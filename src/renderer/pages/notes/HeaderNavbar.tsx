import { t } from 'i18next'
import { Check, ChevronRight, MoreHorizontal, PanelLeftClose, PanelRightClose, Star } from 'lucide-react'
import { Fragment, useCallback, useEffect, useRef, useState } from 'react'

import {
  Breadcrumb,
  BreadcrumbItem,
  BreadcrumbList,
  BreadcrumbSeparator,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuPortal,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
  Input,
  RowFlex,
  Tooltip
} from '@cherrystudio/ui'
import { cn } from '@cherrystudio/ui/lib/utils'
import { loggerService } from '@logger'
import { NavbarCenter, NavbarHeader, NavbarRight } from '@renderer/components/Navbar'
import BaseNavbarIcon from '@renderer/components/NavbarIcon'
import ContentPopup from '@renderer/components/popups/ContentPopup'
import { useCommandHandler, useResolvedCommand } from '@renderer/hooks/command'
import { useIsActiveTab } from '@renderer/hooks/tab'
import { useActiveNode } from '@renderer/hooks/useNotesQuery'
import { useNotesSettings } from '@renderer/hooks/useNotesSettings'
import { useShowWorkspace } from '@renderer/hooks/useShowWorkspace'
import { ipcApi } from '@renderer/ipc'
import { blockNotesActionsDuringMigration } from '@renderer/services/notesMigrationGuard'
import { findNode } from '@renderer/services/NotesTreeService'
import { toast } from '@renderer/services/toast'
import type { NotesTreeNode, RenameNote } from '@renderer/types/note'

import type { MenuItem as NotesMenuItem } from './MenuConfig'
import { menuItems } from './MenuConfig'

const logger = loggerService.withContext('HeaderNavbar')

interface HeaderNavbarProps {
  notesTree: NotesTreeNode[]
  activeFilePath?: string
  getCurrentNoteContent?: () => string
  onToggleStar?: (nodeId: string) => void
  onExpandPath?: (treePath: string) => void
  onRenameNode?: RenameNote
}

const HeaderNavbar = ({
  notesTree,
  activeFilePath,
  getCurrentNoteContent,
  onToggleStar,
  onExpandPath,
  onRenameNode
}: HeaderNavbarProps) => {
  const { showWorkspace, toggleShowWorkspace } = useShowWorkspace()
  const { activeNode } = useActiveNode(notesTree, activeFilePath)
  const [breadcrumbItems, setBreadcrumbItems] = useState<
    Array<{ key: string; title: string; treePath: string; isFolder: boolean }>
  >([])
  const [titleValue, setTitleValue] = useState('')
  const [menuOpen, setMenuOpen] = useState(false)
  const cancelTitleEditRef = useRef(false)
  const { settings, updateSettings } = useNotesSettings()
  const isActiveTab = useIsActiveTab()
  const printCommand = useResolvedCommand('app.print')
  const canShowStarButton = activeNode?.type === 'file' && onToggleStar

  const handleToggleShowWorkspace = useCallback(() => {
    toggleShowWorkspace()
  }, [toggleShowWorkspace])

  const handleToggleStarred = useCallback(() => {
    if (activeNode && onToggleStar) {
      onToggleStar(activeNode.id)
    }
  }, [activeNode, onToggleStar])

  const handleCopyContent = useCallback(async () => {
    try {
      const content = getCurrentNoteContent?.()
      if (content) {
        await navigator.clipboard.writeText(content)
        toast.success(t('common.copied'))
      } else {
        toast.warning(t('notes.no_content_to_copy'))
      }
    } catch (error) {
      logger.error('Failed to copy content:', error as Error)
      toast.error(t('common.copy_failed'))
    }
  }, [getCurrentNoteContent])

  const handleExportToWord = useCallback(async () => {
    if (blockNotesActionsDuringMigration(t)) {
      return
    }
    try {
      const content = getCurrentNoteContent?.()
      if (!content) {
        toast.warning(t('notes.no_content_to_export'))
        return
      }
      if (!activeNode) {
        toast.warning(t('notes.no_note_selected'))
        return
      }
      const fileName = activeNode.name.replace('.md', '')
      await ipcApi.request('export.word.from_markdown', { markdown: content, fileName })
    } catch (error) {
      logger.error('Failed to export to Word:', error as Error)
      toast.error(t('notes.export_to_word_failed'))
    }
  }, [getCurrentNoteContent, activeNode])

  const getPrintableDocumentPayload = useCallback(() => {
    const content = getCurrentNoteContent?.()
    if (!content) {
      toast.warning(t('notes.no_content_to_export'))
      return null
    }
    if (!activeNode) {
      toast.warning(t('notes.no_note_selected'))
      return null
    }
    return {
      title: activeNode.name.replace('.md', ''),
      markdown: content,
      sourcePath: activeNode.externalPath
    }
  }, [activeNode, getCurrentNoteContent])

  const handleExportToPdf = useCallback(async () => {
    if (blockNotesActionsDuringMigration(t)) {
      return
    }
    const payload = getPrintableDocumentPayload()
    if (!payload) return

    try {
      const saved = await ipcApi.request('print.export_pdf', payload)
      if (saved) {
        toast.success(t('notes.export_to_pdf_success'))
      }
    } catch (error) {
      logger.error('Failed to export note to PDF:', error as Error)
      toast.error(t('notes.export_to_pdf_failed'))
    }
  }, [getPrintableDocumentPayload])

  const handlePrint = useCallback(async () => {
    if (blockNotesActionsDuringMigration(t)) {
      return
    }
    const payload = getPrintableDocumentPayload()
    if (!payload) return

    try {
      await ipcApi.request('print.print', payload)
    } catch (error) {
      logger.error('Failed to print note:', error as Error)
      toast.error(t('notes.print_failed'))
    }
  }, [getPrintableDocumentPayload])

  useCommandHandler('app.print', handlePrint, { enabled: isActiveTab && activeNode?.type === 'file' })

  const handleShowSettings = useCallback(async () => {
    try {
      const { default: NotesSettings } = await import('./NotesSettings')
      void ContentPopup.show({
        title: t('notes.settings.title'),
        content: <NotesSettings />,
        width: 600,
        styles: { body: { padding: 0, maxHeight: 'calc(100vh - 8rem)', display: 'flex', flexDirection: 'column' } }
      })
    } catch (error) {
      logger.error('Failed to load notes settings:', error as Error)
      toast.error(t('common.error'))
    }
  }, [])

  const handleBreadcrumbClick = useCallback(
    (item: { treePath: string; isFolder: boolean }) => {
      if (item.isFolder && onExpandPath) {
        onExpandPath(item.treePath)
      }
    },
    [onExpandPath]
  )

  const handleTitleChange = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    setTitleValue(e.target.value)
  }, [])

  const handleTitleBlur = useCallback(async () => {
    const cancelled = cancelTitleEditRef.current
    cancelTitleEditRef.current = false

    if (!activeNode) return
    const originalTitle = activeNode.name.replace('.md', '')
    const nextTitle = titleValue.trim()
    if (!cancelled && nextTitle && nextTitle !== originalTitle) {
      await onRenameNode?.(activeNode.id, nextTitle)
    } else {
      setTitleValue(originalTitle)
    }
  }, [activeNode, titleValue, onRenameNode])

  const handleTitleKeyDown = useCallback((e: React.KeyboardEvent<HTMLInputElement>) => {
    // Some browsers only identify IME keydowns by key code 229.
    // oxlint-disable-next-line no-deprecated
    if (e.nativeEvent.isComposing || e.keyCode === 229) return
    if (e.key !== 'Enter' && e.key !== 'Escape') return

    e.preventDefault()
    cancelTitleEditRef.current = e.key === 'Escape'
    e.currentTarget.blur()
  }, [])

  const renderMenuItem = (item: NotesMenuItem) => {
    if (item.type === 'divider') {
      return <DropdownMenuSeparator key={item.key} />
    }

    if (item.type === 'component') {
      return <div key={item.key}>{item.component?.(settings, updateSettings)}</div>
    }

    const IconComponent = item.icon

    if (item.children) {
      return (
        <DropdownMenuSub key={item.key}>
          <DropdownMenuSubTrigger>
            {IconComponent && <IconComponent />}
            <span>{t(item.labelKey)}</span>
          </DropdownMenuSubTrigger>
          <DropdownMenuPortal>
            <DropdownMenuSubContent>{item.children.map(renderMenuItem)}</DropdownMenuSubContent>
          </DropdownMenuPortal>
        </DropdownMenuSub>
      )
    }

    const isActive = item.isActive?.(settings)

    return (
      <DropdownMenuItem
        key={item.key}
        onSelect={() => {
          if (item.copyAction) {
            void handleCopyContent()
          } else if (item.exportToWordAction) {
            void handleExportToWord()
          } else if (item.exportToPdfAction) {
            void handleExportToPdf()
          } else if (item.printAction) {
            void handlePrint()
          } else if (item.showSettingsPopup) {
            void handleShowSettings()
          } else if (item.action) {
            item.action(settings, updateSettings)
          }
          setMenuOpen(false)
        }}>
        {IconComponent && <IconComponent />}
        <span className="min-w-0 flex-1 truncate">{t(item.labelKey)}</span>
        {item.printAction && printCommand.shortcutLabel ? (
          <DropdownMenuShortcut>{printCommand.shortcutLabel}</DropdownMenuShortcut>
        ) : isActive ? (
          <Check className="ms-auto size-3.5 shrink-0" aria-hidden />
        ) : null}
      </DropdownMenuItem>
    )
  }

  // 同步标题值
  useEffect(() => {
    if (activeNode?.type === 'file') {
      setTitleValue(activeNode.name.replace('.md', ''))
    }
  }, [activeNode])

  // 构建面包屑路径
  useEffect(() => {
    if (!activeNode || !notesTree) {
      setBreadcrumbItems([])
      return
    }
    const node = findNode(notesTree, activeNode.id)
    if (!node) return

    const pathParts = node.treePath.split('/').filter(Boolean)
    const items = pathParts.map((part, index) => {
      const currentPath = '/' + pathParts.slice(0, index + 1).join('/')
      const isLastItem = index === pathParts.length - 1
      return {
        key: `path-${index}`,
        title: part,
        treePath: currentPath,
        isFolder: !isLastItem || node.type === 'folder'
      }
    })

    setBreadcrumbItems(items)
  }, [activeNode, notesTree])

  return (
    <NavbarHeader className="home-navbar shrink-0 justify-start [border-bottom:1px_solid_var(--border)]">
      <RowFlex className="flex-[0_0_auto] items-center">
        {showWorkspace && (
          <Tooltip title={t('navbar.hide_sidebar')} delay={800}>
            <BaseNavbarIcon
              className="[&_svg]:size-4.5"
              aria-label={t('navbar.hide_sidebar')}
              aria-pressed={showWorkspace}
              onClick={handleToggleShowWorkspace}>
              <PanelLeftClose size={18} />
            </BaseNavbarIcon>
          </Tooltip>
        )}
        {!showWorkspace && (
          <Tooltip title={t('navbar.show_sidebar')} delay={800} placement="right">
            <BaseNavbarIcon
              className="[&_svg]:size-4.5"
              aria-label={t('navbar.show_sidebar')}
              aria-pressed={showWorkspace}
              onClick={handleToggleShowWorkspace}>
              <PanelRightClose size={18} />
            </BaseNavbarIcon>
          </Tooltip>
        )}
      </RowFlex>
      <NavbarCenter className="min-w-0 flex-1">
        <div className="w-full overflow-hidden">
          <Breadcrumb className="**:data-[slot=breadcrumb-list]:flex-nowrap **:data-[slot=breadcrumb-list]:overflow-hidden **:data-[slot=breadcrumb-list]:whitespace-nowrap [&_[data-slot=breadcrumb-item]:last-child]:min-w-0 [&_[data-slot=breadcrumb-item]:last-child]:flex-1">
            <BreadcrumbList className="flex-nowrap gap-0 overflow-hidden">
              {breadcrumbItems.map((item, index) => {
                const isLastItem = index === breadcrumbItems.length - 1
                const isCurrentNote = isLastItem && !item.isFolder

                return (
                  <Fragment key={item.key}>
                    <BreadcrumbItem className={cn('min-w-0 shrink', isLastItem && 'min-w-0 flex-1')}>
                      {isCurrentNote ? (
                        <div className="flex w-full max-w-none min-w-0 flex-1 items-center">
                          <Input
                            value={titleValue}
                            onChange={handleTitleChange}
                            onBlur={handleTitleBlur}
                            onKeyDown={handleTitleKeyDown}
                            className="h-auto min-w-0 flex-1 border-0! bg-transparent! p-0 font-[inherit] leading-[inherit] text-inherit shadow-none outline-none focus-visible:border-transparent! focus-visible:ring-0! dark:bg-transparent!"
                          />
                        </div>
                      ) : (
                        <span
                          className={cn(
                            'inline-block max-w-37.5 min-w-0 shrink overflow-hidden text-ellipsis whitespace-nowrap',
                            item.isFolder && !isLastItem && 'cursor-pointer text-link hover:underline'
                          )}
                          onClick={() => handleBreadcrumbClick(item)}>
                          {item.title}
                        </span>
                      )}
                    </BreadcrumbItem>
                    {!isLastItem && (
                      <BreadcrumbSeparator className="mx-2 shrink-0">
                        <ChevronRight size={14} />
                      </BreadcrumbSeparator>
                    )}
                  </Fragment>
                )
              })}
            </BreadcrumbList>
          </Breadcrumb>
        </div>
      </NavbarCenter>
      <NavbarRight className="pr-0">
        {canShowStarButton && (
          <Tooltip title={activeNode.isStarred ? t('notes.unstar') : t('notes.star')} delay={800}>
            <BaseNavbarIcon
              aria-label={activeNode.isStarred ? t('notes.unstar') : t('notes.star')}
              aria-pressed={activeNode.isStarred}
              onClick={handleToggleStarred}>
              {activeNode.isStarred ? <Star size={18} className="fill-amber-400 text-amber-400" /> : <Star size={18} />}
            </BaseNavbarIcon>
          </Tooltip>
        )}
        <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
          <Tooltip title={t('common.more')} delay={800}>
            <DropdownMenuTrigger asChild>
              <BaseNavbarIcon className="[&_svg]:size-4.5" aria-label={t('common.more')}>
                <MoreHorizontal size={18} />
              </BaseNavbarIcon>
            </DropdownMenuTrigger>
          </Tooltip>
          <DropdownMenuContent align="end" className="w-56">
            {menuItems.map(renderMenuItem)}
          </DropdownMenuContent>
        </DropdownMenu>
      </NavbarRight>
    </NavbarHeader>
  )
}

export default HeaderNavbar
