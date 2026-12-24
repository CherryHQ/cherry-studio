import { ArrowRight, Eye, EyeOff, ShieldPlus } from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, Tooltip } from '@cherrystudio/ui'
import { ipcApi } from '@renderer/ipc'
import { toast } from '@renderer/services/toast'
import { cn } from '@renderer/utils/style'
import type { RedactionDistinctValueItem, RedactionValueHitRecord } from '@shared/data/types/redaction'

import { layerIndicators } from './RedactionIndicators'

export function RedactionValueRow({ item }: { item: RedactionDistinctValueItem | RedactionValueHitRecord }) {
  const { t } = useTranslation()
  // Keep the plaintext local to the mounted row so leaving this view hides it again.
  const [original, setOriginal] = useState<string | null>(null)
  const [revealing, setRevealing] = useState(false)
  const [adding, setAdding] = useState(false)
  const { icon: Icon, label, className } = layerIndicators[item.layer]
  const visible = item.canReveal && original !== null
  const revealLabel = visible
    ? t('settings.redaction.audit.hide_original')
    : t('settings.redaction.audit.reveal_original')
  const whitelistLabel = t('settings.redaction.audit.add_whitelist')

  const toggleReveal = async () => {
    if (visible) {
      setOriginal(null)
      return
    }
    setRevealing(true)
    try {
      const { value } = await ipcApi.request('redaction.reveal_value', { valueHash: item.valueHash })
      if (value === null) toast.error(t('settings.redaction.audit.reveal_unavailable'))
      else setOriginal(value)
    } catch {
      toast.error(t('settings.redaction.audit.reveal_unavailable'))
    } finally {
      setRevealing(false)
    }
  }

  const whitelist = async () => {
    setAdding(true)
    try {
      const { added } = await ipcApi.request('redaction.whitelist_by_hash', { valueHash: item.valueHash })
      if (added) toast.success(t('settings.redaction.whitelist.added'))
      else toast.error(t('settings.redaction.audit.reveal_unavailable'))
    } catch {
      toast.error(t('common.save_failed'))
    } finally {
      setAdding(false)
    }
  }

  return (
    <div className="@container/value">
      <div className="flex items-center gap-3 px-1 py-2.5">
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
            <code className="min-w-0 font-mono text-[13px] break-all text-foreground select-text">
              {visible ? original : item.maskedPreview}
            </code>
            {'placeholder' in item && (
              <span className="inline-flex min-w-0 items-center gap-2">
                <ArrowRight className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
                <code className="rounded bg-background-subtle px-1.5 py-0.5 font-mono text-xs break-all">
                  {item.placeholder}
                </code>
              </span>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground tabular-nums">
            <span className="inline-flex items-center gap-1">
              <Icon className={cn('size-3.5', className)} aria-hidden />
              {t(label)}
            </span>
            {'occurrences' in item ? (
              <span>×{item.occurrences}</span>
            ) : (
              <>
                <span>
                  {t('settings.redaction.audit.value_meta', {
                    occurrences: item.totalOccurrences,
                    requests: item.requestCount
                  })}
                </span>
                <span className="truncate">{item.providers.join(' · ')}</span>
              </>
            )}
          </div>
        </div>
        {item.canReveal && (
          <div className="flex shrink-0 items-center gap-1.5">
            <Tooltip content={revealLabel} asChild>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                loading={revealing}
                aria-label={revealLabel}
                onClick={() => void toggleReveal()}>
                {visible ? <EyeOff /> : <Eye />}
              </Button>
            </Tooltip>
            <Tooltip content={whitelistLabel} asChild>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="px-1.5 @[430px]/value:px-2.5"
                aria-label={whitelistLabel}
                loading={adding}
                onClick={() => void whitelist()}>
                <ShieldPlus />
                <span className="hidden @[430px]/value:inline">{whitelistLabel}</span>
              </Button>
            </Tooltip>
          </div>
        )}
      </div>
    </div>
  )
}
