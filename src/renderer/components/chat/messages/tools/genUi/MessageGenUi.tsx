import { useCallback, useDeferredValue, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Skeleton } from '@cherrystudio/ui'
import { GenUiRenderer } from '@cherrystudio/ui/gen-ui'
import { cacheService } from '@data/CacheService'
import { loggerService } from '@logger'
import ImageViewer from '@renderer/components/ImageViewer'
import type { McpToolResponse, NormalToolResponse } from '@renderer/types/mcpTool'
import { AbsoluteFilePathSchema } from '@shared/types/file'
import { toFileUrl } from '@shared/utils/file'

import { useMessagePartsScopeId } from '../../blocks/MessagePartsContext'
import { useOptionalMessageListActions, useOptionalMessageListGenerating } from '../../MessageListProvider'
import { readGenUiInput } from './genUiToolParts'

const logger = loggerService.withContext('MessageGenUi')

interface Props {
  toolResponse: McpToolResponse | NormalToolResponse
}

function isStreaming({ status }: McpToolResponse | NormalToolResponse): boolean {
  return status === 'pending' || status === 'streaming'
}

/** A `render_ui` call drawn as part of the reply. */
export function MessageGenUi({ toolResponse }: Props) {
  const { t } = useTranslation()
  const deferredResponse = useDeferredValue(toolResponse)
  const input = useMemo(() => readGenUiInput(deferredResponse), [deferredResponse])

  const actions = useOptionalMessageListActions()
  const sendMessage = actions?.sendMessage
  const resolvePath = actions?.resolvePath
  const resolveImagePath = useMemo(
    () =>
      resolvePath &&
      ((path: string) => {
        try {
          return toFileUrl(AbsoluteFilePathSchema.parse(resolvePath(path)))
        } catch {
          return undefined
        }
      }),
    [resolvePath]
  )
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

  // Some providers number tool calls per reply (call_0), so the message id keeps drafts apart.
  const messageId = useMessagePartsScopeId()
  const draftKey = messageId ? (`chat.gen_ui.draft.${messageId}.${toolResponse.id}` as const) : undefined
  const [initialValues] = useState(() => (draftKey ? (cacheService.get(draftKey) ?? undefined) : undefined))
  const saveDraft = useCallback(
    (values: Record<string, unknown>) => draftKey && cacheService.set(draftKey, values),
    [draftKey]
  )

  return (
    <GenUiRenderer
      className="my-2"
      chartLegendLabel={t('common.chart_legend')}
      chartUnnamedCategoryLabel={t('common.unnamed')}
      input={input}
      interactive={toolResponse.status === 'done' && !generating && !sending && sendMessage !== undefined}
      missingFieldHint={t('chat.genUi.missingFieldHint')}
      // The deferred response can still be a partial input after the call has finished.
      streaming={isStreaming(deferredResponse)}
      onSend={onSend}
      resolveImagePath={resolveImagePath}
      imageComponent={ImageViewer}
      initialValues={initialValues}
      onValuesChange={saveDraft}
      fallback={isStreaming(toolResponse) ? <Skeleton className="my-2 h-24 w-full rounded-lg" /> : null}
    />
  )
}
