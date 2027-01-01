import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  Button,
  ConfirmDialog,
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  ScrollArea
} from '@cherrystudio/ui'
import { useDataChange } from '@renderer/data/hooks/useDataApi'
import { ipcApi } from '@renderer/ipc'
import { toast } from '@renderer/services/toast'
import type {
  DefinitionSyncReview as Review,
  DefinitionSyncReviewApplied,
  DefinitionSyncReviewChanges
} from '@shared/ipc/schemas/definitionSyncReview'

export function DefinitionSyncReview({
  kind,
  id,
  disabled,
  onApplied
}: {
  kind: 'agent' | 'assistant'
  id: string
  disabled: boolean
  onApplied: (definition: DefinitionSyncReviewApplied, changes: DefinitionSyncReviewChanges) => void
}) {
  const { t } = useTranslation()
  const [latest, setLatest] = useState<Review | null>(null)
  const [review, setReview] = useState<Review | null>(null)
  const [keepingBoth, setKeepingBoth] = useState(false)
  const request = useRef({ generation: 0 })
  const reload = useCallback(async () => {
    const sequence = request.current
    const version = ++sequence.generation
    try {
      const result = await (kind === 'agent'
        ? ipcApi.request('agent.sync.review', { agentId: id })
        : ipcApi.request('assistant.sync.review', { assistantId: id }))
      if (version === sequence.generation) setLatest(result ?? null)
    } catch {
      if (version === sequence.generation) setLatest(null)
    }
  }, [id, kind])
  useEffect(() => {
    const sequence = request.current
    void reload()
    return () => {
      sequence.generation++
    }
  }, [reload])
  const endpoint = kind === 'agent' ? '/agents/:agentId' : '/assistants/:id'
  useDataChange([endpoint, '/models', '/providers'], (effects) => {
    if (effects.some((effect) => effect.endpoint !== endpoint || !effect.entityIds || effect.entityIds.includes(id)))
      void reload()
  })

  if (!latest && !review) return null
  const collision = review && 'identityConflict' in review ? review.identityConflict : null
  const applicable = review && !('identityConflict' in review) ? review : null
  const changes = {
    instructions: applicable?.instructions,
    model: applicable?.model?.available ? applicable.model.id : undefined
  }

  async function apply() {
    if (!applicable || disabled) return false
    try {
      const version = { revision: applicable.revision, updatedAt: applicable.updatedAt }
      const updated = await (kind === 'agent'
        ? ipcApi.request('agent.sync.apply', { agentId: id, version, changes })
        : ipcApi.request('assistant.sync.apply', { assistantId: id, version, changes }))
      if (!updated) throw new Error('Definition unavailable')
      onApplied(updated, changes)
    } catch {
      toast.error(t('library.config.sync_review.failed'))
    } finally {
      void reload()
    }
    return true
  }

  async function keepBoth() {
    if (!collision?.keepBothToken || keepingBoth || disabled) return
    setKeepingBoth(true)
    try {
      await ipcApi.request('preference_sync.definition_conflict.keep_both', {
        kind,
        id,
        token: collision.keepBothToken
      })
      setReview(null)
    } catch {
      toast.error(t('library.config.sync_review.failed'))
      setReview(null)
    } finally {
      setKeepingBoth(false)
      void reload()
    }
  }

  return (
    <>
      {latest && (
        <Button className="self-start" variant="outline" onClick={() => setReview(latest)}>
          {t('library.config.sync_review.title')}
        </Button>
      )}
      {collision && (
        <Dialog open onOpenChange={(open) => !open && !keepingBoth && setReview(null)}>
          <DialogContent className="sm:max-w-3xl" showCloseButton={false} guardDismiss={keepingBoth}>
            <DialogHeader>
              <DialogTitle>{t('library.config.sync_review.identity_conflict')}</DialogTitle>
              <DialogDescription>{t('library.config.sync_review.identity_conflict_detail')}</DialogDescription>
            </DialogHeader>
            <ScrollArea className="max-h-[50vh]">
              <dl className="grid gap-4 text-sm sm:grid-cols-2">
                {(['local', 'remote'] as const).map((side) => (
                  <div key={side} className="min-w-0 wrap-anywhere">
                    <dt className="text-muted-foreground">
                      {t(
                        side === 'local'
                          ? 'settings.models.sync_conflict.local'
                          : 'settings.models.sync_conflict.remote'
                      )}
                    </dt>
                    <dd>
                      <p className="font-medium">{collision[side].name}</p>
                      <p className="mt-2 whitespace-pre-wrap">{collision[side].instructions || t('common.none')}</p>
                    </dd>
                  </div>
                ))}
              </dl>
            </ScrollArea>
            <DialogFooter>
              <DialogClose asChild>
                <Button variant="outline" disabled={keepingBoth}>
                  {t('common.close')}
                </Button>
              </DialogClose>
              {collision.keepBothToken && (
                <Button disabled={disabled} loading={keepingBoth} onClick={() => void keepBoth()}>
                  {t('settings.prompts.conflict.keep_both')}
                </Button>
              )}
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
      <ConfirmDialog
        open={applicable !== null}
        onOpenChange={(open) => !open && setReview(null)}
        title={t('library.config.sync_review.title')}
        description={t('library.config.sync_review.description')}
        cancelText={t('common.cancel')}
        confirmText={t('library.config.sync_review.apply')}
        confirmDisabled={disabled || (changes.instructions === undefined && changes.model === undefined)}
        onConfirm={apply}
        content={
          <div className="flex flex-col gap-3 text-sm">
            {applicable?.instructions !== undefined && (
              <ScrollArea className="max-h-52 rounded-md border">
                <pre className="p-3 font-sans wrap-anywhere whitespace-pre-wrap">
                  {applicable.instructions || t('library.config.sync_review.clear_instructions')}
                </pre>
              </ScrollArea>
            )}
            {applicable?.model && (
              <div className="flex flex-col gap-1 wrap-anywhere">
                <span className="font-medium">{t('library.config.agent.field.model.label')}</span>
                <span>{applicable.model.id}</span>
                {!applicable.model.available && (
                  <span className="text-muted-foreground">{t('library.config.sync_review.model_unavailable')}</span>
                )}
              </div>
            )}
          </div>
        }
      />
    </>
  )
}
