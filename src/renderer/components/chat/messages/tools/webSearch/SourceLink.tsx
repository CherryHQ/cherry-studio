import type { ReactNode } from 'react'

import { isSafeExternalUrl } from '@shared/utils/externalUrlSafety'

import { useOptionalMessageListActions } from '../../MessageListProvider'

/** Results use the normal external URL action without Markdown previews or favicon requests. */
export function SourceLink({ href, className, children }: { href: string; className?: string; children: ReactNode }) {
  const open = useOptionalMessageListActions('tool')?.openExternalUrl
  if (!open || !isSafeExternalUrl(href)) return <span className={className}>{children}</span>
  return (
    <a
      href={href}
      className={className}
      target="_blank"
      rel="noreferrer"
      onClick={(event) => {
        event.stopPropagation()
        if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
        event.preventDefault()
        void open(href)
      }}>
      {children}
    </a>
  )
}
