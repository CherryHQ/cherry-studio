import { type ComponentProps, useCallback, useDeferredValue, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Skeleton } from '@cherrystudio/ui'
import { GenUiRenderer } from '@cherrystudio/ui/gen-ui'
import { cacheService } from '@data/CacheService'
import { loggerService } from '@logger'
import ImageViewer from '@renderer/components/ImageViewer'
import { AbsoluteFilePathSchema } from '@shared/types/file'
import { toFileUrl } from '@shared/utils/file'

import { useMessagePartsScopeId } from '../../blocks/MessagePartsContext'
import { useOptionalMessageListActions, useOptionalMessageListGenerating } from '../../MessageListProvider'
import type { ToolCallView } from '../model/toolCallView'
import { readGenUiInput } from './genUiToolParts'

const logger = loggerService.withContext('MessageGenUi')

interface Props {
  view: ToolCallView
}

function isStreaming({ execution }: ToolCallView): boolean {
  return execution.phase === 'streaming-input' || execution.phase === 'running'
}

/** A `render_ui` call drawn as part of the reply. */
export function MessageGenUi({ view }: Props) {
  const deferredView = useDeferredValue(view)
  const input = useMemo(() => readGenUiInput(deferredView), [deferredView])

  const actions = useOptionalMessageListActions('tool')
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
  const draftKey = messageId ? (`chat.gen_ui.draft.${messageId}.${view.id}` as const) : undefined
  return (
    <MessageGenUiContent
      draftKey={draftKey}
      className="my-2"
      input={input}
      interactive={view.execution.phase === 'done' && !generating && !sending && sendMessage !== undefined}
      // The deferred response can still be a partial input after the call has finished.
      streaming={isStreaming(deferredView)}
      onSend={onSend}
      resolveImagePath={resolveImagePath}
      fallback={isStreaming(deferredView) ? <Skeleton className="my-2 h-24 w-full rounded-lg" /> : null}
    />
  )
}

/** Keep form edits through virtual-list unmounts. The owner supplies the send and file capabilities. */
export function MessageGenUiContent({
  draftKey,
  ...props
}: Pick<
  ComponentProps<typeof GenUiRenderer>,
  'className' | 'input' | 'interactive' | 'streaming' | 'onSend' | 'resolveImagePath' | 'fallback'
> & {
  draftKey?: `chat.gen_ui.draft.${string}.${string}`
}) {
  const { t } = useTranslation()
  const [initialValues] = useState(() => (draftKey ? (cacheService.get(draftKey) ?? undefined) : undefined))
  const saveDraft = useCallback(
    (values: Record<string, unknown>) => draftKey && cacheService.set(draftKey, values),
    [draftKey]
  )

  return (
    <GenUiRenderer
      {...props}
      missingFieldHint={t('chat.genUi.missingFieldHint')}
      imageComponent={ImageViewer}
      initialValues={initialValues}
      onValuesChange={saveDraft}
    />
  )
}
