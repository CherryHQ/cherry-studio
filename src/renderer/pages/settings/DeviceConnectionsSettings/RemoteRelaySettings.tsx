import { ChevronDown } from 'lucide-react'
import { type ReactNode, useId, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { relayOriginSchema } from '@cherrystudio/remote-protocol'
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
  Button,
  Field,
  FieldError,
  FieldLabel,
  Input
} from '@cherrystudio/ui'
import { useSharedCacheValue } from '@data/hooks/useCache'
import { useMultiplePreferences } from '@data/hooks/usePreference'
import { useCherryAccountSession } from '@renderer/hooks/useCherryAccountSession'
import { startCherryCloudSubscription } from '@renderer/services/cherryCloudSubscription'
import { toast } from '@renderer/services/toast'

const relayKeys = {
  enabled: 'feature.remote_access.relay_enabled',
  mode: 'feature.remote_access.relay_mode',
  origin: 'feature.remote_access.relay_origin'
} as const
const preferenceOptions = { optimistic: false }

export function RemoteRelaySettings({
  connectionReady,
  directSettings
}: {
  connectionReady: boolean
  directSettings: ReactNode
}) {
  const { t } = useTranslation()
  const [{ enabled, mode, origin }, update] = useMultiplePreferences(relayKeys, preferenceOptions)
  const savedOrigin = origin ?? ''
  const currentMode = mode === 'official' || mode === 'custom' ? mode : origin ? 'custom' : 'official'
  const runtimeStatus = useSharedCacheValue('feature.remote_access.relay_status')?.status
  const status = runtimeStatus && runtimeStatus !== 'disabled' ? runtimeStatus : 'connecting'
  const needsSignIn = !connectionReady && enabled && status === 'sign_in_required'
  const needsPlan = !connectionReady && enabled && status === 'entitlement_required'
  const { login, isAuthorizing } = useCherryAccountSession(needsSignIn)
  const [expanded, setExpanded] = useState(false)
  const [section, setSection] = useState('')
  const [address, setAddress] = useState(savedOrigin)
  const [invalid, setInvalid] = useState(false)
  const [saving, setSaving] = useState(false)
  const settingsId = useId()
  const customizeButton = useRef<HTMLButtonElement>(null)
  const relayTrigger = useRef<HTMLButtonElement>(null)
  const statusLabels = {
    connecting: t('deviceConnections.relay.status.connecting'),
    connected: t('deviceConnections.relay.status.connected'),
    unavailable: t('deviceConnections.relay.status.unavailable'),
    sign_in_required: t('deviceConnections.relay.status.sign_in_required'),
    entitlement_required: t('deviceConnections.relay.status.entitlement_required')
  }

  const selectSection = (value: string) => {
    if (saving) return
    if (value === 'relay') {
      setAddress(savedOrigin)
      setInvalid(false)
    }
    setSection(value)
  }

  const closeRelayEditor = () => {
    setSection('')
    relayTrigger.current?.focus()
  }

  const save = async (updates: Parameters<typeof update>[0], afterSave?: () => void) => {
    setSaving(true)
    try {
      await update(updates)
      afterSave?.()
    } catch {
      toast.error(t('common.save_failed'))
    } finally {
      setSaving(false)
    }
  }

  const saveCustom = (nextEnabled: boolean) => {
    const input = address.trim()
    const parsed = relayOriginSchema.safeParse(input)
    if ((nextEnabled || input) && !parsed.success) {
      setInvalid(true)
      return
    }
    void save({ mode: 'custom', enabled: nextEnabled, origin: parsed.success ? parsed.data : '' }, closeRelayEditor)
  }

  return (
    <div className="flex w-full flex-col items-start gap-3">
      {!connectionReady && (
        <p aria-live="polite" className="text-muted-foreground text-sm">
          {enabled ? statusLabels[status] : t('deviceConnections.pairing.enable_connection')}
        </p>
      )}
      <div className="flex flex-wrap items-center gap-3">
        {!connectionReady && !enabled && (
          <Button
            loading={saving}
            onClick={() => {
              if (currentMode === 'custom' && !relayOriginSchema.safeParse(origin).success) {
                setExpanded(true)
                selectSection('relay')
                customizeButton.current?.focus()
              } else {
                void save({ enabled: true })
              }
            }}>
            {t('deviceConnections.relay.enable')}
          </Button>
        )}
        {needsSignIn && (
          <Button loading={isAuthorizing} onClick={() => void login()}>
            {t('settings.provider.cherry_cloud.login')}
          </Button>
        )}
        {needsPlan && (
          <Button onClick={() => void startCherryCloudSubscription()}>{t('deviceConnections.relay.view_plans')}</Button>
        )}
        <Button
          ref={customizeButton}
          size="sm"
          variant={expanded ? 'secondary' : 'ghost'}
          disabled={saving}
          aria-expanded={expanded}
          aria-controls={settingsId}
          onClick={() => {
            setExpanded(!expanded)
            setSection('')
          }}>
          {t('deviceConnections.relay.customize')}
          <ChevronDown className={expanded ? 'rotate-180' : undefined} />
        </Button>
      </div>
      <div id={settingsId} className="w-full" hidden={!expanded}>
        {expanded && (
          <Accordion type="single" collapsible value={section} onValueChange={selectSection}>
            <AccordionItem value="relay">
              <AccordionTrigger ref={relayTrigger} className="py-3" aria-disabled={saving}>
                {t('deviceConnections.relay.self_hosted')}
              </AccordionTrigger>
              <AccordionContent className="flex flex-col gap-3 pt-0 text-foreground">
                <form
                  className="flex flex-col gap-3"
                  onSubmit={(event) => {
                    event.preventDefault()
                    saveCustom(true)
                  }}>
                  <Field data-invalid={invalid}>
                    <FieldLabel htmlFor="remote-relay-origin">{t('deviceConnections.relay.address')}</FieldLabel>
                    <Input
                      id="remote-relay-origin"
                      value={address}
                      disabled={saving}
                      aria-invalid={invalid}
                      aria-describedby={invalid ? 'remote-relay-error' : undefined}
                      placeholder="https://relay.example.com"
                      onChange={(event) => {
                        setAddress(event.target.value)
                        setInvalid(false)
                      }}
                    />
                    {invalid && <FieldError id="remote-relay-error">{t('deviceConnections.relay.invalid')}</FieldError>}
                  </Field>
                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      type="submit"
                      size="sm"
                      loading={saving}
                      disabled={enabled && currentMode === 'custom' && address.trim() === savedOrigin}>
                      {t(
                        enabled && currentMode === 'custom'
                          ? 'deviceConnections.relay.save_reconnect'
                          : 'deviceConnections.relay.save_enable'
                      )}
                    </Button>
                    {!enabled && (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        disabled={saving || (address.trim() === savedOrigin && currentMode === 'custom')}
                        onClick={() => saveCustom(false)}>
                        {t('common.save')}
                      </Button>
                    )}
                    <Button type="button" size="sm" variant="ghost" disabled={saving} onClick={closeRelayEditor}>
                      {t('common.cancel')}
                    </Button>
                  </div>
                </form>
                {(enabled || currentMode === 'custom') && (
                  <div className="flex flex-wrap items-center gap-2">
                    {currentMode === 'custom' && (
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={saving}
                        onClick={() => void save({ mode: 'official' }, closeRelayEditor)}>
                        {t('deviceConnections.relay.official')}
                      </Button>
                    )}
                    {enabled && (
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={saving}
                        onClick={() => void save({ enabled: false }, closeRelayEditor)}>
                        {t('deviceConnections.relay.disable')}
                      </Button>
                    )}
                  </div>
                )}
              </AccordionContent>
            </AccordionItem>
            <AccordionItem value="direct">
              <AccordionTrigger className="py-3" aria-disabled={saving}>
                {t('deviceConnections.lan.title')}
              </AccordionTrigger>
              <AccordionContent className="pt-0 text-foreground">{directSettings}</AccordionContent>
            </AccordionItem>
          </Accordion>
        )}
      </div>
    </div>
  )
}
