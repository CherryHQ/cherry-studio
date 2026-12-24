import { Link } from '@tanstack/react-router'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  Badge,
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input
} from '@cherrystudio/ui'
import {
  SettingDivider,
  SettingGroup,
  SettingRow,
  SettingRowTitle,
  SettingsContentColumn,
  SettingsPageHeader,
  SettingTitle
} from '@renderer/components/SettingsPrimitives'
import { useVaultStatus } from '@renderer/components/vault/useVaultStatus'
import { VaultSecretActions } from '@renderer/components/vault/VaultSecretInput'
import { useTheme } from '@renderer/hooks/useTheme'
import { ipcApi } from '@renderer/ipc'
import type { VaultRecoveryKind } from '@shared/ipc/schemas/vault'
import type { OutputFor } from '@shared/ipc/types'

export default function SecuritySettings() {
  const { t, i18n } = useTranslation()
  const sections = {
    providers: { route: '/settings/provider', label: t('settings.vault.partition.providers') },
    mcp: { route: '/settings/mcp', label: t('settings.vault.partition.mcp') },
    preferences: { route: '/settings/data', label: t('settings.vault.partition.preferences') },
    channels: { route: '/settings/channels', label: t('settings.vault.partition.channels') },
    plugins: { route: '/settings/plugins', label: t('settings.vault.partition.plugins') }
  } as const
  const states = {
    unavailable: t('settings.vault.state.unavailable'),
    locked: t('settings.vault.state.locked'),
    unlocked: t('settings.vault.state.unlocked')
  }
  const { theme } = useTheme()
  const { status, setStatus, failed } = useVaultStatus()
  const [inventory, setInventory] = useState<OutputFor<'vault.secrets.list'>>([])
  const [kind, setKind] = useState<VaultRecoveryKind>('passphrase')
  const [unlockSecret, setUnlockSecret] = useState('')
  const [passphrase, setPassphrase] = useState('')
  const [currentPassphrase, setCurrentPassphrase] = useState('')
  const [recoveryCode, setRecoveryCode] = useState('')
  const [confirmReset, setConfirmReset] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(false)

  useEffect(() => {
    let current = true
    if (status) {
      void ipcApi.request('vault.secrets.list').then(
        (entries) => {
          if (current) setInventory(entries)
        },
        () => {
          if (current) setInventory([])
        }
      )
    }
    return () => {
      current = false
    }
  }, [status])

  async function run(action: () => Promise<void>) {
    setBusy(true)
    setError(false)
    try {
      await action()
    } catch {
      setError(true)
    } finally {
      setBusy(false)
    }
  }

  return (
    <SettingsContentColumn theme={theme}>
      <SettingsPageHeader title={t('settings.vault.title')} description={t('settings.vault.description')} />
      {(failed || error) && (
        <p role="alert" className="mx-4 text-error">
          {t('settings.vault.operationFailed')}
        </p>
      )}
      <SettingGroup variant="plain" id="vault-status" className="scroll-mt-6">
        <SettingTitle role="heading" aria-level={2}>
          {t('settings.vault.protection')}
        </SettingTitle>
        <SettingDivider />
        <SettingRow>
          <SettingRowTitle>{t('settings.vault.status')}</SettingRowTitle>
          {status && <Badge variant="outline">{states[status.status]}</Badge>}
        </SettingRow>
        <SettingDivider />
        <SettingRow>
          <SettingRowTitle>{t('settings.vault.keyStore')}</SettingRowTitle>
          <span className="text-sm text-muted-foreground">
            {status?.osKeyStore.backend}{' '}
            {status?.osKeyStore.reason === 'slot_binding_failed'
              ? t('settings.vault.bindingFailed')
              : status && !status.osKeyStore.available && t('settings.vault.state.unavailable')}
          </span>
        </SettingRow>
        <SettingDivider />
        <SettingRow>
          <SettingRowTitle>{t('settings.vault.secretCount')}</SettingRowTitle>
          <span>{status?.secretCount}</span>
        </SettingRow>
        <SettingDivider />
      </SettingGroup>

      {status?.status === 'locked' && (
        <SettingGroup variant="plain" className="mt-7" id="vault-unlock">
          <SettingTitle role="heading" aria-level={2}>
            {t('settings.vault.unlock')}
          </SettingTitle>
          <SettingDivider />
          <p className="mb-3 text-sm text-muted-foreground">{t('settings.vault.lockedHelp')}</p>
          <form
            onSubmit={(event) => {
              event.preventDefault()
              void run(async () => {
                setStatus(await ipcApi.request('vault.unlock', { secret: unlockSecret, kind }))
                setUnlockSecret('')
              })
            }}>
            <SettingRow>
              <SettingRowTitle>{t('settings.vault.unlock')}</SettingRowTitle>
              <div className="flex flex-wrap items-center justify-end gap-2">
                <Button
                  type="button"
                  className="h-8"
                  variant="outline"
                  aria-pressed={kind === 'passphrase'}
                  onClick={() => {
                    setUnlockSecret('')
                    setKind('passphrase')
                  }}>
                  {t('settings.vault.passphrase')}
                </Button>
                <Button
                  type="button"
                  className="h-8"
                  variant="outline"
                  aria-pressed={kind === 'recovery-code'}
                  onClick={() => {
                    setUnlockSecret('')
                    setKind('recovery-code')
                  }}>
                  {t('settings.vault.recoveryCode')}
                </Button>
                <Input
                  type="password"
                  autoComplete="current-password"
                  className="h-8 w-45"
                  aria-label={t(kind === 'passphrase' ? 'settings.vault.passphrase' : 'settings.vault.recoveryCode')}
                  value={unlockSecret}
                  onChange={(event) => setUnlockSecret(event.target.value)}
                />
                <Button type="submit" className="h-8" disabled={busy || !unlockSecret}>
                  {t('settings.vault.unlock')}
                </Button>
              </div>
            </SettingRow>
          </form>
          <SettingDivider />
          <SettingRow>
            <SettingRowTitle>{t('settings.vault.forgot')}</SettingRowTitle>
            <Button className="h-8" variant="outline" disabled={busy} onClick={() => setConfirmReset(true)}>
              {t('settings.vault.reset')}
            </Button>
          </SettingRow>
          <SettingDivider />
        </SettingGroup>
      )}

      <SettingGroup variant="plain" className="mt-7" id="vault-recovery">
        <SettingTitle role="heading" aria-level={2}>
          {t('settings.vault.backupProtection')}
        </SettingTitle>
        <SettingDivider />
        <p className="mb-3 text-sm text-muted-foreground">{t('settings.vault.backupAgain')}</p>
        <form
          onSubmit={(event) => {
            event.preventDefault()
            void run(async () => {
              setStatus(
                await ipcApi.request('vault.passphrase.set', {
                  passphrase,
                  currentPassphrase: status?.hasPassphraseSlot ? currentPassphrase : undefined
                })
              )
              setPassphrase('')
              setCurrentPassphrase('')
            })
          }}>
          <SettingRow>
            <SettingRowTitle>{t('settings.vault.passphrase')}</SettingRowTitle>
            <div className="flex flex-wrap items-center justify-end gap-2">
              {status?.hasPassphraseSlot && (
                <Input
                  className="h-8 w-45"
                  type="password"
                  autoComplete="current-password"
                  aria-label={t('settings.vault.currentPassphrase')}
                  placeholder={t('settings.vault.currentPassphrase')}
                  disabled={busy || status.status === 'locked'}
                  value={currentPassphrase}
                  onChange={(event) => setCurrentPassphrase(event.target.value)}
                />
              )}
              <Input
                className="h-8 w-45"
                type="password"
                autoComplete="new-password"
                aria-label={t('settings.vault.newPassphrase')}
                placeholder={t('settings.vault.newPassphrase')}
                disabled={busy || !status || status.status === 'locked'}
                value={passphrase}
                onChange={(event) => setPassphrase(event.target.value)}
              />
              <Button
                className="h-8"
                variant="outline"
                type="submit"
                disabled={
                  busy ||
                  !status ||
                  status.status === 'locked' ||
                  !passphrase ||
                  (status.hasPassphraseSlot && !currentPassphrase)
                }>
                {t('settings.vault.savePassphrase')}
              </Button>
              <Button
                className="h-8"
                variant="outline"
                type="button"
                disabled={
                  busy || !status?.hasPassphraseSlot || status.status !== 'unlocked' || !status.osKeyStore.available
                }
                onClick={() =>
                  void run(async () => {
                    setStatus(await ipcApi.request('vault.passphrase.remove'))
                    setCurrentPassphrase('')
                  })
                }>
                {t('settings.vault.removePassphrase')}
              </Button>
            </div>
          </SettingRow>
        </form>
        <SettingDivider />
        <SettingRow>
          <SettingRowTitle>{t('settings.vault.recoveryCode')}</SettingRowTitle>
          <Button
            className="h-8"
            variant="outline"
            disabled={busy || status?.status !== 'unlocked'}
            onClick={() =>
              void run(async () => {
                setRecoveryCode((await ipcApi.request('vault.recovery_code.generate')).recoveryCode)
              })
            }>
            {t('settings.vault.generateCode')}
          </Button>
        </SettingRow>
        <SettingDivider />
      </SettingGroup>

      <SettingGroup variant="plain" className="mt-7" id="vault-inventory">
        <SettingTitle role="heading" aria-level={2}>
          {t('settings.vault.inventory')}
        </SettingTitle>
        <SettingDivider />
        {status && !inventory.length && <p className="text-sm text-muted-foreground">{t('settings.vault.empty')}</p>}
        {Object.entries(sections).map(([partition, { route, label }]) => {
          const rows = inventory.filter((entry) => entry.partition === partition)
          if (!rows.length) return null
          return (
            <section key={partition} aria-label={label}>
              <SettingRow>
                <SettingRowTitle>{label}</SettingRowTitle>
                <Link to={route} className="text-sm text-link underline">
                  {t('settings.vault.openSettings')}
                </Link>
              </SettingRow>
              <SettingDivider />
              {rows.map((entry) => (
                <div key={entry.secretKey}>
                  <SettingRow>
                    <div className="min-w-0">
                      <SettingRowTitle className="break-all">{entry.displayName || entry.secretKey}</SettingRowTitle>
                      <p className="text-sm text-muted-foreground">
                        {new Date(entry.updatedAt).toLocaleString(i18n.language)}
                      </p>
                    </div>
                    <div className="flex items-center gap-2">
                      {entry.revealable ? (
                        <>
                          <span>{entry.maskedHint ?? '••••••••'}</span>
                          {status?.status === 'unlocked' && (
                            <VaultSecretActions address={{ partition: entry.partition, secretKey: entry.secretKey }} />
                          )}
                        </>
                      ) : (
                        <Badge variant="outline">{t('settings.vault.protected')}</Badge>
                      )}
                    </div>
                  </SettingRow>
                  <SettingDivider />
                </div>
              ))}
            </section>
          )
        })}
      </SettingGroup>

      <Dialog open={confirmReset} onOpenChange={setConfirmReset}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t('settings.vault.reset')}</DialogTitle>
            <DialogDescription>{t('settings.vault.resetWarning')}</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setConfirmReset(false)}>
              {t('common.cancel')}
            </Button>
            <Button
              variant="destructive"
              disabled={busy}
              onClick={() =>
                void run(async () => {
                  setStatus(await ipcApi.request('vault.reset', { confirmed: true }))
                  setUnlockSecret('')
                  setConfirmReset(false)
                })
              }>
              {t('settings.vault.reset')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <Dialog
        open={!!recoveryCode}
        onOpenChange={(open) => {
          if (!open) setRecoveryCode('')
        }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t('settings.vault.recoveryCode')}</DialogTitle>
            <DialogDescription>{t('settings.vault.codeOnce')}</DialogDescription>
          </DialogHeader>
          <output className="break-all font-mono">{recoveryCode}</output>
          <DialogFooter>
            <Button variant="outline" onClick={() => void run(() => navigator.clipboard.writeText(recoveryCode))}>
              {t('settings.vault.copy')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </SettingsContentColumn>
  )
}
