import { useEffect, useRef } from 'react'

import { loggerService } from '@logger'
import { ipcApi, useIpcOn } from '@renderer/ipc'
import { InterpretationCapture } from '@renderer/services/interpretation'
import { answerSystemSoundCheck } from '@renderer/services/voice'
import type { InterpretationCaptureRequest, InterpretationSoundSource } from '@shared/ai/interpretation'

const logger = loggerService.withContext('InterpretationCaption')

const SOURCES: readonly InterpretationSoundSource[] = ['microphone', 'system']

/** The captures of one source, which follow each other. */
class CaptureSlot {
  private captureId?: string
  private active?: InterpretationCapture
  private generation = 0
  private queue: Promise<void> = Promise.resolve()

  apply(request: InterpretationCaptureRequest | undefined): void {
    if (this.captureId === request?.captureId) return
    this.captureId = request?.captureId
    const generation = ++this.generation
    // Close now, not in the queue: the device may still be opening and must not come on after a pause.
    const closed = this.active?.close()
    this.active = undefined
    this.queue = this.queue.then(async () => {
      await closed
      if (generation !== this.generation || !request) return

      const { captureId } = request
      this.active = new InterpretationCapture(
        request,
        (chunk) => ipcApi.request('ai.interpretation.capture.write', { captureId, ...chunk }),
        (event) => {
          void ipcApi
            .request('ai.interpretation.capture.report', { captureId, event })
            .catch((error: unknown) => logger.warn('Failed to report capture event', error as Error))
        }
      )
      // A device that never opens must not hold up the next request.
      void this.active.start()
    })
  }
}

/** Follows main-process capture requests inside the caption window. */
export function useInterpretationCapture(): void {
  const slotsRef = useRef({ microphone: new CaptureSlot(), system: new CaptureSlot() })
  const receivedEventRef = useRef(false)

  const applyRequests = (requests: readonly InterpretationCaptureRequest[]) => {
    for (const source of SOURCES) slotsRef.current[source].apply(requests.find((request) => request.source === source))
  }

  // Subscribe before attach so a request pushed during attach is never dropped.
  useIpcOn('ai.interpretation.capture.requested', (requests) => {
    receivedEventRef.current = true
    applyRequests(requests)
  })
  useIpcOn('ai.interpretation.system_sound.check_requested', ({ checkId }) => {
    void answerSystemSoundCheck(checkId).catch((error: unknown) =>
      logger.error('Failed to check system sound', error as Error)
    )
  })

  useEffect(() => {
    let cancelled = false
    const slots = slotsRef.current
    const closeAll = () => {
      for (const source of SOURCES) slots[source].apply(undefined)
    }
    window.addEventListener('beforeunload', closeAll)

    ipcApi
      .request('ai.interpretation.capture.attach')
      .then((requests) => {
        if (cancelled || receivedEventRef.current) return
        applyRequests(requests)
      })
      .catch((error: unknown) => logger.error('Failed to attach interpretation capture', error as Error))

    return () => {
      cancelled = true
      window.removeEventListener('beforeunload', closeAll)
      closeAll()
    }
  }, [])
}
