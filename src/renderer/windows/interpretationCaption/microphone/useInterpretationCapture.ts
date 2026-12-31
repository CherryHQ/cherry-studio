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
    const generation = ++generationRef.current
    chainRef.current = chainRef.current.then(async () => {
      const previous = activeRef.current
      if (previous && previous.captureId === request?.captureId) return
      activeRef.current = undefined
      await previous?.close()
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
      await capture.start()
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
