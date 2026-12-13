import { ChevronRight } from 'lucide-react'
import { motion } from 'motion/react'
import { type ReactNode, useId, useState } from 'react'

import { Button, ScrollArea } from '@cherrystudio/ui'
import { cn } from '@renderer/utils/style'

const DOCK_EASE = [0.23, 1, 0.32, 1] as const
const DOCK_CSS_EASE = `cubic-bezier(${DOCK_EASE.join(',')})`

interface ComposerDockCardProps {
  /** Header text; the header toggles the list open and closed in place. */
  title: ReactNode
  /** Controls at the header's end that act without expanding the card. */
  headerActions?: ReactNode
  children: ReactNode
}

/**
 * Folded card docked above the composer input. It starts collapsed to its header and expands its
 * list in place; a folded list stays out of keyboard navigation.
 */
export function ComposerDockCard({ title, headerActions, children }: ComposerDockCardProps) {
  const [isExpanded, setIsExpanded] = useState(false)
  const [shouldAnimate, setShouldAnimate] = useState(false)
  const listId = useId()
  const transition = {
    type: 'tween' as const,
    duration: shouldAnimate ? 0.2 : 0,
    ease: DOCK_EASE
  }

  return (
    <motion.div
      layout
      layoutDependency={isExpanded}
      transition={transition}
      className="relative mx-2 mb-1.5 border-[0.5px] border-border p-1.5 backdrop-blur"
      style={{
        borderRadius: 16,
        originY: 1,
        backgroundColor: 'color-mix(in srgb, var(--background) 88%, transparent)'
      }}>
      <motion.div
        layout="position"
        layoutDependency={isExpanded}
        transition={transition}
        className={cn('flex items-center justify-between px-1.5', isExpanded && 'pb-1')}>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="text-muted-foreground h-6 min-h-0 min-w-0 flex-1 justify-start gap-1 px-0 text-xs font-normal shadow-none transition-colors hover:bg-transparent"
          aria-expanded={isExpanded}
          aria-controls={listId}
          onClick={(event) => {
            setShouldAnimate(event.detail > 0 && !window.matchMedia?.('(prefers-reduced-motion: reduce)').matches)
            setIsExpanded((value) => !value)
          }}>
          {title}
          <span
            aria-hidden
            className="inline-flex shrink-0"
            style={{
              transform: isExpanded ? 'rotate(90deg)' : 'rotate(0deg)',
              transitionProperty: 'transform',
              transitionDuration: `${transition.duration}s`,
              transitionTimingFunction: DOCK_CSS_EASE
            }}>
            <ChevronRight className="size-3.5" />
          </span>
        </Button>
        {headerActions}
      </motion.div>
      <motion.div
        id={listId}
        aria-hidden={!isExpanded}
        inert={!isExpanded}
        layout="position"
        layoutDependency={isExpanded}
        transition={transition}
        className="relative"
        style={{ height: isExpanded ? 'auto' : 0 }}>
        {/* flow-root stops the scroll area's negative margin from collapsing into the dock when collapsed. */}
        <motion.div layout="position" layoutDependency={isExpanded} transition={transition} className="flow-root">
          {/* The cancelled 3px padding keeps the rows' focus halos inside the scroll viewport. */}
          <ScrollArea
            type="auto"
            className="-m-[3px] max-h-[calc(10rem+6px)] transition-[opacity,transform]"
            contentProps={{ className: 'p-[3px]' }}
            style={{
              opacity: isExpanded ? 1 : 0,
              transform: isExpanded ? 'translateY(0px)' : 'translateY(4px)',
              transitionDuration: `${transition.duration}s`,
              transitionTimingFunction: DOCK_CSS_EASE
            }}>
            {children}
          </ScrollArea>
        </motion.div>
      </motion.div>
    </motion.div>
  )
}
