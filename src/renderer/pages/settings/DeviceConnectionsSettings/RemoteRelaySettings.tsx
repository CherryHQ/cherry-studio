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
import { SettingDivider, SettingRow, SettingTitleExternalLink } from '@renderer/components/SettingsPrimitives'
import { useCherryAccountSession } from '@renderer/hooks/useCherryAccountSession'
import {
  settingsControlClasses,
  settingsFlatDividerClassName,
  settingsSelectContentClassName
} from '@renderer/pages/settings/settingsStyles'
import { startCherryCloudSubscription } from '@renderer/services/cherryCloudSubscription'
import { cn } from '@renderer/utils/style'

import type { PairingPath, useRelayPreferences } from './useRelayPreferences'

const STATUS_MESSAGES = {
  connected: 'deviceConnections.relay.status.connected',
  connecting: 'deviceConnections.relay.status.connecting',
  disconnected: 'deviceConnections.relay.status.disconnected',
  entitlement_required: 'deviceConnections.relay.status.entitlement_required',
  unavailable: 'deviceConnections.relay.status.unavailable'
} as const

export function RemoteRelaySettings({
  layout = 'onboarding',
  directSettings,
  preferences,
  path,
  onCustomPath,
  isReady,
  onScan,
  draft,
  onDraftChange
}: {
  layout?: 'onboarding' | 'settings'
  directSettings: ReactNode
  preferences: ReturnType<typeof useRelayPreferences>
  path: PairingPath
  onCustomPath: (next: 'lan' | 'relay') => void
  isReady: boolean
  onScan: () => void
  draft: string | undefined
  onDraftChange: (next: string | undefined) => void
}) {
  const { t } = useTranslation()
  const isSettings = layout === 'settings'
  const {
    values: { enabled, origin },
    save,
    isSaving
  } = preferences
  const isOfficial = path === 'official'
  const runtime = useSharedCacheValue('feature.remote_access.relay_status')?.status
  const {
    status: account,
    loadState,
    login,
    isAuthorizing
  } = useCherryAccountSession(isOfficial || runtime === 'sign_in_required')
  const isLoginRequired = enabled
    ? runtime === 'sign_in_required'
    : isOfficial && account && account.phase !== 'signed-in'
  const isAccountLoading = isOfficial && !enabled && loadState === 'loading'
  const isPlanRequired = enabled && runtime === 'entitlement_required'
  const [isInvalid, setIsInvalid] = useState(false)
  const address = draft ?? origin ?? ''
  const isSavedAddress = !!origin && address.trim() === origin
  const status = isLoginRequired
    ? 'sign_in_required'
    : enabled
      ? runtime && runtime !== 'disabled'
        ? runtime
        : 'connecting'
      : 'disconnected'

  const saveCustomAddress = async () => {
    if (!address.trim() && origin) {
      if (await save({ origin: '', enabled: false })) onDraftChange(undefined)
      return
    }
    const parsed = relayOriginSchema.safeParse(address.trim())
    if (!parsed.success) {
      setIsInvalid(true)
      return
    }
    if (await save({ mode: 'custom', origin: parsed.data, enabled: false })) onDraftChange(undefined)
  }

  const selectMode = async (mode: 'official' | 'custom') => {
    if (await save({ mode, enabled: false })) {
      onDraftChange(undefined)
      setIsInvalid(false)
    }
  }

  const signIn = async () => {
    if (enabled || (await save({ mode: 'official', enabled: true }))) await login()
  }

  const methodSelect = (
    <Select
      value={isOfficial ? 'official' : 'custom'}
      disabled={isSaving}
      onValueChange={(next) => {
        if (next === 'official' || next === 'custom') void selectMode(next)
      }}>
      <SelectTrigger
        id="device-connection-method"
        size={isSettings ? 'sm' : 'default'}
        className={isSettings ? cn('ml-auto', settingsControlClasses.field) : 'w-full'}>
        <SelectValue />
      </SelectTrigger>
      <SelectContent className={settingsSelectContentClassName} align="end" position="popper">
        <SelectItem value="official">{t('deviceConnections.relay.title')}</SelectItem>
        <SelectItem value="custom">{t('deviceConnections.relay.customize')}</SelectItem>
      </SelectContent>
    </Select>
  )

  const actionSize = isSettings ? 'default' : 'lg'
  const showStatus = (isSettings && isOfficial) || ((isOfficial || enabled) && status !== 'sign_in_required')
  const relayStatus = showStatus ? (
    <span
      aria-live="polite"
      className={cn('inline-flex items-center gap-2 text-sm', isReady ? 'text-success' : 'text-muted-foreground')}>
      {isSettings && isReady && <span aria-hidden="true" className="size-2 shrink-0 rounded-full bg-success" />}
      {isAccountLoading
        ? t('common.loading')
        : status === 'sign_in_required'
          ? t('deviceConnections.relay.status.disconnected')
          : t(STATUS_MESSAGES[status])}
    </span>
  ) : null

  const relayActions = (
    <div className={cn('flex flex-wrap items-center gap-2', isSettings && 'ml-auto justify-end [&_button]:min-h-8')}>
      {isLoginRequired ? (
        <Button size={actionSize} disabled={isSaving} loading={isAuthorizing} onClick={() => void signIn()}>
          {t('deviceConnections.setup.login')}
        </Button>
      ) : isPlanRequired ? (
        <Button size={actionSize} onClick={() => void startCherryCloudSubscription()}>
          {t('deviceConnections.relay.view_plans')}
        </Button>
      ) : !isSettings && isReady && (isOfficial || isSavedAddress) ? (
        <Button size="lg" onClick={onScan}>
          {t('deviceConnections.setup.scan_action')}
          <ArrowRight />
        </Button>
      ) : path === 'relay' && (!isSavedAddress || !enabled) ? (
        <Button
          size={actionSize}
          variant={!address.trim() && origin ? 'outline' : 'default'}
          type="submit"
          form="pairing-relay-form"
          disabled={isSaving || (!address.trim() && !origin)}>
          {t(
            isSavedAddress
              ? 'deviceConnections.relay.connect'
              : !address.trim() && origin
                ? 'common.clear'
                : 'common.save'
          )}
        </Button>
      ) : isOfficial && !enabled && !isAccountLoading ? (
        <Button size={actionSize} disabled={isSaving} onClick={() => void save({ enabled: true })}>
          {t('deviceConnections.relay.connect')}
        </Button>
      ) : null}
      {enabled && !isLoginRequired && (
        <Button
          variant="ghost"
          size="sm"
          className="font-normal text-muted-foreground"
          disabled={isSaving}
          onClick={() => void save({ enabled: false })}>
          {t('deviceConnections.relay.disconnect')}
        </Button>
      )}
    </div>
  )

  const pathSelect = (
    <RadioGroup
      className={cn('flex flex-wrap gap-x-4 gap-y-2', isSettings && 'ml-auto justify-end')}
      value={path}
      aria-label={t('deviceConnections.setup.path')}
      onValueChange={(value) => {
        if (value === 'lan' || value === 'relay') onCustomPath(value)
      }}>
      {(['lan', 'relay'] as const).map((value) => (
        <label key={value} className="flex cursor-pointer items-center gap-2 text-sm">
          <RadioGroupItem size="sm" value={value} />
          {t(value === 'lan' ? 'deviceConnections.lan.title' : 'deviceConnections.setup.self_hosted')}
        </label>
      ))}
    </RadioGroup>
  )

  const relayAddressLabel = (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
      <FieldLabel htmlFor="remote-relay-origin">{t('deviceConnections.relay.address')}</FieldLabel>
      <SettingTitleExternalLink
        href="https://github.com/CherryHQ/cherry-studio-relay-server#readme"
        className="gap-1 text-xs">
        {t('deviceConnections.relay.setup_guide')}
        <ArrowUpRight aria-hidden="true" className="size-3.5" />
      </SettingTitleExternalLink>
    </div>
  )

  const relayAddressField = (
    <Field data-invalid={isInvalid} className="gap-1.5">
      {!isSettings && relayAddressLabel}
      <div className={cn(isSettings && 'flex items-center gap-2')}>
        <Input
          id="remote-relay-origin"
          className={isSettings ? 'h-8 flex-1' : undefined}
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
        {isSettings && relayActions}
      </div>
      {isInvalid && <FieldError id="remote-relay-error">{t('deviceConnections.relay.invalid')}</FieldError>}
    </Field>
  )

  return (
    <div className={cn('flex flex-col', !isSettings && 'gap-4')}>
      {isSettings ? (
        <SettingRow>
          <FieldLabel htmlFor="device-connection-method">{t('deviceConnections.relay.method')}</FieldLabel>
          {methodSelect}
        </SettingRow>
      ) : (
        <Field className="gap-1.5">
          <FieldLabel htmlFor="device-connection-method">{t('deviceConnections.relay.method')}</FieldLabel>
          {methodSelect}
        </Field>
      )}
      {!isOfficial &&
        (isSettings ? (
          <>
            <SettingDivider className={settingsFlatDividerClassName} />
            <SettingRow>
              <span className="text-sm">{t('deviceConnections.setup.path')}</span>
              {pathSelect}
            </SettingRow>
          </>
        ) : (
          <fieldset className="space-y-1.5">
            <legend className="text-sm font-medium">{t('deviceConnections.setup.path')}</legend>
            {pathSelect}
          </fieldset>
        ))}
      {path === 'relay' && (
        <>
          {isSettings && <SettingDivider className={settingsFlatDividerClassName} />}
          <form
            id="pairing-relay-form"
            onSubmit={(event) => {
              event.preventDefault()
              if (!isSettings && isReady && isSavedAddress) onScan()
              else if (isSavedAddress && !enabled) void save({ enabled: true })
              else if (!isSavedAddress) void saveCustomAddress()
            }}>
            {isSettings ? (
              <SettingRow className="items-start">
                <div className="flex min-h-8 items-center">{relayAddressLabel}</div>
                <div className={cn('ml-auto', settingsControlClasses.text)}>{relayAddressField}</div>
              </SettingRow>
            ) : (
              relayAddressField
            )}
          </form>
        </>
      )}
      {path !== 'lan' &&
        (isSettings && isOfficial ? (
          <>
            <SettingDivider className={settingsFlatDividerClassName} />
            <SettingRow>
              {relayStatus}
              {relayActions}
            </SettingRow>
          </>
        ) : isSettings ? (
          relayStatus && (
            <>
              <SettingDivider className={settingsFlatDividerClassName} />
              <SettingRow>{relayStatus}</SettingRow>
            </>
          )
        ) : (
          <div className="flex flex-col items-start gap-3">
            {relayStatus}
            {relayActions}
          </div>
        ))}
      {path === 'lan' && (
        <>
          {isSettings && <SettingDivider className={settingsFlatDividerClassName} />}
          {directSettings}
        </>
      )}
    </div>
  )
}
