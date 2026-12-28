import { ArrowUp } from 'lucide-react'
import type { FC, KeyboardEvent } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, Tooltip } from '@cherrystudio/ui'
import { TooltipLabelWithShortcut } from '@renderer/components/command'
import { useIsMinimalHome } from '@renderer/hooks/useMinimalMode'
import { cn } from '@renderer/utils/style'

interface Props {
  label?: string
  disabled: boolean
  onDisabledClick?: () => void
  sendMessage: () => void
  /** Resolved send shortcut label (e.g. "Enter", "⌘Enter") shown in the tooltip. */
  shortcutLabel: string
}

const SendMessageButton: FC<Props> = ({ disabled, onDisabledClick, sendMessage, label, shortcutLabel }) => {
  const { t } = useTranslation()
  const minimalHome = useIsMinimalHome()
  const sendLabel = label ?? t('chat.input.send')

  const handleClick = () => {
    if (disabled) {
      onDisabledClick?.()
      return
    }
    sendMessage()
  }

  const handleKeyDown = (e: KeyboardEvent<HTMLElement>) => {
    if (e.key !== 'Enter' && e.key !== ' ') return

    e.preventDefault()
    if (disabled) {
      onDisabledClick?.()
      return
    }

    sendMessage()
  }

  const trigger = (
    <span
      data-ui="chat.composer.action.send"
      className={cn(
        'flex shrink-0 items-center justify-center leading-none',
        minimalHome ? 'size-7 rounded-full' : 'size-7.5',
        minimalHome && disabled && 'bg-muted'
      )}
      onMouseDown={(event) => {
        // Pointer submission should keep focus in the composer.
        if (event.button === 0) event.preventDefault()
      }}
      onClick={handleClick}
      onKeyDown={handleKeyDown}
      role="button"
      aria-label={sendLabel}
      aria-disabled={disabled}
      tabIndex={disabled ? -1 : 0}
      style={{
        cursor: disabled ? 'not-allowed' : 'pointer',
        color: disabled ? 'var(--foreground-disabled)' : minimalHome ? undefined : 'var(--primary)',
        transition: minimalHome ? undefined : 'color 0.2s'
      }}>
      {minimalHome ? (
        <ArrowUp size={16} aria-hidden />
      ) : (
        <span className="flex size-5 items-center justify-center rounded-full bg-current" aria-hidden>
          <ArrowUp className="lucide-custom text-composer-surface" size={16} strokeWidth={2.5} />
        </span>
      )}
    </span>
  )

  return (
    // The send control owns tooltip focus and pointer handlers.
    <Tooltip
      asChild
      isDisabled={disabled || !shortcutLabel}
      content={<TooltipLabelWithShortcut label={sendLabel} shortcutLabel={shortcutLabel} />}>
      {minimalHome && !disabled ? (
        <Button
          asChild
          variant="emphasis"
          size="icon-sm"
          className="rounded-full focus-visible:inset-ring-1 focus-visible:inset-ring-ring">
          {trigger}
        </Button>
      ) : (
        trigger
      )}
    </Tooltip>
  )
}

export default SendMessageButton
