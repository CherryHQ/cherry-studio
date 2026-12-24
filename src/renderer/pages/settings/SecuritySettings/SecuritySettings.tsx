import { useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  HelpTooltip,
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
import { useTheme } from '@renderer/hooks/useTheme'
import { useVaultStatus } from '@renderer/hooks/useVaultStatus'
import { ipcApi } from '@renderer/ipc'
import type { VaultRecoveryKind } from '@shared/ipc/schemas/vault'

import { settingsControlClasses } from '../settingsStyles'

export default function SecuritySettings() {
  const { t } = useTranslation()
  const states = {
    unavailable: t('settings.vault.state.unavailable'),
    locked: t('settings.vault.state.locked'),
    unlocked: t('settings.vault.state.unlocked')
  }
  const { theme } = useTheme()
  const { status, setStatus, failed } = useVaultStatus()
  const [editing, setEditing] = useState(false)
  function closePassword() {
    setEditing(false)
    setPassphrase('')
    setCurrentPassphrase('')
  }
  const [kind, setKind] = useState<VaultRecoveryKind>('passphrase')
  const [unlockSecret, setUnlockSecret] = useState('')
  const [passphrase, setPassphrase] = useState('')
  const [currentPassphrase, setCurrentPassphrase] = useState('')
  const [recoveryCode, setRecoveryCode] = useState('')
  const [confirmReset, setConfirmReset] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(false)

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
          <SettingRowTitle>{status && states[status.status]}</SettingRowTitle>
        </SettingRow>
        {status?.osKeyStore.reason === 'slot_binding_failed' && (
          <p role="alert" className="text-sm text-error">
            {t('settings.vault.bindingFailed')}
          </p>
        )}
        <SettingDivider />
        {status?.status === 'locked' && (
          <>
            <p className="my-3 text-sm text-muted-foreground">{t('settings.vault.lockedHelp')}</p>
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
                    className={settingsControlClasses.text}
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
          </>
        )}
      </SettingGroup>

      <SettingGroup variant="plain" className="mt-7" id="vault-recovery">
        <SettingTitle role="heading" aria-level={2}>
          {t('settings.vault.backupProtection')}
        </SettingTitle>
        <SettingDivider />
        <p className="mb-3 text-sm text-muted-foreground">{t('settings.vault.backupAgain')}</p>
        <SettingRow>
          <SettingRowTitle>
            {t('settings.vault.passphrase')} <HelpTooltip content={t('settings.vault.localBackupOnly')} />
          </SettingRowTitle>
          <div className="flex flex-wrap items-center justify-end gap-2">
            {status?.hasPassphraseSlot && (
              <span className="text-sm text-muted-foreground">{t('settings.vault.secretSet')}</span>
            )}
            <Button
              className="h-8"
              variant="outline"
              disabled={busy || !status || status.status === 'locked'}
              onClick={() => setEditing(true)}>
              {status?.hasPassphraseSlot ? t('common.edit') : t('settings.vault.savePassphrase')}
            </Button>
            {status?.hasPassphraseSlot && (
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
            )}
          </div>
        </SettingRow>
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

      <Dialog
        open={editing && status?.status !== 'locked'}
        onOpenChange={(open) => {
          if (!open) closePassword()
        }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t('settings.vault.passphrase')}</DialogTitle>
            <DialogDescription>{t('settings.vault.backupAgain')}</DialogDescription>
          </DialogHeader>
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
                closePassword()
              })
            }}>
            <div className="flex flex-col gap-3">
              {status?.hasPassphraseSlot && (
                <Input
                  className={settingsControlClasses.text}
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
                className={settingsControlClasses.text}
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
            </div>
          </form>
        </DialogContent>
      </Dialog>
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
          <code className="break-all font-mono">{recoveryCode}</code>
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
