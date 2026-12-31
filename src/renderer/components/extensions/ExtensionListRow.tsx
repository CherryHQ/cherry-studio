import { type MouseEvent, type ReactNode, useId } from 'react'

import { Button } from '@cherrystudio/ui'
import { OverflowTitle } from '@renderer/components/OverflowTitle'
import { cn } from '@renderer/utils/style'

export interface ExtensionListRowProps {
  icon: ReactNode
  name: string
  /** Short facts shown after the name, such as a type or a count. */
  meta?: ReactNode
  description?: ReactNode
  /** Lets the description be selected instead of opening the row. */
  selectableDescription?: boolean
  /** Greys out the name of something that is installed but turned off. */
  muted?: boolean
  onOpen: (event: MouseEvent<HTMLButtonElement>) => void
  action: ReactNode
  children?: ReactNode
  'data-testid'?: string
}

/** One extension on a line: icon, name, description and actions, without borders or dividers. */
export function ExtensionListRow({
  icon,
  name,
  meta,
  description,
  selectableDescription = false,
  muted = false,
  onOpen,
  action,
  children,
  ...props
}: ExtensionListRowProps) {
  const nameId = useId()
  const descriptionId = useId()
  return (
    <div
      {...props}
      className={cn(
        // Actions wrap below the text when zoom leaves too little width for both.
        'relative isolate flex h-full min-h-16 min-w-0 flex-wrap items-center gap-x-3 gap-y-1 py-3',
        // The hover ground reaches past the content so that names stay aligned with the page heading.
        "before:absolute before:-inset-x-3 before:inset-y-0.5 before:-z-10 before:rounded-xl before:transition-colors before:content-['']",
        'focus-within:before:bg-accent/50 hover:before:bg-accent/50',
        'has-[[data-row-trigger]:focus-visible]:before:outline-2 has-[[data-row-trigger]:focus-visible]:before:outline-ring/50'
      )}>
      <div className="flex min-w-0 flex-1 basis-48 items-center gap-3">
        {icon}
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-baseline gap-2">
            <Button
              variant="ghost"
              data-row-trigger
              aria-labelledby={description ? `${nameId} ${descriptionId}` : nameId}
              className="h-auto min-h-0 max-w-full min-w-8 shrink-[999] justify-start p-0 text-left text-sm leading-5 font-medium after:absolute after:-inset-x-3 after:inset-y-0 after:content-[''] hover:bg-transparent focus-visible:bg-transparent focus-visible:outline-none"
              onClick={onOpen}>
              <OverflowTitle title={name}>
                <span id={nameId} className={cn('truncate', muted && 'text-muted-foreground')}>
                  {name}
                </span>
              </OverflowTitle>
            </Button>
            {meta ? (
              <span className="relative z-10 min-w-0 text-xs text-muted-foreground tabular-nums">{meta}</span>
            ) : null}
          </div>
          {description ? (
            <p
              id={descriptionId}
              className={cn(
                'mt-0.5 line-clamp-1 text-xs leading-4.5 font-normal break-all whitespace-normal text-muted-foreground',
                selectableDescription && 'relative z-10 cursor-text select-text'
              )}>
              {description}
            </p>
          ) : null}
          {children}
        </div>
      </div>
      <div className="relative z-10 ml-auto flex shrink-0 items-center gap-1.5">{action}</div>
    </div>
  )
}
