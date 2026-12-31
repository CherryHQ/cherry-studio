import { DynamicIcon } from 'lucide-react/dynamic'
import { useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Input } from '@cherrystudio/ui'
import { DynamicVirtualList, type DynamicVirtualListRef } from '@renderer/components/VirtualList'

import { searchSelectionIcons } from './selectionIconSearch'

const ICON_COLUMNS = 6
const ICON_ROW_HEIGHT = 40

const SelectionActionIconGrid = ({ value, onSelect }: { value: string; onSelect: (icon: string) => void }) => {
  const { t } = useTranslation()
  const [query, setQuery] = useState('')
  const listRef = useRef<DynamicVirtualListRef>(null)
  const filteredIcons = useMemo(() => searchSelectionIcons(query), [query])
  const rows = useMemo(() => {
    const result: (typeof filteredIcons)[] = []
    for (let start = 0; start < filteredIcons.length; start += ICON_COLUMNS) {
      result.push(filteredIcons.slice(start, start + ICON_COLUMNS))
    }
    return result
  }, [filteredIcons])

  return (
    <>
      <Input
        autoFocus
        aria-label={t('common.search')}
        placeholder={t('common.search')}
        value={query}
        onChange={(event) => {
          setQuery(event.target.value)
          // A new result set starts at its first row, not at the previous scroll position. The
          // scrollport resets immediately; scrollToOffset keeps the virtualizer's own offset in step.
          const scroller = listRef.current?.scrollElement()
          if (scroller) scroller.scrollTop = 0
          listRef.current?.scrollToOffset(0)
        }}
      />
      {rows.length === 0 ? (
        <div className="py-6 text-center text-sm text-muted-foreground">{t('common.no_results')}</div>
      ) : (
        <DynamicVirtualList
          ref={listRef}
          list={rows}
          estimateSize={() => ICON_ROW_HEIGHT}
          itemContainerStyle={{ height: ICON_ROW_HEIGHT }}
          className="mt-2 h-64"
          scrollerStyle={{ maxHeight: 'calc(var(--radix-popover-content-available-height) - 104px)' }}>
          {(row) => (
            <div className="grid h-full w-full grid-cols-6 gap-1">
              {row.map((icon) => (
                <button
                  key={icon}
                  type="button"
                  aria-label={icon}
                  aria-pressed={value === icon}
                  title={icon}
                  className="flex size-9 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-accent-foreground focus-visible:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
                  onClick={() => onSelect(icon)}>
                  <DynamicIcon name={icon} size={18} />
                </button>
              ))}
            </div>
          )}
        </DynamicVirtualList>
      )}
    </>
  )
}

export default SelectionActionIconGrid
