import { useCallback, useRef, useState, useSyncExternalStore } from 'react'
import { useTranslation } from 'react-i18next'

import { usePreference } from '@data/hooks/usePreference'
import { loggerService } from '@logger'
import { CommandContextMenu, type MenuAction } from '@renderer/components/command'
import { useCurrentTabId } from '@renderer/hooks/tab'
import { ipcApi } from '@renderer/ipc'
import { composerReplyDraftService } from '@renderer/services/ComposerReplyDraftService'
import { EVENT_NAMES, EventEmitter } from '@renderer/services/EventService'
import { openRoute } from '@renderer/services/mainWindowNavigation'
import { toast } from '@renderer/services/toast'
import { isAgentSessionTopic, extractAgentSessionId } from '@shared/ai/agentSessionTopic'
import { clampSurrogateBoundary } from '@shared/utils/text'
import { isHttpUrl } from '@shared/utils/url'

import { getSelectionContextMenuItems } from './selection/selectionContextMenuItems'
import { TextSelectionToolbar } from './TextSelectionToolbar'

const logger = loggerService.withContext('SelectionContextMenu')

const MARKDOWN_FENCE_LINE = /^(?:`{3,}[^`]*|~{3,}.*)$/

const TEXT_BLOCK_TAGS = new Set(['BLOCKQUOTE', 'DIV', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'LI', 'P', 'PRE', 'TR'])

interface SelectionContextMenuProps {
  children: React.ReactNode
  openBrowserUrl?: (url: string) => void
  quoteTopicId?: string
  replyDisabled?: boolean
}

function getSourceMessageId(range: Range): string | undefined {
  const node = range.startContainer
  const element = node instanceof Element ? node : node.parentElement
  return element?.closest<HTMLElement>('[data-message-id]')?.dataset.messageId
}

/**
 * Extract text content from a Selection, restoring KaTeX formulas to their TeX source and
 * filtering out line numbers in code viewers.
 */
function extractSelectedText(selection: Selection, mathOptions?: { singleDollar: boolean }): string {
  if (selection.rangeCount === 0 || selection.isCollapsed) {
    return ''
  }

  const range = selection.getRangeAt(0).cloneRange()
  const startElement =
    range.startContainer instanceof Element ? range.startContainer : range.startContainer.parentElement
  const endElement = range.endContainer instanceof Element ? range.endContainer : range.endContainer.parentElement
  const startKatex = startElement?.closest('.katex')
  const endKatex = endElement?.closest('.katex')

  if (startKatex) range.setStartBefore(startKatex)
  if (endKatex) range.setEndAfter(endKatex)

  const fragment = range.cloneContents()
  const hasLineNumbers = fragment.querySelectorAll('.line-number').length > 0
  const katexMathMlElements = fragment.querySelectorAll('.katex-mathml')
  const hasKatex = katexMathMlElements.length > 0

  if (!hasLineNumbers && !hasKatex) {
    return selection.toString()
  }

  fragment.querySelectorAll('.line-number').forEach((el) => el.remove())
  fragment.querySelectorAll('.katex-mathml + .katex-html').forEach((el) => el.remove())
  // Literal dollars anywhere in the selection can pair with generated math fences.
  const allowDollarFences = mathOptions?.singleDollar && !fragment.textContent?.includes('$')
  const inlineMathSources = new Map<Node, string>()
  katexMathMlElements.forEach((element) => {
    const texSource = element.querySelector('annotation')?.textContent
    if (texSource !== null && texSource !== undefined) {
      const textNode = document.createTextNode(texSource)
      if (mathOptions) {
        // MathML retains display mode even when the selection excludes the outer KaTeX wrapper.
        if (element.querySelector('math[display="block"]')) {
          textNode.textContent = `\n$$\n${texSource}\n$$\n`
        } else {
          inlineMathSources.set(textNode, texSource)
        }
      }
      element.replaceWith(textNode)
    }
  })

  const walker = document.createTreeWalker(fragment, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT, null)

  let result = ''
  let node = walker.nextNode()

  while (node) {
    if (node.nodeType === Node.TEXT_NODE) {
      const texSource = inlineMathSources.get(node)
      if (texSource !== undefined) {
        // Adjacent dollar fences would merge separate formulas.
        const useDollars = allowDollarFences && !result.endsWith('$')
        result += useDollars ? `$${texSource}$` : `\\(${texSource}\\)`
      } else {
        result += node.textContent
      }
    } else if (node.nodeType === Node.ELEMENT_NODE) {
      const element = node as Element
      if (element.tagName === 'BR') {
        result += '\n'
      } else if (
        result.length > 0 &&
        !result.endsWith('\n') &&
        (TEXT_BLOCK_TAGS.has(element.tagName) || element.classList.contains('line'))
      ) {
        result += '\n'
      }
    }

    node = walker.nextNode()
  }

  return result
}

