import DragHandle from '@tiptap/extension-drag-handle-react'
import { TextSelection } from '@tiptap/pm/state'
import { EditorContent } from '@tiptap/react'
import { t } from 'i18next'
import { ArrowDown, ArrowLeft, ArrowRight, ArrowUp, ChevronsUp, GripVertical, Plus, Trash2 } from 'lucide-react'
import React, { useCallback, useDeferredValue, useEffect, useImperativeHandle, useMemo, useRef, useState } from 'react'
import { useHotkeys } from 'react-hotkeys-hook'

import { ScrollArea } from '@cherrystudio/ui'
import { Tooltip } from '@cherrystudio/ui'
import { loggerService } from '@logger'
import { FindBar, type FindBarRef, type FindBarState, INITIAL_FIND_BAR_STATE } from '@renderer/components/FindBar'
import { findRangesInScope, supportsCustomHighlights } from '@renderer/utils/contentSearch'
import { scrollElementIntoView } from '@renderer/utils/dom'

import {
  getAllCommands,
  getToolbarCommands,
  registerCommand,
  registerToolbarCommand,
  setCommandAvailability,
  unregisterCommand,
  unregisterToolbarCommand
} from './command'
import { ActionMenu, type ActionMenuItem } from './components/ActionMenu'
import { FrontMatterHostContext } from './components/frontMatterHostContext'
// DragContextMenuWrapper 已被 TipTap 扩展替代
import LinkEditor from './components/LinkEditor'
import PlusButton from './components/PlusButton'
import { findElementByLine } from './helpers/jumpToLine'
import { EditorContent as StyledEditorContent, RichEditorWrapper } from './styles'
import { ToC } from './TableOfContent'
import { Toolbar } from './Toolbar'
import type { FormattingCommand, RichEditorProps, RichEditorRef } from './types'
import { RICH_EDITOR_USER_COMMAND_META } from './userCommandIntent'
import { useRichEditor } from './useRichEditor'

const logger = loggerService.withContext('RichEditor')
const SEARCH_MATCHES_HIGHLIGHT = 'rich-editor-search-matches'
const CURRENT_MATCH_HIGHLIGHT = 'rich-editor-search-current'

const clearContentSearchHighlights = () => {
  if (!supportsCustomHighlights()) return
  CSS.highlights.delete(SEARCH_MATCHES_HIGHLIGHT)
  CSS.highlights.delete(CURRENT_MATCH_HIGHLIGHT)
}

/**
 * Create fixed-position highlight overlay at element location
 * with boundary detection to prevent overflow and toolbar overlap
 */
function createHighlightOverlay(element: HTMLElement, container: HTMLElement): void {
  try {
    // Remove previous overlay
    const previousOverlay = document.body.querySelector('.highlight-overlay')
    if (previousOverlay) {
      previousOverlay.remove()
    }

    const editorWrapper = container.closest('.rich-editor-wrapper')

    // Create overlay at element position
    const rect = element.getBoundingClientRect()
    const overlay = document.createElement('div')
    overlay.className = 'highlight-overlay animation-locate-highlight'
    overlay.style.position = 'fixed'
    overlay.style.left = `${rect.left}px`
    overlay.style.top = `${rect.top}px`
    overlay.style.width = `${rect.width}px`
    overlay.style.height = `${rect.height}px`
    overlay.style.pointerEvents = 'none'
    overlay.style.zIndex = '9999'
    overlay.style.borderRadius = '4px'

    document.body.appendChild(overlay)

    // Update overlay position and visibility on scroll
    const updatePosition = () => {
      const newRect = element.getBoundingClientRect()
      const newContainerRect = container.getBoundingClientRect()

      // Update position
      overlay.style.left = `${newRect.left}px`
      overlay.style.top = `${newRect.top}px`
      overlay.style.width = `${newRect.width}px`
      overlay.style.height = `${newRect.height}px`

      // Get current toolbar bottom (it might change)
      const currentToolbar = editorWrapper?.querySelector('[class*="ToolbarWrapper"]')
      const currentToolbarRect = currentToolbar?.getBoundingClientRect()
      const currentToolbarBottom = currentToolbarRect ? currentToolbarRect.bottom : newContainerRect.top

      // Check if overlay is within visible bounds
      const overlayTop = newRect.top
      const overlayBottom = newRect.bottom
      const visibleTop = currentToolbarBottom // Don't overlap toolbar
      const visibleBottom = newContainerRect.bottom

      // Hide overlay if any part is outside the visible container area
      if (overlayTop < visibleTop || overlayBottom > visibleBottom) {
        overlay.style.opacity = '0'
        overlay.style.visibility = 'hidden'
      } else {
        overlay.style.opacity = '1'
        overlay.style.visibility = 'visible'
      }
    }

    container.addEventListener('scroll', updatePosition)

    // Auto-remove after animation
    const handleAnimationEnd = () => {
      overlay.remove()
      container.removeEventListener('scroll', updatePosition)
      overlay.removeEventListener('animationend', handleAnimationEnd)
    }
    overlay.addEventListener('animationend', handleAnimationEnd)
  } catch (error) {
    logger.error('Failed to create highlight overlay:', error as Error)
  }
}

