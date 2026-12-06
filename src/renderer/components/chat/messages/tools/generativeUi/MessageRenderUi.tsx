import { setByPath } from '@json-render/core'
import { JSONUIProvider, Renderer } from '@json-render/react'
import { memo, useCallback, useDeferredValue, useMemo, useState } from 'react'

import { Alert, Skeleton } from '@cherrystudio/ui'
import { cacheService } from '@data/CacheService'
import { loggerService } from '@logger'
import type { McpToolResponse, NormalToolResponse } from '@renderer/types/mcpTool'

import { useOptionalMessageListActions, useOptionalMessageListMessages } from '../../MessageListProvider'
import { type RenderUiForm, RenderUiFormContext } from './renderUiForm'
import { renderUiRegistry } from './renderUiRegistry'
import { buildRenderUiView, type RenderUiView } from './renderUiResult'

const logger = loggerService.withContext('MessageRenderUi')

interface Props {
  toolResponse: McpToolResponse | NormalToolResponse
}

export function MessageRenderUi({ toolResponse }: Props) {
  const deferredResponse = useDeferredValue(toolResponse)
  const view = useMemo(() => buildRenderUiView(deferredResponse), [deferredResponse])
  const streaming = toolResponse.status === 'streaming' || toolResponse.status === 'pending'

  const sendMessage = useOptionalMessageListActions()?.sendMessage
  const messages = useOptionalMessageListMessages()
  // Any UI in the conversation can send, but not into the middle of a reply that is still generating.
  const generating = useMemo(() => messages?.some((message) => message.status === 'pending') ?? false, [messages])
  const [sending, setSending] = useState(false)
  const send = useCallback(
    (text: string) => {
      if (!sendMessage) return
      setSending(true)
      void sendMessage(text)
        .catch((error: unknown) => logger.warn('Failed to send render_ui message', error as Error))
        .finally(() => setSending(false))
    },
    [sendMessage]
  )
  const enabled = toolResponse.status === 'done' && !generating && !!sendMessage && !sending

  if (toolResponse.status === 'error') {
    const detail = typeof toolResponse.response === 'string' ? toolResponse.response : undefined
    return <Alert type="error" showIcon message="render_ui" description={detail} className="my-2" />
  }

  if (!view) {
    return streaming ? <Skeleton className="my-2 h-24 w-full rounded-lg" /> : null
  }

  return (
    <RenderUiSurface
      view={view}
      draftKey={`render_ui.draft.${toolResponse.id}`}
      streaming={streaming}
      enabled={enabled}
      send={send}
    />
  )
}

interface RenderUiSurfaceProps {
  view: RenderUiView
  /** Memory-cache key for input not sent yet, so it outlives unmounts until the app restarts. */
  draftKey: string
  streaming: boolean
  enabled: boolean
  send: (text: string) => void
}

// Memoized so message-list updates elsewhere in the conversation do not re-render the UI tree.
const RenderUiSurface = memo(function RenderUiSurface({
  view,
  draftKey,
  streaming,
  enabled,
  send
}: RenderUiSurfaceProps) {
  const form = useMemo<RenderUiForm>(() => ({ enabled, fields: view.fields, send }), [enabled, view.fields, send])
  const [initialState] = useState(() => cacheService.getCasual<Record<string, unknown>>(draftKey) ?? {})
  const saveDraft = useCallback(
    (changes: Array<{ path: string; value: unknown }>) => {
      const draft = { ...cacheService.getCasual<Record<string, unknown>>(draftKey) }
      for (const { path, value } of changes) setByPath(draft, path, value)
      cacheService.setCasual(draftKey, draft)
    },
    [draftKey]
  )
  return (
    <div className="my-2 w-full min-w-0" data-testid="message-render-ui">
      <RenderUiFormContext value={form}>
        <JSONUIProvider registry={renderUiRegistry} initialState={initialState} onStateChange={saveDraft}>
          <Renderer spec={view.spec} registry={renderUiRegistry} loading={streaming} />
        </JSONUIProvider>
      </RenderUiFormContext>
    </div>
  )
})
