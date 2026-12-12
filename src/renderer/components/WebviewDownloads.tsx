import { AlertCircle, CheckCircle2, Download, FileDown, FolderOpen, Trash2, X, XCircle } from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, Popover, PopoverContent, PopoverTrigger, Progress, Tooltip } from '@cherrystudio/ui'
import { cn } from '@cherrystudio/ui/lib/utils'
import { loggerService } from '@logger'
import { ipcApi, useIpcOn } from '@renderer/ipc'
import type { BrowserDownloadSummary } from '@shared/ipc/schemas/browser'

const logger = loggerService.withContext('WebviewDownloads')

interface Props {
  visible: boolean
  isHostActive: boolean
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB']
  const index = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)))
  const value = bytes / 1024 ** index
  return `${value >= 10 || index === 0 ? Math.round(value) : value.toFixed(1)} ${units[index]}`
}

export function WebviewDownloads({ visible, isHostActive }: Props) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const [downloads, setDownloads] = useState<BrowserDownloadSummary[]>([])

  const refresh = useCallback(async () => {
    try {
      const items = await ipcApi.request('browser.downloads.list', {})
      if (Array.isArray(items)) setDownloads(items)
    } catch (error) {
      logger.debug('Failed to list browser downloads', { error })
    }
  }, [])

  useEffect(() => {
    if (!isHostActive) {
      setOpen(false)
      return
    }
    if (!visible && !open) return
    void refresh()
  }, [isHostActive, open, refresh, visible])

  useIpcOn('browser.downloads.updated', (payload) => {
    if (Array.isArray(payload?.downloads)) setDownloads(payload.downloads)
  })

  if (!visible && downloads.length === 0) return null

  const activeCount = downloads.filter((item) => item.state === 'progressing').length
  const hasFinished = downloads.some((item) => item.state !== 'progressing')

  const handleOpen = async (downloadId: string) => {
    try {
      await ipcApi.request('browser.downloads.open', { downloadId })
    } catch (error) {
      logger.debug('Failed to open download', { error, downloadId })
    }
  }

  const handleShowInFolder = async (downloadId: string) => {
    try {
      await ipcApi.request('browser.downloads.show_in_folder', { downloadId })
    } catch (error) {
      logger.debug('Failed to reveal download in folder', { error, downloadId })
    }
  }

  const handleCancel = async (downloadId: string) => {
    try {
      await ipcApi.request('browser.downloads.cancel', { downloadId })
    } catch (error) {
      logger.debug('Failed to cancel download', { error, downloadId })
    }
  }

  const handleClear = async () => {
    try {
      await ipcApi.request('browser.downloads.clear')
      await refresh()
    } catch (error) {
      logger.debug('Failed to clear completed downloads', { error })
    }
  }

  return (
    <Popover open={open && isHostActive} onOpenChange={setOpen}>
      <Tooltip content={t('webview.downloads.title')} placement="bottom" asChild isDisabled={open}>
        <PopoverTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label={t('webview.downloads.title')}
            className="relative rounded text-muted-foreground shadow-none hover:text-foreground data-[state=open]:bg-accent data-[state=open]:text-foreground">
            <Download size={14} className={cn(activeCount > 0 && 'lucide-custom text-primary')} />
            {activeCount > 0 && (
              <span
                aria-hidden="true"
                className="absolute right-1 bottom-1 size-1.5 rounded-full bg-primary ring-1 ring-background"
              />
            )}
          </Button>
        </PopoverTrigger>
      </Tooltip>

      <PopoverContent
        align="end"
        sideOffset={8}
        className="w-[336px] overflow-hidden rounded-xl p-0"
        onOpenAutoFocus={(event) => event.preventDefault()}>
        <div className="flex items-center justify-between gap-2 border-border-subtle border-b px-3.5 py-2.5">
          <span className="font-semibold text-foreground text-sm">{t('webview.downloads.title')}</span>
          <div className="flex items-center gap-1">
            {hasFinished && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-6.5 gap-1 rounded-md px-2 text-muted-foreground text-xs shadow-none hover:text-foreground"
                aria-label={t('webview.downloads.clear')}
                onClick={() => void handleClear()}>
                <Trash2 size={12} />
                <span>{t('webview.downloads.clear')}</span>
              </Button>
            )}
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              className="size-6.5 rounded-full text-muted-foreground shadow-none hover:text-foreground"
              aria-label={t('common.close')}
              onClick={() => setOpen(false)}>
              <X size={14} />
            </Button>
          </div>
        </div>

        <div className="max-h-72 space-y-1 overflow-y-auto px-2 py-2">
          {downloads.length === 0 ? (
            <div className="flex flex-col items-center justify-center gap-1.5 px-4 py-8 text-center">
              <Download size={20} className="text-foreground-tertiary" />
              <p className="text-muted-foreground text-xs">{t('webview.downloads.empty')}</p>
            </div>
          ) : (
            downloads.map((item) => {
              const progressing = item.state === 'progressing'
              const completed = item.state === 'completed'
              const cancelled = item.state === 'cancelled'
              const percent =
                item.totalBytes > 0
                  ? Math.min(100, Math.round((item.receivedBytes / item.totalBytes) * 100))
                  : undefined

              return (
                <div
                  key={item.downloadId}
                  className="flex items-start justify-between gap-2.5 rounded-lg px-2.5 py-2 transition-colors hover:bg-accent/40">
                  <div className="mt-0.5 shrink-0">
                    {progressing ? (
                      <FileDown size={15} className="text-primary" />
                    ) : completed ? (
                      <CheckCircle2 size={15} className="text-success" />
                    ) : cancelled ? (
                      <XCircle size={15} className="text-muted-foreground" />
                    ) : (
                      <AlertCircle size={15} className="text-error" />
                    )}
                  </div>

                  <div className="min-w-0 flex-1">
                    {completed ? (
                      <button
                        type="button"
                        className="block w-full truncate text-start font-medium text-[13px] text-foreground hover:underline"
                        aria-label={t('webview.downloads.open')}
                        title={item.filename}
                        onClick={() => void handleOpen(item.downloadId)}>
                        {item.filename}
                      </button>
                    ) : (
                      <div className="truncate font-medium text-[13px] text-foreground" title={item.filename}>
                        {item.filename}
                      </div>
                    )}

                    <div className="mt-0.5 flex items-center gap-1.5 text-[11px] text-muted-foreground tabular-nums">
                      {progressing ? (
                        <span>
                          {formatBytes(item.receivedBytes)}
                          {item.totalBytes > 0 ? ` / ${formatBytes(item.totalBytes)}` : ''}
                        </span>
                      ) : completed ? (
                        <span>
                          {item.totalBytes > 0
                            ? `${formatBytes(item.totalBytes)} - ${t('webview.downloads.completed')}`
                            : t('webview.downloads.completed')}
                        </span>
                      ) : cancelled ? (
                        <span>{t('webview.downloads.cancelled')}</span>
                      ) : (
                        <span>{t('webview.downloads.failed')}</span>
                      )}
                    </div>

                    {progressing && <Progress value={percent} max={100} className="mt-1.5 h-1" />}
                  </div>

                  <div className="flex shrink-0 items-center">
                    {progressing && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-sm"
                        className="size-6 rounded text-muted-foreground shadow-none hover:text-foreground"
                        aria-label={t('webview.downloads.cancel')}
                        onClick={() => void handleCancel(item.downloadId)}>
                        <X size={13} />
                      </Button>
                    )}
                    {completed && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-sm"
                        className="size-6 rounded text-muted-foreground shadow-none hover:text-foreground"
                        aria-label={t('webview.downloads.show_in_folder')}
                        onClick={() => void handleShowInFolder(item.downloadId)}>
                        <FolderOpen size={13} />
                      </Button>
                    )}
                  </div>
                </div>
              )
            })
          )}
        </div>
      </PopoverContent>
    </Popover>
  )
}
