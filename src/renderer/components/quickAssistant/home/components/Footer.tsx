import { ArrowLeft, CircleArrowLeft, Copy, Loader2, Pin, Volume2 } from 'lucide-react'
import type { ButtonHTMLAttributes, FC, RefObject } from 'react'
import { useHotkeys } from 'react-hotkeys-hook'
import { useTranslation } from 'react-i18next'

import { Tooltip } from '@cherrystudio/ui'

interface FooterProps {
  route: string
  canUseBackspace?: boolean
  loading?: boolean
  setIsPinned: (isPinned: boolean) => void
  isPinned: boolean
  clearClipboard?: () => void
  onEsc: () => void
  onCopy?: () => void
  onReadAloud?: () => void
  shortcutScopeRef?: RefObject<HTMLDivElement | null>
}

const Footer: FC<FooterProps> = ({
  route,
  canUseBackspace,
  loading,
  clearClipboard,
  onEsc,
  setIsPinned,
  isPinned,
  onCopy,
  onReadAloud,
  shortcutScopeRef
}) => {
  const { t } = useTranslation()

  const shortcuts = shortcutScopeRef
    ? {
        enabled: (event: KeyboardEvent) =>
          event.target instanceof Node && !!shortcutScopeRef.current?.contains(event.target)
      }
    : undefined

  const canCopy = route !== 'home' && !loading && Boolean(onCopy)
  const copyShortcuts = { enabled: canCopy && (shortcuts?.enabled ?? true) }

  useHotkeys('esc', onEsc, shortcuts)
  useHotkeys('c', () => handleCopy(), copyShortcuts)

  const handleCopy = () => {
    if (!canCopy) return
    onCopy?.()
  }

  return (
    <div className="drag flex flex-row justify-between py-1.5 text-xs text-muted-foreground">
      <div className="flex items-center justify-center gap-1 text-xs text-muted-foreground">
        <FooterAction onClick={onEsc}>
          {loading ? (
            <Loader2 size={12} className="animate-spin text-error" />
          ) : (
            <CircleArrowLeft size={14} className="text-foreground" />
          )}
          {t('quickAssistant.footer.esc', {
            action: loading
              ? t('quickAssistant.footer.esc_pause')
              : route === 'home'
                ? t('quickAssistant.footer.esc_close')
                : t('quickAssistant.footer.esc_back')
          })}
        </FooterAction>
        {route === 'home' && !canUseBackspace && (
          <FooterAction onClick={() => clearClipboard!()}>
            <ArrowLeft size={14} />
            {t('quickAssistant.footer.backspace_clear')}
          </FooterAction>
        )}
        {canCopy && (
          <FooterAction onClick={handleCopy}>
            <Copy size={14} className="text-foreground" />
            {t('quickAssistant.footer.copy_last_message')}
          </FooterAction>
        )}
        {route !== 'home' && !loading && onReadAloud && (
          <FooterAction onClick={onReadAloud}>
            <Volume2 size={14} className="text-foreground" />
            {t('chat.message.read_aloud.label')}
          </FooterAction>
        )}
      </div>
      <button
        type="button"
        onClick={() => setIsPinned(!isPinned)}
        className="nodrag mr-1 flex items-center text-foreground transition-colors"
        aria-pressed={isPinned}
        aria-label={t('quickAssistant.tooltip.pin')}>
        <Tooltip placement="left" content={t('quickAssistant.tooltip.pin')} delay={800}>
          <Pin
            size={14}
            className={
              isPinned ? 'rotate-[40deg] text-primary transition-transform' : 'text-foreground transition-transform'
            }
          />
        </Tooltip>
      </button>
    </div>
  )
}

const FooterAction: FC<ButtonHTMLAttributes<HTMLButtonElement>> = ({ className, ...props }) => (
  <button
    type="button"
    className={`nodrag flex items-center gap-1 rounded px-1.5 py-0.5 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground ${className ?? ''}`}
    {...props}
  />
)

export default Footer
