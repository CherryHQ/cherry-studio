import { useEffect, useRef, useState } from 'react'

import { ConfirmDialog } from '@cherrystudio/ui'
import { loggerService } from '@logger'
import { ipcApi, useIpcOn } from '@renderer/ipc'
import type { AppQuitConfirmationRequestPayload } from '@shared/ipc/schemas/app'

const logger = loggerService.withContext('QuitConfirmationHost')

export function QuitConfirmationHost() {
  const [request, setRequest] = useState<AppQuitConfirmationRequestPayload | null>(null)
  const [isResponding, setIsResponding] = useState(false)
  const responding = useRef(false)

  function dismiss(requestId: string) {
    setRequest((current) => (current?.requestId === requestId ? null : current))
  }

  async function acknowledge(requestId: string) {
    try {
      if (await ipcApi.request('app.quit_confirmation.ack', { requestId })) return
    } catch (error) {
      logger.error('Failed to acknowledge quit confirmation', error as Error)
    }
    dismiss(requestId)
  }

  useIpcOn('app.quit_confirmation.requested', (payload) => {
    if (request?.requestId === payload.requestId) void acknowledge(payload.requestId)
    else setRequest(payload)
  })
  useIpcOn('app.quit_confirmation.ended', ({ requestId }) => dismiss(requestId))

  useEffect(() => {
    if (request) void acknowledge(request.requestId)
  }, [request])

  async function respond(requestId: string, decision: 'continue' | 'quit') {
    if (responding.current) return
    responding.current = true
    setIsResponding(true)
    try {
      await ipcApi.request('app.quit_confirmation.respond', { requestId, decision })
      dismiss(requestId)
    } catch (error) {
      logger.error('Failed to respond to quit confirmation', error as Error)
    } finally {
      responding.current = false
      setIsResponding(false)
    }
  }

  if (!request) return null
  return (
    <ConfirmDialog
      open
      title={request.title}
      description={
        <>
          <span className="block font-medium text-foreground">{request.message}</span>
          <span className="mt-1 block">{request.detail}</span>
        </>
      }
      cancelText={request.continueLabel}
      confirmText={request.quitLabel}
      destructive
      cancelDisabled={isResponding}
      confirmDisabled={isResponding}
      overlayClassName="z-[10010]"
      contentClassName="z-[10010]"
      onOpenChange={(open) => {
        if (!open) void respond(request.requestId, 'continue')
      }}
      onConfirm={async () => {
        await respond(request.requestId, 'quit')
        return false
      }}
    />
  )
}
