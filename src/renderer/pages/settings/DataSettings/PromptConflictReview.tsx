import { useEffect, useState } from 'react'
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
import { SettingDivider, SettingRow } from '@renderer/components/SettingsPrimitives'
import { ipcApi } from '@renderer/ipc'
import type {
  PreferenceSyncStatus,
  PromptOrderSyncConflict,
  PromptSyncConflict,
  ResolvePromptOrderSyncConflict,
  ResolvePromptSyncConflict
} from '@shared/ipc/schemas/preferenceSync'

type Selection = { kind: 'prompt'; id: string } | { kind: 'order'; key: PromptOrderSyncConflict['key'] }

type Resolution =
  | { kind: 'prompt'; input: ResolvePromptSyncConflict }
  | { kind: 'order'; input: ResolvePromptOrderSyncConflict }

type Review = { kind: 'prompt'; value: PromptSyncConflict } | { kind: 'order'; value: PromptOrderSyncConflict }

export default function PromptConflictReview({
  conflicts,
  orders,
  onResolve
}: {
  conflicts: PreferenceSyncStatus['promptConflicts']
  orders: PreferenceSyncStatus['promptOrderConflicts']
  onResolve: (resolution: Resolution) => Promise<unknown>
}) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const [selection, setSelection] = useState<Selection>()
  const [saving, setSaving] = useState(false)
  const title = t('settings.prompts.conflict.title')
  const items = [
    ...(conflicts ?? []).map(({ id, title }) => ({ key: id, title, selection: { kind: 'prompt', id } as const })),
    ...(orders ?? []).map(({ key, targetName }) => ({
      key,
      title: targetName
        ? t('settings.prompts.conflict.target_order', { name: targetName })
        : t('settings.prompts.conflict.catalog_order'),
      selection: { kind: 'order', key } as const
    }))
  ]
  const selectedKey = selection?.kind === 'prompt' ? selection.id : selection?.key
  const selectedItem = items.find(({ key }) => key === selectedKey)
  const selected = selectedItem ? selection : undefined

  if (!items.length) return null

  return (
    <>
      <SettingRow className="justify-end">
        <Button type="button" variant="outline" size="sm" onClick={() => setOpen(true)}>
          {title}
        </Button>
      </SettingRow>
      <SettingDivider />
      <Dialog
        open={open}
        onOpenChange={(next) => {
          if (saving) return
          setOpen(next)
          if (!next) setSelection(undefined)
        }}>
        <DialogContent showCloseButton={!saving} className="sm:max-w-3xl">
          <DialogHeader>
            <DialogTitle>{selected?.kind === 'order' ? selectedItem?.title : title}</DialogTitle>
            <DialogDescription>
              {t(
                selected?.kind === 'order'
                  ? 'settings.prompts.conflict.order_scope'
                  : 'settings.models.sync_conflict.description'
              )}
            </DialogDescription>
          </DialogHeader>
          {selected ? (
            <PromptConflictDetails
              key={selectedKey}
              selection={selected}
              saving={saving}
              onResolve={async (input) => {
                setSaving(true)
                try {
                  await onResolve(input)
                  setSelection(undefined)
                  setOpen(false)
                } finally {
                  setSaving(false)
                }
              }}
            />
          ) : (
            <ScrollArea className="max-h-[55vh]" contentProps={{ className: 'p-[3px]' }}>
              <ul className="space-y-1">
                {items.map((item) => (
                  <li key={item.key}>
                    <Button
                      type="button"
                      variant="ghost"
                      className="h-auto w-full justify-start text-left break-words whitespace-normal"
                      onClick={() => setSelection(item.selection)}>
                      {item.title}
                    </Button>
                  </li>
                ))}
              </ul>
            </ScrollArea>
          )}
        </DialogContent>
      </Dialog>
    </>
  )
}

