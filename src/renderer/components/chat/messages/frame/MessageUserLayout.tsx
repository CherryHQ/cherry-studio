import type { ReactNode } from 'react'
import { useTranslation } from 'react-i18next'

import { cn } from '@cherrystudio/ui/lib/utils'

import { useMessageListMeta, useMessageRenderConfig } from '../MessageListProvider'
import MessageAvatar from './MessageAvatar'

/** User content geometry shared by submitted messages and transient attachments. */
export function MessageUserLayout({ children }: { children: ReactNode }) {
  const config = useMessageRenderConfig()
  const meta = useMessageListMeta()
  const { t } = useTranslation()
  const bubble = config.messageStyle === 'bubble'
  const showAuthor = !bubble && config.presentation !== 'simplified'
  return (
    <div className={cn('flex w-full', bubble && 'justify-end')}>
      <div
        className={cn(
          'flex min-w-0 items-start gap-2.5',
          bubble ? 'max-w-[calc(100%-2.5rem)] justify-end has-[.code-block]:w-full' : 'w-full'
        )}>
        {showAuthor && <MessageAvatar avatar={meta.userProfile?.avatar} />}
        <div className={cn('flex min-w-0 flex-1 flex-col', bubble && 'items-end')}>
          {showAuthor && (
            <div className="mb-2 truncate text-[14.5px] leading-5 font-semibold text-foreground">
              {config.userName || t('common.you')}
            </div>
          )}
          {children}
        </div>
      </div>
    </div>
  )
}
