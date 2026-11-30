import { ArrowUp } from 'lucide-react'
import type { FC, KeyboardEvent } from 'react'
import { useTranslation } from 'react-i18next'

import { Tooltip } from '@cherrystudio/ui'
import { TooltipLabelWithShortcut } from '@renderer/components/command'
import { useMinimalMode } from '@renderer/hooks/useMinimalMode'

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
  const minimalMode = useMinimalMode()
  const sendLabel = label ?? t('chat.input.send')
  const disabledColor =
    minimalMode?.enabled && minimalMode.isHome ? 'var(--muted-foreground)' : 'var(--foreground-disabled)'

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

  return (
    // `asChild` keeps the send control itself as the trigger; the default wrapper would own the
    // hover/focus handlers, hiding the shortcut from keyboard and assistive-technology users.
    <Tooltip
      asChild
      isDisabled={disabled}
      content={<TooltipLabelWithShortcut label={sendLabel} shortcutLabel={shortcutLabel} />}>
      <span
        data-ui="chat.composer.action.send"
        className="flex size-7.5 shrink-0 items-center justify-center leading-none"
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
          color: disabled ? disabledColor : 'var(--primary)',
          transition: 'color 0.2s'
        }}>
        <span className="flex size-5 items-center justify-center rounded-full bg-current" aria-hidden>
          <ArrowUp className="lucide-custom text-composer-surface" size={16} strokeWidth={2.5} />
        </span>
      </span>
    </Tooltip>
  )
}

export default SendMessageButton
