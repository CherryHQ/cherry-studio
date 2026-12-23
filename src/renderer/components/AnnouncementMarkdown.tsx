import { createElement, type MouseEvent, type ReactNode, useMemo } from 'react'

import { loggerService } from '@logger'
import { ipcApi } from '@renderer/ipc'
import { cn } from '@renderer/utils/style'
import { renderAnnouncementMarkdown } from '@shared/utils/announcementMarkdown'

const logger = loggerService.withContext('AnnouncementMarkdown')

const openLink = (href: string) => (event: MouseEvent) => {
  event.preventDefault()
  void ipcApi
    .request('system.shell.open_website', href)
    .catch((error) => logger.error('Failed to open announcement link', error as Error))
}

/** Renders official announcement Markdown with the same rules as the Ops console preview. */
export default function AnnouncementMarkdown({
  id,
  content,
  className
}: {
  id?: string
  content: string
  className?: string
}) {
  return useMemo(
    () =>
      renderAnnouncementMarkdown<ReactNode>(content, {
        createElement: (type, props, ...children) => createElement(type, props, ...children),
        rootProps: {
          id,
          className: cn(
            'wrap-anywhere text-muted-foreground text-sm leading-6',
            '[&>*:first-child]:mt-0 [&>*:last-child]:mb-0 [&_blockquote]:my-2 [&_ol]:my-2 [&_p]:my-2 [&_pre]:my-2 [&_ul]:my-2',
            '[&_h3]:mt-3 [&_h3]:mb-1 [&_h3]:font-semibold [&_h3]:text-[15px] [&_h3]:text-foreground',
            '[&_h4]:mt-3 [&_h4]:mb-1 [&_h4]:font-semibold [&_h4]:text-foreground [&_h4]:text-sm',
            '[&_h5]:mt-2 [&_h5]:mb-1 [&_h5]:font-medium [&_h5]:text-foreground [&_h5]:text-sm',
            '[&_strong]:font-semibold [&_strong]:text-foreground [&_del]:opacity-70',
            '[&_ol]:list-outside [&_ol]:list-decimal! [&_ol]:pl-5 [&_ul]:list-outside [&_ul]:list-disc! [&_ul]:pl-5 [&_li>p]:my-1',
            '[&_a]:text-link [&_a]:underline [&_a]:underline-offset-2',
            '[&_code]:rounded-sm [&_code]:bg-background-subtle [&_code]:px-1 [&_code]:font-mono [&_code]:text-xs',
            '[&_pre]:whitespace-pre-wrap [&_pre]:rounded-md [&_pre]:bg-background-subtle [&_pre]:p-2 [&_pre_code]:bg-transparent [&_pre_code]:p-0',
            '[&_blockquote]:border-border [&_blockquote]:border-l-2 [&_blockquote]:pl-3',
            '[&_hr]:my-3 [&_hr]:border-border-subtle',
            className
          )
        },
        linkProps: (href) => ({ onClick: openLink(href) })
      }),
    [className, content, id]
  )
}
