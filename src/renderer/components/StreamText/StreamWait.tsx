import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { PlaceholderShimmerText } from '@renderer/components/chat/messages/blocks/PlaceholderShimmerText'

export function StreamWait({ label }: { label?: string }) {
  const { t } = useTranslation()
  const [visible, setVisible] = useState(false)
  useEffect(() => {
    const timer = setTimeout(() => setVisible(true), 300)
    return () => clearTimeout(timer)
  }, [])
  return visible ? (
    <div
      role="status"
      data-testid="message-status-placeholder"
      className="flex min-h-7 w-fit items-center py-0.5 text-[13px] leading-5 font-normal text-muted-foreground select-none">
      <PlaceholderShimmerText data-testid="message-status-text">{label ?? t('stream.thinking')}</PlaceholderShimmerText>
    </div>
  ) : null
}
