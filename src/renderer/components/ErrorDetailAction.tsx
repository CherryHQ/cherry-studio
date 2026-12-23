import { type ReactNode, useEffect, useRef } from 'react'

import { ErrorDetailLink } from '@renderer/components/ErrorDetailLink'
import { useErrorDetailOpener } from '@renderer/hooks/useErrorDetailOpener'
import type { InlineErrorDetailInput } from '@renderer/services/AppErrorDetailService'

interface ErrorDetailActionProps extends InlineErrorDetailInput {
  /** The cause is still loading; a click waits for it instead of opening a placeholder occurrence. */
  readonly pending?: boolean
  /** Names the fault when one surface lists several detail entries; defaults to 「详情」. */
  readonly label?: ReactNode
}

export function ErrorDetailAction({ pending = false, label, ...input }: ErrorDetailActionProps) {
  const open = useErrorDetailOpener(input)
  const deferredRef = useRef(false)

  useEffect(() => {
    if (pending || !deferredRef.current) return
    deferredRef.current = false
    open()
  })

  return (
    <ErrorDetailLink
      label={label}
      onClick={() => {
        if (pending) deferredRef.current = true
        else open()
      }}
    />
  )
}
