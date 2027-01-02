import { useCallback, useEffect, useRef, useState } from 'react'

import { ConfirmDialog } from '@cherrystudio/ui'
import { loggerService } from '@logger'
import { ipcApi, useIpcOn } from '@renderer/ipc'
import type { AppQuitConfirmationRequestPayload } from '@shared/ipc/schemas/app'

const logger = loggerService.withContext('QuitConfirmationHost')

export function QuitConfirmationHost() {
  const [request, setRequest] = useState<AppQuitConfirmationRequestPayload | null>(null)
  const [layer, setLayer] = useState(0)
  const [isResponding, setIsResponding] = useState(false)
  const responding = useRef(false)

  function dismiss(requestId: string) {
    setRequest((current) => (current?.requestId === requestId ? null : current))
  }

  async function acknowledge(delivery: AppQuitConfirmationRequestPayload) {
    try {
      if (await ipcApi.request('app.quit_confirmation.ack', { requestId: delivery.requestId })) return
    } catch (error) {
      logger.error('Failed to acknowledge quit confirmation', error as Error)
    }
    setRequest((current) => (current === delivery ? null : current))
  }

  useIpcOn('app.quit_confirmation.requested', (payload) => {
    setRequest({ ...payload })
    if (request?.requestId !== payload.requestId) setLayer(0)
  })
  useIpcOn('app.quit_confirmation.ended', ({ requestId }) => dismiss(requestId))

  useEffect(() => {
    if (request) void acknowledge(request)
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

  // Radix hides earlier dialogs when a modal opens. Remount to reclaim focus and Escape.
  const observeDialog = useCallback(
    (node: HTMLSpanElement | null) => {
      if (isResponding || !node) return
      const dialog = node.closest<HTMLElement>('[role="dialog"]')
      if (!dialog) return
      if (dialog.isConnected && dialog.getAttribute('aria-hidden') === 'true') {
        setLayer((count) => count + 1)
        return
      }
      const observer = new MutationObserver(() => {
        if (!dialog.isConnected || dialog.getAttribute('aria-hidden') !== 'true') return
        observer.disconnect()
        setLayer((count) => count + 1)
      })
      observer.observe(dialog, { attributes: true, attributeFilter: ['aria-hidden'] })
      return () => observer.disconnect()
    },
    [isResponding]
  )

  if (!request) return null
  const layerClassName = layer > 0 ? 'z-[10010] data-[state=open]:animate-none!' : 'z-[10010]'
  return (
    <ConfirmDialog
      key={`${request.requestId}:${layer}`}
      open
      title={request.title}
      description={
        <>
          <span ref={observeDialog} className="block font-medium text-foreground">
            {request.message}
          </span>
          <span className="mt-1 block">{request.detail}</span>
        </>
      }
      cancelText={request.continueLabel}
      confirmText={request.quitLabel}
      destructive
      cancelDisabled={isResponding}
      confirmDisabled={isResponding}
      overlayClassName={layerClassName}
      contentClassName={layerClassName}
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
