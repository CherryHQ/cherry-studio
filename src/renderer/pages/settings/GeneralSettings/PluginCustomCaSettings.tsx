import { Plus, Trash2 } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, HelpTooltip, Switch } from '@cherrystudio/ui'
import { useMultiplePreferences, usePreference } from '@data/hooks/usePreference'
import { SettingDivider, SettingRow, SettingRowTitle } from '@renderer/components/SettingsPrimitives'
import { ipcApi } from '@renderer/ipc'
import { settingsFlatDividerClassName } from '@renderer/pages/settings/settingsStyles'
import { toast } from '@renderer/services/toast'
import type { PluginCustomCaInspection } from '@shared/ipc/schemas/plugin'

export const MAX_CUSTOM_CA_FILES = 16

interface InspectedEntryState {
  readonly inspection?: PluginCustomCaInspection
  readonly error?: string
}

export function PluginCustomCaSettings() {
  const { t } = useTranslation()
  const [rawEnabled, setEnabled] = usePreference('feature.plugins.custom_ca.enabled')
  const [customCaPrefs, setCustomCaPrefs] = useMultiplePreferences(
    {
      certPaths: 'feature.plugins.custom_ca.cert_paths',
      pinnedFingerprints: 'feature.plugins.custom_ca.pinned_fingerprints'
    },
    { optimistic: false }
  )
  const enabled = rawEnabled === true
  const certPaths = useMemo(
    () => (Array.isArray(customCaPrefs.certPaths) ? customCaPrefs.certPaths : []),
    [customCaPrefs.certPaths]
  )
  const pinnedFingerprints = useMemo(
    () => (Array.isArray(customCaPrefs.pinnedFingerprints) ? customCaPrefs.pinnedFingerprints : []),
    [customCaPrefs.pinnedFingerprints]
  )
  const certPathsRef = useRef<readonly string[]>(certPaths)
  const pinnedFingerprintsRef = useRef<readonly string[]>(pinnedFingerprints)
  const pendingMutationsRef = useRef(0)
  const mutationQueueRef = useRef<Promise<void>>(Promise.resolve())
  const [inspections, setInspections] = useState<Record<string, InspectedEntryState>>({})
  const inspectionsRef = useRef(inspections)
  inspectionsRef.current = inspections
  const [pendingInspection, setPendingInspection] = useState<PluginCustomCaInspection | null>(null)
  const [selecting, setSelecting] = useState(false)

  useEffect(() => {
    if (pendingMutationsRef.current === 0) {
      certPathsRef.current = certPaths
      pinnedFingerprintsRef.current = pinnedFingerprints
    }
  }, [certPaths, pinnedFingerprints])

  const enqueueMutation = (
    mutator: (current: {
      readonly paths: readonly string[]
      readonly pinned: readonly string[]
    }) => { readonly paths: readonly string[]; readonly pinned: readonly string[] } | null
  ): Promise<void> => {
    pendingMutationsRef.current += 1
    const run = async () => {
      const prevPaths = certPathsRef.current
      const prevPinned = pinnedFingerprintsRef.current
      const next = mutator({ paths: prevPaths, pinned: prevPinned })
      if (!next) return
      certPathsRef.current = next.paths
      pinnedFingerprintsRef.current = next.pinned
      try {
        await setCustomCaPrefs({
          pinnedFingerprints: [...next.pinned],
          certPaths: [...next.paths]
        })
      } catch (err) {
        certPathsRef.current = prevPaths
        pinnedFingerprintsRef.current = prevPinned
        const reason = err instanceof Error ? err.message : String(err)
        toast.error({ title: reason })
        throw err
      }
    }
    const nextPromise = mutationQueueRef.current.then(run, run)
    mutationQueueRef.current = nextPromise
      .catch(() => undefined)
      .finally(() => {
        pendingMutationsRef.current = Math.max(0, pendingMutationsRef.current - 1)
      })
    return nextPromise
  }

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
    if (certPathsRef.current.length >= MAX_CUSTOM_CA_FILES) {
      toast.error({
        title: t('settings.plugins.custom_ca.max_files', { max: MAX_CUSTOM_CA_FILES })
      })
      return
    }

    setSelecting(true)
    try {
      const selected = await window.api.file.select({
        filters: [{ name: t('settings.plugins.custom_ca.file_filter'), extensions: ['pem', 'crt', 'cer'] }]
      })
      const filePath = selected?.[0]?.path?.trim()
      if (!filePath || certPathsRef.current.includes(filePath)) return

      const inspection = await ipcApi.request('plugin.tls.inspect_ca_file', { filePath })
      setPendingInspection(inspection)
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err)
      toast.error({
        title: t('settings.plugins.custom_ca.invalid_file', { reason })
      })
    } finally {
      setSelecting(false)
    }
  }

  const handleConfirmPendingCertificate = async () => {
    const inspectionToConfirm = pendingInspection
    if (!inspectionToConfirm) return
    const { filePath, certificates } = inspectionToConfirm
    let limitExceeded = false
    setInspections((prev) => ({ ...prev, [filePath]: { inspection: inspectionToConfirm } }))
    setPendingInspection(null)

    await enqueueMutation(({ paths, pinned }) => {
      if (!paths.includes(filePath) && paths.length >= MAX_CUSTOM_CA_FILES) {
        limitExceeded = true
        return null
      }
      const nextPaths = paths.includes(filePath) ? paths : [...paths, filePath]
      const nextPinned = Array.from(new Set([...pinned, ...certificates.map((cert) => cert.fingerprint256)]))
      return { paths: nextPaths, pinned: nextPinned }
    }).catch(() => undefined)

    if (limitExceeded) {
      toast.error({
        title: t('settings.plugins.custom_ca.max_files', { max: MAX_CUSTOM_CA_FILES })
      })
    }
  }

  const handleCancelPendingCertificate = () => {
    setPendingInspection(null)
  }

  const handleRemoveCertificate = async (targetPath: string) => {
    await enqueueMutation(({ paths, pinned }) => {
      const nextPaths = paths.filter((item) => item !== targetPath)
      const removedFps = new Set(
        inspectionsRef.current[targetPath]?.inspection?.certificates.map((c) => c.fingerprint256)
      )
      const keptOtherFps = new Set<string>()
      for (const remainingPath of nextPaths) {
        const certs = inspectionsRef.current[remainingPath]?.inspection?.certificates ?? []
        for (const cert of certs) {
          keptOtherFps.add(cert.fingerprint256)
        }
      }
      const nextPinned =
        nextPaths.length === 0 ? [] : pinned.filter((fp) => !removedFps.has(fp) || keptOtherFps.has(fp))
      return { paths: nextPaths, pinned: nextPinned }
    }).catch(() => undefined)
  }

  const handleClearCertificates = async () => {
    setPendingInspection(null)
    await enqueueMutation(({ paths, pinned }) => {
      if (paths.length === 0 && pinned.length === 0) return null
      return { paths: [], pinned: [] }
    }).catch(() => undefined)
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
          {pendingInspection && (
            <div
              role="region"
              aria-label={t('settings.plugins.custom_ca.confirm_title')}
              className="mb-2 flex flex-col gap-2 rounded-md border border-border px-3 py-2.5 text-xs">
              <div className="space-y-0.5">
                <div className="font-medium text-foreground">{t('settings.plugins.custom_ca.confirm_title')}</div>
                <div className="text-muted-foreground">{t('settings.plugins.custom_ca.confirm_description')}</div>
                <div className="break-all font-mono text-foreground">{pendingInspection.filePath}</div>
              </div>
              <div className="flex flex-col gap-2">
                {pendingInspection.certificates.map((cert) => (
                  <div
                    key={cert.fingerprint256}
                    className="space-y-0.5 rounded border border-border-subtle px-2.5 py-2 text-muted-foreground">
                    <div className="font-medium text-foreground">{cert.subject}</div>
                    <div>{t('settings.plugins.custom_ca.issuer', { issuer: cert.issuer })}</div>
                    <div>{t('settings.plugins.custom_ca.expires', { date: cert.validTo })}</div>
                    <div className="break-all font-mono">
                      {t('settings.plugins.custom_ca.fingerprint', { fingerprint: cert.fingerprint256 })}
                    </div>
                    {!cert.isCa && (
                      <div className="font-medium text-destructive">
                        {t('settings.plugins.custom_ca.not_ca_warning')}
                      </div>
                    )}
                  </div>
                ))}
              </div>
              <div className="flex items-center justify-end gap-2">
                <Button variant="outline" size="sm" className="h-7" onClick={handleCancelPendingCertificate}>
                  {t('common.cancel')}
                </Button>
                <Button size="sm" className="h-7" onClick={() => void handleConfirmPendingCertificate()}>
                  {t('settings.plugins.custom_ca.confirm_add')}
                </Button>
              </div>
            </div>
          )}
          {certPaths.length > 0 && (
            <div
              className="flex flex-col gap-2 pb-2"
              role="list"
              aria-label={t('settings.plugins.custom_ca.files_title')}>
              {certPaths.map((filePath) => {
                const entry = inspections[filePath]
                const certs = entry?.inspection?.certificates ?? []

                return (
                  <div
                    key={filePath}
                    role="listitem"
                    className="flex items-start justify-between gap-3 rounded-md border border-border-subtle px-3 py-2 text-xs">
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="truncate font-mono text-foreground" title={filePath}>
                        {filePath}
                      </div>
                      {certs.map((cert) => (
                        <div key={cert.fingerprint256} className="space-y-0.5 text-muted-foreground">
                          <div>
                            {cert.subject} · {t('settings.plugins.custom_ca.issuer', { issuer: cert.issuer })} ·{' '}
                            {t('settings.plugins.custom_ca.expires', { date: cert.validTo })}
                          </div>
                          <div className="break-all font-mono">
                            {t('settings.plugins.custom_ca.fingerprint', { fingerprint: cert.fingerprint256 })}
                          </div>
                          {!cert.isCa && (
                            <div className="text-destructive">{t('settings.plugins.custom_ca.not_ca_warning')}</div>
                          )}
                        </div>
                      ))}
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
