import { useEffect, useState } from 'react'

import { loggerService } from '@logger'
import { ipcApi, useIpcOn } from '@renderer/ipc'
import type { InterpretationCaptureStatus, InterpretationSoundSource } from '@shared/ai/interpretation'

const logger = loggerService.withContext('InterpretationCaption')

/** The source that the session goes on without, until it is heard again. */
export function useLostSource(): InterpretationSoundSource | undefined {
  const [status, setStatus] = useState<Partial<Record<InterpretationSoundSource, InterpretationCaptureStatus>>>({})

  useIpcOn('ai.interpretation.microphone.state_changed', ({ capture }) =>
    setStatus((current) => ({ ...current, microphone: capture }))
  )
  useIpcOn('ai.interpretation.system_sound.state_changed', ({ capture }) =>
    setStatus((current) => ({ ...current, system: capture }))
  )

  useEffect(() => {
    let cancelled = false
    Promise.all([
      ipcApi.request('ai.interpretation.microphone.get_state'),
      ipcApi.request('ai.interpretation.system_sound.get_state')
    ])
      .then(([microphone, system]) => {
        // An event that arrived meanwhile is newer.
        if (!cancelled) setStatus((current) => ({ microphone: microphone.capture, system: system.capture, ...current }))
      })
      .catch((error: unknown) => logger.error('Failed to read the state of the sources', error as Error))
    return () => {
      cancelled = true
    }
  }, [])

  if (status.microphone === 'lost') return 'microphone'
  return status.system === 'lost' ? 'system' : undefined
}
