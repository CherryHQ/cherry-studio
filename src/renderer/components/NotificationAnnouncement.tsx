import { useMemo } from 'react'

import type { NotificationTarget } from '@shared/data/types/notification'
import { announcementPlainText } from '@shared/utils/announcementMarkdown'

/** Collapsed plain-text preview. The expanded Markdown body renders outside the item button. */
export default function NotificationAnnouncement({
  id,
  announcement
}: {
  id: string
  announcement: Extract<NotificationTarget, { kind: 'announcement' }>
}) {
  const preview = useMemo(() => announcementPlainText(announcement.content), [announcement.content])
  return (
    <span
      id={`notification-${id}`}
      className="block max-h-[2lh] overflow-hidden whitespace-pre-wrap wrap-anywhere text-sm text-muted-foreground [mask-image:linear-gradient(to_bottom,black_75%,transparent)]">
      {preview}
    </span>
  )
}
