import type { FormEvent } from 'react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import useSWR from 'swr'

import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
  Label
} from '@cherrystudio/ui'
import { SettingDivider, SettingGroup, SettingRow, SettingsPageHeader } from '@renderer/components/SettingsPrimitives'
import { ipcApi } from '@renderer/ipc'
import {
  type OfficialSyncEnrollment,
  officialSyncEnrollmentSchema,
  type OfficialSyncTarget
} from '@shared/data/preference/officialSyncSchemas'
import {
  type SelfHostedSyncEnrollment,
  selfHostedSyncEnrollmentSchema,
  type SelfHostedSyncTarget
} from '@shared/data/preference/selfHostedSyncSchemas'
import { IpcError } from '@shared/ipc/errors/IpcError'
import { preferenceSyncErrorCodes } from '@shared/ipc/errors/preferenceSync'
import type { SyncRecoveryPreview, PreferenceSyncStatus } from '@shared/ipc/schemas/preferenceSync'

import { dataSettingsActionsClassName, dataSettingsFirstGroupClassName } from './dataSettingsStyles'
import PreferenceConflictReview from './PreferenceConflictReview'
import PromptConflictReview from './PromptConflictReview'
import SyncPairingDialog from './SyncPairingDialog'
import SyncProfiles from './SyncProfiles'
import SyncRecoveryConflicts from './SyncRecoveryConflicts'
import SyncTargetDetails from './SyncTargetDetails'

const statusKeys = {
  local: 'settings.data.sync.local',
  active: 'settings.data.sync.enabled',
  paused: 'settings.data.sync.paused',
  unavailable: 'settings.data.sync.unavailable'
} as const
type SyncFailure = 'settings.data.sync.action_failed' | 'settings.data.sync.key_store_unavailable'
type SyncTarget = SelfHostedSyncTarget | OfficialSyncTarget
type SyncEnrollment = SelfHostedSyncEnrollment | OfficialSyncEnrollment

