import { ChevronDown } from 'lucide-react'
import type { FC, KeyboardEvent as ReactKeyboardEvent } from 'react'
import { useCallback, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { InputGroupButton, Popover, PopoverContent, PopoverTrigger } from '@cherrystudio/ui'
import { cn } from '@renderer/utils/style'

export const EMOJI_OPTIONS = ['🌐', '🇺🇸', '🇬🇧', '🇨🇳', '🇯🇵', '🇰🇷', '🇫🇷', '🇩🇪', '🇪🇸', '🇵🇹', '🇮🇳', '🇧🇷']

const COLUMNS = 4

type Props = {
  value: string
  onChange: (value: string) => void
}

/**
 * Emoji grid for a custom translation language. The popup is a listbox: arrow keys move through the grid,
 * Home/End jump to the ends, Enter or Space picks the focused emoji. Only the active cell is tabbable, so the
 * popover opens with focus on the current emoji.
 */
export const EmojiPicker: FC<Props> = ({ value, onChange }) => {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const [activeIndex, setActiveIndex] = useState(() => Math.max(EMOJI_OPTIONS.indexOf(value), 0))
  const gridRef = useRef<HTMLDivElement>(null)

  const handleOpenChange = useCallback(
    (next: boolean) => {
      if (next) setActiveIndex(Math.max(EMOJI_OPTIONS.indexOf(value), 0))
      setOpen(next)
    },
    [value]
  )

  const moveFocus = useCallback((index: number) => {
    const target = gridRef.current?.querySelectorAll<HTMLButtonElement>('[role="option"]')[index]
    if (!target) return
    setActiveIndex(index)
    target.focus()
  }, [])

  const handleKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      const cells = gridRef.current?.querySelectorAll<HTMLButtonElement>('[role="option"]')
      if (!cells?.length) return
      const last = cells.length - 1
      const current = Array.from(cells).indexOf(document.activeElement as HTMLButtonElement)

      switch (event.key) {
        case 'ArrowRight':
          event.preventDefault()
          moveFocus(current < 0 ? 0 : Math.min(current + 1, last))
          break
        case 'ArrowLeft':
          event.preventDefault()
          moveFocus(current < 0 ? 0 : Math.max(current - 1, 0))
          break
        case 'ArrowDown':
          event.preventDefault()
          // Stay in the column: a vertical arrow at the last row must not jump sideways to the end.
          if (current < 0) moveFocus(0)
          else if (current + COLUMNS <= last) moveFocus(current + COLUMNS)
          break
        case 'ArrowUp':
          event.preventDefault()
          // Stay in the column: a vertical arrow at the first row must not jump sideways to the start.
          if (current < 0) moveFocus(0)
          else if (current - COLUMNS >= 0) moveFocus(current - COLUMNS)
          break
        case 'Home':
          event.preventDefault()
          moveFocus(0)
          break
        case 'End':
          event.preventDefault()
          moveFocus(last)
          break
        default:
          break
      }
    },
    [moveFocus]
  )

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      <PopoverTrigger asChild>
        <InputGroupButton
          type="button"
          variant="ghost"
          size="xs"
          aria-haspopup="dialog"
          aria-label={value}
          className={cn('h-6 gap-1 rounded-md px-1.5 text-xs', open && 'bg-accent text-accent-foreground')}>
          <span className="leading-none">{value}</span>
          <ChevronDown className={cn('size-2.5 text-muted-foreground transition-transform', open && 'rotate-180')} />
        </InputGroupButton>
      </PopoverTrigger>
      <PopoverContent align="start" sideOffset={4} className="w-36 p-1">
        <div
          ref={gridRef}
          role="listbox"
          aria-label={t('settings.general.emoji_picker')}
          className="grid grid-cols-4 gap-1"
          onKeyDown={handleKeyDown}>
          {EMOJI_OPTIONS.map((emoji, index) => {
            const isSelected = emoji === value
            return (
              <button
                key={emoji}
                type="button"
                role="option"
                aria-selected={isSelected}
                tabIndex={index === activeIndex ? 0 : -1}
                onFocus={() => setActiveIndex(index)}
                onClick={() => {
                  onChange(emoji)
                  setOpen(false)
                }}
                className={cn(
                  'flex h-7 items-center justify-center rounded-md text-sm transition-colors hover:bg-accent',
                  'focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none focus-visible:forced-colors:[outline-style:solid] focus-visible:forced-colors:outline-2',
                  isSelected && 'bg-accent'
                )}>
                {emoji}
              </button>
            )
          })}
        </div>
      </PopoverContent>
    </Popover>
  )
}

export default EmojiPicker
