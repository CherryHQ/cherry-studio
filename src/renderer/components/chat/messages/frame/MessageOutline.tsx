import type { FC } from 'react'
import React, { useEffect, useMemo, useState } from 'react'
import remarkParse from 'remark-parse'
import { unified } from 'unified'
import { visit } from 'unist-util-visit'

import { createSlugger, extractTextFromNode, ScrollArea } from '@cherrystudio/ui'
import { useChatBottomOverlayInset } from '@renderer/components/chat/layout/ChatViewportInsetContext'
import { scrollIntoView } from '@renderer/utils/dom'
import { cn } from '@renderer/utils/style'
import type { MultiModelMessageStyle } from '@shared/data/preference/preferenceTypes'

import { useMessageParts } from '../blocks/MessagePartsContext'
import type { MessageListItem } from '../types'
import { getMessageListPartId } from '../utils/messageListItem'

interface MessageOutlineProps {
  getMessageElement(messageId: string): HTMLElement | null
  message: MessageListItem
  multiModelMessageStyle: MultiModelMessageStyle
  onNavigateToElement(element: HTMLElement): void
}

interface HeadingItem {
  id: string
  level: number
  text: string
}

const MessageOutline: FC<MessageOutlineProps> = ({
  getMessageElement,
  message,
  multiModelMessageStyle,
  onNavigateToElement
}) => {
  const messageParts = useMessageParts(message.id)
  const insets = useChatBottomOverlayInset()
  const bottomInset = insets ? insets.contentBottomPadding + insets.scrollerBottomMargin : 0

  const headings: HeadingItem[] = useMemo(() => {
    // Collect text contents from parts only
    const textEntries: { id: string; content: string }[] = []

    let idx = 0
    for (const part of messageParts) {
      if (part.type === 'text' && 'text' in part) {
        const text = part.text.trim()
        if (text.length > 0) {
          textEntries.push({ id: getMessageListPartId(message, idx), content: text })
        }
      }
      idx++
    }

    if (!textEntries.length) return []

    const result: HeadingItem[] = []
    for (const entry of textEntries) {
      const tree = unified().use(remarkParse).parse(entry.content)
      const slugger = createSlugger()
      visit(tree, ['heading', 'html'], (node) => {
        if (node.type === 'heading') {
          const level = node.depth ?? 0
          if (!level || level < 1 || level > 6) return
          const text = extractTextFromNode(node)
          if (!text) return
          const id = `heading-${entry.id}--` + slugger.slug(text || '')
          result.push({ id, level, text })
        } else if (node.type === 'html') {
          const match = node.value.match(/<h([1-6])[^>]*>(.*?)<\/h\1>/i)
          if (match) {
            const level = parseInt(match[1], 10)
            const text = match[2].replace(/<[^>]*>/g, '').trim()
            if (text) {
              const id = `heading-${entry.id}--${slugger.slug(text || '')}`
              result.push({ id, level, text })
            }
          }
        }
      })
    }

    return result
  }, [message, messageParts])

  const miniLevel = useMemo(() => {
    return headings.length ? Math.min(...headings.map((heading) => heading.level)) : 1
  }, [headings])

  const scrollToHeading = (id: string) => {
    const messageElement = getMessageElement(message.id)
    const messageContentContainer = messageElement?.querySelector('.message-content-container')
    if (messageContentContainer) {
      const headingElement = messageContentContainer.querySelector<HTMLElement>(`#${id}`)
      if (headingElement) {
        if (multiModelMessageStyle === 'horizontal') {
          // The column viewport owns scrolling inside horizontal message groups.
          scrollIntoView(headingElement, { behavior: 'smooth', block: 'nearest', container: 'nearest' })
        } else {
          onNavigateToElement(headingElement)
        }
      }
    }
  }

  // 暂时不支持 grid，因为在锚点滚动时会导致渲染错位
  if (multiModelMessageStyle === 'grid' || !headings.length) return null

  return (
    <MessageOutlinePanel
      bottomInset={bottomInset}
      headings={headings}
      miniLevel={miniLevel}
      onSelectHeading={scrollToHeading}
    />
  )
}

interface MessageOutlinePanelProps {
  bottomInset: number
  headings: HeadingItem[]
  miniLevel: number
  onSelectHeading(id: string): void
}

const MessageOutlinePanel: FC<MessageOutlinePanelProps> = ({ bottomInset, headings, miniLevel, onSelectHeading }) => {
  const [isExpanded, setIsExpanded] = useState(false)

  useEffect(() => {
    if (!isExpanded) return
    const collapse = () => setIsExpanded(false)
    window.addEventListener('blur', collapse)
    return () => window.removeEventListener('blur', collapse)
  }, [isExpanded])

  return (
    <div
      className="pointer-events-none absolute top-0 right-0 left-2 z-999 flex items-center"
      style={{ bottom: bottomInset }}>
      <ScrollArea
        data-ui="part:message-outline"
        data-expanded={isExpanded ? 'true' : 'false'}
        type="auto"
        orientation={isExpanded ? 'vertical' : 'none'}
        onPointerEnter={() => setIsExpanded(true)}
        onPointerMove={() => {
          if (!isExpanded) setIsExpanded(true)
        }}
        onPointerLeave={() => setIsExpanded(false)}
        contentProps={{
          className: cn('inline-flex flex-col gap-1 py-2.5', isExpanded ? 'pr-2.5 pl-5' : 'pl-2.5')
        }}
        className={cn(
          'pointer-events-auto max-h-[min(70vh,100%)] max-w-1/2 rounded-[10px] border',
          isExpanded
            ? 'border-border-subtle bg-popover shadow-[0_0_10px_0_rgba(128,128,128,0.2)]'
            : 'border-transparent'
        )}>
        {headings.map((heading, index) => (
          <div
            key={index}
            className="flex h-6 shrink-0 cursor-pointer items-center gap-2 [&:hover_.outline-dot]:bg-secondary [&:hover_.outline-text]:text-muted-foreground"
            onClick={() => onSelectHeading(heading.id)}>
            <div
              className="outline-dot mr-1 h-1 shrink-0 rounded-[2px] bg-muted transition-colors duration-200 ease-out"
              style={{
                width: `${16 - heading.level * 2}px`
              }}
            />
            <div
              className={cn(
                'outline-text truncate px-2 py-0.5 whitespace-nowrap text-foreground-tertiary transition-opacity duration-200 ease-out',
                isExpanded ? 'block opacity-100' : 'hidden opacity-0'
              )}
              style={{
                fontSize: `${16 - heading.level}px`,
                paddingLeft: `${(heading.level - miniLevel) * 8}px`
              }}>
              {heading.text}
            </div>
          </div>
        ))}
      </ScrollArea>
    </div>
  )
}

export default React.memo(MessageOutline)
