import { type ReactNode, useCallback, useMemo, useState } from 'react'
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

const logger = loggerService.withContext('GenUiInMessage')

interface Props {
  /** The UI as text (still arriving while streaming) or as a stored input. */
  source: unknown
  streaming: boolean
  /** Whether the source can no longer change; controls stay disabled until then. */
  settled: boolean
  /** Identifies this UI within its message, so unsent values survive remounts. */
  draftId: string
  /** Shown once the source is complete but nothing in it renders. */
  fallback?: ReactNode
}

/** A generative UI drawn inside a message, wired to the message list's send and image actions. */
export function GenUiInMessage({ source, streaming, settled, draftId, fallback = null }: Props) {
  const { t } = useTranslation()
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
        .catch((error: unknown) => logger.warn('Failed to send a generative UI message', error as Error))
        .finally(() => setSending(false))
    },
    [sendMessage]
  )

  const messageId = useMessagePartsScopeId()
  const draftKey = messageId ? (`chat.gen_ui.draft.${messageId}.${draftId}` as const) : undefined
  const [initialValues] = useState(() => (draftKey ? (cacheService.get(draftKey) ?? undefined) : undefined))
  const saveDraft = useCallback(
    (values: Record<string, unknown>) => draftKey && cacheService.set(draftKey, values),
    [draftKey]
  )

  return (
    <GenUiRenderer
      className="my-2"
      input={source}
      interactive={settled && !generating && !sending && sendMessage !== undefined}
      missingFieldHint={t('chat.genUi.missingFieldHint')}
      streaming={streaming}
      onSend={onSend}
      resolveImagePath={resolveImagePath}
      imageComponent={ImageViewer}
      initialValues={initialValues}
      onValuesChange={saveDraft}
      fallback={streaming ? <Skeleton className="my-2 h-24 w-full rounded-lg" /> : fallback}
    />
  )
}
