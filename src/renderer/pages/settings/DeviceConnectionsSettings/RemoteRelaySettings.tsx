import { ArrowRight, ArrowUpRight } from 'lucide-react'
import { type ReactNode, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { relayOriginSchema } from '@cherrystudio/remote-protocol'
import {
  Button,
  Field,
  FieldError,
  FieldLabel,
  Input,
  RadioGroup,
  RadioGroupItem,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@cherrystudio/ui'
import { useSharedCacheValue } from '@data/hooks/useCache'
import { useMultiplePreferences } from '@data/hooks/usePreference'
import { SettingRow, SettingTitleExternalLink } from '@renderer/components/SettingsPrimitives'
import { useCherryAccountSession } from '@renderer/hooks/useCherryAccountSession'
import { startCherryCloudSubscription } from '@renderer/services/cherryCloudSubscription'
import { toast } from '@renderer/services/toast'

const relayKeys = {
  enabled: 'feature.remote_access.relay_enabled',
  mode: 'feature.remote_access.relay_mode',
  origin: 'feature.remote_access.relay_origin'
} as const
const statusMessages = {
  connected: 'deviceConnections.relay.status.connected',
  connecting: 'deviceConnections.relay.status.connecting',
  disconnected: 'deviceConnections.relay.status.disconnected',
  entitlement_required: 'deviceConnections.relay.status.entitlement_required',
  sign_in_required: 'deviceConnections.relay.status.sign_in_required',
  unavailable: 'deviceConnections.relay.status.unavailable'
} as const
const preferenceOptions = { optimistic: false }

export function useRelayPreferences() {
  const { t } = useTranslation()
  const [values, update] = useMultiplePreferences(relayKeys, preferenceOptions)
  const [saving, setSaving] = useState(false)
  const save = async (updates: Parameters<typeof update>[0]) => {
    setSaving(true)
    try {
      await update(updates)
      return true
    } catch {
      toast.error(t('common.save_failed'))
      return false
    } finally {
      setSaving(false)
    }
  }

  return { values, save, saving }
}

export type PairingPath = 'official' | 'lan' | 'relay'

export function RemoteRelaySettings({
  directSettings,
  preferences,
  path,
  onCustomPath,
  ready,
  onScan
}: {
  directSettings: ReactNode
  preferences: ReturnType<typeof useRelayPreferences>
  path: PairingPath
  onCustomPath: (next: 'lan' | 'relay') => void
  ready: boolean
  onScan: () => void
}) {
  const { t } = useTranslation()
  const {
    values: { enabled, origin },
    save,
    saving
  } = preferences
  const official = path === 'official'
  const runtime = useSharedCacheValue('feature.remote_access.relay_status')?.status
  const {
    status: account,
    loadState,
    login,
    isAuthorizing
  } = useCherryAccountSession(official || runtime === 'sign_in_required')
  const needsLogin = enabled ? runtime === 'sign_in_required' : official && account && account.phase !== 'signed-in'
  const loadingAccount = official && !enabled && loadState === 'loading'
  const needsPlan = enabled && runtime === 'entitlement_required'
  const [draft, setDraft] = useState<string>()
  const [invalid, setInvalid] = useState(false)
  const address = draft ?? origin ?? ''
  const usingSavedAddress = enabled && address.trim() === origin
  const status = needsLogin
    ? 'sign_in_required'
    : enabled
      ? runtime && runtime !== 'disabled'
        ? runtime
        : 'connecting'
      : 'disconnected'

  const connectCustom = async () => {
    if (!address.trim() && origin) {
      if (await save({ origin: '', enabled: false })) setDraft(undefined)
      return
    }
    const parsed = relayOriginSchema.safeParse(address.trim())
    if (!parsed.success) {
      setInvalid(true)
      return
    }
    if (await save({ mode: 'custom', origin: parsed.data, enabled: true })) setDraft(undefined)
  }

  return (
    <div className="flex flex-col gap-4">
      <Field className="gap-1.5">
        <label className="text-sm" htmlFor="device-connection-method">
          {t('deviceConnections.relay.method')}
        </label>
        <Select
          value={official ? 'official' : 'custom'}
          disabled={saving}
          onValueChange={async (next) => {
            if (next !== 'official' && next !== 'custom') return
            if (
              await save({
                mode: next,
                enabled: next === 'official' || (enabled && relayOriginSchema.safeParse(origin).success)
              })
            ) {
              setDraft(undefined)
              setInvalid(false)
            }
          }}>
          <SelectTrigger id="device-connection-method" className="h-9.5 w-full">
            <SelectValue />
          </SelectTrigger>
          <SelectContent align="end" position="popper">
            <SelectItem value="official">{t('deviceConnections.relay.title')}</SelectItem>
            <SelectItem value="custom">{t('deviceConnections.relay.customize')}</SelectItem>
          </SelectContent>
        </Select>
      </Field>
      {!official && (
        <fieldset className="space-y-1.5">
          <legend className="text-sm">{t('deviceConnections.setup.path')}</legend>
          <RadioGroup
            className="flex flex-wrap gap-x-5"
            value={path}
            aria-label={t('deviceConnections.setup.path')}
            onValueChange={(value) => {
              if (value === 'lan' || value === 'relay') onCustomPath(value)
            }}>
            {(['lan', 'relay'] as const).map((value) => (
              <label key={value} className="flex cursor-pointer items-center gap-2 text-sm">
                <RadioGroupItem value={value} />
                {t(value === 'lan' ? 'deviceConnections.lan.title' : 'deviceConnections.setup.self_hosted')}
              </label>
            ))}
          </RadioGroup>
        </fieldset>
      )}
      {path === 'relay' && (
        <form
          id="pairing-relay-form"
          onSubmit={(event) => {
            event.preventDefault()
            if (ready && usingSavedAddress) onScan()
            else void connectCustom()
          }}>
          <Field data-invalid={invalid} className="gap-1.5">
            <SettingRow>
              <FieldLabel className="font-normal" htmlFor="remote-relay-origin">
                {t('deviceConnections.relay.address')}
              </FieldLabel>
              <SettingTitleExternalLink
                href="https://github.com/CherryHQ/cherry-studio-relay-server#readme"
                className="gap-1 text-xs">
                {t('deviceConnections.relay.setup_guide')}
                <ArrowUpRight aria-hidden="true" className="size-3.5" />
              </SettingTitleExternalLink>
            </SettingRow>
            <Input
              className="h-9.5"
              id="remote-relay-origin"
              value={address}
              disabled={saving}
              aria-invalid={invalid}
              aria-describedby={invalid ? 'remote-relay-error' : undefined}
              placeholder="https://relay.example.com"
              onChange={(event) => {
                setDraft(event.target.value)
                setInvalid(false)
              }}
            />
            {invalid && <FieldError id="remote-relay-error">{t('deviceConnections.relay.invalid')}</FieldError>}
          </Field>
        </form>
      )}
      {path !== 'lan' && (
        <div className="flex flex-col items-start gap-3">
          {(official || enabled) && (
            <span aria-live="polite" className={ready ? 'text-sm text-success' : 'text-sm text-muted-foreground'}>
              {loadingAccount ? t('common.loading') : t(statusMessages[status])}
            </span>
          )}
          <div className="flex flex-wrap items-center gap-2">
            {needsLogin ? (
              <Button
                className="h-9.5"
                disabled={saving}
                loading={isAuthorizing}
                onClick={async () => {
                  if (enabled || (await save({ mode: 'official', enabled: true }))) await login()
                }}>
                {t('deviceConnections.setup.login')}
              </Button>
            ) : needsPlan ? (
              <Button className="h-9.5" onClick={() => void startCherryCloudSubscription()}>
                {t('deviceConnections.relay.view_plans')}
              </Button>
            ) : ready && (official || usingSavedAddress) ? (
              <Button className="h-9.5" onClick={onScan}>
                {t('deviceConnections.setup.scan_action')}
                <ArrowRight />
              </Button>
            ) : path === 'relay' && !usingSavedAddress ? (
              <Button
                className="h-9.5"
                type="submit"
                form="pairing-relay-form"
                disabled={saving || (!address.trim() && !origin)}>
                {t(!address.trim() && origin ? 'common.clear' : 'deviceConnections.relay.connect')}
              </Button>
            ) : official && !enabled && !loadingAccount ? (
              <Button className="h-9.5" disabled={saving} onClick={() => void save({ enabled: true })}>
                {t('deviceConnections.relay.connect')}
              </Button>
            ) : null}
            {enabled && !needsLogin && (
              <Button
                variant="ghost"
                size="sm"
                className="font-normal text-muted-foreground"
                disabled={saving}
                onClick={() => void save({ enabled: false })}>
                {t('deviceConnections.relay.disconnect')}
              </Button>
            )}
          </div>
        </div>
      )}
      {path === 'lan' && directSettings}
    </div>
  )
}
