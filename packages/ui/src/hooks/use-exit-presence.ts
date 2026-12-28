import { useLayoutEffect, useReducer, useRef } from 'react'

import { DIALOG_UNMOUNT_DELAY_MS } from '@cherrystudio/ui/utils'

/** Retain the last non-null value until its exit animation has finished. */
export function useExitPresence<T>(value: T | null, durationMs = DIALOG_UNMOUNT_DELAY_MS) {
  const retainedValue = useRef(value)
  const [, refreshAfterExit] = useReducer((revision: number) => revision + 1, 0)

  useLayoutEffect(() => {
    if (value !== null) {
      retainedValue.current = value
      return
    }
    if (retainedValue.current === null) return

    const timer = setTimeout(() => {
      retainedValue.current = null
      refreshAfterExit()
    }, durationMs)
    return () => clearTimeout(timer)
  }, [durationMs, value])

  const presentValue = value !== null ? value : retainedValue.current
  return { value: presentValue, isPresent: presentValue !== null }
}
