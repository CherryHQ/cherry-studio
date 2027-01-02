import { ArrowUpRight } from 'lucide-react'
import { type ReactNode, useId, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { relayOriginSchema } from '@cherrystudio/remote-protocol'
import {
  Button,
  Field,
  FieldError,
  FieldLabel,
  HelpTooltip,
  Input,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Switch
} from '@cherrystudio/ui'
import { useSharedCacheValue } from '@data/hooks/useCache'
import {
  settingsControlClasses,
  settingsFlatDividerClassName,
  settingsSelectContentClassName
} from '@renderer/components/settingsLayoutStyles'
import { SettingDivider, SettingRow, SettingTitleExternalLink } from '@renderer/components/SettingsPrimitives'
import { useCherryAccountSession } from '@renderer/hooks/useCherryAccountSession'
import { startCherryCloudSubscription } from '@renderer/services/cherryCloudSubscription'
import { isOfficialRelayOrigin } from '@shared/utils/officialRelay'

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
  const lanExposureId = useId()
  const relayModeId = useId()
  const relayOriginId = useId()
  const relayErrorId = useId()
  const lanSwitchId = useId()
  const lanExposure = t('deviceConnections.toggle.description')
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
  const isCustomActive = enabled && isPersistedCustom
  const parsedSavedOrigin = isCustomActive && origin ? relayOriginSchema.safeParse(origin) : null
  const isEffectiveOfficial =
    isOfficialSelected || (!!parsedSavedOrigin?.success && isOfficialRelayOrigin(parsedSavedOrigin.data))

  const identityFailure = useSharedCacheValue('feature.remote_access.identity_failure')
  const runtime = useSharedCacheValue('feature.remote_access.relay_status')?.status
  const {
    status: account,
    loadState,
    login,
    cancelLogin,
    isAuthorizing,
    isCancellingLogin
  } = useCherryAccountSession(isEffectiveOfficial || runtime === 'sign_in_required')

  const isLoginRequired =
    isEffectiveOfficial &&
    (runtime === 'sign_in_required' ||
      (runtime !== 'connected' && runtime !== 'entitlement_required' && !!account && account.phase !== 'signed-in'))
  const isPlanRequired = isEffectiveOfficial && enabled && runtime === 'entitlement_required'
  const isAccountLoading =
    isEffectiveOfficial && runtime !== 'connected' && !isLoginRequired && !isPlanRequired && loadState === 'loading'
  const isOfficialConnected = isOfficialSelected && enabled && runtime === 'connected'
  const isCustomConnected = isCustomActive && runtime === 'connected'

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

  const relayDescription =
    relayChoice === 'off'
      ? t('deviceConnections.relay.status.off')
      : relayChoice === 'custom' && !isCustomActive
        ? t('deviceConnections.relay.status.configureCustom')
        : null

  const relayInlineStatus = (() => {
    if (relayChoice === 'off' || (identityFailure && runtime === 'unavailable')) return null
    if (isAccountLoading) {
      return <span className="text-xs text-muted-foreground">{t('common.loading')}</span>
    }
    if (isLoginRequired) {
      return <span className="text-xs text-muted-foreground">{t('deviceConnections.relay.status.disconnected')}</span>
    }
    if (isPlanRequired) {
      return null
    }
    if (relayChoice === 'official') {
      if (isOfficialConnected) {
        return (
          <span className="inline-flex items-center gap-1.5 text-xs text-success">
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
        <span className="inline-flex items-center gap-1.5 text-xs text-success">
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
    return null
  })()

  return (
    <div className="flex flex-col gap-1">
      <section aria-label={t('deviceConnections.relay.section')}>
        <SettingRow>
          <div className="min-w-0 flex-1 space-y-1">
            <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
              <FieldLabel htmlFor={relayModeId}>{t('deviceConnections.relay.section')}</FieldLabel>
              {relayInlineStatus && (
                <span aria-live="polite" className="min-w-0">
                  {relayInlineStatus}
                </span>
              )}
            </div>
            {relayDescription && <p className="text-xs text-muted-foreground">{relayDescription}</p>}
          </div>
          <Select
            value={relayChoice}
            disabled={isSaving}
            onValueChange={(next) => {
              if (next === 'off' || next === 'official' || next === 'custom') void selectRelayMode(next)
            }}>
            <SelectTrigger id={relayModeId} size="sm" className={settingsControlClasses.field}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent align="end" position="popper" className={settingsSelectContentClassName}>
              <SelectItem value="off">{t('deviceConnections.relay.off')}</SelectItem>
              <SelectItem value="official">{t('deviceConnections.relay.title')}</SelectItem>
              <SelectItem value="custom">{t('deviceConnections.setup.self_hosted')}</SelectItem>
            </SelectContent>
          </Select>
        </SettingRow>

        {(relayChoice === 'custom' || isLoginRequired || isPlanRequired) && (
          <SettingDivider className={settingsFlatDividerClassName} />
        )}

        {isLoginRequired && (
          <SettingRow>
            <span className="text-xs text-muted-foreground">{t('deviceConnections.relay.status.signInPrompt')}</span>
            <div className="ml-auto flex shrink-0 items-center gap-2">
              {isAuthorizing && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={isCancellingLogin}
                  onClick={() => void cancelLogin()}>
                  {t('common.cancel')}
                </Button>
              )}
              <Button
                type="button"
                size="sm"
                disabled={isSaving || isCancellingLogin}
                loading={isAuthorizing}
                onClick={() => void signIn()}>
                {t(isAuthorizing ? 'settings.provider.cherry_cloud.signing_in' : 'deviceConnections.setup.login')}
              </Button>
            </div>
          </SettingRow>
        )}

        {isPlanRequired && (
          <SettingRow>
            <span className="text-xs text-warning">{t('deviceConnections.relay.status.entitlement_required')}</span>
            <Button size="sm" onClick={() => void startCherryCloudSubscription()}>
              {t('deviceConnections.relay.view_plans')}
            </Button>
          </SettingRow>
        )}

        {relayChoice === 'custom' && (isLoginRequired || isPlanRequired) && (
          <SettingDivider className={settingsFlatDividerClassName} />
        )}

        {relayChoice === 'custom' && (
          <form
            className="flex flex-col gap-3"
            onSubmit={(event) => {
              event.preventDefault()
              void saveCustomAddress()
            }}>
            <Field data-invalid={isInvalid} className="gap-1.5">
              <div className="flex items-center justify-between gap-2">
                <FieldLabel htmlFor={relayOriginId}>{t('deviceConnections.relay.address')}</FieldLabel>
                <SettingTitleExternalLink
                  href="https://github.com/CherryHQ/cherry-studio-relay-server#readme"
                  className="gap-1 text-xs focus-visible:underline focus-visible:outline-hidden">
                  {t('deviceConnections.relay.setup_guide')}
                  <ArrowUpRight aria-hidden="true" className="size-3.5" />
                </SettingTitleExternalLink>
              </div>
              <div className="flex flex-wrap items-center gap-2 sm:flex-nowrap">
                <Input
                  id={relayOriginId}
                  value={address}
                  disabled={isSaving}
                  aria-invalid={isInvalid}
                  aria-describedby={isInvalid ? relayErrorId : undefined}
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
              {isInvalid && <FieldError id={relayErrorId}>{t('deviceConnections.relay.invalid')}</FieldError>}
            </Field>
          </form>
        )}
      </section>

      <SettingDivider className={settingsFlatDividerClassName} />

      <section aria-label={t('deviceConnections.lan.title')}>
        <SettingRow>
          <div className="min-w-0 flex-1 space-y-1">
            <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
              <label htmlFor={lanSwitchId} className="cursor-pointer text-sm font-medium text-foreground">
                {t('deviceConnections.lan.title')}
              </label>
              <HelpTooltip content={lanExposure} placement="right" className="max-w-56 text-balance" />
              <span id={lanExposureId} hidden>
                {lanExposure}
              </span>
              {isDirectReady && !identityFailure ? (
                <span aria-live="polite" className="inline-flex min-w-0 items-center">
                  {discoveryUnavailable ? (
                    <span className="text-xs text-warning">{t('deviceConnections.discovery.unavailable')}</span>
                  ) : (
                    <span className="inline-flex items-center gap-1.5 text-xs text-success">
                      <span aria-hidden="true" className="size-2 shrink-0 rounded-full bg-success" />
                      {lanStatusAddress
                        ? t('deviceConnections.lan.status.listeningAddress', { address: lanStatusAddress })
                        : t('deviceConnections.lan.status.listeningAuto')}
                    </span>
                  )}
                </span>
              ) : !isDirectReady && isGatewayAvailable && isLanEnabled ? (
                <span aria-live="polite" className="inline-flex flex-wrap items-center gap-2">
                  <span className="text-xs text-warning">{t('deviceConnections.pairing.requiresRunning')}</span>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    loading={isLanBusy}
                    onClick={() => onToggleLan(true)}>
                    {t('common.retry')}
                  </Button>
                </span>
              ) : null}
            </div>
            {!isDirectReady && !(isGatewayAvailable && isLanEnabled) && (
              <p className="text-xs text-muted-foreground">{t('deviceConnections.lan.description')}</p>
            )}
          </div>
          <Switch
            id={lanSwitchId}
            size="sm"
            checked={isLanEnabled && isGatewayAvailable}
            loading={isLanBusy}
            disabled={isLanBusy}
            aria-label={t('deviceConnections.lan.title')}
            aria-describedby={lanExposureId}
            onCheckedChange={onToggleLan}
          />
        </SettingRow>

        {isDirectReady && (
          <>
            <SettingDivider className={settingsFlatDividerClassName} />
            <div className="flex flex-col gap-3">{addressControls}</div>
          </>
        )}
      </section>
    </div>
  )
}
