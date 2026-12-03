import { useRef, useState } from 'react'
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

export function RemoteRelaySettings() {
  const { t } = useTranslation()
  const [{ enabled, mode, origin }, update] = useMultiplePreferences(relayKeys, preferenceOptions)
  const currentMode = mode === 'auto' ? (origin ? 'custom' : 'official') : mode
  const runtimeStatus = useSharedCacheValue('feature.remote_access.relay_status')?.status
  const status = runtimeStatus && runtimeStatus !== 'disabled' ? runtimeStatus : 'connecting'
  const needsSignIn = enabled && status === 'sign_in_required'
  const needsPlan = enabled && status === 'entitlement_required'
  const { login, isAuthorizing } = useCherryAccountSession(needsSignIn)
  const [draft, setDraft] = useState<{ mode: 'official' | 'custom'; origin: string; enableOnSave: boolean }>()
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

  const openSettings = (selectedMode = currentMode, enableOnSave = false) => {
    opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    setInvalid(false)
    setDraft({ mode: selectedMode, origin, enableOnSave })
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
    if (draft.mode === 'custom' && !parsed.success) {
      setInvalid(true)
      return
    }
    void save({
      mode: draft.mode,
      ...(draft.enableOnSave ? { enabled: true } : {}),
      ...(draft.mode === 'custom' && parsed.success ? { origin: parsed.data } : {})
    })
  }

  return (
    <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
      <div className="min-w-0 grow basis-36">
        <div className="text-sm font-medium" id="remote-relay-title">
          {t('deviceConnections.relay.title')}
        </div>
        <p aria-live="polite" className="mt-1 text-muted-foreground text-xs leading-relaxed">
          {!enabled
            ? t('deviceConnections.relay.purpose')
            : needsSignIn || needsPlan
              ? statusLabels[status]
              : `${modeLabels[currentMode]} · ${statusLabels[status]}`}
        </p>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {needsSignIn && (
          <Button size="sm" variant="outline" loading={isAuthorizing} onClick={() => void login()}>
            {t('settings.provider.cherry_cloud.login')}
          </Button>
        )}
        {needsPlan && (
          <>
            <Button size="sm" variant="outline" onClick={() => void startCherryCloudSubscription()}>
              {t('deviceConnections.relay.view_plans')}
            </Button>
            <Button size="sm" variant="ghost" onClick={() => openSettings('custom')}>
              {t('deviceConnections.relay.self_hosted')}
            </Button>
          </>
        )}
        <Button
          size="sm"
          variant="ghost"
          disabled={saving}
          aria-label={t('deviceConnections.relay.settings')}
          onClick={() => openSettings()}>
          {t('common.settings')}
        </Button>
        <Switch
          id="remote-relay-enabled"
          aria-labelledby="remote-relay-title"
          checked={enabled}
          disabled={saving}
          onCheckedChange={(value) => {
            if (value && currentMode === 'custom' && !relayOriginSchema.safeParse(origin).success) {
              openSettings('custom', true)
            } else {
              void save({ enabled: value })
            }
          }}
        />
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
              className="flex flex-col gap-5"
              onSubmit={(event) => {
                event.preventDefault()
                applyDraft()
              }}>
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
              <DialogFooter>
                <Button type="button" variant="outline" disabled={saving} onClick={() => setDraft(undefined)}>
                  {t('common.cancel')}
                </Button>
                <Button
                  type="submit"
                  loading={saving}
                  disabled={
                    !draft.enableOnSave &&
                    draft.mode === currentMode &&
                    (draft.mode === 'official' || draft.origin === origin)
                  }>
                  {t(
                    enabled
                      ? 'deviceConnections.relay.save_reconnect'
                      : draft.enableOnSave
                        ? 'deviceConnections.relay.save_enable'
                        : 'common.save'
                  )}
                </Button>
              </DialogFooter>
            </form>
          </DialogContent>
        )}
      </Dialog>
    </div>
  )
}
