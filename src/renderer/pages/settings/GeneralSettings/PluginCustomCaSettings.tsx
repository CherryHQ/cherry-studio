import { Plus, Trash2 } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, HelpTooltip, Switch } from '@cherrystudio/ui'
import { usePreference } from '@data/hooks/usePreference'
import { SettingDivider, SettingRow, SettingRowTitle } from '@renderer/components/SettingsPrimitives'
import { ipcApi } from '@renderer/ipc'
import { settingsFlatDividerClassName } from '@renderer/pages/settings/settingsStyles'
import { toast } from '@renderer/services/toast'
import type { PluginCustomCaInspection } from '@shared/ipc/schemas/plugin'

interface InspectedEntryState {
  readonly inspection?: PluginCustomCaInspection
  readonly error?: string
}

export function PluginCustomCaSettings() {
  const { t } = useTranslation()
  const [rawEnabled, setEnabled] = usePreference('feature.plugins.custom_ca.enabled')
  const [rawCertPaths, setCertPaths] = usePreference('feature.plugins.custom_ca.cert_paths')
  const enabled = rawEnabled === true
  const certPaths = useMemo(() => (Array.isArray(rawCertPaths) ? rawCertPaths : []), [rawCertPaths])
  const [inspections, setInspections] = useState<Record<string, InspectedEntryState>>({})
  const inspectionsRef = useRef(inspections)
  inspectionsRef.current = inspections
  const [selecting, setSelecting] = useState(false)

  useEffect(() => {
    if (!enabled || certPaths.length === 0) return
    const pendingPaths = certPaths.filter((p) => !inspectionsRef.current[p])
    if (pendingPaths.length === 0) return

    let cancelled = false
    void (async () => {
      const updates: Record<string, InspectedEntryState> = {}
      for (const filePath of pendingPaths) {
        try {
          const inspection = await ipcApi.request('plugin.tls.inspect_ca_file', { filePath })
          updates[filePath] = { inspection }
        } catch (err) {
          updates[filePath] = { error: err instanceof Error ? err.message : String(err) }
        }
      }
      if (!cancelled) {
        setInspections((prev) => ({ ...prev, ...updates }))
      }
    })()

    return () => {
      cancelled = true
    }
  }, [enabled, certPaths])

  const handleAddCertificate = async () => {
    setSelecting(true)
    try {
      const selected = await window.api.file.select({
        filters: [{ name: t('settings.plugins.custom_ca.file_filter'), extensions: ['pem', 'crt', 'cer'] }]
      })
      const filePath = selected?.[0]?.path?.trim()
      if (!filePath) return

      const inspection = await ipcApi.request('plugin.tls.inspect_ca_file', { filePath })
      setInspections((prev) => ({ ...prev, [filePath]: { inspection } }))

      if (!certPaths.includes(filePath)) {
        await setCertPaths([...certPaths, filePath])
      }
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err)
      toast.error({
        title: t('settings.plugins.custom_ca.invalid_file', { reason })
      })
    } finally {
      setSelecting(false)
    }
  }

  const handleRemoveCertificate = async (targetPath: string) => {
    await setCertPaths(certPaths.filter((item) => item !== targetPath))
  }

  const handleClearCertificates = async () => {
    if (certPaths.length === 0) return
    await setCertPaths([])
  }

  return (
    <>
      <SettingDivider className={settingsFlatDividerClassName} />
      <SettingRow id="setting-general-plugin-custom-ca" className="scroll-mt-6">
        <SettingRowTitle>
          <span>{t('settings.plugins.custom_ca.title')}</span>
          <HelpTooltip content={t('settings.plugins.custom_ca.tip')} placement="right" />
        </SettingRowTitle>
        <Switch
          aria-label={t('settings.plugins.custom_ca.title')}
          checked={enabled}
          onCheckedChange={(checked) => void setEnabled(checked)}
        />
      </SettingRow>
      {enabled && (
        <>
          <SettingDivider className={settingsFlatDividerClassName} />
          <SettingRow className="items-start">
            <SettingRowTitle className="mt-1">
              <span>{t('settings.plugins.custom_ca.files_title')}</span>
            </SettingRowTitle>
            <div className="flex flex-wrap items-center justify-end gap-2">
              <Button
                variant="outline"
                size="sm"
                className="h-8 gap-1.5"
                disabled={selecting}
                onClick={() => void handleAddCertificate()}>
                <Plus className="size-3.5" />
                <span>{t('settings.plugins.custom_ca.add')}</span>
              </Button>
              <Button
                variant="outline"
                size="sm"
                className="h-8"
                disabled={certPaths.length === 0}
                onClick={() => void handleClearCertificates()}>
                {t('common.clear')}
              </Button>
            </div>
          </SettingRow>
          {certPaths.length > 0 && (
            <div
              className="flex flex-col gap-2 pb-2"
              role="list"
              aria-label={t('settings.plugins.custom_ca.files_title')}>
              {certPaths.map((filePath) => {
                const entry = inspections[filePath]
                const firstCert = entry?.inspection?.certificates?.[0]
                const count = entry?.inspection?.certificates?.length ?? 0

                return (
                  <div
                    key={filePath}
                    role="listitem"
                    className="flex items-start justify-between gap-3 rounded-md border border-border-subtle px-3 py-2 text-xs">
                    <div className="min-w-0 flex-1 space-y-0.5">
                      <div className="truncate font-mono text-foreground" title={filePath}>
                        {filePath}
                      </div>
                      {firstCert && (
                        <div className="truncate text-muted-foreground">
                          {firstCert.subject} · {t('settings.plugins.custom_ca.expires', { date: firstCert.validTo })} ·{' '}
                          {firstCert.fingerprint256.slice(0, 23)}…{count > 1 ? ` (+${count - 1})` : ''}
                        </div>
                      )}
                      {entry?.error && <div className="text-destructive">{entry.error}</div>}
                    </div>
                    <Button
                      variant="ghost"
                      size="icon"
                      className="size-7 shrink-0 text-muted-foreground hover:text-destructive"
                      aria-label={t('settings.plugins.custom_ca.remove', { path: filePath })}
                      onClick={() => void handleRemoveCertificate(filePath)}>
                      <Trash2 className="size-3.5" />
                    </Button>
                  </div>
                )
              })}
            </div>
          )}
        </>
      )}
    </>
  )
}
