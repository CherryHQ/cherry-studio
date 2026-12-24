import { SquarePen } from 'lucide-react'
import type { ComponentProps } from 'react'

import { cn } from '@renderer/utils/style'

type NewConversationIconProps = ComponentProps<typeof SquarePen>

// SquarePen's artwork spans 21/24 units, so it reads larger than nearby lucide icons (~20/24).
const OPTICAL_SCALE = 0.95

export default function NewConversationIcon({ className, style, ...props }: NewConversationIconProps) {
  return (
    <SquarePen
      aria-hidden
      className={cn('new-conversation-icon', className)}
      {...props}
      style={{ transform: `scale(${OPTICAL_SCALE})`, transformOrigin: 'center', ...style }}
    />
  )
}
