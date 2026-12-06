import { useCallback, useDeferredValue, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Skeleton } from '@cherrystudio/ui'
import { GenUiRenderer } from '@cherrystudio/ui/gen-ui'
import { cacheService } from '@data/CacheService'
import { loggerService } from '@logger'
import type { McpToolResponse, NormalToolResponse } from '@renderer/types/mcpTool'

import { useOptionalMessageListActions, useOptionalMessageListGenerating } from '../../MessageListProvider'
import { genUiLabels } from './genUiLabels'
import { readGenUiInput } from './genUiToolParts'

const logger = loggerService.withContext('MessageGenUi')

interface Props {
  toolResponse: McpToolResponse | NormalToolResponse
}

/** A `render_ui` call drawn as part of the reply. */
export function MessageGenUi({ toolResponse }: Props) {
  const { t } = useTranslation()
  const labels = useMemo(() => genUiLabels(t), [t])
  const deferredResponse = useDeferredValue(toolResponse)
  const input = useMemo(() => readGenUiInput(deferredResponse), [deferredResponse])
  const streaming = toolResponse.status === 'pending' || toolResponse.status === 'streaming'

  const sendMessage = useOptionalMessageListActions()?.sendMessage
  const generating = useOptionalMessageListGenerating()
  const [sending, setSending] = useState(false)
  const onSend = useCallback(
    (message: string) => {
      if (!sendMessage) return
      setSending(true)
      void sendMessage(message)
        .catch((error: unknown) => logger.warn('Failed to send a render_ui message', error as Error))
        .finally(() => setSending(false))
    },
    [sendMessage]
  )

  const draftKey = `chat.gen_ui.draft.${toolResponse.id}` as const
  const [initialValues] = useState(() => cacheService.get(draftKey) ?? undefined)
  const saveDraft = useCallback((values: Record<string, unknown>) => cacheService.set(draftKey, values), [draftKey])

  return (
    <GenUiRenderer
      className="my-2"
      input={input}
      interactive={toolResponse.status === 'done' && !generating && !sending && sendMessage !== undefined}
      labels={labels}
      onSend={onSend}
      initialValues={initialValues}
      onValuesChange={saveDraft}
      fallback={streaming ? <Skeleton className="my-2 h-24 w-full rounded-lg" /> : null}
    />
  )
}