function PromptConflictDetails({
  selection,
  saving,
  onResolve
}: {
  selection: Selection
  saving: boolean
  onResolve: (resolution: Resolution) => Promise<void>
}) {
  const { t } = useTranslation()
  const [review, setReview] = useState<Review | null>()
  const [failed, setFailed] = useState(false)
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    let active = true
    const request: Promise<Review | null> =
      selection.kind === 'prompt'
        ? ipcApi
            .request('preference_sync.prompt_conflict.get', { id: selection.id })
            .then((value) => value && { kind: 'prompt', value })
        : ipcApi
            .request('preference_sync.prompt_order_conflict.get', { key: selection.key })
            .then((value) => value && { kind: 'order', value })
    void request.then(
      (data) => {
        if (active) setReview(data)
      },
      () => {
        if (active) setReview(null)
      }
    )
    return () => {
      active = false
    }
  }, [selection, attempt])

  async function choose(choice: ResolvePromptSyncConflict['choice']) {
    if (!review || saving || failed) return
    try {
      const { version } = review.value
      if (review.kind === 'prompt') await onResolve({ kind: 'prompt', input: { id: review.value.id, version, choice } })
      else if (choice !== 'both') await onResolve({ kind: 'order', input: { key: review.value.key, version, choice } })
    } catch {
      setFailed(true)
    }
  }

  if (review === undefined) return <p role="status">{t('common.loading')}</p>
  const collision = review?.kind === 'prompt' && review.value.collision

  return (
    <>
      {(!review || failed) && (
        <>
          <p role="alert" className="text-sm text-destructive">
            {t('library.config.sync_review.failed')}
          </p>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={saving}
            onClick={() => {
              setReview(undefined)
              setFailed(false)
              setAttempt((current) => current + 1)
            }}>
            {t('common.refresh')}
          </Button>
        </>
      )}
      {review && (
        <>
          <ScrollArea className="max-h-[50vh]">
            <dl className="grid gap-4 text-sm sm:grid-cols-2">
              {(['local', 'remote'] as const).map((side) => {
                const label = t(
                  side === 'local' ? 'settings.models.sync_conflict.local' : 'settings.models.sync_conflict.remote'
                )
                return (
                  <div key={side} className="min-w-0">
                    <dt className="text-muted-foreground">{label}</dt>
                    <dd className="break-words">
                      {review.kind === 'prompt' ? (
                        <>
                          <p className="font-medium">{review.value[side].title}</p>
                          {review.value[side].visibility === 'global' && (
                            <p>{t('settings.prompts.visibility.global.badge')}</p>
                          )}
                          <p className="mt-2 whitespace-pre-wrap">{review.value[side].content}</p>
                        </>
                      ) : review.value[side].length ? (
                        <ol aria-label={label} className="list-decimal ps-5">
                          {review.value[side].map(({ id, title }) => (
                            <li key={id}>{title}</li>
                          ))}
                        </ol>
                      ) : (
                        <p>{t('common.none')}</p>
                      )}
                    </dd>
                  </div>
                )
              })}
            </dl>
          </ScrollArea>
          {review.kind === 'prompt' && (
            <p className="text-sm">
              {t(collision ? 'settings.prompts.conflict.collision' : 'settings.prompts.conflict.archive')}
            </p>
          )}
          {review.kind === 'prompt' && review.value.clearsBindings && (
            <p className="text-sm">{t('settings.prompts.conflict.global_links')}</p>
          )}
          {review.kind === 'prompt' && !collision && !review.value.canPublishLocal && (
            <p className="text-sm">{t('settings.prompts.conflict.size_limit')}</p>
          )}
          <DialogFooter>
            {collision ? (
              <Button type="button" disabled={saving || failed} onClick={() => void choose('both')}>
                {t('settings.prompts.conflict.keep_both')}
              </Button>
            ) : (
              <>
                <Button
                  type="button"
                  variant="outline"
                  disabled={
                    saving ||
                    failed ||
                    (review.kind === 'prompt' ? !review.value.canPublishLocal : review.value.local.length < 2)
                  }
                  onClick={() => void choose('local')}>
                  {t('settings.models.sync_conflict.keep_local')}
                </Button>
                <Button type="button" disabled={saving || failed} onClick={() => void choose('remote')}>
                  {t('settings.models.sync_conflict.use_remote')}
                </Button>
              </>
            )}
          </DialogFooter>
        </>
      )}
    </>
  )
}