/**
 * Context menu and automatic toolbar actions for selected conversation content.
 */
const SelectionContextMenu: React.FC<SelectionContextMenuProps> = ({
  children,
  openBrowserUrl,
  quoteTopicId,
  replyDisabled
}) => {
  const { t } = useTranslation()
  const tabId = useCurrentTabId()
  const sessionId = quoteTopicId && isAgentSessionTopic(quoteTopicId) ? extractAgentSessionId(quoteTopicId) : undefined
  const getReplyDestination = useCallback(
    () => composerReplyDraftService.getDestination(tabId, quoteTopicId),
    [quoteTopicId, tabId]
  )
  const replyDestination = useSyncExternalStore(composerReplyDraftService.subscribe, getReplyDestination)
  const [mathEnableSingleDollar] = usePreference('chat.message.math.single_dollar')
  const [notesPath] = usePreference('feature.notes.path')
  const savingNote = useRef(false)
  const [isSavingNote, setIsSavingNote] = useState(false)
  const handleCopy = useCallback(
    (text: string) => {
      navigator.clipboard
        .writeText(text)
        .then(() => toast.success(t('message.copied')))
        .catch((error) => {
          logger.error('clipboard write failed', error as Error)
          toast.error(t('message.copy.failed'))
        })
    },
    [t]
  )

  const handleQuote = useCallback(
    (text: string, sourceMessageId?: string) => {
      if (quoteTopicId && sourceMessageId) {
        void EventEmitter.emit(EVENT_NAMES.INSERT_COMPOSER_QUOTE, { topicId: quoteTopicId, text, sourceMessageId })
      } else {
        void ipcApi.request('window.main.quote', text)
      }
    },
    [quoteTopicId]
  )

  const handleSaveToNotes = useCallback(
    async (text: string) => {
      if (!text.trim() || savingNote.current) return
      savingNote.current = true
      setIsSavingNote(true)
      try {
        const { exportContentToNotes } = await import('@renderer/services/ExportService')
        const title = text
          .split(/\r?\n/)
          .map((line) => line.trim())
          .find((line) => line && !MARKDOWN_FENCE_LINE.test(line))
        const noteTitle = title?.slice(0, clampSurrogateBoundary(title, 50)) || t('notes.untitled_note')
        await exportContentToNotes(noteTitle, text, notesPath)
      } catch (error) {
        // The Notes exporter owns the write-failure toast.
        logger.error('Failed to save selection to Notes', error as Error)
      } finally {
        savingNote.current = false
        setIsSavingNote(false)
      }
    },
    [notesPath, t]
  )

  const getMenuItems = useCallback(
    (text: string, quoteText: string, canSaveSelection: boolean, sourceMessageId?: string): MenuAction[] => {
      if (text.length === 0) return []

      return [
        {
          type: 'command',
          id: 'selection.copy',
          label: t('common.copy'),
          run: () => handleCopy(text)
        },
        {
          type: 'command',
          id: 'selection.quote',
          label: t('chat.message.quote'),
          run: () => handleQuote(quoteText, sourceMessageId)
        },
        ...(canSaveSelection
          ? [
              {
                type: 'command' as const,
                id: 'selection.save-notes',
                label: t('notes.save'),
                enabled: !isSavingNote && !!quoteText.trim(),
                run: () => void handleSaveToNotes(quoteText)
              }
            ]
          : [])
      ]
    },
    [handleCopy, handleQuote, handleSaveToNotes, isSavingNote, t]
  )

  const resolveContributions = useCallback(
    (event: React.MouseEvent): MenuAction[] => {
      const selection = window.getSelection()
      const selectedText = selection ? extractSelectedText(selection) : ''
      const quoteText = selection ? extractSelectedText(selection, { singleDollar: mathEnableSingleDollar }) : ''
      const range = selection?.rangeCount ? selection.getRangeAt(0) : null
      const canSaveSelection =
        !!range &&
        [range.startContainer, range.endContainer].every((node) => {
          const element = node instanceof Element ? node : node.parentElement
          return (
            element &&
            event.currentTarget.contains(element) &&
            !element.closest(
              'input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="textbox"]'
            )
          )
        })
      const sourceMessageId = canSaveSelection && range ? getSourceMessageId(range) : undefined
      const target = event.target instanceof Element ? event.target : null
      const messageItems = selectedText ? [] : getSelectionContextMenuItems(target, event.currentTarget)
      const latex = target
        ?.closest('.katex')
        ?.querySelector('.katex-mathml annotation[encoding="application/x-tex"]')?.textContent
      const formulaItems: MenuAction[] = latex?.trim()
        ? [
            {
              type: 'command',
              id: 'math.copy-latex',
              label: t('chat.message.copy_latex'),
              run: () => handleCopy(latex)
            }
          ]
        : []
      const anchor = target?.closest('a[href]')
      const href = anchor?.getAttribute('href')
      if (href && isHttpUrl(href)) {
        const selectedLinkText =
          selectedText && selection && anchor && selection.getRangeAt(0).intersectsNode(anchor) ? selectedText : ''
        const linkItems: MenuAction[] = [
          {
            type: 'command',
            id: 'link.openBrowser',
            label: t('common.link.open_browser'),
            run: () => {
              if (openBrowserUrl) openBrowserUrl(href)
              else openRoute('/app/browser', { url: href })
            }
          },
          {
            type: 'command',
            id: 'link.openExternal',
            label: t('webview.navigation.open_external'),
            run: () => {
              void ipcApi.request('system.shell.open_external_website', href).catch((error) => {
                logger.error('Failed to open external website', error as Error)
                toast.error(t('chat.artifacts.preview.openExternal.error.content'))
              })
            }
          },
          { type: 'separator' },
          {
            type: 'command',
            id: 'link.copy',
            label: t('common.link.copy'),
            run: () => handleCopy(href)
          }
        ]
        const contentItems = [
          ...getMenuItems(selectedLinkText, quoteText, canSaveSelection, sourceMessageId),
          ...formulaItems
        ]
        const items =
          contentItems.length > 0 ? [...contentItems, { type: 'separator' as const }, ...linkItems] : linkItems
        return messageItems.length > 0 ? [...items, { type: 'separator' }, ...messageItems] : items
      }

      return [
        ...getMenuItems(selectedText, quoteText, canSaveSelection, sourceMessageId),
        ...formulaItems,
        ...(formulaItems.length > 0 && messageItems.length > 0 ? [{ type: 'separator' as const }] : []),
        ...messageItems
      ]
    },
    [getMenuItems, handleCopy, mathEnableSingleDollar, openBrowserUrl, t]
  )

  const getQuoteText = (selection: Selection) =>
    extractSelectedText(selection, { singleDollar: mathEnableSingleDollar })

  return (
    <TextSelectionToolbar
      getSelectedText={(selection) => extractSelectedText(selection)}
      onCopyText={handleCopy}
      onCopy={(selection) => handleCopy(extractSelectedText(selection))}
      onQuote={(selection) => handleQuote(getQuoteText(selection), getSourceMessageId(selection.getRangeAt(0)))}
      onSaveToNotes={(selection) => void handleSaveToNotes(getQuoteText(selection))}
      onStartReply={(selection) => {
        const selectedText = getQuoteText(selection)
        if (!selectedText.trim()) return null
        const sourceMessageId = getSourceMessageId(selection.getRangeAt(0))
        return { selectedText, ...(sourceMessageId && { sourceMessageId }) }
      }}
      onSaveReply={
        replyDestination && !replyDisabled
          ? (text, quote) =>
              getReplyDestination()?.({
                selectedText: quote.selectedText,
                sourceMessageId: quote.sourceMessageId,
                text
              }) ?? false
          : undefined
      }
      isSavingNote={isSavingNote}>
      <CommandContextMenu
        location={sessionId ? 'agent.message.context' : 'chat.message.context'}
        target={{ sessionId, topicId: quoteTopicId }}
        resolveContributions={resolveContributions}>
        {children}
      </CommandContextMenu>
    </TextSelectionToolbar>
  )
}

export default SelectionContextMenu
