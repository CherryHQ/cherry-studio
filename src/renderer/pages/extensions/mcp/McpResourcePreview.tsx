import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Alert, Button, Spinner } from '@cherrystudio/ui'
import { loggerService } from '@logger'
import { ipcApi } from '@renderer/ipc'
import type { OutputFor } from '@shared/ipc/types'
import type { EventPayload } from '@shared/ipc/types'

const logger = loggerService.withContext('McpResourcePreview')

type PreviewProps = { serverId: string; uri: string }

export default function McpResourcePreview({ serverId, uri }: PreviewProps) {
  return <ResourcePreview key={`${serverId}\0${uri}`} serverId={serverId} uri={uri} />
}

function ResourcePreview({ serverId, uri }: PreviewProps) {
  const { t } = useTranslation()
  const [preview, setPreview] = useState<OutputFor<'mcp.server.read_resource_preview'>>()
  const [failed, setFailed] = useState(false)
  const [revision, setRevision] = useState(0)
  const [subscription, setSubscription] =
    useState<Exclude<EventPayload<'mcp.resource.changed'>['state'], 'updated'>>('reconnecting')

  const retryObservation = useRef<(() => void) | undefined>(undefined)

  useEffect(() => {
    let requestId: string
    let active = true
    const updateSubscription = (state: typeof subscription) => {
      retryObservation.current = state === 'closed' ? observe : undefined
      setSubscription(state)
    }
    const observe = () => {
      if (requestId) void ipcApi.request('mcp.request.cancel', { requestId }).catch(() => undefined)
      requestId = crypto.randomUUID()
      const currentRequestId = requestId
      updateSubscription('reconnecting')
      void ipcApi.request('mcp.resource.observe', { serverId, uri, requestId }).catch(() => {
        if (active && requestId === currentRequestId) updateSubscription('closed')
      })
    }
    const unsubscribe = ipcApi.on('mcp.resource.changed', (event) => {
      if (event.requestId !== requestId || !active) return
      if (event.state === 'updated' || event.state === 'subscribed') setRevision((value) => value + 1)
      if (event.state !== 'updated') updateSubscription(event.state)
    })
    // McpSettings owns the catalog observation for both resource and template previews.
    const unsubscribeCatalog = ipcApi.on('mcp.catalog.changed', (event) => {
      if (!active || event.serverId !== serverId || event.kind !== 'resources') return
      observe()
      setRevision((value) => value + 1)
    })
    observe()
    return () => {
      active = false
      retryObservation.current = undefined
      unsubscribe()
      unsubscribeCatalog()
      void ipcApi.request('mcp.request.cancel', { requestId }).catch(() => undefined)
    }
  }, [serverId, uri])

  useEffect(() => {
    const requestId = crypto.randomUUID()
    let active = true
    setFailed(false)
    void ipcApi
      .request('mcp.server.read_resource_preview', {
        serverId,
        uri,
        requestId,
        maxChars: 16_384,
        refresh: revision > 0
      })
      .then(
        (result) => {
          if (active) setPreview(result)
        },
        (error) => {
          if (active) {
            setFailed(true)
            logger.warn('MCP resource preview failed', { serverId, error })
          }
        }
      )
    return () => {
      active = false
      void ipcApi.request('mcp.request.cancel', { requestId }).catch(() => undefined)
    }
  }, [serverId, uri, revision])

  return (
    <section className="flex flex-col gap-2 py-2" aria-label={t('common.preview')}>
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs text-muted-foreground">
          {
            {
              subscribed: t('settings.mcp.observation.subscribed'),
              reconnecting: t('settings.mcp.observation.reconnecting'),
              unsupported: t('settings.mcp.observation.unsupported'),
              closed: t('settings.mcp.observation.closed')
            }[subscription]
          }
        </span>
        <Button
          size="sm"
          variant="ghost"
          onClick={() => {
            retryObservation.current?.()
            setRevision((value) => value + 1)
          }}>
          {t('common.refresh')}
        </Button>
      </div>
      {failed && !preview ? (
        <Alert type="error" message={t('common.error')} />
      ) : !preview ? (
        <Spinner text={t('common.loading')} />
      ) : (
        <>
          {failed ? <Alert type="warning" message={t('settings.mcp.resources.refreshFailed')} /> : null}
          {preview.isBinary ? (
            <p>{t('settings.mcp.resources.blobInvisible')}</p>
          ) : (
            <pre className="max-h-96 overflow-auto whitespace-pre-wrap break-words rounded-md border border-border bg-card p-3 text-sm">
              {preview.text}
            </pre>
          )}
          {preview.totalChars > preview.text.length ? (
            <Alert type="warning" message={t('settings.mcp.instructions.truncated')} />
          ) : null}
        </>
      )}
    </section>
  )
}
