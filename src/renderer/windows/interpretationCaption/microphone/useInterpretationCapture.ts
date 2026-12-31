import { useEffect, useRef } from 'react'

import { loggerService } from '@logger'
import { ipcApi, useIpcOn } from '@renderer/ipc'
import type { InterpretationCaptureRequest } from '@shared/ai/interpretation'

import { InterpretationCapture } from './InterpretationCapture'

const logger = loggerService.withContext('InterpretationCaption')

/** Follows main-process capture requests inside the caption window. */
export function useInterpretationCapture(): void {
  const activeRef = useRef<InterpretationCapture | undefined>(undefined)
  const generationRef = useRef(0)
  const chainRef = useRef<Promise<void>>(Promise.resolve())
  const receivedEventRef = useRef(false)

  const applyRequest = (request: InterpretationCaptureRequest | null) => {
    const previous = activeRef.current
    if (previous && previous.captureId === request?.captureId) return
    const generation = ++generationRef.current
    activeRef.current = undefined
    // Close now, not in the queue: the device may still be opening and must not come on after a pause.
    const closed = previous?.close()
    chainRef.current = chainRef.current.then(async () => {
      await closed
      if (generation !== generationRef.current || !request) return

      const capture = new InterpretationCapture(
        request.captureId,
        request.deviceId,
        (startFrame, samples) =>
          ipcApi.request('ai.interpretation.capture.write', { captureId: request.captureId, startFrame, samples }),
        (event) => {
          void ipcApi
            .request('ai.interpretation.capture.report', { captureId: request.captureId, event })
            .catch((error: unknown) => logger.warn('Failed to report capture event', error as Error))
        }
      )
      activeRef.current = capture
      // A device that never opens must not hold up the next request.
      void capture.start()
    })
  }

  // Subscribe before attach so a request pushed during attach is never dropped.
  useIpcOn('ai.interpretation.capture.requested', (request) => {
    receivedEventRef.current = true
    applyRequest(request)
  })

  useEffect(() => {
    let cancelled = false
    const onBeforeUnload = () => {
      generationRef.current += 1
      const current = activeRef.current
      activeRef.current = undefined
      void current?.close()
    }
    window.addEventListener('beforeunload', onBeforeUnload)

    ipcApi
      .request('ai.interpretation.capture.attach')
      .then((request) => {
        if (cancelled || receivedEventRef.current) return
        applyRequest(request)
      })
      .catch((error: unknown) => logger.error('Failed to attach interpretation capture', error as Error))

    return () => {
      cancelled = true
      window.removeEventListener('beforeunload', onBeforeUnload)
      onBeforeUnload()
    }
  }, [])
}
