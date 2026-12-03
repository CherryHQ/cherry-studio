import { type ReactNode, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { relayOriginSchema } from '@cherrystudio/remote-protocol'
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Field,
  FieldError,
  FieldLabel,
  Input,
  RadioGroup,
  RadioGroupItem,
  Switch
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
  const currentMode = mode === 'official' || mode === 'custom' ? mode : origin ? 'custom' : 'official'
  const runtimeStatus = useSharedCacheValue('feature.remote_access.relay_status')?.status
  const status = runtimeStatus && runtimeStatus !== 'disabled' ? runtimeStatus : 'connecting'
  const needsSignIn = !connectionReady && enabled && status === 'sign_in_required'
  const needsPlan = !connectionReady && enabled && status === 'entitlement_required'
  const { login, isAuthorizing } = useCherryAccountSession(needsSignIn)
  const [draft, setDraft] = useState<{ mode: 'official' | 'custom'; origin: string; enabled: boolean }>()
  const [invalid, setInvalid] = useState(false)
  const [saving, setSaving] = useState(false)
  const opener = useRef<HTMLElement | null>(null)
  const statusLabels = {
    connecting: t('deviceConnections.relay.status.connecting'),
    connected: t('deviceConnections.relay.status.connected'),
    unavailable: t('deviceConnections.relay.status.unavailable'),
    sign_in_required: t('deviceConnections.relay.status.sign_in_required'),
    entitlement_required: t('deviceConnections.relay.status.entitlement_required')
  }
  const modeLabels = {
    official: t('deviceConnections.relay.official'),
    custom: t('deviceConnections.relay.self_hosted')
  }

  const openSettings = (selectedMode = currentMode, nextEnabled = enabled) => {
    opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    setInvalid(false)
    setDraft({ mode: selectedMode, origin, enabled: nextEnabled })
  }

  const save = async (updates: Parameters<typeof update>[0]) => {
    setSaving(true)
    try {
      await update(updates)
      setDraft(undefined)
    } catch {
      toast.error(t('common.save_failed'))
    } finally {
      setSaving(false)
    }
  }

  const applyDraft = () => {
    if (!draft) return
    const parsed = relayOriginSchema.safeParse(draft.origin.trim())
    if (draft.mode === 'custom' && (draft.enabled || draft.origin.trim()) && !parsed.success) {
      setInvalid(true)
      return
    }
    void save({
      mode: draft.mode,
      enabled: draft.enabled,
      ...(draft.mode === 'custom' ? { origin: parsed.success ? parsed.data : '' } : {})
    })
  }

  return (
    <div className="flex flex-col items-start gap-3">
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
              if (currentMode === 'custom' && !relayOriginSchema.safeParse(origin).success) openSettings('custom', true)
              else void save({ enabled: true })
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
        <Button size="sm" variant="ghost" disabled={saving} onClick={() => openSettings()}>
          {t('deviceConnections.relay.customize')}
        </Button>
      </div>
      <Dialog
        open={!!draft}
        onOpenChange={(open) => {
          if (!open && !saving) setDraft(undefined)
        }}>
        {draft && (
          <DialogContent
            size="sm"
            closeLabel={t('common.close')}
            onCloseAutoFocus={(event) => {
              if (!opener.current) return
              event.preventDefault()
              opener.current.focus()
            }}>
            <DialogHeader>
              <DialogTitle>{t('deviceConnections.relay.settings')}</DialogTitle>
              <DialogDescription className="sr-only">{t('deviceConnections.relay.mode')}</DialogDescription>
            </DialogHeader>
            <form
              id="relay-connection-settings"
              className="flex flex-col gap-4"
              onSubmit={(event) => {
                event.preventDefault()
                applyDraft()
              }}>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <FieldLabel htmlFor="remote-relay-enabled">{t('deviceConnections.relay.title')}</FieldLabel>
                  <p className="mt-1 text-xs text-muted-foreground">
                    {enabled && draft.enabled && draft.mode === currentMode
                      ? statusLabels[status]
                      : t('deviceConnections.relay.purpose')}
                  </p>
                </div>
                <Switch
                  id="remote-relay-enabled"
                  checked={draft.enabled}
                  disabled={saving}
                  onCheckedChange={(value) => setDraft({ ...draft, enabled: value })}
                />
              </div>
              <RadioGroup
                aria-label={t('deviceConnections.relay.mode')}
                value={draft.mode}
                disabled={saving}
                className="grid grid-cols-2 gap-2"
                onValueChange={(value) => {
                  if (value !== 'official' && value !== 'custom') return
                  setInvalid(false)
                  setDraft({ ...draft, mode: value })
                }}>
                {(['official', 'custom'] as const).map((value) => (
                  <label
                    key={value}
                    className="flex cursor-pointer items-center gap-2 rounded-lg border border-border p-3 text-sm has-[[data-state=checked]]:border-border-strong">
                    <RadioGroupItem value={value} />
                    {modeLabels[value]}
                  </label>
                ))}
              </RadioGroup>
              {draft.mode === 'custom' && (
                <Field data-invalid={invalid}>
                  <FieldLabel htmlFor="remote-relay-origin">{t('deviceConnections.relay.address')}</FieldLabel>
                  <Input
                    id="remote-relay-origin"
                    value={draft.origin}
                    disabled={saving}
                    aria-invalid={invalid}
                    aria-describedby={invalid ? 'remote-relay-error' : undefined}
                    placeholder="https://relay.example.com"
                    onChange={(event) => {
                      setDraft({ ...draft, origin: event.target.value })
                      setInvalid(false)
                    }}
                  />
                  {invalid && <FieldError id="remote-relay-error">{t('deviceConnections.relay.invalid')}</FieldError>}
                </Field>
              )}
            </form>
            {directSettings}
            <DialogFooter>
              <Button type="button" variant="outline" disabled={saving} onClick={() => setDraft(undefined)}>
                {t('common.cancel')}
              </Button>
              <Button
                type="submit"
                form="relay-connection-settings"
                loading={saving}
                disabled={
                  draft.enabled === enabled &&
                  draft.mode === currentMode &&
                  (draft.mode === 'official' || draft.origin === origin)
                }>
                {t(
                  enabled && draft.enabled
                    ? 'deviceConnections.relay.save_reconnect'
                    : draft.enabled
                      ? 'deviceConnections.relay.save_enable'
                      : 'common.save'
                )}
              </Button>
            </DialogFooter>
          </DialogContent>
        )}
      </Dialog>
    </div>
  )
}
