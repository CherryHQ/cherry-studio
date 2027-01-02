import { useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, Checkbox, Label, ScrollArea } from '@cherrystudio/ui'
import { ipcApi } from '@renderer/ipc'
import type { SyncRecoveryPreview } from '@shared/ipc/schemas/preferenceSync'

export default function SyncRecoveryConflicts({
  confirmationId,
  conflicts,
  selected,
  busy,
  onSelect
}: {
  confirmationId: string
  conflicts: NonNullable<SyncRecoveryPreview['conflicts']>
  selected: string[]
  busy: boolean
  onSelect: (id: string, checked: boolean) => void
}) {
  const { t } = useTranslation()
  const [detail, setDetail] = useState<{ id: string; saved: string; remote: string }>()
  const [loading, setLoading] = useState(false)
  const [failed, setFailed] = useState(false)

  async function inspect(conflictId: string) {
    setFailed(false)
    if (detail?.id === conflictId) {
      setDetail(undefined)
      return
    }
    setLoading(true)
    try {
      const values = await ipcApi.request('preference_sync.recovery.conflict', { confirmationId, conflictId })
      setDetail({ id: conflictId, ...values })
    } catch {
      setDetail(undefined)
      setFailed(true)
    } finally {
      setLoading(false)
    }
  }

  return (
    <ScrollArea className="max-h-[50vh]" contentProps={{ className: 'space-y-2 p-[3px]' }}>
      {conflicts.map(({ id, key }) => (
        <div key={id} className="space-y-2">
          <Button
            variant={selected.includes(id) ? 'secondary' : 'outline'}
            className="h-auto w-full justify-start overflow-hidden text-left break-all whitespace-normal"
            disabled={busy || loading}
            aria-expanded={detail?.id === id}
            onClick={() => void inspect(id)}>
            {key}
          </Button>
          {detail?.id === id && (
            <div className="space-y-3 px-2">
              <div className="grid min-w-0 gap-2 sm:grid-cols-2">
                {(
                  [
                    ['settings.data.sync.recovery_saved_value', detail.saved],
                    ['settings.data.sync.recovery_cloud_value', detail.remote]
                  ] as const
                ).map(([label, value]) => (
                  <div key={label} className="min-w-0 space-y-1">
                    <p className="text-sm font-medium">{t(label)}</p>
                    <ScrollArea className="max-h-48 rounded-md bg-background-subtle">
                      <pre className="p-2 text-xs break-words whitespace-pre-wrap">{value}</pre>
                    </ScrollArea>
                  </div>
                ))}
              </div>
              <div className="flex items-center gap-2">
                <Checkbox
                  id={id}
                  disabled={busy}
                  checked={selected.includes(id)}
                  onCheckedChange={(state) => onSelect(id, state === true)}
                />
                <Label htmlFor={id}>{t('settings.data.sync.select_saved_value')}</Label>
              </div>
            </div>
          )}
        </div>
      ))}
      {failed && (
        <p role="alert" className="text-sm text-destructive">
          {t('settings.data.sync.action_failed')}
        </p>
      )}
    </ScrollArea>
  )
}
