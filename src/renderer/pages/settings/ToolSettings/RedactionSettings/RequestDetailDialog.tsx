import { Eye, EyeOff, ShieldPlus } from 'lucide-react'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  Badge,
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  ScrollArea
} from '@cherrystudio/ui'
import { useQuery } from '@data/hooks/useDataApi'
import { ipcApi } from '@renderer/ipc'
import { toast } from '@renderer/services/toast'
import type { RedactionLayer } from '@shared/data/types/redaction'

export interface RequestDetailDialogProps {
  requestId: string | null
  open: boolean
  onOpenChange: (open: boolean) => void
}

const LAYER_LABEL_KEYS: Record<RedactionLayer, string> = {
  secret: 'settings.redaction.layers.secrets.title',
  rule: 'settings.redaction.layers.rules.title',
  local_model: 'settings.redaction.layers.local_model.title'
}

export function RequestDetailDialog({ requestId, open, onOpenChange }: RequestDetailDialogProps) {
  const { t } = useTranslation()
  const [revealedMap, setRevealedMap] = useState<Record<string, string>>({})
  const [whitelistingHash, setWhitelistingHash] = useState<string | null>(null)

  const { data: detail, isLoading } = useQuery('/redaction/requests/:id', {
    params: { id: requestId ?? '' },
    enabled: open && Boolean(requestId)
  })

  // Wipe decrypted originals whenever the dialog closes so plaintext never lingers in state.
  useEffect(() => {
    if (!open) {
      setRevealedMap({})
      setWhitelistingHash(null)
    }
  }, [open])

  const handleToggleReveal = async (valueHash: string) => {
    if (valueHash in revealedMap) {
      setRevealedMap((prev) => {
        const next = { ...prev }
        delete next[valueHash]
        return next
      })
      return
    }

    try {
      const result = await ipcApi.request('redaction.reveal_value', { valueHash })
      if (result.value !== null) {
        setRevealedMap((prev) => ({ ...prev, [valueHash]: result.value! }))
      } else {
        toast.error(t('settings.redaction.audit.reveal_unavailable'))
      }
    } catch {
      toast.error(t('settings.redaction.audit.reveal_unavailable'))
    }
  }

  const handleWhitelist = async (valueHash: string) => {
    setWhitelistingHash(valueHash)
    try {
      const result = await ipcApi.request('redaction.whitelist_by_hash', { valueHash })
      if (result.added) {
        toast.success(t('settings.redaction.whitelist.added'))
      } else {
        toast.error(t('settings.redaction.audit.reveal_unavailable'))
      }
    } catch {
      toast.error(t('common.save_failed'))
    } finally {
      setWhitelistingHash(null)
    }
  }

  const request = detail?.request
  const hits = detail?.hits ?? []

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent size="lg">
        <DialogHeader>
          <DialogTitle>{t('settings.redaction.audit.detail_title')}</DialogTitle>
          <DialogDescription>
            {request
              ? `${request.sourceName} → ${request.providerName} · ${
                  request.modelId.includes('::')
                    ? request.modelId.slice(request.modelId.indexOf('::') + 2)
                    : request.modelId
                }`
              : t('settings.redaction.audit.detail_loading')}
          </DialogDescription>
        </DialogHeader>

        {isLoading && (
          <div className="py-6 text-center text-xs text-muted-foreground">
            {t('settings.redaction.audit.detail_loading')}
          </div>
        )}

        {request && (
          <div className="flex flex-col gap-4">
            <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
              <Badge variant={request.status === 'degraded' ? 'destructive' : 'secondary'}>{request.status}</Badge>
              <span className="tabular-nums">{new Date(request.createdAt).toLocaleString()}</span>
              <span className="tabular-nums">
                {t('settings.redaction.audit.detail_counts', {
                  redacted: request.redactedCount,
                  restored: request.restoredCount,
                  unrestored: request.unrestoredCount
                })}
              </span>
            </div>

            {request.degradedReason && (
              <div className="rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2 text-xs text-destructive">
                {request.degradedReason}
              </div>
            )}

            <ScrollArea className="max-h-80" contentProps={{ className: 'pr-1' }}>
              <div className="flex flex-col gap-2">
                {hits.length === 0 ? (
                  <div className="py-4 text-center text-xs text-muted-foreground">
                    {t('settings.redaction.audit.no_hits')}
                  </div>
                ) : (
                  hits.map((hit) => {
                    const revealed = revealedMap[hit.valueHash]
                    return (
                      <div
                        key={hit.id}
                        className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/70 px-3 py-2">
                        <div className="flex min-w-0 flex-1 flex-col gap-1">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <Badge variant="outline" className="font-mono text-[11px]">
                              {hit.placeholder}
                            </Badge>
                            <Badge variant="secondary" className="text-[11px]">
                              {t(LAYER_LABEL_KEYS[hit.layer])}
                            </Badge>
                            <span className="text-[11px] text-muted-foreground tabular-nums">×{hit.occurrences}</span>
                          </div>
                          <code className="truncate font-mono text-xs text-foreground">
                            {revealed !== undefined ? revealed : hit.maskedPreview}
                          </code>
                        </div>

                        {hit.canReveal && (
                          <div className="flex items-center gap-1.5">
                            <Button
                              variant="ghost"
                              size="icon"
                              className="size-7"
                              aria-label={
                                revealed !== undefined
                                  ? t('settings.redaction.audit.hide_original')
                                  : t('settings.redaction.audit.reveal_original')
                              }
                              onClick={() => void handleToggleReveal(hit.valueHash)}>
                              {revealed !== undefined ? <EyeOff className="size-3.5" /> : <Eye className="size-3.5" />}
                            </Button>
                            <Button
                              variant="outline"
                              size="sm"
                              className="h-7 text-xs"
                              disabled={whitelistingHash === hit.valueHash}
                              onClick={() => void handleWhitelist(hit.valueHash)}>
                              <ShieldPlus className="mr-1 size-3" />
                              {t('settings.redaction.audit.add_whitelist')}
                            </Button>
                          </div>
                        )}
                      </div>
                    )
                  })
                )}
              </div>
            </ScrollArea>
          </div>
        )}
      </DialogContent>
    </Dialog>
  )
}
