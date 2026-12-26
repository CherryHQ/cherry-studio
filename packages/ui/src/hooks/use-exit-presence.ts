import { useEffect, useState } from 'react'

import { DIALOG_UNMOUNT_DELAY_MS } from '@cherrystudio/ui/utils'

/** Retain the last non-null value until its exit animation has finished. */
export function useExitPresence<T>(value: T | null, durationMs = DIALOG_UNMOUNT_DELAY_MS) {
  const [retainedValue, setRetainedValue] = useState<T | null>(value)

  if (value !== null && value !== retainedValue) {
    setRetainedValue(value)
  }

  useEffect(() => {
    if (value !== null || retainedValue === null) return

    const timer = setTimeout(() => setRetainedValue(null), durationMs)
    return () => clearTimeout(timer)
  }, [durationMs, retainedValue, value])

  const presentValue = value ?? retainedValue
  return {
    value: presentValue,
    isPresent: presentValue !== null
  }
}
