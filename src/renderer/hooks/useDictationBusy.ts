import { useEffect, useState } from 'react'

import type { DictationSnapshot } from '@renderer/services/voice'

const SLOW_START_MS = 500

/**
 * Whether a dictation control shows its spinner: while audio is processed, speech files are prepared,
 * or startup takes noticeably long. Once shown during startup, it stays until recording begins.
 */
export function useDictationBusy({ phase, preparing }: Pick<DictationSnapshot, 'phase' | 'preparing'>): boolean {
  const starting = phase === 'starting'
  const [slowStart, setSlowStart] = useState(false)
  if (preparing && !slowStart) setSlowStart(true)
  if (!starting && slowStart) setSlowStart(false)

  useEffect(() => {
    if (!starting || slowStart) return
    const timer = setTimeout(() => setSlowStart(true), SLOW_START_MS)
    return () => clearTimeout(timer)
  }, [starting, slowStart])

  return phase === 'stopping' || phase === 'transcribing' || (starting && slowStart)
}
