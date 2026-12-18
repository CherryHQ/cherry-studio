import type { ComponentProps } from 'react'

import { Textarea } from '@cherrystudio/ui'

/** Shares the active composer surface. The normal draft stays in its inert layer. */
export function DecisionEditor(props: ComponentProps<typeof Textarea.Input>) {
  return (
    <Textarea.Input
      {...props}
      rows={1}
      className="field-sizing-content max-h-32 min-h-8 min-w-0 flex-1 resize-none rounded-none border-0 bg-transparent px-1 py-1.5 text-sm leading-5 shadow-none outline-none focus-visible:border-0 focus-visible:ring-0 dark:bg-transparent"
    />
  )
}
