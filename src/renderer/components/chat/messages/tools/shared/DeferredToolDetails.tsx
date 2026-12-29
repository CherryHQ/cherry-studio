import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, ScrollArea } from '@cherrystudio/ui'
import { useToolResult } from '@renderer/hooks/useToolResult'
import { ipcApi } from '@renderer/ipc'
import type { DeferredToolPayloadSection, DeferredToolResultRef } from '@shared/ai/transport'

import { useOptionalMessageListActions } from '../../MessageListProvider'

export function DeferredToolDetails({
  resultRef,
  fallbackText,
  section
}: {
  resultRef: DeferredToolResultRef
  fallbackText?: string
  section?: DeferredToolPayloadSection
}) {
  const { t } = useTranslation()
  const actions = useOptionalMessageListActions('tool')
  const [cursors, setCursors] = useState([0])
  const firstRange = useToolResult(resultRef, { purpose: 'text-range', cursor: 0, ...(section && { section }) })
  const cursor = cursors.at(-1) ?? 0
  const range = useToolResult(cursor === 0 ? undefined : resultRef, {
    purpose: 'text-range',
    cursor,
    ...(section && { section })
  })
  const { state, isLoading } = cursor === 0 ? firstRange : range

  useEffect(() => {
    setCursors([0])
  }, [firstRange.generation])

  const copy = async () => {
    try {
      const result = await ipcApi.request('ai.tool.get_result', {
        ...resultRef,
        purpose: 'full',
        ...(section && { section })
      })
      if (result.status !== 'ready' || result.purpose !== 'full') throw new Error(result.status)
      const text = typeof result.output === 'string' ? result.output : JSON.stringify(result.output, null, 2)
      await actions?.copyText?.(text, { successMessage: t('message.copied') })
    } catch {
      actions?.notifyError?.(t('message.copy.failed'))
    }
  }

  return (
    <div className="space-y-2">
      {isLoading || state.status === 'pending' ? (
        <span role="status">{t('common.loading')}</span>
      ) : state.status === 'ready' && state.purpose === 'text-range' ? (
        <pre className="m-0 max-h-80 overflow-auto whitespace-pre-wrap break-words font-mono text-xs">{state.text}</pre>
      ) : (
        <div>
          {fallbackText && (
            <ScrollArea className="max-h-80">
              <pre className="m-0 whitespace-pre-wrap break-words font-mono text-xs">{fallbackText}</pre>
            </ScrollArea>
          )}
          <span role="status">{t('message.tools.noData')}</span>
        </div>
      )}
      <div className="flex items-center gap-2">
        {actions?.copyText && (
          <Button size="sm" variant="ghost" onClick={() => void copy()}>
            {t('common.copy')}
          </Button>
        )}
        {cursors.length > 1 && (
          <Button size="sm" variant="ghost" onClick={() => setCursors((current) => current.slice(0, -1))}>
            {t('common.previous')}
          </Button>
        )}
        {state.status === 'ready' && state.purpose === 'text-range' && state.nextCursor !== undefined && (
          <Button
            size="sm"
            variant="ghost"
            onClick={() => {
              const nextCursor = state.nextCursor
              if (nextCursor !== undefined) setCursors((current) => [...current, nextCursor])
            }}>
            {t('common.next')}
          </Button>
        )}
      </div>
    </div>
  )
}
