import {
  AlertCircle,
  Check,
  CheckCircle2,
  Download,
  FileDown,
  FolderOpen,
  ShieldAlert,
  Trash2,
  X,
  XCircle
} from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, Popover, PopoverContent, PopoverTrigger, Progress, ScrollArea, Tooltip } from '@cherrystudio/ui'
import { cn } from '@cherrystudio/ui/lib/utils'
import { loggerService } from '@logger'
import { ipcApi, useIpcOn } from '@renderer/ipc'
import type { BrowserDownloadApprovalRequest, BrowserDownloadSummary } from '@shared/ipc/schemas/browser'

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
  const [approvals, setApprovals] = useState<BrowserDownloadApprovalRequest[]>([])
  const [respondingApprovalId, setRespondingApprovalId] = useState<string | null>(null)
  const downloadsVersionRef = useRef(0)
  const approvalsVersionRef = useRef(0)

  const refresh = useCallback(async () => {
    const downloadsVersion = ++downloadsVersionRef.current
    const approvalsVersion = ++approvalsVersionRef.current
    try {
      const [items, pendingApprovals] = await Promise.all([
        ipcApi.request('browser.downloads.list', {}),
        ipcApi.request('browser.downloads.approvals.list').catch(() => null)
      ])
      if (downloadsVersionRef.current === downloadsVersion && Array.isArray(items)) setDownloads(items)
      if (approvalsVersionRef.current === approvalsVersion && Array.isArray(pendingApprovals)) {
        setApprovals(pendingApprovals)
      }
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
    if (Array.isArray(payload?.downloads)) {
      downloadsVersionRef.current += 1
      setDownloads(payload.downloads)
    }
  })

  useIpcOn('browser.downloads.approvals_changed', (payload) => {
    if (Array.isArray(payload?.approvals)) {
      approvalsVersionRef.current += 1
      setApprovals(payload.approvals)
    }
  })

  if (!visible && downloads.length === 0 && approvals.length === 0) return null

  const activeCount = downloads.filter((item) => item.state === 'progressing').length
  const pendingApprovalCount = approvals.length
  const attentionCount = activeCount + pendingApprovalCount
  const hasFinished = downloads.some((item) => item.state !== 'progressing')

  const handleRespondApproval = async (approvalId: string, approved: boolean) => {
    if (respondingApprovalId) return
    setRespondingApprovalId(approvalId)
    try {
      await ipcApi.request('browser.downloads.approvals.respond', { approvalId, approved })
      setApprovals((current) => current.filter((item) => item.approvalId !== approvalId))
    } catch (error) {
      logger.debug('Failed to respond to download approval', { error, approvalId, approved })
    } finally {
      setRespondingApprovalId(null)
    }
  }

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
            <Download size={14} className={cn(attentionCount > 0 && 'lucide-custom text-primary')} />
            {attentionCount > 0 && (
              <span
                aria-hidden="true"
                className={cn(
                  'absolute right-1 bottom-1 size-1.5 rounded-full ring-1 ring-background',
                  pendingApprovalCount > 0 ? 'bg-warning' : 'bg-primary'
                )}
              />
            )}
          </Button>
        </PopoverTrigger>
      </Tooltip>

      <PopoverContent
        align="end"
        sideOffset={8}
        className="w-[336px] overflow-hidden p-0"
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

        <ScrollArea className="max-h-72">
          <div className="space-y-1 px-2 py-2">
            {approvals.length > 0 && (
              <div className="space-y-1 pb-1">
                {approvals.map((approval) => {
                  const busy = respondingApprovalId === approval.approvalId
                  return (
                    <div
                      key={approval.approvalId}
                      className="rounded-lg border border-warning-border bg-warning-subtle/40 px-2.5 py-2">
                      <div className="flex items-start gap-2">
                        <ShieldAlert size={15} className="mt-0.5 shrink-0 text-warning" />
                        <div className="min-w-0 flex-1">
                          <div className="truncate font-medium text-[13px] text-foreground" title={approval.filename}>
                            {approval.filename}
                          </div>
                          <div className="mt-0.5 text-[11px] text-muted-foreground">
                            {[
                              approval.totalBytes > 0
                                ? formatBytes(approval.totalBytes)
                                : t('webview.downloads.unknown_size'),
                              approval.mimeType || undefined
                            ]
                              .filter(Boolean)
                              .join(' · ')}{' '}
                            - {t('webview.downloads.approval_required')}
                          </div>
                          <div className="mt-1 truncate text-[11px] text-muted-foreground" title={approval.url}>
                            {t('webview.downloads.approval_url', { url: approval.url })}
                          </div>
                          {approval.sourceUrl && (
                            <div className="truncate text-[11px] text-muted-foreground" title={approval.sourceUrl}>
                              {t('webview.downloads.approval_source', { url: approval.sourceUrl })}
                            </div>
                          )}
                          {approval.reason && (
                            <div className="line-clamp-2 text-[11px] text-muted-foreground" title={approval.reason}>
                              {t('webview.downloads.approval_reason', { reason: approval.reason })}
                            </div>
                          )}
                        </div>
                      </div>
                      <div className="mt-2 flex items-center justify-end gap-1.5">
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          className="h-6.5 rounded-md px-2 text-xs shadow-none"
                          disabled={busy}
                          onClick={() => void handleRespondApproval(approval.approvalId, false)}>
                          {t('webview.downloads.deny')}
                        </Button>
                        <Button
                          type="button"
                          variant="default"
                          size="sm"
                          className="h-6.5 gap-1 rounded-md px-2 text-xs shadow-none"
                          disabled={busy}
                          onClick={() => void handleRespondApproval(approval.approvalId, true)}>
                          <Check size={12} />
                          <span>{t('webview.downloads.approve')}</span>
                        </Button>
                      </div>
                    </div>
                  )
                })}
              </div>
            )}
            {downloads.length === 0 && approvals.length === 0 ? (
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
        </ScrollArea>
      </PopoverContent>
    </Popover>
  )
}
