import { Bot, Building2, Clock, User } from 'lucide-react'
import type { FC, ReactNode } from 'react'
import { useTranslation } from 'react-i18next'

import { useMultiplePreferences, usePreference } from '@data/hooks/usePreference'
import { loggerService } from '@logger'
import { cn } from '@renderer/utils/style'

import { resolveMessageBackgroundFill } from '../messages/frame/messageChrome'

/**
 * Interactive preview for the message chrome display options (Refs #12917, spec:
 * .agents/notes/proposed/feature/2026-11-28-message-chrome-display-options.md).
 * Each of the seven display choices is toggled on the sample messages themselves;
 * hidden elements keep a discoverable restore affordance.
 */
const PLACEHOLDER_ICON_CLASS = 'size-3.5 text-foreground-tertiary'

const ChromeToggle: FC<{
  checked: boolean
  label: string
  onToggle: () => void
  className?: string
  children: ReactNode
}> = ({ checked, label, onToggle, className, children }) => (
  <button
    type="button"
    role="switch"
    aria-checked={checked}
    aria-label={label}
    onClick={onToggle}
    className={cn(
      'cursor-pointer rounded-full outline-none transition-all focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring',
      checked
        ? 'border border-solid border-primary/50'
        : 'border border-dashed border-foreground-tertiary/60 opacity-70 hover:opacity-100',
      className
    )}>
    {children}
  </button>
)

const logger = loggerService.withContext('MessageChromePreview')

const MessageChromePreview: FC = () => {
  const { t } = useTranslation()
  const [messageStyle] = usePreference('chat.message.style')
  const [avatarUser, setAvatarUser] = usePreference('chat.message.chrome.avatar.user')
  const [avatarAssistant, setAvatarAssistant] = usePreference('chat.message.chrome.avatar.assistant')
  const [providerName, setProviderName] = usePreference('chat.message.chrome.provider_name')
  const [backgrounds, setBackgrounds] = useMultiplePreferences({
    user: 'chat.message.chrome.background.user',
    assistant: 'chat.message.chrome.background.assistant'
  })
  const [timestampUser, setTimestampUser] = usePreference('chat.message.chrome.timestamp.user')
  const [timestampAssistant, setTimestampAssistant] = usePreference('chat.message.chrome.timestamp.assistant')

  const userFill = resolveMessageBackgroundFill(backgrounds.user, messageStyle, 'user')
  const assistantFill = resolveMessageBackgroundFill(backgrounds.assistant, messageStyle, 'assistant')

  const avatarChip = (side: 'user' | 'assistant') => {
    const shown = side === 'user' ? avatarUser : avatarAssistant
    const set = side === 'user' ? setAvatarUser : setAvatarAssistant
    const Icon = side === 'user' ? User : Bot
    return (
      <ChromeToggle
        checked={shown}
        label={t(`settings.messages.chrome.avatar.${side}`)}
        onToggle={() => void set(!shown)}
        className="flex size-6 shrink-0 items-center justify-center self-start">
        {shown ? (
          <span
            aria-hidden
            className={cn(
              'flex size-6 items-center justify-center rounded-full text-[10px] font-semibold',
              side === 'user' ? 'bg-[var(--chat-user)]' : 'bg-accent'
            )}>
            {side === 'user' ? 'Y' : 'M'}
          </span>
        ) : (
          <Icon aria-hidden className={PLACEHOLDER_ICON_CLASS} />
        )}
      </ChromeToggle>
    )
  }

  const timestampChip = (side: 'user' | 'assistant') => {
    const shown = side === 'user' ? timestampUser : timestampAssistant
    const set = side === 'user' ? setTimestampUser : setTimestampAssistant
    return (
      <ChromeToggle
        checked={shown}
        label={t(`settings.messages.chrome.timestamp.${side}`)}
        onToggle={() => void set(!shown)}
        className="px-1 text-[10px] leading-4 text-foreground-tertiary">
        {shown ? '12:34' : <Clock aria-hidden className={PLACEHOLDER_ICON_CLASS} />}
      </ChromeToggle>
    )
  }

  const backgroundChip = (side: 'user' | 'assistant', text: string) => {
    const fill = side === 'user' ? userFill : assistantFill
    return (
      <ChromeToggle
        checked={fill}
        label={t(`settings.messages.chrome.background.${side}`)}
        onToggle={() => void setBackgrounds(side === 'user' ? { user: !fill } : { assistant: !fill })}
        className={cn(
          'max-w-full rounded-[10px] px-3 py-1.5 text-left text-xs leading-5',
          fill ? (side === 'user' ? 'bg-[var(--chat-user)]' : 'bg-[var(--chat-assistant)]') : 'bg-transparent'
        )}>
        <span className="text-foreground">{text}</span>
      </ChromeToggle>
    )
  }

  return (
    <div className="flex flex-col gap-1">
      <div className="message-chrome-preview flex w-full flex-col gap-3 rounded-[10px] border border-border bg-[var(--chat-message-well)] p-3">
        {/* Assistant sample */}
        <div className="flex items-start gap-2">
          {avatarChip('assistant')}
          <div className="flex min-w-0 flex-col items-start gap-0.5">
            <div className="flex items-center gap-1.5">
              <span className="text-xs font-semibold leading-4">{t('common.model')}</span>
              <ChromeToggle
                checked={providerName}
                label={t('settings.messages.chrome.provider_name')}
                onToggle={() => void setProviderName(!providerName)}
                className="px-1 text-[10px] leading-4 text-foreground-tertiary">
                {providerName ? (
                  t('settings.messages.chrome.sample_provider')
                ) : (
                  <Building2 aria-hidden className={PLACEHOLDER_ICON_CLASS} />
                )}
              </ChromeToggle>
              {timestampChip('assistant')}
            </div>
            {backgroundChip('assistant', t('settings.messages.chrome.sample_assistant'))}
          </div>
        </div>
        {/* User sample */}
        <div className="flex items-start justify-end gap-2">
          <div className="flex min-w-0 flex-col items-end gap-0.5">
            <div className="flex items-center gap-1.5">
              <span className="text-xs font-semibold leading-4">{t('common.you')}</span>
              {timestampChip('user')}
            </div>
            {backgroundChip('user', t('settings.messages.chrome.sample_user'))}
          </div>
          {avatarChip('user')}
        </div>
      </div>
      {(backgrounds.user !== null || backgrounds.assistant !== null) && (
        <button
          type="button"
          className="cursor-pointer self-start text-xs text-link hover:underline focus-visible:underline focus-visible:outline-none"
          onClick={() => {
            setBackgrounds({ user: null, assistant: null }).catch((error: unknown) =>
              logger.error('Failed to reset message backgrounds', error as Error)
            )
          }}>
          {t('settings.messages.chrome.use_message_style')}
        </button>
      )}
    </div>
  )
}

export default MessageChromePreview
