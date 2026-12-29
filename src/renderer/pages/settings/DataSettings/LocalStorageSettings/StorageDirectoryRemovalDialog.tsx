import { useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  Alert,
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  ScrollArea
} from '@cherrystudio/ui'
import { loggerService } from '@logger'
import { ipcApi } from '@renderer/ipc'
import { toast } from '@renderer/services/toast'
import { localStorageErrorCodes } from '@shared/ipc/errors/localStorage'
import type { LocalStorageClonedRepo, LocalStorageOrphanDirectory } from '@shared/types/localStorage'

import { formatBytes } from './storageDisplay'

const logger = loggerService.withContext('StorageDirectoryRemovalDialog')

interface Props {
  target: LocalStorageOrphanDirectory | LocalStorageClonedRepo
  onClose: () => void
  onCompleted: () => void
}

export function StorageDirectoryRemovalDialog({ target, onClose, onCompleted }: Props) {
  const { t } = useTranslation()
  const [submitting, setSubmitting] = useState(false)
  const repo = 'hasLocalWork' in target ? target : null

  const remove = async () => {
    if (submitting) return
    setSubmitting(true)
    const { path, providerId, pluginId, name } = target
    try {
      if (repo) {
        await ipcApi.request('app.local_storage.remove_cloned_repo', {
          path,
          providerId,
          pluginId,
          confirmLocalWork: repo.hasLocalWork
        })
        toast.success(t('settings.data.local_storage.toast.repo_removed', { name }))
      } else {
        await ipcApi.request('app.local_storage.remove_orphan_directory', { path, providerId, pluginId })
        toast.success(t('settings.data.local_storage.toast.orphan_removed', { name }))
      }
    } catch (error) {
      switch ((error as { code?: string })?.code) {
        case localStorageErrorCodes.TARGET_NOT_FOUND:
          toast.warning(t('settings.data.local_storage.toast.target_not_found'))
          break
        case localStorageErrorCodes.TARGET_IN_USE:
          toast.warning(t('settings.data.local_storage.toast.target_changed'))
          break
        default:
          logger.warn('Failed to remove storage directory', error as Error)
          toast.error(t('settings.data.local_storage.toast.action_failed'))
      }
    } finally {
      onClose()
      onCompleted()
    }
  }

  return (
    <Dialog open onOpenChange={(open) => !open && !submitting && onClose()}>
      <DialogContent size="lg" className="max-h-[90vh] gap-4">
        <DialogHeader>
          <DialogTitle>
            {repo
              ? t('settings.data.local_storage.modal.repo_title')
              : t('settings.data.local_storage.modal.orphan_title')}
          </DialogTitle>
          <DialogDescription>
            {repo ? repo.displayPath : t('settings.data.local_storage.modal.orphan_subtitle')}
          </DialogDescription>
        </DialogHeader>
        <ScrollArea className="-mx-1 min-h-0" contentProps={{ className: 'space-y-3 p-1 text-xs' }}>
          <div className="space-y-1 rounded-lg border border-border-subtle bg-muted/30 px-3.5 py-3">
            <div className="flex items-center justify-between gap-2">
              <span className="truncate font-mono text-[13px] font-medium text-foreground">{target.name}</span>
              <span className="shrink-0 tabular-nums text-muted-foreground">
                {formatBytes(target.sizeBytes, target.sizeCompleteness, t('settings.data.clear_cache.unavailable'))}
              </span>
            </div>
            <div className="break-all font-mono text-xs text-muted-foreground">{target.path}</div>
          </div>
          {repo && (
            <p className="leading-5 text-muted-foreground">{t('settings.data.local_storage.modal.repo_notice')}</p>
          )}
          {(!repo || repo.hasLocalWork) && (
            <Alert
              type="warning"
              showIcon
              className="shadow-none"
              description={
                repo
                  ? t('settings.data.local_storage.modal.local_warning')
                  : t('settings.data.local_storage.modal.orphan_warning')
              }
            />
          )}
        </ScrollArea>
        <DialogFooter>
          <Button type="button" variant="outline" className="h-8" disabled={submitting} onClick={onClose}>
            {t('common.cancel')}
          </Button>
          <Button
            type="button"
            variant="destructive"
            className="h-8"
            disabled={submitting}
            loading={submitting}
            onClick={() => void remove()}>
            {repo
              ? t('settings.data.local_storage.modal.confirm_repo')
              : t('settings.data.local_storage.modal.confirm_orphan')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
