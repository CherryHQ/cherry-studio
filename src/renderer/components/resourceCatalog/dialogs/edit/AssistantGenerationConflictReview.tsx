import { isEqual } from 'es-toolkit/compat'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  ScrollArea
} from '@cherrystudio/ui'
import { useDataChange } from '@renderer/data/hooks/useDataApi'
import { ipcApi } from '@renderer/ipc'
import { AssistantGenerationFieldsSchema } from '@shared/data/types/assistant'
import type { AssistantGenerationConflict } from '@shared/ipc/schemas/assistant'

const fieldLabels = {
  temperature: 'library.config.basic.temperature',
  enableTemperature: 'library.config.basic.temperature',
  topP: 'library.config.basic.top_p',
  enableTopP: 'library.config.basic.top_p',
  maxTokens: 'library.config.basic.max_tokens',
  enableMaxTokens: 'library.config.basic.max_tokens',
  streamOutput: 'library.config.basic.stream_output',
  reasoning_effort: 'assistants.settings.reasoning_effort.label',
  reasoning_summary: 'agent.speed.summary.label',
  service_tier: 'agent.speed.service_tier.label',
  replyLanguage: 'library.config.agent.field.language.label'
} as const

export function AssistantGenerationConflictReview({
  id,
  disabled,
  onResolved
}: {
  id: string
  disabled: boolean
  onResolved: (settings: AssistantGenerationConflict['local']) => void
}) {
  const { t, i18n } = useTranslation()
  const [latest, setLatest] = useState<AssistantGenerationConflict | null>(null)
  const [review, setReview] = useState<AssistantGenerationConflict | null>(null)
  const [saving, setSaving] = useState(false)
  const [failed, setFailed] = useState(false)
  const request = useRef({ generation: 0 })
  const reload = useCallback(async () => {
    const state = request.current
    const sequence = ++state.generation
    try {
      const result = await ipcApi.request('assistant.generation_sync.review', { assistantId: id })
      if (state.generation === sequence) setLatest(result)
    } catch {
      if (state.generation === sequence) setLatest(null)
    }
  }, [id])
  useEffect(() => {
    const state = request.current
    void reload()
    return () => {
      state.generation++
    }
  }, [reload])
  useDataChange(['/assistants/:id'], (effects) => {
    if (effects.some(({ entityIds }) => !entityIds || entityIds.includes(id))) void reload()
  })

  if (!latest && !review) return null
  const title = t('library.config.sync_review.generation_conflict')
  const stale = latest?.version !== review?.version

  function display(value: AssistantGenerationConflict['local'][keyof typeof fieldLabels]) {
    if (value == null) return t('common.default')
    if (typeof value === 'boolean') return t(value ? 'common.enabled' : 'common.disabled')
    if (typeof value === 'number') return value.toLocaleString(i18n.language)
    if (typeof value === 'object') {
      if (value.mode === 'custom') return value.language
      if (value.mode === 'off') return t('library.config.agent.field.language.mode.off')
      return t('common.default')
    }
    return value
  }

  async function resolve(choice: 'local' | 'remote') {
    if (!review || disabled || saving || stale) return
    setSaving(true)
    setFailed(false)
    try {
      const settings = await ipcApi.request('assistant.generation_sync.resolve', {
        assistantId: id,
        version: review.version,
        choice
      })
      onResolved(settings)
      setLatest(null)
      setReview(null)
    } catch {
      setFailed(true)
    } finally {
      setSaving(false)
      void reload()
    }
  }

  return (
    <>
      {latest && (
        <Button
          type="button"
          className="self-start"
          variant="outline"
          disabled={disabled}
          onClick={() => {
            setFailed(false)
            setReview(latest)
          }}>
          {title}
        </Button>
      )}
      <Dialog open={review !== null} onOpenChange={(open) => !open && !saving && setReview(null)}>
        <DialogContent showCloseButton={!saving}>
          <DialogHeader>
            <DialogTitle>{title}</DialogTitle>
            <DialogDescription>{t('settings.models.sync_conflict.description')}</DialogDescription>
          </DialogHeader>
          {failed && (
            <p role="alert" className="text-sm text-destructive">
              {t('library.config.sync_review.failed')}
            </p>
          )}
          {stale && (
            <Button
              type="button"
              variant="outline"
              disabled={saving}
              onClick={() => {
                setFailed(false)
                setReview(latest)
              }}>
              {t('common.refresh')}
            </Button>
          )}
          {review && (
            <ScrollArea className="max-h-[50vh]">
              <table className="w-full text-left text-sm">
                <thead className="text-muted-foreground">
                  <tr>
                    <td />
                    <th scope="col" className="p-2 font-medium">
                      {t('settings.models.sync_conflict.local')}
                    </th>
                    <th scope="col" className="p-2 font-medium">
                      {t('settings.models.sync_conflict.remote')}
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {AssistantGenerationFieldsSchema.keyof()
                    .options.filter((field) => !isEqual(review.local[field], review.remote[field]))
                    .map((field) => (
                      <tr key={field} className="border-t">
                        <th scope="row" className="p-2 font-medium">
                          {t(fieldLabels[field])}
                        </th>
                        <td className="p-2 wrap-anywhere">{display(review.local[field])}</td>
                        <td className="p-2 wrap-anywhere">{display(review.remote[field])}</td>
                      </tr>
                    ))}
                </tbody>
              </table>
            </ScrollArea>
          )}
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              disabled={disabled || saving || stale}
              onClick={() => void resolve('local')}>
              {t('settings.models.sync_conflict.keep_local')}
            </Button>
            <Button type="button" disabled={disabled || saving || stale} onClick={() => void resolve('remote')}>
              {t('settings.models.sync_conflict.use_remote')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
}