function SyncEnrollmentDialog({
  mode,
  busy,
  failure,
  onClose,
  onPair,
  onInitialize,
  onConfirm
}: {
  mode: 'official' | 'self-hosted'
  busy: boolean
  failure?: SyncFailure
  onClose: () => void
  onPair: () => void
  onInitialize: () => void
  onConfirm: (enrollment: SyncEnrollment) => void
}) {
  const { t } = useTranslation()
  const [credential, setCredential] = useState('')
  const [enrollment, setEnrollment] = useState<SyncEnrollment>()
  const [invalid, setInvalid] = useState(false)

  function review(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    try {
      const schema = mode === 'official' ? officialSyncEnrollmentSchema : selfHostedSyncEnrollmentSchema
      const parsed = schema.parse(JSON.parse(credential))
      setEnrollment(parsed)
      setCredential('')
      setInvalid(false)
    } catch {
      setInvalid(true)
    }
  }

  return (
    <Dialog open onOpenChange={(open) => !open && !busy && onClose()}>
      <DialogContent showCloseButton={!busy}>
        <DialogHeader>
          <DialogTitle>
            {t(mode === 'official' ? 'settings.data.sync.official_setup' : 'settings.data.sync.setup')}
          </DialogTitle>
          <DialogDescription>
            {t(
              enrollment
                ? 'settings.data.sync.confirm_description'
                : mode === 'official'
                  ? 'settings.data.sync.official_enrollment_description'
                  : 'settings.data.sync.enrollment_description'
            )}
          </DialogDescription>
        </DialogHeader>
        {enrollment ? (
          <>
            <SyncTargetDetails target={enrollment} />
            {failure && (
              <p role="alert" className="text-sm text-destructive">
                {t(failure)}
              </p>
            )}
            <DialogFooter>
              <Button autoFocus variant="outline" onClick={onClose} disabled={busy}>
                {t('common.cancel')}
              </Button>
              <Button onClick={() => onConfirm(enrollment)} disabled={busy}>
                {t(busy ? 'common.loading' : 'settings.data.sync.enable')}
              </Button>
            </DialogFooter>
          </>
        ) : (
          <form className="space-y-4" onSubmit={review}>
            <div className="space-y-2">
              <Label htmlFor="sync-enrollment">{t('settings.data.sync.enrollment')}</Label>
              <Input
                id="sync-enrollment"
                value={credential}
                type="password"
                autoComplete="off"
                maxLength={4096}
                aria-invalid={invalid}
                aria-describedby={invalid ? 'sync-enrollment-error' : undefined}
                onChange={(event) => {
                  setCredential(event.target.value)
                  setInvalid(false)
                }}
              />
              {invalid && (
                <p id="sync-enrollment-error" role="alert" className="text-sm text-destructive">
                  {t('settings.data.sync.invalid_enrollment')}
                </p>
              )}
            </div>
            {failure && (
              <p role="alert" className="text-sm text-destructive">
                {t(failure)}
              </p>
            )}
            <DialogFooter>
              {mode === 'official' && (
                <>
                  <Button type="button" variant="outline" disabled={busy} onClick={onInitialize}>
                    {t('settings.data.sync.initialize_official_space')}
                  </Button>
                  <Button type="button" variant="outline" disabled={busy} onClick={onPair}>
                    {t('settings.data.sync.pairing_join')}
                  </Button>
                </>
              )}
              <Button type="button" variant="outline" onClick={onClose} disabled={busy}>
                {t('common.cancel')}
              </Button>
              <Button type="submit" disabled={busy || !credential.trim()}>
                {t('settings.data.sync.review')}
              </Button>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  )
}

export default function SyncSettings() {
  const { t, i18n } = useTranslation()
  const { data, error, mutate } = useSWR(
    'preference_sync.status.get',
    () => ipcApi.request('preference_sync.status.get'),
    {
      refreshInterval: 2_000,
      errorRetryInterval: 5_000
    }
  )
  const [setup, setSetup] = useState<'official' | 'self-hosted'>()
  const [pairing, setPairing] = useState<'join' | 'approve'>()
  const [importTarget, setImportTarget] = useState<SyncTarget>()
  const [recoveryReview, setRecoveryReview] = useState<
    { preview: SyncRecoveryPreview } | { result: { queued: number; skipped: number } }
  >()
  const [selectedConflicts, setSelectedConflicts] = useState<string[]>([])
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<SyncFailure>()
  const state = error ? 'unavailable' : data?.state
  const official = data?.target && 'mode' in data.target
  const confirmationId =
    recoveryReview && 'preview' in recoveryReview ? recoveryReview.preview.confirmationId : undefined
  const uploadHold = error ? undefined : data?.uploadHold
  const activity = [
    [t('settings.data.sync.pending_confirmation'), data?.pendingConfirmationCount],
    [t('settings.data.sync.pending_application'), data?.pendingApplicationCount],
    [t('settings.data.sync.retained_conflicts'), data?.retainedConflictCount]
  ] as const

  async function run(request: () => Promise<PreferenceSyncStatus>) {
    setFailure(undefined)
    setBusy(true)
    try {
      await mutate(request, { revalidate: false, throwOnError: true })
      setSetup(undefined)
      setImportTarget(undefined)
    } catch (error) {
      setFailure(
        error instanceof IpcError && error.code === preferenceSyncErrorCodes.KEY_STORE_UNAVAILABLE
          ? 'settings.data.sync.key_store_unavailable'
          : 'settings.data.sync.action_failed'
      )
    } finally {
      setBusy(false)
    }
  }

  async function previewRecovery() {
    const preview = await ipcApi.request('preference_sync.recovery.preview')
    if (preview) {
      setSelectedConflicts([])
      setRecoveryReview({ preview })
    }
    return ipcApi.request('preference_sync.status.get')
  }

  async function queueRecovery(id: string) {
    const result = await ipcApi.request('preference_sync.recovery.queue', {
      confirmationId: id,
      confirmed: true,
      ...(selectedConflicts.length ? { conflictIds: selectedConflicts } : {})
    })
    setRecoveryReview({ result })
    return ipcApi.request('preference_sync.status.get')
  }

  return (
    <div>
      <SettingsPageHeader title={t('settings.data.sync.title')} description={t('settings.data.sync.description')} />
      <SettingGroup variant="plain" className={dataSettingsFirstGroupClassName}>
        <SettingDivider />
        <SettingRow id="setting-data-sync" className="scroll-mt-6" aria-busy={busy}>
          <span role="status" className="text-sm text-foreground">
            {t(state ? statusKeys[state] : 'common.loading')}
          </span>
          <div className={`flex ${dataSettingsActionsClassName}`}>
            {state === 'active' && data?.target && (
              <Button variant="outline" size="sm" disabled={busy} onClick={() => void run(previewRecovery)}>
                {t('settings.data.sync.preview_recovery')}
              </Button>
            )}
            {state === 'active' &&
              data?.target &&
              Boolean(
                data.localPreferenceCount ||
                data.localProviderModelCount ||
                data.localDefinitionCount ||
                data.localPromptCount ||
                data.localTranslationLanguageCount
              ) && (
                <Button
                  variant="outline"
                  size="sm"
                  disabled={busy}
                  onClick={() => {
                    setFailure(undefined)
                    setImportTarget(data.target)
                  }}>
                  {t('settings.data.sync.import_configuration')}
                </Button>
              )}
            {(state === 'local' || (state === 'paused' && !official)) && (
              <Button
                variant={state === 'paused' ? 'outline' : 'default'}
                size="sm"
                disabled={busy}
                onClick={() => {
                  setFailure(undefined)
                  setSetup('self-hosted')
                }}>
                {t(state === 'paused' ? 'settings.data.sync.update_enrollment' : 'settings.data.sync.setup')}
              </Button>
            )}
            {state === 'local' && (
              <Button
                variant="outline"
                size="sm"
                disabled={busy}
                onClick={() => {
                  setFailure(undefined)
                  setSetup('official')
                }}>
                {t('settings.data.sync.official_setup')}
              </Button>
            )}
            {!error && ((official && state === 'active') || data?.canApproveOfficialRecoveryPairing) && (
              <Button variant="outline" size="sm" disabled={busy} onClick={() => setPairing('approve')}>
                {t('settings.data.sync.pairing_approve')}
              </Button>
            )}
            {data?.target && (state === 'active' || state === 'unavailable') && (
              <Button
                variant="outline"
                size="sm"
                disabled={busy || Boolean(error)}
                onClick={() =>
                  void run(() =>
                    official
                      ? ipcApi.request('preference_sync.official.set_enabled', { enabled: false })
                      : ipcApi.request('preference_sync.self_hosted.pause')
                  )
                }>
                {t('settings.data.sync.pause')}
              </Button>
            )}
            {!error &&
              !data?.officialAccountConflict &&
              !data?.backupRestoreHold &&
              (state === 'paused' || state === 'unavailable') && (
                <Button
                  size="sm"
                  disabled={busy}
                  onClick={() =>
                    void run(() =>
                      official
                        ? ipcApi.request('preference_sync.official.set_enabled', { enabled: true })
                        : ipcApi.request('preference_sync.self_hosted.resume')
                    )
                  }>
                  {t(state === 'paused' ? 'settings.data.sync.resume' : 'common.retry')}
                </Button>
              )}
            {error && (
              <Button size="sm" variant="outline" onClick={() => void mutate().catch(() => {})}>
                {t('common.retry')}
              </Button>
            )}
          </div>
        </SettingRow>
        <SettingDivider />
        <SyncProfiles />
        {data?.backupRestoreHold && (
          <>
            <SettingRow>
              <p role="status" className="text-sm text-muted-foreground">
                {t('settings.data.sync.backup_restore_hold')}
              </p>
              {data.canShowPreRestoreCopy && (
                <div className={`flex ${dataSettingsActionsClassName}`}>
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={busy}
                    onClick={() =>
                      void run(async () => {
                        await ipcApi.request('preference_sync.backup_restore.show_copy')
                        return ipcApi.request('preference_sync.status.get')
                      })
                    }>
                    {t('settings.data.sync.show_pre_restore_copy')}
                  </Button>
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={busy}
                    onClick={() => void run(() => ipcApi.request('preference_sync.backup_restore.export_recovery'))}>
                    {t('settings.data.sync.export_recovery')}
                  </Button>
                </div>
              )}
            </SettingRow>
            <SettingDivider />
          </>
        )}
        {data?.officialAccountConflict && (
          <>
            <SettingRow>
              <p role="status" className="text-sm text-muted-foreground">
                {t('settings.data.sync.official_account_conflict')}
              </p>
              {data.canExportOfficialRecovery && (
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy || Boolean(error)}
                  onClick={() => void run(() => ipcApi.request('preference_sync.official.recovery.export'))}>
                  {t('settings.data.sync.export_recovery')}
                </Button>
              )}
            </SettingRow>
            <SettingDivider />
          </>
        )}
        {recoveryReview && (
          <Dialog open onOpenChange={(open) => !open && !busy && setRecoveryReview(undefined)}>
            <DialogContent showCloseButton={!busy}>
              <DialogHeader>
                <DialogTitle>{t('settings.data.sync.preview_recovery')}</DialogTitle>
                <DialogDescription>
                  {'result' in recoveryReview
                    ? t('settings.data.sync.recovery_queued_summary', recoveryReview.result)
                    : t('settings.data.sync.recovery_preview_summary', recoveryReview.preview)}
                </DialogDescription>
              </DialogHeader>
              {failure && (
                <p role="alert" className="text-sm text-destructive">
                  {t(failure)}
                </p>
              )}
              {confirmationId && 'preview' in recoveryReview && recoveryReview.preview.conflicts && (
                <SyncRecoveryConflicts
                  key={confirmationId}
                  confirmationId={confirmationId}
                  conflicts={recoveryReview.preview.conflicts}
                  busy={busy}
                  selected={selectedConflicts}
                  onSelect={(id, checked) =>
                    setSelectedConflicts((current) =>
                      checked ? [...new Set([...current, id])] : current.filter((item) => item !== id)
                    )
                  }
                />
              )}
              <DialogFooter>
                <Button variant="outline" disabled={busy} onClick={() => setRecoveryReview(undefined)}>
                  {t('common.close')}
                </Button>
                {confirmationId &&
                  'preview' in recoveryReview &&
                  (recoveryReview.preview.unchanged > 0 || selectedConflicts.length > 0) && (
                    <Button disabled={busy} onClick={() => void run(() => queueRecovery(confirmationId))}>
                      {t('settings.data.sync.queue_recovery')}
                    </Button>
                  )}
              </DialogFooter>
            </DialogContent>
          </Dialog>
        )}
        {uploadHold && (
          <>
            <p role="status" className="text-sm text-muted-foreground">
              {t(
                uploadHold.reason === 'writes_paused'
                  ? 'settings.data.sync.upload_paused_by_server'
                  : 'settings.data.sync.upload_limited',
                {
                  time: new Intl.DateTimeFormat(i18n.language, { dateStyle: 'medium', timeStyle: 'short' }).format(
                    uploadHold.retryAt
                  )
                }
              )}
            </p>
            <SettingDivider />
          </>
        )}
        {!error && activity.some(([, count]) => count) && (
          <>
            <dl className="grid grid-cols-[1fr_auto] items-baseline gap-x-4 gap-y-2 text-sm">
              {activity.map(([label, count]) =>
                count ? (
                  <div key={label} className="contents">
                    <dt className="text-muted-foreground">{label}</dt>
                    <dd className="m-0 text-end tabular-nums">{count}</dd>
                  </div>
                ) : null
              )}
            </dl>
            <SettingDivider />
          </>
        )}
        <PreferenceConflictReview
          conflicts={error ? undefined : data?.preferenceConflicts}
          onResolve={async (input) => {
            try {
              await mutate(() => ipcApi.request('preference_sync.preference_conflict.resolve', input), {
                revalidate: false,
                throwOnError: true
              })
            } catch (error) {
              await mutate().catch(() => undefined)
              throw error
            }
          }}
        />
        <PromptConflictReview
          conflicts={error ? undefined : data?.promptConflicts}
          orders={error ? undefined : data?.promptOrderConflicts}
          onResolve={({ kind, input }) =>
            mutate(
              () =>
                kind === 'prompt'
                  ? ipcApi.request('preference_sync.prompt_conflict.resolve', input)
                  : ipcApi.request('preference_sync.prompt_order_conflict.resolve', input),
              { revalidate: false, throwOnError: true }
            )
          }
        />
        {data?.target && (
          <>
            <SyncTargetDetails target={data.target} />
            <SettingDivider />
          </>
        )}
        {failure && !setup && !importTarget && !recoveryReview && (
          <p role="alert" className="text-sm text-destructive">
            {t(failure)}
          </p>
        )}
      </SettingGroup>
      {importTarget && (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open && !busy) setImportTarget(undefined)
          }}>
          <DialogContent showCloseButton={!busy}>
            <DialogHeader>
              <DialogTitle>{t('settings.data.sync.import_configuration')}</DialogTitle>
              <DialogDescription>{t('settings.data.sync.import_configuration_description')}</DialogDescription>
            </DialogHeader>
            <SyncTargetDetails target={importTarget} />
            {failure && (
              <p role="alert" className="text-sm text-destructive">
                {t(failure)}
              </p>
            )}
            <DialogFooter>
              <Button autoFocus variant="outline" onClick={() => setImportTarget(undefined)} disabled={busy}>
                {t('common.cancel')}
              </Button>
              <Button
                disabled={busy}
                onClick={() =>
                  void run(() =>
                    'mode' in importTarget
                      ? ipcApi.request('preference_sync.official.import_configuration', {
                          target: importTarget,
                          confirmed: true
                        })
                      : ipcApi.request('preference_sync.self_hosted.import_configuration', {
                          target: importTarget,
                          confirmed: true
                        })
                  )
                }>
                {t(busy ? 'common.loading' : 'settings.data.sync.import_configuration_confirm')}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
      {setup && (
        <SyncEnrollmentDialog
          mode={setup}
          busy={busy}
          failure={failure}
          onClose={() => {
            setFailure(undefined)
            setSetup(undefined)
          }}
          onPair={() => {
            setSetup(undefined)
            setPairing('join')
          }}
          onInitialize={() =>
            void run(() => ipcApi.request('preference_sync.official.space.initialize', { confirmed: true }))
          }
          onConfirm={(enrollment) =>
            void run(() =>
              'mode' in enrollment
                ? ipcApi.request('preference_sync.official.connect', { enrollment, confirmed: true })
                : ipcApi.request('preference_sync.self_hosted.connect', { enrollment, confirmed: true })
            )
          }
        />
      )}
      {pairing && (
        <SyncPairingDialog
          mode={pairing}
          onClose={() => setPairing(undefined)}
          onLinked={(status) => {
            void mutate(status, { revalidate: false })
            setPairing(undefined)
          }}
        />
      )}
    </div>
  )
}
