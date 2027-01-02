import { ArrowRight, ArrowUpRight } from 'lucide-react'
import { type ReactNode, useId, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { relayOriginSchema } from '@cherrystudio/remote-protocol'
import {
  Button,
  ControlRow,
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
import { SettingTitleExternalLink } from '@renderer/components/SettingsPrimitives'
import { useCherryAccountSession } from '@renderer/hooks/useCherryAccountSession'
import { startCherryCloudSubscription } from '@renderer/services/cherryCloudSubscription'

import type { PairingPath, useRelayPreferences } from './useRelayPreferences'

const STATUS_MESSAGES = {
  connected: 'deviceConnections.relay.status.connected',
  connecting: 'deviceConnections.relay.status.connecting',
  disconnected: 'deviceConnections.relay.status.disconnected',
  entitlement_required: 'deviceConnections.relay.status.entitlement_required',
  unavailable: 'deviceConnections.relay.status.unavailable'
} as const

export function RemoteRelaySettings({
  directSettings,
  preferences,
  path,
  onCustomPath,
  isReady,
  onScan,
  draft,
  onDraftChange
}: {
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
  // The app page and Settings can both keep this panel mounted, so DOM ids must stay per instance.
  const methodId = useId()
  const formId = useId()
  const originId = useId()
  const errorId = useId()
  const {
    values: { enabled, origin },
    save,
    isSaving
  } = preferences
  const isOfficial = path === 'official'
  const identityFailure = useSharedCacheValue('feature.remote_access.identity_failure')
  const runtime = useSharedCacheValue('feature.remote_access.relay_status')?.status
  const {
    status: account,
    loadState,
    login,
    cancelLogin,
    isAuthorizing,
    isCancellingLogin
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

  const selectedMethodLabel = t(isOfficial ? 'deviceConnections.relay.title' : 'deviceConnections.relay.customize')
  const methodSelect = (
    <Select
      value={isOfficial ? 'official' : 'custom'}
      disabled={isSaving}
      onValueChange={(next) => {
        if (next === 'official' || next === 'custom') void selectMode(next)
      }}>
      <SelectTrigger
        id={methodId}
        className="w-full min-w-0 *:data-[slot=select-value]:min-w-0 [@container(max-height:160px)]:h-8"
        title={selectedMethodLabel}>
        <SelectValue>
          <span className="block min-w-0 truncate text-start">{selectedMethodLabel}</span>
        </SelectValue>
      </SelectTrigger>
      {/* Item alignment lets the menu open over the trigger when the window is short. */}
      <SelectContent className="max-w-[calc(100vw-20px)]" position="item-aligned">
        <SelectItem value="official">{t('deviceConnections.relay.title')}</SelectItem>
        <SelectItem value="custom">{t('deviceConnections.relay.customize')}</SelectItem>
      </SelectContent>
    </Select>
  )

  const showStatus =
    !(identityFailure && status === 'unavailable') && (isOfficial || enabled) && status !== 'sign_in_required'
  const relayStatus = showStatus ? (
    <span aria-live="polite" className="text-sm text-muted-foreground">
      {isAccountLoading ? t('common.loading') : t(STATUS_MESSAGES[status])}
    </span>
  ) : null

  const relayActions = (
    <div className="flex flex-wrap items-center gap-2">
      {isLoginRequired ? (
        <>
          <Button
            type="button"
            size="lg"
            disabled={isSaving || isCancellingLogin}
            loading={isAuthorizing}
            onClick={() => void signIn()}>
            {t(isAuthorizing ? 'settings.provider.cherry_cloud.signing_in' : 'deviceConnections.setup.login')}
          </Button>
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
        </>
      ) : isPlanRequired ? (
        <Button size="lg" onClick={() => void startCherryCloudSubscription()}>
          {t('deviceConnections.relay.view_plans')}
        </Button>
      ) : isReady && (isOfficial || isSavedAddress) ? (
        <Button size="lg" onClick={onScan}>
          {t('deviceConnections.setup.scan_action')}
          <ArrowRight className="size-4 rtl:rotate-180" />
        </Button>
      ) : path === 'relay' && (!isSavedAddress || !enabled) ? (
        <Button
          size="lg"
          variant={!address.trim() && origin ? 'outline' : 'default'}
          type="submit"
          form={formId}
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
        <Button size="lg" disabled={isSaving} onClick={() => void save({ enabled: true })}>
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

  return (
    <div className="flex flex-col gap-4">
      <Field className="gap-1.5 [@container(max-height:160px)]:gap-0.5">
        <FieldLabel htmlFor={methodId} className="[@container(max-height:160px)]:text-xs/4">
          {t('deviceConnections.relay.method')}
        </FieldLabel>
        {methodSelect}
      </Field>
      {!isOfficial && (
        <fieldset className="space-y-1.5">
          <legend className="text-sm font-medium">{t('deviceConnections.setup.path')}</legend>
          <RadioGroup
            className="flex flex-wrap gap-x-5"
            value={path}
            aria-label={t('deviceConnections.setup.path')}
            onValueChange={(value) => {
              if (value === 'lan' || value === 'relay') onCustomPath(value)
            }}>
            {(['lan', 'relay'] as const).map((value) => (
              <ControlRow key={value} control={<RadioGroupItem value={value} />}>
                {t(value === 'lan' ? 'deviceConnections.lan.title' : 'deviceConnections.setup.self_hosted')}
              </ControlRow>
            ))}
          </RadioGroup>
        </fieldset>
      )}
      {path === 'relay' && (
        <form
          id={formId}
          onSubmit={(event) => {
            event.preventDefault()
            if (isReady && isSavedAddress) onScan()
            else if (isSavedAddress && !enabled) void save({ enabled: true })
            else if (!isSavedAddress) void saveCustomAddress()
          }}>
          <Field data-invalid={isInvalid} className="gap-1.5">
            <div className="flex items-center justify-between gap-2">
              <FieldLabel htmlFor={originId}>{t('deviceConnections.relay.address')}</FieldLabel>
              <SettingTitleExternalLink
                href="https://github.com/CherryHQ/cherry-studio-relay-server#readme"
                className="gap-1 text-xs focus-visible:underline focus-visible:outline-hidden">
                {t('deviceConnections.relay.setup_guide')}
                <ArrowUpRight aria-hidden="true" className="size-3.5" />
              </SettingTitleExternalLink>
            </div>
            <Input
              id={originId}
              value={address}
              disabled={isSaving}
              aria-invalid={isInvalid}
              aria-describedby={isInvalid ? errorId : undefined}
              placeholder="https://relay.example.com"
              onChange={(event) => {
                onDraftChange(event.target.value)
                setIsInvalid(false)
              }}
            />
            {isInvalid && <FieldError id={errorId}>{t('deviceConnections.relay.invalid')}</FieldError>}
          </Field>
        </form>
      )}
      {path !== 'lan' && (
        <div className="flex flex-col items-start gap-3">
          {relayStatus}
          {relayActions}
        </div>
      )}
      {path === 'lan' && directSettings}
    </div>
  )
}
