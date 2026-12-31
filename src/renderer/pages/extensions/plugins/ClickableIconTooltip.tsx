import { type ComponentType, useState } from 'react'

import type { InfoTooltip } from '@cherrystudio/ui'

interface Props {
  readonly icon: ComponentType<Parameters<typeof InfoTooltip>[0]>
  readonly content: string
}

/** An icon whose tooltip opens on hover, keyboard focus and click. */
export function ClickableIconTooltip({ icon: Icon, content }: Props) {
  const [open, setOpen] = useState(false)
  return (
    <Icon
      content={content}
      isOpen={open}
      onOpenChange={setOpen}
      onClick={(event) => {
        // The tooltip closes itself on a click that is not prevented.
        event.preventDefault()
        setOpen(true)
      }}
    />
  )
}
