import * as React from 'react'

import { cn } from '@cherrystudio/ui/lib/utils'

type ControlSlotProps = React.ComponentProps<'span'>

/**
 * Single-line-tall (`1lh`) flex slot that centers an inline control
 * (Checkbox, RadioGroupItem, or leading icon) against the first line of
 * adjacent text, regardless of label wrapping, control size, or font size.
 */
function ControlSlot({ className, ...props }: ControlSlotProps) {
  return (
    <span data-slot="control-slot" className={cn('inline-flex h-[1lh] shrink-0 items-center', className)} {...props} />
  )
}

type ControlRowBaseProps = {
  /** Leading control rendered inside a `1lh`-tall centered slot (e.g. Checkbox or RadioGroupItem). */
  control: React.ReactNode
  /** Optional className forwarded to the `1lh` control slot wrapper. */
  slotClassName?: string
}

type ControlRowLabelProps = ControlRowBaseProps & {
  as?: 'label'
} & React.ComponentProps<'label'>

type ControlRowDivProps = ControlRowBaseProps & {
  as: 'div'
} & React.ComponentProps<'div'>

type ControlRowProps = ControlRowLabelProps | ControlRowDivProps

// `[&_[data-slot=label]]:leading-[inherit]` overrides Label's `leading-none` so
// wrapped Labels keep readable leading and share the row's `1lh` with ControlSlot.
const CONTROL_ROW_BASE_CLASS = 'flex items-start gap-2 text-sm [&_[data-slot=label]]:leading-[inherit]'

function ControlRow(props: ControlRowProps) {
  if (props.as === 'div') {
    const { as, control, slotClassName, className, children, ...rest } = props
    void as
    return (
      <div data-slot="control-row" className={cn(CONTROL_ROW_BASE_CLASS, className)} {...rest}>
        <ControlSlot className={slotClassName}>{control}</ControlSlot>
        {children}
      </div>
    )
  }

  const { as, control, slotClassName, className, children, ...rest } = props
  void as
  return (
    <label
      data-slot="control-row"
      className={cn(
        CONTROL_ROW_BASE_CLASS,
        'cursor-pointer has-[>[data-slot=control-slot]_[data-disabled]]:cursor-not-allowed',
        className
      )}
      {...rest}>
      <ControlSlot className={slotClassName}>{control}</ControlSlot>
      {children}
    </label>
  )
}

export { ControlRow, ControlSlot }
export type { ControlRowProps, ControlSlotProps }
