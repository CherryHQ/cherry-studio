import { Check, Copy } from 'lucide-react'
import React from 'react'
import { useTranslation } from 'react-i18next'

import { Button } from '@cherrystudio/ui'
import { useTemporaryValue } from '@renderer/hooks/useTemporaryValue'
import { openRoute } from '@renderer/services/mainWindowNavigation'
import type { Citation } from '@renderer/types/message'
import { clampSurrogateBoundary } from '@shared/utils/text'
import { isHttpUrl } from '@shared/utils/url'

import { useOptionalMessageListActions } from '../messages/MessageListProvider'
import type { MessageListActions } from '../messages/types'

export type CitationCopyActions = Pick<MessageListActions, 'copyText' | 'notifyError'>
export type CitationPanelActions = CitationCopyActions & {
  openBrowserUrl?: MessageListActions['openBrowserUrl']
  openPath?: (path: string) => void | Promise<void>
}

export const truncateText = (text: string, maxLength = 100) =>
  text.length > maxLength ? `${text.slice(0, clampSurrogateBoundary(text, maxLength))}...` : text

export const getCitationHostname = (citation: Citation) => {
  if (!citation.url) return undefined
  try {
    return new URL(citation.url).hostname
  } catch {
    return undefined
  }
}

export const handleLinkClick = (
  url: string,
  event: React.MouseEvent,
  actions?: {
    openBrowserUrl?: MessageListActions['openBrowserUrl']
    openPath?: (path: string) => void | Promise<void>
  }
) => {
  if (!url || (event.button !== 0 && event.button !== 1)) return
  if (isHttpUrl(url)) {
    event.preventDefault()
    if (event.button === 0 && actions?.openBrowserUrl) actions.openBrowserUrl(url)
    else openRoute('/app/browser', { url })
    return
  }

  if (event.button !== 0 || !actions?.openPath) return
  event.preventDefault()
  void actions.openPath(url)
}

export const CopyButton: React.FC<{ content: string; actions?: CitationCopyActions }> = ({
  content,
  actions: injectedActions
}) => {
  const [copied, setCopied] = useTemporaryValue(false, 2000)
  const { t } = useTranslation()
  const actions = useOptionalMessageListActions()
  const copyText = injectedActions?.copyText ?? actions?.copyText
  const notifyError = injectedActions?.notifyError ?? actions?.notifyError

  const handleCopy = () => {
    if (!content || !copyText) return
    Promise.resolve(copyText(content, { successMessage: t('common.copied') }))
      .then(() => setCopied(true))
      .catch(() => {
        notifyError?.(t('message.copy.failed'))
      })
  }

  if (!copyText) return null

  return (
    <Button
      type="button"
      variant="ghost"
      size="icon-sm"
      aria-label={t('common.copy')}
      className="absolute top-1/2 right-0 size-5.5 -translate-y-1/2 p-1 text-muted-foreground opacity-0 transition-opacity duration-300 group-hover:opacity-100 hover:bg-muted focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-ring"
      onClick={handleCopy}>
      {copied ? <Check className="size-3.5" aria-hidden /> : <Copy className="size-3.5" aria-hidden />}
    </Button>
  )
}
