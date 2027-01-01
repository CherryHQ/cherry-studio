import { ArchiveRestore } from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
  ScrollArea
} from '@cherrystudio/ui'
import { useDataChange, useMutation, useQuery } from '@data/hooks/useDataApi'
import type { GroupRecoveryItem } from '@shared/data/api/schemas/groups'

export function AssistantGroupRecovery() {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const [review, setReview] = useState<GroupRecoveryItem | null>(null)
  const [useAlternate, setUseAlternate] = useState(false)
  const [failed, setFailed] = useState(false)
  const { data, error, isLoading, refetch } = useQuery('/groups/recovery')
  const { trigger: restore, isLoading: submitting } = useMutation('POST', '/groups/:id/recovery', {
    refresh: ['/groups/recovery']
  })
  useDataChange('/groups/recovery', () => void refetch().catch(() => undefined))

  const items = Array.isArray(data) ? data : []
  const current = review ? items.find(({ id }) => id === review.id) : undefined
  const changed =
    review !== null &&
    (!current ||
      current.pending ||
      current.deletedRevision !== review.deletedRevision ||
      current.name !== review.name ||
      current.alternateName !== review.alternateName)

  function changeOpen(next: boolean) {
    if (submitting) return
    setReview(null)
    setFailed(false)
    setOpen(next)
  }

  async function confirm() {
    if (!review || changed || error || submitting) return
    setFailed(false)
    try {
      await restore({
        params: { id: review.id },
        body: {
          deletedRevision: review.deletedRevision,
          ...(useAlternate && review.alternateName ? { name: review.alternateName } : {})
        }
      })
      setReview(null)
    } catch {
      setFailed(true)
      void refetch().catch(() => undefined)
    }
  }

  if (!open && items.length === 0 && !error) return null

  return (
    <Dialog open={open} onOpenChange={changeOpen}>
      <DialogTrigger asChild>
        <Button
          size="icon-sm"
          variant="ghost"
          title={t('assistants.groups.recovery.title')}
          aria-label={t('assistants.groups.recovery.title')}
          className="size-6 shrink-0 rounded-full text-muted-foreground">
          <ArchiveRestore size={13} />
        </Button>
      </DialogTrigger>
      <DialogContent size="sm" {...(review ? {} : { 'aria-describedby': undefined })}>
        <DialogHeader>
          <DialogTitle>{t('assistants.groups.recovery.title')}</DialogTitle>
          {review && (
            <DialogDescription>
              {t('assistants.groups.recovery.version', { revision: review.deletedRevision })}
            </DialogDescription>
          )}
        </DialogHeader>
        {error && (
          <div role="alert" className="flex items-center gap-2 text-sm text-muted-foreground">
            <span>{t('assistants.groups.recovery.load_failed')}</span>
            <Button size="sm" variant="outline" onClick={() => void refetch().catch(() => undefined)}>
              {t('common.retry')}
            </Button>
          </div>
        )}
        {review ? (
          <div className="space-y-3">
            {changed ? (
              <p role="alert" className="text-sm text-muted-foreground">
                {t('assistants.groups.recovery.changed')}
              </p>
            ) : review.alternateName ? (
              <div role="group" aria-label={t('common.name')} className="flex flex-col items-start gap-2">
                <Button
                  variant={useAlternate ? 'outline' : 'secondary'}
                  aria-pressed={!useAlternate}
                  className="block max-w-full truncate"
                  disabled={submitting}
                  onClick={() => setUseAlternate(false)}>
                  {review.name}
                </Button>
                <Button
                  variant={useAlternate ? 'secondary' : 'outline'}
                  aria-pressed={useAlternate}
                  className="block max-w-full truncate"
                  disabled={submitting}
                  onClick={() => setUseAlternate(true)}>
                  {review.alternateName}
                </Button>
              </div>
            ) : (
              <p className="text-sm break-words">{review.name}</p>
            )}
            {failed && !changed && (
              <p role="alert" className="text-sm text-error">
                {t('settings.data.trash.restore.error')}
              </p>
            )}
          </div>
        ) : (
          <ScrollArea className="max-h-64" contentProps={{ className: 'space-y-1 p-[3px]' }}>
            {isLoading && <p className="text-sm text-muted-foreground">{t('common.loading')}</p>}
            {!isLoading && !error && items.length === 0 && (
              <p className="text-sm text-muted-foreground">{t('assistants.groups.recovery.empty')}</p>
            )}
            {items.map((item) => (
              <div key={item.id} className="flex items-center gap-2">
                <Button
                  variant="ghost"
                  className="block min-w-0 flex-1 truncate text-start"
                  title={item.name}
                  disabled={item.pending || Boolean(error)}
                  onClick={() => {
                    setUseAlternate(false)
                    setFailed(false)
                    setReview(item)
                  }}>
                  {item.name}
                </Button>
                {item.pending && (
                  <span role="status" className="shrink-0 text-xs text-muted-foreground">
                    {t('assistants.groups.recovery.pending')}
                  </span>
                )}
              </div>
            ))}
          </ScrollArea>
        )}
        <DialogFooter>
          {review ? (
            <>
              <Button variant="outline" disabled={submitting} onClick={() => setReview(null)}>
                {t('common.back')}
              </Button>
              <Button
                loading={submitting}
                disabled={submitting || changed || Boolean(error)}
                onClick={() => void confirm()}>
                {t('settings.data.trash.restore.label')}
              </Button>
            </>
          ) : (
            <Button variant="outline" onClick={() => changeOpen(false)}>
              {t('common.close')}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