/**
 * Scroll to element and show highlight after scroll completes
 */
function scrollAndHighlight(element: HTMLElement, container: HTMLElement): void {
  element.scrollIntoView({ behavior: 'smooth', block: 'start', inline: 'nearest' })

  let scrollTimeout: NodeJS.Timeout
  const handleScroll = () => {
    clearTimeout(scrollTimeout)
    scrollTimeout = setTimeout(() => {
      container.removeEventListener('scroll', handleScroll)
      requestAnimationFrame(() => createHighlightOverlay(element, container))
    }, 150)
  }

  container.addEventListener('scroll', handleScroll)

  // Fallback: if element already in view (no scroll happens)
  setTimeout(() => {
    const initialScrollTop = container.scrollTop
    setTimeout(() => {
      if (Math.abs(container.scrollTop - initialScrollTop) < 1) {
        container.removeEventListener('scroll', handleScroll)
        clearTimeout(scrollTimeout)
        requestAnimationFrame(() => createHighlightOverlay(element, container))
      }
    }, 200)
  }, 50)
}

const RichEditor = ({
  ref,
  initialContent = '',
  placeholder = t('richEditor.placeholder'),
  onContentChange,
  onHtmlChange,
  onMarkdownChange,
  onBlur,
  editable = true,
  paragraphLayout = 'native',
  autoFocus = true,
  className = '',
  wrapperStyle,
  showToolbar = true,
  minHeight,
  maxHeight,
  initialCommands,
  onCommandsReady,
  showTableOfContents = false,
  lineBreaks = false,
  enableContentSearch = false,
  isFullWidth = false,
  fontFamily = 'default',
  fontSize = 16,
  enableSpellCheck = false,
  ariaLabel,
  imageBaseDir,
  enableImageInsertion = true,
  disabledCommands
  // toolbarItems: _toolbarItems // TODO: Implement custom toolbar items
}: RichEditorProps & { ref?: React.Ref<RichEditorRef> }) => {
  // Use the rich editor hook for complete editor management
  const { editor, markdown, formattingState, tableOfContentsItems, linkEditor, setMarkdown, clear } = useRichEditor({
    initialContent,
    onChange: onMarkdownChange,
    onHtmlChange,
    onContentChange,
    onBlur,
    placeholder,
    editable,
    paragraphLayout,
    autoFocus,
    enableSpellCheck,
    ariaLabel,
    imageBaseDir,
    enableImageInsertion,
    disabledCommands,
    scrollParent: () => scrollContainerRef.current,
    onShowTableActionMenu: ({ position, actions }) => {
      const iconMap: Record<string, React.ReactNode> = {
        insertRowBefore: <ArrowUp size={16} />,
        insertColumnBefore: <ArrowLeft size={16} />,
        insertRowAfter: <ArrowDown size={16} />,
        insertColumnAfter: <ArrowRight size={16} />,
        deleteRow: <Trash2 size={16} />,
        deleteColumn: <Trash2 size={16} />
      }

      const items: ActionMenuItem[] = actions.map((a, idx) => ({
        key: String(idx),
        label: a.label,
        icon: iconMap[a.id],
        onClick: a.action
      }))
      setTableActionMenu({ show: true, position, items })
    }
  })

  const scrollContainerRef = useRef<HTMLDivElement | null>(null)
  const [frontMatterHost, setFrontMatterHost] = useState<HTMLDivElement | null>(null)
  const contentSearchRef = useRef<FindBarRef>(null)
  const [contentSearchState, setContentSearchState] = useState<FindBarState>(() => ({
    ...INITIAL_FIND_BAR_STATE
  }))
  const [contentSearchCursor, setContentSearchCursor] = useState<{ criteriaKey: string; index: number } | null>(null)
  const [showBackToTop, setShowBackToTop] = useState(false)
  const contentSearchFilter = useMemo<NodeFilter>(
    () => ({
      acceptNode(node) {
        const parent = node.parentElement
        const inScope = parent?.closest('.ProseMirror') || (frontMatterHost && frontMatterHost.contains(parent))
        return inScope ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT
      }
    }),
    [frontMatterHost]
  )
  const deferredContentSearchQuery = useDeferredValue(contentSearchState.query).trim()
  const [layoutRevision, setLayoutRevision] = useState(0)
  useEffect(() => {
    const root = editor?.view.dom
    if (!root || !contentSearchState.enabled) return
    const refresh = () => setLayoutRevision((revision) => revision + 1)
    root.addEventListener('paragraph-layout', refresh)
    return () => root.removeEventListener('paragraph-layout', refresh)
  }, [editor, contentSearchState.enabled])
  const contentSearchCriteriaKey = `${deferredContentSearchQuery}\u0000${contentSearchState.caseSensitive ? '1' : '0'}${contentSearchState.wholeWord ? '1' : '0'}`
  const contentSearchRanges = useMemo(() => {
    const target = scrollContainerRef.current
    if (
      !enableContentSearch ||
      !contentSearchState.enabled ||
      !deferredContentSearchQuery ||
      !target ||
      (!markdown && !target.textContent)
    ) {
      return []
    }

    return findRangesInScope(
      target,
      deferredContentSearchQuery,
      {
        caseSensitive: contentSearchState.caseSensitive,
        wholeWord: contentSearchState.wholeWord
      },
      contentSearchFilter
    )
    // eslint-disable-next-line react-hooks/exhaustive-deps -- Layout decorations replace DOM ranges even when Markdown is unchanged.
  }, [
    contentSearchFilter,
    contentSearchState.caseSensitive,
    contentSearchState.enabled,
    contentSearchState.wholeWord,
    deferredContentSearchQuery,
    enableContentSearch,
    layoutRevision,
    markdown
  ])
  const contentSearchCurrentIndex =
    contentSearchRanges.length === 0
      ? -1
      : contentSearchCursor?.criteriaKey === contentSearchCriteriaKey
        ? Math.min(contentSearchCursor.index, contentSearchRanges.length - 1)
        : 0

  useEffect(() => {
    if (enableContentSearch) return
    setContentSearchState((current) => (current.enabled ? { ...current, enabled: false } : current))
  }, [enableContentSearch])

  useEffect(() => {
    clearContentSearchHighlights()
    if (
      !enableContentSearch ||
      !contentSearchState.enabled ||
      contentSearchRanges.length === 0 ||
      !supportsCustomHighlights()
    ) {
      return
    }

    CSS.highlights.set(SEARCH_MATCHES_HIGHLIGHT, new Highlight(...contentSearchRanges))
    const currentRange = contentSearchRanges[contentSearchCurrentIndex]
    if (!currentRange) return

    CSS.highlights.set(CURRENT_MATCH_HIGHLIGHT, new Highlight(currentRange))
    const target = scrollContainerRef.current
    const parentElement = currentRange.startContainer.parentElement
    if (target && parentElement) {
      scrollElementIntoView(parentElement, target)
    }
  }, [contentSearchCurrentIndex, contentSearchRanges, contentSearchState.enabled, enableContentSearch])

  useEffect(() => clearContentSearchHighlights, [])

  const navigateContentSearch = useCallback(
    (delta: 1 | -1) => {
      if (contentSearchRanges.length === 0) return
      const nextIndex =
        contentSearchCurrentIndex < 0
          ? delta > 0
            ? 0
            : contentSearchRanges.length - 1
          : (contentSearchCurrentIndex + delta + contentSearchRanges.length) % contentSearchRanges.length
      setContentSearchCursor({ criteriaKey: contentSearchCriteriaKey, index: nextIndex })
    },
    [contentSearchCriteriaKey, contentSearchCurrentIndex, contentSearchRanges.length]
  )

  const onKeyDownEditor = useCallback(
    (event: React.KeyboardEvent<HTMLDivElement>) => {
      if (!enableContentSearch) return
      const isModF = (event.metaKey || event.ctrlKey) && (event.key === 'f' || event.key === 'F')
      if (isModF) {
        event.preventDefault()
        const selectedText = window.getSelection()?.toString().trim()
        contentSearchRef.current?.enable(selectedText)
        return
      }
      if (event.key === 'Escape') {
        contentSearchRef.current?.disable()
      }
    },
    [enableContentSearch]
  )

  useHotkeys(
    'mod+f',
    (event) => {
      if (!enableContentSearch) return
      event.preventDefault()
      const selectedText = window.getSelection()?.toString().trim()
      contentSearchRef.current?.enable(selectedText)
    },
    { enableOnContentEditable: true, preventDefault: true, enabled: enableContentSearch },
    [enableContentSearch]
  )
  useHotkeys(
    'esc',
    () => {
      if (!enableContentSearch) return
      contentSearchRef.current?.disable()
    },
    { enableOnContentEditable: true, enabled: enableContentSearch },
    [enableContentSearch]
  )

  // Show the back-to-top button once the content is scrolled down far enough
  useEffect(() => {
    const container = scrollContainerRef.current
    if (!container) return

    const handleScroll = () => {
      setShowBackToTop(container.scrollTop > 240)
    }
    container.addEventListener('scroll', handleScroll, { passive: true })
    return () => container.removeEventListener('scroll', handleScroll)
  }, [])

  // Table action menu state
  const [tableActionMenu, setTableActionMenu] = useState<{
    show: boolean
    position: { x: number; y: number }
    items: ActionMenuItem[]
  }>({
    show: false,
    position: { x: 0, y: 0 },
    items: []
  })

  // Register initial commands on mount
  useEffect(() => {
    if (initialCommands) {
      initialCommands.forEach((cmd) => {
        if (cmd.showInToolbar) {
          registerToolbarCommand(cmd)
        } else {
          registerCommand(cmd)
        }
      })
    }
  }, [initialCommands])

  // Call onCommandsReady when editor is ready
  useEffect(() => {
    if (editor && onCommandsReady) {
      const commandAPI = {
        registerCommand,
        registerToolbarCommand,
        unregisterCommand,
        unregisterToolbarCommand,
        setCommandAvailability
      }
      onCommandsReady(commandAPI)
    }
  }, [editor, onCommandsReady])

  // Handle drag end callback to clean up draggable attribute
  const handleDragEnd = useCallback((e: DragEvent) => {
    // Clean up draggable attribute from the drag handle element
    const target = e.target as HTMLElement
    if (target && target.classList.contains('drag-handle')) {
      target.removeAttribute('draggable')
    }
  }, [])

  const closeTableActionMenu = () => {
    setTableActionMenu({
      show: false,
      position: { x: 0, y: 0 },
      items: []
    })
  }

  const handlePlusButtonClick = useCallback(
    (event: MouseEvent) => {
      // 防止事件冒泡
      event.preventDefault()
      event.stopPropagation()

      // 使用 setTimeout 确保在下一个事件循环中执行
      setTimeout(() => {
        if (editor && !editor.isDestroyed) {
          // 聚焦编辑器并插入 '/'
          editor.commands.insertContent('/')
        }
      }, 10)
    },
    [editor]
  )

  const handleCommand = useCallback(
    (command: FormattingCommand) => {
      if (!editor) return

      const userChain = () => editor.chain().focus().setMeta(RICH_EDITOR_USER_COMMAND_META, true)

      switch (command) {
        case 'bold':
          userChain().toggleBold().run()
          break
        case 'italic':
          userChain().toggleItalic().run()
          break
        case 'underline':
          userChain().toggleUnderline().run()
          break
        case 'strike':
          userChain().toggleStrike().run()
          break
        case 'code':
          userChain().toggleCode().run()
          break
        case 'clearMarks':
          userChain().unsetAllMarks().run()
          break
        case 'paragraph':
          userChain().setParagraph().run()
          break
        case 'heading1':
          userChain().toggleHeading({ level: 1 }).run()
          break
        case 'heading2':
          userChain().toggleHeading({ level: 2 }).run()
          break
        case 'heading3':
          userChain().toggleHeading({ level: 3 }).run()
          break
        case 'heading4':
          userChain().toggleHeading({ level: 4 }).run()
          break
        case 'heading5':
          userChain().toggleHeading({ level: 5 }).run()
          break
        case 'heading6':
          userChain().toggleHeading({ level: 6 }).run()
          break
        case 'bulletList':
          userChain().toggleBulletList().run()
          break
        case 'orderedList':
          userChain().toggleOrderedList().run()
          break
        case 'codeBlock':
          userChain().toggleCodeBlock().run()
          break
        case 'blockquote':
          userChain().toggleBlockquote().run()
          break
        case 'link': {
          const { selection } = editor.state
          const { from, to, $from } = selection

          // 如果当前已经是链接，则取消链接
          if (editor.isActive('enhancedLink')) {
            userChain().unsetEnhancedLink().run()
          } else {
            // 获取当前段落的文本内容
            if (from !== to) {
              const selectedText = editor.state.doc.textBetween(from, to)
              if (selectedText.trim()) {
                const url = selectedText.trim().startsWith('http')
                  ? selectedText.trim()
                  : `https://${selectedText.trim()}`
                userChain().setTextSelection({ from, to }).setEnhancedLink({ href: url }).run()
              }
            } else {
              const paragraphText = $from.parent.textContent

              // 如果段落有文本，将段落文本设置为链接
              if (paragraphText.trim()) {
                const url = paragraphText.trim().startsWith('http')
                  ? paragraphText.trim()
                  : `https://${paragraphText.trim()}`

                try {
                  const { $from } = selection
                  const start = $from.start()
                  const end = $from.end()
                  userChain().setTextSelection({ from: start, to: end }).setEnhancedLink({ href: url }).run()
                } catch (error) {
                  logger.warn('Failed to set enhanced link:', error as Error)
                  userChain().toggleEnhancedLink({ href: '' }).run()
                }
              } else {
                userChain().toggleEnhancedLink({ href: '' }).run()
              }
            }
          }
          break
        }
        case 'undo':
          editor.view.focus()
          editor.commands.undo()
          break
        case 'redo':
          editor.view.focus()
          editor.commands.redo()
          break
        case 'blockMath': {
          // Math is handled by the MathInputDialog component in toolbar
          // This case is here for completeness but shouldn't be called directly
          break
        }
        case 'table':
          editor.chain().focus().insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run()
          break
        case 'image':
          // Image insertion is handled by the ImageUploader component in toolbar
          // This case is here for completeness but shouldn't be called directly
          break
        case 'taskList':
          editor.chain().focus().toggleTaskList().run()
      }
    },
    [editor]
  )

  // Expose editor methods via ref
  useImperativeHandle(
    ref,
    () => ({
      getContent: () => editor?.getText() || '',
      getMarkdown: () => editor?.getMarkdown() ?? markdown,
      getSelection: () => {
        if (!editor) return null
        const { from, to } = editor.state.selection
        return { from, to, text: editor.state.doc.textBetween(from, to, '\n') }
      },
      replaceRange: ({ from, to }, text: string) => {
        if (
          !editor ||
          editor.isDestroyed ||
          !editor.isEditable ||
          !Number.isInteger(from) ||
          !Number.isInteger(to) ||
          from < 0 ||
          to < from ||
          to > editor.state.doc.content.size
        ) {
          return false
        }

        editor.view.focus()
        const tr = editor.state.tr.insertText(text, from, to)
        tr.setSelection(TextSelection.near(tr.doc.resolve(tr.mapping.map(to)), -1))
        editor.view.dispatch(tr)
        return true
      },
      setMarkdown: (markdownContent: string) => {
        setMarkdown(markdownContent)
      },
      focus: () => {
        editor?.commands.focus()
      },
      clear: () => {
        clear()
        editor?.commands.clearContent()
      },
      insertText: (text: string) => {
        editor?.commands.insertContent(text)
      },
      executeCommand: (command: string, value?: any) => {
        if (editor?.commands && command in editor.commands) {
          editor.commands[command](value)
        }
      },
      getScrollTop: () => {
        return scrollContainerRef.current?.scrollTop ?? 0
      },
      setScrollTop: (value: number) => {
        if (scrollContainerRef.current) {
          scrollContainerRef.current.scrollTop = value
        }
      },
      scrollToLine: (lineNumber: number, options?: { highlight?: boolean; lineContent?: string }) => {
        if (!editor || !scrollContainerRef.current) return

        try {
          const element = findElementByLine(editor, lineNumber, options?.lineContent)
          if (!element) return

          if (options?.highlight) {
            scrollAndHighlight(element, scrollContainerRef.current)
          } else {
            element.scrollIntoView({ behavior: 'smooth', block: 'start', inline: 'nearest' })
          }
        } catch (error) {
          logger.error('Failed in scrollToLine:', error as Error)
        }
      },
      // Dynamic command management
      registerCommand,
      registerToolbarCommand,
      unregisterCommand,
      unregisterToolbarCommand,
      setCommandAvailability,
      getAllCommands,
      getToolbarCommands
    }),
    [editor, markdown, setMarkdown, clear]
  )

  if (!editor) return null

  return (
    <RichEditorWrapper
      className={`rich-editor-wrapper ${className}`}
      $minHeight={minHeight}
      $maxHeight={maxHeight}
      $isFullWidth={isFullWidth}
      $fontFamily={fontFamily}
      $fontSize={fontSize}
      $lineBreaks={lineBreaks}
      style={wrapperStyle}
      onKeyDown={onKeyDownEditor}>
      {showToolbar && (
        <Toolbar
          editor={editor}
          formattingState={formattingState}
          onCommand={handleCommand}
          scrollContainer={scrollContainerRef}
          enableImageInsertion={enableImageInsertion}
          disabledCommands={disabledCommands}
        />
      )}
      <ScrollArea
        viewportProps={{ ref: scrollContainerRef }}
        className="rich-editor-content"
        style={{ flex: 1, minHeight: 0 }}
        contentProps={{ className: 'flex min-h-full' }}>
        <StyledEditorContent>
          <PlusButton editor={editor} onElementClick={handlePlusButtonClick}>
            <Tooltip content={t('richEditor.plusButton')}>
              <Plus />
            </Tooltip>
          </PlusButton>
          <DragHandle editor={editor} onElementDragEnd={handleDragEnd}>
            <Tooltip content={t('richEditor.dragHandle')}>
              <GripVertical />
            </Tooltip>
          </DragHandle>
          <div
            ref={setFrontMatterHost}
            data-front-matter-host=""
            data-readonly={editable ? undefined : 'true'}
            className="empty:hidden"
            style={{ padding: 'var(--editor-padding)', paddingBottom: 0 }}
          />
          <FrontMatterHostContext value={frontMatterHost}>
            <EditorContent
              style={{ minHeight: '100%' }}
              editor={editor}
              onFocus={(event) => {
                if (event.target !== editor.view.dom || !frontMatterHost?.contains(event.relatedTarget)) return
                const start = TextSelection.findFrom(editor.state.doc.resolve(0), 1, true)
                if (start) editor.commands.setTextSelection(start.from)
              }}
            />
          </FrontMatterHostContext>
        </StyledEditorContent>
      </ScrollArea>
      <Tooltip content={t('richEditor.backToTop')}>
        <button
          type="button"
          className={`BackToTopButton ${showBackToTop ? 'is-visible' : ''}`}
          onClick={() => scrollContainerRef.current?.scrollTo({ top: 0, behavior: 'smooth' })}>
          <ChevronsUp size={16} />
        </button>
      </Tooltip>
      {enableContentSearch && (
        <FindBar
          ref={contentSearchRef}
          matchCount={contentSearchRanges.length}
          currentIndex={contentSearchCurrentIndex}
          onNavigate={navigateContentSearch}
          onStateChange={setContentSearchState}
          placement="editor"
          showUserToggle={false}
        />
      )}
      {showTableOfContents && (
        <ToC items={tableOfContentsItems} editor={editor} scrollContainerRef={scrollContainerRef} />
      )}
      <ActionMenu
        show={tableActionMenu.show}
        position={tableActionMenu.position}
        items={tableActionMenu.items}
        onClose={closeTableActionMenu}
      />
      <LinkEditor
        visible={linkEditor.show}
        position={linkEditor.position}
        link={linkEditor.link}
        onSave={linkEditor.onSave}
        onRemove={linkEditor.onRemove}
        onCancel={linkEditor.onCancel}
      />
    </RichEditorWrapper>
  )
}

RichEditor.displayName = 'RichEditor'

export { useRichTextEditorKernel } from './useRichTextEditorKernel'
export default RichEditor
