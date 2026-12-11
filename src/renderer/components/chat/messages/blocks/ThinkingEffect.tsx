import { ChevronDown } from 'lucide-react'
import React from 'react'

import { cn } from '@cherrystudio/ui/lib/utils'

interface Props {
  thinkingTimeText: React.ReactNode
  /** Optional node rendered before the title text (used for the flat-step status mark). */
  leading?: React.ReactNode
  /** Optional node rendered between the title text and the chevron (used for the copy button). */
  trailing?: React.ReactNode
  /** Whether the thinking content panel is currently expanded. Controls chevron orientation. */
  isExpanded?: boolean
  showChevron?: boolean
  /** Dense single-line row height for flat steps. */
  dense?: boolean
}

const ThinkingEffect: React.FC<Props> = ({
  thinkingTimeText,
  leading,
  trailing,
  isExpanded = false,
  showChevron = true,
  dense = false
}) => {
  return (
    <div
      className={cn(
        'pointer-events-none relative flex w-full items-center overflow-hidden rounded-lg text-[13px] text-muted-foreground select-none',
        dense ? 'min-h-[22px] gap-1.5' : 'min-h-7 gap-1 py-0.5'
      )}>
      {leading && <span className="mr-1 flex shrink-0">{leading}</span>}
      <div className="flex shrink-0 items-center">
        <div className="truncate text-[13px] leading-5 font-normal text-muted-foreground">{thinkingTimeText}</div>
      </div>
      {trailing}
      {showChevron && (
        <ChevronDown
          aria-hidden="true"
          className={cn(
            'ml-auto size-3.5 shrink-0 opacity-60 transition-[transform,opacity] motion-reduce:transition-none group-hover/thought:opacity-100',
            isExpanded && 'rotate-180'
          )}
        />
      )}
    </div>
  )
}

export default ThinkingEffect
