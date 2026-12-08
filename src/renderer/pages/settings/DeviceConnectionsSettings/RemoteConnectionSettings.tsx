import { ArrowUpRight } from 'lucide-react'
import { type ReactNode, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { relayOriginSchema } from '@cherrystudio/remote-protocol'
import {
  Button,
  Field,
  FieldError,
  FieldLabel,
  Input,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Switch
} from '@cherrystudio/ui'
import { useSharedCacheValue } from '@data/hooks/useCache'
import { SettingDivider, SettingRow, SettingTitleExternalLink } from '@renderer/components/SettingsPrimitives'
import { useCherryAccountSession } from '@renderer/hooks/useCherryAccountSession'
import { startCherryCloudSubscription } from '@renderer/services/cherryCloudSubscription'

import type { useRelayPreferences } from './useRelayPreferences'

type RelayChoice = 'off' | 'official' | 'custom'

export function RemoteConnectionSettings({
  preferences,
  draft,
  onDraftChange,
  isDirectReady,
  isLanEnabled,
  isGatewayAvailable,
  isLanBusy,
  onToggleLan,
  lanStatusAddress,
  discoveryUnavailable,
  addressControls
}: {
  preferences: ReturnType<typeof useRelayPreferences>
  draft: string | undefined
  onDraftChange: (next: string | undefined) => void
  isDirectReady: boolean
  isLanEnabled: boolean
  isGatewayAvailable: boolean
  isLanBusy: boolean
  onToggleLan: (enabled: boolean) => void
  lanStatusAddress: string | null
  discoveryUnavailable: boolean
  addressControls: ReactNode
}) {
  const { t } = useTranslation()
  const {
    values: { enabled, origin, mode },
    save,
    isSaving
  } = preferences
  const isPersistedCustom = mode === 'custom' || (mode === 'auto' && !!origin)
  const persistedRelayChoice: RelayChoice = !enabled ? 'off' : isPersistedCustom ? 'custom' : 'official'
  const [isConfiguringCustom, setIsConfiguringCustom] = useState(false)
  const relayChoice: RelayChoice = isConfiguringCustom ? 'custom' : persistedRelayChoice
  const isOfficialSelected = relayChoice === 'official'

  const runtime = useSharedCacheValue('feature.remote_access.relay_status')?.status
  const {
    status: account,
    loadState,
    login,
    isAuthorizing
  } = useCherryAccountSession(isOfficialSelected || runtime === 'sign_in_required')

  const isLoginRequired =
    isOfficialSelected &&
    (runtime === 'sign_in_required' || (runtime !== 'connected' && !!account && account.phase !== 'signed-in'))
  const isAccountLoading = isOfficialSelected && runtime !== 'connected' && !isLoginRequired && loadState === 'loading'
  const isPlanRequired = isOfficialSelected && enabled && runtime === 'entitlement_required'
  const isCustomActive = enabled && isPersistedCustom
  const isOfficialConnected = isOfficialSelected && enabled && runtime === 'connected'
  const isCustomConnected = relayChoice === 'custom' && isCustomActive && runtime === 'connected'

  const [isInvalid, setIsInvalid] = useState(false)
  const address = draft ?? origin ?? ''
  const isSavedAddress = !!origin && address.trim() === origin

  const saveCustomAddress = async () => {
    const trimmed = address.trim()
    if (!trimmed && origin) {
      if (await save({ origin: '', enabled: false })) {
        onDraftChange(undefined)
        setIsConfiguringCustom(false)
      }
      return
    }
    if (isSavedAddress && !isCustomActive) {
      if (await save({ mode: 'custom', origin, enabled: true })) setIsConfiguringCustom(false)
      return
    }
    const parsed = relayOriginSchema.safeParse(trimmed)
    if (!parsed.success) {
      setIsInvalid(true)
      return
    }
    if (await save({ mode: 'custom', origin: parsed.data, enabled: true })) {
      onDraftChange(undefined)
      setIsConfiguringCustom(false)
    }
  }

  const selectRelayMode = async (next: RelayChoice) => {
    setIsInvalid(false)
    if (next === 'custom') {
      setIsConfiguringCustom(true)
      return
    }
    setIsConfiguringCustom(false)
    onDraftChange(undefined)
    if (next === 'off') {
      if (enabled) await save({ enabled: false })
      return
    }
    await save({ mode: 'official', enabled: true })
  }

  const signIn = async () => {
    if (enabled || (await save({ mode: 'official', enabled: true }))) await login()
  }

  const relayStatusNode = (() => {
    if (relayChoice === 'off') {
      return <span className="text-xs text-muted-foreground">{t('deviceConnections.relay.status.off')}</span>
    }
    if (relayChoice === 'official') {
      if (isAccountLoading) {
        return <span className="text-xs text-muted-foreground">{t('common.loading')}</span>
      }
      if (isLoginRequired) {
        return <span className="text-xs text-muted-foreground">{t('deviceConnections.relay.status.disconnected')}</span>
      }
      if (isPlanRequired) {
        return <span className="text-xs text-warning">{t('deviceConnections.relay.status.entitlement_required')}</span>
      }
      if (isOfficialConnected) {
        return (
          <span className="inline-flex items-center gap-2 text-xs text-success">
            <span aria-hidden="true" className="size-2 shrink-0 rounded-full bg-success" />
            {t('deviceConnections.relay.status.connected')}
          </span>
        )
      }
      if (enabled && runtime === 'unavailable') {
        return <span className="text-xs text-warning">{t('deviceConnections.relay.status.unavailable')}</span>
      }
      return <span className="text-xs text-muted-foreground">{t('deviceConnections.relay.status.connecting')}</span>
    }
    if (isCustomConnected) {
      return (
        <span className="inline-flex items-center gap-2 text-xs text-success">
          <span aria-hidden="true" className="size-2 shrink-0 rounded-full bg-success" />
          {t('deviceConnections.relay.status.connectedOrigin', { origin })}
        </span>
      )
    }
    if (isCustomActive && runtime === 'unavailable') {
      return <span className="text-xs text-warning">{t('deviceConnections.relay.status.unavailable')}</span>
    }
    if (isCustomActive) {
      return <span className="text-xs text-muted-foreground">{t('deviceConnections.relay.status.connecting')}</span>
    }
    return <span className="text-xs text-muted-foreground">{t('deviceConnections.relay.status.configureCustom')}</span>
  })()

  return (
    <div className="flex flex-col gap-1">
      <section aria-label={t('deviceConnections.relay.section')}>
        <SettingRow className="items-start sm:items-center">
          <div className="min-w-0 flex-1 space-y-1">
            <FieldLabel htmlFor="device-connection-relay-mode">{t('deviceConnections.relay.section')}</FieldLabel>
            <div aria-live="polite">{relayStatusNode}</div>
          </div>
          <Select
            value={relayChoice}
            disabled={isSaving}
            onValueChange={(next) => {
              if (next === 'off' || next === 'official' || next === 'custom') void selectRelayMode(next)
            }}>
            <SelectTrigger id="device-connection-relay-mode" className="w-44 shrink-0">
              <SelectValue />
            </SelectTrigger>
            <SelectContent align="end" position="popper">
              <SelectItem value="off">{t('deviceConnections.relay.off')}</SelectItem>
              <SelectItem value="official">{t('deviceConnections.relay.title')}</SelectItem>
              <SelectItem value="custom">{t('deviceConnections.setup.self_hosted')}</SelectItem>
            </SelectContent>
          </Select>
        </SettingRow>

        {isOfficialSelected && isLoginRequired && (
          <div className="mt-3 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border-subtle bg-background-subtle px-3 py-2.5">
            <span className="text-xs text-muted-foreground">{t('deviceConnections.relay.status.signInPrompt')}</span>
            <Button size="sm" disabled={isSaving} loading={isAuthorizing} onClick={() => void signIn()}>
              {t('deviceConnections.setup.login')}
            </Button>
          </div>
        )}

        {isOfficialSelected && isPlanRequired && (
          <div className="mt-3 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border-subtle bg-background-subtle px-3 py-2.5">
            <span className="text-xs text-warning">{t('deviceConnections.relay.status.entitlement_required')}</span>
            <Button size="sm" onClick={() => void startCherryCloudSubscription()}>
              {t('deviceConnections.relay.view_plans')}
            </Button>
          </div>
        )}

        {relayChoice === 'custom' && (
          <form
            id="managed-relay-form"
            className="mt-3 flex flex-col gap-3 rounded-lg border border-border-subtle bg-background-subtle p-3"
            onSubmit={(event) => {
              event.preventDefault()
              void saveCustomAddress()
            }}>
            <Field data-invalid={isInvalid} className="gap-1.5">
              <div className="flex items-center justify-between gap-2">
                <FieldLabel htmlFor="remote-relay-origin">{t('deviceConnections.relay.address')}</FieldLabel>
                <SettingTitleExternalLink
                  href="https://github.com/CherryHQ/cherry-studio-relay-server#readme"
                  className="gap-1 text-xs">
                  {t('deviceConnections.relay.setup_guide')}
                  <ArrowUpRight aria-hidden="true" className="size-3.5" />
                </SettingTitleExternalLink>
              </div>
              <div className="flex flex-wrap items-center gap-2 sm:flex-nowrap">
                <Input
                  id="remote-relay-origin"
                  value={address}
                  disabled={isSaving}
                  aria-invalid={isInvalid}
                  aria-describedby={isInvalid ? 'remote-relay-error' : undefined}
                  placeholder="https://relay.example.com"
                  onChange={(event) => {
                    onDraftChange(event.target.value)
                    setIsInvalid(false)
                  }}
                />
                <div className="flex shrink-0 items-center gap-2">
                  <Button size="sm" type="submit" disabled={isSaving || (!address.trim() && !origin)}>
                    {t(
                      !address.trim() && origin
                        ? 'common.clear'
                        : isSavedAddress && !isCustomActive
                          ? 'deviceConnections.relay.connect'
                          : 'deviceConnections.relay.saveAndConnect'
                    )}
                  </Button>
                  {isCustomActive && (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={isSaving}
                      onClick={() => {
                        setIsConfiguringCustom(false)
                        onDraftChange(undefined)
                        setIsInvalid(false)
                        void save({ enabled: false })
                      }}>
                      {t('deviceConnections.relay.disconnect')}
                    </Button>
                  )}
                </div>
              </div>
              {isInvalid && <FieldError id="remote-relay-error">{t('deviceConnections.relay.invalid')}</FieldError>}
            </Field>
          </form>
        )}
      </section>

      <SettingDivider />

      <section aria-label={t('deviceConnections.lan.title')}>
        <SettingRow className="items-start sm:items-center">
          <div className="min-w-0 flex-1 space-y-1">
            <label
              htmlFor="device-connection-lan-switch"
              className="cursor-pointer text-sm font-medium text-foreground">
              {t('deviceConnections.lan.title')}
            </label>
            <div aria-live="polite" className="flex flex-wrap items-center gap-2">
              {isDirectReady ? (
                discoveryUnavailable ? (
                  <span className="text-xs text-warning">{t('deviceConnections.discovery.unavailable')}</span>
                ) : (
                  <span className="inline-flex items-center gap-2 text-xs text-success">
                    <span aria-hidden="true" className="size-2 shrink-0 rounded-full bg-success" />
                    {lanStatusAddress
                      ? t('deviceConnections.lan.status.listeningAddress', { address: lanStatusAddress })
                      : t('deviceConnections.lan.status.listeningAuto')}
                  </span>
                )
              ) : isGatewayAvailable && isLanEnabled ? (
                <>
                  <span className="text-xs text-warning">{t('deviceConnections.pairing.requiresRunning')}</span>
                  <Button size="sm" variant="outline" loading={isLanBusy} onClick={() => onToggleLan(true)}>
                    {t('common.retry')}
                  </Button>
                </>
              ) : (
                <span className="text-xs text-muted-foreground">{t('deviceConnections.lan.description')}</span>
              )}
            </div>
          </div>
          <Switch
            id="device-connection-lan-switch"
            size="sm"
            checked={isLanEnabled && isGatewayAvailable}
            loading={isLanBusy}
            disabled={isLanBusy}
            aria-label={t('deviceConnections.lan.title')}
            onCheckedChange={onToggleLan}
          />
        </SettingRow>

        {isDirectReady && (
          <div className="mt-3 flex flex-col gap-3 rounded-lg border border-border-subtle bg-background-subtle p-3">
            {addressControls}
          </div>
        )}
      </section>
    </div>
  )
}
