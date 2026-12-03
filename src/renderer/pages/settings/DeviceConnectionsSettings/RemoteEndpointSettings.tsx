import { useId, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { advertisedEndpointSchema, directEndpointUrl, parseDirectEndpoint } from '@cherrystudio/remote-protocol'
import { Button, Field, FieldError, FieldLabel, Input } from '@cherrystudio/ui'
import { toast } from '@renderer/services/toast'
import type { AdvertisedRemoteEndpoint } from '@shared/data/preference/preferenceTypes'

export function RemoteEndpointSettings({
  endpoint,
  onSave
}: {
  endpoint: AdvertisedRemoteEndpoint | null
  onSave: (endpoint: AdvertisedRemoteEndpoint | null) => Promise<void>
}) {
  const { t } = useTranslation()
  const [value, setValue] = useState<string>()
  const [invalid, setInvalid] = useState(false)
  const [saving, setSaving] = useState(false)
  const formId = useId()
  const button = useRef<HTMLButtonElement>(null)

  const closeEditor = () => {
    setValue(undefined)
    button.current?.focus()
  }

  const save = async (address: string) => {
    let next: AdvertisedRemoteEndpoint | null = null
    const inputUrl = address.trim()
    try {
      if (inputUrl) next = { ...advertisedEndpointSchema.parse(parseDirectEndpoint(inputUrl)), inputUrl }
    } catch {
      setInvalid(true)
      return
    }
    setInvalid(false)
    setSaving(true)
    try {
      await onSave(next)
      closeEditor()
    } catch {
      toast.error(t('common.save_failed'))
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="flex flex-col items-start gap-3">
      <Button
        ref={button}
        variant="outline"
        size="sm"
        aria-disabled={saving}
        aria-expanded={value !== undefined}
        aria-controls={formId}
        onClick={() => {
          if (saving) return
          if (value !== undefined) closeEditor()
          else {
            setInvalid(false)
            setValue(endpoint ? (endpoint.inputUrl ?? directEndpointUrl(endpoint)) : '')
          }
        }}>
        {t('deviceConnections.endpoint.title')}
      </Button>
      <div id={formId} className="w-full" hidden={value === undefined}>
        {value !== undefined && (
          <form
            className="flex flex-col gap-3"
            onSubmit={(event) => {
              event.preventDefault()
              void save(value)
            }}>
            <Field data-invalid={invalid}>
              <FieldLabel htmlFor="remote-endpoint">{t('deviceConnections.pairing.address')}</FieldLabel>
              <Input
                id="remote-endpoint"
                value={value}
                disabled={saving}
                aria-invalid={invalid}
                aria-describedby={invalid ? 'remote-endpoint-error' : 'remote-endpoint-description'}
                placeholder={t('deviceConnections.endpoint.placeholder')}
                onChange={(event) => {
                  setValue(event.target.value)
                  setInvalid(false)
                }}
              />
              {invalid ? (
                <FieldError id="remote-endpoint-error">{t('deviceConnections.endpoint.invalid')}</FieldError>
              ) : (
                <p id="remote-endpoint-description" className="text-muted-foreground text-xs">
                  {t('deviceConnections.endpoint.description')}
                </p>
              )}
            </Field>
            <div className="flex flex-wrap items-center gap-2">
              <Button type="submit" size="sm" loading={saving}>
                {t('common.save')}
              </Button>
              <Button type="button" size="sm" variant="ghost" disabled={saving} onClick={closeEditor}>
                {t('common.cancel')}
              </Button>
            </div>
          </form>
        )}
      </div>
    </div>
  )
}
