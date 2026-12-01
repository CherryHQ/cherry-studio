import { t } from 'i18next'
import { ChevronRight, MoreHorizontal, PanelLeftClose, PanelRightClose, Star } from 'lucide-react'
import { Fragment, useCallback, useEffect, useRef, useState } from 'react'

import {
  Breadcrumb,
  BreadcrumbItem,
  BreadcrumbList,
  BreadcrumbSeparator,
  Input,
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuPortal,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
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

/**
 * The open More menu is a keyboard layer boundary that searches from the window root, so the tab-level
 * Print registration is skipped while it is open. Registering inside the menu content puts the handler in
 * the menu's own layer, where Cmd/Ctrl+P is eligible without allowing unrelated commands.
 */
const PrintShortcut = ({ enabled, onPrint }: { enabled: boolean; onPrint: () => void | Promise<void> }) => {
  useCommandHandler('app.print', onPrint, { enabled })
  return null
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
  const [openSubmenu, setOpenSubmenu] = useState<string | null>(null)
  const menuTriggerRef = useRef<HTMLButtonElement>(null)
  const submenuTriggerRefs = useRef(new Map<string, HTMLDivElement>())
  const tabExitRef = useRef<HTMLElement | null>(null)

  const handleMenuTab = (event: React.KeyboardEvent) => {
    // Ctrl/Meta/Alt+Tab are window shortcuts (tab.next / tab.prev); let them reach the command dispatcher.
    if (event.key !== 'Tab' || event.ctrlKey || event.metaKey || event.altKey) return
    event.preventDefault()
    event.stopPropagation()
    const trigger = menuTriggerRef.current
    if (!trigger) return
    const candidates = Array.from(
      document.querySelectorAll<HTMLElement>(
        'a[href], button, input, select, textarea, [tabindex], [contenteditable="true"]'
      )
    )
      .filter(
        (element) =>
          element.tabIndex >= 0 &&
          !element.matches(':disabled') &&
          !element.closest('[inert], [hidden], [role="menu"], [aria-hidden="true"], [data-radix-focus-guard]') &&
          (() => {
            for (let node: HTMLElement | null = element; node; node = node.parentElement) {
              const style = getComputedStyle(node)
              if (style.display === 'none' || style.visibility === 'hidden') return false
            }
            return true
          })()
      )
      .sort((a, b) => (a.tabIndex || Infinity) - (b.tabIndex || Infinity))
    const index = candidates.indexOf(trigger)
    tabExitRef.current =
      candidates[(index + (event.shiftKey ? -1 : 1) + candidates.length) % candidates.length] ?? trigger
    setOpenSubmenu(null)
    setMenuOpen(false)
  }
  const titleInputRef = useRef<HTMLInputElement>(null)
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
    const payload = getPrintableDocumentPayload()
    if (!payload) return

    try {
      await ipcApi.request('print.print', payload)
    } catch (error) {
      logger.error('Failed to print note:', error as Error)
      toast.error(t('notes.print_failed'))
    }
  }, [getPrintableDocumentPayload])

  const canPrint = isActiveTab && activeNode?.type === 'file'
  useCommandHandler('app.print', handlePrint, { enabled: canPrint })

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
    if (activeNode && titleValue.trim() && titleValue.trim() !== activeNode.name.replace('.md', '')) {
      await onRenameNode?.(activeNode.id, titleValue.trim())
    } else if (activeNode) {
      // 如果没有更改或为空，恢复原始值
      setTitleValue(activeNode.name.replace('.md', ''))
    }
  }, [activeNode, titleValue, onRenameNode])

  const handleTitleKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      if (e.key === 'Enter') {
        e.preventDefault()
        titleInputRef.current?.blur()
      } else if (e.key === 'Escape') {
        e.preventDefault()
        if (activeNode) {
          setTitleValue(activeNode.name.replace('.md', ''))
        }
        titleInputRef.current?.blur()
      }
    },
    [activeNode]
  )

  const renderMenuItem = (item: NotesMenuItem) => {
    if (item.type === 'divider') {
      return <DropdownMenuSeparator key={item.key} />
    }

    if (item.type === 'component') {
      return <div key={item.key}>{item.component?.(settings, updateSettings)}</div>
    }

    const IconComponent = item.icon

    if (item.children) {
      // Single-choice option groups become a submenu of radio groups; dividers
      // in the config split contiguous children into one radio group each.
      const groups: NotesMenuItem[][] = [[]]
      for (const child of item.children) {
        if (child.type === 'divider') groups.push([])
        else groups[groups.length - 1].push(child)
      }
      return (
        <DropdownMenuSub
          key={item.key}
          open={openSubmenu === item.key}
          onOpenChange={(open) => setOpenSubmenu(open ? item.key : null)}>
          <DropdownMenuSubTrigger
            ref={(node) => {
              if (node) submenuTriggerRefs.current.set(item.key, node)
              else submenuTriggerRefs.current.delete(item.key)
            }}>
            {IconComponent && <IconComponent size={14} />}
            <span>{t(item.labelKey)}</span>
          </DropdownMenuSubTrigger>
          <DropdownMenuPortal>
            <DropdownMenuSubContent
              data-notes-menu
              data-notes-submenu
              onKeyDownCapture={handleMenuTab}
              onEscapeKeyDown={(event) => {
                // Radix routes Escape to the top layer even when focus is still on the root menu's
                // submenu trigger. Only take over when focus is inside the submenu itself, so one Escape
                // from the root menu closes both menus and returns focus to More.
                if (!(event.target instanceof Element) || !event.target.closest('[data-notes-submenu]')) return
                event.preventDefault()
                setOpenSubmenu(null)
                submenuTriggerRefs.current.get(item.key)?.focus()
              }}>
              <PrintShortcut enabled={canPrint} onPrint={handlePrint} />
              {groups
                .filter((group) => group.length > 0)
                .map((group, groupIndex) => {
                  const activeKey = group.find((child) => child.isActive?.(settings))?.key
                  return (
                    <Fragment key={groupIndex}>
                      {groupIndex > 0 && <DropdownMenuSeparator />}
                      <DropdownMenuRadioGroup
                        value={activeKey}
                        onValueChange={(key) => {
                          group.find((child) => child.key === key)?.action?.(settings, updateSettings)
                        }}>
                        {group.map((child) => (
                          <DropdownMenuRadioItem key={child.key} value={child.key}>
                            {t(child.labelKey)}
                          </DropdownMenuRadioItem>
                        ))}
                      </DropdownMenuRadioGroup>
                    </Fragment>
                  )
                })}
            </DropdownMenuSubContent>
          </DropdownMenuPortal>
        </DropdownMenuSub>
      )
    }

    const isActive = item.isActive?.(settings)
    const suffix =
      item.printAction && printCommand.shortcutLabel ? (
        <DropdownMenuShortcut>{printCommand.shortcutLabel}</DropdownMenuShortcut>
      ) : undefined

    const handleSelect = () => {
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
      }
    }

    // Toggles (isActive defined) are checkbox items and keep the menu open so
    // several options can be flipped in a row; actions close it (default).
    if (item.action && item.isActive) {
      return (
        <DropdownMenuCheckboxItem
          key={item.key}
          checked={isActive === true}
          onCheckedChange={() => item.action?.(settings, updateSettings)}
          onSelect={(event) => event.preventDefault()}>
          {IconComponent && <IconComponent size={14} />}
          <span>{t(item.labelKey)}</span>
          {suffix}
        </DropdownMenuCheckboxItem>
      )
    }

    return (
      <DropdownMenuItem key={item.key} onSelect={handleSelect}>
        {IconComponent && <IconComponent size={14} />}
        <span>{t(item.labelKey)}</span>
        {suffix}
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
                            ref={titleInputRef}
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
        <DropdownMenu
          modal={false}
          open={menuOpen}
          onOpenChange={(open) => {
            // A quick reopen must not reuse an exit target left by the previous Tab.
            if (open) tabExitRef.current = null
            setMenuOpen(open)
          }}>
          <Tooltip title={t('common.more')} delay={800}>
            <DropdownMenuTrigger asChild>
              <BaseNavbarIcon ref={menuTriggerRef} className="[&_svg]:size-4.5" aria-label={t('common.more')}>
                <MoreHorizontal size={18} />
              </BaseNavbarIcon>
            </DropdownMenuTrigger>
          </Tooltip>
          <DropdownMenuContent
            align="end"
            className="w-64"
            data-notes-menu
            onKeyDownCapture={handleMenuTab}
            onCloseAutoFocus={(event) => {
              const exit = tabExitRef.current
              tabExitRef.current = null
              if (!exit) return
              event.preventDefault()
              // A node removed while the menu closed (for example a focus guard) cannot take focus.
              ;(exit.isConnected ? exit : menuTriggerRef.current)?.focus()
            }}>
            <PrintShortcut enabled={canPrint} onPrint={handlePrint} />
            {menuItems.map(renderMenuItem)}
          </DropdownMenuContent>
        </DropdownMenu>
      </NavbarRight>
    </NavbarHeader>
  )
}

export default HeaderNavbar
