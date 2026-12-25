import { History, X } from 'lucide-react'
import { type KeyboardEvent, useId, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button } from '@cherrystudio/ui'

import { useRecallQuery } from './RecallTestProvider'
import type { RecallHistoryItem } from './types'

interface RecallHistoryListProps {
  onSelect: (item: RecallHistoryItem) => void
  focusQuery: () => void
}

const RecallHistoryList = ({ onSelect, focusQuery }: RecallHistoryListProps) => {
  const { t } = useTranslation()
  const {
    state: { historyItems },
    actions: { removeHistory, clearHistory }
  } = useRecallQuery()

  const queryId = useId()
  const list = useRef<HTMLDivElement>(null)
  const [active, setActive] = useState<{ id: string; column: number }>()
  // Row zero contains only Clear. Each remaining row pairs a query with its remove action.
  const activeRow = historyItems.findIndex((item) => item.id === active?.id) + 1

  function focusAction(row: number, column = 0) {
    list.current?.children[row]?.querySelectorAll('button')[row === 0 ? 0 : column]?.focus()
  }

  function handleKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.nativeEvent.isComposing) return
    const column = active?.column ?? 0
    switch (event.key) {
      case 'ArrowDown':
        focusAction(activeRow + 1, column)
        break
      case 'ArrowUp':
        focusAction(activeRow - 1, column)
        break
      case 'ArrowLeft':
      case 'ArrowRight':
        focusAction(activeRow, event.key === 'ArrowRight' ? 1 : 0)
        break
      case 'Home':
        focusAction(0)
        break
      case 'End':
        focusAction(historyItems.length, column)
        break
      default:
        return
    }
    event.preventDefault()
  }

  return (
    <div
      ref={list}
      role="toolbar"
      aria-orientation="vertical"
      aria-label={t('knowledge.recall.history_title')}
      onKeyDown={handleKeyDown}>
      <div className="mb-0.5 flex items-center justify-between px-2 py-0.5">
        <span className="text-xs leading-4 text-foreground-tertiary">{t('knowledge.recall.history_title')}</span>
        <Button
          type="button"
          variant="ghost"
          className="h-auto min-h-0 rounded p-0 text-xs leading-4 text-muted-foreground shadow-none transition-colors hover:bg-transparent hover:text-destructive"
          tabIndex={activeRow === 0 ? 0 : -1}
          onFocus={() => setActive(undefined)}
          onClick={() => {
            focusQuery()
            clearHistory()
          }}>
          {t('knowledge.recall.history_clear')}
        </Button>
      </div>

      {historyItems.map((item, index) => (
        <div
          key={item.id}
          className="group/hist flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1 text-left transition-[color] hover:bg-accent"
          onClick={() => onSelect(item)}>
          <button
            type="button"
            tabIndex={active?.id === item.id && active.column === 0 ? 0 : -1}
            onFocus={() => setActive({ id: item.id, column: 0 })}
            className="flex min-w-0 flex-1 items-center gap-2 rounded text-left">
            <History className="size-3.5 shrink-0 text-foreground-tertiary" />
            <span id={`${queryId}-${index}`} className="min-w-0 flex-1 truncate text-sm leading-5 text-foreground">
              {item.query}
            </span>
          </button>
          <button
            type="button"
            tabIndex={active?.id === item.id && active.column === 1 ? 0 : -1}
            onFocus={() => setActive({ id: item.id, column: 1 })}
            aria-label={t('knowledge.recall.history_remove')}
            aria-describedby={`${queryId}-${index}`}
            className="shrink-0 cursor-default rounded text-muted-foreground opacity-0 transition-all group-hover/hist:opacity-100 hover:text-destructive focus-visible:opacity-100"
            onClick={(event) => {
              event.stopPropagation()
              const row = event.currentTarget.parentElement
              if (row?.contains(row.ownerDocument.activeElement)) {
                if (historyItems.length === 1) focusQuery()
                else focusAction(index + 1 < historyItems.length ? index + 2 : index)
              }
              removeHistory(item.id)
            }}>
            <X className="size-3" />
          </button>
        </div>
      ))}
    </div>
  )
}

export default RecallHistoryList
