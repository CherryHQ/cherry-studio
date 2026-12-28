import { useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Alert, Button, Spinner } from '@cherrystudio/ui'
import { loggerService } from '@logger'
import { ErrorDetailAction } from '@renderer/components/ErrorDetailAction'
import { ErrorNotice } from '@renderer/components/ErrorNotice'
import { ipcApi } from '@renderer/ipc'
import { diagnosticErrorFromUnknown } from '@renderer/services/AppErrorContextService'
import type { OutputFor } from '@shared/ipc/types'
import type { EventPayload } from '@shared/ipc/types'
import { redactSecretLiterals } from '@shared/utils/redaction'

const logger = loggerService.withContext('McpResourcePreview')

type PreviewProps = { serverId: string; uri: string }

export default function McpResourcePreview({ serverId, uri }: PreviewProps) {
  return <ResourcePreview key={`${serverId}\0${uri}`} serverId={serverId} uri={uri} />
}

function ResourcePreview({ serverId, uri }: PreviewProps) {
  const { t } = useTranslation()
  const [preview, setPreview] = useState<OutputFor<'mcp.server.read_resource_preview'>>()
  const [failure, setFailure] = useState<unknown>(null)
  const [revision, setRevision] = useState(0)
  const [subscription, setSubscription] =
    useState<Exclude<EventPayload<'mcp.resource.changed'>['state'], 'updated'>>('reconnecting')

  useEffect(() => {
    let requestId: string
    let active = true
    let observationState: Exclude<EventPayload<'mcp.resource.changed'>['state'], 'updated'> = 'reconnecting'
    const updateObservationState = (nextState: Exclude<EventPayload<'mcp.resource.changed'>['state'], 'updated'>) => {
      observationState = nextState
      setSubscription(nextState)
    }
    const observe = () => {
      if (requestId) void ipcApi.request('mcp.request.cancel', { requestId }).catch(() => undefined)
      requestId = crypto.randomUUID()
      const currentRequestId = requestId
      updateObservationState('reconnecting')
      void ipcApi.request('mcp.resource.observe', { serverId, uri, requestId }).catch(() => {
        if (active && requestId === currentRequestId) updateObservationState('closed')
      })
    }
    const unsubscribe = ipcApi.on('mcp.resource.changed', (event) => {
      if (event.requestId !== requestId || !active) return
      if (event.state === 'updated' || event.state === 'subscribed') setRevision((value) => value + 1)
      if (event.state !== 'updated') updateObservationState(event.state)
    })
    // McpSettings owns the catalog observation for both resource and template previews.
    const unsubscribeCatalog = ipcApi.on('mcp.catalog.changed', (event) => {
      if (!active || event.serverId !== serverId || event.kind !== 'resources') return
      // Only re-observe and reload after the previous connection closed (for example a server restart).
      // Live directory notifications on an active connection must not cancel subscriptions or in-flight reads.
      if (observationState !== 'closed') return
      observe()
      setRevision((value) => value + 1)
    })
    observe()
    return () => {
      active = false
      unsubscribe()
      unsubscribeCatalog()
      void ipcApi.request('mcp.request.cancel', { requestId }).catch(() => undefined)
    }
  }, [serverId, uri])

  useEffect(() => {
    const requestId = crypto.randomUUID()
    let active = true
    setFailure(null)
    void ipcApi
      .request('mcp.server.read_resource_preview', {
        serverId,
        uri,
        requestId,
        maxChars: 16_384,
        refresh: true
      })
      .then(
        (result) => {
          if (active) setPreview(result)
        },
        (error) => {
          if (active) {
            setFailure(error)
            logger.warn('MCP resource preview failed', { serverId, error })
          }
        }
      )
    return () => {
      active = false
      void ipcApi.request('mcp.request.cancel', { requestId }).catch(() => undefined)
    }
  }, [serverId, uri, revision])

  // A missing-resource error echoes the URI, whole or without its fragment; a signed query or fragment
  // must not reach Details, and a part echoed on its own is masked as well.
  const detailError = useMemo(() => {
    const route = uri.split(/[?#]/, 1)[0]
    if (!failure || route === uri) return failure
    const hash = uri.indexOf('#')
    const withoutFragment = hash === -1 ? uri : uri.slice(0, hash)
    const parts = [withoutFragment.slice(route.length), hash === -1 ? '' : uri.slice(hash)]
    const echoed = redactSecretLiterals(diagnosticErrorFromUnknown(failure) ?? failure, [uri, withoutFragment], route)
    return redactSecretLiterals(echoed, parts)
  }, [failure, uri])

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
        <Button size="sm" variant="ghost" onClick={() => setRevision((value) => value + 1)}>
          {t('common.refresh')}
        </Button>
      </div>
      <div className="flex flex-col">
        {/* Mount the live region before the warning appears so assistive technology announces the change. */}
        <div role="status" aria-live="polite" aria-atomic="true">
          {failure != null && preview ? (
            <Alert
              type="warning"
              role="presentation"
              className="mb-2"
              // A binary preview renders no content, so claiming the last loaded content is shown would be false.
              message={t(
                preview.isBinary ? 'settings.mcp.resources.refreshFailedBinary' : 'settings.mcp.resources.refreshFailed'
              )}
            />
          ) : null}
        </div>
        {failure != null && !preview ? (
          <ErrorNotice
            variant="inline"
            title={t('file_preview.load_error.title')}
            detail={
              <ErrorDetailAction
                error={detailError}
                source="mcp"
                operation="mcp.resource.preview"
                recordId={serverId}
              />
            }
          />
        ) : !preview ? (
          <Spinner text={t('common.loading')} />
        ) : (
          <>
            {preview.isBinary ? (
              <p>{t('settings.mcp.resources.blobInvisible')}</p>
            ) : (
              <pre className="max-h-96 overflow-auto whitespace-pre-wrap break-words rounded-md border border-border bg-card p-3 text-sm">
                {preview.text}
              </pre>
            )}
            {preview.totalChars > preview.text.length ? (
              <Alert type="warning" className="mt-2" message={t('settings.mcp.instructions.truncated')} />
            ) : null}
          </>
        )}
      </div>
    </section>
  )
}
